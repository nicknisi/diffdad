import { computeChapterKey, hashHunkLines, normalizePath, resolveAnchor } from './hash.ts';
import type {
  ChapterHunkRef,
  DiffFile,
  DroppedReference,
  InlineThread,
  LiveConflictNotice,
  LocalReviewState,
  PrComment,
  StagedDraftComment,
  StoryChapter,
  StoryDocument,
  UncoveredHunk,
  VerifiedFinding,
} from './types.ts';

export interface ReanchorResult {
  readonly story: StoryDocument;
  readonly preservedReviewedKeys: readonly string[];
  readonly resetChapterIds: readonly string[];
  readonly resetChapterTitles: readonly string[];
  readonly movedCount: number;
  readonly editedCount: number;
  readonly droppedRefs: readonly DroppedReference[];
}

/** Local drafts whose turn belongs to the coding agent (no replies yet, or latest reply is from reviewer). */
export function draftsAwaitingAgent(drafts: readonly StagedDraftComment[]): StagedDraftComment[] {
  return drafts.filter((d) => {
    if (!d.body.trim()) return false;
    const last = d.replies?.[d.replies.length - 1];
    return !last || last.author === 'reviewer';
  });
}

/** Local drafts where the coding agent replied most recently and waits on human review. */
export function draftsWithAgentReply(drafts: readonly StagedDraftComment[]): StagedDraftComment[] {
  return drafts.filter((d) => d.replies?.[d.replies.length - 1]?.author === 'agent');
}

/**
 * Re-anchor every chapter's hunk references against a new PR head diff.
 *
 * - Exact or shifted hunks with identical `contentHash` preserve the chapter's
 *   content-derived `key`, so reviewer progress on untouched chapters survives pushes.
 * - Hunks matched only by overlapping range get their updated `contentHash`, which
 *   changes the chapter's `key` and automatically resets its reviewed mark.
 * - Hunks that vanished are recorded in `droppedRefs` instead of crashing.
 */
export function reanchorStory(
  previousStory: StoryDocument,
  nextFiles: readonly DiffFile[],
  reviewedChapterKeys: readonly string[],
  nextHeadSha: string,
): ReanchorResult {
  const reviewedSet = new Set(reviewedChapterKeys);
  const droppedRefs: DroppedReference[] = [];
  const resetChapterIds: string[] = [];
  const resetChapterTitles: string[] = [];
  let movedCount = 0;
  let editedCount = 0;

  const chapters: StoryChapter[] = previousStory.chapters.map((chapter) => {
    const nextHunks: ChapterHunkRef[] = [];
    for (const ref of chapter.hunks) {
      const resolved = resolveAnchor(nextFiles, ref.anchor);
      if (!resolved) {
        droppedRefs.push({
          chapterId: chapter.id,
          chapterTitle: chapter.title,
          file: ref.file,
          previousStart: ref.anchor.newStart,
          contentHash: ref.anchor.contentHash,
        });
        continue;
      }
      if (resolved.match === 'moved') movedCount += 1;
      if (resolved.match === 'range') editedCount += 1;
      const nextHash = resolved.hunk.contentHash || hashHunkLines(resolved.hunk.lines);
      nextHunks.push({
        file: resolved.file,
        hunkIndex: resolved.hunkIndex,
        ...(ref.note ? { note: ref.note } : {}),
        anchor: {
          file: normalizePath(resolved.file),
          newStart: resolved.hunk.newStart,
          newLines: resolved.hunk.newCount,
          contentHash: nextHash,
        },
      });
    }

    const nextKey = computeChapterKey(nextHunks);
    if (reviewedSet.has(chapter.key) && nextKey !== chapter.key) {
      resetChapterIds.push(chapter.id);
      resetChapterTitles.push(chapter.title);
    }

    return {
      ...chapter,
      key: nextKey,
      hunks: nextHunks,
    };
  });

  const validKeys = new Set(chapters.map((c) => c.key));
  const preservedReviewedKeys = reviewedChapterKeys.filter((k) => validKeys.has(k));

  return {
    story: {
      ...previousStory,
      chapters,
      narratedSha: nextHeadSha,
      droppedRefs,
    },
    preservedReviewedKeys,
    resetChapterIds,
    resetChapterTitles,
    movedCount,
    editedCount,
    droppedRefs,
  };
}

/**
 * Deterministically compute every hunk in `files` not referenced by any chapter.
 * Uncovered hunks are never silently dropped: they render in "Not in the story".
 */
export function computeUncoveredHunks(files: readonly DiffFile[], chapters: readonly StoryChapter[]): UncoveredHunk[] {
  const covered = new Set<string>();
  for (const chapter of chapters) {
    for (const ref of chapter.hunks) {
      covered.add(`${normalizePath(ref.file)}:${ref.hunkIndex}`);
    }
  }
  const uncovered: UncoveredHunk[] = [];
  for (const file of files) {
    const norm = normalizePath(file.file);
    file.hunks.forEach((hunk, hunkIndex) => {
      if (!covered.has(`${norm}:${hunkIndex}`)) {
        uncovered.push({ file: file.file, hunkIndex, hunk });
      }
    });
  }
  return uncovered;
}

/** Return verified findings anchored to any hunk inside `chapter`. */
export function findingsForChapter(
  chapter: StoryChapter,
  files: readonly DiffFile[],
  findings: readonly VerifiedFinding[],
): VerifiedFinding[] {
  const fileMap = new Map<string, DiffFile>(files.map((f) => [normalizePath(f.file), f]));
  const matched: VerifiedFinding[] = [];
  const seen = new Set<string>();
  for (const finding of findings) {
    if (finding.line === undefined || seen.has(finding.fingerprint)) continue;
    const fNorm = normalizePath(finding.path);
    const inChapter = chapter.hunks.some((ref) => {
      if (normalizePath(ref.file) !== fNorm) return false;
      const hunk = fileMap.get(fNorm)?.hunks[ref.hunkIndex];
      if (!hunk) return false;
      const start = hunk.newStart;
      const end = hunk.newStart + Math.max(hunk.newCount - 1, 0);
      return finding.line! >= start - 3 && finding.line! <= end + 3;
    });
    if (inChapter) {
      seen.add(finding.fingerprint);
      matched.push(finding);
    }
  }
  return matched;
}

/**
 * Suppressed mechanical chapters collapse by default unless escalated by an open
 * P0 or P1 blocker finding anchored inside them.
 */
export function chapterCollapseState(
  chapter: StoryChapter,
  files: readonly DiffFile[],
  findings: readonly VerifiedFinding[],
  localState: LocalReviewState,
  manualOverrides: ReadonlyMap<string, boolean>,
): { collapsed: boolean; escalated: boolean; openBlockers: number } {
  const chapterFindings = findingsForChapter(chapter, files, findings);
  const openBlockers = chapterFindings.filter((f) => {
    const status = localState.findingTriage[f.fingerprint] ?? 'open';
    return status === 'open' && (f.priority === 'P0' || f.priority === 'P1');
  }).length;

  const escalated = Boolean(chapter.suppress) && openBlockers > 0;
  if (escalated) {
    return { collapsed: false, escalated: true, openBlockers };
  }
  const manual = manualOverrides.get(chapter.key);
  if (manual !== undefined) {
    return { collapsed: manual, escalated: false, openBlockers };
  }
  return { collapsed: Boolean(chapter.suppress), escalated: false, openBlockers };
}

/** Return GitHub inline threads anchored to a chapter's hunks (falling back to same-file match for shifted carried-over threads). */
export function threadsForChapter(
  chapter: StoryChapter,
  files: readonly DiffFile[],
  threads: readonly InlineThread[],
): InlineThread[] {
  const fileMap = new Map<string, DiffFile>(files.map((f) => [normalizePath(f.file), f]));
  return threads.filter((thread) => {
    const tNorm = normalizePath(thread.path);
    return chapter.hunks.some((ref) => {
      if (normalizePath(ref.file) !== tNorm) return false;
      const hunk = fileMap.get(tNorm)?.hunks[ref.hunkIndex];
      if (!hunk) return false;
      if (thread.line === undefined || thread.carriedOver) return true;
      const start = hunk.newStart;
      const end = hunk.newStart + Math.max(hunk.newCount - 1, 0);
      return thread.line >= start - 5 && thread.line <= end + 5;
    });
  });
}

/**
 * Detect whether an inbound sync brought a new comment onto the thread the
 * reviewer is currently composing a reply to, without discarding the draft.
 */
export function detectReplyConflict(
  previousComments: readonly PrComment[],
  nextComments: readonly PrComment[],
  activeReplyRootId: number | undefined,
  viewerLogin: string,
): LiveConflictNotice | null {
  if (activeReplyRootId === undefined) return null;
  const prevIds = new Set(previousComments.map((c) => c.id));
  const byId = new Map<number, PrComment>(nextComments.map((c) => [c.id, c]));

  const rootOf = (c: PrComment): number => {
    let cur = c;
    const seen = new Set<number>();
    while (cur.inReplyToId !== undefined && byId.has(cur.inReplyToId) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.inReplyToId)!;
    }
    return cur.id;
  };

  const incoming = nextComments
    .filter((c) => !prevIds.has(c.id) && c.author !== viewerLogin && rootOf(c) === activeReplyRootId)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const newest = incoming[0];
  if (!newest) return null;
  return {
    threadRootId: activeReplyRootId,
    author: newest.author,
    body: newest.body,
    createdAt: newest.createdAt,
  };
}
