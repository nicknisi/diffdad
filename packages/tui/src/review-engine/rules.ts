import { posix } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { Host } from './types.ts';

/** Files written for whoever works on the code, people or agents. One applies to its own directory and everything under it. */
const GUIDES = ['AGENTS.md', 'CLAUDE.md', 'REVIEW.md', 'BUGBOT.md'] as const;

/** Root-only instruction files checked once at the repository root. */
const ROOT_GUIDES = ['.cursor/BUGBOT.md', '.github/copilot-instructions.md'] as const;

/**
 * Single source of truth for guideline file glob patterns passed to Claude's `--disallowedTools`
 * so working-tree edits cannot tamper with base-ref review rules.
 */
export const CLAUDE_DISALLOWED_GUIDELINE_PATTERNS: readonly string[] = [
  'AGENTS.md',
  '**/AGENTS.md',
  'CLAUDE.md',
  '**/CLAUDE.md',
  'REVIEW.md',
  '**/REVIEW.md',
  'BUGBOT.md',
  '**/BUGBOT.md',
  'greptile.json',
  '**/greptile.json',
  '.greptile/**',
  '**/.greptile/**',
  '.coderabbit.yaml',
  '.coderabbit.yml',
  '.cursor/BUGBOT.md',
  '.claude/rules/**',
  '.github/instructions/**',
  '.github/copilot-instructions.md',
];

const GUIDELINE_BASENAMES = new Set(['agents.md', 'claude.md', 'review.md', 'bugbot.md', 'greptile.json']);

/**
 * Case-insensitive check for repository guideline/rule files that must be read from the base ref
 * rather than the untrusted working tree.
 */
export function isGuidelineFile(relPath: string): boolean {
  const normalized = relPath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .toLowerCase();
  if (!normalized) return false;
  const base = posix.basename(normalized);
  if (GUIDELINE_BASENAMES.has(base)) return true;
  if (normalized.startsWith('.greptile/') || normalized.includes('/.greptile/')) return true;
  if (normalized === '.coderabbit.yaml' || normalized === '.coderabbit.yml') return true;
  if (normalized === '.cursor/bugbot.md') return true;
  if (normalized.startsWith('.claude/rules/')) return true;
  if (normalized.startsWith('.github/instructions/')) return true;
  if (normalized === '.github/copilot-instructions.md') return true;
  return false;
}

export interface Rule {
  id?: string;
  rule: string;
  severity?: string;
  source?: string;
}

export interface DocRef {
  /** Repo-relative path of a file the reviewer should read for context. */
  path: string;
  description?: string;
}

export interface GuidelineBlock {
  readonly path: string;
  readonly title: string;
  readonly text: string;
  readonly paths: readonly string[];
}

export interface ProseEntry {
  readonly source: string;
  readonly title: string;
  readonly text: string;
  readonly scope?: readonly string[];
}

/** What applies to one changed file once every level from the repo root down is merged. */
export interface FileRules {
  ignored: boolean;
  rules: Rule[];
  /** Guidance in plain text, root first: `.greptile/` instructions and `rules.md`, guide files, scoped rules, and CodeRabbit path instructions. */
  prose: string[];
  docs: DocRef[];
  /** The files all of this was read from. */
  sources: string[];
  /** Structured prose entries with exact source path, heading title, and scope for overflow indexing. */
  proseEntries?: ProseEntry[];
}

export interface RulePreHint {
  readonly rule: string;
  readonly symbol: string;
  readonly path: string;
  readonly line: number;
}

interface Scoped {
  scope?: string[];
}

interface LevelProse extends Scoped {
  source: string;
  title: string;
  text: string;
  /** When true, `source` is only added to a file's `sources` list if `scope` matches that file. */
  scopedSource?: boolean;
}

interface Level {
  dir: string;
  rules: (Rule & Scoped & { enabled: boolean })[];
  disabled: string[];
  ignore?: string[];
  /** CodeRabbit's `path_filters`: with any plain pattern only what matches one is reviewed, and a `!` pattern always excludes. */
  filters?: string[];
  prose: LevelProse[];
  docs: (DocRef & Scoped)[];
  sources: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const strings = (value: unknown): string[] | undefined =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : undefined;

const scoped = (value: unknown): Scoped => {
  const scope = strings(value);
  return scope ? { scope } : {};
};

function globMatch(path: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().replace(/^(?:\.\/|\/)+/, '');
  if (!pattern) return false;
  if (posix.matchesGlob(path, pattern)) return true;
  if (pattern.includes('/**/') && posix.matchesGlob(path, pattern.replace(/\/\*\*\//g, '/'))) return true;
  if (pattern.startsWith('**/') && posix.matchesGlob(path, pattern.slice(3))) return true;
  // Node's posix.matchesGlob skips leading-dot segments for `*`/`**`; allow matching when the pattern itself does not target a dot segment.
  if ((path.startsWith('.') || path.includes('/.')) && !pattern.startsWith('.') && !pattern.includes('/.')) {
    const safePath = path
      .split('/')
      .map((seg) => (seg.startsWith('.') ? `__dot__${seg.slice(1)}` : seg))
      .join('/');
    if (posix.matchesGlob(safePath, pattern)) return true;
    if (pattern.includes('/**/') && posix.matchesGlob(safePath, pattern.replace(/\/\*\*\//g, '/'))) return true;
    if (pattern.startsWith('**/') && posix.matchesGlob(safePath, pattern.slice(3))) return true;
  }
  return false;
}

/**
 * True when a path is in a scope: it matches a positive pattern (or there are none) and no `!` pattern.
 * Paths and patterns are relative to the directory that holds the config folder.
 */
export function inScope(path: string, scope: readonly string[] | undefined): boolean {
  if (!scope || scope.length === 0) return true;
  if (scope.some((pattern) => pattern.startsWith('!') && globMatch(path, pattern.slice(1)))) return false;
  const positive = scope.filter((pattern) => !pattern.startsWith('!'));
  return positive.length === 0 || positive.some((pattern) => globMatch(path, pattern));
}

/** `.gitignore` matching: the last pattern that matches decides, and a pattern with no slash matches at any depth. */
export function ignores(path: string, patterns: readonly string[]): boolean {
  const parts = path.split('/');
  // Git never re-includes a file under an ignored directory, so every parent is checked as well as the file.
  return parts.some((_, index) => {
    const candidate = parts.slice(0, index + 1).join('/');
    const isDirectory = index < parts.length - 1;
    let ignored = false;
    for (const raw of patterns) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const negated = line.startsWith('!');
      const directoryOnly = line.endsWith('/');
      const body = line.slice(negated ? 1 : 0, directoryOnly ? -1 : undefined);
      // A slash anywhere but the end anchors the pattern to the config's directory.
      const glob = (body.includes('/') ? '' : '**/') + body.replace(/^\//, '');
      if ((isDirectory || !directoryOnly) && posix.matchesGlob(candidate, glob)) ignored = !negated;
    }
    return ignored;
  });
}

function parse(text: string, path: string, format: 'JSON' | 'YAML' = 'JSON'): Record<string, unknown> {
  let value: unknown;
  try {
    value = format === 'JSON' ? JSON.parse(text) : parseYaml(text);
  } catch (error) {
    // A config that can't be read must stop the review: skipping it would drop rules without a word.
    throw new Error(`${path} is not valid ${format}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  // A YAML file of nothing but comments is an empty config.
  if (format === 'YAML' && (value === null || value === undefined)) return {};
  if (!isRecord(value)) throw new Error(`${path} must hold ${format === 'JSON' ? 'a JSON object' : 'a YAML mapping'}`);
  return value;
}

function extractTitle(text: string, fallback: string): string {
  const heading = text.match(/^#{1,6}\s+(.+)$/m);
  if (heading?.[1]) return heading[1].trim();
  const firstLine = text
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return fallback;
  return firstLine.length > 80 ? `${firstLine.slice(0, 77).trimEnd()}...` : firstLine;
}

function splitCommaGlobs(raw: string): string[] {
  const out: string[] = [];
  let current = '';
  let braceDepth = 0;
  for (const ch of raw) {
    if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
    if (ch === ',' && braceDepth === 0) {
      const trimmed = current.trim().replace(/^['"]|['"]$/g, '');
      if (trimmed) out.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  const last = current.trim().replace(/^['"]|['"]$/g, '');
  if (last) out.push(last);
  return out;
}

function parseFrontmatterGlobs(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const out = value
      .filter((item): item is string => typeof item === 'string')
      .flatMap((item) => splitCommaGlobs(item));
    return out.length > 0 ? out : undefined;
  }
  if (typeof value === 'string') {
    const out = splitCommaGlobs(value);
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function parseFrontmatter(text: string): { frontmatter: Record<string, unknown> | undefined; body: string } {
  const emptyMatch = text.match(/^---\r?\n---(?:\r?\n|$)/);
  if (emptyMatch) {
    return { frontmatter: {}, body: text.slice(emptyMatch[0].length).trim() };
  }
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { frontmatter: undefined, body: text.trim() };
  try {
    const parsed = parseYaml(match[1]!);
    if (parsed === null || parsed === undefined) {
      return { frontmatter: {}, body: text.slice(match[0].length).trim() };
    }
    if (isRecord(parsed)) {
      return { frontmatter: parsed, body: text.slice(match[0].length).trim() };
    }
  } catch {
    // Malformed frontmatter falls back to treating the file as plain markdown.
  }
  return { frontmatter: undefined, body: text.trim() };
}

const IMPORT_REF_RE = /(?:^|[\s([])@([^\s`'")\]<>]+\.md)(?=$|[\s),.;:!?\]]|\b)/gi;

function extractMarkdownImports(text: string, importingPath: string): string[] {
  const dir = posix.dirname(importingPath);
  const baseDir = dir === '.' ? '' : dir;
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(IMPORT_REF_RE)) {
    const target = match[1];
    if (!target) continue;
    if (target.startsWith('/') || target.startsWith('\\') || target.startsWith('~') || target.includes('://')) {
      continue;
    }
    if (target.includes('\\')) continue;
    const normalized = posix.normalize(baseDir ? posix.join(baseDir, target) : target);
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) continue;
    if (normalized.startsWith('/') || normalized === importingPath) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    resolved.push(normalized);
  }
  return resolved;
}

function isPointerOnlyGuide(trimmed: string): boolean {
  if (!trimmed) return false;
  if (!/\s/.test(trimmed) && (GUIDES as readonly string[]).includes(posix.basename(trimmed.replace(/^@/, '')))) {
    return true;
  }
  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 && lines.every((line) => /^@[^\s`'")\]<>]+\.md$/i.test(line));
}

function parsePastReviewRules(text: string, sourcePath: string): (Rule & Scoped & { enabled: boolean })[] {
  const lines = text.split(/\r?\n/);
  const rules: (Rule & Scoped & { enabled: boolean })[] = [];
  let inSection = false;
  let index = 0;
  for (const line of lines) {
    if (/^##\s+from past reviews\s*$/i.test(line.trim())) {
      inSection = true;
      continue;
    }
    if (inSection && /^#{1,2}\s+/.test(line.trim())) {
      inSection = false;
      continue;
    }
    if (!inSection) continue;
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (!bullet?.[1]) continue;
    const ruleText = bullet[1].trim();
    if (!ruleText) continue;
    index += 1;
    rules.push({
      id: `${sourcePath}#past-${index}`,
      rule: ruleText,
      source: sourcePath,
      enabled: true,
    });
  }
  return rules;
}

/**
 * What a root `.coderabbit.yaml` adds: which files are reviewed, and instructions for the paths they name.
 * Version 3 keeps its filters under `reviews.behavior`. Everything else in the file is settings for CodeRabbit's own service.
 */
async function readCodeRabbit(level: Level, readBase: Host['readBase']): Promise<void> {
  for (const name of ['.coderabbit.yaml', '.coderabbit.yml']) {
    const text = await readBase(name);
    if (text === undefined) continue;
    const reviews = parse(text, name, 'YAML')['reviews'];
    if (isRecord(reviews)) {
      const behavior = reviews['behavior'];
      const filters = strings(reviews['path_filters'] ?? (isRecord(behavior) ? behavior['path_filters'] : undefined));
      if (filters && filters.length > 0) level.filters = filters;
      for (const item of Array.isArray(reviews['path_instructions']) ? reviews['path_instructions'] : []) {
        if (!isRecord(item) || typeof item['path'] !== 'string' || typeof item['instructions'] !== 'string') continue;
        const body = item['instructions'].trim();
        level.prose.push({
          scope: [item['path']],
          source: name,
          title: `Path instructions (${item['path']})`,
          text: `For files matching ${item['path']} (${name}):\n${body}`,
        });
      }
    }
    level.sources.push(name);
    return;
  }
}

async function addMarkdownGuide(
  level: Level,
  filePath: string,
  rawText: string,
  readBase: Host['readBase'],
  seenContent: Set<string>,
  seenSources: Set<string>,
  scope?: string[],
  scopedSource = false,
): Promise<void> {
  const trimmed = rawText.trim();
  if (!trimmed) return;

  if (posix.basename(filePath).toLowerCase() === 'review.md') {
    level.rules.push(...parsePastReviewRules(trimmed, filePath));
  }

  const imports = extractMarkdownImports(trimmed, filePath);
  const pointerOnly = isPointerOnlyGuide(trimmed);

  if (!pointerOnly && !seenContent.has(trimmed)) {
    seenContent.add(trimmed);
    if (!scopedSource && !seenSources.has(filePath)) {
      seenSources.add(filePath);
      level.sources.push(filePath);
    }
    level.prose.push({
      source: filePath,
      title: extractTitle(trimmed, filePath),
      text: `From ${filePath}:\n${trimmed}`,
      ...(scope ? { scope } : {}),
      ...(scopedSource ? { scopedSource: true } : {}),
    });
  }

  // Expand one level of `@path/to/file.md` imports without recursing into imported files.
  for (const importPath of imports) {
    const importedRaw = await readBase(importPath);
    const importedTrimmed = importedRaw?.trim();
    if (!importedTrimmed || seenContent.has(importedTrimmed)) continue;
    seenContent.add(importedTrimmed);
    if (!scopedSource && !seenSources.has(importPath)) {
      seenSources.add(importPath);
      level.sources.push(importPath);
    }
    level.prose.push({
      source: importPath,
      title: extractTitle(importedTrimmed, importPath),
      text: `From ${importPath}:\n${importedTrimmed}`,
      ...(scope ? { scope } : {}),
      ...(scopedSource ? { scopedSource: true } : {}),
    });
  }
}

async function readScopedMarkdownRules(
  level: Level,
  baseFiles: readonly string[],
  readBase: Host['readBase'],
  seenContent: Set<string>,
  seenSources: Set<string>,
): Promise<void> {
  const claudeRulePaths = baseFiles
    .filter((p) => p.startsWith('.claude/rules/') && p.toLowerCase().endsWith('.md'))
    .sort();
  const copilotInstructionPaths = baseFiles
    .filter((p) => p.startsWith('.github/instructions/') && p.toLowerCase().endsWith('.instructions.md'))
    .sort();

  const discovered: { path: string; kind: 'claude' | 'github' }[] = [
    ...claudeRulePaths.map((path) => ({ path, kind: 'claude' as const })),
    ...copilotInstructionPaths.map((path) => ({ path, kind: 'github' as const })),
  ];
  if (discovered.length === 0) return;

  const contents = await Promise.all(discovered.map((item) => readBase(item.path)));
  for (let index = 0; index < discovered.length; index += 1) {
    const raw = contents[index];
    if (!raw?.trim()) continue;
    const item = discovered[index]!;
    const { frontmatter, body } = parseFrontmatter(raw);
    if (!body) continue;
    const rawScope =
      item.kind === 'claude'
        ? (frontmatter?.['paths'] ?? frontmatter?.['applyTo'])
        : (frontmatter?.['applyTo'] ?? frontmatter?.['paths']);
    const scope = parseFrontmatterGlobs(rawScope);
    await addMarkdownGuide(level, item.path, body, readBase, seenContent, seenSources, scope, true);
  }
}

async function readLevel(
  dir: string,
  readBase: Host['readBase'],
  baseFiles?: readonly string[],
): Promise<Level | undefined> {
  const at = (name: string): string => (dir ? `${dir}/${name}` : name);
  const names = ['.greptile/config.json', '.greptile/rules.md', '.greptile/files.json'];
  const rootExtra = dir === '' ? [...ROOT_GUIDES] : [];
  const [config, rulesMd, files, ...guideContents] = await Promise.all([
    ...names.map((name) => readBase(at(name))),
    ...GUIDES.map((name) => readBase(at(name))),
    ...rootExtra.map((name) => readBase(name)),
  ]);
  const folder = config !== undefined || rulesMd !== undefined || files !== undefined;
  // Greptile ignores a greptile.json that sits beside a .greptile/ folder.
  const legacy = folder ? undefined : await readBase(at('greptile.json'));
  const raw =
    config !== undefined
      ? parse(config, at('.greptile/config.json'))
      : legacy !== undefined
        ? parse(legacy, at('greptile.json'))
        : {};

  const level: Level = {
    dir,
    rules: [],
    disabled: strings(raw['disabledRules']) ?? [],
    prose: [],
    docs: [],
    sources: [
      ...names.filter((_, index) => [config, rulesMd, files][index] !== undefined).map(at),
      ...(legacy === undefined ? [] : [at('greptile.json')]),
    ],
  };
  const ignore =
    typeof raw['ignorePatterns'] === 'string' ? raw['ignorePatterns'].split('\n') : strings(raw['ignorePatterns']);
  if (ignore) level.ignore = ignore;
  if (typeof raw['instructions'] === 'string' && raw['instructions'].trim()) {
    const configSource = config !== undefined ? at('.greptile/config.json') : at('greptile.json');
    level.prose.push({
      source: configSource,
      title: extractTitle(raw['instructions'], configSource),
      text: raw['instructions'],
    });
  }
  if (rulesMd?.trim()) {
    const rulesSource = at('.greptile/rules.md');
    level.prose.push({
      source: rulesSource,
      title: extractTitle(rulesMd, rulesSource),
      text: rulesMd,
    });
  }
  for (const item of Array.isArray(raw['rules']) ? raw['rules'] : []) {
    if (!isRecord(item) || typeof item['rule'] !== 'string') continue;
    level.rules.push({
      rule: item['rule'],
      enabled: item['enabled'] !== false,
      ...(typeof item['id'] === 'string' ? { id: item['id'] } : {}),
      ...(typeof item['severity'] === 'string' ? { severity: item['severity'] } : {}),
      ...scoped(item['scope']),
    });
  }
  const refs = files === undefined ? undefined : parse(files, at('.greptile/files.json'))['files'];
  for (const item of Array.isArray(refs) ? refs : []) {
    if (!isRecord(item) || typeof item['path'] !== 'string') continue;
    level.docs.push({
      path: posix.join(dir, item['path']),
      ...(typeof item['description'] === 'string' ? { description: item['description'] } : {}),
      ...scoped(item['scope']),
    });
  }

  const seenContent = new Set<string>();
  const seenSources = new Set<string>(level.sources);
  for (let index = 0; index < GUIDES.length; index += 1) {
    const text = guideContents[index];
    if (text === undefined) continue;
    await addMarkdownGuide(level, at(GUIDES[index]!), text, readBase, seenContent, seenSources);
  }
  for (let index = 0; index < rootExtra.length; index += 1) {
    const text = guideContents[GUIDES.length + index];
    if (text === undefined) continue;
    await addMarkdownGuide(level, rootExtra[index]!, text, readBase, seenContent, seenSources);
  }
  if (dir === '') {
    await readCodeRabbit(level, readBase);
    if (baseFiles) {
      await readScopedMarkdownRules(level, baseFiles, readBase, seenContent, seenSources);
    }
  }
  return level.sources.length > 0 || level.prose.length > 0 || level.rules.length > 0 ? level : undefined;
}

function merge(path: string, levels: readonly Level[], skip: readonly string[]): FileRules {
  const off = new Set(skip);
  const out: FileRules = { ignored: false, rules: [], prose: [], docs: [], sources: [], proseEntries: [] };
  const seenSources = new Set<string>();
  let filtered = false;
  for (const level of levels) {
    const relative = level.dir ? path.slice(level.dir.length + 1) : path;
    // A setting: the nearest level that names ignore patterns replaces its parents'.
    if (level.ignore) out.ignored = ignores(relative, level.ignore);
    if (level.filters && !inScope(relative, level.filters)) filtered = true;
    for (const id of level.disabled) off.add(id);
    for (const source of level.sources) {
      if (!seenSources.has(source)) {
        seenSources.add(source);
        out.sources.push(source);
      }
    }
    for (const entry of level.prose) {
      if (inScope(relative, entry.scope)) {
        out.prose.push(entry.text);
        out.proseEntries!.push({
          source: entry.source,
          title: entry.title,
          text: entry.text,
          ...(entry.scope ? { scope: entry.scope } : {}),
        });
        if (entry.scopedSource && !seenSources.has(entry.source)) {
          seenSources.add(entry.source);
          out.sources.push(entry.source);
        }
      }
    }
    for (const { scope, enabled, ...rule } of level.rules) {
      if (enabled && inScope(relative, scope)) out.rules.push(rule);
    }
    for (const { scope, ...doc } of level.docs) {
      if (inScope(relative, scope)) out.docs.push(doc);
    }
  }
  out.rules = out.rules.filter((rule) => rule.id === undefined || !off.has(rule.id));
  // Either config can take a file out of the review. Neither can put back one the other left out.
  out.ignored ||= filtered;
  return out;
}

/**
 * Resolve what the repository asks of each path, from the files it already has for that: `.greptile/` folders,
 * `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `BUGBOT.md`, `.cursor/BUGBOT.md`, `.github/copilot-instructions.md`,
 * `.claude/rules/**`, `.github/instructions/**`, and a root `.coderabbit.yaml`. It cascades the way Greptile does:
 * settings from the nearest folder win, while rules, prose and context files add up from the root down.
 */
export async function loadRules(
  paths: readonly string[],
  readBase: Host['readBase'],
  skipRules: readonly string[] = [],
  listBase?: () => Promise<readonly string[]>,
): Promise<Map<string, FileRules>> {
  const baseFiles = listBase ? await listBase() : undefined;
  const levels = new Map<string, Level | undefined>();
  const out = new Map<string, FileRules>();
  // One directory at a time: a host's readBase may spawn a process per call.
  for (const path of paths) {
    const parts = path.split('/').slice(0, -1);
    const found: Level[] = [];
    for (const dir of ['', ...parts.map((_, index) => parts.slice(0, index + 1).join('/'))]) {
      if (!levels.has(dir)) levels.set(dir, await readLevel(dir, readBase, dir === '' ? baseFiles : undefined));
      const level = levels.get(dir);
      if (level) found.push(level);
    }
    out.set(path, merge(path, found, skipRules));
  }
  return out;
}

const PROHIBITION_RE =
  /\b(?:never|don['’]t|do not|must not|mustn['’]t|should not|shouldn['’]t|avoid|forbid(?:den)?|ban(?:ned)?|prohibit(?:ed)?|disallowed?|no\s+raw)\b/i;

const POSITIVE_BEFORE_TOKEN_RE = /(?:^|[,;.]\s*|\binstead\s+)(?:use|prefer|switch to|replace with|call)\s+$/i;

const NEGATED_BEFORE_TOKEN_RE =
  /\b(?:never|don['’]t|do not|must not|mustn['’]t|should not|shouldn['’]t|avoid|not)\s+(?:use|call|prefer|invoke)\s+$/i;

const IDENT_TOKEN_RE = /^\.?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const MARKDOWN_PATH_RE = /\.(?:md|mdx|markdown)$/i;
const MAX_FORBIDDEN_HITS = 8;

interface ForbiddenEntry {
  readonly symbol: string;
  readonly rule: string;
  readonly docKey: string;
}

function extractForbiddenFromLine(line: string, docKey: string): ForbiddenEntry[] {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('`')) return [];
  const clauses = trimmed.split(/;\s+|\.\s+/);
  const out: ForbiddenEntry[] = [];
  for (const clause of clauses) {
    if (!PROHIBITION_RE.test(clause)) continue;
    for (const match of clause.matchAll(/`([^`]+)`/g)) {
      const rawToken = match[1]?.trim().replace(/\(\s*\)$/, '');
      if (!rawToken || rawToken.length < 3 || !IDENT_TOKEN_RE.test(rawToken)) continue;
      const before = clause.slice(0, match.index ?? 0);
      if (POSITIVE_BEFORE_TOKEN_RE.test(before) && !NEGATED_BEFORE_TOKEN_RE.test(before)) continue;
      out.push({ symbol: rawToken, rule: trimmed, docKey });
    }
  }
  return out;
}

function extractCallSymbols(lineText: string): string[] {
  const symbols = new Set<string>();
  // Member/method calls: obj.method( or a.b.method(
  for (const match of lineText.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\s*\(/g)) {
    const chain = match[1]!;
    symbols.add(chain);
    const parts = chain.split('.');
    if (parts.length > 2) {
      symbols.add(`${parts[parts.length - 2]}.${parts[parts.length - 1]}`);
    }
    const method = parts[parts.length - 1]!;
    if (method.length >= 6) {
      symbols.add(`.${method}`);
    }
  }
  // Standalone .method( calls where method name length >= 6
  for (const match of lineText.matchAll(/\.([A-Za-z_$][\w$]{5,})\s*\(/g)) {
    symbols.add(`.${match[1]!}`);
  }
  return [...symbols];
}

function matchesForbiddenSymbol(callSymbol: string, forbiddenSymbol: string): boolean {
  if (callSymbol === forbiddenSymbol) return true;
  if (forbiddenSymbol.startsWith('.') && callSymbol.endsWith(forbiddenSymbol)) return true;
  if (callSymbol.startsWith('.') && forbiddenSymbol.endsWith(callSymbol)) return true;
  return false;
}

/**
 * Deterministic pre-matcher scanning added lines (`+`) in non-markdown diffs for member/method calls
 * matching backtick-wrapped identifiers in prohibited rules or prose.
 */
export function findForbiddenRuleHits(rulesByFile: ReadonlyMap<string, FileRules>, rawDiff: string): RulePreHint[] {
  // First count distinct documents mentioning each token so overly generic tokens (>3 unrelated docs) are ignored.
  const tokenDocs = new Map<string, Set<string>>();
  const forbiddenByFile = new Map<string, ForbiddenEntry[]>();

  for (const [path, fileRules] of rulesByFile) {
    const entries: ForbiddenEntry[] = [];
    for (const rule of fileRules.rules) {
      const docKey = rule.source ?? rule.id ?? `rule:${rule.rule}`;
      for (const entry of extractForbiddenFromLine(rule.rule, docKey)) {
        entries.push(entry);
        let docs = tokenDocs.get(entry.symbol);
        if (!docs) {
          docs = new Set();
          tokenDocs.set(entry.symbol, docs);
        }
        docs.add(entry.docKey);
      }
    }
    const proseSources =
      fileRules.proseEntries ?? fileRules.prose.map((text, idx) => ({ source: `prose:${idx}`, text }));
    for (const block of proseSources) {
      const docKey = block.source;
      for (const line of block.text.split(/\r?\n/)) {
        for (const entry of extractForbiddenFromLine(line, docKey)) {
          entries.push(entry);
          let docs = tokenDocs.get(entry.symbol);
          if (!docs) {
            docs = new Set();
            tokenDocs.set(entry.symbol, docs);
          }
          docs.add(entry.docKey);
        }
      }
    }
    if (entries.length > 0) forbiddenByFile.set(path, entries);
  }

  const hits: RulePreHint[] = [];
  const seenHits = new Set<string>();
  let currentPath: string | undefined;
  let newLine = 0;

  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      currentPath = undefined;
      newLine = 0;
      const match = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      if (match?.[2]) currentPath = match[2];
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      currentPath = target === '/dev/null' ? undefined : target.replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('--- ')) continue;
    if (line.startsWith('@@ ')) {
      const match = line.match(/\+(\d+)/);
      newLine = match?.[1] ? Number.parseInt(match[1], 10) : 0;
      continue;
    }
    if (!currentPath || MARKDOWN_PATH_RE.test(currentPath)) continue;

    if (line.startsWith('+')) {
      const entries = forbiddenByFile.get(currentPath);
      if (entries && entries.length > 0) {
        const addedText = line.slice(1);
        const callSymbols = extractCallSymbols(addedText);
        for (const entry of entries) {
          if ((tokenDocs.get(entry.symbol)?.size ?? 0) > 3) continue;
          const matched = callSymbols.find((sym) => matchesForbiddenSymbol(sym, entry.symbol));
          if (!matched) continue;
          const hitKey = `${currentPath}:${newLine}:${entry.symbol}`;
          if (seenHits.has(hitKey)) continue;
          seenHits.add(hitKey);
          hits.push({
            rule: entry.rule,
            symbol: entry.symbol,
            path: currentPath,
            line: newLine,
          });
          if (hits.length >= MAX_FORBIDDEN_HITS) return hits;
        }
      }
      newLine += 1;
    } else if (line.startsWith(' ')) {
      newLine += 1;
    }
  }

  return hits;
}
