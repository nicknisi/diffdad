import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  BatchedReviewComment,
  GitHubSyncAdapter,
  InboundSyncEvent,
  PostCommentInput,
  SubmitReviewInput,
} from './adapters.ts';
import { createStyleKit, dadFaceInline } from './brand.ts';
import type { DashboardSection } from './config.ts';
import {
  parseDiff,
  parseGitHubRemoteUrl,
  parseLinkedIssues,
  validateCommentRange,
  type RepoSlug,
} from './diff-parser.ts';
import { fitStyled, sanitizeKeyInput, sanitizeOneLine } from './sanitize.ts';
import type { TuiIO } from './tui.ts';
import type {
  AccentId,
  CheckRun,
  DiffFile,
  ForcePushEvent,
  LinkedIssue,
  OpenPrSummary,
  PrComment,
  PrCommit,
  PrMetadata,
  PrReview,
  PrSnapshot,
} from './types.ts';

const execFileAsync = promisify(execFile);
const GITHUB_API = 'https://api.github.com';

export type FetchLike = typeof globalThis.fetch;

export type ExecRunner = (
  cmd: string,
  args: readonly string[],
  opts?: { readonly cwd?: string },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const defaultExec: ExecRunner = async (cmd, args, opts) => {
  const res = await execFileAsync(cmd, [...args], {
    cwd: opts?.cwd,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { stdout: String(res.stdout), stderr: String(res.stderr) };
};

/**
 * Resolve a GitHub token from env (`DIFFDAD_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`) or
 * `gh auth token`. Never echoed back to model subprocesses.
 */
export async function resolveGitHubToken(
  opts: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly exec?: ExecRunner;
  } = {},
): Promise<string> {
  const env = opts.env ?? process.env;
  for (const key of ['DIFFDAD_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  const exec = opts.exec ?? defaultExec;
  try {
    const { stdout } = await exec('gh', ['auth', 'token']);
    const token = stdout.trim();
    if (token) return token;
  } catch {
    // Fall through to clear error below.
  }
  throw new Error('No GitHub token found. Run `gh auth login` or set DIFFDAD_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN.');
}

/** Infer `{ owner, repo }` from the local git repo's `origin` remote. */
export async function inferRepoFromGit(
  cwd: string = process.cwd(),
  exec: ExecRunner = defaultExec,
): Promise<RepoSlug | null> {
  try {
    const { stdout } = await exec('git', ['remote', 'get-url', 'origin'], { cwd });
    return parseGitHubRemoteUrl(stdout.trim());
  } catch {
    return null;
  }
}

/** Normalize multi-line inline comment endpoints so `startLine < line` (GitHub requirement). */
function normalizeCommentRange(input: {
  readonly line: number;
  readonly side: 'LEFT' | 'RIGHT';
  readonly startLine?: number;
  readonly startSide?: 'LEFT' | 'RIGHT';
}): {
  readonly line: number;
  readonly side: 'LEFT' | 'RIGHT';
  readonly startLine?: number;
  readonly startSide?: 'LEFT' | 'RIGHT';
} {
  let endLine = input.line;
  let endSide = input.side;
  let startLine = input.startLine;
  let startSide = input.startSide;
  if (startLine !== undefined && startLine !== endLine && startLine > endLine) {
    const tmpLine = endLine;
    const tmpSide = endSide;
    endLine = startLine;
    endSide = startSide ?? endSide;
    startLine = tmpLine;
    startSide = tmpSide;
  }
  if (startLine === endLine) {
    return { line: endLine, side: endSide };
  }
  return {
    line: endLine,
    side: endSide,
    ...(startLine !== undefined ? { startLine, startSide: startSide ?? endSide } : {}),
  };
}

interface GhUser {
  readonly login?: string;
}

interface GhPullResponse {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly state: 'open' | 'closed';
  readonly draft: boolean;
  readonly merged: boolean;
  readonly html_url: string;
  readonly user: GhUser | null;
  readonly head: { readonly ref: string; readonly sha: string };
  readonly base: { readonly ref: string };
  readonly updated_at: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changed_files: number;
}

interface GhReviewComment {
  readonly id: number;
  readonly user: GhUser | null;
  readonly body: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly path: string;
  readonly line: number | null;
  readonly original_line: number | null;
  readonly side: 'LEFT' | 'RIGHT' | null;
  readonly start_line: number | null;
  readonly original_start_line: number | null;
  readonly start_side: 'LEFT' | 'RIGHT' | null;
  readonly in_reply_to_id?: number;
}

interface GhIssueComment {
  readonly id: number;
  readonly user: GhUser | null;
  readonly body: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface GhReviewResponse {
  readonly id: number;
  readonly user: GhUser | null;
  readonly state: string;
  readonly body: string | null;
  readonly submitted_at: string;
}

interface GhCommitResponse {
  readonly sha: string;
  readonly author: GhUser | null;
  readonly commit: {
    readonly message: string;
    readonly author?: { readonly name?: string; readonly date?: string };
    readonly committer?: { readonly date?: string };
  };
}

interface GhCheckRunsResponse {
  readonly check_runs?: readonly {
    readonly id: number;
    readonly name: string;
    readonly status: 'queued' | 'in_progress' | 'completed';
    readonly conclusion: string | null;
    readonly details_url: string | null;
    readonly output?: { readonly title?: string; readonly summary?: string };
  }[];
}

export interface GhGitHubSyncAdapterOptions {
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly viewerLogin?: string;
  readonly fetch?: FetchLike;
  readonly apiBase?: string;
  /** Optional background poll interval in ms used by `subscribe()` (default 0 = disabled). */
  readonly pollIntervalMs?: number;
}

/**
 * Pure-Node bidirectional GitHub REST + GraphQL sync adapter.
 * Supports ETag conditional PR checks, SHA-keyed diff caching, diff-hunk line guards before
 * inline writes, GraphQL thread resolution reads and mutations, and Recap metadata.
 */
export class GhGitHubSyncAdapter implements GitHubSyncAdapter {
  viewerLogin: string;
  readonly #token: string;
  readonly #owner: string;
  readonly #repo: string;
  readonly #number: number;
  readonly #fetch: FetchLike;
  readonly #apiBase: string;
  readonly #pollIntervalMs: number;
  #prEtag: string | null = null;
  #cachedPr: PrMetadata | null = null;
  #cachedDiffSha: string | null = null;
  #cachedRawDiff = '';
  #nextOptimisticCommentId = -1;
  #cachedFiles: readonly DiffFile[] = [];

  constructor(options: GhGitHubSyncAdapterOptions) {
    this.#token = options.token;
    this.#owner = options.owner;
    this.#repo = options.repo;
    this.#number = options.number;
    this.viewerLogin = options.viewerLogin ?? '';
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#apiBase = options.apiBase ?? GITHUB_API;
    this.#pollIntervalMs = options.pollIntervalMs ?? 0;
  }

  async #request(
    path: string,
    init: RequestInit = {},
    accept = 'application/vnd.github+json',
    allow304 = false,
  ): Promise<Response> {
    const url = path.startsWith('http') ? path : `${this.#apiBase}${path}`;
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.#token}`);
    headers.set('Accept', accept);
    headers.set('X-GitHub-Api-Version', '2022-11-28');
    if (!headers.has('User-Agent')) headers.set('User-Agent', 'dad-cli');

    const res = await this.#fetch(url, { ...init, headers });
    if (allow304 && res.status === 304) return res;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`GitHub API ${res.status} ${res.statusText} for ${path}: ${text.slice(0, 240)}`);
    }
    return res;
  }

  async #ensureViewerLogin(): Promise<string> {
    if (this.viewerLogin) return this.viewerLogin;
    try {
      const res = await this.#request('/user');
      const data = (await res.json()) as { readonly login?: string };
      this.viewerLogin = data.login ?? '';
    } catch {
      // Viewer login stays empty if token lacks /user access (e.g. GitHub Actions GITHUB_TOKEN).
    }
    return this.viewerLogin;
  }

  async #fetchPr(): Promise<PrMetadata> {
    const headers: Record<string, string> = {};
    if (this.#prEtag && this.#cachedPr) {
      headers['If-None-Match'] = this.#prEtag;
    }
    const res = await this.#request(
      `/repos/${this.#owner}/${this.#repo}/pulls/${this.#number}`,
      { headers },
      'application/vnd.github+json',
      true,
    );
    if (res.status === 304 && this.#cachedPr) {
      return this.#cachedPr;
    }
    const etag = res.headers.get('etag');
    if (etag) this.#prEtag = etag;
    const data = (await res.json()) as GhPullResponse;
    const pr: PrMetadata = {
      owner: this.#owner,
      repo: this.#repo,
      number: data.number,
      title: data.title,
      body: data.body ?? '',
      state: data.merged ? 'merged' : data.state === 'closed' ? 'closed' : 'open',
      draft: Boolean(data.draft),
      author: data.user?.login ?? '',
      branch: data.head.ref,
      base: data.base.ref,
      headSha: data.head.sha,
      additions: data.additions ?? 0,
      deletions: data.deletions ?? 0,
      changedFiles: data.changed_files ?? 0,
      url: data.html_url || `https://github.com/${this.#owner}/${this.#repo}/pull/${this.#number}`,
      updatedAt: data.updated_at,
    };
    this.#cachedPr = pr;
    return pr;
  }

  async #fetchDiff(headSha: string): Promise<{ readonly rawDiff: string; readonly files: readonly DiffFile[] }> {
    if (this.#cachedDiffSha === headSha && this.#cachedFiles.length > 0) {
      return { rawDiff: this.#cachedRawDiff, files: this.#cachedFiles };
    }
    const res = await this.#request(
      `/repos/${this.#owner}/${this.#repo}/pulls/${this.#number}`,
      {},
      'application/vnd.github.v3.diff',
    );
    const rawDiff = await res.text();
    const files = parseDiff(rawDiff);
    this.#cachedDiffSha = headSha;
    this.#cachedRawDiff = rawDiff;
    this.#cachedFiles = files;
    return { rawDiff, files };
  }

  async #fetchComments(): Promise<readonly PrComment[]> {
    const [reviewRes, issueRes] = await Promise.all([
      this.#request(`/repos/${this.#owner}/${this.#repo}/pulls/${this.#number}/comments?per_page=100`),
      this.#request(`/repos/${this.#owner}/${this.#repo}/issues/${this.#number}/comments?per_page=100`),
    ]);
    const reviewComments = (await reviewRes.json()) as readonly GhReviewComment[];
    const issueComments = (await issueRes.json()) as readonly GhIssueComment[];

    const out: PrComment[] = [];
    for (const c of reviewComments) {
      const line = c.line ?? c.original_line ?? undefined;
      const startLine = c.start_line ?? c.original_start_line ?? undefined;
      out.push({
        id: c.id,
        author: c.user?.login ?? '',
        body: c.body,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
        path: c.path,
        ...(line !== undefined ? { line } : {}),
        ...(c.side ? { side: c.side } : {}),
        ...(startLine !== undefined ? { startLine } : {}),
        ...(c.start_side ? { startSide: c.start_side } : {}),
        ...(c.in_reply_to_id !== undefined ? { inReplyToId: c.in_reply_to_id } : {}),
      });
    }
    for (const c of issueComments) {
      out.push({
        id: c.id,
        author: c.user?.login ?? '',
        body: c.body,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
      });
    }
    out.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id);
    return out;
  }

  async #fetchReviews(): Promise<readonly PrReview[]> {
    const res = await this.#request(`/repos/${this.#owner}/${this.#repo}/pulls/${this.#number}/reviews?per_page=100`);
    const data = (await res.json()) as readonly GhReviewResponse[];
    const validStates = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING']);
    const latestByUser = new Map<string, PrReview>();
    for (const r of data) {
      const login = r.user?.login ?? '';
      if (!login || !validStates.has(r.state)) continue;
      latestByUser.set(login, {
        id: r.id,
        user: login,
        state: r.state as PrReview['state'],
        ...(r.body ? { body: r.body } : {}),
        submittedAt: r.submitted_at,
      });
    }
    return [...latestByUser.values()];
  }

  async #fetchCommits(): Promise<readonly PrCommit[]> {
    const res = await this.#request(`/repos/${this.#owner}/${this.#repo}/pulls/${this.#number}/commits?per_page=100`);
    const data = (await res.json()) as readonly GhCommitResponse[];
    return data.map((c) => ({
      sha: c.sha,
      message: c.commit.message.split('\n')[0] ?? '',
      author: c.author?.login ?? c.commit.author?.name ?? '',
      committedAt: c.commit.committer?.date ?? c.commit.author?.date ?? '',
    }));
  }

  async #fetchChecks(ref: string): Promise<readonly CheckRun[]> {
    try {
      const res = await this.#request(`/repos/${this.#owner}/${this.#repo}/commits/${ref}/check-runs`);
      const data = (await res.json()) as GhCheckRunsResponse;
      const validConclusions = new Set(['success', 'failure', 'neutral', 'skipped', 'cancelled', 'timed_out']);
      return (data.check_runs ?? []).map((cr) => ({
        id: cr.id,
        name: cr.name,
        status: cr.status,
        conclusion:
          cr.conclusion && validConclusions.has(cr.conclusion) ? (cr.conclusion as CheckRun['conclusion']) : null,
        ...(cr.details_url ? { detailsUrl: cr.details_url } : {}),
        ...(cr.output?.title || cr.output?.summary
          ? { summary: [cr.output.title, cr.output.summary].filter(Boolean).join(': ') }
          : {}),
      }));
    } catch {
      return [];
    }
  }

  async #fetchThreadGraphql(): Promise<{
    readonly resolution: Map<number, boolean>;
    readonly threadIds: Map<number, string>;
  }> {
    const query = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          reviewThreads(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              isResolved
              comments(first: 50) { nodes { databaseId } }
            }
          }
        }
      }
    }`;
    const resolution = new Map<number, boolean>();
    const threadIds = new Map<number, string>();
    let cursor: string | null = null;
    try {
      for (let page = 0; page < 3; page++) {
        const res = await this.#request(`${this.#apiBase}/graphql`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query,
            variables: { owner: this.#owner, repo: this.#repo, number: this.#number, cursor },
          }),
        });
        const json = (await res.json()) as {
          readonly errors?: readonly unknown[];
          readonly data?: {
            readonly repository?: {
              readonly pullRequest?: {
                readonly reviewThreads?: {
                  readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
                  readonly nodes?: readonly {
                    readonly id?: string;
                    readonly isResolved?: boolean;
                    readonly comments?: { readonly nodes?: readonly { readonly databaseId?: number | null }[] };
                  }[];
                };
              };
            };
          };
        };
        if (Array.isArray(json.errors) && json.errors.length > 0) break;
        const threads = json.data?.repository?.pullRequest?.reviewThreads;
        if (!threads || !Array.isArray(threads.nodes)) break;
        for (const t of threads.nodes) {
          const isResolved = t.isResolved === true;
          for (const c of t.comments?.nodes ?? []) {
            if (typeof c.databaseId === 'number') {
              resolution.set(c.databaseId, isResolved);
              if (t.id) threadIds.set(c.databaseId, t.id);
            }
          }
        }
        if (!threads.pageInfo?.hasNextPage || !threads.pageInfo.endCursor) break;
        cursor = threads.pageInfo.endCursor;
      }
    } catch {
      // Degrade gracefully to heuristic resolution when GraphQL is unavailable.
    }
    return { resolution, threadIds };
  }

  async fetchSnapshot(): Promise<PrSnapshot> {
    await this.#ensureViewerLogin();
    const pr = await this.#fetchPr();
    const [diff, comments, reviews, commits, checks, gql] = await Promise.all([
      this.#fetchDiff(pr.headSha),
      this.#fetchComments(),
      this.#fetchReviews(),
      this.#fetchCommits(),
      this.#fetchChecks(pr.headSha),
      this.#fetchThreadGraphql(),
    ]);
    return {
      pr,
      files: diff.files,
      rawDiff: diff.rawDiff,
      commits,
      checks,
      comments,
      reviews,
      resolutionByCommentId: gql.resolution,
      threadIdByCommentId: gql.threadIds,
      source: 'github',
    };
  }

  async readBaseFile(path: string, baseRef: string): Promise<string | undefined> {
    const cleanPath = path.replace(/^\/+/, '');
    if (!cleanPath || cleanPath.includes('..')) return undefined;
    try {
      const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/');
      const res = await this.#request(
        `/repos/${this.#owner}/${this.#repo}/contents/${encodedPath}?ref=${encodeURIComponent(baseRef)}`,
        {},
        'application/vnd.github.raw+json',
      );
      return await res.text();
    } catch {
      return undefined;
    }
  }

  async postComment(input: PostCommentInput): Promise<PrComment> {
    if (input.inReplyToId !== undefined) {
      const res = await this.#request(`/repos/${this.#owner}/${this.#repo}/pulls/${this.#number}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: input.body, in_reply_to: input.inReplyToId }),
      });
      const data = (await res.json()) as GhReviewComment;
      return {
        id: data.id,
        author: data.user?.login ?? this.viewerLogin,
        body: data.body,
        createdAt: data.created_at,
        updatedAt: data.updated_at,
        path: data.path,
        ...(data.line !== null ? { line: data.line } : {}),
        ...(data.side ? { side: data.side } : {}),
        ...(data.in_reply_to_id !== undefined ? { inReplyToId: data.in_reply_to_id } : {}),
      };
    }

    const norm = normalizeCommentRange(input);
    if (this.#cachedFiles.length > 0) {
      const err = validateCommentRange(
        this.#cachedFiles,
        input.path,
        norm.line,
        norm.side,
        norm.startLine,
        norm.startSide,
      );
      if (err) throw new Error(err);
    }

    const payload: Record<string, unknown> = {
      body: input.body,
      commit_id: input.commitId,
      path: input.path,
      line: norm.line,
      side: norm.side,
    };
    if (norm.startLine !== undefined) {
      payload['start_line'] = norm.startLine;
      payload['start_side'] = norm.startSide ?? norm.side;
    }

    const res = await this.#request(`/repos/${this.#owner}/${this.#repo}/pulls/${this.#number}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await res.json()) as GhReviewComment;
    return {
      id: data.id,
      author: data.user?.login ?? this.viewerLogin,
      body: data.body,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
      path: data.path,
      ...(data.line !== null ? { line: data.line } : {}),
      ...(data.side ? { side: data.side } : {}),
      ...(data.start_line !== null ? { startLine: data.start_line } : {}),
      ...(data.start_side ? { startSide: data.start_side } : {}),
    };
  }

  async submitReview(input: SubmitReviewInput): Promise<{
    readonly review: PrReview;
    readonly comments: readonly PrComment[];
  }> {
    const ghComments = input.comments.map((cm: BatchedReviewComment) => {
      const norm = normalizeCommentRange(cm);
      if (this.#cachedFiles.length > 0) {
        const err = validateCommentRange(
          this.#cachedFiles,
          cm.path,
          norm.line,
          norm.side,
          norm.startLine,
          norm.startSide,
        );
        if (err) throw new Error(err);
      }
      const entry: Record<string, unknown> = {
        path: cm.path,
        line: norm.line,
        side: norm.side,
        body: cm.body,
      };
      if (norm.startLine !== undefined) {
        entry['start_line'] = norm.startLine;
        entry['start_side'] = norm.startSide ?? norm.side;
      }
      return entry;
    });

    const payload: Record<string, unknown> = {
      commit_id: input.commitId,
      event: input.event,
    };
    if (input.body.trim().length > 0) payload['body'] = input.body;
    if (ghComments.length > 0) payload['comments'] = ghComments;

    const res = await this.#request(`/repos/${this.#owner}/${this.#repo}/pulls/${this.#number}/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await res.json()) as GhReviewResponse;
    const now = data.submitted_at || new Date().toISOString();
    const stateMap: Record<SubmitReviewInput['event'], PrReview['state']> = {
      APPROVE: 'APPROVED',
      REQUEST_CHANGES: 'CHANGES_REQUESTED',
      COMMENT: 'COMMENTED',
    };
    const review: PrReview = {
      id: data.id,
      user: data.user?.login ?? this.viewerLogin,
      state: (data.state as PrReview['state']) || stateMap[input.event],
      ...(input.body ? { body: input.body } : {}),
      submittedAt: now,
    };
    // Re-fetch comments on next sync; return optimistic entries immediately for UI consistency.
    const comments: PrComment[] = input.comments.map((c) => ({
      id: this.#nextOptimisticCommentId--,
      author: this.viewerLogin,
      body: c.body,
      createdAt: now,
      updatedAt: now,
      path: c.path,
      line: c.line,
      side: c.side,
      ...(c.startLine !== undefined ? { startLine: c.startLine } : {}),
      ...(c.startSide !== undefined ? { startSide: c.startSide } : {}),
    }));
    return { review, comments };
  }

  async resolveThread(threadNodeId: string, resolve: boolean): Promise<void> {
    const mutation = resolve
      ? `mutation($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } } }`
      : `mutation($threadId: ID!) { unresolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } } }`;
    const res = await this.#request(`${this.#apiBase}/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: mutation, variables: { threadId: threadNodeId } }),
    });
    const json = (await res.json()) as { readonly errors?: readonly { readonly message?: string }[] };
    if (Array.isArray(json.errors) && json.errors.length > 0) {
      throw new Error(json.errors.map((e) => e.message ?? 'GraphQL error').join('; '));
    }
  }

  async fetchRecapExtras(): Promise<{
    readonly forcePushes: readonly ForcePushEvent[];
    readonly linkedIssues: readonly LinkedIssue[];
  }> {
    const forcePushes: ForcePushEvent[] = [];
    try {
      const res = await this.#request(
        `/repos/${this.#owner}/${this.#repo}/issues/${this.#number}/timeline?per_page=100`,
      );
      const events = (await res.json()) as readonly {
        readonly event?: string;
        readonly actor?: GhUser | null;
        readonly before_commit?: { readonly sha?: string };
        readonly after_commit?: { readonly sha?: string };
        readonly created_at?: string;
      }[];
      for (const ev of events) {
        if (ev.event !== 'head_ref_force_pushed') continue;
        forcePushes.push({
          actor: ev.actor?.login ?? 'unknown',
          beforeSha: ev.before_commit?.sha ?? '',
          afterSha: ev.after_commit?.sha ?? '',
          createdAt: ev.created_at ?? '',
        });
      }
    } catch {
      // Non-fatal: recap still works without force-push timeline.
    }

    const linkedIssues: LinkedIssue[] = [];
    const pr = this.#cachedPr ?? (await this.#fetchPr().catch(() => null));
    if (pr?.body) {
      const refs = parseLinkedIssues(pr.body, this.#owner, this.#repo).slice(0, 5);
      for (const ref of refs) {
        try {
          const res = await this.#request(`/repos/${ref.owner}/${ref.repo}/issues/${ref.number}`);
          const data = (await res.json()) as {
            readonly pull_request?: unknown;
            readonly title?: string;
            readonly state?: string;
            readonly body?: string | null;
          };
          if (data.pull_request) continue;
          linkedIssues.push({
            owner: ref.owner,
            repo: ref.repo,
            number: ref.number,
            title: data.title ?? `#${ref.number}`,
            state: data.state === 'closed' ? 'closed' : 'open',
            body: (data.body ?? '').slice(0, 1200),
          });
        } catch {
          // Skip inaccessible linked issue.
        }
      }
    }
    return { forcePushes, linkedIssues };
  }

  subscribe(listener: (event: InboundSyncEvent) => void): () => void {
    if (this.#pollIntervalMs <= 0) return () => {};
    let stopped = false;
    let inFlight = false;
    const timer = globalThis.setInterval(() => {
      if (stopped || inFlight) return;
      inFlight = true;
      void this.fetchSnapshot()
        .then((snapshot) => {
          if (!stopped) listener({ type: 'snapshot', snapshot, reason: 'Background GitHub poll' });
        })
        .catch((err) => {
          if (!stopped) {
            listener({ type: 'error', message: err instanceof Error ? err.message : String(err) });
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }, this.#pollIntervalMs);
    return () => {
      stopped = true;
      globalThis.clearInterval(timer);
    };
  }
}

export interface LocalGitSyncOptions {
  readonly cwd?: string;
  readonly base?: string;
  readonly includeWorkingTree?: boolean;
  readonly exec?: ExecRunner;
}

/**
 * Local git branch adapter (`dad --local` or `dad` on an unpushed branch).
 * Zero GitHub API calls: parses `git diff <base>...HEAD` (or working tree) into a `PrSnapshot`.
 */
export class LocalGitSyncAdapter implements GitHubSyncAdapter {
  readonly viewerLogin = 'local';
  readonly #cwd: string;
  readonly #base?: string;
  readonly #includeWorkingTree: boolean;
  readonly #exec: ExecRunner;

  constructor(options: LocalGitSyncOptions = {}) {
    this.#cwd = options.cwd ?? process.cwd();
    this.#base = options.base;
    this.#includeWorkingTree = options.includeWorkingTree ?? true;
    this.#exec = options.exec ?? defaultExec;
  }

  async #detectBase(): Promise<string> {
    if (this.#base) return this.#base;
    for (const candidate of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
      try {
        await this.#exec('git', ['rev-parse', '--verify', '--quiet', candidate], { cwd: this.#cwd });
        if (candidate === 'origin/HEAD') {
          const { stdout } = await this.#exec('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
            cwd: this.#cwd,
          });
          if (stdout.trim()) return stdout.trim();
        }
        return candidate;
      } catch {
        // Try next candidate.
      }
    }
    return 'HEAD~1';
  }

  async fetchSnapshot(): Promise<PrSnapshot> {
    const base = await this.#detectBase();
    const [branchRes, headRes, authorRes, repoSlug] = await Promise.all([
      this.#exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: this.#cwd }).catch(() => ({
        stdout: 'HEAD',
        stderr: '',
      })),
      this.#exec('git', ['rev-parse', 'HEAD'], { cwd: this.#cwd }),
      this.#exec('git', ['config', 'user.name'], { cwd: this.#cwd }).catch(() => ({
        stdout: 'local',
        stderr: '',
      })),
      inferRepoFromGit(this.#cwd, this.#exec),
    ]);

    const branch = branchRes.stdout.trim() || 'HEAD';
    const headSha = headRes.stdout.trim();
    const author = authorRes.stdout.trim() || 'local';

    let rawDiff = '';
    try {
      const diffArgs = this.#includeWorkingTree
        ? ['-c', 'diff.mnemonicPrefix=false', '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-color', base]
        : [
            '-c',
            'diff.mnemonicPrefix=false',
            '-c',
            'core.quotePath=false',
            'diff',
            '--no-ext-diff',
            '--no-color',
            `${base}...HEAD`,
          ];
      rawDiff = (await this.#exec('git', diffArgs, { cwd: this.#cwd })).stdout;
    } catch {
      rawDiff = (
        await this.#exec(
          'git',
          [
            '-c',
            'diff.mnemonicPrefix=false',
            '-c',
            'core.quotePath=false',
            'diff',
            '--no-ext-diff',
            '--no-color',
            'HEAD',
          ],
          { cwd: this.#cwd },
        )
      ).stdout;
    }
    const files = parseDiff(rawDiff);

    let additions = 0;
    let deletions = 0;
    for (const f of files) {
      for (const h of f.hunks) {
        for (const l of h.lines) {
          if (l.type === 'add') additions++;
          else if (l.type === 'remove') deletions++;
        }
      }
    }

    const commits: PrCommit[] = [];
    try {
      const log = await this.#exec('git', ['log', '--format=%H%x1f%an%x1f%aI%x1f%s', '-n', '50', `${base}..HEAD`], {
        cwd: this.#cwd,
      });
      for (const line of log.stdout.split('\n')) {
        if (!line.trim()) continue;
        const [sha, commitAuthor, committedAt, message] = line.split('\x1f');
        if (sha) {
          commits.push({
            sha,
            author: commitAuthor || author,
            committedAt: committedAt || new Date().toISOString(),
            message: message || '',
          });
        }
      }
    } catch {
      // Single-commit repo or unreachable base.
    }

    const owner = repoSlug?.owner ?? 'local';
    const repo = repoSlug?.repo ?? (this.#cwd.split('/').filter(Boolean).pop() || 'repo');
    const title = commits[0]?.message || `Local changes on ${branch} against ${base}`;

    return {
      pr: {
        owner,
        repo,
        number: 0,
        title,
        body: `Local git review (${branch} against ${base})`,
        state: 'open',
        draft: false,
        author,
        branch,
        base,
        headSha,
        additions,
        deletions,
        changedFiles: files.length,
        url: `local://${owner}/${repo}/${branch}`,
        updatedAt: new Date().toISOString(),
      },
      files,
      rawDiff,
      commits,
      checks: [],
      comments: [],
      reviews: [],
      resolutionByCommentId: new Map(),
      source: 'local',
    };
  }

  async readBaseFile(path: string, baseRef: string): Promise<string | undefined> {
    const cleanPath = path.replace(/^\/+/, '');
    if (!cleanPath || cleanPath.includes('..')) return undefined;
    try {
      const { stdout } = await this.#exec('git', ['show', `${baseRef}:${cleanPath}`], { cwd: this.#cwd });
      return stdout;
    } catch {
      return undefined;
    }
  }

  async postComment(): Promise<PrComment> {
    throw new Error(
      'Local git branch mode is read-only for GitHub writes. Open a PR with `dad <owner/repo#number>` to post comments.',
    );
  }

  async submitReview(): Promise<{ readonly review: PrReview; readonly comments: readonly PrComment[] }> {
    throw new Error(
      'Local git branch mode is read-only for GitHub writes. Open a PR with `dad <owner/repo#number>` to submit reviews.',
    );
  }
}

interface GhSearchItem {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null;
  readonly html_url: string;
  readonly repository_url: string;
  readonly draft?: boolean;
  readonly state?: string;
  readonly comments?: number;
  readonly labels?: readonly { readonly name?: string }[];
  readonly pull_request?: { readonly merged_at?: string | null };
  readonly user: GhUser | null;
  readonly updated_at: string;
}

export interface SearchSectionResult {
  readonly prs: readonly OpenPrSummary[];
  readonly rateLimitRemaining?: number;
}

/**
 * Fetch pull requests for a single dashboard section.
 * Uses `/repos/:owner/:repo/pulls` for repo-scoped sections (5,000 req/hr core limit) and
 * `/search/issues` for custom/global queries (30 req/min search limit — called lazily per tab).
 */
export async function searchDashboardPrs(opts: {
  readonly token: string;
  readonly section: DashboardSection;
  readonly fetch?: FetchLike;
  readonly apiBase?: string;
}): Promise<SearchSectionResult> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const apiBase = opts.apiBase ?? GITHUB_API;
  const headers = {
    Authorization: `Bearer ${opts.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dad-cli',
  };

  if (opts.section.kind === 'repo' && opts.section.repo) {
    const { owner, repo } = opts.section.repo;
    const res = await fetchFn(
      `${apiBase}/repos/${owner}/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=${opts.section.limit}`,
      { headers },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`GitHub API ${res.status} ${res.statusText}: ${text.slice(0, 180)}`);
    }
    const rem = res.headers.get('x-ratelimit-remaining');
    const pulls = (await res.json()) as readonly (GhPullResponse & {
      readonly labels?: readonly { readonly name?: string }[];
    })[];
    const prs: OpenPrSummary[] = pulls.map((p) => ({
      owner,
      repo,
      number: p.number,
      title: p.title,
      author: p.user?.login ?? '',
      draft: Boolean(p.draft),
      updatedAt: p.updated_at,
      url: p.html_url,
      reason: 'repo',
      ...(p.body ? { body: p.body } : {}),
      ...(Array.isArray(p.labels) ? { labels: p.labels.map((l) => l.name ?? '').filter(Boolean) } : {}),
      state: p.merged ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
      branch: p.head.ref,
      base: p.base.ref,
    }));
    return {
      prs,
      ...(rem !== null && Number.isFinite(Number(rem)) ? { rateLimitRemaining: Number(rem) } : {}),
    };
  }

  const res = await fetchFn(
    `${apiBase}/search/issues?q=${encodeURIComponent(opts.section.query)}&sort=updated&order=desc&per_page=${opts.section.limit}`,
    { headers },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub Search ${res.status} ${res.statusText}: ${text.slice(0, 180)}`);
  }
  const rem = res.headers.get('x-ratelimit-remaining');
  const json = (await res.json()) as { readonly items?: readonly GhSearchItem[] };
  const reason: OpenPrSummary['reason'] =
    opts.section.id === 'default-needs-review'
      ? 'review-requested'
      : opts.section.id === 'default-assigned'
        ? 'assigned'
        : 'custom';
  const prs: OpenPrSummary[] = [];
  for (const item of json.items ?? []) {
    const m = item.repository_url.match(/\/repos\/([^/]+)\/([^/]+)$/);
    if (!m?.[1] || !m[2]) continue;
    const state: OpenPrSummary['state'] = item.pull_request?.merged_at
      ? 'merged'
      : item.state === 'closed'
        ? 'closed'
        : 'open';
    prs.push({
      owner: m[1],
      repo: m[2],
      number: item.number,
      title: item.title,
      author: item.user?.login ?? '',
      draft: Boolean(item.draft),
      updatedAt: item.updated_at,
      url: item.html_url,
      reason,
      ...(item.body ? { body: item.body } : {}),
      ...(Array.isArray(item.labels) ? { labels: item.labels.map((l) => l.name ?? '').filter(Boolean) } : {}),
      ...(typeof item.comments === 'number' ? { commentsCount: item.comments } : {}),
      state,
    });
  }
  return {
    prs,
    ...(rem !== null && Number.isFinite(Number(rem)) ? { rateLimitRemaining: Number(rem) } : {}),
  };
}

/** Open a URL in the user's system browser (detached, non-blocking). */
export function openUrlInBrowser(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.unref();
}

/**
 * List open PRs waiting for the authenticated user (review-requested + assigned) and, when inside
 * a GitHub repo, that repo's open PRs. Pure REST `fetch`, zero daemon.
 */
export async function listOpenPrs(opts: {
  readonly token: string;
  readonly repo?: RepoSlug | null;
  readonly fetch?: FetchLike;
  readonly apiBase?: string;
}): Promise<OpenPrSummary[]> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const apiBase = opts.apiBase ?? GITHUB_API;
  const headers = {
    Authorization: `Bearer ${opts.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dad-cli',
  };

  const byKey = new Map<string, OpenPrSummary>();
  const addSearch = async (query: string, reason: OpenPrSummary['reason']): Promise<void> => {
    const res = await fetchFn(`${apiBase}/search/issues?q=${encodeURIComponent(query)}&per_page=25`, {
      headers,
    });
    if (!res.ok) return;
    const json = (await res.json()) as { readonly items?: readonly GhSearchItem[] };
    for (const item of json.items ?? []) {
      const m = item.repository_url.match(/\/repos\/([^/]+)\/([^/]+)$/);
      if (!m?.[1] || !m[2]) continue;
      const key = `${m[1]}/${m[2]}#${item.number}`;
      if (byKey.has(key)) continue;
      byKey.set(key, {
        owner: m[1],
        repo: m[2],
        number: item.number,
        title: item.title,
        author: item.user?.login ?? '',
        draft: Boolean(item.draft),
        updatedAt: item.updated_at,
        url: item.html_url,
        reason,
      });
    }
  };

  await Promise.all([
    addSearch('is:pr is:open review-requested:@me', 'review-requested'),
    addSearch('is:pr is:open assignee:@me', 'assigned'),
  ]);

  if (opts.repo) {
    try {
      const res = await fetchFn(`${apiBase}/repos/${opts.repo.owner}/${opts.repo.repo}/pulls?state=open&per_page=25`, {
        headers,
      });
      if (res.ok) {
        const pulls = (await res.json()) as readonly GhPullResponse[];
        for (const p of pulls) {
          const key = `${opts.repo.owner}/${opts.repo.repo}#${p.number}`;
          if (byKey.has(key)) continue;
          byKey.set(key, {
            owner: opts.repo.owner,
            repo: opts.repo.repo,
            number: p.number,
            title: p.title,
            author: p.user?.login ?? '',
            draft: Boolean(p.draft),
            updatedAt: p.updated_at,
            url: p.html_url,
            reason: 'repo',
          });
        }
      }
    } catch {
      // Ignore repo list failure; search results still stand.
    }
  }

  return [...byKey.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export type PrPickerChoice =
  | { readonly kind: 'pr'; readonly pr: OpenPrSummary }
  | { readonly kind: 'local' }
  | { readonly kind: 'demo' }
  | { readonly kind: 'cancel' };

/**
 * Interactive terminal PR picker launched when running `dad` with no PR argument in a TTY.
 * Uses the same injectable `TuiIO` contract so it is fully testable without a real terminal.
 */
export async function pickPrInteractive(
  prs: readonly OpenPrSummary[],
  opts: {
    readonly io: TuiIO;
    readonly accentId?: AccentId;
    readonly allowLocal?: boolean;
  },
): Promise<PrPickerChoice> {
  const { io, accentId = 'dadcore', allowLocal = true } = opts;
  const s = createStyleKit({
    color: io.color,
    truecolor: io.truecolor,
    ascii: io.ascii ?? false,
    accentId,
  });
  const useAlt = io.altScreen ?? io.color;
  let cursor = 0;
  let filter = '';
  let filtering = false;

  const filtered = (): readonly OpenPrSummary[] => {
    const q = filter.trim().toLowerCase();
    if (!q) return prs;
    return prs.filter((p) => `${p.owner}/${p.repo}#${p.number} ${p.title} ${p.author}`.toLowerCase().includes(q));
  };

  return await new Promise<PrPickerChoice>((resolve) => {
    let done = false;
    let unsubKey: (() => void) | undefined;
    let unsubResize: (() => void) | undefined;

    const finish = (choice: PrPickerChoice): void => {
      if (done) return;
      done = true;
      unsubKey?.();
      unsubResize?.();
      if (useAlt) io.write('\u001b[?25h\u001b[?1049l');
      resolve(choice);
    };

    const render = (): void => {
      if (done) return;
      const { cols, rows } = io.size();
      const w = Math.max(48, cols);
      const list = filtered();
      if (cursor >= list.length) cursor = Math.max(0, list.length - 1);

      const lines: string[] = [
        fitStyled(
          `${s.accentBold(`${dadFaceInline('calm', s.ascii)} dad`)}  ${s.bold('Pick a PR to review')}  ${s.dim(`(${list.length} open)`)}`,
          w,
        ),
        fitStyled(
          filtering
            ? `${s.accentFg('Filter:')} ${sanitizeOneLine(filter)}▌  ${s.dim('(Enter done · Esc clear)')}`
            : s.dim(
                `j/k move · Enter open · / filter${allowLocal ? ' · l local branch diff' : ''} · D offline demo · q quit`,
              ),
          w,
        ),
        s.dim('─'.repeat(w)),
      ];

      const bodyRows = Math.max(3, rows - 4);
      if (list.length === 0) {
        lines.push(fitStyled(s.dim('  No open PRs match. Press l for local git diff, D for demo, or q to quit.'), w));
      } else {
        const start = Math.max(0, Math.min(cursor - Math.floor(bodyRows / 2), list.length - bodyRows));
        for (let i = start; i < Math.min(list.length, start + bodyRows); i++) {
          const item = list[i]!;
          const selected = i === cursor;
          const prefix = selected ? s.accentBold('▸ ') : '  ';
          const tag =
            item.reason === 'review-requested'
              ? s.warn('[review]')
              : item.reason === 'assigned'
                ? s.accentFg('[assigned]')
                : s.dim('[repo]');
          const draftTag = item.draft ? ` ${s.dim('[draft]')}` : '';
          const ref = `${item.owner}/${item.repo}#${item.number}`;
          const row = `${prefix}${tag}${draftTag} ${s.bold(ref)}  ${sanitizeOneLine(item.title)}  ${s.dim(`@${item.author}`)}`;
          lines.push(fitStyled(selected ? s.selectedRow(row) : row, w));
        }
      }
      while (lines.length < rows - 1) lines.push(' '.repeat(w));
      lines.push(fitStyled(s.dim(`${list.length} PR(s) · Measure twice, merge once.`), w));

      const frame = lines.join('\n');
      if (useAlt) {
        io.write(`\u001b[?2026h\u001b[H\u001b[2J${frame}\u001b[?2026l`);
      } else {
        io.write(`${frame}\n`);
      }
    };

    if (useAlt) io.write('\u001b[?1049h\u001b[?25l');
    unsubKey = io.onKey((raw) => {
      if (raw === '\u0003') {
        finish({ kind: 'cancel' });
        return;
      }
      if (filtering) {
        if (raw === '\r' || raw === '\n') {
          filtering = false;
        } else if (raw === '\u001b') {
          filtering = false;
          filter = '';
        } else if (raw === '\u007f' || raw === '\b') {
          filter = filter.slice(0, -1);
        } else {
          filter += sanitizeKeyInput(raw);
        }
        cursor = 0;
        render();
        return;
      }
      if (raw === 'q' || raw === '\u001b') {
        finish({ kind: 'cancel' });
        return;
      }
      if (raw === 'l' && allowLocal) {
        finish({ kind: 'local' });
        return;
      }
      if (raw === 'D') {
        finish({ kind: 'demo' });
        return;
      }
      if (raw === '/') {
        filtering = true;
        render();
        return;
      }
      const list = filtered();
      if (raw === 'j' || raw === '\u001b[B') {
        if (list.length > 0) cursor = Math.min(list.length - 1, cursor + 1);
      } else if (raw === 'k' || raw === '\u001b[A') {
        cursor = Math.max(0, cursor - 1);
      } else if (raw === '\r' || raw === '\n') {
        const chosen = list[cursor];
        if (chosen) {
          finish({ kind: 'pr', pr: chosen });
          return;
        }
      }
      render();
    });
    unsubResize = io.onResize?.(() => render());
    render();
  });
}
