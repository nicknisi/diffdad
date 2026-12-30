import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type ActiveTab = 'overview' | 'findings' | 'recap';

export interface PiCommandContext {
  readonly cwd?: string;
  readonly ui?: {
    notify(message: string, level?: 'info' | 'warning' | 'error'): void;
    setStatus?(key: string, text: string | undefined): void;
  };
}

export interface PiExtensionAPI {
  registerCommand(
    name: string,
    spec: {
      readonly description: string;
      handler(args: string, ctx: PiCommandContext): Promise<void> | void;
    },
  ): void;
  registerTool?(spec: {
    readonly name: string;
    readonly label: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: PiCommandContext,
    ): Promise<{
      readonly content: readonly { readonly type: 'text'; readonly text: string }[];
      readonly details?: Record<string, unknown>;
    }>;
  }): void;
}

function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDadBinary(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = env['DAD_BIN']?.trim();
  if (override) return override;

  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, `dad-${process.platform}-${process.arch}`),
    resolve(here, '..', '..', '..', 'blood', 'dad'),
    resolve(here, '..', '..', 'blood', 'dad'),
    join(env['HOME'] ?? '', '.local', 'bin', 'dad'),
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return 'dad';
}

function buildCliArgs(rawArgs: string, section: 'all' | ActiveTab): string[] {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  const out: string[] = [];

  const first = tokens[0];
  if (!first || first.startsWith('-')) {
    out.push('local');
  }
  out.push(...tokens);

  if (!out.includes('--plain') && !out.includes('--json') && !out.includes('--comment')) {
    out.push('--plain');
  }
  if (!out.includes('--no-color')) {
    out.push('--no-color');
  }
  if (section !== 'all' && !out.includes('--tab')) {
    out.push('--tab', section);
  }
  return out;
}

async function runDadBinary(rawArgs: string, section: 'all' | ActiveTab, ctx: PiCommandContext): Promise<string> {
  const bin = resolveDadBinary();
  const argv = buildCliArgs(rawArgs, section);
  const cwd = ctx.cwd ?? process.cwd();
  const { stdout } = await execFileAsync(bin, argv, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trimEnd();
}

/**
 * Pi coding agent extension entrypoint for `dad`.
 * Delegates review/story/recap execution to the compiled native Blood `dad` binary.
 */
export function registerDadExtension(pi: PiExtensionAPI): void {
  const register = (name: string, description: string, section: 'all' | ActiveTab): void => {
    pi.registerCommand(name, {
      description,
      async handler(args, ctx) {
        ctx.ui?.setStatus?.('dad', '(°~°) dad reviewing...');
        try {
          const text = await runDadBinary(args, section, ctx);
          ctx.ui?.notify(text, 'info');
        } catch (err) {
          ctx.ui?.notify(`dad: ${err instanceof Error ? err.message : String(err)}`, 'error');
        } finally {
          ctx.ui?.setStatus?.('dad', undefined);
        }
      },
    });
  };

  register('dad', 'Run combined dad PR story, verified findings, and recap (local branch, PR ref, or demo)', 'all');
  register('review', 'Run dad verified findings review on current branch or PR', 'findings');
  register('story', 'Run dad martini-glass semantic story overview on current branch or PR', 'overview');
  register('recap', 'Run dad PR recap and verified local session intent', 'recap');

  pi.registerTool?.({
    name: 'dad_review',
    label: 'dad PR review',
    description:
      'Run native Blood dad code review (verified findings, martini-glass story chapters, and PR recap) on the current git branch, a GitHub PR ref, or the offline demo fixture.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Optional PR ref (owner/repo#123 or URL), "demo", or empty for local branch diff.',
        },
        section: {
          type: 'string',
          enum: ['all', 'overview', 'findings', 'recap'],
          description: 'Which section to render (default: all).',
        },
        noAi: {
          type: 'boolean',
          description: 'Skip model calls and return deterministic heuristic output ($0 spend).',
        },
      },
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const target = typeof params['target'] === 'string' ? params['target'] : '';
      const section =
        params['section'] === 'overview' || params['section'] === 'findings' || params['section'] === 'recap'
          ? params['section']
          : 'all';
      const args = [target, params['noAi'] ? '--no-ai' : ''].filter(Boolean).join(' ');
      const text = await runDadBinary(args, section, ctx ?? {});
      return { content: [{ type: 'text', text }] };
    },
  });
}

export default registerDadExtension;
