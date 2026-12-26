import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { piReply, runBackendSession, sanitizedEnv, type SpawnProcess } from './review-engine/backends.ts';

export type Backend = 'pi' | 'claude' | 'codex' | 'anthropic' | 'openai';
export type BackendChoice = Backend | 'auto';

export const BACKENDS: readonly Backend[] = ['pi', 'claude', 'codex', 'anthropic', 'openai'];
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-6';
export const DEFAULT_OPENAI_MODEL = 'gpt-5.4';

export interface BackendRuntime {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly hasCommand?: (cmd: string) => boolean;
  readonly spawn?: SpawnProcess;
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
  readonly thinking?: string;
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
    if (choice === 'openai' && !env['OPENAI_API_KEY']?.trim() && !env['OPENAI_BASE_URL']?.trim()) {
      throw new Error('Backend "openai" requires OPENAI_API_KEY (or OPENAI_BASE_URL for local endpoints).');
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
  if (env['OPENAI_API_KEY']?.trim() || env['OPENAI_BASE_URL']?.trim()) return 'openai';
  throw new Error(
    'No model backend found. Install pi, claude, or codex, or set ANTHROPIC_API_KEY / OPENAI_API_KEY (or pass --no-ai).',
  );
}

/** Defense-in-depth: never leak GitHub tokens into model CLI subprocesses. */
export function sanitizedSubprocessEnv(base: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  return sanitizedEnv(base as NodeJS.ProcessEnv);
}

/** Extract assistant reply text from `pi -p --mode json` JSONL stdout. */
export function parsePiJsonReply(stdout: string): { readonly text: string; readonly model?: string } {
  const reply = piReply(stdout);
  return { text: reply.text, ...(reply.reportedModel ? { model: reply.reportedModel } : {}) };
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
    ...(options.thinking ? { thinking: options.thinking } : {}),
    async complete(req: ModelRequest): Promise<ModelReply> {
      const model = req.model ?? defaultModel;
      const thinking = req.thinking ?? options.thinking;
      const cwd = req.cwd ?? process.cwd();
      const fullPrompt = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;

      if (backend === 'pi' || backend === 'claude' || backend === 'codex') {
        const reply = await runBackendSession(
          {
            prompt: fullPrompt,
            tools: [],
            cwd,
            model,
            thinking,
            backend,
            ...(req.signal ? { signal: req.signal } : {}),
          },
          {
            env: env as NodeJS.ProcessEnv,
            hasCommand: runtime.hasCommand ?? (() => true),
            ...(runtime.spawn ? { spawn: runtime.spawn } : {}),
          },
        );
        return { text: reply.text, backend, ...(reply.reportedModel ? { model: reply.reportedModel } : {}) };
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
