/**
 * Pure Node >= 22 ESM repo-wide impact analysis:
 * - Repo-wide import index and unchanged caller lookup
 * - Observable-value reader search (HTTP status, error classes, content types, error messages)
 * - Backdated SQL migration detector
 * - Restated SQL function/view definition differ
 *
 * Clean-room MIT implementation with zero external or Bun dependencies.
 */

import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import { normalizeDiffPath, parseDiff } from './diff-parser.ts';
import type { DiffFile } from './types.ts';

const execFileAsync = promisify(execFile);

export const MAX_INDEXED_FILE_BYTES = 1_000_000;
export const MAX_INDEXED_FILES = 5_000;

/** Guard against git flag injection via untrusted branch/ref names. */
export function isSafeGitRef(ref: string): boolean {
  if (!ref || ref.startsWith('-') || /[\s\0\p{Cc}]/u.test(ref)) return false;
  return true;
}
const MAX_DIFF_LINES = 80;
const MAX_CONTEXT_CHARS = 6_000;
const MAX_OBSERVABLE_CANDIDATES = 25;
const MAX_READERS_PER_OBSERVABLE = 12;

const SKIP_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'vendor',
  'third_party',
  '__generated__',
  '__snapshots__',
  '.next',
  '.svelte-kit',
  '.git',
]);

const SOURCE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'vue',
  'svelte',
  'astro',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'swift',
  'php',
  'cs',
  'scala',
  'dart',
  'lua',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'c',
  'cc',
  'cpp',
  'cxx',
  'h',
  'hh',
  'hpp',
  'hxx',
  'm',
  'mm',
  'ex',
  'exs',
  'erl',
  'hrl',
  'clj',
  'cljs',
  'cljc',
  'edn',
  'hs',
  'ml',
  'mli',
  'jl',
  'r',
  'nim',
  'zig',
  'elm',
  'v',
  'groovy',
  'gradle',
  'pl',
  'pm',
  'sql',
  'tf',
  'tfvars',
  'hcl',
  'proto',
]);

const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;

const JS_TO_TS_SWAP: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx', '.ts'],
  '.mjs': ['.mts', '.ts'],
  '.cjs': ['.cts', '.ts'],
};

const BUILTIN_ERRORS = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
]);

export interface LocalImportIndex {
  readonly callers: ReadonlyMap<string, readonly string[]>;
  readonly filesScanned: number;
  readonly scope: 'repo' | 'diff';
}

export type ObservableKind = 'status' | 'class' | 'content-type' | 'message';

export interface ObservableReaderLocation {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  readonly isContract: boolean;
}

export interface ObservableReaderHit {
  readonly kind: ObservableKind;
  readonly value: string;
  readonly sourceFile: string;
  readonly readers: readonly ObservableReaderLocation[];
}

export interface BackdatedMigration {
  readonly path: string;
  readonly newestOnBase: string;
  readonly stamp: string;
  readonly newestStamp: string;
}

export interface RestatedSqlDiff {
  readonly path: string;
  readonly kind: 'function' | 'view';
  readonly name: string;
  readonly earlier: string | null;
  readonly isNew: boolean;
  readonly overridden: boolean;
  readonly diff: string;
}

export interface FileCallerImpact {
  readonly file: string;
  readonly unchangedCallers: readonly string[];
}

export interface AnalyzeRepoImpactOptions {
  readonly cwd: string;
  readonly baseRef?: string;
  readonly files?: readonly DiffFile[];
  readonly rawDiff: string;
}

export interface RepoImpactAnalysis {
  readonly importIndex: LocalImportIndex;
  readonly callersByFile: readonly FileCallerImpact[];
  readonly observableReaders: readonly ObservableReaderHit[];
  readonly backdatedMigrations: readonly BackdatedMigration[];
  readonly restatedSql: readonly RestatedSqlDiff[];
}

interface GitResult {
  readonly stdout: string;
  readonly ok: boolean;
  readonly code: number | null;
}

async function runGit(cwd: string, args: readonly string[], maxBuffer = 16 * 1024 * 1024): Promise<GitResult> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer,
      timeout: 10_000,
    });
    return { stdout, ok: true, code: 0 };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string };
    return {
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      ok: false,
      code: typeof e.code === 'number' ? e.code : null,
    };
  }
}

function toPosix(path: string): string {
  return path.split('\\').join('/');
}

function hasSkippedDir(relPath: string): boolean {
  const segments = relPath.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (seg !== undefined && SKIP_DIR_NAMES.has(seg)) return true;
  }
  return false;
}

function extensionOf(path: string): string {
  const base = path.split('/').pop() ?? path;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function shouldScanFile(relPath: string): boolean {
  if (!relPath || hasSkippedDir(relPath)) return false;
  return SOURCE_EXTENSIONS.has(extensionOf(relPath));
}

function moduleNameFromPath(path: string): string {
  const clean = path.split(/[?#]/, 1)[0] ?? path;
  const base = clean.split('/').pop() ?? clean;
  const dot = base.indexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function extractImportSpecifiers(text: string): string[] {
  const re = /(?:\bfrom\s+['"]|\bimport\s+['"]|\brequire\s*\(\s*['"]|(?<!\.)\bimport\s*\(\s*['"])([^'"]+)['"]/g;
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[1]) out.push(match[1]);
  }
  return out;
}

function resolveRelativeImport(
  importerPath: string,
  specifier: string,
  trackedSet: ReadonlySet<string>,
): string | null {
  const cleanSpec = specifier.split(/[?#]/, 1)[0] ?? specifier;
  if (!cleanSpec.startsWith('./') && !cleanSpec.startsWith('../')) return null;
  const dir = posix.dirname(importerPath);
  const candidate = posix.normalize(dir === '.' ? cleanSpec : posix.join(dir, cleanSpec));
  if (!candidate || candidate === '.' || candidate.startsWith('..')) return null;

  if (trackedSet.has(candidate)) return candidate;

  for (const [jsExt, tsExts] of Object.entries(JS_TO_TS_SWAP)) {
    if (candidate.endsWith(jsExt)) {
      const stem = candidate.slice(0, -jsExt.length);
      for (const tsExt of tsExts) {
        const swapped = `${stem}${tsExt}`;
        if (trackedSet.has(swapped)) return swapped;
      }
    }
  }

  for (const ext of RESOLVE_EXTENSIONS) {
    const withExt = `${candidate}${ext}`;
    if (trackedSet.has(withExt)) return withExt;
  }

  for (const ext of RESOLVE_EXTENSIONS) {
    const asIndex = `${candidate}/index${ext}`;
    if (trackedSet.has(asIndex)) return asIndex;
  }

  return null;
}

/**
 * Build a repo-wide import index using `git ls-files -z`.
 * Degrades cleanly to an empty diff-scoped index when `cwd` is not a git repo.
 */
export async function buildLocalImportIndex(cwd: string): Promise<LocalImportIndex> {
  const ls = await runGit(cwd, ['ls-files', '-z']);
  if (!ls.ok) {
    return { callers: new Map(), filesScanned: 0, scope: 'diff' };
  }

  const allFiles = ls.stdout
    .split('\0')
    .filter((entry) => entry.length > 0)
    .map(toPosix);

  const trackedSet = new Set(allFiles);
  const scannable = allFiles.filter(shouldScanFile).slice(0, MAX_INDEXED_FILES);
  const callersMap = new Map<string, string[]>();
  let filesScanned = 0;

  const BATCH_SIZE = 32;
  for (let i = 0; i < scannable.length; i += BATCH_SIZE) {
    const batch = scannable.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (relPath) => {
        const fullPath = join(cwd, relPath);
        try {
          const info = await lstat(fullPath);
          if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_INDEXED_FILE_BYTES) {
            return null;
          }
          const text = await readFile(fullPath, 'utf8');
          return { relPath, text };
        } catch {
          return null;
        }
      }),
    );

    for (const item of results) {
      if (!item) continue;
      filesScanned++;
      const seenKeys = new Set<string>();
      for (const spec of extractImportSpecifiers(item.text)) {
        let key: string | null = null;
        if (spec.startsWith('./') || spec.startsWith('../')) {
          const resolved = resolveRelativeImport(item.relPath, spec, trackedSet);
          if (resolved) {
            key = resolved;
          } else {
            const mod = moduleNameFromPath(spec);
            if (mod && mod !== '.' && mod !== '..' && mod !== 'index') {
              key = mod;
            }
          }
        } else {
          const mod = moduleNameFromPath(spec);
          if (mod && mod !== '.' && mod !== '..' && mod !== 'index') {
            key = mod;
          }
        }

        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        const list = callersMap.get(key);
        if (list) list.push(item.relPath);
        else callersMap.set(key, [item.relPath]);
      }
    }
  }

  const sortedCallers = new Map<string, readonly string[]>();
  for (const [key, list] of callersMap) {
    sortedCallers.set(
      key,
      [...list].sort((a, b) => a.localeCompare(b)),
    );
  }

  return {
    callers: sortedCallers,
    filesScanned,
    scope: 'repo',
  };
}

/**
 * Return untouched repo files that import `targetFile`, excluding `targetFile` itself
 * and any file already present in `changedFilesSet`.
 */
export function unchangedCallersOf(
  index: LocalImportIndex,
  targetFile: string,
  changedFilesSet: ReadonlySet<string>,
): string[] {
  const normTarget = toPosix(normalizeDiffPath(targetFile));
  const out = new Set<string>();

  const exact = index.callers.get(normTarget);
  if (exact) {
    for (const caller of exact) {
      if (caller !== normTarget && !changedFilesSet.has(caller)) {
        out.add(caller);
      }
    }
  }

  const mod = moduleNameFromPath(normTarget);
  if (mod && mod !== '.' && mod !== '..' && mod !== 'index') {
    const fallback = index.callers.get(mod);
    if (fallback) {
      for (const caller of fallback) {
        if (caller !== normTarget && !changedFilesSet.has(caller)) {
          out.add(caller);
        }
      }
    }
  }

  return [...out].sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------------------
// 2. Observable-value reader search
// ---------------------------------------------------------------------------

interface ObservableCandidate {
  readonly kind: ObservableKind;
  readonly value: string;
  readonly sourceFile: string;
}

const CONTRACT_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)openapi[^/]*\.(?:json|ya?ml)$/i,
  /(?:^|\/)swagger[^/]*\.(?:json|ya?ml)$/i,
  /\.proto$/i,
  /\.(?:graphql|gql)$/i,
  /\.schema\.json$/i,
];

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.[a-z0-9]+$/i;

function isContractFile(path: string): boolean {
  return CONTRACT_FILE_PATTERNS.some((re) => re.test(path));
}

function isTestFile(path: string): boolean {
  return TEST_FILE_RE.test(path);
}

function extractStatusCodes(line: string): string[] {
  const out: string[] = [];
  const patterns = [
    /\b(?:status|statusCode|httpStatus|status_code)\s*[:=]\s*([1-5]\d{2})\b/g,
    /\.(?:status|writeHead)\s*\(\s*([1-5]\d{2})\b/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m[1]) out.push(m[1]);
    }
  }
  return out;
}

function extractErrorClasses(line: string): string[] {
  const out: string[] = [];
  const re = /\b(?:throw\s+)?new\s+([A-Z][A-Za-z0-9_]*(?:Error|Exception|Fault|Failure))\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const cls = m[1];
    if (cls && !BUILTIN_ERRORS.has(cls)) out.push(cls);
  }
  return out;
}

function extractContentTypes(line: string): string[] {
  const out: string[] = [];
  const re =
    /['"`]((?:application|text|image|audio|video|multipart|font)\/[a-z0-9][a-z0-9.+-]*)(?:\s*;[^'"`]*)?['"`]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    if (m[1]) out.push(m[1].toLowerCase());
  }
  return out;
}

const MESSAGE_LINE_RE = /\b(?:throw|reject|Response|status|statusCode|Error|Exception)\b/;

function extractErrorMessages(line: string): string[] {
  if (!MESSAGE_LINE_RE.test(line)) return [];
  const out: string[] = [];
  const re = /'([^'\\\n]{4,120})'|"([^"\\\n]{4,120})"|`([^`\\$\n]{4,120})`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const msg = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (msg.length < 4 || msg.length > 120) continue;
    if (!/[a-zA-Z]/.test(msg)) continue;
    if (/^(?:application|text|image|audio|video|multipart|font)\//i.test(msg)) continue;
    out.push(msg);
  }
  return out;
}

function collectSymmetricDiff(removed: ReadonlySet<string>, added: ReadonlySet<string>): string[] {
  const diff: string[] = [];
  for (const v of removed) {
    if (!added.has(v)) diff.push(v);
  }
  for (const v of added) {
    if (!removed.has(v)) diff.push(v);
  }
  return diff;
}

function extractObservableCandidates(files: readonly DiffFile[]): ObservableCandidate[] {
  const candidates: ObservableCandidate[] = [];
  const seen = new Set<string>();

  const push = (kind: ObservableKind, value: string, sourceFile: string): void => {
    const key = `${kind}\0${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ kind, value, sourceFile });
  };

  for (const file of files) {
    const sourceFile = toPosix(normalizeDiffPath(file.file));
    const remStatus = new Set<string>();
    const addStatus = new Set<string>();
    const remClass = new Set<string>();
    const addClass = new Set<string>();
    const remCt = new Set<string>();
    const addCt = new Set<string>();
    const remMsg = new Set<string>();
    const addMsg = new Set<string>();

    for (const hunk of file.hunks) {
      for (const dl of hunk.lines) {
        if (dl.type === 'remove') {
          for (const v of extractStatusCodes(dl.content)) remStatus.add(v);
          for (const v of extractErrorClasses(dl.content)) remClass.add(v);
          for (const v of extractContentTypes(dl.content)) remCt.add(v);
          for (const v of extractErrorMessages(dl.content)) remMsg.add(v);
        } else if (dl.type === 'add') {
          for (const v of extractStatusCodes(dl.content)) addStatus.add(v);
          for (const v of extractErrorClasses(dl.content)) addClass.add(v);
          for (const v of extractContentTypes(dl.content)) addCt.add(v);
          for (const v of extractErrorMessages(dl.content)) addMsg.add(v);
        }
      }
    }

    for (const v of collectSymmetricDiff(remStatus, addStatus)) push('status', v, sourceFile);
    for (const v of collectSymmetricDiff(remClass, addClass)) push('class', v, sourceFile);
    for (const v of collectSymmetricDiff(remCt, addCt)) push('content-type', v, sourceFile);
    for (const v of collectSymmetricDiff(remMsg, addMsg)) push('message', v, sourceFile);
  }

  const kindRank: Record<ObservableKind, number> = {
    status: 0,
    class: 1,
    'content-type': 2,
    message: 3,
  };
  candidates.sort((a, b) => kindRank[a.kind] - kindRank[b.kind]);
  return candidates.slice(0, MAX_OBSERVABLE_CANDIDATES);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isProducerLine(kind: ObservableKind, value: string, text: string): boolean {
  const escaped = escapeRegExp(value);
  if (kind === 'class') {
    if (new RegExp(`\\bthrow\\s+new\\s+${escaped}\\b`).test(text)) return true;
    if (new RegExp(`\\bnew\\s+${escaped}\\s*\\(`).test(text)) return true;
    if (new RegExp(`\\bclass\\s+${escaped}\\b`).test(text)) return true;
    return false;
  }
  if (kind === 'status') {
    if (new RegExp(`\\bnew\\s+Response\\s*\\([^)]*\\b${escaped}\\b`).test(text)) return true;
    if (new RegExp(`\\.(?:status|writeHead)\\s*\\(\\s*${escaped}\\s*\\)`).test(text)) return true;
    return false;
  }
  if (kind === 'message') {
    if (/\b(?:throw\s+new|reject\s*\()/.test(text)) return true;
    return false;
  }
  return false;
}

function readerRank(path: string): number {
  if (isContractFile(path)) return 0;
  if (isTestFile(path)) return 1;
  return 2;
}

/**
 * Scan `rawDiff` for changed externally observable values (HTTP status codes, error classes,
 * content types, literal error messages) and search tracked repo files for readers.
 * Contract files are ranked first, then tests, then general code.
 */
export async function findObservableReaders(
  cwd: string,
  rawDiff: string,
  files?: readonly DiffFile[],
): Promise<ObservableReaderHit[]> {
  const parsed = files && files.length > 0 ? files : parseDiff(rawDiff);
  if (parsed.length === 0) return [];

  const candidates = extractObservableCandidates(parsed);
  if (candidates.length === 0) return [];

  const changedFilesSet = new Set(parsed.map((f) => toPosix(normalizeDiffPath(f.file))));
  const hits: ObservableReaderHit[] = [];

  for (const cand of candidates) {
    const args = ['-c', 'core.quotePath=false', 'grep', '-n', '-I', '--no-color', '-F'];
    if (cand.kind === 'status' || cand.kind === 'class') {
      args.push('-w');
    }
    args.push('-e', cand.value, '--');

    const res = await runGit(cwd, args);
    if (!res.ok) {
      // code 1 means no matches; any other error (e.g. not a git repo) stops searching cleanly.
      if (res.code !== 1) return [];
      continue;
    }

    const readers: ObservableReaderLocation[] = [];
    for (const rawLine of res.stdout.split('\n')) {
      if (!rawLine) continue;
      const firstColon = rawLine.indexOf(':');
      if (firstColon <= 0) continue;
      const secondColon = rawLine.indexOf(':', firstColon + 1);
      if (secondColon <= firstColon + 1) continue;

      const filePath = toPosix(rawLine.slice(0, firstColon));
      const lineNum = Number(rawLine.slice(firstColon + 1, secondColon));
      const text = rawLine.slice(secondColon + 1).trim();

      if (!Number.isFinite(lineNum) || lineNum <= 0) continue;
      if (changedFilesSet.has(filePath) || hasSkippedDir(filePath)) continue;
      if (isProducerLine(cand.kind, cand.value, text)) continue;

      readers.push({
        path: filePath,
        line: lineNum,
        text: text.length > 200 ? `${text.slice(0, 197)}...` : text,
        isContract: isContractFile(filePath),
      });
    }

    if (readers.length === 0) continue;

    readers.sort((a, b) => {
      const ra = readerRank(a.path);
      const rb = readerRank(b.path);
      if (ra !== rb) return ra - rb;
      const cmpPath = a.path.localeCompare(b.path);
      if (cmpPath !== 0) return cmpPath;
      return a.line - b.line;
    });

    hits.push({
      kind: cand.kind,
      value: cand.value,
      sourceFile: cand.sourceFile,
      readers: readers.slice(0, MAX_READERS_PER_OBSERVABLE),
    });
  }

  return hits;
}

// ---------------------------------------------------------------------------
// 3. Backdated SQL migration detector
// ---------------------------------------------------------------------------

interface MigrationStamp {
  readonly kind: 'date' | 'seq';
  /** Normalized comparable key: 14-digit zero-padded string for dates, or fixed-width digits for seq. */
  readonly normalized: string;
  readonly width: number;
  readonly raw: string;
}

function parseMigrationStamp(filePath: string): MigrationStamp | null {
  const base = posix.basename(filePath);
  if (!base.toLowerCase().endsWith('.sql')) return null;

  // YYYY-MM-DD (optional HHMMSS / HH-MM-SS)
  const isoMatch = base.match(/^(\d{4})-(\d{2})-(\d{2})(?:[_T-](\d{2})[-:]?(\d{2})[-:]?(\d{2}))?(?=[_.\-\s])/);
  if (isoMatch?.[1] && isoMatch[2] && isoMatch[3]) {
    const raw = isoMatch[0];
    const digits = `${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}${isoMatch[4] ?? ''}${isoMatch[5] ?? ''}${isoMatch[6] ?? ''}`;
    return {
      kind: 'date',
      normalized: digits.padEnd(14, '0'),
      width: digits.length,
      raw,
    };
  }

  // 8-14 digit numeric timestamp/date prefix (e.g. 20260115_ or 20260115120000_)
  const dateDigitsMatch = base.match(/^(\d{8,14})(?=[_.\-\s])/);
  if (dateDigitsMatch?.[1]) {
    const digits = dateDigitsMatch[1];
    return {
      kind: 'date',
      normalized: digits.padEnd(14, '0'),
      width: digits.length,
      raw: digits,
    };
  }

  // Monotonic 4-7 digit prefix (e.g. 0042_)
  const seqMatch = base.match(/^(\d{4,7})(?=[_.\-\s])/);
  if (seqMatch?.[1]) {
    const digits = seqMatch[1];
    return {
      kind: 'seq',
      normalized: digits,
      width: digits.length,
      raw: digits,
    };
  }

  return null;
}

function compareStamps(a: MigrationStamp, b: MigrationStamp): number {
  if (a.normalized < b.normalized) return -1;
  if (a.normalized > b.normalized) return 1;
  return 0;
}

async function listBaseFiles(cwd: string, baseRef: string): Promise<string[] | null> {
  if (!isSafeGitRef(baseRef)) return null;
  const res = await runGit(cwd, ['ls-tree', '-r', '-z', '--name-only', baseRef]);
  if (!res.ok) return null;
  return res.stdout
    .split('\0')
    .filter((entry) => entry.length > 0)
    .map(toPosix);
}

/**
 * Detect newly added `.sql` files whose date/sequence prefix sorts strictly before
 * the newest existing `.sql` migration in the same directory on `baseRef`.
 */
export async function detectBackdatedMigrations(
  cwd: string,
  baseRef: string,
  files: readonly DiffFile[],
  preloadedBaseFiles?: readonly string[] | null,
): Promise<BackdatedMigration[]> {
  const baseFiles = preloadedBaseFiles !== undefined ? preloadedBaseFiles : await listBaseFiles(cwd, baseRef);
  if (!baseFiles) return [];

  const baseSet = new Set(baseFiles);
  const peersByDir = new Map<string, Array<{ path: string; stamp: MigrationStamp }>>();

  for (const p of baseFiles) {
    if (!p.toLowerCase().endsWith('.sql')) continue;
    const stamp = parseMigrationStamp(p);
    if (!stamp) continue;
    const dir = posix.dirname(p);
    const list = peersByDir.get(dir);
    if (list) list.push({ path: p, stamp });
    else peersByDir.set(dir, [{ path: p, stamp }]);
  }

  const backdated: BackdatedMigration[] = [];

  for (const f of files) {
    if (f.isDeleted) continue;
    const normPath = toPosix(normalizeDiffPath(f.file));
    if (!normPath.toLowerCase().endsWith('.sql')) continue;
    if (baseSet.has(normPath)) continue;

    const stamp = parseMigrationStamp(normPath);
    if (!stamp) continue;

    const dir = posix.dirname(normPath);
    const allPeers = peersByDir.get(dir);
    if (!allPeers || allPeers.length === 0) continue;

    let compatiblePeers: Array<{ path: string; stamp: MigrationStamp }>;
    if (stamp.kind === 'date') {
      compatiblePeers = allPeers.filter((p) => p.stamp.kind === 'date');
    } else {
      // Monotonic sequence: require all stamped peers in the directory to share the same digit width.
      const allSameSeqWidth = allPeers.every((p) => p.stamp.kind === 'seq' && p.stamp.width === stamp.width);
      compatiblePeers = allSameSeqWidth ? allPeers : [];
    }

    if (compatiblePeers.length === 0) continue;

    let newest = compatiblePeers[0]!;
    for (let i = 1; i < compatiblePeers.length; i++) {
      const peer = compatiblePeers[i]!;
      if (compareStamps(peer.stamp, newest.stamp) > 0) {
        newest = peer;
      }
    }

    if (compareStamps(stamp, newest.stamp) < 0) {
      backdated.push({
        path: normPath,
        newestOnBase: newest.path,
        stamp: stamp.raw,
        newestStamp: newest.stamp.raw,
      });
    }
  }

  return backdated.sort((a, b) => a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------------------
// 4. Restated SQL definition differ
// ---------------------------------------------------------------------------

interface SqlDefinition {
  readonly kind: 'function' | 'view';
  readonly name: string;
  readonly canonicalName: string;
  readonly bareName: string;
  readonly body: string;
}

const SQL_CREATE_RE =
  /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:TEMP|TEMPORARY|RECURSIVE|MATERIALIZED)\s+)*(FUNCTION|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)(?:\s*\.\s*(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*))?)/gi;

function normalizeSqlIdentifier(raw: string): { display: string; canonical: string; bare: string } {
  const cleaned = raw
    .replace(/\s*\.\s*/g, '.')
    .replace(/"/g, '')
    .trim();
  const lower = cleaned.toLowerCase();
  const canonical = lower.startsWith('public.') ? lower.slice('public.'.length) : lower;
  const dot = canonical.lastIndexOf('.');
  const bare = dot >= 0 ? canonical.slice(dot + 1) : canonical;
  return { display: cleaned, canonical, bare };
}

function isInsideLineComment(sql: string, index: number): boolean {
  const lineStart = sql.lastIndexOf('\n', index) + 1;
  const prefix = sql.slice(lineStart, index);
  return prefix.includes('--');
}

function findSqlStatementEnd(sql: string, startIndex: number): number {
  let i = startIndex;
  const len = sql.length;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag: string | null = null;

  while (i < len) {
    const ch = sql[i]!;
    const next = i + 1 < len ? sql[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (dollarTag !== null) {
      if (ch === '$' && sql.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      i++;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === '$') {
      const tagMatch = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch?.[0]) {
        dollarTag = tagMatch[0];
        i += dollarTag.length;
        continue;
      }
    }
    if (ch === ';') {
      return i + 1;
    }
    i++;
  }

  return len;
}

function extractSqlDefinitions(sql: string): SqlDefinition[] {
  const defs: SqlDefinition[] = [];
  const re = new RegExp(SQL_CREATE_RE.source, 'gi');
  let lastEnd = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(sql)) !== null) {
    if (match.index < lastEnd) continue;
    if (isInsideLineComment(sql, match.index)) continue;

    const kindRaw = match[1]?.toLowerCase();
    const rawName = match[2];
    if ((kindRaw !== 'function' && kindRaw !== 'view') || !rawName) continue;

    const end = findSqlStatementEnd(sql, match.index);
    const body = sql.slice(match.index, end).replace(/\r\n/g, '\n').trim();
    const id = normalizeSqlIdentifier(rawName);
    defs.push({
      kind: kindRaw,
      name: id.display,
      canonicalName: id.canonical,
      bareName: id.bare,
      body,
    });
    lastEnd = end;
    re.lastIndex = end;
  }

  return defs;
}

interface DiffOp {
  readonly type: 'context' | 'remove' | 'add';
  readonly line: string;
  readonly oldLine?: number;
  readonly newLine?: number;
}

function computeLineOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'context', line: oldLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const m = midOld.length;
  const n = midNew.length;

  if (m === 0 && n === 0) {
    // identical
  } else if (m * n > 250_000) {
    // Guard against huge quadratic DP tables.
    for (let i = 0; i < m; i++) {
      ops.push({ type: 'remove', line: midOld[i]!, oldLine: prefix + i + 1 });
    }
    for (let j = 0; j < n; j++) {
      ops.push({ type: 'add', line: midNew[j]!, newLine: prefix + j + 1 });
    }
  } else {
    const dp: number[][] = Array.from({ length: m + 1 }, () => Array.from({ length: n + 1 }, () => 0));
    for (let i = m - 1; i >= 0; i--) {
      const row = dp[i]!;
      const nextRow = dp[i + 1]!;
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          row[j] = (nextRow[j + 1] ?? 0) + 1;
        } else {
          const down = nextRow[j] ?? 0;
          const right = row[j + 1] ?? 0;
          row[j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'context', line: midOld[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++;
        j++;
      } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
        ops.push({ type: 'remove', line: midOld[i]!, oldLine: prefix + i + 1 });
        i++;
      } else {
        ops.push({ type: 'add', line: midNew[j]!, newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'remove', line: midOld[i]!, oldLine: prefix + i + 1 });
      i++;
    }
    while (j < n) {
      ops.push({ type: 'add', line: midNew[j]!, newLine: prefix + j + 1 });
      j++;
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = oldLines.length - suffix + k;
    const newIdx = newLines.length - suffix + k;
    ops.push({ type: 'context', line: oldLines[oldIdx]!, oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  return ops;
}

/** Compute a compact unified diff (2 lines of context, capped at 80 lines). */
function unifiedDiffText(oldText: string, newText: string, contextLines = 2, maxLines = MAX_DIFF_LINES): string {
  const oldLines = oldText.replace(/\r\n/g, '\n').split('\n');
  const newLines = newText.replace(/\r\n/g, '\n').split('\n');
  const ops = computeLineOps(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== 'context') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return '';

  // Merge ranges within 2 * contextLines of each other.
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  const out: string[] = [];
  let truncated = false;

  for (const range of ranges) {
    const slice = ops.slice(range.start, range.end + 1);
    let oldStart = 0;
    let oldCount = 0;
    let newStart = 0;
    let newCount = 0;

    for (const op of slice) {
      if (op.type === 'context' || op.type === 'remove') {
        if (oldStart === 0 && op.oldLine !== undefined) oldStart = op.oldLine;
        oldCount++;
      }
      if (op.type === 'context' || op.type === 'add') {
        if (newStart === 0 && op.newLine !== undefined) newStart = op.newLine;
        newCount++;
      }
    }

    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    if (out.length >= maxLines) {
      truncated = true;
      break;
    }

    for (const op of slice) {
      const prefix = op.type === 'add' ? '+' : op.type === 'remove' ? '-' : ' ';
      out.push(`${prefix}${op.line}`);
      if (out.length >= maxLines) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  if (truncated) {
    out[out.length - 1] = '... (truncated)';
  }

  return out.join('\n');
}

async function readNewSqlContent(cwd: string, file: DiffFile): Promise<string> {
  const normPath = toPosix(normalizeDiffPath(file.file));
  try {
    return await readFile(join(cwd, normPath), 'utf8');
  } catch {
    // Fall back to HEAD or diff additions
  }

  const headRes = await runGit(cwd, ['show', `HEAD:${normPath}`]);
  if (headRes.ok) return headRes.stdout;

  const lines: string[] = [];
  for (const hunk of file.hunks) {
    for (const dl of hunk.lines) {
      if (dl.type === 'add' || dl.type === 'context') {
        lines.push(dl.content);
      }
    }
  }
  return lines.join('\n');
}

/**
 * For every `.sql` file touched in `rawDiff`, extract `CREATE [OR REPLACE] [MATERIALIZED] (FUNCTION|VIEW)`
 * definitions and diff them against their prior definition on `baseRef`.
 */
export async function diffRestatedSqlDefinitions(
  cwd: string,
  baseRef: string,
  rawDiff: string,
  files?: readonly DiffFile[],
  preloadedBaseFiles?: readonly string[] | null,
): Promise<RestatedSqlDiff[]> {
  const parsed = files && files.length > 0 ? files : parseDiff(rawDiff);
  const touchedSql = parsed.filter(
    (f) => !f.isDeleted && toPosix(normalizeDiffPath(f.file)).toLowerCase().endsWith('.sql'),
  );
  if (touchedSql.length === 0 || !isSafeGitRef(baseRef)) return [];

  const baseFiles = preloadedBaseFiles !== undefined ? preloadedBaseFiles : await listBaseFiles(cwd, baseRef);
  if (!baseFiles) return [];

  const baseSqlFiles = baseFiles.filter((p) => p.toLowerCase().endsWith('.sql'));
  const baseDefCache = new Map<string, readonly SqlDefinition[]>();

  const loadBaseDefs = async (path: string): Promise<readonly SqlDefinition[]> => {
    const cached = baseDefCache.get(path);
    if (cached) return cached;
    const res = await runGit(cwd, ['show', `${baseRef}:${path}`]);
    const defs = res.ok ? extractSqlDefinitions(res.stdout) : [];
    baseDefCache.set(path, defs);
    return defs;
  };

  const results: RestatedSqlDiff[] = [];

  for (const file of touchedSql) {
    const normPath = toPosix(normalizeDiffPath(file.file));
    const newSql = await readNewSqlContent(cwd, file);
    const newDefs = extractSqlDefinitions(newSql);
    if (newDefs.length === 0) continue;

    const newStamp = parseMigrationStamp(normPath);

    for (const def of newDefs) {
      // Narrow candidate base SQL files via git grep on baseRef when available.
      let candidatePaths: string[] = [];
      const grepRes = await runGit(cwd, [
        '-c',
        'core.quotePath=false',
        'grep',
        '-l',
        '-I',
        '-i',
        '-F',
        '-e',
        def.bareName,
        baseRef,
        '--',
        '*.sql',
      ]);
      if (grepRes.ok) {
        const refPrefix = `${baseRef}:`;
        candidatePaths = grepRes.stdout
          .split('\n')
          .filter((l) => l.length > 0)
          .map((l) => toPosix(l.startsWith(refPrefix) ? l.slice(refPrefix.length) : l));
      } else if (grepRes.code !== 1) {
        candidatePaths = baseSqlFiles.slice(0, 200);
      }

      const matches: Array<{ path: string; stamp: MigrationStamp | null; def: SqlDefinition }> = [];
      for (const basePath of candidatePaths) {
        const baseDefs = await loadBaseDefs(basePath);
        const found = baseDefs.find((b) => b.kind === def.kind && b.canonicalName === def.canonicalName);
        if (found) {
          matches.push({ path: basePath, stamp: parseMigrationStamp(basePath), def: found });
        }
      }

      if (matches.length === 0) {
        results.push({
          path: normPath,
          kind: def.kind,
          name: def.name,
          earlier: null,
          isNew: true,
          overridden: false,
          diff: '',
        });
        continue;
      }

      // Partition into prior (or same-file) vs later-dated base files.
      const prior: typeof matches = [];
      const later: typeof matches = [];

      for (const m of matches) {
        if (m.path === normPath || !newStamp || !m.stamp || m.stamp.kind !== newStamp.kind) {
          prior.push(m);
        } else if (compareStamps(m.stamp, newStamp) <= 0) {
          prior.push(m);
        } else {
          later.push(m);
        }
      }

      const pickNewest = (list: typeof matches) => {
        let best = list[0]!;
        for (let i = 1; i < list.length; i++) {
          const cur = list[i]!;
          if (cur.stamp && best.stamp && cur.stamp.kind === best.stamp.kind) {
            if (compareStamps(cur.stamp, best.stamp) > 0) best = cur;
          } else if (cur.path > best.path) {
            best = cur;
          }
        }
        return best;
      };

      const overridden = later.length > 0;
      const chosen = prior.length > 0 ? pickNewest(prior) : pickNewest(later);
      const diff = unifiedDiffText(chosen.def.body, def.body);

      results.push({
        path: normPath,
        kind: def.kind,
        name: def.name,
        earlier: chosen.path,
        isNew: false,
        overridden,
        diff,
      });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// 5. Combined entry point & formatter
// ---------------------------------------------------------------------------

/**
 * Run all 4 repo-wide impact analyses safely.
 * Gracefully degrades to empty results if `cwd` is not a git repo or `baseRef` is missing.
 */
export async function analyzeRepoImpact(options: AnalyzeRepoImpactOptions): Promise<RepoImpactAnalysis> {
  const { cwd, rawDiff } = options;
  const baseRef = options.baseRef ?? '';
  const files = options.files && options.files.length > 0 ? options.files : parseDiff(rawDiff);

  const emptyIndex: LocalImportIndex = { callers: new Map(), filesScanned: 0, scope: 'diff' };

  try {
    const baseFilesPromise = baseRef ? listBaseFiles(cwd, baseRef) : Promise.resolve(null);
    const [importIndex, observableReaders, baseFiles] = await Promise.all([
      buildLocalImportIndex(cwd).catch(() => emptyIndex),
      findObservableReaders(cwd, rawDiff, files).catch(() => [] as ObservableReaderHit[]),
      baseFilesPromise.catch(() => null),
    ]);

    const [backdatedMigrations, restatedSql] = await Promise.all([
      baseRef
        ? detectBackdatedMigrations(cwd, baseRef, files, baseFiles).catch(() => [] as BackdatedMigration[])
        : Promise.resolve([] as BackdatedMigration[]),
      baseRef
        ? diffRestatedSqlDefinitions(cwd, baseRef, rawDiff, files, baseFiles).catch(() => [] as RestatedSqlDiff[])
        : Promise.resolve([] as RestatedSqlDiff[]),
    ]);

    const changedFilesSet = new Set(files.map((f) => toPosix(normalizeDiffPath(f.file))));
    const callersByFile: FileCallerImpact[] = [];
    for (const f of files) {
      const norm = toPosix(normalizeDiffPath(f.file));
      const unchangedCallers = unchangedCallersOf(importIndex, norm, changedFilesSet);
      if (unchangedCallers.length > 0) {
        callersByFile.push({ file: norm, unchangedCallers });
      }
    }
    callersByFile.sort((a, b) => b.unchangedCallers.length - a.unchangedCallers.length || a.file.localeCompare(b.file));

    return {
      importIndex,
      callersByFile,
      observableReaders,
      backdatedMigrations,
      restatedSql,
    };
  } catch {
    return {
      importIndex: emptyIndex,
      callersByFile: [],
      observableReaders: [],
      backdatedMigrations: [],
      restatedSql: [],
    };
  }
}

/**
 * Format a tight, high-signal plain-text summary of repo-wide impact analysis
 * capped cleanly around 6,000 characters.
 */
export function formatRepoImpactContext(analysis: RepoImpactAnalysis): string {
  const sections: string[] = [];

  if (analysis.callersByFile.length > 0) {
    const lines = ['Repo-wide unchanged callers:'];
    for (const entry of analysis.callersByFile.slice(0, 15)) {
      const shown = entry.unchangedCallers.slice(0, 8);
      const extra = entry.unchangedCallers.length - shown.length;
      const suffix = extra > 0 ? ` (+${extra} more)` : '';
      lines.push(`- ${entry.file} (${entry.unchangedCallers.length}): ${shown.join(', ')}${suffix}`);
    }
    sections.push(lines.join('\n'));
  }

  if (analysis.observableReaders.length > 0) {
    const lines = ['Observable value readers:'];
    for (const hit of analysis.observableReaders.slice(0, 15)) {
      lines.push(`- [${hit.kind}] ${hit.value} (changed in ${hit.sourceFile}):`);
      for (const r of hit.readers.slice(0, 8)) {
        const tag = r.isContract ? '[contract] ' : '';
        lines.push(`  - ${tag}${r.path}:${r.line} ${r.text}`);
      }
    }
    sections.push(lines.join('\n'));
  }

  if (analysis.backdatedMigrations.length > 0) {
    const lines = ['Backdated SQL migrations:'];
    for (const m of analysis.backdatedMigrations) {
      lines.push(`- ${m.path} (${m.stamp}) sorts before base newest ${m.newestOnBase} (${m.newestStamp})`);
    }
    sections.push(lines.join('\n'));
  }

  const restatedWithPrior = analysis.restatedSql.filter((r) => r.earlier !== null);
  if (restatedWithPrior.length > 0) {
    const lines = ['Restated SQL definitions:'];
    for (const r of restatedWithPrior) {
      const overrideNote = r.overridden ? ', OVERRIDDEN by later base migration' : '';
      lines.push(`- ${r.kind} ${r.name} in ${r.path} (prior: ${r.earlier}${overrideNote}):`);
      if (r.diff) {
        lines.push(r.diff);
      } else {
        lines.push('  (no textual changes)');
      }
    }
    sections.push(lines.join('\n'));
  }

  if (sections.length === 0) return '';

  const text = sections.join('\n\n');
  if (text.length <= MAX_CONTEXT_CHARS) return text;
  const suffix = '\n... (truncated)';
  return `${text.slice(0, MAX_CONTEXT_CHARS - suffix.length)}${suffix}`;
}
