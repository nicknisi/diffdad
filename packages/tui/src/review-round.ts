import type { InlineThread, PrComment, PrCommit, PrReview, ReviewRound } from './types.ts';

export interface DeriveReviewRoundInput {
  readonly headSha: string;
  readonly lastNarratedSha: string | null;
  readonly comments: readonly PrComment[];
  readonly reviews: readonly PrReview[];
  readonly commits: readonly Pick<PrCommit, 'sha' | 'committedAt'>[];
  readonly prAuthor: string;
  readonly resolutionByCommentId?: ReadonlyMap<number, boolean>;
}

/**
 * Group inline PR comments into root threads, applying GraphQL `reviewThreads`
 * resolution first and falling back to the author-last-word heuristic when absent.
 */
export function buildInlineThreads(input: {
  readonly comments: readonly PrComment[];
  readonly prAuthor: string;
  readonly resolutionByCommentId?: ReadonlyMap<number, boolean>;
  readonly threadIdByCommentId?: ReadonlyMap<number, string>;
  readonly headSha: string;
  readonly lastNarratedSha: string | null;
  readonly commits?: readonly Pick<PrCommit, 'sha' | 'committedAt'>[];
}): InlineThread[] {
  const {
    comments,
    prAuthor,
    resolutionByCommentId,
    threadIdByCommentId,
    headSha,
    lastNarratedSha,
    commits = [],
  } = input;
  const byId = new Map<number, PrComment>(comments.map((c) => [c.id, c]));

  const rootOf = (comment: PrComment): PrComment => {
    let cur = comment;
    const seen = new Set<number>();
    while (cur.inReplyToId !== undefined && byId.has(cur.inReplyToId) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.inReplyToId)!;
    }
    return cur;
  };

  const groups = new Map<number, PrComment[]>();
  for (const comment of comments) {
    const root = rootOf(comment);
    if (!root.path) continue;
    const arr = groups.get(root.id) ?? [];
    arr.push(comment);
    groups.set(root.id, arr);
  }

  const newestPush = maxTime(commits.map((c) => c.committedAt));
  const headMoved = Boolean(lastNarratedSha && lastNarratedSha !== headSha);

  const threads: InlineThread[] = [];
  for (const [rootId, members] of groups) {
    const sorted = [...members].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const root = byId.get(rootId)!;
    const last = sorted[sorted.length - 1]!;
    const mapped = resolutionByCommentId ? sorted.map((c) => c.id).filter((id) => resolutionByCommentId.has(id)) : [];
    const hasGraphql = mapped.length > 0;
    const isResolved = hasGraphql
      ? mapped.some((id) => resolutionByCommentId!.get(id) === true)
      : last.author === prAuthor;

    const rootTime = Date.parse(root.createdAt);
    const carriedOver =
      headMoved && !isResolved && (newestPush === null || (!Number.isNaN(rootTime) && rootTime < newestPush));

    let threadNodeId: string | undefined;
    if (threadIdByCommentId) {
      for (const c of sorted) {
        const nodeId = threadIdByCommentId.get(c.id);
        if (nodeId) {
          threadNodeId = nodeId;
          break;
        }
      }
    }

    threads.push({
      rootId,
      ...(threadNodeId ? { threadNodeId } : {}),
      path: root.path!,
      ...(root.line !== undefined ? { line: root.line } : {}),
      side: root.side ?? 'RIGHT',
      comments: sorted,
      isResolved,
      resolvedBy: hasGraphql ? 'graphql' : 'heuristic',
      carriedOver,
    });
  }

  return threads.sort((a, b) => a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0) || a.rootId - b.rootId);
}

/**
 * Pure review-round derivation matching Diff Dad's D1 precedence:
 *   `updated-since-review` > `changes-requested` > `awaiting-review`.
 */
export function deriveReviewRound(input: DeriveReviewRoundInput): ReviewRound {
  const { headSha, lastNarratedSha, comments, reviews, commits, prAuthor, resolutionByCommentId } = input;
  const threads = buildInlineThreads({
    comments,
    prAuthor,
    ...(resolutionByCommentId ? { resolutionByCommentId } : {}),
    headSha,
    lastNarratedSha,
    commits,
  });

  const unresolvedThreads = threads.filter((t) => !t.isResolved).length;
  const carriedOverThreads = threads.filter((t) => t.carriedOver).length;

  const submitted = reviews.filter((r) => r.state !== 'PENDING' && r.state !== 'DISMISSED' && r.submittedAt);
  const newestReviewTime = maxTime(submitted.map((r) => r.submittedAt));
  const lastReviewSubmittedAt = pickLatest(submitted)?.submittedAt;

  const latestChangesRequested = maxTime(
    submitted.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.submittedAt),
  );
  const latestApproved = maxTime(submitted.filter((r) => r.state === 'APPROVED').map((r) => r.submittedAt));
  const changesRequested =
    latestChangesRequested !== null && (latestApproved === null || latestChangesRequested > latestApproved);

  const newestPush = maxTime(commits.map((c) => c.committedAt));
  const updatedSinceReview =
    (newestReviewTime !== null && newestPush !== null && newestPush > newestReviewTime) ||
    Boolean(lastNarratedSha && lastNarratedSha !== headSha && newestReviewTime !== null);

  const state: ReviewRound['state'] = updatedSinceReview
    ? 'updated-since-review'
    : changesRequested
      ? 'changes-requested'
      : 'awaiting-review';

  return {
    state,
    unresolvedThreads,
    carriedOverThreads,
    ...(lastReviewSubmittedAt ? { lastReviewSubmittedAt } : {}),
  };
}

function maxTime(isos: readonly (string | undefined)[]): number | null {
  let max: number | null = null;
  for (const iso of isos) {
    if (!iso) continue;
    const t = Date.parse(iso);
    if (Number.isNaN(t)) continue;
    if (max === null || t > max) max = t;
  }
  return max;
}

function pickLatest(reviews: readonly PrReview[]): PrReview | undefined {
  let latest: PrReview | undefined;
  let latestTime = -Infinity;
  for (const review of reviews) {
    const t = Date.parse(review.submittedAt);
    if (Number.isNaN(t)) continue;
    if (t >= latestTime) {
      latestTime = t;
      latest = review;
    }
  }
  return latest;
}
