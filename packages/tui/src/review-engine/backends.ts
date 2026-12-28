import { execFile, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, posix, relative, resolve as resolvePath, sep } from 'node:path';
import { promisify } from 'node:util';
import { CLAUDE_DISALLOWED_GUIDELINE_PATTERNS, isGuidelineFile } from './rules.ts';
import type { Tool, Usage } from './types.ts';

export type Backend = 'pi' | 'claude' | 'codex' | 'anthropic' | 'openai';
export type BackendChoice = Backend | 'auto';

export const BACKENDS: readonly Backend[] = ['pi', 'claude', 'codex', 'anthropic', 'openai'];
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-6';
export const DEFAULT_OPENAI_MODEL = 'gpt-5.4';
export const DEFAULT_PI_THINKING = 'medium';
export const DEFAULT_MAX_TOOL_TURNS = 10;

// shortcut: fixed limits, make them flags if a machine or a plan needs other numbers.
export const SESSION_MS = 5 * 60_000;
const API_REQUEST_MS = 5 * 60_000;
const MAX_API_TURNS = 24;
const RPC_SHUTDOWN_GRACE_MS = 5_000;
const TOOL_BUDGET_STEER =
  'Tool call budget reached. Do not call any more tools. Synthesize all confirmed findings from what you have already read and reply now with the complete final JSON only.';
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 32 * 1024;
const MAX_REPO_FILE_BYTES = 4 * 1024 * 1024;
const MAX_GREP_LINES = 100;
const MAX_GREP_BYTES = 16 * 1024;
const MAX_FIND_FILES = 200;

const DIRECT_SYSTEM_PROMPT =
  'You are a read-only code reviewer. Follow the instructions in the user prompt carefully and reply with the exact JSON requested.';

const execFileAsync = promisify(execFile);

export interface BackendSession {
  prompt: string;
  tools: readonly Tool[];
  cwd: string;
  model: string | undefined;
  thinking: string | undefined;
  backend?: BackendChoice;
  signal?: AbortSignal;
  /** Maximum tool-calling turns before steering/forcing a final JSON reply. */
  maxToolTurns?: number;
  /** Per-subprocess wall-clock timeout override in ms (defaults to SESSION_MS). */
  timeoutMs?: number;
}

export interface SpawnResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly signal?: NodeJS.Signals | null;
}

export type SpawnProcess = (
  command: 'pi' | 'claude' | 'codex',
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly stdin: string;
    readonly env: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
  },
) => Promise<SpawnResult>;

export interface BackendRuntime {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  hasCommand?: (command: string) => boolean;
  spawn?: SpawnProcess;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Parse a `--backend` or `SECONDLOOK_BACKEND` value. */
export function parseBackend(value: string | undefined): BackendChoice | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === 'auto' || BACKENDS.includes(trimmed as Backend)) return trimmed as BackendChoice;
  throw new Error(`--backend takes auto or one of ${BACKENDS.join(', ')}, not "${value}"`);
}

export interface ModelSettings {
  backend: BackendChoice;
  model?: string;
}

/** A model belongs to its backend. Switching providers must not carry a different provider's model along. */
export function modelSettings(
  defaults: ModelSettings,
  flags: { backend?: string; model?: string },
  env: NodeJS.ProcessEnv = process.env,
): ModelSettings {
  const envBackend = (env['DAD_BACKEND'] ?? env['SECONDLOOK_BACKEND'])?.trim().toLowerCase() || defaults.backend;
  const backend = parseBackend(flags.backend ?? envBackend) ?? defaults.backend;
  if (flags.backend !== undefined && !flags.backend.trim()) throw new Error('--backend cannot be empty');
  const model =
    flags.model ??
    (backend === envBackend ? (env['DAD_MODEL'] ?? env['SECONDLOOK_MODEL'])?.trim() || undefined : undefined) ??
    (backend === defaults.backend ? defaults.model : undefined);
  if (model === undefined) return { backend };
  if (!model.trim() || model.trim().startsWith('-') || /\p{Cc}/u.test(model)) throw new Error('invalid --model');
  return { backend, model: model.trim() };
}

/** Check whether an executable is available on `PATH` without spawning a subprocess. */
export function commandExists(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pathValue = env['PATH'] ?? env['Path'] ?? '';
  if (!pathValue) return false;
  const exts =
    process.platform === 'win32' ? (env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : [''];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext}`);
      try {
        accessSync(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

/** Helpful setup message when a requested CLI backend is missing from `PATH`. */
export function missingCliHint(command: 'pi' | 'claude' | 'codex'): string {
  if (command === 'pi') {
    return 'could not find `pi` on PATH. Install it with `npm install -g @earendil-works/pi-coding-agent` and run `pi /login`, or use another backend (`--backend claude|codex|anthropic|openai` or set `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`).';
  }
  if (command === 'claude') {
    return 'could not find `claude` (Claude Code CLI) on PATH. Install Claude Code and sign in, or use another backend (`--backend pi|codex|anthropic|openai` or set `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`).';
  }
  return 'could not find `codex` (OpenAI Codex CLI) on PATH. Install Codex CLI and sign in, or use another backend (`--backend pi|claude|anthropic|openai` or set `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`).';
}

/** Resolve `auto` or an explicit backend name against the current environment and installed CLIs. */
export function resolveBackend(choice: BackendChoice = 'auto', runtime: BackendRuntime = {}): Backend {
  const env = runtime.env ?? process.env;
  const has = runtime.hasCommand ?? ((cmd: string) => commandExists(cmd, env));

  if (choice !== 'auto') {
    if (choice === 'anthropic') {
      if (!env['ANTHROPIC_API_KEY']?.trim()) {
        throw new Error('backend "anthropic" requires ANTHROPIC_API_KEY to be set');
      }
      return 'anthropic';
    }
    if (choice === 'openai') {
      if (!env['OPENAI_API_KEY']?.trim() && !env['OPENAI_BASE_URL']?.trim()) {
        throw new Error('backend "openai" requires OPENAI_API_KEY (or OPENAI_BASE_URL for local endpoints)');
      }
      return 'openai';
    }
    if (!has(choice)) throw new Error(missingCliHint(choice));
    return choice;
  }

  if (has('pi')) return 'pi';
  if (has('claude')) return 'claude';
  if (has('codex')) return 'codex';
  if (env['ANTHROPIC_API_KEY']?.trim()) return 'anthropic';
  if (env['OPENAI_API_KEY']?.trim() || env['OPENAI_BASE_URL']?.trim()) return 'openai';

  throw new Error(
    [
      'no model backend found. Configure one of:',
      '  - Direct API (no extra CLI): export ANTHROPIC_API_KEY=... or export OPENAI_API_KEY=...',
      '  - Claude Code subscription:  install `claude` and sign in',
      '  - Codex CLI subscription:    install `codex` and sign in',
      '  - Pi CLI:                    npm install -g @earendil-works/pi-coding-agent && pi /login',
    ].join('\n'),
  );
}

/** Pin auto detection for the whole review, including the cache key and follow-up sessions. */
export function reviewSettings(settings: ModelSettings, runtime: BackendRuntime = {}): ModelSettings {
  let { backend, model } = settings;
  if (backend === 'auto') {
    try {
      backend = resolveBackend('auto', runtime);
    } catch {
      // Browsing, empty diffs and cache hits don't require a working backend.
      return settings;
    }
  }
  const env = runtime.env ?? process.env;
  if (backend === 'openai') model ??= env['OPENAI_MODEL']?.trim() || DEFAULT_OPENAI_MODEL;
  if (backend === 'anthropic') model ??= env['ANTHROPIC_MODEL']?.trim() || DEFAULT_ANTHROPIC_MODEL;
  return { backend, ...(model ? { model } : {}) };
}

/** Pick the first installed interactive coding CLI (`pi`, `claude`, or `codex`) for `secondlook fix`. */
export function resolveInteractiveAgent(
  preferred: BackendChoice | undefined,
  runtime: BackendRuntime = {},
): 'pi' | 'claude' | 'codex' | undefined {
  const env = runtime.env ?? process.env;
  const has = runtime.hasCommand ?? ((cmd: string) => commandExists(cmd, env));
  if (preferred === 'pi' || preferred === 'claude' || preferred === 'codex') {
    return has(preferred) ? preferred : undefined;
  }
  for (const candidate of ['pi', 'claude', 'codex'] as const) {
    if (has(candidate)) return candidate;
  }
  return undefined;
}

/** Defense-in-depth: never expose GitHub tokens to untrusted review subprocesses. */
export function sanitizedEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  delete env['GH_TOKEN'];
  delete env['GITHUB_TOKEN'];
  delete env['DIFFDAD_GITHUB_TOKEN'];
  return env;
}

function spawnCli(
  command: 'pi' | 'claude' | 'codex',
  args: readonly string[],
  cwd: string,
  stdinText: string,
  options: { signal?: AbortSignal; env: NodeJS.ProcessEnv; spawn?: SpawnProcess; timeoutMs?: number },
): Promise<string> {
  if (options.spawn) {
    if (options.signal?.aborted) return Promise.reject(new Error('review cancelled'));
    return options
      .spawn(command, args, {
        cwd,
        stdin: stdinText,
        env: sanitizedEnv(options.env),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      .then((res) => {
        if (options.signal?.aborted) throw new Error('review cancelled');
        if (res.code !== 0) {
          throw new Error(
            `${command} ${res.signal ? `was stopped by ${res.signal}` : `exited with ${res.code}`}: ${res.stderr.trim().slice(-400)}`,
          );
        }
        return res.stdout;
      });
  }
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('review cancelled'));
      return;
    }
    const useGroup = process.platform !== 'win32';
    // shortcut: macOS and Linux only for CLI subprocesses. On Windows npm installs CLIs as *.cmd, which spawn can't start without a shell.
    const child = spawn(command, [...args], {
      cwd,
      timeout: options.timeoutMs ?? SESSION_MS,
      env: sanitizedEnv(options.env),
      detached: useGroup,
    });
    let stdout = '';
    let stderr = '';
    const killTree = (): void => {
      if (useGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // Process group may already have exited; fall back to direct child kill.
        }
      }
      child.kill('SIGKILL');
    };
    const onAbort = (): void => {
      killTree();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const detachAbort = (): void => {
      options.signal?.removeEventListener('abort', onAbort);
    };
    // Decoded as a stream: a chunk can end in the middle of a character, and a mangled path would lose its finding.
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      detachAbort();
      if (error.code === 'ENOENT') {
        reject(new Error(missingCliHint(command)));
        return;
      }
      reject(new Error(`could not start ${command}: ${error.message}`));
    });
    child.on('close', (code, signal) => {
      detachAbort();
      if (options.signal?.aborted) {
        reject(new Error('review cancelled'));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `${command} ${signal ? `was stopped by ${signal}` : `exited with ${code}`}: ${stderr.trim().slice(-400)}`,
          ),
        );
        return;
      }
      resolve(stdout);
    });
    // A session that dies early closes its stdin. The close handler reports that, so the write error is not a second failure.
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText);
  });
}

export interface BackendReply {
  text: string;
  usage?: Usage;
  reportedModel?: string;
  reportedThinking?: string;
}

// A missing turn or component makes the whole token total unknown.
function tokenSum(...counts: unknown[]): number | undefined {
  let total = 0;
  for (const count of counts) {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return undefined;
    total += count;
  }
  return Number.isSafeInteger(total) ? total : undefined;
}

function anthropicTokens(usage: unknown): number | undefined {
  if (!isRecord(usage)) return undefined;
  return tokenSum(
    usage['input_tokens'],
    usage['output_tokens'],
    usage['cache_creation_input_tokens'] ?? 0,
    usage['cache_read_input_tokens'] ?? 0,
  );
}

function validCost(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Backend identifiers go directly to the terminal, never accept arbitrary response text.
function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+[\]-]{0,255}$/.test(value);
}

function backendReply(
  text: string,
  tokens: number | undefined,
  model: unknown,
  thinking: unknown,
  usd?: unknown,
): BackendReply {
  const usage: Usage = {};
  if (tokens !== undefined) usage.tokens = tokens;
  if (validCost(usd)) usage.usd = usd;
  return {
    text,
    ...(tokens !== undefined || usage.usd !== undefined ? { usage } : {}),
    ...(validId(model) ? { reportedModel: model } : {}),
    ...(validId(thinking) ? { reportedThinking: thinking } : {}),
  };
}

// ---------- Pi backend ----------

interface PiEvent {
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
    provider?: string;
    model?: string;
    thinkingLevel?: string;
    stopReason?: string;
    errorMessage?: string;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      totalTokens?: number;
      cost?: { total?: number };
    };
  };
}

function addPiTurn(
  counts: Usage['breakdown'],
  { usage, content }: NonNullable<PiEvent['message']>,
  tokens: number | undefined,
): Usage['breakdown'] {
  if (!counts || !usage || tokens === undefined || !Array.isArray(content)) return undefined;
  const input = tokenSum(counts.input, usage.input);
  const output = tokenSum(counts.output, usage.output);
  const cacheRead = tokenSum(counts.cacheRead, usage.cacheRead);
  const cacheWrite = tokenSum(counts.cacheWrite, usage.cacheWrite);
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) {
    return undefined;
  }
  // Reconcile after every turn so discrepancies can't cancel out across the session.
  if (tokenSum(input, output, cacheRead, cacheWrite) !== tokens) return undefined;
  let toolCalls = counts.toolCalls;
  for (const part of content) {
    if (!isRecord(part)) return undefined;
    if (part['type'] === 'toolCall') toolCalls++;
    else if (part['type'] !== 'text' && part['type'] !== 'thinking') return undefined;
  }
  return { input, output, cacheRead, cacheWrite, turns: counts.turns + 1, toolCalls };
}

function piCommonArgs(session: Pick<BackendSession, 'tools' | 'model' | 'thinking'>): string[] {
  // Always pass --thinking so pi does not inherit user-level defaults like xhigh from ~/.pi/agent/settings.json.
  const thinking = session.thinking?.trim() || DEFAULT_PI_THINKING;
  return [
    '--no-session',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-context-files',
    // Empty on purpose. Left out, pi appends SYSTEM.md and APPEND_SYSTEM.md from the user's settings and from the
    // project under review, which a change can edit. Empty keeps pi's own prompt and stops both.
    '--system-prompt',
    '',
    '--append-system-prompt',
    '',
    '--no-mcp',
    '--no-approve',
    ...(session.tools.length > 0 ? ['--tools', session.tools.join(',')] : ['--no-tools']),
    ...(session.model ? ['--model', session.model] : []),
    '--thinking',
    thinking,
  ];
}

/** Build isolated `pi -p` arguments. Loads nothing from the repository or the user's pi setup. */
export function piArgs(session: Pick<BackendSession, 'tools' | 'model' | 'thinking'>): string[] {
  return ['-p', '--mode', 'json', ...piCommonArgs(session)];
}

/** Build isolated `pi --mode rpc` arguments for turn-budgeted tool sessions. */
export function piRpcArgs(session: Pick<BackendSession, 'tools' | 'model' | 'thinking'>): string[] {
  return ['--mode', 'rpc', ...piCommonArgs(session)];
}

function hasToolCall(content: unknown): boolean {
  return Array.isArray(content) && content.some((part) => isRecord(part) && part['type'] === 'toolCall');
}

/**
 * Run a tool-enabled `pi` session over JSONL RPC so we can enforce a hard turn budget
 * gracefully via `steer` (delivering final tool results + wrap-up instruction) instead of
 * letting a session wander for 30+ turns or killing it mid-thought.
 */
export function spawnPiRpc(
  args: readonly string[],
  cwd: string,
  promptText: string,
  options: {
    readonly signal?: AbortSignal;
    readonly env: NodeJS.ProcessEnv;
    readonly maxToolTurns?: number;
    readonly timeoutMs?: number;
    readonly command?: string;
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('review cancelled'));
      return;
    }
    const maxToolTurns = Math.max(1, options.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS);
    const timeoutMs = options.timeoutMs ?? SESSION_MS;
    const useGroup = process.platform !== 'win32';
    const command = options.command ?? 'pi';
    const child = spawn(command, [...args], {
      cwd,
      env: sanitizedEnv(options.env),
      detached: useGroup,
    });

    let stdoutLines = '';
    let lineBuf = '';
    let stderr = '';
    let toolTurns = 0;
    let steered = false;
    let hardAborted = false;
    let settled = false;
    let timedOut = false;
    let promptError: string | undefined;
    let done = false;
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined;

    const killTree = (): void => {
      if (useGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // Process group may already have exited; fall back to direct child kill.
        }
      }
      child.kill('SIGKILL');
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timeoutTimer.unref?.();

    const clearTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (shutdownTimer !== undefined) {
        clearTimeout(shutdownTimer);
        shutdownTimer = undefined;
      }
    };

    const finish = (err?: Error): void => {
      if (done) return;
      done = true;
      clearTimers();
      options.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(stdoutLines);
    };

    const onAbort = (): void => {
      killTree();
      finish(new Error('review cancelled'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const sendCommand = (record: Record<string, unknown>): void => {
      if (done || child.stdin.destroyed || child.stdin.writableEnded) return;
      child.stdin.write(`${JSON.stringify(record)}\n`);
    };

    const requestOrderlyShutdown = (): void => {
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
      if (shutdownTimer === undefined) {
        shutdownTimer = setTimeout(() => {
          killTree();
        }, RPC_SHUTDOWN_GRACE_MS);
        shutdownTimer.unref?.();
      }
    };

    const handleLine = (rawLine: string): void => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line) return;
      stdoutLines += `${line}\n`;
      if (!line.startsWith('{')) return;
      let event: PiEvent & { command?: string; success?: boolean; error?: string };
      try {
        event = JSON.parse(line) as PiEvent & { command?: string; success?: boolean; error?: string };
      } catch {
        return;
      }
      if (event.type === 'response' && event.command === 'prompt' && event.success === false) {
        promptError = event.error ?? 'pi rejected prompt';
        requestOrderlyShutdown();
        return;
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        if (hasToolCall(event.message.content)) {
          toolTurns += 1;
          if (toolTurns === maxToolTurns && !steered) {
            steered = true;
            sendCommand({ type: 'steer', message: TOOL_BUDGET_STEER });
          } else if (toolTurns > maxToolTurns + 1 && !hardAborted) {
            hardAborted = true;
            sendCommand({ type: 'abort' });
          }
        }
        return;
      }
      if (event.type === 'agent_settled') {
        settled = true;
        clearTimeout(timeoutTimer);
        requestOrderlyShutdown();
      }
    };

    // Split strictly on LF; never use readline, which splits on U+2028/U+2029 inside JSON strings.
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      lineBuf += chunk;
      let nl: number;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        handleLine(line);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        finish(new Error(missingCliHint('pi')));
        return;
      }
      finish(new Error(`could not start pi: ${error.message}`));
    });

    child.on('close', (code, signal) => {
      if (lineBuf) {
        handleLine(lineBuf);
        lineBuf = '';
      }
      if (options.signal?.aborted) {
        finish(new Error('review cancelled'));
        return;
      }
      if (timedOut) {
        finish(new Error(`pi timed out after ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      if (promptError !== undefined) {
        finish(new Error(promptError));
        return;
      }
      if (settled && (code === 0 || signal === 'SIGKILL')) {
        finish();
        return;
      }
      if (code !== 0) {
        finish(
          new Error(`pi ${signal ? `was stopped by ${signal}` : `exited with ${code}`}: ${stderr.trim().slice(-400)}`),
        );
        return;
      }
      finish();
    });

    child.stdin.on('error', () => {});
    sendCommand({ id: 'prompt-1', type: 'prompt', message: promptText });
  });
}

/** The last assistant text of a `pi --mode json` run, and what the whole run used. */
export function piReply(stdout: string): BackendReply {
  let text: string | undefined;
  let model: string | undefined;
  let thinking: string | undefined;
  let tokens: number | undefined = 0;
  let usd: number | undefined = 0;
  let breakdown: Usage['breakdown'] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, toolCalls: 0 };
  let failure: string | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: PiEvent;
    try {
      event = JSON.parse(line) as PiEvent;
    } catch {
      continue;
    }
    const message = event.message;
    if (event.type !== 'message_end' || message?.role !== 'assistant') continue;
    // pi retries a failed model call itself, so an error counts only when no reply came after it.
    failure = message.stopReason === 'error' ? (message.errorMessage ?? 'pi stopped with an error') : undefined;
    if (!failure || message.usage) {
      tokens = tokenSum(tokens, message.usage?.totalTokens);
      breakdown = addPiTurn(breakdown, message, tokens);
      const cost = message.usage?.cost?.total;
      usd = usd !== undefined && validCost(cost) ? usd + cost : undefined;
    }
    if (failure !== undefined) continue;
    if (!Array.isArray(message.content)) continue;
    const parts = (message.content as { type?: string; text?: string }[])
      .filter((part) => part?.type === 'text')
      .map((part) => part.text ?? '');
    // A turn that only calls tools has no text. Keep the last one that says something.
    if (parts.join('').trim()) {
      text = parts.join('');
      model = message.model;
      if (message.provider !== undefined) {
        model = validId(message.provider) && validId(model) ? `${message.provider}/${model}` : undefined;
      }
      thinking = message.thinkingLevel;
    }
  }
  if (failure !== undefined) throw new Error(failure);
  if (text === undefined) throw new Error('pi gave no reply');
  const reply = backendReply(text, tokens, model, thinking, usd);
  if (reply.usage && breakdown) reply.usage.breakdown = breakdown;
  return reply;
}

// ---------- Claude Code CLI backend ----------

const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function claudeEffort(thinking: string | undefined): string | undefined {
  if (!thinking) return undefined;
  const norm = thinking.trim().toLowerCase();
  if (norm === 'minimal') return 'low';
  return CLAUDE_EFFORTS.has(norm) ? norm : undefined;
}

const CLAUDE_DISALLOWED_TOOLS: readonly string[] = [
  'Read(./.git/**)',
  'Grep(./.git/**)',
  'Glob(./.git/**)',
  'Edit(./.git/**)',
  'Read(./**/.git/**)',
  'Grep(./**/.git/**)',
  'Glob(./**/.git/**)',
  'Edit(./**/.git/**)',
  ...CLAUDE_DISALLOWED_GUIDELINE_PATTERNS.flatMap((pattern) => [`Read(./${pattern})`, `Grep(./${pattern})`]),
];

/** Build isolated `claude -p` arguments. Disables settings, hooks, CLAUDE.md auto-load, skills, MCP servers, and untrusted .git/guideline reads. */
export function claudeArgs(session: Pick<BackendSession, 'tools' | 'model' | 'thinking'>): string[] {
  const effort = claudeEffort(session.thinking);
  const tools = session.tools.length > 0 ? 'Read,Grep,Glob' : '';
  return [
    '-p',
    '--output-format',
    'json',
    '--no-session-persistence',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode',
    'dontAsk',
    '--system-prompt',
    DIRECT_SYSTEM_PROMPT,
    '--tools',
    tools,
    ...(tools ? ['--allowedTools', tools] : []),
    '--disallowedTools',
    CLAUDE_DISALLOWED_TOOLS.join(','),
    ...(session.model ? ['--model', session.model] : []),
    ...(effort ? ['--effort', effort] : []),
  ];
}

interface ClaudeJson {
  result?: unknown;
  structured_output?: unknown;
  is_error?: unknown;
  subtype?: unknown;
  total_cost_usd?: unknown;
  modelUsage?: unknown;
  model?: unknown;
  effort?: unknown;
  usage?: unknown;
}

/** Parse a `claude -p --output-format json` response and extract reply text and usage. */
export function claudeReply(stdout: string): BackendReply {
  const trimmed = stdout.trim();
  let parsed: ClaudeJson | undefined;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (isRecord(raw)) parsed = raw as ClaudeJson;
  } catch {
    // Fallback if non-JSON warnings preceded the final JSON line.
    for (const line of trimmed.split('\n').reverse()) {
      const candidate = line.trim();
      if (!candidate.startsWith('{')) continue;
      try {
        const raw: unknown = JSON.parse(candidate);
        if (isRecord(raw)) {
          parsed = raw as ClaudeJson;
          break;
        }
      } catch {
        continue;
      }
    }
  }
  if (!parsed) throw new Error('claude returned invalid JSON output');
  const subtype = typeof parsed.subtype === 'string' ? parsed.subtype : '';
  if (parsed.is_error === true || subtype.startsWith('error')) {
    const detail =
      typeof parsed.result === 'string' && parsed.result.trim()
        ? parsed.result.trim()
        : subtype || 'claude stopped with an error';
    throw new Error(detail);
  }
  const text =
    typeof parsed.result === 'string' && parsed.result.trim()
      ? parsed.result
      : parsed.structured_output !== undefined
        ? JSON.stringify(parsed.structured_output)
        : undefined;
  if (text === undefined) throw new Error('claude gave no reply');
  const models = isRecord(parsed.modelUsage) ? Object.keys(parsed.modelUsage) : [];
  const model = models.length > 1 ? undefined : (models[0] ?? parsed.model);
  return backendReply(text, anthropicTokens(parsed.usage), model, parsed.effort, parsed.total_cost_usd);
}

// ---------- Codex CLI backend ----------

function codexEffort(thinking: string | undefined): string | undefined {
  if (!thinking) return undefined;
  const norm = thinking.trim().toLowerCase();
  if (norm === 'minimal' || norm === 'low') return 'low';
  if (norm === 'medium') return 'medium';
  if (norm === 'high') return 'high';
  if (norm === 'xhigh' || norm === 'max') return 'xhigh';
  return undefined;
}

/** Build isolated `codex exec` arguments in a read-only sandbox with user config, rules, and working-tree AGENTS.md disabled. */
export function codexArgs(session: Pick<BackendSession, 'cwd' | 'model' | 'thinking'>): string[] {
  const effort = codexEffort(session.thinking);
  return [
    'exec',
    '--sandbox',
    'read-only',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '-c',
    'project_doc_max_bytes=0',
    '--json',
    '--color',
    'never',
    '--skip-git-repo-check',
    '-C',
    session.cwd,
    ...(session.model ? ['-m', session.model] : []),
    ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
    '-',
  ];
}

interface CodexEvent {
  type?: string;
  message?: string;
  error?: { message?: string };
  model?: string;
  reasoning_effort?: string;
  model_reasoning_effort?: string;
  item?: { type?: string; item_type?: string; text?: string; model?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Parse a `codex exec --json` JSONL stream and extract the final agent message and cumulative token usage. */
export function codexReply(stdout: string): BackendReply {
  let text: string | undefined;
  let model: string | undefined;
  let thinking: string | undefined;
  let tokens: number | undefined;
  let failure: string | undefined;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event: CodexEvent;
    try {
      event = JSON.parse(trimmed) as CodexEvent;
    } catch {
      continue;
    }
    if (event.type === 'error') {
      failure = event.message ?? 'codex stopped with an error';
      continue;
    }
    if (event.type === 'turn.failed') {
      failure = event.error?.message ?? event.message ?? 'codex turn failed';
      continue;
    }
    model = event.model ?? model;
    thinking = event.reasoning_effort ?? event.model_reasoning_effort ?? thinking;
    if (event.type === 'item.completed') {
      const itemType = event.item?.type ?? event.item?.item_type;
      if ((itemType === 'agent_message' || itemType === 'assistant_message') && typeof event.item?.text === 'string') {
        text = event.item.text;
        model = event.item.model ?? model;
        failure = undefined;
      }
      continue;
    }
    if (event.type === 'turn.completed') {
      // Codex turn.completed usage is cumulative across the thread; keep the latest total.
      tokens = tokenSum(event.usage?.input_tokens, event.usage?.output_tokens);
    }
  }
  if (failure !== undefined) throw new Error(failure);
  if (text === undefined) throw new Error('codex gave no reply');
  return backendReply(text, tokens, model, thinking);
}

// ---------- Repo-confined read-only tools for direct API backends ----------

function isInsideRoot(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function isGitInternalPath(relPosix: string): boolean {
  return relPosix
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => segment.toLowerCase() === '.git');
}

function assertAllowedRepoRelPath(relPosix: string, raw: string): void {
  if (!relPosix) return;
  if (isGitInternalPath(relPosix)) {
    throw new Error(`access to .git internals is forbidden: "${raw}"`);
  }
  if (isGuidelineFile(relPosix)) {
    throw new Error(`working-tree guideline file is forbidden (use supplied base-commit rules): "${raw}"`);
  }
}

async function confinePath(
  cwd: string,
  inputPath?: string,
): Promise<{ rootReal: string; targetReal: string; relPosix: string }> {
  const rootReal = await realpath(resolvePath(cwd));
  const raw = inputPath?.trim();
  if (!raw || raw === '.') return { rootReal, targetReal: rootReal, relPosix: '' };
  if (isAbsolute(raw)) throw new Error(`path must be relative to the repository: "${raw}"`);
  const joined = resolvePath(rootReal, raw);
  if (!isInsideRoot(rootReal, joined)) {
    throw new Error(`path escapes repository root: "${raw}"`);
  }
  const lexicalRel = relative(rootReal, joined).split(sep).join('/');
  assertAllowedRepoRelPath(lexicalRel, raw);
  const targetReal = await realpath(joined);
  if (!isInsideRoot(rootReal, targetReal)) {
    throw new Error(`symlink escapes repository root: "${raw}"`);
  }
  const relPosix = relative(rootReal, targetReal).split(sep).join('/');
  assertAllowedRepoRelPath(relPosix, raw);
  return { rootReal, targetReal, relPosix };
}

/** Execute one strictly repo-confined read-only tool (`read`, `grep`, `find`) for direct API review sessions. */
export async function executeRepoTool(
  cwd: string,
  name: string,
  rawArgs: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  if (name === 'read') {
    const filePath = typeof rawArgs['path'] === 'string' ? rawArgs['path'] : '';
    if (!filePath.trim()) return 'Error: missing required "path" argument.';
    let target: { targetReal: string; relPosix: string };
    try {
      target = await confinePath(cwd, filePath);
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
    try {
      const info = await stat(target.targetReal);
      if (info.isDirectory()) return `Error: "${filePath}" is a directory; use find to list files.`;
      if (info.size > MAX_REPO_FILE_BYTES) {
        return `Error: "${filePath}" exceeds the ${Math.round(MAX_REPO_FILE_BYTES / (1024 * 1024))} MB read limit (${info.size} bytes); use grep to locate lines instead.`;
      }
      const content = await readFile(target.targetReal, 'utf8');
      const lines = content.split('\n');
      const rawOffset = typeof rawArgs['offset'] === 'number' ? Math.floor(rawArgs['offset']) : 1;
      const offset = Math.max(1, rawOffset);
      const rawLimit = typeof rawArgs['limit'] === 'number' ? Math.floor(rawArgs['limit']) : 200;
      const limit = Math.max(1, Math.min(rawLimit, MAX_READ_LINES));
      if (offset > lines.length) {
        return `File "${target.relPosix}" has ${lines.length} lines (requested offset ${offset}).`;
      }
      const out: string[] = [];
      let bytes = 0;
      let lastLine = offset - 1;
      for (let i = offset - 1; i < Math.min(lines.length, offset - 1 + limit); i++) {
        const formatted = `${i + 1}: ${lines[i] ?? ''}`;
        if (out.length > 0 && bytes + formatted.length + 1 > MAX_READ_BYTES) break;
        out.push(formatted);
        bytes += formatted.length + 1;
        lastLine = i + 1;
      }
      const suffix =
        lastLine < lines.length
          ? `\n... (${lines.length - lastLine} more lines; pass offset=${lastLine + 1} to continue)`
          : '';
      return `${out.join('\n')}${suffix}`;
    } catch (error) {
      return `Error reading "${filePath}": ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  if (name === 'grep') {
    const pattern = typeof rawArgs['pattern'] === 'string' ? rawArgs['pattern'] : '';
    if (!pattern) return 'Error: missing required "pattern" argument.';
    const subPath = typeof rawArgs['path'] === 'string' ? rawArgs['path'] : undefined;
    const literal = rawArgs['literal'] === true;
    let confined: { rootReal: string; relPosix: string };
    try {
      confined = await confinePath(cwd, subPath);
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
    const args = [
      '-c',
      'core.quotePath=false',
      'grep',
      '-n',
      '-I',
      '--no-color',
      '--max-count',
      '20',
      literal ? '-F' : '-E',
      '-e',
      pattern,
      '--',
      ...(confined.relPosix ? [confined.relPosix] : []),
    ];
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: confined.rootReal,
        maxBuffer: 4 << 20,
        ...(signal ? { signal } : {}),
      });
      const lines = stdout
        .split('\n')
        .filter(Boolean)
        .filter((line) => {
          const colon = line.indexOf(':');
          if (colon <= 0) return false;
          const matchPath = line.slice(0, colon).replace(/^"|"$/g, '');
          return !isGitInternalPath(matchPath) && !isGuidelineFile(matchPath);
        });
      if (lines.length === 0) return 'No matches found.';
      const out: string[] = [];
      let bytes = 0;
      for (const line of lines.slice(0, MAX_GREP_LINES)) {
        if (out.length > 0 && bytes + line.length + 1 > MAX_GREP_BYTES) break;
        out.push(line);
        bytes += line.length + 1;
      }
      const omitted = lines.length - out.length;
      return `${out.join('\n')}${omitted > 0 ? `\n... (${omitted} more matches truncated)` : ''}`;
    } catch (error) {
      const err = error as { code?: unknown; stderr?: string; message?: string };
      if (err.code === 1 && !(err.stderr ?? '').trim()) return 'No matches found.';
      return `Error running grep: ${(err.stderr ?? err.message ?? String(error)).trim()}`;
    }
  }

  if (name === 'find') {
    const pattern = typeof rawArgs['pattern'] === 'string' ? rawArgs['pattern'].trim() : '';
    const subPath = typeof rawArgs['path'] === 'string' ? rawArgs['path'] : undefined;
    let confined: { rootReal: string; relPosix: string };
    try {
      confined = await confinePath(cwd, subPath);
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
    const args = ['-c', 'core.quotePath=false', 'ls-files', '--', ...(confined.relPosix ? [confined.relPosix] : [])];
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: confined.rootReal,
        maxBuffer: 4 << 20,
        ...(signal ? { signal } : {}),
      });
      let files = stdout
        .split('\n')
        .filter(Boolean)
        .map((file) => file.replace(/^"|"$/g, ''))
        .filter((file) => !isGitInternalPath(file) && !isGuidelineFile(file));
      if (pattern) {
        const isGlob = /[*?[\]{}]/.test(pattern);
        const lower = pattern.toLowerCase();
        files = files.filter((file) =>
          isGlob
            ? posix.matchesGlob(file, pattern) || posix.matchesGlob(posix.basename(file), pattern)
            : file.toLowerCase().includes(lower),
        );
      }
      if (files.length === 0) return 'No files found.';
      const shown = files.slice(0, MAX_FIND_FILES);
      const omitted = files.length - shown.length;
      return `${shown.join('\n')}${omitted > 0 ? `\n... (${omitted} more files truncated)` : ''}`;
    } catch (error) {
      return `Error listing files: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  return `Error: unknown tool "${name}".`;
}

interface ToolSpec {
  name: 'read' | 'grep' | 'find';
  description: string;
  parameters: Record<string, unknown>;
}

const REPO_TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'read',
    description: 'Read a file inside the repository with 1-based line numbers.',
    parameters: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Repository-relative file path.' },
        offset: { type: 'integer', description: '1-based starting line number (default 1).' },
        limit: { type: 'integer', description: 'Maximum number of lines to read (default 200, max 400).' },
      },
    },
  },
  {
    name: 'grep',
    description: 'Search tracked repository files for a regex or literal pattern.',
    parameters: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: 'Extended regex (or literal string when literal=true).' },
        path: { type: 'string', description: 'Optional repository-relative file or directory to restrict search.' },
        literal: { type: 'boolean', description: 'Treat pattern as a fixed literal string instead of regex.' },
      },
    },
  },
  {
    name: 'find',
    description: 'List tracked repository file paths matching an optional substring or glob pattern.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Optional substring or glob pattern (e.g. "*.ts" or "auth").' },
        path: { type: 'string', description: 'Optional repository-relative directory prefix.' },
      },
    },
  },
];

function enabledTools(requested: readonly Tool[]): ToolSpec[] {
  const wanted = new Set<string>(requested);
  return REPO_TOOL_SPECS.filter((spec) => wanted.has(spec.name));
}

function dispatchRepoTool(session: BackendSession, name: string, args: Record<string, unknown>): Promise<string> {
  if (!session.tools.some((tool) => tool === name)) return Promise.resolve('Error: tool not enabled.');
  return executeRepoTool(session.cwd, name, args, session.signal);
}

function combinedSignal(outer: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return outer ? AbortSignal.any([outer, timeout]) : timeout;
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 529]);

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('review cancelled');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('review cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchJsonWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) throw new Error('review cancelled');
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, signal: combinedSignal(signal, API_REQUEST_MS) });
    } catch (error) {
      if (signal?.aborted) throw new Error('review cancelled');
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < 2) {
        await sleep(1000 * (attempt + 1), signal);
        continue;
      }
      throw lastError;
    }

    const rawText = await response.text();
    if (response.ok) {
      const parsed: unknown = JSON.parse(rawText);
      if (!isRecord(parsed)) throw new Error('API returned a non-object JSON response');
      return parsed;
    }

    let detail = rawText.trim().slice(0, 400);
    try {
      const errBody: unknown = JSON.parse(rawText);
      if (isRecord(errBody) && isRecord(errBody['error']) && typeof errBody['error']['message'] === 'string') {
        detail = errBody['error']['message'];
      }
    } catch {
      // Keep raw response snippet.
    }
    lastError = new Error(`HTTP ${response.status}: ${detail || response.statusText}`);
    if (RETRYABLE_STATUS.has(response.status) && attempt < 2) {
      const retryAfter = Number(response.headers.get('retry-after'));
      const waitMs =
        Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 15_000) : 1000 * (attempt + 1);
      await sleep(waitMs, signal);
      continue;
    }
    throw lastError;
  }
  throw lastError ?? new Error('API request failed');
}

// ---------- Direct Anthropic Messages API backend ----------

function anthropicThinkingConfig(
  thinking: string | undefined,
  model: string,
): { thinking: Record<string, unknown>; output_config?: { effort: string }; maxTokens: number } | undefined {
  if (!thinking) return undefined;
  const norm = thinking.trim().toLowerCase();
  if (norm === 'off' || norm === 'none') return undefined;
  const effort = norm === 'minimal' ? 'low' : CLAUDE_EFFORTS.has(norm) ? norm : undefined;
  if (!effort) return undefined;

  const version = /^claude-(?:[a-z]+-)?(\d+)(?:-(\d+))?(?:$|-)/i.exec(model);
  if (!version) return undefined;
  const major = Number(version[1]);
  const minor = version[2] !== undefined ? Number(version[2]) : 0;

  // Claude 4.6+ and 5.x use adaptive thinking + output_config.effort (budget_tokens returns 400 on 4.7+ / 5.x).
  if (major >= 5 || (major === 4 && minor >= 6)) {
    return {
      thinking: { type: 'adaptive' },
      output_config: { effort },
      maxTokens: 16384,
    };
  }
  // Claude 4.0-4.5 use manual extended thinking with budget_tokens.
  if (major === 4) {
    const budget = effort === 'low' ? 2048 : effort === 'medium' ? 4096 : effort === 'high' ? 8192 : 16384;
    return {
      thinking: { type: 'enabled', budget_tokens: budget },
      maxTokens: Math.max(8192, budget + 4096),
    };
  }
  return undefined;
}

interface AnthropicBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

/** Run one isolated review session directly against the Anthropic Messages API. */
export async function anthropicSession(session: BackendSession, runtime: BackendRuntime = {}): Promise<BackendReply> {
  const env = runtime.env ?? process.env;
  const fetchImpl = runtime.fetch ?? fetch;
  const apiKey = env['ANTHROPIC_API_KEY']?.trim();
  if (!apiKey) throw new Error('backend "anthropic" requires ANTHROPIC_API_KEY to be set');

  const baseUrl = (env['ANTHROPIC_BASE_URL']?.trim() || 'https://api.anthropic.com').replace(/\/+$/, '');
  const model = session.model?.trim() || env['ANTHROPIC_MODEL']?.trim() || DEFAULT_ANTHROPIC_MODEL;
  const thinkingCfg = anthropicThinkingConfig(session.thinking, model);
  const maxTokens = thinkingCfg?.maxTokens ?? 8192;
  const tools = enabledTools(session.tools).map((spec) => ({
    name: spec.name,
    description: spec.description,
    input_schema: spec.parameters,
  }));

  const messages: { role: 'user' | 'assistant'; content: unknown }[] = [{ role: 'user', content: session.prompt }];
  let totalTokens: number | undefined = 0;
  const maxTurns = session.maxToolTurns !== undefined ? Math.max(2, session.maxToolTurns + 1) : MAX_API_TURNS;

  for (let turn = 0; turn < maxTurns; turn++) {
    const finalTurn = turn === maxTurns - 1;
    const body: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      system: DIRECT_SYSTEM_PROMPT,
      messages,
      ...(thinkingCfg ? { thinking: thinkingCfg.thinking } : {}),
      ...(thinkingCfg?.output_config ? { output_config: thinkingCfg.output_config } : {}),
      ...(!finalTurn && tools.length > 0 ? { tools } : {}),
    };

    const reply = await fetchJsonWithRetry(
      fetchImpl,
      `${baseUrl}/v1/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      },
      session.signal,
    );

    totalTokens = tokenSum(totalTokens, anthropicTokens(reply['usage']));

    const blocks = Array.isArray(reply['content']) ? (reply['content'] as AnthropicBlock[]) : [];
    const toolUses = blocks.filter(
      (b) => b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string',
    );

    if (reply['stop_reason'] === 'tool_use' && toolUses.length > 0 && !finalTurn) {
      messages.push({ role: 'assistant', content: blocks });
      const results = await Promise.all(
        toolUses.map(async (call) => ({
          type: 'tool_result',
          tool_use_id: call.id!,
          content: await dispatchRepoTool(session, call.name!, isRecord(call.input) ? call.input : {}),
        })),
      );
      if (turn === maxTurns - 2) {
        messages.push({
          role: 'user',
          content: [...results, { type: 'text', text: 'Tool call limit reached. Reply now with the final JSON only.' }],
        });
      } else {
        messages.push({ role: 'user', content: results });
      }
      continue;
    }

    const text = blocks
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text!)
      .join('\n')
      .trim();
    if (!text) throw new Error('anthropic API gave no reply');
    const output = reply['output_config'];
    return backendReply(text, totalTokens, reply['model'], isRecord(output) ? output['effort'] : undefined);
  }

  throw new Error('anthropic API exceeded maximum tool turns without a final reply');
}

// ---------- Direct OpenAI (and OpenAI-compatible) Chat Completions API backend ----------

function openaiReasoningEffort(
  thinking: string | undefined,
  model: string,
  hasCustomBaseUrl: boolean,
): 'low' | 'medium' | 'high' | undefined {
  if (!thinking || hasCustomBaseUrl || !/^(o[134]|gpt-5)/i.test(model)) return undefined;
  switch (thinking.trim().toLowerCase()) {
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
    case 'xhigh':
    case 'max':
      return 'high';
    default:
      return undefined;
  }
}

interface OpenAiToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

function extractOpenAiText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type?: string; text?: string } => isRecord(part))
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

/** Run one isolated review session directly against the OpenAI (or OpenAI-compatible) Chat Completions API. */
export async function openaiSession(session: BackendSession, runtime: BackendRuntime = {}): Promise<BackendReply> {
  const env = runtime.env ?? process.env;
  const fetchImpl = runtime.fetch ?? fetch;
  const apiKey = env['OPENAI_API_KEY']?.trim() ?? '';
  const customBaseUrl = env['OPENAI_BASE_URL']?.trim();
  if (!apiKey && !customBaseUrl) {
    throw new Error('backend "openai" requires OPENAI_API_KEY (or OPENAI_BASE_URL for local endpoints)');
  }

  const baseUrl = (customBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = session.model?.trim() || env['OPENAI_MODEL']?.trim() || DEFAULT_OPENAI_MODEL;
  const reasoningEffort = openaiReasoningEffort(session.thinking, model, Boolean(customBaseUrl));
  const tools = enabledTools(session.tools).map((spec) => ({
    type: 'function',
    function: { name: spec.name, description: spec.description, parameters: spec.parameters },
  }));

  const messages: Record<string, unknown>[] = [
    { role: 'system', content: DIRECT_SYSTEM_PROMPT },
    { role: 'user', content: session.prompt },
  ];
  let totalTokens: number | undefined = 0;
  const maxTurns = session.maxToolTurns !== undefined ? Math.max(2, session.maxToolTurns + 1) : MAX_API_TURNS;

  for (let turn = 0; turn < maxTurns; turn++) {
    const finalTurn = turn === maxTurns - 1;
    const body: Record<string, unknown> = {
      model,
      messages,
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      ...(!finalTurn && tools.length > 0 ? { tools } : {}),
    };

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey) headers['authorization'] = `Bearer ${apiKey}`;

    const reply = await fetchJsonWithRetry(
      fetchImpl,
      `${baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      },
      session.signal,
    );

    const usage = reply['usage'];
    const tokens = isRecord(usage)
      ? (usage['total_tokens'] ?? tokenSum(usage['prompt_tokens'], usage['completion_tokens']))
      : undefined;
    totalTokens = tokenSum(totalTokens, tokens);

    const choices = Array.isArray(reply['choices']) ? reply['choices'] : [];
    const first = choices[0];
    const message = isRecord(first) && isRecord(first['message']) ? first['message'] : undefined;
    if (!message) throw new Error('openai API returned no choices');

    const toolCalls = Array.isArray(message['tool_calls'])
      ? (message['tool_calls'] as OpenAiToolCall[]).filter(
          (c) => typeof c.id === 'string' && typeof c.function?.name === 'string',
        )
      : [];

    if (toolCalls.length > 0 && !finalTurn) {
      messages.push({
        role: 'assistant',
        content: message['content'] ?? null,
        tool_calls: toolCalls,
      });
      const results = await Promise.all(
        toolCalls.map(async (call) => {
          let parsedArgs: Record<string, unknown> = {};
          const rawArgs = call.function?.arguments ?? '{}';
          try {
            const parsed: unknown = JSON.parse(rawArgs);
            if (isRecord(parsed)) parsedArgs = parsed;
          } catch {
            return {
              role: 'tool',
              tool_call_id: call.id!,
              content: 'Error: tool arguments were not valid JSON.',
            };
          }
          return {
            role: 'tool',
            tool_call_id: call.id!,
            content: await dispatchRepoTool(session, call.function!.name!, parsedArgs),
          };
        }),
      );
      messages.push(...results);
      if (turn === maxTurns - 2) {
        messages.push({ role: 'user', content: 'Tool call limit reached. Reply now with the final JSON only.' });
      }
      continue;
    }

    const text = extractOpenAiText(message['content']);
    if (!text) throw new Error('openai API gave no reply');
    return backendReply(text, totalTokens, reply['model'], reply['reasoning_effort']);
  }

  throw new Error('openai API exceeded maximum tool turns without a final reply');
}

// ---------- Unified dispatcher ----------

/** Run one isolated review session using the selected (or auto-detected) backend. */
export async function runBackendSession(session: BackendSession, runtime: BackendRuntime = {}): Promise<BackendReply> {
  const env = runtime.env ?? process.env;
  const backend = resolveBackend(session.backend ?? 'auto', runtime);

  if (backend === 'anthropic') return anthropicSession(session, runtime);
  if (backend === 'openai') return openaiSession(session, runtime);
  if (backend === 'claude') {
    const stdout = await spawnCli('claude', claudeArgs(session), session.cwd, session.prompt, {
      env,
      ...(session.signal ? { signal: session.signal } : {}),
      ...(runtime.spawn ? { spawn: runtime.spawn } : {}),
      ...(session.timeoutMs !== undefined ? { timeoutMs: session.timeoutMs } : {}),
    });
    return claudeReply(stdout);
  }
  if (backend === 'codex') {
    const stdout = await spawnCli('codex', codexArgs(session), session.cwd, session.prompt, {
      env,
      ...(session.signal ? { signal: session.signal } : {}),
      ...(runtime.spawn ? { spawn: runtime.spawn } : {}),
      ...(session.timeoutMs !== undefined ? { timeoutMs: session.timeoutMs } : {}),
    });
    return codexReply(stdout);
  }
  if (!runtime.spawn && session.tools.length > 0) {
    const stdout = await spawnPiRpc(piRpcArgs(session), session.cwd, session.prompt, {
      env,
      ...(session.signal ? { signal: session.signal } : {}),
      ...(session.maxToolTurns !== undefined ? { maxToolTurns: session.maxToolTurns } : {}),
      ...(session.timeoutMs !== undefined ? { timeoutMs: session.timeoutMs } : {}),
    });
    return piReply(stdout);
  }
  const stdout = await spawnCli('pi', piArgs(session), session.cwd, session.prompt, {
    env,
    ...(session.signal ? { signal: session.signal } : {}),
    ...(runtime.spawn ? { spawn: runtime.spawn } : {}),
    ...(session.timeoutMs !== undefined ? { timeoutMs: session.timeoutMs } : {}),
  });
  return piReply(stdout);
}
