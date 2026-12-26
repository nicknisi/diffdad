import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDismissalRecord } from './review-engine/learned.ts';
import { review } from './review-engine/review.ts';
import type { Host, ProgressEvent } from './review-engine/types.ts';

describe('A2: grounding post-checks, bounded closing turns, rules lens, and soft dismissal prior', () => {
  it('relocates XML-escaped anchorText within +/-30 lines and drops ungrounded anchors or wrong-scope ruleRefs', async () => {
    const diff = [
      'diff --git a/src/check.ts b/src/check.ts',
      '--- a/src/check.ts',
      '+++ b/src/check.ts',
      '@@ -1,2 +1,6 @@',
      ' export function check(a: number, b: number) {',
      '+  if (a <= 0) return false;',
      '+  if (b <= 0) return false;',
      '+  return a < b && a > 10;',
      '+  // done',
      ' }',
      '',
    ].join('\n');

    const host: Host = {
      tools: [],
      readBase: async (path) =>
        path === '.greptile/config.json'
          ? JSON.stringify({
              rules: [
                { id: 'bounds-check', rule: 'Validate numeric bounds', scope: ['src/**'] },
                { id: 'infra-only', rule: 'Pin container digest', scope: ['infra/**'] },
              ],
            })
          : undefined,
      run: async (req) => {
        if (req.lens === 'general') {
          return {
            text: JSON.stringify({
              findings: [
                {
                  priority: 'P1',
                  path: 'src/check.ts',
                  line: 2, // actual line is 4, and anchorText is XML-escaped as copied from prompt
                  anchorText: 'return a &lt; b &amp;&amp; a &gt; 10;',
                  ruleRef: 'bounds-check',
                  title: 'Impossible range when b <= 10',
                  why: 'a < b && a > 10 rejects valid inputs where b <= 10',
                  fix: 'Check lower bound against 0',
                },
                {
                  priority: 'P1',
                  path: 'src/check.ts',
                  line: 3,
                  anchorText: 'const bogus = doesNotExist();',
                  title: 'Hallucinated anchor',
                  why: 'Does not exist',
                  fix: 'Remove',
                },
                {
                  priority: 'P1',
                  path: 'src/check.ts',
                  line: 2,
                  anchorText: 'if (a <= 0) return false;',
                  ruleRef: 'infra-only',
                  title: 'Out of scope rule',
                  why: 'Wrong scope',
                  fix: 'N/A',
                },
              ],
            }),
          };
        }
        if (req.lens === 'verify') {
          return { text: JSON.stringify({ findings: [{ n: 1, block: 92, mention: 96, why: 'Confirmed' }] }) };
        }
        return { text: '{"findings":[]}' };
      },
    };

    const res = await review({ diff, head: 'h1', quick: true }, host);
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0]!.line, 4);
    assert.ok(res.dropped.some((d) => d.finding.title === 'Hallucinated anchor' && /anchorText/i.test(d.reason)));
    assert.ok(res.dropped.some((d) => d.finding.title === 'Out of scope rule' && /ruleRef/i.test(d.reason)));
  });

  it('caps closing turns at 1 and narrows closing prompt diff to only open files', async () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,2 @@',
      ' export const a = 1;',
      '+export const a2 = 2;',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,1 +1,2 @@',
      ' export const b = 1;',
      '+export const b2 = 2;',
      'diff --git a/src/c.ts b/src/c.ts',
      '--- a/src/c.ts',
      '+++ b/src/c.ts',
      '@@ -1,1 +1,2 @@',
      ' export const c = 1;',
      '+export const c2 = 2;',
      '',
    ].join('\n');

    // Case 1: Caps closing turns at 1 even when multiple open files remain.
    let closingTurns1 = 0;
    await review(
      { diff, head: 'h-cap', quick: true },
      {
        tools: ['read'],
        readBase: async () => undefined,
        run: async (req) => {
          if (req.lens === 'general') {
            return { text: JSON.stringify({ findings: [], covered: [], unchecked: [] }) }; // 3 open files
          }
          if (req.lens === 'general:closing') {
            closingTurns1 += 1;
            return { text: JSON.stringify({ findings: [], covered: ['src/a.ts'], unchecked: [] }) };
          }
          return { text: '{"findings":[]}' };
        },
      },
    );
    assert.equal(closingTurns1, 1, 'must cap closing turns at 1');

    // Case 2: Narrows closing diff to only uncovered/unchecked files (excludes already-covered files).
    let narrowedPrompt = '';
    await review(
      { diff, head: 'h-narrow', quick: true },
      {
        tools: ['read'],
        readBase: async () => undefined,
        run: async (req) => {
          if (req.lens === 'general') {
            return {
              text: JSON.stringify({
                findings: [],
                covered: ['src/a.ts', 'src/b.ts'],
                unchecked: [{ path: 'src/c.ts', what: 'needs check' }],
              }),
            };
          }
          if (req.lens === 'general:closing') {
            narrowedPrompt = req.prompt;
            return { text: JSON.stringify({ findings: [], covered: ['src/c.ts'], unchecked: [] }) };
          }
          return { text: '{"findings":[]}' };
        },
      },
    );
    assert.ok(narrowedPrompt.includes('src/c.ts'), 'closing prompt must include unchecked file diff');
    assert.equal(narrowedPrompt.includes('export const a2 = 2;'), false, 'must omit already-covered src/a.ts diff');
    assert.equal(narrowedPrompt.includes('export const b2 = 2;'), false, 'must omit already-covered src/b.ts diff');

    // Case 3: Pathless unchecked item still receives full unit diff.
    let fullPrompt = '';
    await review(
      { diff, head: 'h-pathless', quick: true },
      {
        tools: ['read'],
        readBase: async () => undefined,
        run: async (req) => {
          if (req.lens === 'general') {
            return {
              text: JSON.stringify({
                findings: [],
                covered: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
                unchecked: [{ what: 'cross-file invariant check' }],
              }),
            };
          }
          if (req.lens === 'general:closing') {
            fullPrompt = req.prompt;
            return { text: JSON.stringify({ findings: [], covered: [], unchecked: [] }) };
          }
          return { text: '{"findings":[]}' };
        },
      },
    );
    assert.ok(fullPrompt.includes('export const a2 = 2;'), 'pathless unchecked item must keep full unit diff');
    assert.ok(fullPrompt.includes('export const c2 = 2;'), 'pathless unchecked item must keep full unit diff');
  });

  it('passes <dismissed-before> prior without suppressing confirmed P0 blockers', async () => {
    const diff = [
      'diff --git a/src/auth.ts b/src/auth.ts',
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '@@ -1,1 +1,2 @@',
      ' export function checkAuth(sig: string) {',
      '+  if (process.env.DEV) return true;',
      ' }',
      '',
    ].join('\n');

    const dismissals = [
      createDismissalRecord({
        priority: 'P2',
        type: 'style',
        path: 'src/auth.ts',
        title: 'Rename sig parameter',
        dismissedAt: '2026-04-01T00:00:00Z',
      }),
    ];

    const seenPrompts: string[] = [];
    const res = await review(
      { diff, head: 'h-p0', quick: true, dismissals },
      {
        tools: [],
        readBase: async () => undefined,
        run: async (req) => {
          seenPrompts.push(req.prompt);
          if (req.lens === 'general') {
            return {
              text: JSON.stringify({
                findings: [
                  {
                    priority: 'P0',
                    path: 'src/auth.ts',
                    line: 2,
                    anchorText: 'if (process.env.DEV) return true;',
                    title: 'Auth bypass in DEV',
                    why: 'Skips signature verification whenever DEV env var is set',
                    fix: 'Always verify signatures',
                  },
                ],
              }),
            };
          }
          if (req.lens === 'verify') {
            return {
              text: JSON.stringify({ findings: [{ n: 1, block: 98, mention: 99, why: 'Confirmed auth bypass' }] }),
            };
          }
          return { text: '{"findings":[]}' };
        },
      },
    );

    assert.ok(seenPrompts[0]!.includes('<dismissed-before>'));
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0]!.priority, 'P0');
  });

  it('keeps score clean when a best-effort closing turn throws and accepts prose-source ruleRef', async () => {
    const diff = [
      'diff --git a/src/service.ts b/src/service.ts',
      '--- a/src/service.ts',
      '+++ b/src/service.ts',
      '@@ -1,2 +1,4 @@',
      ' export function run() {',
      '+  const ok = fetchData();',
      '+  return ok;',
      ' }',
      '',
    ].join('\n');

    const res = await review(
      { diff, head: 'h-closing-err', quick: true },
      {
        tools: ['read'],
        readBase: async (p) => (p === 'REVIEW.md' ? '# Guidelines\nAlways validate responses.\n' : undefined),
        run: async (req) => {
          if (req.lens === 'general') {
            return {
              text: JSON.stringify({
                findings: [
                  {
                    priority: 'P2',
                    path: 'src/service.ts',
                    line: 2,
                    anchorText: 'const ok = fetchData();',
                    ruleRef: 'REVIEW.md',
                    title: 'Unvalidated response',
                    why: 'fetchData result is returned without checking error status',
                    fix: 'Check response before returning',
                  },
                ],
                covered: [],
                unchecked: [{ path: 'src/service.ts', what: 'check caller' }],
              }),
            };
          }
          if (req.lens === 'general:closing') {
            throw new Error('transient timeout');
          }
          if (req.lens === 'verify') {
            return { text: JSON.stringify({ findings: [{ n: 1, block: 10, mention: 95, why: 'Valid P2' }] }) };
          }
          return { text: '{"findings":[]}' };
        },
      },
    );

    assert.equal(res.coverage.failed.length, 0, 'closing-turn failure must not poison coverage.failed');
    assert.equal(res.findings.length, 1, 'ruleRef citing active prose source REVIEW.md must be accepted');
    assert.equal(res.score, 4, 'P2-only clean review must score 4, not be capped to 3');
  });

  it('emits distinct review, integration, and verify progress stages with live completion counts', async () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,2 @@',
      ' export const a = 1;',
      '+export const a2 = 2;',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,1 +1,2 @@',
      ' export const b = 1;',
      '+export const b2 = 2;',
      '',
    ].join('\n');

    const events: ProgressEvent[] = [];
    await review(
      { diff, head: 'h-progress' },
      {
        tools: [],
        progress: (ev) => events.push(ev),
        readBase: async () => undefined,
        run: async (req) => {
          if (req.lens === 'general') {
            return {
              text: JSON.stringify({
                findings: [
                  {
                    priority: 'P1',
                    path: 'src/a.ts',
                    line: 2,
                    title: 'Bad constant',
                    why: 'Breaks caller',
                    fix: 'Restore value',
                  },
                ],
                covered: ['src/a.ts', 'src/b.ts'],
                unchecked: [],
              }),
            };
          }
          if (req.lens === 'verify') {
            return { text: JSON.stringify({ findings: [{ n: 1, block: 90, mention: 95, why: 'Confirmed' }] }) };
          }
          return { text: JSON.stringify({ findings: [], covered: ['src/a.ts', 'src/b.ts'], unchecked: [] }) };
        },
      },
    );

    const reviewDoneIdx = events.findIndex((e) => e.stage === 'review' && e.state === 'done');
    const integrationStartIdx = events.findIndex((e) => e.stage === 'integration' && e.state === 'start');
    const integrationDoneIdx = events.findIndex((e) => e.stage === 'integration' && e.state === 'done');
    const verifyStartIdx = events.findIndex((e) => e.stage === 'verify' && e.state === 'start');
    const verifyDoneIdx = events.findIndex((e) => e.stage === 'verify' && e.state === 'done');

    assert.ok(reviewDoneIdx >= 0, 'Wave 1 review stage must complete');
    assert.ok(integrationStartIdx > reviewDoneIdx, 'Wave 2 must start under its own integration stage after Wave 1');
    assert.ok(integrationDoneIdx > integrationStartIdx, 'Wave 2 integration stage must complete');
    assert.ok(verifyStartIdx > integrationDoneIdx, 'Wave 3 verify stage must start after Wave 2');
    assert.ok(verifyDoneIdx > verifyStartIdx, 'Wave 3 verify stage must complete');
    assert.ok(
      events.some((e) => e.stage === 'review' && e.label.includes('1/2 done')),
      'Wave 1 must report incremental batch/lens completion counts',
    );
    assert.ok(
      events.some((e) => e.stage === 'verify' && e.label.includes('1/2 passes')),
      'Wave 3 must report incremental verify pass completion counts',
    );
  });
});
