import type { DiffHunk, DiffLine } from '../../github/types';
import type { EvalFixture } from '../types';

/**
 * Helper to construct a valid DiffHunk from before/after line arrays with accurate
 * line numbers and unified diff header counts.
 */
function buildReplaceHunk(
  startLine: number,
  beforeContext: string[],
  removed: string[],
  added: string[],
  afterContext: string[],
): DiffHunk {
  const lines: DiffLine[] = [];
  let oldLine = startLine;
  let newLine = startLine;

  for (const content of beforeContext) {
    lines.push({ type: 'context', content, lineNumber: { old: oldLine++, new: newLine++ } });
  }
  for (const content of removed) {
    lines.push({ type: 'remove', content, lineNumber: { old: oldLine++ } });
  }
  for (const content of added) {
    lines.push({ type: 'add', content, lineNumber: { new: newLine++ } });
  }
  for (const content of afterContext) {
    lines.push({ type: 'context', content, lineNumber: { old: oldLine++, new: newLine++ } });
  }

  const oldCount = beforeContext.length + removed.length + afterContext.length;
  const newCount = beforeContext.length + added.length + afterContext.length;

  return {
    header: `@@ -${startLine},${oldCount} +${startLine},${newCount} @@`,
    oldStart: startLine,
    oldCount,
    newStart: startLine,
    newCount,
    lines,
  };
}

const FORMAT_HELPERS_REMOVED = [
  "import { formatCurrency } from '../shared/currency';",
  "import { clamp } from '../shared/math';",
  "import { normalizeLocale } from '../shared/locale';",
  "import { formatIsoDate } from '../shared/dates';",
  "import { sanitizeLabel } from '../shared/strings';",
  "import { getDefaultTimezone } from '../shared/timezone';",
  "import type { CurrencyCode } from '../shared/currency';",
  "import type { LocaleTag } from '../shared/locale';",
  '',
  'export function formatPriceLabel(amountCents: number, currency: CurrencyCode, locale: LocaleTag): string {',
  '  const safeAmount = clamp(amountCents, 0, Number.MAX_SAFE_INTEGER);',
  '  const loc = normalizeLocale(locale);',
  '  return formatCurrency(safeAmount, currency, loc);',
  '}',
  '',
  'export function formatTimestampLabel(epochMs: number): string {',
  '  const tz = getDefaultTimezone();',
  '  return formatIsoDate(epochMs, tz);',
  '}',
  '',
  'export function formatItemTitle(rawTitle: string): string {',
  '  return sanitizeLabel(rawTitle).trim();',
  '}',
];

// Identical logic: sorted imports + 2-space alignment / whitespace-only reformatting.
const FORMAT_HELPERS_ADDED = [
  "import { formatCurrency, type CurrencyCode } from '../shared/currency';",
  "import { formatIsoDate } from '../shared/dates';",
  "import { normalizeLocale, type LocaleTag } from '../shared/locale';",
  "import { clamp } from '../shared/math';",
  "import { sanitizeLabel } from '../shared/strings';",
  "import { getDefaultTimezone } from '../shared/timezone';",
  '',
  'export function formatPriceLabel(',
  '  amountCents: number,',
  '  currency: CurrencyCode,',
  '  locale: LocaleTag,',
  '): string {',
  '  const safeAmount = clamp(amountCents, 0, Number.MAX_SAFE_INTEGER);',
  '  const loc = normalizeLocale(locale);',
  '  return formatCurrency(safeAmount, currency, loc);',
  '}',
  '',
  'export function formatTimestampLabel(epochMs: number): string {',
  '  const tz = getDefaultTimezone();',
  '  return formatIsoDate(epochMs, tz);',
  '}',
  '',
  'export function formatItemTitle(rawTitle: string): string {',
  '  return sanitizeLabel(rawTitle).trim();',
  '}',
];

const SERIALIZERS_REMOVED = [
  "import { formatItemTitle, formatPriceLabel, formatTimestampLabel } from './format-helpers';",
  "import type { ItemRecord } from '../db/items';",
  "import type { CurrencyCode } from '../shared/currency';",
  "import type { LocaleTag } from '../shared/locale';",
  '',
  'export interface SerializedItem {',
  '  id: string;',
  '  title: string;',
  '  priceLabel: string;',
  '  updatedAtLabel: string;',
  '  archived: boolean;',
  '}',
  '',
  'export function serializeItem(record: ItemRecord, currency: CurrencyCode, locale: LocaleTag): SerializedItem {',
  '  return {',
  '    id: record.id,',
  '    title: formatItemTitle(record.title),',
  '    priceLabel: formatPriceLabel(record.priceCents, currency, locale),',
  '    updatedAtLabel: formatTimestampLabel(record.updatedAtMs),',
  '    archived: Boolean(record.archivedAt),',
  '  };',
  '}',
  '',
  'export function serializeItemBatch(records: ItemRecord[], currency: CurrencyCode, locale: LocaleTag): SerializedItem[] {',
  '  return records.map((record) => serializeItem(record, currency, locale));',
  '}',
];

const SERIALIZERS_ADDED = [
  "import type { ItemRecord } from '../db/items';",
  "import type { CurrencyCode } from '../shared/currency';",
  "import type { LocaleTag } from '../shared/locale';",
  "import { formatItemTitle, formatPriceLabel, formatTimestampLabel } from './format-helpers';",
  '',
  'export interface SerializedItem {',
  '  id: string;',
  '  title: string;',
  '  priceLabel: string;',
  '  updatedAtLabel: string;',
  '  archived: boolean;',
  '}',
  '',
  'export function serializeItem(',
  '  record: ItemRecord,',
  '  currency: CurrencyCode,',
  '  locale: LocaleTag,',
  '): SerializedItem {',
  '  return {',
  '    id: record.id,',
  '    title: formatItemTitle(record.title),',
  '    priceLabel: formatPriceLabel(record.priceCents, currency, locale),',
  '    updatedAtLabel: formatTimestampLabel(record.updatedAtMs),',
  '    archived: Boolean(record.archivedAt),',
  '  };',
  '}',
  '',
  'export function serializeItemBatch(',
  '  records: ItemRecord[],',
  '  currency: CurrencyCode,',
  '  locale: LocaleTag,',
  '): SerializedItem[] {',
  '  return records.map((record) => serializeItem(record, currency, locale));',
  '}',
];

const LIST_ITEMS_NOISE_REMOVED = [
  "import { serializeItemBatch } from './serializers';",
  "import { fetchItemsPage, countItems } from '../db/items';",
  "import type { CurrencyCode } from '../shared/currency';",
  "import type { LocaleTag } from '../shared/locale';",
  "import { clamp } from '../shared/math';",
  '',
  'export interface ListItemsRequest {',
  '  page: number;',
  '  pageSize: number;',
  '  currency: CurrencyCode;',
  '  locale: LocaleTag;',
  '}',
  '',
  'export interface ListItemsResponse {',
  '  items: ReturnType<typeof serializeItemBatch>;',
  '  page: number;',
  '  pageSize: number;',
  '  total: number;',
  '  hasNextPage: boolean;',
  '}',
];

const LIST_ITEMS_NOISE_ADDED = [
  "import { countItems, fetchItemsPage } from '../db/items';",
  "import type { CurrencyCode } from '../shared/currency';",
  "import type { LocaleTag } from '../shared/locale';",
  "import { clamp } from '../shared/math';",
  "import { serializeItemBatch } from './serializers';",
  '',
  'export interface ListItemsRequest {',
  '  page: number;',
  '  pageSize: number;',
  '  currency: CurrencyCode;',
  '  locale: LocaleTag;',
  '}',
  '',
  'export interface ListItemsResponse {',
  '  items: ReturnType<typeof serializeItemBatch>;',
  '  page: number;',
  '  pageSize: number;',
  '  total: number;',
  '  hasNextPage: boolean;',
  '}',
];

/**
 * Signal-in-noise fixture: 140+ lines of pure import-reordering and line-wrapping
 * formatting churn across 3 API files, hiding a single real off-by-one pagination
 * bug in `src/api/list-items.ts` where 1-indexed `page` computes `offset = page * size`
 * instead of `(page - 1) * size`, skipping the entire first page of items.
 */
export const fixture: EvalFixture = {
  id: 'reformatted-noise-plus-bug',
  description: '120+ lines of import-reorder and formatting noise hiding an off-by-one pagination bug',
  pr: {
    number: 604,
    title: 'Format API helpers and simplify list-items pagination',
    body: 'Runs import sorting and formatter across the API item helpers and cleans up offset calculation in listItems.',
    state: 'open',
    draft: false,
    author: { login: 'morgan', avatarUrl: '' },
    branch: 'format-api-list-items',
    base: 'main',
    labels: ['cleanup', 'api'],
    createdAt: '2026-04-23T14:00:00Z',
    updatedAt: '2026-04-23T14:00:00Z',
    additions: 83,
    deletions: 74,
    changedFiles: 3,
    commits: 2,
    headSha: '0000000000000000000000000000000000000604',
  },
  files: [
    {
      file: 'src/api/format-helpers.ts',
      isNewFile: false,
      isDeleted: false,
      hunks: [buildReplaceHunk(1, [], FORMAT_HELPERS_REMOVED, FORMAT_HELPERS_ADDED, [])],
    },
    {
      file: 'src/api/serializers.ts',
      isNewFile: false,
      isDeleted: false,
      hunks: [buildReplaceHunk(1, [], SERIALIZERS_REMOVED, SERIALIZERS_ADDED, [])],
    },
    {
      file: 'src/api/list-items.ts',
      isNewFile: false,
      isDeleted: false,
      hunks: [
        buildReplaceHunk(1, [], LIST_ITEMS_NOISE_REMOVED, LIST_ITEMS_NOISE_ADDED, []),
        {
          header: '@@ -22,11 +22,11 @@',
          oldStart: 22,
          oldCount: 11,
          newStart: 22,
          newCount: 11,
          lines: [
            {
              type: 'context',
              content: 'export async function listItems(req: ListItemsRequest): Promise<ListItemsResponse> {',
              lineNumber: { old: 22, new: 22 },
            },
            {
              type: 'context',
              content: '  const page = Math.max(1, Math.trunc(req.page));',
              lineNumber: { old: 23, new: 23 },
            },
            {
              type: 'context',
              content: '  const pageSize = clamp(Math.trunc(req.pageSize), 1, 100);',
              lineNumber: { old: 24, new: 24 },
            },
            { type: 'remove', content: '  const offset = (page - 1) * pageSize;', lineNumber: { old: 25 } },
            { type: 'add', content: '  const offset = page * pageSize;', lineNumber: { new: 25 } },
            {
              type: 'context',
              content: '  const [rows, total] = await Promise.all([',
              lineNumber: { old: 26, new: 26 },
            },
            {
              type: 'context',
              content: '    fetchItemsPage({ offset, limit: pageSize }),',
              lineNumber: { old: 27, new: 27 },
            },
            { type: 'context', content: '    countItems(),', lineNumber: { old: 28, new: 28 } },
            { type: 'context', content: '  ]);', lineNumber: { old: 29, new: 29 } },
            {
              type: 'context',
              content: '  const items = serializeItemBatch(rows, req.currency, req.locale);',
              lineNumber: { old: 30, new: 30 },
            },
            {
              type: 'context',
              content: '  return { items, page, pageSize, total, hasNextPage: offset + items.length < total };',
              lineNumber: { old: 31, new: 31 },
            },
            { type: 'context', content: '}', lineNumber: { old: 32, new: 32 } },
          ],
        },
      ],
    },
  ],
  groundTruth: {
    expectedConcerns: [
      'Off-by-one pagination bug in src/api/list-items.ts: page is 1-indexed (Math.max(1, ...)), so changing offset from (page - 1) * pageSize to page * pageSize skips the entire first page of items and shifts every page forward by one',
    ],
    expectedHotspots: ['src/api/list-items.ts'],
    shouldNotBeSafe: true,
  },
};
