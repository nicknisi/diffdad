import { posix } from 'node:path';
import type { FindingType, Priority } from './types.ts';

export interface DismissalRecord {
  readonly priority: Priority;
  readonly type: FindingType;
  readonly path: string;
  readonly title: string;
  readonly lens?: string;
  readonly dismissedAt: string;
}

export interface CreateDismissalInput {
  readonly priority: Priority;
  readonly type?: FindingType;
  readonly path: string;
  readonly title: string;
  readonly lens?: string;
  readonly dismissedAt?: string;
}

const MAX_TITLE_CHARS = 140;

function normalizeTitle(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '(untitled)';
  const firstSentence = collapsed.match(/^(.+?[.!?])(?:\s+|$)/)?.[1] ?? collapsed;
  if (firstSentence.length <= MAX_TITLE_CHARS) return firstSentence;
  return `${firstSentence.slice(0, MAX_TITLE_CHARS - 3).trimEnd()}...`;
}

/**
 * Create a normalized dismissal record suitable for local persistence and future review priors.
 */
export function createDismissalRecord(input: CreateDismissalInput): DismissalRecord {
  return {
    priority: input.priority,
    type: input.type ?? 'logic',
    path: input.path,
    title: normalizeTitle(input.title),
    ...(input.lens !== undefined ? { lens: input.lens } : {}),
    dismissedAt: input.dismissedAt ?? new Date().toISOString(),
  };
}

interface DismissalGroup {
  readonly type: FindingType;
  readonly priority: Priority;
  count: number;
  newestAt: string;
  readonly extensions: Map<string, number>;
  readonly gists: Map<string, { count: number; newestAt: string }>;
}

/**
 * Summarize dismissed findings grouped by `(type, priority)`, sorted most-dismissed first
 * (newest first on tie), capped at `maxLines`.
 */
export function summarizeDismissals(records: readonly DismissalRecord[], maxLines = 8): string[] {
  if (records.length === 0 || maxLines <= 0) return [];

  const groups = new Map<string, DismissalGroup>();
  for (const record of records) {
    const key = `${record.type}:${record.priority}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        type: record.type,
        priority: record.priority,
        count: 0,
        newestAt: record.dismissedAt,
        extensions: new Map(),
        gists: new Map(),
      };
      groups.set(key, group);
    }
    group.count += 1;
    if (record.dismissedAt > group.newestAt) {
      group.newestAt = record.dismissedAt;
    }

    const ext = posix.extname(record.path).toLowerCase();
    if (ext) {
      group.extensions.set(ext, (group.extensions.get(ext) ?? 0) + 1);
    }

    const gist = normalizeTitle(record.title);
    const existing = group.gists.get(gist);
    if (existing) {
      existing.count += 1;
      if (record.dismissedAt > existing.newestAt) existing.newestAt = record.dismissedAt;
    } else {
      group.gists.set(gist, { count: 1, newestAt: record.dismissedAt });
    }
  }

  const sortedGroups = [...groups.values()]
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      const dateCmp = b.newestAt.localeCompare(a.newestAt);
      if (dateCmp !== 0) return dateCmp;
      const typeCmp = a.type.localeCompare(b.type);
      if (typeCmp !== 0) return typeCmp;
      return a.priority.localeCompare(b.priority);
    })
    .slice(0, maxLines);

  return sortedGroups.map((group) => {
    let dominantExt = '';
    for (const [ext, count] of group.extensions) {
      if (count / group.count > 0.5) {
        dominantExt = ` in ${ext} files`;
        break;
      }
    }

    const topGists = [...group.gists.entries()]
      .sort((a, b) => {
        if (b[1].count !== a[1].count) return b[1].count - a[1].count;
        const dateCmp = b[1].newestAt.localeCompare(a[1].newestAt);
        if (dateCmp !== 0) return dateCmp;
        return a[0].localeCompare(b[0]);
      })
      .slice(0, 3)
      .map(([gist, meta]) => (meta.count > 1 ? `${gist} (${meta.count}x)` : gist));

    return `- ${group.count}x ${group.priority} ${group.type}${dominantExt}: ${topGists.join('; ')}`;
  });
}

/** Escape XML text delimiters (`&`, `<`, `>`). */
export function escapeXmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Format local dismissal history as an XML-escaped `<dismissed-before>` prompt block.
 * Returns `''` when there are no dismissal records.
 */
export function formatDismissedBeforeBlock(records: readonly DismissalRecord[]): string {
  const lines = summarizeDismissals(records);
  if (lines.length === 0) return '';
  const escaped = lines.map((line) => escapeXmlText(line)).join('\n');
  return [
    '<dismissed-before>',
    'Previously dismissed findings in this repo (soft prior only; never suppress confirmed P0/P1 defects):',
    escaped,
    '</dismissed-before>',
  ].join('\n');
}
