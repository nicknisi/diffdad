import { posix } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { Host } from './types.ts';

/** Files written for whoever works on the code, people or agents. One applies to its own directory and everything under it. */
const GUIDES = ['AGENTS.md', 'CLAUDE.md'];

export interface Rule {
  id?: string;
  rule: string;
  severity?: string;
}

export interface DocRef {
  /** Repo-relative path of a file the reviewer should read for context. */
  path: string;
  description?: string;
}

/** What applies to one changed file once every level from the repo root down is merged. */
export interface FileRules {
  ignored: boolean;
  rules: Rule[];
  /** Guidance in plain text, root first: `.greptile/` instructions and `rules.md`, `AGENTS.md` and `CLAUDE.md`, and CodeRabbit path instructions. */
  prose: string[];
  docs: DocRef[];
  /** The files all of this was read from. */
  sources: string[];
}

interface Scoped {
  scope?: string[];
}

interface Level {
  dir: string;
  rules: (Rule & Scoped & { enabled: boolean })[];
  disabled: string[];
  ignore?: string[];
  /** CodeRabbit's `path_filters`: with any plain pattern only what matches one is reviewed, and a `!` pattern always excludes. */
  filters?: string[];
  prose: (Scoped & { text: string })[];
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

/**
 * True when a path is in a scope: it matches a positive pattern (or there are none) and no `!` pattern.
 * Paths and patterns are relative to the directory that holds the `.greptile/` folder.
 * shortcut: node's matchesGlob keeps minimatch's defaults, so `*` and `**` skip dot-directories like `.github/`; swap the matcher if a repo scopes rules to those.
 */
export function inScope(path: string, scope: readonly string[] | undefined): boolean {
  if (!scope || scope.length === 0) return true;
  if (scope.some((pattern) => pattern.startsWith('!') && posix.matchesGlob(path, pattern.slice(1)))) return false;
  const positive = scope.filter((pattern) => !pattern.startsWith('!'));
  return positive.length === 0 || positive.some((pattern) => posix.matchesGlob(path, pattern));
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
        level.prose.push({
          scope: [item['path']],
          text: `For files matching ${item['path']} (${name}):\n${item['instructions'].trim()}`,
        });
      }
    }
    level.sources.push(name);
    return;
  }
}

async function readLevel(dir: string, readBase: Host['readBase']): Promise<Level | undefined> {
  const at = (name: string): string => (dir ? `${dir}/${name}` : name);
  const names = ['.greptile/config.json', '.greptile/rules.md', '.greptile/files.json'];
  const [config, rulesMd, files, ...guides] = await Promise.all(
    [...names, ...GUIDES].map((name) => readBase(at(name))),
  );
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
  if (typeof raw['instructions'] === 'string' && raw['instructions'].trim())
    level.prose.push({ text: raw['instructions'] });
  if (rulesMd?.trim()) level.prose.push({ text: rulesMd });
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

  const seen = new Set<string>();
  GUIDES.forEach((name, index) => {
    const text = guides[index]?.trim();
    // A guide that only points at another (a symlink, or an @import line) adds nothing, and neither does a copy of one.
    const pointer = text && !/\s/.test(text) && GUIDES.includes(posix.basename(text.replace(/^@/, '')));
    if (!text || seen.has(text) || pointer) return;
    seen.add(text);
    level.sources.push(at(name));
    level.prose.push({ text: `From ${at(name)}:\n${text}` });
  });
  if (dir === '') await readCodeRabbit(level, readBase);
  return level.sources.length > 0 ? level : undefined;
}

function merge(path: string, levels: readonly Level[], skip: readonly string[]): FileRules {
  const off = new Set(skip);
  const out: FileRules = { ignored: false, rules: [], prose: [], docs: [], sources: [] };
  let filtered = false;
  for (const level of levels) {
    const relative = level.dir ? path.slice(level.dir.length + 1) : path;
    // A setting: the nearest level that names ignore patterns replaces its parents'.
    if (level.ignore) out.ignored = ignores(relative, level.ignore);
    if (level.filters && !inScope(relative, level.filters)) filtered = true;
    for (const id of level.disabled) off.add(id);
    out.sources.push(...level.sources);
    for (const { scope, text } of level.prose) {
      if (inScope(relative, scope)) out.prose.push(text);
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
 * `AGENTS.md` and `CLAUDE.md`, and a root `.coderabbit.yaml`. It cascades the way Greptile does:
 * settings from the nearest folder win, while rules, prose and context files add up from the root down.
 * Rules, docs and learnings kept only in a review service's dashboard are not in the repository and so are not seen here.
 */
export async function loadRules(
  paths: readonly string[],
  readBase: Host['readBase'],
  skipRules: readonly string[] = [],
): Promise<Map<string, FileRules>> {
  const levels = new Map<string, Level | undefined>();
  const out = new Map<string, FileRules>();
  // One directory at a time: a host's readBase may spawn a process per call.
  for (const path of paths) {
    const parts = path.split('/').slice(0, -1);
    const found: Level[] = [];
    for (const dir of ['', ...parts.map((_, index) => parts.slice(0, index + 1).join('/'))]) {
      if (!levels.has(dir)) levels.set(dir, await readLevel(dir, readBase));
      const level = levels.get(dir);
      if (level) found.push(level);
    }
    out.set(path, merge(path, found, skipRules));
  }
  return out;
}
