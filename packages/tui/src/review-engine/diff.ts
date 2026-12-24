import { createHash } from 'node:crypto';

/** A hunk's range on the new side of the diff. */
export interface Hunk {
  start: number;
  lines: number;
}

export interface ChangedFile {
  /** The path after the change, or the old path of a deleted file. */
  path: string;
  /** For a rename, the path to read at the base commit. */
  oldPath?: string;
  deleted: boolean;
  hunks: Hunk[];
  /** This file's section of the diff, as given. */
  text: string;
  /** Covers the path, a mode change and the hunks with their line numbers, not blob ids, so it survives a rebase that leaves this file's hunks where they were. */
  hash: string;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const MODE = /^(old|new|new file|deleted file) mode /;
/** Characters of a line's hash kept in a saved review. */
const KEY = 8;
/** How many unchanged lines git shows around a change. */
const CONTEXT = 3;

/** `a/src/x.ts` -> `src/x.ts`; `/dev/null` -> undefined. */
function sidePath(value: string): string | undefined {
  const path = value.split('\t')[0] ?? '';
  return path === '/dev/null' ? undefined : path.replace(/^[a-z]\//, '');
}

/**
 * Split a unified diff into its files.
 * shortcut: expects unquoted paths and the default a/ b/ prefixes. Git quotes a name with a tab, newline, quote or backslash even under
 * `-c core.quotePath=false`, and a finding on such a file is set aside. Decode git's quoted form if that ever costs a real finding.
 */
export function parseDiff(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const text of diff.split(/^(?=diff --git )/m)) {
    if (!text.startsWith('diff --git ')) continue;
    const lines = text.split('\n');
    const firstHunk = lines.findIndex((line) => HUNK.test(line));
    // Only the header names paths: a removed line that starts with `-- ` also renders as `--- `.
    const header = firstHunk === -1 ? lines : lines.slice(0, firstHunk);
    // `a/X b/X`: when both sides name the same path, the second half is that path, even if it contains " b/".
    const sides = (lines[0] ?? '').slice('diff --git '.length);
    const half = sides.slice((sides.length + 5) / 2);
    let path = sides === `a/${half} b/${half}` ? half : (sides.split(' b/').pop() ?? '');
    let oldPath: string | undefined;
    let deleted = false;
    for (const line of header) {
      const rename = /^rename (from|to) (.+)$/.exec(line);
      if (line.startsWith('deleted file mode')) deleted = true;
      else if (rename?.[1] === 'from') oldPath = rename[2];
      else if (rename?.[1] === 'to') path = rename[2]!;
      else if (line.startsWith('--- ')) oldPath = sidePath(line.slice(4));
      else if (line.startsWith('+++ ')) path = sidePath(line.slice(4)) ?? path;
    }
    if (deleted && oldPath !== undefined) path = oldPath;
    const hunks: Hunk[] = [];
    for (const line of firstHunk === -1 ? [] : lines.slice(firstHunk)) {
      const match = HUNK.exec(line);
      if (match) hunks.push({ start: Number(match[2]), lines: match[3] === undefined ? 1 : Number(match[3]) });
    }
    // With no hunks (a binary file, a pure rename) the header is all there is, blob ids included.
    // With hunks, the header's mode lines still count: losing the executable bit is a change with no hunk of its own.
    const modes = header.filter((line) => MODE.test(line));
    const body = firstHunk === -1 ? text : [...modes, ...lines.slice(firstHunk)].join('\n');
    const hash = createHash('sha256')
      .update(`${path}\0${deleted ? 'deleted' : ''}\0${body}`)
      .digest('hex');
    files.push({ path, ...(oldPath && oldPath !== path ? { oldPath } : {}), deleted, hunks, text, hash });
  }
  return files;
}

/**
 * Prefix every diff line inside a hunk with its explicit line numbers: `[OLD:n]`, `[NEW:n]` or `[OLD:n,NEW:m]`.
 * Lets a reviewer copy the line number straight off the line instead of counting offsets from the hunk header.
 */
export function annotateDiff(text: string): string {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  return text
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git ')) {
        inHunk = false;
        return line;
      }
      const match = HUNK.exec(line);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
        inHunk = true;
        return line;
      }
      if (!inHunk) return line;
      if (line.startsWith('+')) return `[NEW:${newLine++}] ${line}`;
      if (line.startsWith('-')) return `[OLD:${oldLine++}] ${line}`;
      if (line.startsWith(' ')) return `[OLD:${oldLine++},NEW:${newLine++}] ${line}`;
      return line;
    })
    .join('\n');
}

/**
 * True when `line` is on or near a changed hunk, the only place a review comment can attach.
 * The default slack matches the recall eval, where every labelled bug sat within 10 lines of a hunk.
 */
export function anchored(file: ChangedFile, line: number, slack = 10): boolean {
  if (!Number.isInteger(line) || line < 1) return false;
  // A deleted file, a pure rename and a binary file show no line on the new side, so the file itself is the anchor.
  if (file.deleted || file.hunks.length === 0) return true;
  return file.hunks.some(
    (hunk) => line >= hunk.start - slack && line <= hunk.start + Math.max(hunk.lines, 1) - 1 + slack,
  );
}

/**
 * True only when `line` sits strictly inside a new-side diff hunk (with zero slack).
 * Matches GitHub's inline PR review API requirement for `side: "RIGHT"` comments.
 */
export function inDiffHunk(file: ChangedFile, line: number): boolean {
  if (!Number.isInteger(line) || line < 1 || file.deleted || file.hunks.length === 0) return false;
  return file.hunks.some((hunk) => hunk.lines > 0 && line >= hunk.start && line < hunk.start + hunk.lines);
}

export interface DiffSnippetLine {
  oldLine?: number;
  newLine?: number;
  kind: 'add' | 'del' | 'ctx';
  text: string;
  isTarget: boolean;
}

const normalizeCodeLine = (text: string): string => text.trim().replace(/\s+/g, ' ');

interface AnchorRow {
  oldLine?: number;
  newLine?: number;
  kind: 'add' | 'del' | 'ctx';
  norm: string;
  hunkIndex: number;
}

function anchorRows(file: ChangedFile): AnchorRow[] {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  let hunkIndex = -1;
  const rows: AnchorRow[] = [];
  for (const raw of file.text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    const match = HUNK.exec(raw);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      inHunk = true;
      hunkIndex += 1;
      continue;
    }
    if (!inHunk) continue;
    const norm = normalizeCodeLine(raw.slice(1));
    if (raw.startsWith('+')) rows.push({ newLine: newLine++, kind: 'add', norm, hunkIndex });
    else if (raw.startsWith('-')) rows.push({ oldLine: oldLine++, kind: 'del', norm, hunkIndex });
    else if (raw.startsWith(' ')) rows.push({ oldLine: oldLine++, newLine: newLine++, kind: 'ctx', norm, hunkIndex });
  }
  return rows;
}

/** What a row says. Short lines like `}` or `return a;` include their nearest preceding non-empty line in the hunk. */
function rowText(rows: readonly AnchorRow[], index: number): string {
  const { norm, hunkIndex } = rows[index]!;
  if (norm.length >= 12) return norm;
  for (let i = index - 1; i >= 0 && rows[i]!.hunkIndex === hunkIndex; i--)
    if (rows[i]!.norm) return `${rows[i]!.norm}\n${norm}`;
  return norm;
}

/** The anchor of every line a finding can name inside a hunk, in one pass. */
export function anchorLines(file: ChangedFile): [anchor: string, line: number][] {
  if (file.hunks.length === 0) return [[`file:${file.hash}`, 1]];
  const rows = anchorRows(file);
  // Identical lines in one file are told apart by the order they come in.
  const seen = new Map<string, number>();
  return rows.flatMap((row, index): [string, number][] => {
    const text = rowText(rows, index);
    const occurrence = seen.get(text) ?? 0;
    seen.set(text, occurrence + 1);
    const line = file.deleted ? row.oldLine : row.newLine;
    return line === undefined ? [] : [[`line:${text}#${occurrence}`, line]];
  });
}

/**
 * Extract a line-number-independent code anchor for `targetLine` inside `file`.
 * Survives line shifts above the hunk and LLM title rewording so finding identity stays stable across re-runs.
 */
export function lineAnchor(file: ChangedFile, targetLine: number): string {
  if (file.hunks.length === 0) return `file:${file.hash}`;
  const hit = anchorLines(file).find(([, line]) => line === targetLine);
  if (hit) return hit[0];
  const rows = anchorRows(file);
  // Outside the hunk (within anchor slack): tie to the nearest hunk's changed lines + relative offset from hunk start.
  let bestIndex = 0;
  let bestDist = Infinity;
  file.hunks.forEach((hunk, index) => {
    const end = hunk.start + Math.max(hunk.lines, 1) - 1;
    const dist = targetLine < hunk.start ? hunk.start - targetLine : targetLine > end ? targetLine - end : 0;
    if (dist < bestDist) {
      bestDist = dist;
      bestIndex = index;
    }
  });
  const hunk = file.hunks[bestIndex]!;
  const hunkLines = rows
    .filter((row) => row.hunkIndex === bestIndex && row.kind !== 'ctx')
    .map((row) => `${row.kind}:${row.norm}`)
    .join('\n');
  return `hunk:${hunkLines}@${targetLine - hunk.start}`;
}

/** Extract up to `radius` diff lines before and after `targetLine` (new-side) from a file's unified diff. */
export function diffSnippet(file: ChangedFile, targetLine: number, radius = 4): DiffSnippetLine[] {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  const rows: DiffSnippetLine[] = [];
  for (const raw of file.text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    const match = HUNK.exec(raw);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith('+')) {
      const line = newLine++;
      rows.push({ newLine: line, kind: 'add', text: raw.slice(1), isTarget: line === targetLine });
    } else if (raw.startsWith('-')) {
      rows.push({ oldLine: oldLine++, kind: 'del', text: raw.slice(1), isTarget: false });
    } else if (raw.startsWith(' ')) {
      const line = newLine++;
      rows.push({ oldLine: oldLine++, newLine: line, kind: 'ctx', text: raw.slice(1), isTarget: line === targetLine });
    }
  }
  if (rows.length === 0) return [];
  let pivot = rows.findIndex((row) => row.isTarget);
  if (pivot === -1) {
    // Pick the row closest to targetLine so context findings near a hunk still show relevant code.
    let bestDist = Infinity;
    rows.forEach((row, index) => {
      const num = row.newLine ?? row.oldLine;
      if (num === undefined) return;
      const dist = Math.abs(num - targetLine);
      if (dist < bestDist) {
        bestDist = dist;
        pivot = index;
      }
    });
  }
  if (pivot === -1) pivot = 0;
  const start = Math.max(0, pivot - radius);
  const end = Math.min(rows.length, pivot + radius + 1);
  return rows.slice(start, end);
}

/**
 * One added or removed line: a short hash of what it says, and where it sits on the side a finding names. The first and
 * last line of a run of them also carry the unchanged lines next to them, as many as git shows, so moving a check past
 * the code it guards is an edit. The lines between don't, or editing one line would open everything added around it.
 */
function changedRows(file: ChangedFile): { key: string; at: number }[] {
  const keyOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, KEY);
  if (file.hunks.length === 0) return [{ key: keyOf(file.hash), at: 1 }];
  const rows: { text: string; at: number }[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  // Unchanged lines since the last run, or since the hunk began.
  let between: string[] = [];
  let inRun = false;
  let below = false;
  const add = (raw: string, at: number) => {
    rows.push({ text: inRun ? raw : [raw, '^', ...between.slice(-CONTEXT)].join('\n'), at });
    inRun = below = true;
    between = [];
  };
  for (const raw of file.text.split('\n')) {
    const match = HUNK.exec(raw);
    if (match) {
      between = [];
      inRun = below = false;
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      inHunk = true;
    } else if (!inHunk) {
      if (MODE.test(raw)) rows.push({ text: raw, at: file.hunks[0]!.start });
    } else if (raw.startsWith('+')) add(raw, newLine++);
    else if (raw.startsWith('-')) {
      add(raw, file.deleted ? oldLine : newLine);
      oldLine++;
    } else if (raw.startsWith(' ')) {
      if (below && between.length < CONTEXT) rows.at(-1)!.text += `\n$${raw}`;
      between.push(raw);
      inRun = false;
      oldLine++;
      newLine++;
    } else if (inRun && raw.startsWith('\\')) rows.at(-1)!.text += raw;
  }
  return rows.map(({ text, at }) => ({ key: keyOf(text), at }));
}

/** How many lines a file adds and removes. */
export const changedCount = (file: ChangedFile): number => changedRows(file).length;

/** What a review read in a file, to save with its result: one short hash for each added or removed line, in order. */
export const reviewedLines = (file: ChangedFile): string =>
  changedRows(file)
    .map((row) => row.key)
    .join('');

/**
 * The lines edited since a review that read `before` (from `reviewedLines`), or every changed line without one.
 * It compares what the lines say, not where they are, so a rebase, an amended commit or a moved base edits nothing.
 */
export function editedLines(file: ChangedFile, before: string | undefined): number[] {
  const rows = changedRows(file);
  if (before === undefined) return [...new Set(rows.map((row) => row.at))];
  const old = before.match(new RegExp(`.{${KEY}}`, 'g')) ?? [];
  let head = 0;
  while (head < old.length && head < rows.length && old[head] === rows[head]!.key) head++;
  let tail = 0;
  const most = Math.min(old.length, rows.length) - head;
  while (tail < most && old.at(-1 - tail) === rows.at(-1 - tail)!.key) tail++;
  const a = old.slice(head, old.length - tail);
  const b = rows.slice(head, rows.length - tail);
  const edited = new Set<number>();
  // A line taken back out leaves nothing to point at, so its neighbors stand in for it.
  const gap = (index: number) => {
    for (const row of [rows[index - 1], rows[index]]) if (row) edited.add(row.at);
  };
  // shortcut: a rewrite this large counts as all new, use Myers' diff if one is ever common.
  if (a.length * b.length > 4_000_000) {
    for (const row of b) edited.add(row.at);
    return [...edited];
  }
  const width = b.length + 1;
  // common[i * width + j]: the longest run of lines a[i..] and b[j..] share, in order.
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i * width + j] =
        a[i] === b[j]!.key
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]!.key) {
      i++;
      j++;
    } else if (j < b.length && (i === a.length || common[i * width + j + 1]! >= common[(i + 1) * width + j]!)) {
      edited.add(b[j++]!.at);
    } else {
      gap(head + j);
      i++;
    }
  }
  return [...edited];
}
