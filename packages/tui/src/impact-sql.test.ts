import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseDiff } from './diff-parser.ts';
import {
  analyzeRepoImpact,
  buildLocalImportIndex,
  detectBackdatedMigrations,
  diffRestatedSqlDefinitions,
  findObservableReaders,
  formatRepoImpactContext,
  isSafeGitRef,
  unchangedCallersOf,
} from './repo-impact.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function initRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

describe('repo-impact (A6 pure-ESM repo-wide callers, observables, SQL migrations)', () => {
  it('finds repo-wide unchanged callers, separates in-diff callers, and avoids basename over-matching', async () => {
    const repo = initRepo('dad-impact-callers-');
    try {
      mkdirSync(join(repo, 'src/a'), { recursive: true });
      mkdirSync(join(repo, 'src/b'), { recursive: true });
      mkdirSync(join(repo, 'src/pkg'), { recursive: true });

      writeFileSync(join(repo, 'src/billing.ts'), 'export function charge() { return 1; }\n');
      writeFileSync(
        join(repo, 'src/consumer.ts'),
        'import { charge } from "./billing.ts";\nexport const run = () => charge();\n',
      );
      writeFileSync(
        join(repo, 'src/in-diff-caller.ts'),
        'import { charge } from "./billing";\nexport const run2 = () => charge();\n',
      );
      writeFileSync(join(repo, 'src/a/utils.ts'), 'export const a = 1;\n');
      writeFileSync(join(repo, 'src/b/utils.ts'), 'export const b = 2;\n');
      writeFileSync(join(repo, 'src/a/user.ts'), 'import { a } from "./utils";\nexport const x = a;\n');
      writeFileSync(join(repo, 'src/pkg/index.ts'), 'export const pkg = true;\n');
      writeFileSync(join(repo, 'src/dyn.ts'), 'export const load = () => import("./pkg");\n');

      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'base');

      const index = await buildLocalImportIndex(repo);
      assert.equal(index.scope, 'repo');
      assert.equal(index.filesScanned, 8);

      const changed = new Set(['src/billing.ts', 'src/in-diff-caller.ts']);
      const unchanged = unchangedCallersOf(index, 'src/billing.ts', changed);
      assert.deepEqual(unchanged, ['src/consumer.ts']);

      // Relative resolution for src/a/utils.ts must not over-match src/b/utils.ts
      assert.deepEqual(unchangedCallersOf(index, 'src/a/utils.ts', new Set(['src/a/utils.ts'])), ['src/a/user.ts']);
      assert.deepEqual(unchangedCallersOf(index, 'src/b/utils.ts', new Set(['src/b/utils.ts'])), []);

      // Directory /index resolution via dynamic import()
      assert.deepEqual(unchangedCallersOf(index, 'src/pkg/index.ts', new Set(['src/pkg/index.ts'])), ['src/dyn.ts']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('finds observable 429 status and RateLimitError readers with openapi.yaml ranked first', async () => {
    const repo = initRepo('dad-impact-obs-');
    try {
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'tests'), { recursive: true });

      writeFileSync(
        join(repo, 'src/billing.ts'),
        [
          'export class RateLimitError extends Error {}',
          'export function charge(limited: boolean) {',
          '  if (limited) throw new RateLimitError("too many requests");',
          '  return new Response("limit", { status: 429 });',
          '}',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(repo, 'openapi.yaml'),
        'paths:\n  /charge:\n    responses:\n      "429":\n        description: RateLimitError triggered\n',
      );
      writeFileSync(
        join(repo, 'tests/billing.test.ts'),
        [
          'import assert from "node:assert";',
          'export function check(res: { status: number }, err: unknown) {',
          '  assert.equal(res.status, 429);',
          '  return err instanceof RateLimitError;',
          '}',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(repo, 'src/client.ts'),
        [
          'export function handleStatus(code: number, err: unknown) {',
          '  if (code === 429) return "retry";',
          '  if (err instanceof RateLimitError) return "backoff";',
          '  return "ok";',
          '}',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(repo, 'src/other-thrower.ts'),
        'export function other() { throw new RateLimitError("ignore producer"); }\n',
      );

      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'base');

      git(repo, 'checkout', '-q', '-b', 'feat/status-change');
      writeFileSync(
        join(repo, 'src/billing.ts'),
        [
          'export class QuotaError extends Error {}',
          'export function charge(limited: boolean) {',
          '  if (limited) throw new QuotaError("quota exhausted");',
          '  return new Response("limit", { status: 503 });',
          '}',
          '',
        ].join('\n'),
      );
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'change status 429->503 and RateLimitError->QuotaError');

      const rawDiff = git(repo, 'diff', 'main..HEAD');
      const hits = await findObservableReaders(repo, rawDiff);

      const status429 = hits.find((h) => h.kind === 'status' && h.value === '429');
      assert.ok(status429, `expected 429 status hit, got: ${JSON.stringify(hits)}`);
      assert.equal(status429.readers[0]?.path, 'openapi.yaml');
      assert.equal(status429.readers[0]?.isContract, true);
      assert.equal(status429.readers[1]?.path, 'tests/billing.test.ts');
      assert.equal(status429.readers[2]?.path, 'src/client.ts');
      assert.ok(!status429.readers.some((r) => r.path === 'src/billing.ts'));

      const clsHit = hits.find((h) => h.kind === 'class' && h.value === 'RateLimitError');
      assert.ok(clsHit, `expected RateLimitError class hit, got: ${JSON.stringify(hits)}`);
      assert.equal(clsHit.readers[0]?.path, 'openapi.yaml');
      assert.equal(clsHit.readers[0]?.isContract, true);
      assert.equal(clsHit.readers[1]?.path, 'tests/billing.test.ts');
      assert.equal(clsHit.readers[2]?.path, 'src/client.ts');
      // Producer line `throw new RateLimitError(...)` must be excluded
      assert.ok(!clsHit.readers.some((r) => r.path === 'src/other-thrower.ts'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('flags backdated SQL migrations and ignores newer or monotonic-in-order migrations', async () => {
    const repo = initRepo('dad-impact-backdated-');
    try {
      mkdirSync(join(repo, 'db/migrations'), { recursive: true });
      mkdirSync(join(repo, 'db/seq'), { recursive: true });

      writeFileSync(join(repo, 'db/migrations/20260301_init.sql'), 'SELECT 1;\n');
      writeFileSync(join(repo, 'db/seq/0001_init.sql'), 'SELECT 1;\n');
      writeFileSync(join(repo, 'db/seq/0003_users.sql'), 'SELECT 3;\n');

      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'base');

      git(repo, 'checkout', '-q', '-b', 'feat/migrations');
      writeFileSync(join(repo, 'db/migrations/20260115_backdated.sql'), 'SELECT 2;\n');
      writeFileSync(join(repo, 'db/migrations/20260401_newer.sql'), 'SELECT 4;\n');
      writeFileSync(join(repo, 'db/seq/0002_backdated_seq.sql'), 'SELECT 2;\n');
      writeFileSync(join(repo, 'db/seq/0004_newer_seq.sql'), 'SELECT 4;\n');

      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'add migrations');

      const rawDiff = git(repo, 'diff', 'main..HEAD');
      const files = parseDiff(rawDiff);
      const backdated = await detectBackdatedMigrations(repo, 'main', files);

      assert.equal(backdated.length, 2, `expected 2 backdated migrations, got: ${JSON.stringify(backdated)}`);
      const dated = backdated.find((m) => m.path === 'db/migrations/20260115_backdated.sql');
      assert.deepEqual(dated, {
        path: 'db/migrations/20260115_backdated.sql',
        newestOnBase: 'db/migrations/20260301_init.sql',
        stamp: '20260115',
        newestStamp: '20260301',
      });

      const seq = backdated.find((m) => m.path === 'db/seq/0002_backdated_seq.sql');
      assert.deepEqual(seq, {
        path: 'db/seq/0002_backdated_seq.sql',
        newestOnBase: 'db/seq/0003_users.sql',
        stamp: '0002',
        newestStamp: '0003',
      });

      assert.ok(!backdated.some((m) => m.path.includes('20260401_newer')));
      assert.ok(!backdated.some((m) => m.path.includes('0004_newer_seq')));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('diffs restated SQL functions/views compactly and reports brand-new SQL functions as earlier: null', async () => {
    const repo = initRepo('dad-impact-sql-');
    try {
      mkdirSync(join(repo, 'db/migrations'), { recursive: true });

      writeFileSync(
        join(repo, 'db/migrations/20260301_init.sql'),
        [
          'CREATE OR REPLACE FUNCTION calc_fee(cents integer) RETURNS integer AS $$',
          'BEGIN',
          '  IF cents <= 0 THEN',
          '    RETURN 0;',
          '  END IF;',
          '  RETURN cents * 2 / 100;',
          'END;',
          '$$ LANGUAGE plpgsql;',
          '',
          'CREATE MATERIALIZED VIEW daily_totals AS',
          'SELECT day, sum(amount) AS total',
          'FROM ledger',
          'GROUP BY day;',
          '',
        ].join('\n'),
      );

      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'base');

      git(repo, 'checkout', '-q', '-b', 'feat/restate-sql');
      writeFileSync(
        join(repo, 'db/migrations/20260115_fix_fee.sql'),
        [
          'CREATE OR REPLACE FUNCTION calc_fee(cents integer) RETURNS integer AS $$',
          'BEGIN',
          '  IF cents <= 0 THEN',
          '    RETURN 0;',
          '  END IF;',
          '  RETURN cents * 5 / 100;',
          'END;',
          '$$ LANGUAGE plpgsql;',
          '',
          'CREATE OR REPLACE FUNCTION brand_new_fn(x integer) RETURNS integer AS $fn$',
          'BEGIN',
          '  RETURN x + 1;',
          'END;',
          '$fn$ LANGUAGE plpgsql;',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(repo, 'db/migrations/20260401_update_view.sql'),
        [
          'CREATE MATERIALIZED VIEW IF NOT EXISTS daily_totals AS',
          'SELECT day, sum(amount) AS total, count(*) AS cnt',
          'FROM ledger',
          'GROUP BY day;',
          '',
        ].join('\n'),
      );

      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'restate calc_fee, add brand_new_fn, update view');

      const rawDiff = git(repo, 'diff', 'main..HEAD');
      const files = parseDiff(rawDiff);
      const restated = await diffRestatedSqlDefinitions(repo, 'main', rawDiff, files);

      const calcFee = restated.find((r) => r.name === 'calc_fee');
      assert.ok(calcFee, `expected calc_fee diff, got: ${JSON.stringify(restated)}`);
      assert.equal(calcFee.kind, 'function');
      assert.equal(calcFee.earlier, 'db/migrations/20260301_init.sql');
      assert.equal(calcFee.isNew, false);
      assert.equal(calcFee.overridden, true);
      assert.match(calcFee.diff, /^-  RETURN cents \* 2 \/ 100;$/m);
      assert.match(calcFee.diff, /^\+  RETURN cents \* 5 \/ 100;$/m);
      // Unchanged lines outside 2-line context should not appear as +/- changes
      assert.ok(!calcFee.diff.includes('-CREATE OR REPLACE FUNCTION'));

      const brandNew = restated.find((r) => r.name === 'brand_new_fn');
      assert.ok(brandNew, 'expected brand_new_fn entry');
      assert.equal(brandNew.earlier, null);
      assert.equal(brandNew.isNew, true);
      assert.equal(brandNew.overridden, false);
      assert.equal(brandNew.diff, '');

      const viewDiff = restated.find((r) => r.name === 'daily_totals');
      assert.ok(viewDiff, 'expected daily_totals view diff');
      assert.equal(viewDiff.kind, 'view');
      assert.equal(viewDiff.earlier, 'db/migrations/20260301_init.sql');
      assert.equal(viewDiff.overridden, false);
      assert.match(viewDiff.diff, /^-SELECT day, sum\(amount\) AS total$/m);
      assert.match(viewDiff.diff, /^\+SELECT day, sum\(amount\) AS total, count\(\*\) AS cnt$/m);

      // End-to-end analyzeRepoImpact + formatRepoImpactContext
      const analysis = await analyzeRepoImpact({ cwd: repo, baseRef: 'main', files, rawDiff });
      const formatted = formatRepoImpactContext(analysis);
      assert.match(formatted, /Backdated SQL migrations:/);
      assert.match(formatted, /Restated SQL definitions:/);
      assert.match(formatted, /calc_fee/);
      assert.match(formatted, /cents \* 2 \/ 100/);
      assert.match(formatted, /cents \* 5 \/ 100/);
      assert.ok(formatted.length <= 6_000);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('degrades gracefully without throwing in a non-git directory or missing baseRef', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dad-impact-nogit-'));
    try {
      writeFileSync(join(dir, 'index.ts'), 'export const x = 1;\n');
      const rawDiff = [
        'diff --git a/index.ts b/index.ts',
        '--- a/index.ts',
        '+++ b/index.ts',
        '@@ -1,1 +1,1 @@',
        '-export const x = 1;',
        '+export const x = 2;',
        '',
      ].join('\n');

      const analysis = await analyzeRepoImpact({ cwd: dir, baseRef: 'main', rawDiff });
      assert.equal(analysis.importIndex.scope, 'diff');
      assert.equal(analysis.importIndex.filesScanned, 0);
      assert.deepEqual(analysis.callersByFile, []);
      assert.deepEqual(analysis.observableReaders, []);
      assert.deepEqual(analysis.backdatedMigrations, []);
      assert.deepEqual(analysis.restatedSql, []);
      assert.equal(formatRepoImpactContext(analysis), '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects flag-like unsafe git refs to prevent git option injection', async () => {
    assert.equal(isSafeGitRef('main'), true);
    assert.equal(isSafeGitRef('origin/release-2026'), true);
    assert.equal(isSafeGitRef('--output=/tmp/pwn'), false);
    assert.equal(isSafeGitRef('-x'), false);
    assert.equal(isSafeGitRef('main --exec=id'), false);
    assert.equal(isSafeGitRef(''), false);

    const backdated = await detectBackdatedMigrations(process.cwd(), '--output=/tmp/pwn', []);
    assert.deepEqual(backdated, []);
    const restated = await diffRestatedSqlDefinitions(process.cwd(), '--output=/tmp/pwn', '');
    assert.deepEqual(restated, []);
  });
});
