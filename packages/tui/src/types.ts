import type { EffortSummary } from './effort.ts';
import type { DismissalRecord } from './review-engine/learned.ts';

/**
 * Core data contracts for the combined `dad` CLI and interactive TUI.
 *
 * Pure Node >= 22 ESM types with zero third-party or Bun dependencies.
 * Keeps PR comprehension (Overview, chapters, Recap) strictly separate from
 * the single verified Findings channel, and keeps local reviewer state
 * strictly separate from published GitHub collaboration state.
 */

export type Verdict = 'safe' | 'caution' | 'risky';
export type RiskLevel = 'high' | 'medium' | 'low';
export type Priority = 'P0' | 'P1' | 'P2';
export type Score = 1 | 2 | 3 | 4 | 5;
export type FindingType = 'logic' | 'syntax' | 'style';
export type ImpactBand = 'low' | 'medium' | 'high';

export type AccentId = 'dadcore' | 'classic' | 'paprika' | 'tomato' | 'forest' | 'plum' | 'sky';
export type ActiveTab = 'overview' | 'findings' | 'recap';
export type FindingFilter = 'all' | 'open' | 'handled';
export type LocalTriageStatus = 'open' | 'dismissed' | 'addressed';

export interface DiffLine {
  readonly type: 'add' | 'remove' | 'context';
  readonly content: string;
  readonly lineNumber: {
    readonly old?: number;
    readonly new?: number;
  };
}

export interface DiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: readonly DiffLine[];
  /** First 12 hex of sha256 over the hunk body (`+`/`-`/` ` + content). */
  readonly contentHash: string;
}

export interface DiffFile {
  readonly file: string;
  readonly isNewFile?: boolean;
  readonly isDeleted?: boolean;
  readonly hunks: readonly DiffHunk[];
}

export interface HunkAnchor {
  readonly file: string;
  readonly newStart: number;
  readonly newLines: number;
  readonly contentHash: string;
}

export interface ChapterHunkRef {
  readonly file: string;
  readonly hunkIndex: number;
  /** Optional writer-authored one-line tacit note for this hunk. */
  readonly note?: string;
  readonly anchor: HunkAnchor;
}

export interface StoryChapter {
  readonly id: string;
  /** Stable key derived from sorted member-hunk content hashes (never list index). */
  readonly key: string;
  readonly title: string;
  /** Concise 1-2 sentence brief: what changed and what to verify. */
  readonly brief: string;
  readonly risk: RiskLevel;
  /** True for mechanical chapters (lockfiles, generated code) collapsed unless escalated. */
  readonly suppress?: boolean;
  readonly hunks: readonly ChapterHunkRef[];
}

export interface DroppedReference {
  readonly chapterId: string;
  readonly chapterTitle: string;
  readonly file: string;
  readonly previousStart: number;
  readonly contentHash: string;
}

export interface StoryDocument {
  readonly prTitle: string;
  readonly tldr: string;
  readonly verdict: Verdict;
  readonly chapters: readonly StoryChapter[];
  readonly narratedSha: string;
  readonly droppedRefs: readonly DroppedReference[];
}

export interface ImpactSignal {
  readonly signal: string;
  readonly detail: string;
  readonly from: 'signals' | 'model';
}

export interface ImpactSummary {
  readonly level: Score;
  readonly band: ImpactBand;
  readonly by: 'signals' | 'model';
  readonly reasons: readonly ImpactSignal[];
}

/**
 * Single verified Findings channel (modeled on secondlook's verified findings).
 * Unanchored findings have `line === undefined` and are never silently dropped.
 */
export interface VerifiedFinding {
  /** Stable 12-hex content fingerprint (never list index). */
  readonly fingerprint: string;
  readonly priority: Priority;
  readonly type: FindingType;
  readonly path: string;
  /** 1-based line on the new side of the diff; absent means unanchored finding. */
  readonly line?: number;
  readonly title: string;
  readonly why: string;
  readonly fix?: string;
  readonly lens: string;
  /** Verification result from the second look. */
  readonly check?: string;
  /** Original priority when downgraded during verification. */
  readonly was?: Priority;
}

export interface VerificationClearedItem {
  readonly path: string;
  readonly line?: number;
  readonly title: string;
  readonly reason: string;
}

export interface VerificationSummary {
  readonly reviewedFiles: number;
  readonly totalFiles: number;
  readonly noiseHunksOmitted: number;
  readonly appliedRuleSources: readonly string[];
  readonly cleared: readonly VerificationClearedItem[];
}

export interface ReviewResult {
  readonly head: string;
  readonly score: Score;
  readonly impact: ImpactSummary;
  /** Reading effort estimate, kept strictly separate from blast-radius impact. */
  readonly effort?: EffortSummary;
  /** Positive coverage and cleared-items ledger so clean 5/5 reviews show what was verified. */
  readonly verification?: VerificationSummary;
  readonly findings: readonly VerifiedFinding[];
  readonly sources: readonly string[];
}

export type DecisionSourceType = 'commit' | 'thread' | 'pr-body' | 'force-push' | 'issue';
export type BlockerType = 'ci' | 'review-question' | 'thrash' | 'todo';

export interface RecapDecision {
  readonly decision: string;
  readonly reason: string;
  readonly source: { readonly type: DecisionSourceType; readonly ref: string };
  readonly alternativesRuledOut?: readonly string[];
}

export interface RecapBlocker {
  readonly issue: string;
  readonly evidence: string;
  readonly type: BlockerType;
}

export interface RecapHelpSuggestion {
  readonly suggestion: string;
  readonly why: string;
}

export interface RecapDocument {
  readonly goal: string;
  readonly stateOfPlay: {
    readonly done: readonly string[];
    readonly wip: readonly string[];
    readonly notStarted: readonly string[];
  };
  readonly decisions: readonly RecapDecision[];
  readonly blockers: readonly RecapBlocker[];
  readonly mentalModel: {
    readonly coreFiles: readonly string[];
    readonly touchpoints: readonly string[];
    readonly sketch: string;
  };
  readonly howToHelp: readonly RecapHelpSuggestion[];
}

export interface TracePrompt {
  readonly text: string;
  /** True only when proven as a verbatim substring of the local transcript. */
  readonly verified: boolean;
  readonly truncated?: boolean;
}

export interface TraceSessionSummary {
  readonly sessionId: string;
  readonly agent: 'claude' | 'pi' | 'codex';
  readonly startedAt: string;
  readonly endedAt: string;
  readonly branch?: string;
  readonly userPrompts: readonly TracePrompt[];
}

export interface PrMetadata {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: 'open' | 'closed' | 'merged';
  readonly draft: boolean;
  readonly author: string;
  readonly branch: string;
  readonly base: string;
  readonly headSha: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly url: string;
  readonly updatedAt: string;
}

export interface PrCommit {
  readonly sha: string;
  readonly message: string;
  readonly author: string;
  readonly committedAt: string;
}

export interface CheckRun {
  readonly id: number;
  readonly name: string;
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion: 'success' | 'failure' | 'neutral' | 'skipped' | 'cancelled' | 'timed_out' | null;
  readonly detailsUrl?: string;
  readonly summary?: string;
}

export interface PrComment {
  readonly id: number;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly path?: string;
  readonly line?: number;
  readonly side?: 'LEFT' | 'RIGHT';
  readonly startLine?: number;
  readonly startSide?: 'LEFT' | 'RIGHT';
  readonly inReplyToId?: number;
}

export interface PrReview {
  readonly id: number;
  readonly user: string;
  readonly state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';
  readonly body?: string;
  readonly submittedAt: string;
}

export interface ReviewRound {
  readonly state: 'awaiting-review' | 'changes-requested' | 'updated-since-review';
  readonly unresolvedThreads: number;
  readonly carriedOverThreads: number;
  readonly lastReviewSubmittedAt?: string;
}

export interface InlineThread {
  readonly rootId: number;
  /** Optional GitHub GraphQL reviewThread node ID for resolve/unresolve mutations. */
  readonly threadNodeId?: string;
  readonly path: string;
  readonly line?: number;
  readonly side: 'LEFT' | 'RIGHT';
  readonly comments: readonly PrComment[];
  readonly isResolved: boolean;
  readonly resolvedBy: 'graphql' | 'heuristic';
  readonly carriedOver: boolean;
}

/** Turn-tracked reply on a local staged draft (used for local coding-agent handoff, never sent to GitHub). */
export interface StagedDraftReply {
  readonly author: 'reviewer' | 'agent';
  readonly body: string;
  readonly createdAt: string;
}

/** Local unsubmitted draft comment queued for batched review submission. */
export interface StagedDraftComment {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly side: 'LEFT' | 'RIGHT';
  readonly startLine?: number;
  readonly startSide?: 'LEFT' | 'RIGHT';
  readonly body: string;
  readonly createdAt: string;
  /** Optional finding fingerprint when drafted from a verified finding. */
  readonly findingFingerprint?: string;
  /** Local human/agent discussion thread for branch handoff via `dad_open_drafts` / `dad_reply_draft`. */
  readonly replies?: readonly StagedDraftReply[];
}

/**
 * Reviewer-owned local state, strictly separate from published GitHub state.
 * Keyed by stable content hashes so state survives reloads, chapter reorders,
 * and pushes that do not modify a chapter's hunks.
 */
export interface LocalReviewState {
  /** Keyed by `finding.fingerprint` (12-hex content hash). */
  readonly findingTriage: Readonly<Record<string, LocalTriageStatus>>;
  /** Keyed by `chapter.key` (12-hex hash of sorted member-hunk content hashes). */
  readonly reviewedChapterKeys: readonly string[];
  /** Local unsubmitted inline review drafts (never sent until review submission is confirmed). */
  readonly stagedDrafts: readonly StagedDraftComment[];
  /** Locally dismissed finding summaries used as a soft prior for future reviews. */
  readonly dismissals?: readonly DismissalRecord[];
}

export interface LiveConflictNotice {
  readonly threadRootId: number;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface SyncStatus {
  readonly state: 'idle' | 'syncing' | 'synced' | 'error';
  readonly lastSyncedAt?: string;
  readonly errorMessage?: string;
  readonly note?: string;
}

export interface ForcePushEvent {
  readonly actor: string;
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly createdAt: string;
}

export interface LinkedIssue {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly state: 'open' | 'closed';
  readonly body: string;
}

export interface OpenPrSummary {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly author: string;
  readonly draft: boolean;
  readonly updatedAt: string;
  readonly url: string;
  readonly reason: 'review-requested' | 'assigned' | 'repo' | 'custom';
  readonly body?: string;
  readonly labels?: readonly string[];
  readonly commentsCount?: number;
  readonly state?: 'open' | 'closed' | 'merged';
  readonly branch?: string;
  readonly base?: string;
}

export interface PrSnapshot {
  readonly pr: PrMetadata;
  readonly files: readonly DiffFile[];
  /** Optional raw unified diff text as received from GitHub or `git diff` (for full review-engine fidelity). */
  readonly rawDiff?: string;
  readonly commits: readonly PrCommit[];
  readonly checks: readonly CheckRun[];
  readonly comments: readonly PrComment[];
  readonly reviews: readonly PrReview[];
  /** GraphQL `reviewThreads` resolution state keyed by comment databaseId. */
  readonly resolutionByCommentId: ReadonlyMap<number, boolean>;
  /** Optional GraphQL `reviewThreads` node IDs keyed by comment databaseId. */
  readonly threadIdByCommentId?: ReadonlyMap<number, string>;
  /** Where this snapshot came from (github PR, local git diff, or offline demo). */
  readonly source?: 'github' | 'local' | 'demo';
}

export interface UncoveredHunk {
  readonly file: string;
  readonly hunkIndex: number;
  readonly hunk: DiffHunk;
}
