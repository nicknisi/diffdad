import { hashHunkLines } from './hash.ts';
import type { DiffFile, DiffHunk, DiffLine } from './types.ts';

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
// Accept both standard a/ b/ and git diff.mnemonicPrefix prefixes (c/ w/ i/ o/ 1/ 2/).
const FILE_HEADER_RE = /^diff --git (?:"?[a-z12]\/(.+?)"?) (?:"?[a-z12]\/(.+?)"?)$/;

export interface ParsedPrRef {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

export interface RepoSlug {
  readonly owner: string;
  readonly repo: string;
}

export interface LinkedIssueRef {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

export function normalizeDiffPath(path: string): string {
  return path.replace(/^[ab]\//, '').replace(/^\/+/, '');
}

function stripDiffPrefix(path: string): string {
  return path.replace(/^[a-z12]\//, '').replace(/^\/+/, '');
}

function extractFilePath(header: string, chunk: readonly string[]): string {
  for (let i = 1; i < chunk.length; i++) {
    const line = chunk[i]!;
    if (line.startsWith('@@')) break;
    if (line.startsWith('+++ ')) {
      const candidate = line.slice(4).trim().replace(/^"|"$/g, '');
      if (candidate !== '/dev/null') return stripDiffPrefix(candidate);
    }
    if (line.startsWith('rename to ')) return line.slice(10).trim();
  }
  for (let i = 1; i < chunk.length; i++) {
    const line = chunk[i]!;
    if (line.startsWith('@@')) break;
    if (line.startsWith('--- ')) {
      const candidate = line.slice(4).trim().replace(/^"|"$/g, '');
      if (candidate !== '/dev/null') return stripDiffPrefix(candidate);
    }
  }
  const match = header.match(FILE_HEADER_RE);
  if (match?.[2]) return match[2];
  return header.replace(/^diff --git\s+/, '').trim();
}

function parseFileChunk(chunk: readonly string[]): DiffFile {
  const header = chunk[0] ?? '';
  const file = extractFilePath(header, chunk);
  let isNewFile = false;
  let isDeleted = false;
  const hunks: DiffHunk[] = [];

  let i = 1;
  while (i < chunk.length) {
    const line = chunk[i]!;
    if (line.startsWith('@@')) break;
    if (line.startsWith('new file mode') || line.startsWith('--- /dev/null')) isNewFile = true;
    else if (line.startsWith('deleted file mode') || line.startsWith('+++ /dev/null')) isDeleted = true;
    i++;
  }

  while (i < chunk.length) {
    const line = chunk[i]!;
    if (!line.startsWith('@@')) {
      i++;
      continue;
    }
    const match = line.match(HUNK_HEADER_RE);
    if (!match) {
      i++;
      continue;
    }
    const oldStart = Number(match[1]);
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);

    const hunkLines: DiffLine[] = [];
    let oldLine = oldStart;
    let newLine = newStart;
    i++;

    while (i < chunk.length) {
      const body = chunk[i]!;
      if (body.startsWith('@@') || body.startsWith('diff --git ')) break;
      if (body.startsWith('\\')) {
        i++;
        continue;
      }
      const prefix = body[0];
      const content = body.slice(1);
      if (prefix === '+') {
        hunkLines.push({ type: 'add', content, lineNumber: { new: newLine } });
        newLine++;
      } else if (prefix === '-') {
        hunkLines.push({ type: 'remove', content, lineNumber: { old: oldLine } });
        oldLine++;
      } else if (prefix === ' ') {
        hunkLines.push({ type: 'context', content, lineNumber: { old: oldLine, new: newLine } });
        oldLine++;
        newLine++;
      } else {
        // Blank context line emitted without leading space by some tools.
        if (body.length === 0) {
          hunkLines.push({ type: 'context', content: '', lineNumber: { old: oldLine, new: newLine } });
          oldLine++;
          newLine++;
        }
      }
      i++;
    }

    hunks.push({
      header: line,
      oldStart,
      oldCount,
      newStart,
      newCount,
      lines: hunkLines,
      contentHash: hashHunkLines(hunkLines),
    });
  }

  return {
    file,
    ...(isNewFile ? { isNewFile: true } : {}),
    ...(isDeleted ? { isDeleted: true } : {}),
    hunks,
  };
}

/** Parse a unified git/GitHub diff into content-hashed `DiffFile[]`. */
export function parseDiff(raw: string): DiffFile[] {
  if (!raw || raw.trim().length === 0) return [];
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const chunks: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) chunks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) chunks.push(current);
  return chunks.map(parseFileChunk);
}

function findHunkContainingLine(file: DiffFile, line: number, side: 'LEFT' | 'RIGHT'): number {
  for (let i = 0; i < file.hunks.length; i++) {
    const hunk = file.hunks[i]!;
    for (const dl of hunk.lines) {
      const target = side === 'LEFT' ? dl.lineNumber.old : dl.lineNumber.new;
      if (target === line) return i;
    }
  }
  return -1;
}

/** True when `path:line` on `side` belongs to a parsed diff hunk. */
export function isLineInDiff(
  files: readonly DiffFile[],
  path: string,
  line: number,
  side: 'LEFT' | 'RIGHT' = 'RIGHT',
): boolean {
  const norm = normalizeDiffPath(path);
  const file = files.find((f) => normalizeDiffPath(f.file) === norm);
  if (!file) return false;
  return findHunkContainingLine(file, line, side) >= 0;
}

/**
 * Validate a single-line or multi-line inline comment against the parsed PR diff before calling
 * GitHub. Returns null when valid, or a plain human-readable error message when invalid.
 */
export function validateCommentRange(
  files: readonly DiffFile[],
  path: string,
  line: number,
  side: 'LEFT' | 'RIGHT',
  startLine?: number,
  startSide?: 'LEFT' | 'RIGHT',
): string | null {
  const norm = normalizeDiffPath(path);
  const file = files.find((f) => normalizeDiffPath(f.file) === norm);
  if (!file) return `Cannot post inline comment: file "${norm}" is not in the current PR diff.`;
  const endHunk = findHunkContainingLine(file, line, side);
  if (endHunk < 0) {
    return `Cannot post inline comment: ${norm}:${line} (${side}) is not part of any diff hunk.`;
  }
  if (startLine !== undefined && startLine !== line) {
    const effStartSide = startSide ?? side;
    const startHunk = findHunkContainingLine(file, startLine, effStartSide);
    if (startHunk < 0) {
      return `Cannot post multi-line comment: start ${norm}:${startLine} (${effStartSide}) is not part of any diff hunk.`;
    }
    if (startHunk !== endHunk) {
      return `Cannot post multi-line comment: lines ${startLine}-${line} in ${norm} must be within the same diff hunk.`;
    }
  }
  return null;
}

/** Parse a GitHub remote URL (SSH, HTTPS, or ssh://) into `{ owner, repo }`. */
export function parseGitHubRemoteUrl(url: string): RepoSlug | null {
  const trimmed = url.trim();
  const ssh = trimmed.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
  if (ssh?.[1] && ssh[2]) return { owner: ssh[1], repo: ssh[2] };
  const proto = trimmed.match(/^(?:https?|ssh):\/\/(?:[^@\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (proto?.[1] && proto[2]) return { owner: proto[1], repo: proto[2] };
  return null;
}

/**
 * Parse a PR reference: full GitHub URL, `owner/repo#123`, or bare `#123`/`123` when `defaultRepo`
 * is provided (e.g. inferred from the local git remote).
 */
export function parsePrRef(input: string, defaultRepo?: RepoSlug | null): ParsedPrRef | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i);
  if (urlMatch?.[1] && urlMatch[2] && urlMatch[3]) {
    return { owner: urlMatch[1], repo: urlMatch[2], number: Number(urlMatch[3]) };
  }

  const shortMatch = trimmed.match(/^([^/\s#]+)\/([^/\s#]+)#(\d+)$/);
  if (shortMatch?.[1] && shortMatch[2] && shortMatch[3]) {
    return { owner: shortMatch[1], repo: shortMatch[2], number: Number(shortMatch[3]) };
  }

  const bareMatch = trimmed.match(/^#?(\d+)$/);
  if (bareMatch?.[1] && defaultRepo) {
    return { owner: defaultRepo.owner, repo: defaultRepo.repo, number: Number(bareMatch[1]) };
  }

  return null;
}

const LINKED_ISSUE_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:([a-z0-9_.-]+)\/([a-z0-9_.-]+))?#(\d+)\b/gi;

/** Reconstruct a standard unified git diff string from parsed `DiffFile[]` when raw diff text is absent. */
export function synthesizeUnifiedDiff(files: readonly DiffFile[]): string {
  const chunks: string[] = [];
  for (const f of files) {
    const p = normalizeDiffPath(f.file);
    const lines: string[] = [`diff --git a/${p} b/${p}`];
    if (f.isNewFile) {
      lines.push('new file mode 100644', '--- /dev/null', `+++ b/${p}`);
    } else if (f.isDeleted) {
      lines.push('deleted file mode 100644', `--- a/${p}`, '+++ /dev/null');
    } else {
      lines.push(`--- a/${p}`, `+++ b/${p}`);
    }
    for (const h of f.hunks) {
      lines.push(h.header);
      for (const l of h.lines) {
        const prefix = l.type === 'add' ? '+' : l.type === 'remove' ? '-' : ' ';
        lines.push(`${prefix}${l.content}`);
      }
    }
    chunks.push(lines.join('\n'));
  }
  return chunks.length > 0 ? `${chunks.join('\n')}\n` : '';
}

/** Extract deduplicated `Fixes #N` / `Closes owner/repo#N` references from a PR description. */
export function parseLinkedIssues(body: string, defaultOwner: string, defaultRepo: string): LinkedIssueRef[] {
  const seen = new Set<string>();
  const out: LinkedIssueRef[] = [];
  for (const match of body.matchAll(LINKED_ISSUE_RE)) {
    const owner = match[1] || defaultOwner;
    const repo = match[2] || defaultRepo;
    const number = Number(match[3]);
    if (!Number.isFinite(number) || number <= 0) continue;
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ owner, repo, number });
  }
  return out;
}
