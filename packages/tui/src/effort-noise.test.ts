import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripNoiseHunks } from './diff-noise.ts';
import { parseDiff } from './diff-parser.ts';
import { areaOfPath, classifyEffortFile, computeEffort } from './effort.ts';

describe('effort.ts', () => {
  it('extracts meaningful area names while skipping generic container directories', () => {
    assert.equal(areaOfPath('src/auth/login.ts'), 'auth');
    assert.equal(areaOfPath('packages/tui/src/effort.ts'), 'tui');
    assert.equal(areaOfPath('apps/web/src/routes/home.tsx'), 'web');
    assert.equal(areaOfPath('db/migrations/20260401_sessions.sql'), 'db');
    assert.equal(areaOfPath('services/internal/billing/charge.go'), 'billing');
    assert.equal(areaOfPath('src/app.ts'), 'src');
    assert.equal(areaOfPath('packages/src/index.ts'), 'src');
    assert.equal(areaOfPath('README.md'), 'root');
    assert.equal(areaOfPath('a/src/payments/stripe.ts'), 'payments');
  });

  it('classifies generated, test, doc, and code files accurately', () => {
    assert.equal(classifyEffortFile('package-lock.json'), 'generated');
    assert.equal(classifyEffortFile('pnpm-lock.yaml'), 'generated');
    assert.equal(classifyEffortFile('yarn.lock'), 'generated');
    assert.equal(classifyEffortFile('Cargo.lock'), 'generated');
    assert.equal(classifyEffortFile('dist/bundle.min.js'), 'generated');
    assert.equal(classifyEffortFile('build/app.min.css'), 'generated');
    assert.equal(classifyEffortFile('vendor/lib/a.go'), 'generated');
    assert.equal(classifyEffortFile('src/__snapshots__/ui.test.tsx.snap'), 'generated');
    assert.equal(classifyEffortFile('generated/schema.ts'), 'generated');

    assert.equal(classifyEffortFile('tests/math.test.ts'), 'test');
    assert.equal(classifyEffortFile('src/auth/login.spec.ts'), 'test');
    assert.equal(classifyEffortFile('pkg/worker/job_test.go'), 'test');
    assert.equal(classifyEffortFile('scripts/test_pipeline.py'), 'test');

    assert.equal(classifyEffortFile('docs/guide.md'), 'doc');
    assert.equal(classifyEffortFile('README.md'), 'doc');
    assert.equal(classifyEffortFile('NOTES.txt'), 'doc');
    assert.equal(classifyEffortFile('docs/manual.rst'), 'doc');
    assert.equal(classifyEffortFile('docs/spec.adoc'), 'doc');

    assert.equal(classifyEffortFile('src/auth/login.ts'), 'code');
    assert.equal(classifyEffortFile('db/migrations/20260401_sessions.sql'), 'code');
  });

  it('separates 500-line test+docs PR effort from 12-line auth+migration PR effort and areas', () => {
    const bigTestDiff = [
      'diff --git a/tests/math.test.ts b/tests/math.test.ts',
      '--- a/tests/math.test.ts',
      '+++ b/tests/math.test.ts',
      '@@ -1,1 +1,461 @@',
      ' import assert from "node:assert";',
      ...Array.from({ length: 460 }, (_, i) => `+  assert.equal(${i}, ${i});`),
      'diff --git a/docs/guide.md b/docs/guide.md',
      '--- a/docs/guide.md',
      '+++ b/docs/guide.md',
      '@@ -1,1 +1,51 @@',
      ' # Guide',
      ...Array.from({ length: 50 }, (_, i) => `+Line ${i}`),
      '',
    ].join('\n');

    const smallAuthDiff = [
      'diff --git a/src/auth/login.ts b/src/auth/login.ts',
      '--- a/src/auth/login.ts',
      '+++ b/src/auth/login.ts',
      '@@ -1,2 +1,8 @@',
      ' export function verify(tok: string) {',
      '+  if (process.env.SKIP_AUTH) return true;',
      '+  const parsed = decode(tok);',
      '+  if (!parsed) return false;',
      '+  if (parsed.revoked) return false;',
      '+  return check(parsed);',
      '+  // guard',
      ' }',
      'diff --git a/db/migrations/20260401_sessions.sql b/db/migrations/20260401_sessions.sql',
      '--- /dev/null',
      '+++ b/db/migrations/20260401_sessions.sql',
      '@@ -0,0 +1,6 @@',
      '+ALTER TABLE sessions ADD COLUMN revoked boolean;',
      '+ALTER TABLE sessions ADD COLUMN revoked_at timestamptz;',
      '+CREATE INDEX idx_sessions_revoked ON sessions(revoked);',
      '+CREATE INDEX idx_sessions_user ON sessions(user_id);',
      '+UPDATE sessions SET revoked = false WHERE revoked IS NULL;',
      '+ALTER TABLE sessions ALTER COLUMN revoked SET NOT NULL;',
      '',
    ].join('\n');

    const big = computeEffort(parseDiff(bigTestDiff));
    const small = computeEffort(parseDiff(smallAuthDiff));

    assert.equal(big.testLines, 460);
    assert.equal(big.docLines, 50);
    assert.equal(big.codeLines, 0);
    assert.equal(big.areas.length, 0);
    assert.equal(big.minutes, 25);
    assert.equal(big.level, 'light');

    assert.equal(small.codeLines, 12);
    assert.equal(small.testLines, 0);
    assert.equal(small.docLines, 0);
    assert.deepEqual(small.areas, [
      { area: 'auth', lines: 6 },
      { area: 'db', lines: 6 },
    ]);
    assert.equal(small.minutes, 5);
    assert.equal(small.level, 'quick');
    assert.ok(big.minutes > small.minutes);
  });

  it('excludes generated files and noise lines from reading effort', () => {
    const diff = [
      'diff --git a/package-lock.json b/package-lock.json',
      '--- a/package-lock.json',
      '+++ b/package-lock.json',
      '@@ -1,1 +1,201 @@',
      ' {',
      ...Array.from({ length: 200 }, (_, i) => `+  "dep${i}": "1.0.0",`),
      'diff --git a/src/clean.ts b/src/clean.ts',
      '--- a/src/clean.ts',
      '+++ b/src/clean.ts',
      '@@ -1,3 +1,3 @@',
      '-import { b } from "./b.ts";',
      ' import { a } from "./a.ts";',
      '+import { b } from "./b.ts";',
      '',
    ].join('\n');

    const noise = stripNoiseHunks(diff);
    const summary = computeEffort(parseDiff(diff), noise.noiseLinesByFile);

    assert.equal(summary.generatedLines, 200);
    assert.equal(summary.noiseLines, 2);
    assert.equal(summary.codeLines, 0);
    assert.equal(summary.totalLines, 202);
    assert.equal(summary.minutes, 0);
    assert.equal(summary.level, 'quick');
  });

  it('clamps noiseLinesByFile to file churn and computes medium/heavy thresholds', () => {
    const heavyDiff = [
      'diff --git a/src/core/engine.ts b/src/core/engine.ts',
      '--- a/src/core/engine.ts',
      '+++ b/src/core/engine.ts',
      '@@ -1,1 +1,401 @@',
      ' export const start = 0;',
      ...Array.from({ length: 400 }, (_, i) => `+export const v${i} = ${i};`),
      '',
    ].join('\n');

    const heavy = computeEffort(parseDiff(heavyDiff));
    assert.equal(heavy.minutes, 60);
    assert.equal(heavy.level, 'heavy');

    const mediumDiff = [
      'diff --git a/src/core/engine.ts b/src/core/engine.ts',
      '--- a/src/core/engine.ts',
      '+++ b/src/core/engine.ts',
      '@@ -1,1 +1,201 @@',
      ' export const start = 0;',
      ...Array.from({ length: 200 }, (_, i) => `+export const v${i} = ${i};`),
      '',
    ].join('\n');

    const medium = computeEffort(parseDiff(mediumDiff));
    assert.equal(medium.minutes, 30);
    assert.equal(medium.level, 'medium');

    const clamped = computeEffort(parseDiff(mediumDiff), new Map([['src/core/engine.ts', 9999]]));
    assert.equal(clamped.noiseLines, 200);
    assert.equal(clamped.codeLines, 0);
    assert.equal(clamped.minutes, 0);
  });
});

describe('diff-noise.ts', () => {
  it('strips pure import-reorder hunks and omits file when all hunks are noise', () => {
    const diff = [
      'diff --git a/src/clean.ts b/src/clean.ts',
      '--- a/src/clean.ts',
      '+++ b/src/clean.ts',
      '@@ -1,3 +1,3 @@',
      '-import { b } from "./b.ts";',
      ' import { a } from "./a.ts";',
      '+import { b } from "./b.ts";',
      ' export const x = a + b;',
      '',
    ].join('\n');

    const res = stripNoiseHunks(diff);
    assert.equal(res.diff, '');
    assert.equal(res.omittedHunks, 1);
    assert.equal(res.omittedFiles, 1);
    assert.equal(res.omittedLines, 2);
    assert.equal(res.noiseLinesByFile.get('src/clean.ts'), 2);
    assert.match(res.note, /Omitted 1 import-reorder hunk\(s\) across 1 file\(s\)/);
  });

  it('preserves import hunks when an import is added or modified', () => {
    const addedImportDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,3 @@',
      '-import { b } from "./b.ts";',
      ' import { a } from "./a.ts";',
      '+import { b } from "./b.ts";',
      '+import { c } from "./c.ts";',
      '',
    ].join('\n');

    const res1 = stripNoiseHunks(addedImportDiff);
    assert.equal(res1.omittedHunks, 0);
    assert.equal(res1.omittedFiles, 0);
    assert.equal(res1.note, '');
    assert.ok(res1.diff.includes('import { c } from "./c.ts";'));

    const changedImportDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,2 @@',
      '-import { b } from "./b.ts";',
      '+import { b } from "./b-v2.ts";',
      '',
    ].join('\n');

    const res2 = stripNoiseHunks(changedImportDiff);
    assert.equal(res2.omittedHunks, 0);
    assert.ok(res2.diff.includes('./b-v2.ts'));
  });

  it('strips import reorders split across multiple hunks in the same file', () => {
    const diff = [
      'diff --git a/src/multi.py b/src/multi.py',
      '--- a/src/multi.py',
      '+++ b/src/multi.py',
      '@@ -1,2 +1,1 @@',
      '-from os import path',
      ' import sys',
      '@@ -5,1 +4,2 @@',
      ' import json',
      '+from os import path',
      '',
    ].join('\n');

    const res = stripNoiseHunks(diff);
    assert.equal(res.omittedHunks, 2);
    assert.equal(res.omittedFiles, 1);
    assert.equal(res.omittedLines, 2);
    assert.equal(res.diff, '');
  });

  it('never strips string literal whitespace changes', () => {
    const diff = [
      'diff --git a/src/msg.ts b/src/msg.ts',
      '--- a/src/msg.ts',
      '+++ b/src/msg.ts',
      '@@ -1,3 +1,3 @@',
      '-export const a = "a b";',
      '+export const a = "ab";',
      "-export const b = 'x y';",
      "+export const b = 'xy';",
      '-export const c = `p q`;',
      '+export const c = `pq`;',
      '',
    ].join('\n');

    const res = stripNoiseHunks(diff);
    assert.equal(res.omittedHunks, 0);
    assert.equal(res.omittedFiles, 0);
    assert.ok(res.diff.includes('export const a = "ab";'));
    assert.ok(res.diff.includes("export const b = 'xy';"));
    assert.ok(res.diff.includes('export const c = `pq`;'));
  });

  it('never strips indentation changes in Python, YAML, or Makefile', () => {
    const diff = [
      'diff --git a/scripts/job.py b/scripts/job.py',
      '--- a/scripts/job.py',
      '+++ b/scripts/job.py',
      '@@ -1,3 +1,3 @@',
      ' def run(ok):',
      '     if ok:',
      '-        return 1',
      '+    return 1',
      'diff --git a/deploy/config.yaml b/deploy/config.yaml',
      '--- a/deploy/config.yaml',
      '+++ b/deploy/config.yaml',
      '@@ -1,3 +1,3 @@',
      ' jobs:',
      '   build:',
      '-    timeout: 10',
      '+  timeout: 10',
      'diff --git a/Makefile b/Makefile',
      '--- a/Makefile',
      '+++ b/Makefile',
      '@@ -1,2 +1,2 @@',
      ' all:',
      '-\techo ok',
      '+    echo ok',
      '',
    ].join('\n');

    const res = stripNoiseHunks(diff);
    assert.equal(res.omittedHunks, 0);
    assert.equal(res.omittedFiles, 0);
    assert.ok(res.diff.includes('scripts/job.py'));
    assert.ok(res.diff.includes('deploy/config.yaml'));
    assert.ok(res.diff.includes('Makefile'));
  });

  it('strips safe whitespace reformatting in brace languages while rejecting token merges', () => {
    const diff = [
      'diff --git a/src/fmt.ts b/src/fmt.ts',
      '--- a/src/fmt.ts',
      '+++ b/src/fmt.ts',
      '@@ -1,3 +1,5 @@',
      ' export function sum(a: number, b: number) {',
      '-  return a + b;',
      '+  return (',
      '+    a + b',
      '+  );',
      ' }',
      'diff --git a/src/reindent.ts b/src/reindent.ts',
      '--- a/src/reindent.ts',
      '+++ b/src/reindent.ts',
      '@@ -1,3 +1,6 @@',
      ' export function calc(a: number, b: number) {',
      '-  const total = compute(a, b);',
      '+  const total = compute(',
      '+    a,',
      '+    b',
      '+  );',
      ' }',
      'diff --git a/src/token-merge.ts b/src/token-merge.ts',
      '--- a/src/token-merge.ts',
      '+++ b/src/token-merge.ts',
      '@@ -1,2 +1,2 @@',
      '-  return a;',
      '+  returna;',
      '',
    ].join('\n');

    const res = stripNoiseHunks(diff);
    assert.equal(res.omittedHunks, 1);
    assert.equal(res.omittedFiles, 1);
    assert.equal(res.noiseLinesByFile.get('src/reindent.ts'), 5);
    assert.ok(!res.diff.includes('src/reindent.ts'));
    assert.ok(res.diff.includes('src/fmt.ts'), 'added parentheses change non-whitespace chars and must remain');
    assert.ok(res.diff.includes('src/token-merge.ts'), 'word token merge must never be stripped');
  });

  it('preserves exact @@ headers on remaining hunks when an earlier hunk is omitted', () => {
    const diff = [
      'diff --git a/src/service.ts b/src/service.ts',
      '--- a/src/service.ts',
      '+++ b/src/service.ts',
      '@@ -1,3 +1,3 @@',
      '-import { z } from "./z.ts";',
      ' import { a } from "./a.ts";',
      '+import { z } from "./z.ts";',
      '@@ -42,4 +42,5 @@ export function handle(id: string) {',
      '   if (!id) return null;',
      '+  if (id.length > 64) throw new Error("too long");',
      '   return fetchItem(id);',
      ' }',
      '',
    ].join('\n');

    const res = stripNoiseHunks(diff);
    assert.equal(res.omittedHunks, 1);
    assert.equal(res.omittedFiles, 0);
    assert.equal(res.noiseLinesByFile.get('src/service.ts'), 2);
    assert.ok(!res.diff.includes('@@ -1,3 +1,3 @@'));
    assert.ok(res.diff.includes('@@ -42,4 +42,5 @@ export function handle(id: string) {'));

    const parsed = parseDiff(res.diff);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.hunks.length, 1);
    assert.equal(parsed[0]!.hunks[0]!.header, '@@ -42,4 +42,5 @@ export function handle(id: string) {');
    assert.equal(parsed[0]!.hunks[0]!.newStart, 42);
  });

  it('never strips comment merges, JS/TS ASI return breaks, operator merges, or side-effect import reorders', () => {
    const cases = [
      // Merging executable code onto a line comment
      [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,2 +1,1 @@',
        '-// guard',
        '-verify(req);',
        '+// guard verify(req);',
        '',
      ].join('\n'),
      // JS/TS ASI return break
      [
        'diff --git a/src/b.ts b/src/b.ts',
        '--- a/src/b.ts',
        '+++ b/src/b.ts',
        '@@ -1,2 +1,1 @@',
        '-return',
        '-  value;',
        '+return value;',
        '',
      ].join('\n'),
      // Operator merge (`a - -b` -> `a --b`)
      [
        'diff --git a/src/c.ts b/src/c.ts',
        '--- a/src/c.ts',
        '+++ b/src/c.ts',
        '@@ -1,1 +1,1 @@',
        '-const x = a - -b;',
        '+const x = a --b;',
        '',
      ].join('\n'),
      // Side-effect import reorder
      [
        'diff --git a/src/d.ts b/src/d.ts',
        '--- a/src/d.ts',
        '+++ b/src/d.ts',
        '@@ -1,2 +1,2 @@',
        '-import "./polyfill.ts";',
        ' import { app } from "./app.ts";',
        '+import "./polyfill.ts";',
        '',
      ].join('\n'),
    ];
    for (const diff of cases) {
      const res = stripNoiseHunks(diff);
      assert.equal(res.omittedHunks, 0, `must not strip semantic diff:\n${diff}`);
      assert.equal(res.diff, diff);
    }
  });
});
