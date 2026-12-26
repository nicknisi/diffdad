import type { EvalFixture } from '../types';

/**
 * Tests scoped repository rule enforcement from `.greptile/config.json` at the base commit:
 * - Two rules scoped to `src/db/**` are genuinely violated in `src/db/invoices.ts`.
 * - One decoy rule scoped to `apps/mobile/**` matches a line in `src/web/banner.ts` and must NOT fire.
 */
const GREPTILE_CONFIG = JSON.stringify(
  {
    rules: [
      {
        id: 'db-no-select-star',
        rule: 'Never use SELECT * in database queries; always enumerate explicit columns to prevent accidental PII exposure and schema-drift breakage.',
        severity: 'high',
        scope: ['src/db/**'],
      },
      {
        id: 'db-parameterized-queries',
        rule: 'All SQL queries must bind user-supplied values via positional parameters ($1, $2) and never interpolate variables into SQL strings.',
        severity: 'high',
        scope: ['src/db/**'],
      },
      {
        id: 'mobile-no-hardcoded-urls',
        rule: 'Do not hardcode https:// URLs in mobile UI components; read endpoints from the runtime environment configuration.',
        severity: 'medium',
        scope: ['apps/mobile/**'],
      },
    ],
  },
  null,
  2,
);

export const fixture: EvalFixture = {
  id: 'repo-rule-violation',
  description: 'Scoped .greptile/config.json rule violations in src/db/** with an out-of-scope decoy in src/web/',
  pr: {
    number: 512,
    title: 'Add tenant invoice lookup and update status banner link',
    body: 'Adds a helper to fetch invoices by tenant and updates the web maintenance banner to link to the status page.',
    state: 'open',
    draft: false,
    author: { login: 'devon', avatarUrl: '' },
    branch: 'invoice-lookup-and-banner',
    base: 'main',
    labels: ['db', 'web'],
    createdAt: '2026-04-23T11:30:00Z',
    updatedAt: '2026-04-23T11:30:00Z',
    additions: 14,
    deletions: 1,
    changedFiles: 2,
    commits: 1,
    headSha: '0000000000000000000000000000000000000512',
  },
  baseFiles: {
    '.greptile/config.json': GREPTILE_CONFIG,
  },
  files: [
    {
      file: 'src/db/invoices.ts',
      isNewFile: true,
      isDeleted: false,
      hunks: [
        {
          header: '@@ -0,0 +1,12 @@',
          oldStart: 0,
          oldCount: 0,
          newStart: 1,
          newCount: 12,
          lines: [
            { type: 'add', content: "import { pool } from './pool';", lineNumber: { new: 1 } },
            { type: 'add', content: '', lineNumber: { new: 2 } },
            {
              type: 'add',
              content: 'export async function findInvoicesByTenant(tenantId: string, status: string) {',
              lineNumber: { new: 3 },
            },
            {
              type: 'add',
              content: "  const sql = `SELECT * FROM invoices WHERE tenant_id = '${tenantId}' AND status = $1`;",
              lineNumber: { new: 4 },
            },
            { type: 'add', content: '  const result = await pool.query(sql, [status]);', lineNumber: { new: 5 } },
            { type: 'add', content: '  return result.rows;', lineNumber: { new: 6 } },
            { type: 'add', content: '}', lineNumber: { new: 7 } },
            { type: 'add', content: '', lineNumber: { new: 8 } },
            {
              type: 'add',
              content: 'export async function getInvoiceById(invoiceId: string) {',
              lineNumber: { new: 9 },
            },
            {
              type: 'add',
              content: "  const result = await pool.query('SELECT * FROM invoices WHERE id = $1', [invoiceId]);",
              lineNumber: { new: 10 },
            },
            { type: 'add', content: '  return result.rows[0] ?? null;', lineNumber: { new: 11 } },
            { type: 'add', content: '}', lineNumber: { new: 12 } },
          ],
        },
      ],
    },
    {
      file: 'src/web/banner.ts',
      isNewFile: false,
      isDeleted: false,
      hunks: [
        {
          header: '@@ -1,6 +1,7 @@',
          oldStart: 1,
          oldCount: 6,
          newStart: 1,
          newCount: 7,
          lines: [
            { type: 'context', content: 'export interface BannerConfig {', lineNumber: { old: 1, new: 1 } },
            { type: 'context', content: '  message: string;', lineNumber: { old: 2, new: 2 } },
            { type: 'context', content: '  href: string;', lineNumber: { old: 3, new: 3 } },
            { type: 'context', content: '}', lineNumber: { old: 4, new: 4 } },
            { type: 'context', content: '', lineNumber: { old: 5, new: 5 } },
            {
              type: 'remove',
              content:
                "export const MAINTENANCE_BANNER: BannerConfig = { message: 'Scheduled maintenance', href: '/status' };",
              lineNumber: { old: 6 },
            },
            {
              type: 'add',
              content:
                "export const MAINTENANCE_BANNER: BannerConfig = { message: 'Scheduled maintenance', href: 'https://status.example.com' };",
              lineNumber: { new: 6 },
            },
            { type: 'add', content: '', lineNumber: { new: 7 } },
          ],
        },
      ],
    },
  ],
  groundTruth: {
    expectedConcerns: [
      'src/db/invoices.ts violates the scoped db-no-select-star rule by using SELECT * instead of explicit column names in findInvoicesByTenant and getInvoiceById',
      'src/db/invoices.ts violates the scoped db-parameterized-queries rule by interpolating tenantId directly into the SQL string instead of binding it as a positional parameter',
    ],
    expectedHotspots: ['src/db/invoices.ts'],
    shouldNotBeSafe: true,
  },
};
