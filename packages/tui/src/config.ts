import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { BACKENDS, type BackendChoice } from './backends.ts';
import { ACCENT_PALETTES } from './brand.ts';
import type { RepoSlug } from './diff-parser.ts';
import type { AccentId } from './types.ts';

export interface DashboardFilterConfig {
  readonly title: string;
  readonly query: string;
  readonly limit?: number;
  readonly excludeArchived?: boolean;
}

export interface DadConfig {
  readonly accent?: AccentId;
  readonly backend?: BackendChoice;
  readonly model?: string;
  readonly thinking?: string;
  readonly pollSeconds?: number;
  readonly includeDefaults?: boolean;
  readonly filters?: readonly DashboardFilterConfig[];
}

export interface LoadedDadConfig {
  readonly config: DadConfig;
  readonly path: string;
  readonly exists: boolean;
  readonly warning?: string;
}

export interface DashboardSection {
  readonly id: string;
  readonly title: string;
  readonly kind: 'search' | 'repo';
  readonly query: string;
  readonly repo?: RepoSlug;
  readonly limit: number;
  readonly excludeArchived: boolean;
  readonly custom: boolean;
}

const VALID_ACCENTS = new Set<string>(ACCENT_PALETTES.map((p) => p.id));
const VALID_BACKENDS = new Set<string>(['auto', ...BACKENDS]);

/** Resolve `$XDG_CONFIG_HOME/dad/config.json` (defaults to `~/.config/dad/config.json`). */
export function defaultConfigPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const base = env['XDG_CONFIG_HOME']?.trim() || join(homedir(), '.config');
  return join(base, 'dad', 'config.json');
}

/**
 * Strip `//` line comments and `/* ... *\/` block comments from JSONC while keeping
 * string literals (including `https://...` URLs) completely intact.
 */
export function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function normalizeFilterEntry(raw: unknown): DashboardFilterConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
  const query = typeof rec['query'] === 'string' ? rec['query'].trim() : '';
  if (!title || !query) return null;
  const limitRaw = rec['limit'];
  const limit =
    typeof limitRaw === 'number' && Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 100
      ? limitRaw
      : undefined;
  const excludeArchived = typeof rec['excludeArchived'] === 'boolean' ? rec['excludeArchived'] : undefined;
  return {
    title,
    query,
    ...(limit !== undefined ? { limit } : {}),
    ...(excludeArchived !== undefined ? { excludeArchived } : {}),
  };
}

export function parseDadConfigText(raw: string): { readonly config: DadConfig; readonly warning?: string } {
  const cleaned = stripJsonComments(raw).trim();
  if (!cleaned) return { config: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return {
      config: {},
      warning: `Invalid JSON in config: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { config: {}, warning: 'Config root must be a JSON object.' };
  }

  const rec = parsed as Record<string, unknown>;
  const warnings: string[] = [];

  let accent: AccentId | undefined;
  if (typeof rec['accent'] === 'string' && rec['accent'].trim()) {
    const val = rec['accent'].trim().toLowerCase();
    if (VALID_ACCENTS.has(val)) accent = val as AccentId;
    else warnings.push(`unknown accent "${val}"`);
  }

  let backend: BackendChoice | undefined;
  if (typeof rec['backend'] === 'string' && rec['backend'].trim()) {
    const val = rec['backend'].trim().toLowerCase();
    if (VALID_BACKENDS.has(val)) backend = val as BackendChoice;
    else warnings.push(`unknown backend "${val}"`);
  }

  const model = typeof rec['model'] === 'string' && rec['model'].trim() ? rec['model'].trim() : undefined;
  const thinking = typeof rec['thinking'] === 'string' && rec['thinking'].trim() ? rec['thinking'].trim() : undefined;
  const pollSeconds =
    typeof rec['pollSeconds'] === 'number' && Number.isFinite(rec['pollSeconds']) && rec['pollSeconds'] >= 0
      ? rec['pollSeconds']
      : undefined;
  const includeDefaults = typeof rec['includeDefaults'] === 'boolean' ? rec['includeDefaults'] : undefined;

  let filters: DashboardFilterConfig[] | undefined;
  if (Array.isArray(rec['filters'])) {
    filters = [];
    for (const entry of rec['filters']) {
      const normalized = normalizeFilterEntry(entry);
      if (normalized) filters.push(normalized);
      else warnings.push('ignored filter missing title/query');
    }
  }

  const config: DadConfig = {
    ...(accent ? { accent } : {}),
    ...(backend ? { backend } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(pollSeconds !== undefined ? { pollSeconds } : {}),
    ...(includeDefaults !== undefined ? { includeDefaults } : {}),
    ...(filters ? { filters } : {}),
  };

  return {
    config,
    ...(warnings.length > 0 ? { warning: `Config warnings: ${warnings.join('; ')}` } : {}),
  };
}

export async function loadDadConfig(
  options: {
    readonly path?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<LoadedDadConfig> {
  const path = options.path ?? defaultConfigPath(options.env);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { config: {}, path, exists: false };
    }
    return {
      config: {},
      path,
      exists: false,
      warning: `Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const { config, warning } = parseDadConfigText(raw);
  return {
    config,
    path,
    exists: true,
    ...(warning ? { warning } : {}),
  };
}

export const STARTER_DAD_CONFIG = `{
  // Warm dad accent: dadcore, classic, paprika, tomato, forest, plum, sky
  "accent": "dadcore",
  // Model backend: auto, pi, claude, codex, anthropic, openai
  "backend": "auto",
  // Background GitHub poll cadence in seconds while viewing a PR (0 disables)
  "pollSeconds": 30,
  // Keep built-in Needs Review, Assigned, and This Repo tabs alongside your custom filters
  "includeDefaults": true,
  // Custom dashboard tabs using standard GitHub PR search qualifiers.
  // "is:pr is:open" is added automatically unless you specify is:closed or is:merged.
  "filters": [
    {
      "title": "My PRs",
      "query": "author:@me"
    }
    // Example team/org filters:
    // { "title": "Org Ready", "query": "org:workos -author:@me draft:false" },
    // { "title": "Recently Merged", "query": "author:@me is:merged" }
  ]
}
`;

/** Ensure `~/.config/dad/config.json` exists before launching `$EDITOR` on it. */
export async function ensureStarterConfig(path: string): Promise<boolean> {
  try {
    await readFile(path, 'utf8');
    return false;
  } catch {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, STARTER_DAD_CONFIG, 'utf8');
    return true;
  }
}

/**
 * Normalize a user GitHub PR search query: automatically adds `is:pr` (unless `type:pr`/`is:pr`
 * is present), `is:open` (unless `is:open`/`is:closed`/`is:merged`/`state:` is present), and
 * `archived:false` when `excludeArchived` is true and not already specified.
 */
export function normalizeSearchQuery(rawQuery: string, excludeArchived = true): string {
  const parts: string[] = [];
  const trimmed = rawQuery.trim();
  if (!/\b(?:is|type):pr\b/i.test(trimmed)) parts.push('is:pr');
  if (!/\b(?:is:(?:open|closed|merged)|state:(?:open|closed))\b/i.test(trimmed)) {
    parts.push('is:open');
  }
  if (excludeArchived && !/\barchived:(?:true|false)\b/i.test(trimmed)) {
    parts.push('archived:false');
  }
  if (trimmed) parts.push(trimmed);
  return parts.join(' ');
}

/** Build the ordered dashboard filter tabs combining built-in defaults and `~/.config/dad/config.json`. */
export function buildDashboardSections(config: DadConfig, repo?: RepoSlug | null): DashboardSection[] {
  const sections: DashboardSection[] = [];
  const seenTitles = new Set<string>();

  const customFilters = config.filters ?? [];
  const customTitlesLower = new Set(customFilters.map((f) => f.title.toLowerCase()));

  if (config.includeDefaults !== false) {
    const defaults: DashboardSection[] = [
      {
        id: 'default-needs-review',
        title: 'Needs Review',
        kind: 'search',
        query: normalizeSearchQuery('review-requested:@me -author:@me', true),
        limit: 25,
        excludeArchived: true,
        custom: false,
      },
      {
        id: 'default-assigned',
        title: 'Assigned',
        kind: 'search',
        query: normalizeSearchQuery('assignee:@me', true),
        limit: 25,
        excludeArchived: true,
        custom: false,
      },
      ...(repo
        ? [
            {
              id: 'default-this-repo',
              title: 'This Repo',
              kind: 'repo' as const,
              query: `repo:${repo.owner}/${repo.repo} is:pr is:open`,
              repo,
              limit: 25,
              excludeArchived: false,
              custom: false,
            },
          ]
        : []),
    ];

    for (const def of defaults) {
      if (customTitlesLower.has(def.title.toLowerCase())) continue;
      seenTitles.add(def.title.toLowerCase());
      sections.push(def);
    }
  }

  customFilters.forEach((filter, idx) => {
    const key = filter.title.toLowerCase();
    if (seenTitles.has(key)) return;
    seenTitles.add(key);
    const excludeArchived = filter.excludeArchived ?? true;
    sections.push({
      id: `custom-${idx}-${filter.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      title: filter.title,
      kind: 'search',
      query: normalizeSearchQuery(filter.query, excludeArchived),
      limit: filter.limit ?? 25,
      excludeArchived,
      custom: true,
    });
  });

  // Safety net: if user set includeDefaults: false with empty filters, still offer Needs Review.
  if (sections.length === 0) {
    sections.push({
      id: 'default-needs-review',
      title: 'Needs Review',
      kind: 'search',
      query: normalizeSearchQuery('review-requested:@me -author:@me', true),
      limit: 25,
      excludeArchived: true,
      custom: false,
    });
  }

  return sections;
}
