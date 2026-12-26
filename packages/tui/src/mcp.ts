import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import {
  defaultCacheDir,
  defaultStatePath,
  EMPTY_LOCAL_STATE,
  FakeGitHubSyncAdapter,
  FileStateStore,
  MemoryStateStore,
  type BatchedReviewComment,
  type GitHubSyncAdapter,
  type LocalStateStore,
  type ProgressEvent,
  type RecapEngineAdapter,
  type ReviewEngineAdapter,
  type StoryEngineAdapter,
} from './adapters.ts';
import { createModelHost, doctorBackends, type BackendChoice } from './backends.ts';
import { ReviewDiskCache } from './cache.ts';
import { scoreCodeRabbitThreads } from './ci-publish.ts';
import { buildDashboardSections, loadDadConfig, type DashboardSection } from './config.ts';
import { parsePrRef, type ParsedPrRef, type RepoSlug } from './diff-parser.ts';
import {
  HeuristicReviewEngine,
  HeuristicStoryEngine,
  LiveRecapEngine,
  LiveReviewEngine,
  LiveStoryEngine,
  withDiskCache,
} from './engines.ts';
import { buildDemoFixture, createDemoEngines } from './fixture.ts';
import {
  GhGitHubSyncAdapter,
  inferRepoFromGit,
  LocalGitSyncAdapter,
  resolveGitHubToken,
  searchDashboardPrs,
  type SearchSectionResult,
} from './github-sync.ts';
import { inlineMarker } from './hash.ts';
import { computeUncoveredHunks } from './reanchor.ts';
import { openFindingMarkers } from './render.ts';
import { createDismissalRecord, type DismissalRecord } from './review-engine/learned.ts';
import { buildInlineThreads, deriveReviewRound } from './review-round.ts';
import type {
  FindingType,
  LocalReviewState,
  LocalTriageStatus,
  OpenPrSummary,
  PrSnapshot,
  Priority,
  StagedDraftComment,
  StagedDraftReply,
} from './types.ts';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const DAD_MCP_VERSION = '0.1.0';

export interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

export interface McpResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: string;
}

export interface DadMcpServerOptions {
  /** Default working directory for `local` reviews and git repo inference. */
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Allow outbound GitHub write tools (`dad_post_comment`, `dad_submit_review`, `dad_resolve_thread`). Default: false. */
  readonly allowGithubWrites?: boolean;
  /** Default model backend (`auto`, `pi`, `claude`, `codex`, `anthropic`, `openai`). */
  readonly defaultBackend?: BackendChoice;
  readonly defaultModel?: string;
  readonly defaultThinking?: string;
  readonly defaultNoAi?: boolean;
  /** Optional dependency overrides for deterministic tests and embedding. */
  readonly fetch?: typeof globalThis.fetch;
  readonly stateStore?: LocalStateStore;
  readonly githubFactory?: (pr: ParsedPrRef, token: string) => GitHubSyncAdapter;
  readonly fetchSection?: (section: DashboardSection, token: string) => Promise<SearchSectionResult>;
  readonly engineFactory?: (opts: {
    readonly github: GitHubSyncAdapter;
    readonly cwd: string;
    readonly noAi: boolean;
    readonly noCache: boolean;
    readonly quick: boolean;
    readonly noTools: boolean;
    readonly impact: 'signals' | 'model';
    readonly types?: readonly FindingType[];
    readonly contextOverride?: string;
    readonly backend: BackendChoice;
    readonly model?: string;
    readonly thinking?: string;
  }) => {
    readonly reviewEngine: ReviewEngineAdapter;
    readonly storyEngine: StoryEngineAdapter;
    readonly recapEngine: RecapEngineAdapter;
  };
  /** Optional notification emitter (used to send MCP `notifications/progress` over stdio). */
  readonly notify?: (notification: JsonRpcNotification) => void;
}

const READ_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'dad_review',
    description:
      'Run dad verified PR/branch code review (3 specialist lenses + second-look verification + base-commit rules + caller impact). Supports GitHub PR refs ("owner/repo#123", URL), "local" (current git branch), or "demo" (offline fixture).',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'PR URL, owner/repo#123, #123, "local" (default), or "demo".',
        },
        base: { type: 'string', description: 'Base git ref for local reviews (e.g. "main" or "origin/main").' },
        quick: { type: 'boolean', description: 'Run 1 general lens instead of 3 specialist lenses.' },
        noAi: { type: 'boolean', description: 'Deterministic diff signals only (zero LLM calls).' },
        noCache: { type: 'boolean', description: 'Bypass ~/.cache/dad disk cache.' },
        noTools: { type: 'boolean', description: 'Disable read/grep/find codebase tools and review diff only.' },
        impact: { type: 'string', enum: ['signals', 'model'], description: 'Impact scoring mode (default: signals).' },
        types: {
          type: 'array',
          items: { type: 'string', enum: ['logic', 'syntax', 'style'] },
          description: 'Finding categories to check (default: ["logic"]).',
        },
        context: { type: 'string', description: 'Optional extra PR intent or scope context.' },
        backend: { type: 'string', enum: ['auto', 'pi', 'claude', 'codex', 'anthropic', 'openai'] },
        model: { type: 'string', description: 'Optional model override.' },
        thinking: { type: 'string', description: 'Optional thinking budget override.' },
        cwd: { type: 'string', description: 'Optional repo working directory.' },
      },
    },
  },
  {
    name: 'dad_story',
    description:
      'Generate dad martini-glass PR Overview: verdict, TL;DR, risk-ordered semantic chapters with stable content-hashed chapterKeys, hunk notes, and any uncovered hunks.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'PR URL, owner/repo#123, #123, "local" (default), or "demo".' },
        base: { type: 'string', description: 'Base git ref for local reviews.' },
        quick: { type: 'boolean', description: 'Use quick review pass when feeding story context.' },
        noAi: { type: 'boolean', description: 'Deterministic heuristic chapters (zero LLM calls).' },
        noCache: { type: 'boolean', description: 'Bypass disk cache.' },
        backend: { type: 'string', enum: ['auto', 'pi', 'claude', 'codex', 'anthropic', 'openai'] },
        model: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'dad_recap',
    description:
      'Generate on-demand PR Recap: goal, state of play, cited decisions, blockers, mental model, how to help, and verified local coding agent session intent (Claude Code, Pi, Codex).',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'PR URL, owner/repo#123, #123, "local" (default), or "demo".' },
        base: { type: 'string', description: 'Base git ref for local reviews.' },
        noAi: { type: 'boolean', description: 'Deterministic recap without LLM synthesis.' },
        noCache: { type: 'boolean', description: 'Bypass disk cache.' },
        backend: { type: 'string', enum: ['auto', 'pi', 'claude', 'codex', 'anthropic', 'openai'] },
        model: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'dad_dashboard',
    description:
      'Query PRs across built-in and custom ~/.config/dad/config.json dashboard tabs (Needs Review, Assigned, This Repo, or custom GitHub search filters) with local review progress badges (zero LLM calls).',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          description: 'Tab number ("1", "2"), id ("needs-review", "assigned", "repo"), or title substring.',
        },
        query: {
          type: 'string',
          description: 'Optional raw GitHub PR search query override (e.g. "is:pr is:open review-requested:@me").',
        },
        cwd: { type: 'string', description: 'Working directory used to infer default repository.' },
      },
    },
  },
  {
    name: 'dad_pr_state',
    description:
      'Inspect live GitHub PR metadata, CI checks, review-round status, inline review threads (with GraphQL threadNodeIds), and local dad triage/draft state (zero LLM calls).',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'PR URL, owner/repo#123, #123, or "demo".' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'dad_triage',
    description:
      'Update LOCAL dad reviewer state only (~/.local/state/dad/review-state.json): triage a finding by fingerprint, mark a chapter reviewed by chapterKey, or stage/unstage inline draft comments for the human to submit in the dad TUI. Never writes to GitHub.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['pr', 'action'],
      properties: {
        pr: { type: 'string', description: 'Canonical PR key "owner/repo#number" (or URL / #number).' },
        action: {
          type: 'string',
          enum: ['triage_finding', 'toggle_chapter', 'stage_draft', 'unstage_draft', 'clear_drafts'],
        },
        fingerprint: { type: 'string', description: 'Finding fingerprint for action="triage_finding".' },
        status: { type: 'string', enum: ['open', 'dismissed', 'addressed'] },
        finding: {
          type: 'object',
          description:
            'Optional finding summary ({ priority, type, path, title, lens? }) recorded when status="dismissed" to inform future repo reviews.',
          properties: {
            priority: { type: 'string', enum: ['P0', 'P1', 'P2'] },
            type: { type: 'string', enum: ['logic', 'syntax', 'style'] },
            path: { type: 'string' },
            title: { type: 'string' },
            lens: { type: 'string' },
          },
        },
        chapterKey: { type: 'string', description: 'Stable content-hash chapter key for action="toggle_chapter".' },
        reviewed: { type: 'boolean', description: 'Explicit reviewed boolean (omit to toggle).' },
        path: { type: 'string', description: 'File path for action="stage_draft".' },
        line: { type: 'number', description: 'Diff line number for action="stage_draft".' },
        startLine: { type: 'number', description: 'Optional multi-line range start for action="stage_draft".' },
        side: { type: 'string', enum: ['LEFT', 'RIGHT'], description: 'Diff side (default: RIGHT).' },
        body: { type: 'string', description: 'Draft comment markdown for action="stage_draft".' },
        draftId: { type: 'string', description: 'Draft id for action="unstage_draft".' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'dad_threads',
    description: 'Score open CodeRabbit review threads on a GitHub PR with zero LLM calls.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['pr'],
      properties: {
        pr: { type: 'string', description: 'PR URL, owner/repo#123, or #123.' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'dad_open_drafts',
    description:
      'List local branch review drafts awaiting coding-agent action (local desk handoff only; refuses GitHub PR targets whose comments belong on GitHub). Optionally polls briefly with waitMs.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pr: {
          type: 'string',
          description: 'Local branch key ("local" or "local:<branch>"). GitHub PR targets are refused.',
        },
        waitMs: {
          type: 'number',
          description: 'Optional bounded poll wait in milliseconds (0..30000) when no drafts are currently open.',
        },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'dad_reply_draft',
    description:
      'Append a reply to a local staged draft comment and flip turn ownership (agent reply hands back to reviewer; reviewer follow-up hands back to agent). Local state only; never writes to GitHub.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['draftId', 'body'],
      properties: {
        pr: {
          type: 'string',
          description: 'Local branch key ("local" or "local:<branch>"). Defaults to "local".',
        },
        draftId: { type: 'string', description: 'Staged draft ID returned by dad_open_drafts or dad_triage.' },
        body: { type: 'string', description: 'Reply markdown body.' },
        author: {
          type: 'string',
          enum: ['agent', 'reviewer'],
          description: 'Who authored this reply (default: "agent").',
        },
        cwd: { type: 'string' },
      },
    },
  },
];

const WRITE_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'dad_post_comment',
    description:
      'Publish an inline PR comment or thread reply to GitHub (requires `dad mcp --allow-github-writes`). Automatically enforces dad:<fingerprint> deduplication when findingFingerprint is provided.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['pr', 'path', 'line', 'body'],
      properties: {
        pr: { type: 'string', description: 'PR URL, owner/repo#123, or #123.' },
        path: { type: 'string', description: 'Repo-relative file path.' },
        line: { type: 'number', description: 'Target diff line number.' },
        side: { type: 'string', enum: ['LEFT', 'RIGHT'], description: 'Diff side (default: RIGHT).' },
        startLine: { type: 'number', description: 'Optional multi-line range start.' },
        startSide: { type: 'string', enum: ['LEFT', 'RIGHT'] },
        body: { type: 'string', description: 'Markdown comment body.' },
        inReplyToId: { type: 'number', description: 'Existing GitHub comment ID when replying to a thread.' },
        findingFingerprint: {
          type: 'string',
          description:
            'Optional finding fingerprint; embeds dad:<fp> marker and skips if an open thread already has it.',
        },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'dad_submit_review',
    description:
      'Submit a batched GitHub PR review (APPROVE, REQUEST_CHANGES, or COMMENT), optionally flushing local staged drafts from ~/.local/state/dad/review-state.json (requires `dad mcp --allow-github-writes`).',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['pr', 'event'],
      properties: {
        pr: { type: 'string', description: 'PR URL, owner/repo#123, or #123.' },
        event: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] },
        body: { type: 'string', description: 'Top-level review summary body.' },
        includeStagedDrafts: {
          type: 'boolean',
          description:
            'Include and clear local staged drafts from ~/.local/state/dad/review-state.json (default: true).',
        },
        comments: {
          type: 'array',
          description: 'Optional additional inline review comments to batch.',
          items: {
            type: 'object',
            required: ['path', 'line', 'body'],
            properties: {
              path: { type: 'string' },
              line: { type: 'number' },
              side: { type: 'string', enum: ['LEFT', 'RIGHT'] },
              startLine: { type: 'number' },
              startSide: { type: 'string', enum: ['LEFT', 'RIGHT'] },
              body: { type: 'string' },
            },
          },
        },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'dad_resolve_thread',
    description:
      'Resolve or unresolve a GitHub pull request review thread via GraphQL (requires `dad mcp --allow-github-writes`).',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['pr', 'threadNodeId', 'resolve'],
      properties: {
        pr: { type: 'string', description: 'PR URL, owner/repo#123, or #123.' },
        threadNodeId: { type: 'string', description: 'GitHub GraphQL PRRT_... review thread node ID.' },
        resolve: { type: 'boolean', description: 'true to resolve, false to unresolve.' },
        cwd: { type: 'string' },
      },
    },
  },
];

const RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: 'dad://config',
    name: 'dad configuration',
    description: 'Resolved ~/.config/dad/config.json settings and dashboard filter tabs.',
    mimeType: 'application/json',
  },
  {
    uri: 'dad://state',
    name: 'dad local review state',
    description: 'Local finding triage, reviewed chapter keys, and staged inline drafts across PRs.',
    mimeType: 'application/json',
  },
  {
    uri: 'dad://doctor',
    name: 'dad environment diagnostics',
    description: 'GitHub auth status, detected AI model backends, repo context, and XDG paths.',
    mimeType: 'application/json',
  },
];

function asString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function asBool(val: unknown): boolean | undefined {
  return typeof val === 'boolean' ? val : undefined;
}

function asNum(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function parseTypesArg(val: unknown): readonly FindingType[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const valid = new Set<FindingType>(['logic', 'syntax', 'style']);
  const out = val.filter((v): v is FindingType => typeof v === 'string' && valid.has(v as FindingType));
  return out.length > 0 ? out : undefined;
}

function parseBackendArg(val: unknown, fallback: BackendChoice): BackendChoice {
  if (
    val === 'auto' ||
    val === 'pi' ||
    val === 'claude' ||
    val === 'codex' ||
    val === 'anthropic' ||
    val === 'openai'
  ) {
    return val;
  }
  return fallback;
}

const MAX_STORED_DISMISSALS = 200;
const MAX_DESK_WAIT_MS = 30_000;

/** Drafts whose turn belongs to the coding agent (no replies yet, or latest reply came from the human reviewer). */
export function draftsAwaitingAgent(drafts: readonly StagedDraftComment[]): StagedDraftComment[] {
  return drafts.filter((d) => {
    if (!d.body.trim()) return false;
    const last = d.replies?.[d.replies.length - 1];
    return !last || last.author === 'reviewer';
  });
}

function isLocalDeskTarget(prInput: string | undefined): boolean {
  if (!prInput || prInput === 'local' || prInput.startsWith('local:')) return true;
  return false;
}

function assertLocalDeskTarget(prInput: string | undefined, toolName: string): string {
  const normalized = prInput?.trim() || 'local';
  if (!isLocalDeskTarget(normalized)) {
    throw new Error(
      `${toolName} is only for local branch review handoff ("local"); "${normalized}" targets a GitHub PR whose review comments belong on GitHub.`,
    );
  }
  return normalized;
}

function formatDeskBrief(drafts: readonly StagedDraftComment[]): string {
  if (drafts.length === 0) return 'No local review drafts awaiting agent action.';
  const lines = drafts.map((d) => {
    const loc = d.startLine !== undefined ? `${d.path}:${d.startLine}-${d.line}` : `${d.path}:${d.line}`;
    const sideNote = d.side === 'LEFT' ? ' [LEFT/deletion]' : '';
    const history = (d.replies ?? [])
      .map((r) => `  ${r.author === 'agent' ? 'You answered' : 'Reviewer answered'}: ${r.body}`)
      .join('\n');
    return `[${d.id}] ${loc}${sideNote}\n${d.body}${history ? `\n${history}` : ''}`;
  });
  return `${lines.join('\n\n')}\n\nAddress each draft, verify your changes, call dad_reply_draft for each id, then call dad_open_drafts again.`;
}

function summarizeLocalState(state: LocalReviewState): {
  readonly reviewedChapters: number;
  readonly stagedDrafts: number;
  readonly triagedFindings: number;
} {
  return {
    reviewedChapters: state.reviewedChapterKeys.length,
    stagedDrafts: state.stagedDrafts.length,
    triagedFindings: Object.values(state.findingTriage).filter((v) => v !== 'open').length,
  };
}

export class DadMcpServer {
  readonly #options: DadMcpServerOptions;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #defaultCwd: string;
  readonly #allowGithubWrites: boolean;
  readonly #stateStore: LocalStateStore;
  readonly #notify?: (notification: JsonRpcNotification) => void;

  constructor(options: DadMcpServerOptions = {}) {
    this.#options = options;
    this.#env = options.env ?? process.env;
    this.#defaultCwd = options.cwd ?? process.cwd();
    this.#allowGithubWrites = Boolean(options.allowGithubWrites);
    this.#stateStore = options.stateStore ?? new FileStateStore(defaultStatePath(this.#env));
    this.#notify = options.notify;
  }

  listTools(): readonly McpToolDefinition[] {
    return this.#allowGithubWrites ? [...READ_TOOLS, ...WRITE_TOOLS] : [...READ_TOOLS];
  }

  listResources(): readonly McpResourceDefinition[] {
    return RESOURCES;
  }

  async handleMessage(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;

    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
      return null;
    }

    try {
      if (msg.method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: 'dad',
              version: DAD_MCP_VERSION,
            },
            instructions:
              'dad combines Diff Dad PR comprehension (story chapters, recap, verified local session intent) with a 3-lens + second-look verified review engine and local triage store. Prefer staging drafts locally with dad_triage unless --allow-github-writes was enabled.',
          },
        };
      }

      if (msg.method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (msg.method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: this.listTools() } };
      }

      if (msg.method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: this.listResources() } };
      }

      if (msg.method === 'resources/read') {
        const uri = asString(msg.params?.['uri']);
        if (!uri) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'resources/read requires params.uri' } };
        }
        const content = await this.#readResource(uri);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(content, null, 2) }],
          },
        };
      }

      if (msg.method === 'tools/call') {
        const name = asString(msg.params?.['name']);
        const args = (msg.params?.['arguments'] as Record<string, unknown> | undefined) ?? {};
        const meta = (msg.params?.['_meta'] as Record<string, unknown> | undefined) ?? undefined;
        const progressToken =
          typeof meta?.['progressToken'] === 'string' || typeof meta?.['progressToken'] === 'number'
            ? meta['progressToken']
            : undefined;
        if (!name) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call requires params.name' } };
        }
        try {
          const data = await this.#callTool(name, args, progressToken);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
            },
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: message }],
            },
          };
        }
      }

      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  #emitProgress(token: string | number | undefined, step: number, event: ProgressEvent): void {
    if (token === undefined || !this.#notify) return;
    this.#notify({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken: token,
        progress: step,
        message: `[${event.stage}:${event.state}] ${event.label}`,
      },
    });
  }

  async #resolveRepo(cwd: string): Promise<RepoSlug | null> {
    return inferRepoFromGit(cwd).catch(() => null);
  }

  async #resolveTarget(
    targetRaw: string | undefined,
    base: string | undefined,
    cwd: string,
  ): Promise<{
    readonly mode: 'demo' | 'local' | 'github';
    readonly github: GitHubSyncAdapter;
    readonly demoEngines?: ReturnType<typeof createDemoEngines>;
    readonly prRef?: ParsedPrRef;
  }> {
    const target = (targetRaw ?? 'local').trim();
    if (target === 'demo') {
      const bundle = buildDemoFixture();
      return {
        mode: 'demo',
        github: new FakeGitHubSyncAdapter(bundle.snapshot),
        demoEngines: createDemoEngines(bundle),
      };
    }
    if (target === 'local' || target === '') {
      return {
        mode: 'local',
        github: new LocalGitSyncAdapter({
          cwd,
          ...(base ? { base } : {}),
        }),
      };
    }
    const defaultRepo = await this.#resolveRepo(cwd);
    const parsed = parsePrRef(target, defaultRepo);
    if (!parsed) {
      throw new Error(
        `Could not parse PR reference "${target}". Pass owner/repo#123, a GitHub PR URL, "local", or "demo".`,
      );
    }
    const token = await resolveGitHubToken({ env: this.#env });
    const github = this.#options.githubFactory
      ? this.#options.githubFactory(parsed, token)
      : new GhGitHubSyncAdapter({
          token,
          owner: parsed.owner,
          repo: parsed.repo,
          number: parsed.number,
          ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
        });
    return { mode: 'github', github, prRef: parsed };
  }

  #buildEngines(opts: {
    readonly github: GitHubSyncAdapter;
    readonly cwd: string;
    readonly noAi: boolean;
    readonly noCache: boolean;
    readonly quick: boolean;
    readonly noTools: boolean;
    readonly impact: 'signals' | 'model';
    readonly types?: readonly FindingType[];
    readonly contextOverride?: string;
    readonly backend: BackendChoice;
    readonly model?: string;
    readonly thinking?: string;
    readonly dismissals?: readonly DismissalRecord[];
  }): {
    readonly reviewEngine: ReviewEngineAdapter;
    readonly storyEngine: StoryEngineAdapter;
    readonly recapEngine: RecapEngineAdapter;
  } {
    if (this.#options.engineFactory) {
      return this.#options.engineFactory(opts);
    }
    if (opts.noAi) {
      return {
        reviewEngine: new HeuristicReviewEngine(),
        storyEngine: new HeuristicStoryEngine(),
        recapEngine: new LiveRecapEngine({ host: null, github: opts.github, cwd: opts.cwd }),
      };
    }

    let host = null;
    let modelKey = 'heuristic';
    try {
      host = createModelHost({
        backend: opts.backend,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.thinking ? { thinking: opts.thinking } : {}),
        runtime: {
          env: this.#env,
          ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
        },
      });
      modelKey = `${host.backend}:${host.model ?? 'default'}:${opts.quick ? 'quick' : 'full'}:${opts.noTools ? 'notools' : 'tools'}:${opts.impact}`;
    } catch (err) {
      if (opts.backend !== 'auto') throw err;
    }

    const rawReview: ReviewEngineAdapter = host
      ? new LiveReviewEngine({
          backend: host.backend,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.thinking ? { thinking: opts.thinking } : {}),
          cwd: opts.cwd,
          github: opts.github,
          quick: opts.quick,
          noTools: opts.noTools,
          impact: opts.impact,
          ...(opts.types ? { types: opts.types } : {}),
          ...(opts.contextOverride ? { contextOverride: opts.contextOverride } : {}),
          ...(opts.dismissals?.length ? { dismissals: opts.dismissals } : {}),
          runtime: {
            env: this.#env as NodeJS.ProcessEnv,
            ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
          },
        })
      : new HeuristicReviewEngine();
    const rawStory: StoryEngineAdapter = host
      ? new LiveStoryEngine({ host, cwd: opts.cwd })
      : new HeuristicStoryEngine();
    const rawRecap: RecapEngineAdapter = new LiveRecapEngine({
      host,
      github: opts.github,
      cwd: opts.cwd,
    });

    if (opts.noCache || !host) {
      return { reviewEngine: rawReview, storyEngine: rawStory, recapEngine: rawRecap };
    }
    const cache = new ReviewDiskCache(defaultCacheDir(this.#env));
    return withDiskCache({
      cache,
      modelKey,
      reviewEngine: rawReview,
      storyEngine: rawStory,
      recapEngine: rawRecap,
    });
  }

  async #readResource(uri: string): Promise<unknown> {
    if (uri === 'dad://config') {
      const loaded = await loadDadConfig({ env: this.#env });
      const repo = await this.#resolveRepo(this.#defaultCwd);
      return {
        path: loaded.path,
        exists: loaded.exists,
        ...(loaded.warning ? { warning: loaded.warning } : {}),
        config: loaded.config,
        tabs: buildDashboardSections(loaded.config, repo),
      };
    }

    if (uri === 'dad://state') {
      const path = defaultStatePath(this.#env);
      try {
        const raw = await readFile(path, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, LocalReviewState>;
        const entries = Object.entries(parsed).map(([prKey, state]) => ({
          prKey,
          ...summarizeLocalState(state),
          stagedDraftsDetail: state.stagedDrafts,
        }));
        return { path, count: entries.length, prs: entries };
      } catch {
        return { path, count: 0, prs: [] };
      }
    }

    if (uri === 'dad://doctor') {
      const loaded = await loadDadConfig({ env: this.#env });
      const repo = await this.#resolveRepo(this.#defaultCwd);
      const doc = doctorBackends({ env: this.#env });
      let githubAuthenticated = false;
      try {
        await resolveGitHubToken({ env: this.#env });
        githubAuthenticated = true;
      } catch {
        githubAuthenticated = false;
      }
      return {
        node: process.version,
        allowGithubWrites: this.#allowGithubWrites,
        githubAuthenticated,
        repo,
        configPath: loaded.path,
        configExists: loaded.exists,
        statePath: defaultStatePath(this.#env),
        cacheDir: defaultCacheDir(this.#env),
        detectedBackend: doc.detected,
        backends: doc.entries,
      };
    }

    throw new Error(`Unknown dad MCP resource URI: ${uri}`);
  }

  async #callTool(
    name: string,
    args: Record<string, unknown>,
    progressToken?: string | number,
  ): Promise<Record<string, unknown>> {
    const cwd = asString(args['cwd']) ?? this.#defaultCwd;
    const backend = parseBackendArg(args['backend'], this.#options.defaultBackend ?? 'auto');
    const model = asString(args['model']) ?? this.#options.defaultModel;
    const thinking = asString(args['thinking']) ?? this.#options.defaultThinking;
    const noAi = asBool(args['noAi']) ?? Boolean(this.#options.defaultNoAi);
    const noCache = asBool(args['noCache']) ?? false;
    const quick = asBool(args['quick']) ?? false;
    const noTools = asBool(args['noTools']) ?? false;
    const impact: 'signals' | 'model' = args['impact'] === 'model' ? 'model' : 'signals';
    const types = parseTypesArg(args['types']);
    const contextOverride = asString(args['context']);

    let progressStep = 0;
    const onProgress = (event: ProgressEvent): void => {
      progressStep += 1;
      this.#emitProgress(progressToken, progressStep, event);
    };

    if (name === 'dad_review') {
      const resolved = await this.#resolveTarget(asString(args['target']), asString(args['base']), cwd);
      onProgress({ stage: 'github', label: 'fetching target snapshot', state: 'start' });
      const snapshot = await resolved.github.fetchSnapshot();
      onProgress({ stage: 'github', label: `fetched ${snapshot.files.length} file(s)`, state: 'done' });
      const prKey = `${snapshot.pr.owner}/${snapshot.pr.repo}#${snapshot.pr.number}`;
      const localState = await this.#stateStore.load(prKey);
      const engines =
        resolved.demoEngines ??
        this.#buildEngines({
          github: resolved.github,
          cwd,
          noAi,
          noCache,
          quick,
          noTools,
          impact,
          ...(types ? { types } : {}),
          ...(contextOverride ? { contextOverride } : {}),
          ...(localState.dismissals?.length ? { dismissals: localState.dismissals } : {}),
          backend,
          ...(model ? { model } : {}),
          ...(thinking ? { thinking } : {}),
        });
      const review = await engines.reviewEngine.runReview(snapshot, onProgress);
      return {
        pr: snapshot.pr,
        prKey,
        score: review.score,
        impact: review.impact,
        ...(review.effort ? { effort: review.effort } : {}),
        findings: review.findings.map((f) => ({
          ...f,
          localStatus: localState.findingTriage[f.fingerprint] ?? 'open',
        })),
        sources: review.sources,
      };
    }

    if (name === 'dad_story') {
      const resolved = await this.#resolveTarget(asString(args['target']), asString(args['base']), cwd);
      const snapshot = await resolved.github.fetchSnapshot();
      const engines =
        resolved.demoEngines ??
        this.#buildEngines({
          github: resolved.github,
          cwd,
          noAi,
          noCache,
          quick,
          noTools,
          impact,
          backend,
          ...(model ? { model } : {}),
          ...(thinking ? { thinking } : {}),
        });
      const review = await engines.reviewEngine.runReview(snapshot, onProgress);
      const story = await engines.storyEngine.generateStory(snapshot, review, onProgress);
      const uncoveredHunks = computeUncoveredHunks(snapshot.files, story.chapters);
      const prKey = `${snapshot.pr.owner}/${snapshot.pr.repo}#${snapshot.pr.number}`;
      const localState = await this.#stateStore.load(prKey);
      return {
        pr: snapshot.pr,
        prKey,
        score: review.score,
        verdict: story.verdict,
        tldr: story.tldr,
        narratedSha: story.narratedSha,
        chapters: story.chapters.map((ch) => ({
          ...ch,
          reviewedLocally: localState.reviewedChapterKeys.includes(ch.key),
        })),
        uncoveredHunks,
      };
    }

    if (name === 'dad_recap') {
      const resolved = await this.#resolveTarget(asString(args['target']), asString(args['base']), cwd);
      const snapshot = await resolved.github.fetchSnapshot();
      const engines =
        resolved.demoEngines ??
        this.#buildEngines({
          github: resolved.github,
          cwd,
          noAi,
          noCache,
          quick,
          noTools,
          impact,
          backend,
          ...(model ? { model } : {}),
          ...(thinking ? { thinking } : {}),
        });
      const { recap, traces } = await engines.recapEngine.generateRecap(snapshot);
      return {
        pr: snapshot.pr,
        recap,
        traces,
      };
    }

    if (name === 'dad_dashboard') {
      const loaded = await loadDadConfig({ env: this.#env });
      const repo = await this.#resolveRepo(cwd);
      const sections = buildDashboardSections(loaded.config, repo);
      const rawQuery = asString(args['query']);
      const tabArg = asString(args['tab']);
      let active: DashboardSection = sections[0]!;
      if (rawQuery) {
        active = {
          id: 'custom-query',
          title: 'Query',
          kind: 'search',
          query: rawQuery,
          limit: 30,
          excludeArchived: true,
          custom: true,
        };
      } else if (tabArg) {
        const idx = Number.parseInt(tabArg, 10);
        if (Number.isInteger(idx) && idx >= 1 && idx <= sections.length) {
          active = sections[idx - 1]!;
        } else {
          const lower = tabArg.toLowerCase();
          const matched = sections.find((s) => s.id.toLowerCase() === lower || s.title.toLowerCase().includes(lower));
          if (matched) active = matched;
        }
      }
      const token = await resolveGitHubToken({ env: this.#env });
      const res: SearchSectionResult = this.#options.fetchSection
        ? await this.#options.fetchSection(active, token)
        : await searchDashboardPrs({
            token,
            section: active,
            ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
          });
      const enriched = await Promise.all(
        res.prs.map(async (pr: OpenPrSummary) => {
          const prKey = `${pr.owner}/${pr.repo}#${pr.number}`;
          const local = await this.#stateStore.load(prKey);
          return { ...pr, prKey, local: summarizeLocalState(local) };
        }),
      );
      return {
        tabs: sections,
        activeTab: active,
        prs: enriched,
        ...(res.rateLimitRemaining !== undefined ? { rateLimitRemaining: res.rateLimitRemaining } : {}),
      };
    }

    if (name === 'dad_pr_state') {
      const target = asString(args['target']);
      if (!target) throw new Error('dad_pr_state requires `target`.');
      const resolved = await this.#resolveTarget(target, undefined, cwd);
      const snapshot: PrSnapshot = await resolved.github.fetchSnapshot();
      const prKey = `${snapshot.pr.owner}/${snapshot.pr.repo}#${snapshot.pr.number}`;
      const localState = await this.#stateStore.load(prKey);
      const threads = buildInlineThreads({
        comments: snapshot.comments,
        prAuthor: snapshot.pr.author,
        resolutionByCommentId: snapshot.resolutionByCommentId,
        ...(snapshot.threadIdByCommentId ? { threadIdByCommentId: snapshot.threadIdByCommentId } : {}),
        headSha: snapshot.pr.headSha,
        lastNarratedSha: null,
        commits: snapshot.commits,
      });
      const round = deriveReviewRound({
        headSha: snapshot.pr.headSha,
        lastNarratedSha: null,
        comments: snapshot.comments,
        reviews: snapshot.reviews,
        commits: snapshot.commits,
        prAuthor: snapshot.pr.author,
        resolutionByCommentId: snapshot.resolutionByCommentId,
      });
      return {
        pr: snapshot.pr,
        prKey,
        checks: snapshot.checks,
        round,
        threads,
        reviews: snapshot.reviews,
        localState,
      };
    }

    if (name === 'dad_triage') {
      const prInput = asString(args['pr']);
      const action = asString(args['action']);
      if (!prInput || !action) throw new Error('dad_triage requires `pr` and `action`.');
      const defaultRepo = await this.#resolveRepo(cwd);
      const parsedPr = parsePrRef(prInput, defaultRepo);
      const prKey = parsedPr ? `${parsedPr.owner}/${parsedPr.repo}#${parsedPr.number}` : prInput;
      const cur = await this.#stateStore.load(prKey);
      let next: LocalReviewState = cur;

      if (action === 'triage_finding') {
        const fp = asString(args['fingerprint']);
        const status = asString(args['status']) as LocalTriageStatus | undefined;
        if (!fp || (status !== 'open' && status !== 'dismissed' && status !== 'addressed')) {
          throw new Error('triage_finding requires `fingerprint` and `status` ("open" | "dismissed" | "addressed").');
        }
        let nextDismissals = cur.dismissals;
        const rawFinding = args['finding'];
        if (status === 'dismissed' && typeof rawFinding === 'object' && rawFinding !== null) {
          const rec = rawFinding as Record<string, unknown>;
          const fPath = asString(rec['path']);
          const fTitle = asString(rec['title']);
          const fPriority =
            rec['priority'] === 'P0' || rec['priority'] === 'P1' || rec['priority'] === 'P2'
              ? (rec['priority'] as Priority)
              : 'P2';
          const fType =
            rec['type'] === 'logic' || rec['type'] === 'syntax' || rec['type'] === 'style'
              ? (rec['type'] as FindingType)
              : 'logic';
          const fLens = asString(rec['lens']);
          if (fPath && fTitle) {
            const entry = createDismissalRecord({
              priority: fPriority,
              type: fType,
              path: fPath,
              title: fTitle,
              ...(fLens ? { lens: fLens } : {}),
              dismissedAt: new Date().toISOString(),
            });
            nextDismissals = [entry, ...(cur.dismissals ?? [])].slice(0, MAX_STORED_DISMISSALS);
          }
        }
        next = {
          ...cur,
          findingTriage: { ...cur.findingTriage, [fp]: status },
          ...(nextDismissals !== undefined ? { dismissals: nextDismissals } : {}),
        };
      } else if (action === 'toggle_chapter') {
        const key = asString(args['chapterKey']);
        if (!key) throw new Error('toggle_chapter requires `chapterKey`.');
        const has = cur.reviewedChapterKeys.includes(key);
        const want = asBool(args['reviewed']) ?? !has;
        const keys = want
          ? has
            ? cur.reviewedChapterKeys
            : [...cur.reviewedChapterKeys, key]
          : cur.reviewedChapterKeys.filter((k) => k !== key);
        next = { ...cur, reviewedChapterKeys: keys };
      } else if (action === 'stage_draft') {
        const path = asString(args['path']);
        const line = asNum(args['line']);
        const body = asString(args['body']);
        const side: 'LEFT' | 'RIGHT' = args['side'] === 'LEFT' ? 'LEFT' : 'RIGHT';
        const startLine = asNum(args['startLine']);
        if (!path || line === undefined || !body) {
          throw new Error('stage_draft requires `path`, `line`, and `body`.');
        }
        const draft: StagedDraftComment = {
          id: `mcp-draft-${Date.now()}-${cur.stagedDrafts.length + 1}`,
          path,
          line,
          side,
          ...(startLine !== undefined ? { startLine, startSide: side } : {}),
          body,
          createdAt: new Date().toISOString(),
        };
        next = { ...cur, stagedDrafts: [...cur.stagedDrafts, draft] };
      } else if (action === 'unstage_draft') {
        const draftId = asString(args['draftId']);
        if (!draftId) throw new Error('unstage_draft requires `draftId`.');
        next = { ...cur, stagedDrafts: cur.stagedDrafts.filter((d) => d.id !== draftId) };
      } else if (action === 'clear_drafts') {
        next = { ...cur, stagedDrafts: [] };
      } else {
        throw new Error(`Unknown dad_triage action "${action}".`);
      }

      await this.#stateStore.save(prKey, next);
      return { prKey, localState: next };
    }

    if (name === 'dad_threads') {
      const prInput = asString(args['pr']);
      if (!prInput) throw new Error('dad_threads requires `pr`.');
      const defaultRepo = await this.#resolveRepo(cwd);
      const parsed = parsePrRef(prInput, defaultRepo);
      if (!parsed) throw new Error(`Could not parse PR reference "${prInput}".`);
      const token = await resolveGitHubToken({ env: this.#env });
      const res = await scoreCodeRabbitThreads({
        token,
        pr: parsed,
        ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
      });
      return {
        pr: `${parsed.owner}/${parsed.repo}#${parsed.number}`,
        score: res.score,
        findings: res.findings,
        sources: res.sources,
      };
    }

    if (name === 'dad_open_drafts') {
      const key = assertLocalDeskTarget(asString(args['pr']), 'dad_open_drafts');
      const rawWait = asNum(args['waitMs']) ?? 0;
      const waitMs = Math.max(0, Math.min(rawWait, MAX_DESK_WAIT_MS));
      const deadline = Date.now() + waitMs;
      let awaiting = draftsAwaitingAgent((await this.#stateStore.load(key)).stagedDrafts);
      while (awaiting.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(200, Math.max(10, deadline - Date.now()))));
        awaiting = draftsAwaitingAgent((await this.#stateStore.load(key)).stagedDrafts);
      }
      return {
        prKey: key,
        count: awaiting.length,
        drafts: awaiting,
        brief: formatDeskBrief(awaiting),
      };
    }

    if (name === 'dad_reply_draft') {
      const key = assertLocalDeskTarget(asString(args['pr']), 'dad_reply_draft');
      const draftId = asString(args['draftId']);
      const body = asString(args['body']);
      const author: StagedDraftReply['author'] = args['author'] === 'reviewer' ? 'reviewer' : 'agent';
      if (!draftId || !body) throw new Error('dad_reply_draft requires `draftId` and `body`.');
      const cur = await this.#stateStore.load(key);
      const idx = cur.stagedDrafts.findIndex((d) => d.id === draftId);
      if (idx === -1) throw new Error(`Draft "${draftId}" was not found under "${key}".`);
      const reply: StagedDraftReply = { author, body, createdAt: new Date().toISOString() };
      const updatedDraft: StagedDraftComment = {
        ...cur.stagedDrafts[idx]!,
        replies: [...(cur.stagedDrafts[idx]!.replies ?? []), reply],
      };
      const nextDrafts = cur.stagedDrafts.map((d, i) => (i === idx ? updatedDraft : d));
      await this.#stateStore.save(key, { ...cur, stagedDrafts: nextDrafts });
      const remaining = draftsAwaitingAgent(nextDrafts).length;
      return {
        prKey: key,
        draft: updatedDraft,
        remainingAwaitingAgent: remaining,
        message:
          remaining > 0
            ? `Recorded ${author} reply on ${draftId}. ${remaining} draft(s) still awaiting agent action.`
            : `Recorded ${author} reply on ${draftId}. No drafts currently awaiting agent action.`,
      };
    }

    // Write tools require explicit opt-in (`--allow-github-writes`)
    if (name === 'dad_post_comment' || name === 'dad_submit_review' || name === 'dad_resolve_thread') {
      if (!this.#allowGithubWrites) {
        throw new Error(
          `Tool "${name}" writes to GitHub and is disabled by default. Restart the MCP server with \`dad mcp --allow-github-writes\` to enable outbound GitHub mutations, or use \`dad_triage\` with action="stage_draft" to stage comments locally.`,
        );
      }

      const prInput = asString(args['pr']);
      if (!prInput) throw new Error(`${name} requires \`pr\`.`);
      const resolved = await this.#resolveTarget(prInput, undefined, cwd);
      if (resolved.mode === 'local') {
        throw new Error(`${name} requires a GitHub PR target (not "local").`);
      }
      const snapshot = await resolved.github.fetchSnapshot();
      const prKey = `${snapshot.pr.owner}/${snapshot.pr.repo}#${snapshot.pr.number}`;

      if (name === 'dad_post_comment') {
        const path = asString(args['path']);
        const line = asNum(args['line']);
        const rawBody = asString(args['body']);
        const side: 'LEFT' | 'RIGHT' = args['side'] === 'LEFT' ? 'LEFT' : 'RIGHT';
        const startLine = asNum(args['startLine']);
        const startSide: 'LEFT' | 'RIGHT' = args['startSide'] === 'LEFT' ? 'LEFT' : side;
        const inReplyToId = asNum(args['inReplyToId']);
        const fp = asString(args['findingFingerprint']);
        if (!path || line === undefined || !rawBody) {
          throw new Error('dad_post_comment requires `path`, `line`, and `body`.');
        }
        if (fp) {
          const threads = buildInlineThreads({
            comments: snapshot.comments,
            prAuthor: snapshot.pr.author,
            resolutionByCommentId: snapshot.resolutionByCommentId,
            ...(snapshot.threadIdByCommentId ? { threadIdByCommentId: snapshot.threadIdByCommentId } : {}),
            headSha: snapshot.pr.headSha,
            lastNarratedSha: null,
            commits: snapshot.commits,
          });
          if (openFindingMarkers(threads).has(fp)) {
            return {
              posted: false,
              skippedDuplicate: true,
              marker: `dad:${fp}`,
              reason: `An unresolved GitHub thread already carries marker dad:${fp}.`,
            };
          }
        }
        const body = fp && !rawBody.includes(`dad:${fp}`) ? `${inlineMarker(fp)}\n${rawBody}` : rawBody;
        const comment = await resolved.github.postComment({
          path,
          line,
          side,
          ...(startLine !== undefined ? { startLine, startSide } : {}),
          body,
          commitId: snapshot.pr.headSha,
          ...(inReplyToId !== undefined ? { inReplyToId } : {}),
        });
        return { posted: true, prKey, comment };
      }

      if (name === 'dad_submit_review') {
        const event = asString(args['event']);
        if (event !== 'APPROVE' && event !== 'REQUEST_CHANGES' && event !== 'COMMENT') {
          throw new Error('dad_submit_review requires `event` ("APPROVE" | "REQUEST_CHANGES" | "COMMENT").');
        }
        const body = asString(args['body']) ?? '';
        const includeStaged = asBool(args['includeStagedDrafts']) ?? true;
        const localState = await this.#stateStore.load(prKey);
        const staged: BatchedReviewComment[] = includeStaged
          ? localState.stagedDrafts.map((d) => ({
              path: d.path,
              line: d.line,
              side: d.side,
              ...(d.startLine !== undefined ? { startLine: d.startLine, startSide: d.startSide ?? d.side } : {}),
              body: d.body,
            }))
          : [];
        const extraRaw = Array.isArray(args['comments']) ? (args['comments'] as Record<string, unknown>[]) : [];
        const extra: BatchedReviewComment[] = extraRaw
          .map((c) => {
            const p = asString(c['path']);
            const l = asNum(c['line']);
            const b = asString(c['body']);
            if (!p || l === undefined || !b) return null;
            const sd: 'LEFT' | 'RIGHT' = c['side'] === 'LEFT' ? 'LEFT' : 'RIGHT';
            const sl = asNum(c['startLine']);
            const ss: 'LEFT' | 'RIGHT' = c['startSide'] === 'LEFT' ? 'LEFT' : sd;
            return {
              path: p,
              line: l,
              side: sd,
              ...(sl !== undefined ? { startLine: sl, startSide: ss } : {}),
              body: b,
            };
          })
          .filter((x): x is BatchedReviewComment => x !== null);
        const comments = [...staged, ...extra];
        const submitted = await resolved.github.submitReview({
          event,
          body,
          commitId: snapshot.pr.headSha,
          comments,
        });
        if (includeStaged && localState.stagedDrafts.length > 0) {
          await this.#stateStore.save(prKey, { ...localState, stagedDrafts: [] });
        }
        return {
          submitted: true,
          prKey,
          event,
          flushedStagedDrafts: staged.length,
          review: submitted.review,
          comments: submitted.comments,
        };
      }

      if (name === 'dad_resolve_thread') {
        const threadNodeId = asString(args['threadNodeId']);
        const resolve = asBool(args['resolve']);
        if (!threadNodeId || resolve === undefined) {
          throw new Error('dad_resolve_thread requires `threadNodeId` and boolean `resolve`.');
        }
        if (!resolved.github.resolveThread) {
          throw new Error('GitHub adapter does not support GraphQL thread resolution.');
        }
        await resolved.github.resolveThread(threadNodeId, resolve);
        return { updated: true, prKey, threadNodeId, resolved: resolve };
      }
    }

    throw new Error(`Unknown dad MCP tool: "${name}"`);
  }
}

/**
 * Run the `dad mcp` JSON-RPC 2.0 stdio server until EOF.
 * Keeps `stdout` strictly pure JSON-RPC lines (never writes logs or ANSI escapes to stdout).
 */
export async function runDadMcpStdio(
  options: DadMcpServerOptions & {
    readonly stdin?: NodeJS.ReadableStream;
    readonly stdout?: { write(chunk: string): unknown };
    readonly stderr?: { write(chunk: string): unknown };
  } = {},
): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  const writeJson = (payload: JsonRpcResponse | JsonRpcNotification): void => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const server = new DadMcpServer({
    ...options,
    notify: (notification) => writeJson(notification),
  });

  // Handle both newline-delimited JSON-RPC (standard MCP stdio) and Content-Length framed streams.
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  let pendingContentLength: number | null = null;
  let bodyBuffer = '';
  const inFlight = new Set<Promise<void>>();

  const dispatchPayload = (rawJson: string): void => {
    const trimmed = rawJson.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch (err) {
      writeJson({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
      });
      return;
    }
    const task = server
      .handleMessage(parsed)
      .then((response) => {
        if (response) writeJson(response);
      })
      .catch((err) => {
        stderr.write(`dad mcp error: ${err instanceof Error ? err.message : String(err)}\n`);
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  for await (const line of rl) {
    if (pendingContentLength !== null) {
      if (line === '' && bodyBuffer.length === 0) continue;
      bodyBuffer += line;
      if (Buffer.byteLength(bodyBuffer, 'utf8') >= pendingContentLength) {
        const payload = bodyBuffer;
        pendingContentLength = null;
        bodyBuffer = '';
        dispatchPayload(payload);
      }
      continue;
    }

    const clMatch = /^Content-Length:\s*(\d+)\s*$/i.exec(line);
    if (clMatch) {
      pendingContentLength = Number.parseInt(clMatch[1]!, 10);
      bodyBuffer = '';
      continue;
    }
    if (/^Content-Type:/i.test(line)) continue;
    if (!line.trim()) continue;
    dispatchPayload(line);
  }

  await Promise.allSettled(inFlight);
  return 0;
}

export { EMPTY_LOCAL_STATE, MemoryStateStore };
