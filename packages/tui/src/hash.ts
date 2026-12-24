import { createHash } from 'node:crypto';
import type { ChapterHunkRef, DiffFile, DiffHunk, DiffLine, HunkAnchor, VerifiedFinding } from './types.ts';

const LINE_OP: Record<DiffLine['type'], string> = {
  add: '+',
  remove: '-',
  context: ' ',
};

export function normalizePath(filePath: string): string {
  return filePath
    .trim()
    .replace(/^[ab]\//, '')
    .replace(/^\/+/, '');
}

function sha12(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/**
 * Deterministic 12-hex SHA-256 content hash of a hunk's lines (`+`/`-`/` ` + content).
 * Stable when lines shift in the file without modifying the hunk's own diff lines.
 */
export function hashHunkLines(lines: readonly DiffLine[]): string {
  const body = lines.map((line) => `${LINE_OP[line.type]}${line.content}`).join('\n');
  return sha12(body);
}

export function computeHunkAnchor(file: DiffFile, hunkIndex: number): HunkAnchor {
  const hunk = file.hunks[hunkIndex];
  if (!hunk) {
    throw new Error(`computeHunkAnchor: missing hunk ${hunkIndex} in ${file.file}`);
  }
  return {
    file: normalizePath(file.file),
    newStart: hunk.newStart,
    newLines: hunk.newCount,
    contentHash: hunk.contentHash || hashHunkLines(hunk.lines),
  };
}

export interface ResolvedAnchor {
  readonly file: string;
  readonly hunkIndex: number;
  readonly match: 'exact' | 'moved' | 'range';
  readonly hunk: DiffHunk;
}

/**
 * Re-resolve a hunk anchor against an updated diff.
 * Ladder scoped to the named file:
 *   1. exact  - identical contentHash at the same newStart
 *   2. moved  - identical contentHash anywhere in that file (lines shifted, body unchanged)
 *   3. range  - overlapping new-side line range (hunk edited near the same location)
 *   4. null   - hunk dropped or moved beyond safe matching
 */
export function resolveAnchor(files: readonly DiffFile[], anchor: HunkAnchor): ResolvedAnchor | null {
  const norm = normalizePath(anchor.file);
  const targetFile = files.find((f) => normalizePath(f.file) === norm);
  if (!targetFile) return null;

  const exactIdx = targetFile.hunks.findIndex(
    (h) => (h.contentHash || hashHunkLines(h.lines)) === anchor.contentHash && h.newStart === anchor.newStart,
  );
  if (exactIdx !== -1) {
    return { file: targetFile.file, hunkIndex: exactIdx, match: 'exact', hunk: targetFile.hunks[exactIdx]! };
  }

  const movedIdx = targetFile.hunks.findIndex((h) => (h.contentHash || hashHunkLines(h.lines)) === anchor.contentHash);
  if (movedIdx !== -1) {
    return { file: targetFile.file, hunkIndex: movedIdx, match: 'moved', hunk: targetFile.hunks[movedIdx]! };
  }

  const aStart = anchor.newStart;
  const aEnd = anchor.newStart + Math.max(anchor.newLines - 1, 0);
  const rangeIdx = targetFile.hunks.findIndex((h) => {
    const hEnd = h.newStart + Math.max(h.newCount - 1, 0);
    return h.newStart <= aEnd && aStart <= hEnd;
  });
  if (rangeIdx !== -1) {
    return { file: targetFile.file, hunkIndex: rangeIdx, match: 'range', hunk: targetFile.hunks[rangeIdx]! };
  }

  return null;
}

/**
 * Compute a stable chapter identity key from the sorted set of member-hunk content hashes.
 * Because it ignores list position and shifted line numbers, a chapter keeps its reviewed state
 * across reloads, chapter reorders, and pushes that shift lines without editing the chapter's hunks.
 * When any member hunk's content changes, the key changes and reviewed state resets automatically.
 */
export function computeChapterKey(hunks: readonly Pick<ChapterHunkRef, 'file' | 'anchor'>[]): string {
  const tokens = hunks.map((h) => `${normalizePath(h.file)}:${h.anchor.contentHash}`).sort();
  return sha12(tokens.join('\n') || 'empty-chapter');
}

/**
 * Stable 12-hex content fingerprint for a verified finding.
 * Independent of list order and survives reloads and non-conflicting pushes.
 */
export function findingFingerprint(finding: Pick<VerifiedFinding, 'path' | 'title' | 'type' | 'lens'>): string {
  const normalizedTitle = finding.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const payload = `${normalizePath(finding.path)}\0${finding.type}\0${finding.lens}\0${normalizedTitle}`;
  return sha12(payload);
}

/** HTML comment marker embedded in published inline findings for deduplication. */
export function inlineMarker(fingerprint: string): string {
  return `<!-- dad:${fingerprint} -->`;
}

const MARKER_RE = /<!--\s*(?:dad|secondlook):([0-9a-f]{12})\s*-->/gi;

/** Extract deduplication fingerprints from GitHub comment bodies (supports both dad and legacy secondlook markers). */
export function extractInlineMarkers(body: string): string[] {
  const found: string[] = [];
  MARKER_RE.lastIndex = 0;
  for (const match of body.matchAll(MARKER_RE)) {
    const fp = match[1]?.toLowerCase();
    if (fp) found.push(fp);
  }
  return found;
}
