import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export type Backend = 'pi' | 'claude' | 'codex' | 'anthropic' | 'openai';
export type BackendChoice = Backend | 'auto';

export const BACKENDS: readonly Backend[] = ['pi', 'claude', 'codex', 'anthropic', 'openai'];
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-6';
export const DEFAULT_OPENAI_MODEL = 'gpt-5.4';

const SESSION_TIMEOUT_MS = 5 * 60_000;

export interface BackendRuntime {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly hasCommand?: (cmd: string) => boolean;
}

export interface ModelRequest {
  readonly prompt: string;
  readonly system?: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly signal?: AbortSignal;
}

export interface ModelReply {
  readonly text: string;
  readonly backend: Backend;
  readonly model?: string;
}

/** Host-free model invocation contract shared by Review, Story, and Recap engines. */
export interface ModelHost {
  readonly backend: Backend;
  readonly model?: string;
  complete(request: ModelRequest): Promise<ModelReply>;
}

export function parseBackend(value: string | undefined): BackendChoice | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === 'auto' || BACKENDS.includes(trimmed as Backend)) {
    return trimmed as BackendChoice;
  }
  throw new Error(`--backend must be auto or one of ${BACKENDS.join(', ')}, not "${value}"`);
}

export function commandExists(cmd: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const pathVal = env['PATH'] ?? '';
  for (const dir of pathVal.split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, cmd), constants.X_OK);
      return true;
    } catch {
      // Keep scanning PATH.
    }
  }
  return false;
}

export function resolveBackend(choice: BackendChoice = 'auto', runtime: BackendRuntime = {}): Backend {
  const env = runtime.env ?? process.env;
  const has = runtime.hasCommand ?? ((c) => commandExists(c, env));

  if (choice !== 'auto') {
    if (choice === 'anthropic' && !env['ANTHROPIC_API_KEY']?.trim()) {
      throw new Error('Backend "anthropic" requires ANTHROPIC_API_KEY.');
    }
    if (choice === 'openai' && !env['OPENAI_API_KEY']?.trim()) {
      throw new Error('Backend "openai" requires OPENAI_API_KEY.');
    }
    if ((choice === 'pi' || choice === 'claude' || choice === 'codex') && !has(choice)) {
      throw new Error(`Backend "${choice}" CLI was not found on PATH.`);
    }
    return choice;
  }

  for (const cli of ['pi', 'claude', 'codex'] as const) {
    if (has(cli)) return cli;
  }
  if (env['ANTHROPIC_API_KEY']?.trim()) return 'anthropic';
  if (env['OPENAI_API_KEY']?.trim()) return 'openai';
  throw new Error(
    'No model backend found. Install pi, claude, or codex, or set ANTHROPIC_API_KEY / OPENAI_API_KEY (or pass --no-ai).',
  );
}

/** Defense-in-depth: never leak GitHub tokens into model CLI subprocesses. */
export function sanitizedSubprocessEnv(base: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  delete out['DIFFDAD_GITHUB_TOKEN'];
  delete out['GH_TOKEN'];
  delete out['GITHUB_TOKEN'];
  return out;
}

function spawnPromptCli(
  command: 'pi' | 'claude' | 'codex',
  args: readonly string[],
  cwd: string,
  stdinText: string,
  env: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('model call aborted'));
      return;
    }
    const useGroup = process.platform !== 'win32';
    const child = spawn(command, [...args], {
      cwd,
      timeout: SESSION_TIMEOUT_MS,
      env: sanitizedSubprocessEnv(env),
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
          // Fall through to direct child kill.
        }
      }
      child.kill('SIGKILL');
    };
    const onAbort = (): void => killTree();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`${command} exited with code ${code ?? 'signal'}: ${stderr.slice(0, 300)}`));
      }
    });
    child.stdin.end(stdinText);
  });
}

/** Extract assistant reply text from `pi -p --mode json` JSONL stdout. */
export function parsePiJsonReply(stdout: string): { readonly text: string; readonly model?: string } {
  let text = '';
  let model: string | undefined;
  let failure: string | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let ev: {
      readonly type?: string;
      readonly message?: {
        readonly role?: string;
        readonly stopReason?: string;
        readonly errorMessage?: string;
        readonly model?: string;
        readonly content?: readonly { readonly type?: string; readonly text?: string }[];
      };
    };
    try {
      ev = JSON.parse(line) as typeof ev;
    } catch {
      continue;
    }
    if (ev.type !== 'message_end' || ev.message?.role !== 'assistant') continue;
    failure = ev.message.stopReason === 'error' ? (ev.message.errorMessage ?? 'pi stopped with error') : undefined;
    if (failure) continue;
    const joined = (ev.message.content ?? [])
      .filter((p) => p.type === 'text')
      .map((p) => p.text ?? '')
      .join('');
    if (joined.trim()) {
      text = joined;
      if (ev.message.model) model = ev.message.model;
    }
  }
  if (failure) throw new Error(failure);
  if (!text.trim()) throw new Error('pi returned an empty response');
  return { text, ...(model ? { model } : {}) };
}

/** Parse a fenced or raw JSON object out of a model response. */
export function extractJsonObject<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const candidates: string[] = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) candidates.unshift(fenceMatch[1].trim());

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (typeof parsed === 'object' && parsed !== null) return parsed as T;
    } catch {
      // Try scanning for the first balanced {...} block.
    }
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
        if (typeof parsed === 'object' && parsed !== null) return parsed as T;
      } catch {
        // Keep trying.
      }
    }
  }
  return null;
}

export function createModelHost(
  options: {
    readonly backend?: BackendChoice;
    readonly model?: string;
    readonly thinking?: string;
    readonly runtime?: BackendRuntime;
  } = {},
): ModelHost {
  const runtime = options.runtime ?? {};
  const env = runtime.env ?? process.env;
  const fetchFn = runtime.fetch ?? globalThis.fetch;
  const backend = resolveBackend(options.backend ?? 'auto', runtime);
  const defaultModel =
    options.model ??
    (backend === 'anthropic'
      ? env['ANTHROPIC_MODEL']?.trim() || DEFAULT_ANTHROPIC_MODEL
      : backend === 'openai'
        ? env['OPENAI_MODEL']?.trim() || DEFAULT_OPENAI_MODEL
        : undefined);

  return {
    backend,
    ...(defaultModel ? { model: defaultModel } : {}),
    async complete(req: ModelRequest): Promise<ModelReply> {
      const model = req.model ?? defaultModel;
      const thinking = req.thinking ?? options.thinking;
      const cwd = req.cwd ?? process.cwd();
      const fullPrompt = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;

      if (backend === 'pi') {
        const args = [
          '-p',
          '--mode',
          'json',
          '--no-session',
          '--no-extensions',
          '--no-skills',
          '--no-prompt-templates',
          '--no-context-files',
          '--system-prompt',
          '',
          '--append-system-prompt',
          '',
          '--no-mcp',
          '--no-approve',
          '--no-tools',
          ...(model ? ['--model', model] : []),
          ...(thinking ? ['--thinking', thinking] : []),
        ];
        const stdout = await spawnPromptCli('pi', args, cwd, fullPrompt, env, req.signal);
        const parsed = parsePiJsonReply(stdout);
        return { text: parsed.text, backend, ...(parsed.model ? { model: parsed.model } : {}) };
      }

      if (backend === 'claude') {
        const args = [
          '-p',
          '--output-format',
          'json',
          '--no-session-persistence',
          '--tools',
          '',
          ...(model ? ['--model', model] : []),
        ];
        const stdout = await spawnPromptCli('claude', args, cwd, fullPrompt, env, req.signal);
        try {
          const json = JSON.parse(stdout) as { readonly result?: string; readonly is_error?: boolean };
          if (json.is_error) throw new Error(json.result || 'claude returned an error');
          if (typeof json.result === 'string' && json.result.trim()) {
            return { text: json.result, backend, ...(model ? { model } : {}) };
          }
        } catch {
          if (stdout.trim()) return { text: stdout.trim(), backend, ...(model ? { model } : {}) };
        }
        throw new Error('claude returned an empty response');
      }

      if (backend === 'codex') {
        const args = [
          'exec',
          '--skip-git-repo-check',
          '--sandbox',
          'read-only',
          ...(model ? ['--model', model] : []),
          '-',
        ];
        const stdout = await spawnPromptCli('codex', args, cwd, fullPrompt, env, req.signal);
        if (!stdout.trim()) throw new Error('codex returned an empty response');
        return { text: stdout.trim(), backend, ...(model ? { model } : {}) };
      }

      if (backend === 'anthropic') {
        const apiKey = env['ANTHROPIC_API_KEY']?.trim();
        if (!apiKey) throw new Error('Missing ANTHROPIC_API_KEY');
        const baseUrl = (env['ANTHROPIC_BASE_URL']?.trim() || 'https://api.anthropic.com').replace(/\/+$/, '');
        const useModel = model || DEFAULT_ANTHROPIC_MODEL;
        const res = await fetchFn(`${baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: useModel,
            max_tokens: 4096,
            ...(req.system ? { system: req.system } : {}),
            messages: [{ role: 'user', content: req.prompt }],
          }),
          ...(req.signal ? { signal: req.signal } : {}),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Anthropic API ${res.status}: ${text.slice(0, 240)}`);
        }
        const json = (await res.json()) as {
          readonly content?: readonly { readonly type?: string; readonly text?: string }[];
          readonly model?: string;
        };
        const text = (json.content ?? [])
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('');
        if (!text.trim()) throw new Error('Anthropic API returned empty content');
        return { text, backend, model: json.model ?? useModel };
      }

      // openai
      const apiKey = env['OPENAI_API_KEY']?.trim();
      if (!apiKey) throw new Error('Missing OPENAI_API_KEY');
      const baseUrl = (env['OPENAI_BASE_URL']?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const useModel = model || DEFAULT_OPENAI_MODEL;
      const res = await fetchFn(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: useModel,
          messages: [
            ...(req.system ? [{ role: 'system', content: req.system }] : []),
            { role: 'user', content: req.prompt },
          ],
        }),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`OpenAI API ${res.status}: ${text.slice(0, 240)}`);
      }
      const json = (await res.json()) as {
        readonly choices?: readonly { readonly message?: { readonly content?: string } }[];
        readonly model?: string;
      };
      const text = json.choices?.[0]?.message?.content ?? '';
      if (!text.trim()) throw new Error('OpenAI API returned empty content');
      return { text, backend, model: json.model ?? useModel };
    },
  };
}

export interface BackendDoctorEntry {
  readonly backend: Backend;
  readonly available: boolean;
  readonly detail: string;
}

export function doctorBackends(runtime: BackendRuntime = {}): {
  readonly detected: Backend | null;
  readonly entries: readonly BackendDoctorEntry[];
} {
  const env = runtime.env ?? process.env;
  const has = runtime.hasCommand ?? ((c) => commandExists(c, env));
  const entries: BackendDoctorEntry[] = [
    { backend: 'pi', available: has('pi'), detail: has('pi') ? 'CLI on PATH' : 'not found on PATH' },
    { backend: 'claude', available: has('claude'), detail: has('claude') ? 'CLI on PATH' : 'not found on PATH' },
    { backend: 'codex', available: has('codex'), detail: has('codex') ? 'CLI on PATH' : 'not found on PATH' },
    {
      backend: 'anthropic',
      available: Boolean(env['ANTHROPIC_API_KEY']?.trim()),
      detail: env['ANTHROPIC_API_KEY']?.trim() ? 'ANTHROPIC_API_KEY set' : 'ANTHROPIC_API_KEY unset',
    },
    {
      backend: 'openai',
      available: Boolean(env['OPENAI_API_KEY']?.trim()),
      detail: env['OPENAI_API_KEY']?.trim() ? 'OPENAI_API_KEY set' : 'OPENAI_API_KEY unset',
    },
  ];
  let detected: Backend | null = null;
  try {
    detected = resolveBackend('auto', runtime);
  } catch {
    detected = null;
  }
  return { detected, entries };
}
