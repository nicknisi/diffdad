import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  CheckRun,
  DiffFile,
  ForcePushEvent,
  LinkedIssue,
  LocalReviewState,
  PrComment,
  PrCommit,
  PrReview,
  PrSnapshot,
  RecapDocument,
  ReviewResult,
  StoryDocument,
  TraceSessionSummary,
} from './types.ts';

/**
 * Outbound inline comment or thread reply payload sent to GitHub.
 * Matches GitHub's pull request review comment API so a real `gh` / REST adapter plugs in directly.
 */
export interface PostCommentInput {
  readonly body: string;
  readonly path: string;
  readonly line: number;
  readonly side: 'LEFT' | 'RIGHT';
  readonly startLine?: number;
  readonly startSide?: 'LEFT' | 'RIGHT';
  readonly commitId: string;
  readonly inReplyToId?: number;
}

export interface BatchedReviewComment {
  readonly path: string;
  readonly line: number;
  readonly side: 'LEFT' | 'RIGHT';
  readonly startLine?: number;
  readonly startSide?: 'LEFT' | 'RIGHT';
  readonly body: string;
}

export interface SubmitReviewInput {
  readonly event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  readonly body: string;
  readonly commitId: string;
  readonly comments: readonly BatchedReviewComment[];
}

export type InboundSyncEvent =
  | { readonly type: 'snapshot'; readonly snapshot: PrSnapshot; readonly reason: string }
  | { readonly type: 'error'; readonly message: string };

/**
 * Bidirectional GitHub collaboration adapter.
 * Zero localhost HTTP or SSE server: real adapters can poll GitHub REST/GraphQL or stream directly,
 * while tests and offline demo mode inject `FakeGitHubSyncAdapter`.
 */
export interface GitHubSyncAdapter {
  readonly viewerLogin: string;
  fetchSnapshot(): Promise<PrSnapshot>;
  postComment(input: PostCommentInput): Promise<PrComment>;
  submitReview(input: SubmitReviewInput): Promise<{
    readonly review: PrReview;
    readonly comments: readonly PrComment[];
  }>;
  /** Resolve or unresolve a GitHub review thread by GraphQL node ID (optional when unsupported). */
  resolveThread?(threadNodeId: string, resolve: boolean): Promise<void>;
  /** Fetch optional Recap metadata (force-push events and linked GitHub issues). */
  fetchRecapExtras?(): Promise<{
    readonly forcePushes: readonly ForcePushEvent[];
    readonly linkedIssues: readonly LinkedIssue[];
  }>;
  /** Read a file at the PR's base commit so rules (e.g. REVIEW.md) cannot be tampered with by the PR itself. */
  readBaseFile?(path: string, baseRef: string): Promise<string | undefined>;
  subscribe?(listener: (event: InboundSyncEvent) => void): () => void;
}

export function defaultStatePath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const base = env['XDG_STATE_HOME']?.trim() || join(homedir(), '.local', 'state');
  return join(base, 'dad', 'review-state.json');
}

export function defaultCacheDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const base = env['XDG_CACHE_HOME']?.trim() || join(homedir(), '.cache');
  return join(base, 'dad');
}

/** Real-time stage progress event emitted while fetching, reviewing, verifying, or writing story chapters. */
export interface ProgressEvent {
  /** Stage key, e.g. `github`, `review`, `verify`, `impact`, `story`. */
  readonly stage: string;
  /** Short human label while running, or summary when done/failed. */
  readonly label: string;
  /** `start` begins or updates a stage; `done` finishes it; `fail` marks it failed. */
  readonly state: 'start' | 'done' | 'fail';
}

/** Pluggable verified-findings review engine (e.g. absorbed Greptile-grade review core). */
export interface ReviewEngineAdapter {
  runReview(
    snapshot: PrSnapshot,
    onProgress?: (event: ProgressEvent) => void,
    signal?: AbortSignal,
  ): Promise<ReviewResult>;
}

/** Pluggable PR comprehension / narrative planner-writer engine. */
export interface StoryEngineAdapter {
  generateStory(
    snapshot: PrSnapshot,
    review: ReviewResult,
    onProgress?: (event: ProgressEvent) => void,
    signal?: AbortSignal,
  ): Promise<StoryDocument>;
}

/** Pluggable on-demand Recap + verified local session intent engine. */
export interface RecapEngineAdapter {
  generateRecap(snapshot: PrSnapshot): Promise<{
    readonly recap: RecapDocument;
    readonly traces: readonly TraceSessionSummary[];
  }>;
}

/** Content-hash keyed local reviewer state persistence (strictly separate from GitHub). */
export interface LocalStateStore {
  load(prKey: string): Promise<LocalReviewState>;
  save(prKey: string, state: LocalReviewState): Promise<void>;
}

export const EMPTY_LOCAL_STATE: LocalReviewState = {
  findingTriage: {},
  reviewedChapterKeys: [],
  stagedDrafts: [],
};

export class MemoryStateStore implements LocalStateStore {
  readonly #store = new Map<string, LocalReviewState>();

  async load(prKey: string): Promise<LocalReviewState> {
    return this.#store.get(prKey) ?? EMPTY_LOCAL_STATE;
  }

  async save(prKey: string, state: LocalReviewState): Promise<void> {
    this.#store.set(prKey, structuredClone(state));
  }
}

export class FileStateStore implements LocalStateStore {
  readonly #filePath: string;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  async load(prKey: string): Promise<LocalReviewState> {
    try {
      const raw = await readFile(this.#filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, LocalReviewState>;
      const entry = parsed[prKey];
      if (!entry || typeof entry !== 'object') return EMPTY_LOCAL_STATE;
      return {
        findingTriage: entry.findingTriage ?? {},
        reviewedChapterKeys: Array.isArray(entry.reviewedChapterKeys) ? entry.reviewedChapterKeys : [],
        stagedDrafts: Array.isArray(entry.stagedDrafts) ? entry.stagedDrafts : [],
        ...(Array.isArray(entry.dismissals) ? { dismissals: entry.dismissals } : {}),
      };
    } catch {
      return EMPTY_LOCAL_STATE;
    }
  }

  save(prKey: string, state: LocalReviewState): Promise<void> {
    const next = this.#writeChain.then(async () => {
      let existing: Record<string, LocalReviewState> = {};
      try {
        existing = JSON.parse(await readFile(this.#filePath, 'utf8')) as Record<string, LocalReviewState>;
      } catch {
        existing = {};
      }
      existing[prKey] = state;
      await mkdir(dirname(this.#filePath), { recursive: true });
      const tmp = `${this.#filePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
      await rename(tmp, this.#filePath);
    });
    this.#writeChain = next.catch(() => {});
    return next;
  }
}

export interface RecordedPostComment extends PostCommentInput {
  readonly commentId: number;
}

export interface RecordedSubmitReview extends SubmitReviewInput {
  readonly reviewId: number;
}

/**
 * Deterministic in-memory bidirectional GitHub adapter used by both offline demo mode
 * and automated end-to-end tests. Records every outbound call for exact assertion and
 * emits inbound events directly into the TUI sync subscriber.
 */
export class FakeGitHubSyncAdapter implements GitHubSyncAdapter {
  readonly viewerLogin: string;
  #snapshot: PrSnapshot;
  #nextCommentId: number;
  #nextReviewId: number;
  #nextSyncError: string | null = null;
  readonly #listeners = new Set<(event: InboundSyncEvent) => void>();
  readonly postedComments: RecordedPostComment[] = [];
  readonly submittedReviews: RecordedSubmitReview[] = [];
  readonly resolvedThreadMutations: Array<{ readonly threadNodeId: string; readonly resolve: boolean }> = [];
  fetchCount = 0;

  constructor(initial: PrSnapshot, viewerLogin = 'nicknisi') {
    const threadIdByCommentId = new Map<number, string>(initial.threadIdByCommentId);
    for (const c of initial.comments) {
      if (c.path && !threadIdByCommentId.has(c.id)) {
        const rootId = c.inReplyToId ?? c.id;
        threadIdByCommentId.set(c.id, `PRRT_demo_${rootId}`);
      }
    }
    this.#snapshot = cloneSnapshot({ ...initial, threadIdByCommentId });
    this.viewerLogin = viewerLogin;
    const maxComment = initial.comments.reduce((max, c) => Math.max(max, c.id), 1000);
    const maxReview = initial.reviews.reduce((max, r) => Math.max(max, r.id), 2000);
    this.#nextCommentId = maxComment + 1;
    this.#nextReviewId = maxReview + 1;
  }

  currentSnapshot(): PrSnapshot {
    return cloneSnapshot(this.#snapshot);
  }

  subscribe(listener: (event: InboundSyncEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(event: InboundSyncEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }

  async fetchSnapshot(): Promise<PrSnapshot> {
    this.fetchCount += 1;
    if (this.#nextSyncError !== null) {
      const msg = this.#nextSyncError;
      this.#nextSyncError = null;
      throw new Error(msg);
    }
    return cloneSnapshot(this.#snapshot);
  }

  async postComment(input: PostCommentInput): Promise<PrComment> {
    const id = this.#nextCommentId++;
    const now = new Date().toISOString();
    const comment: PrComment = {
      id,
      author: this.viewerLogin,
      body: input.body,
      createdAt: now,
      updatedAt: now,
      path: input.path,
      line: input.line,
      side: input.side,
      ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
      ...(input.startSide !== undefined ? { startSide: input.startSide } : {}),
      ...(input.inReplyToId !== undefined ? { inReplyToId: input.inReplyToId } : {}),
    };
    const rootId = input.inReplyToId ?? id;
    const nextThreadIds = new Map<number, string>(this.#snapshot.threadIdByCommentId);
    nextThreadIds.set(id, `PRRT_demo_${rootId}`);
    this.postedComments.push({ ...input, commentId: id });
    this.#snapshot = {
      ...this.#snapshot,
      comments: [...this.#snapshot.comments, comment],
      threadIdByCommentId: nextThreadIds,
    };
    return comment;
  }

  async resolveThread(threadNodeId: string, resolve: boolean): Promise<void> {
    this.resolvedThreadMutations.push({ threadNodeId, resolve });
    const nextRes = new Map<number, boolean>(this.#snapshot.resolutionByCommentId);
    const threadIds = this.#snapshot.threadIdByCommentId;
    if (threadIds) {
      for (const [commentId, nodeId] of threadIds) {
        if (nodeId === threadNodeId) {
          nextRes.set(commentId, resolve);
        }
      }
    }
    this.#snapshot = {
      ...this.#snapshot,
      resolutionByCommentId: nextRes,
    };
  }

  async submitReview(input: SubmitReviewInput): Promise<{
    readonly review: PrReview;
    readonly comments: readonly PrComment[];
  }> {
    const reviewId = this.#nextReviewId++;
    const now = new Date().toISOString();
    const stateMap: Record<SubmitReviewInput['event'], PrReview['state']> = {
      APPROVE: 'APPROVED',
      REQUEST_CHANGES: 'CHANGES_REQUESTED',
      COMMENT: 'COMMENTED',
    };
    const review: PrReview = {
      id: reviewId,
      user: this.viewerLogin,
      state: stateMap[input.event],
      body: input.body,
      submittedAt: now,
    };
    const createdComments: PrComment[] = input.comments.map((c) => ({
      id: this.#nextCommentId++,
      author: this.viewerLogin,
      body: c.body,
      createdAt: now,
      updatedAt: now,
      path: c.path,
      line: c.line,
      side: c.side,
    }));

    this.submittedReviews.push({
      ...input,
      comments: input.comments.map((c) => ({ ...c })),
      reviewId,
    });
    this.#snapshot = {
      ...this.#snapshot,
      reviews: [...this.#snapshot.reviews, review],
      comments: [...this.#snapshot.comments, ...createdComments],
    };
    return { review, comments: createdComments };
  }

  /** Simulate an inbound comment arriving on GitHub (e.g. author replying to an active thread). */
  injectIncomingComment(input: {
    readonly author: string;
    readonly body: string;
    readonly path: string;
    readonly line?: number;
    readonly side?: 'LEFT' | 'RIGHT';
    readonly inReplyToId?: number;
    readonly createdAt?: string;
  }): PrComment {
    const now = input.createdAt ?? new Date().toISOString();
    const comment: PrComment = {
      id: this.#nextCommentId++,
      author: input.author,
      body: input.body,
      createdAt: now,
      updatedAt: now,
      path: input.path,
      ...(input.line !== undefined ? { line: input.line } : {}),
      side: input.side ?? 'RIGHT',
      ...(input.inReplyToId !== undefined ? { inReplyToId: input.inReplyToId } : {}),
    };
    this.#snapshot = {
      ...this.#snapshot,
      comments: [...this.#snapshot.comments, comment],
    };
    this.#emit({
      type: 'snapshot',
      snapshot: cloneSnapshot(this.#snapshot),
      reason: `New comment from @${input.author}`,
    });
    return comment;
  }

  /** Simulate CI check run updates and/or GraphQL thread resolution changes. */
  injectChecksAndResolution(input: {
    readonly checks?: readonly CheckRun[];
    readonly resolutionUpdates?: ReadonlyMap<number, boolean>;
    readonly reason?: string;
  }): void {
    const nextRes = new Map<number, boolean>(this.#snapshot.resolutionByCommentId);
    if (input.resolutionUpdates) {
      for (const [id, resolved] of input.resolutionUpdates) {
        nextRes.set(id, resolved);
      }
    }
    this.#snapshot = {
      ...this.#snapshot,
      checks: input.checks ? [...input.checks] : this.#snapshot.checks,
      resolutionByCommentId: nextRes,
    };
    this.#emit({
      type: 'snapshot',
      snapshot: cloneSnapshot(this.#snapshot),
      reason: input.reason ?? 'Checks and thread resolution updated',
    });
  }

  /** Simulate a new commit push on GitHub updating headSha, diff files, commits, and checks. */
  injectPush(input: {
    readonly headSha: string;
    readonly files: readonly DiffFile[];
    readonly commit: PrCommit;
    readonly checks?: readonly CheckRun[];
    readonly reason?: string;
  }): void {
    this.#snapshot = {
      ...this.#snapshot,
      pr: {
        ...this.#snapshot.pr,
        headSha: input.headSha,
        updatedAt: input.commit.committedAt,
      },
      files: input.files,
      commits: [...this.#snapshot.commits, input.commit],
      checks: input.checks ? [...input.checks] : this.#snapshot.checks,
    };
    this.#emit({
      type: 'snapshot',
      snapshot: cloneSnapshot(this.#snapshot),
      reason: input.reason ?? `New commit pushed (${input.headSha.slice(0, 7)})`,
    });
  }

  /** Trigger an inbound sync failure event (or queue failure for the next manual `fetchSnapshot`). */
  injectSyncFailure(message: string, emitImmediately = true): void {
    if (emitImmediately) {
      this.#emit({ type: 'error', message });
    } else {
      this.#nextSyncError = message;
    }
  }
}

function cloneSnapshot(snapshot: PrSnapshot): PrSnapshot {
  return {
    pr: { ...snapshot.pr },
    files: snapshot.files.map((f) => ({
      ...f,
      hunks: f.hunks.map((h) => ({ ...h, lines: h.lines.map((l) => ({ ...l, lineNumber: { ...l.lineNumber } })) })),
    })),
    ...(snapshot.rawDiff !== undefined ? { rawDiff: snapshot.rawDiff } : {}),
    commits: snapshot.commits.map((c) => ({ ...c })),
    checks: snapshot.checks.map((c) => ({ ...c })),
    comments: snapshot.comments.map((c) => ({ ...c })),
    reviews: snapshot.reviews.map((r) => ({ ...r })),
    resolutionByCommentId: new Map(snapshot.resolutionByCommentId),
    ...(snapshot.threadIdByCommentId ? { threadIdByCommentId: new Map(snapshot.threadIdByCommentId) } : {}),
    ...(snapshot.source ? { source: snapshot.source } : {}),
  };
}
