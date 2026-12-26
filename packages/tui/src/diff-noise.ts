/**
 * Conservative, zero-AST pure-ESM diff noise filter.
 *
 * Strips strictly provable import-reorder hunks and safe whitespace-only
 * reformatting hunks while preserving string literals, indentation-sensitive
 * languages, and exact `@@ ` headers on all remaining hunks.
 */

import { normalizePath } from './hash.ts';

export type NoiseKind = 'imports' | 'whitespace';

export interface NoiseSummary {
  readonly diff: string;
  readonly omittedHunks: number;
  readonly omittedFiles: number;
  readonly omittedLines: number;
  readonly noiseLinesByFile: ReadonlyMap<string, number>;
  readonly note: string;
}

const FILE_HEADER_RE = /^diff --git (?:"?[a-z12]\/(.+?)"?) (?:"?[a-z12]\/(.+?)"?)$/;

const INDENT_SENSITIVE_EXTS = new Set([
  '.py',
  '.pyi',
  '.yaml',
  '.yml',
  '.mk',
  '.haml',
  '.pug',
  '.sass',
  '.coffee',
  '.nim',
  '.hs',
  '.elm',
  '.md',
  '.mdx',
  '.txt',
  '.rst',
  '.tsv',
]);

const SINGLE_LINE_IMPORT_PATTERNS: readonly RegExp[] = [
  /^import\s+[^({]+$/,
  /^import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];?$/,
  /^import\s+type\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];?$/,
  /^import\s+[^,]+,\s*\{[^}]+\}\s+from\s+['"][^'"]+['"];?$/,
  /^from\s+\S+\s+import\s+[^(\\]+$/,
  /^use\s+[^{]+$/,
  /^using\s+[^{]+$/,
  /^#\s*include\s+[<"][^>"]+[>"]\s*$/,
  /^export\s+(?:type\s+)?(?:\*(?:\s+as\s+\S+)?|\{[^}]+\})\s+from\s+['"][^'"]+['"];?$/,
  /^(?:const|let|var)\s+.+\s*=\s*require\s*\([^)]+\);?$/,
];

const QUOTE_RE = /['"`]/;
const COMMENT_RE = /\/\/|\/\*|\*\/|#/;
const ASI_BREAK_RE = /\b(?:return|throw|break|continue|yield)\s*$/;
const SIDE_EFFECT_IMPORT_RE = /^import\s+['"]/;
const TOKEN_RE = /[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$]+/g;

interface RawHunk {
  readonly lines: readonly string[];
  readonly removed: readonly string[];
  readonly added: readonly string[];
}

interface RawFileSection {
  readonly path: string;
  readonly headerLines: readonly string[];
  readonly hunks: readonly RawHunk[];
}

function stripDiffPrefix(path: string): string {
  return normalizePath(path.replace(/^[a-z12]\//, ''));
}

function extractFilePath(headerLines: readonly string[]): string {
  for (const line of headerLines) {
    if (line.startsWith('+++ ')) {
      const candidate = line.slice(4).trim().replace(/^"|"$/g, '');
      if (candidate !== '/dev/null') return stripDiffPrefix(candidate);
    }
    if (line.startsWith('rename to ')) return normalizePath(line.slice(10).trim());
  }
  for (const line of headerLines) {
    if (line.startsWith('--- ')) {
      const candidate = line.slice(4).trim().replace(/^"|"$/g, '');
      if (candidate !== '/dev/null') return stripDiffPrefix(candidate);
    }
  }
  const first = headerLines[0] ?? '';
  const match = first.match(FILE_HEADER_RE);
  if (match?.[2]) return normalizePath(match[2]);
  return normalizePath(first.replace(/^diff --git\s+/, ''));
}

function isIndentSensitivePath(filePath: string): boolean {
  const clean = filePath.replace(/\\/g, '/');
  const slashIdx = clean.lastIndexOf('/');
  const base = (slashIdx === -1 ? clean : clean.slice(slashIdx + 1)).toLowerCase();
  if (base === 'makefile' || base === 'gnumakefile' || base === 'bsdmakefile' || base.startsWith('makefile.')) {
    return true;
  }
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  return INDENT_SENSITIVE_EXTS.has(base.slice(dotIdx));
}

function isSingleLineImport(trimmedLine: string): boolean {
  if (!trimmedLine || /[({,\\]$/.test(trimmedLine)) return false;
  if (SIDE_EFFECT_IMPORT_RE.test(trimmedLine)) return false;
  return SINGLE_LINE_IMPORT_PATTERNS.some((re) => re.test(trimmedLine));
}

function isImportOnlyHunk(hunk: RawHunk): boolean {
  let nonBlankCount = 0;
  for (const line of hunk.removed) {
    const t = line.trim();
    if (!t) continue;
    if (!isSingleLineImport(t)) return false;
    nonBlankCount += 1;
  }
  for (const line of hunk.added) {
    const t = line.trim();
    if (!t) continue;
    if (!isSingleLineImport(t)) return false;
    nonBlankCount += 1;
  }
  return nonBlankCount > 0;
}

function sameSortedStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

function sameTokens(a: string, b: string): boolean {
  const ta = a.match(TOKEN_RE) ?? [];
  const tb = b.match(TOKEN_RE) ?? [];
  if (ta.length !== tb.length) return false;
  for (let i = 0; i < ta.length; i++) {
    if (ta[i] !== tb[i]) return false;
  }
  return true;
}

function isWhitespaceNoiseHunk(hunk: RawHunk): boolean {
  if (hunk.removed.length === 0 || hunk.added.length === 0) return false;
  const lineBreakCountChanged = hunk.removed.length !== hunk.added.length;
  for (const line of hunk.removed) {
    if (QUOTE_RE.test(line) || COMMENT_RE.test(line)) return false;
    if (lineBreakCountChanged && ASI_BREAK_RE.test(line)) return false;
  }
  for (const line of hunk.added) {
    if (QUOTE_RE.test(line) || COMMENT_RE.test(line)) return false;
    if (lineBreakCountChanged && ASI_BREAK_RE.test(line)) return false;
  }
  const removedJoined = hunk.removed.join('\n');
  const addedJoined = hunk.added.join('\n');
  const removedCompact = removedJoined.replace(/\s+/g, '');
  const addedCompact = addedJoined.replace(/\s+/g, '');
  if (removedCompact.length === 0 || removedCompact !== addedCompact) return false;
  return sameTokens(removedJoined, addedJoined);
}

function parseRawHunk(lines: readonly string[]): RawHunk {
  const removed: string[] = [];
  const added: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('\\')) continue;
    if (line.startsWith('-')) removed.push(line.slice(1));
    else if (line.startsWith('+')) added.push(line.slice(1));
  }
  return { lines, removed, added };
}

function splitFileSections(rawDiff: string): {
  readonly preamble: readonly string[];
  readonly sections: readonly RawFileSection[];
  readonly hadTrailingNewline: boolean;
} {
  const normalized = rawDiff.replace(/\r\n/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const allLines = normalized.split('\n');
  if (hadTrailingNewline) allLines.pop();

  const preamble: string[] = [];
  const rawChunks: string[][] = [];
  let current: string[] | null = null;

  for (const line of allLines) {
    if (line.startsWith('diff --git ')) {
      if (current) rawChunks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) rawChunks.push(current);

  const sections: RawFileSection[] = rawChunks.map((chunk) => {
    const headerLines: string[] = [];
    const hunks: RawHunk[] = [];
    let currentHunk: string[] | null = null;

    for (const line of chunk) {
      if (line.startsWith('@@ ')) {
        if (currentHunk) hunks.push(parseRawHunk(currentHunk));
        currentHunk = [line];
      } else if (currentHunk) {
        currentHunk.push(line);
      } else {
        headerLines.push(line);
      }
    }
    if (currentHunk) hunks.push(parseRawHunk(currentHunk));

    return {
      path: extractFilePath(headerLines),
      headerLines,
      hunks,
    };
  });

  return { preamble, sections, hadTrailingNewline };
}

function classifyFileHunks(section: RawFileSection): readonly (NoiseKind | null)[] {
  const kinds: (NoiseKind | null)[] = section.hunks.map(() => null);
  if (section.hunks.length === 0) return kinds;

  // Rule 1: Pure import-reorder across candidate import-only hunks of this file.
  const importCandidateIndices: number[] = [];
  const removedImports: string[] = [];
  const addedImports: string[] = [];

  for (let i = 0; i < section.hunks.length; i++) {
    const hunk = section.hunks[i]!;
    if (!isImportOnlyHunk(hunk)) continue;
    importCandidateIndices.push(i);
    for (const line of hunk.removed) {
      const t = line.trim();
      if (t) removedImports.push(t);
    }
    for (const line of hunk.added) {
      const t = line.trim();
      if (t) addedImports.push(t);
    }
  }

  if (importCandidateIndices.length > 0 && sameSortedStrings(removedImports, addedImports)) {
    for (const idx of importCandidateIndices) {
      kinds[idx] = 'imports';
    }
  }

  // Rule 2: Safe whitespace-only reformatting (excluded for indentation-sensitive languages).
  if (!isIndentSensitivePath(section.path)) {
    for (let i = 0; i < section.hunks.length; i++) {
      if (kinds[i] !== null) continue;
      if (isWhitespaceNoiseHunk(section.hunks[i]!)) {
        kinds[i] = 'whitespace';
      }
    }
  }

  return kinds;
}

function buildNoiseNote(
  omittedHunks: number,
  affectedFiles: number,
  hasImports: boolean,
  hasWhitespace: boolean,
): string {
  if (omittedHunks === 0) return '';
  const label =
    hasImports && hasWhitespace ? 'formatting/import-reorder' : hasImports ? 'import-reorder' : 'formatting';
  return `Omitted ${omittedHunks} ${label} hunk(s) across ${affectedFiles} file(s)`;
}

/**
 * Strip strictly provable import-reorder and safe whitespace-only noise hunks
 * from a unified git diff.
 */
export function stripNoiseHunks(rawDiff: string): NoiseSummary {
  if (!rawDiff || rawDiff.trim().length === 0) {
    return {
      diff: rawDiff,
      omittedHunks: 0,
      omittedFiles: 0,
      omittedLines: 0,
      noiseLinesByFile: new Map(),
      note: '',
    };
  }

  const { preamble, sections, hadTrailingNewline } = splitFileSections(rawDiff);
  if (sections.length === 0) {
    return {
      diff: rawDiff,
      omittedHunks: 0,
      omittedFiles: 0,
      omittedLines: 0,
      noiseLinesByFile: new Map(),
      note: '',
    };
  }

  const outLines: string[] = [...preamble];
  const noiseLinesByFile = new Map<string, number>();
  let omittedHunks = 0;
  let omittedFiles = 0;
  let omittedLines = 0;
  let hasImports = false;
  let hasWhitespace = false;

  for (const section of sections) {
    if (section.hunks.length === 0) {
      outLines.push(...section.headerLines);
      continue;
    }

    const kinds = classifyFileHunks(section);
    const keptHunks: RawHunk[] = [];
    let fileOmittedHunks = 0;
    let fileOmittedLines = 0;

    for (let i = 0; i < section.hunks.length; i++) {
      const hunk = section.hunks[i]!;
      const kind = kinds[i];
      if (kind !== null) {
        fileOmittedHunks += 1;
        fileOmittedLines += hunk.removed.length + hunk.added.length;
        if (kind === 'imports') hasImports = true;
        else if (kind === 'whitespace') hasWhitespace = true;
      } else {
        keptHunks.push(hunk);
      }
    }

    if (fileOmittedHunks > 0) {
      omittedHunks += fileOmittedHunks;
      omittedLines += fileOmittedLines;
      noiseLinesByFile.set(section.path, (noiseLinesByFile.get(section.path) ?? 0) + fileOmittedLines);
    }

    if (keptHunks.length === 0) {
      omittedFiles += 1;
      continue;
    }

    outLines.push(...section.headerLines);
    for (const hunk of keptHunks) {
      outLines.push(...hunk.lines);
    }
  }

  const diff = outLines.length > 0 ? `${outLines.join('\n')}${hadTrailingNewline ? '\n' : ''}` : '';
  const note = buildNoiseNote(omittedHunks, noiseLinesByFile.size, hasImports, hasWhitespace);

  return {
    diff,
    omittedHunks,
    omittedFiles,
    omittedLines,
    noiseLinesByFile,
    note,
  };
}
