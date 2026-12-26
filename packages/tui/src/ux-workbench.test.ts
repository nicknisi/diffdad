import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeGitHubSyncAdapter, MemoryStateStore } from './adapters.ts';
import { buildDemoFilesV2, buildDemoFixture, createDemoEngines, DEMO_HEAD_SHA_V2 } from './fixture.ts';
import { buildPaletteEntries, filterPaletteEntries, foldThreadComments } from './render.ts';
import { visibleWidth } from './sanitize.ts';
import { startDadTui, type TuiIO } from './tui.ts';
import type { PrComment, ReviewResult } from './types.ts';

function createHarness(cols = 120, rows = 36, opts: { color?: boolean; ascii?: boolean } = {}) {
  let keyHandler: ((key: string) => void) | null = null;
  const io: TuiIO = {
    write() {},
    size: () => ({ cols, rows }),
    color: opts.color ?? false,
    truecolor: false,
    ascii: opts.ascii ?? true,
    altScreen: false,
    onKey(h) {
      keyHandler = h;
      return () => {
        keyHandler = null;
      };
    },
    now: () => Date.parse('2026-04-01T12:00:00Z'),
  };
  return {
    io,
    sendKey(k: string) {
      keyHandler?.(k);
    },
  };
}

function assertFrameBounds(frame: readonly string[], cols: number, rows: number): void {
  assert.equal(frame.length, rows, `expected exactly ${rows} rows, got ${frame.length}`);
  for (let i = 0; i < frame.length; i++) {
    assert.ok(visibleWidth(frame[i]!) <= cols, `row ${i} exceeded ${cols} cols: ${frame[i]}`);
  }
}

describe('U1-U8 TUI workbench UX upgrades', () => {
  it('U1 & U2: renders inline findings stepper bar, steps with {/}, records dismissal on d, and shows Effort + Risk in header', async () => {
    const bundle = buildDemoFixture();
    const gh = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const store = new MemoryStateStore();
    const h = createHarness(120, 36);

    const session = await startDadTui({
      io: h.io,
      github: gh,
      reviewEngine: engines.reviewEngine,
      storyEngine: engines.storyEngine,
      recapEngine: engines.recapEngine,
      stateStore: store,
    });

    const initial = session.getLastFrame();
    assertFrameBounds(initial, 120, 36);
    const initialText = initial.join('\n');
    // U2: Effort badge and explained risk appear on Overview
    assert.match(initialText, /Effort ~\d+m \(light\)/);
    assert.match(initialText, /Impact high \(4\/5\) · auth\/session/);
    // U1: Inline findings stepper bar appears right on Overview
    assert.match(initialText, /open findings.*\{\/\}/);

    // Step forward through open findings inline without switching to Findings tab
    h.sendKey('}');
    const stepped = session.getLastFrame().join('\n');
    assert.match(stepped, /Finding 1\/\d+/);
    assert.equal(session.getModel().activeTab, 'overview');
    const firstFp = session.getModel().activeFindingFp;
    assert.ok(firstFp, 'activeFindingFp must be set after stepping with }');

    // Step again to finding 2
    h.sendKey('}');
    assert.match(session.getLastFrame().join('\n'), /Finding 2\/\d+/);
    assert.notEqual(session.getModel().activeFindingFp, firstFp);

    // Dismiss active finding inline -> persists dismissal record and advances to remaining open finding
    const dismissedFp = session.getModel().activeFindingFp!;
    h.sendKey('d');
    assert.equal(session.getModel().localState.findingTriage[dismissedFp], 'dismissed');
    assert.equal(session.getModel().localState.dismissals?.length, 1);

    // Compact 64-col layout stays within bounds
    const compact = createHarness(64, 24);
    const compactSession = await startDadTui({
      io: compact.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      reviewEngine: engines.reviewEngine,
      storyEngine: engines.storyEngine,
      recapEngine: engines.recapEngine,
    });
    assertFrameBounds(compactSession.getLastFrame(), 64, 24);
    compactSession.close();
    session.close();
  });

  it('U3 & U4: buffers head updates while composing (apply with R), shows local Desk badge, marks [~] changed chapters, and jumps with n', async () => {
    const bundle = buildDemoFixture();
    const localSnapshot = { ...bundle.snapshot, source: 'local' as const };
    const gh = new FakeGitHubSyncAdapter(localSnapshot);
    const engines = createDemoEngines(bundle);
    const store = new MemoryStateStore();
    const prKey = `${localSnapshot.pr.owner}/${localSnapshot.pr.repo}#${localSnapshot.pr.number}`;
    await store.save(prKey, {
      findingTriage: {},
      reviewedChapterKeys: [bundle.story.chapters[0]!.key, bundle.story.chapters[1]!.key],
      stagedDrafts: [
        {
          id: 'd-local-1',
          path: 'src/sessions/refresh.ts',
          line: 26,
          side: 'RIGHT',
          body: 'Wrap in SQL transaction',
          createdAt: '2026-04-01T11:00:00Z',
          replies: [{ author: 'agent', body: 'Done and tested.', createdAt: '2026-04-01T11:05:00Z' }],
        },
        {
          id: 'd-local-2',
          path: 'src/oauth/pkce.ts',
          line: 14,
          side: 'RIGHT',
          body: 'Use timingSafeEqual',
          createdAt: '2026-04-01T11:10:00Z',
        },
      ],
    });

    const h = createHarness(120, 36);
    const session = await startDadTui({
      io: h.io,
      github: gh,
      reviewEngine: engines.reviewEngine,
      storyEngine: engines.storyEngine,
      recapEngine: engines.recapEngine,
      stateStore: store,
    });

    // U3: Local Desk badge shows awaiting + replied counts in header
    const headerText = session.getLastFrame().join('\n');
    assert.match(headerText, /Desk: 1 wait, 1 reply/);
    assert.match(headerText, /\[agent replied\]/);

    // Open composer, then inject a head push while composing -> buffered, diff does NOT jump!
    h.sendKey('c');
    assert.equal(session.getModel().mode.kind, 'composeComment');
    const shaBefore = session.getModel().snapshot.pr.headSha;
    gh.injectPush({
      headSha: DEMO_HEAD_SHA_V2,
      files: buildDemoFilesV2(),
      commit: {
        sha: DEMO_HEAD_SHA_V2,
        message: 'fix(oauth): timingSafeEqual',
        author: 'mira',
        committedAt: '2026-04-01T12:01:00Z',
      },
      reason: 'Push while composing',
    });
    assert.equal(session.getModel().snapshot.pr.headSha, shaBefore, 'head must not swap while composing');
    assert.match(session.getLastFrame().join('\n'), /\[Update waiting\] Push while composing/);

    // Close composer -> still buffered until reviewer explicitly presses R
    h.sendKey('\u001b');
    assert.equal(session.getModel().mode.kind, 'browsing');
    assert.equal(session.getModel().snapshot.pr.headSha, shaBefore);

    // Press R -> applies buffered push, marks edited previously-reviewed Ch2 as [~]
    h.sendKey('R');
    assert.equal(session.getModel().snapshot.pr.headSha, DEMO_HEAD_SHA_V2);
    assert.equal(session.getModel().pendingUpdateLabel, null);
    const afterText = session.getLastFrame().join('\n');
    assert.match(afterText, /\[~\]/, 'edited previously-reviewed chapter must show [~]');
    assert.match(afterText, /changed since reviewed/);

    // U4: Press n -> jumps straight to the [~] chapter first!
    h.sendKey('n');
    const jumpedCh = session.getModel().story.chapters[session.getModel().chapterCursor]!;
    assert.ok(session.getModel().changedSinceReviewedIds?.has(jumpedCh.id), 'n must prioritize [~] changed chapter');

    // Marking it reviewed clears [~]
    h.sendKey('v');
    assert.equal(session.getModel().changedSinceReviewedIds?.has(jumpedCh.id), false);

    session.close();
  });

  it('U5 & U6: toggles Focus Mode (z), unwinds layers one step per Esc, and jumps via / Command Palette', async () => {
    const bundle = buildDemoFixture();
    const gh = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const h = createHarness(120, 36);

    const session = await startDadTui({
      io: h.io,
      github: gh,
      reviewEngine: engines.reviewEngine,
      storyEngine: engines.storyEngine,
      recapEngine: engines.recapEngine,
    });

    // Build nested state: All Files -> Focus Mode -> Finding focus -> Line cursor -> Range selection
    h.sendKey('F'); // All Files
    assert.equal(session.getModel().overviewView, 'files');
    h.sendKey('z'); // Focus mode
    assert.equal(session.getModel().focusMode, true);
    const focusFrame = session.getLastFrame();
    assertFrameBounds(focusFrame, 120, 36);
    assert.match(focusFrame.join('\n'), /\[FOCUS\]/);
    h.sendKey(']'); // Line cursor
    h.sendKey('V'); // Range anchor
    assert.notEqual(session.getModel().rangeAnchorIndex, null);
    assert.notEqual(session.getModel().diffLineCursor, null);

    // Strict 1-step Esc cascade:
    h.sendKey('\u001b'); // 1. clears range anchor only
    assert.equal(session.getModel().rangeAnchorIndex, null);
    assert.notEqual(session.getModel().diffLineCursor, null);
    h.sendKey('\u001b'); // 2. clears diff line cursor
    assert.equal(session.getModel().diffLineCursor, null);
    assert.equal(session.getModel().focusMode, true);
    h.sendKey('\u001b'); // 3. exits Focus Mode
    assert.equal(session.getModel().focusMode, false);
    assert.equal(session.getModel().overviewView, 'files');
    h.sendKey('\u001b'); // 4. exits All Files back to Chapters
    assert.equal(session.getModel().overviewView, 'chapters');

    // U6: Workbench Jump / Command Palette (`/`)
    const allEntries = buildPaletteEntries(session.getModel());
    assert.ok(filterPaletteEntries(allEntries, 'pkce').length >= 1);

    h.sendKey('/');
    assert.equal(session.getModel().mode.kind, 'palette');
    assert.match(session.getLastFrame().join('\n'), /Jump & Command Palette/);
    for (const ch of 'focus') h.sendKey(ch);
    h.sendKey('\r');
    assert.equal(session.getModel().mode.kind, 'browsing');
    assert.equal(session.getModel().focusMode, true, 'running Focus command from palette toggles Focus Mode');

    session.close();
  });

  it('U7 & U8: shows Checked & Cleared ledger on clean 5/5 reviews, locks own-PR submit to COMMENT, folds long threads (e), and batch-stages blockers (B)', async () => {
    const bundle = buildDemoFixture();

    // Part A: Clean 5/5 review shows positive Verification Ledger on Findings tab
    const cleanReview: ReviewResult = {
      head: bundle.snapshot.pr.headSha,
      score: 5,
      impact: { level: 1, band: 'low', by: 'signals', reasons: [] },
      effort: bundle.review.effort,
      verification: {
        reviewedFiles: 3,
        totalFiles: 3,
        noiseHunksOmitted: 2,
        appliedRuleSources: ['AGENTS.md', 'REVIEW.md'],
        cleared: [
          {
            path: 'src/oauth/pkce.ts',
            line: 14,
            title: 'Possible timing leak',
            reason: 'Confirmed constant-time comparison in helper',
          },
        ],
      },
      findings: [],
      sources: ['AGENTS.md', 'REVIEW.md'],
    };
    const cleanHarness = createHarness(120, 36);
    const cleanSession = await startDadTui({
      io: cleanHarness.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      reviewEngine: { runReview: async () => cleanReview },
      storyEngine: createDemoEngines(bundle).storyEngine,
      recapEngine: createDemoEngines(bundle).recapEngine,
    });
    assert.match(cleanSession.getLastFrame().join('\n'), /No high-stakes risks/);
    cleanHarness.sendKey('2');
    const ledgerText = cleanSession.getLastFrame().join('\n');
    assert.match(ledgerText, /Checked & Cleared/);
    assert.match(ledgerText, /Covered 3 of 3 file\(s\) · 2 noise hunk\(s\) omitted/);
    assert.match(ledgerText, /Possible timing leak/);
    cleanSession.close();

    // Part B: Own-PR submit lock + long thread middle folding (e) + batch-stage blockers (B)
    const longComments: PrComment[] = [
      ...bundle.snapshot.comments,
      {
        id: 1901,
        author: 'mira',
        body: 'MIDDLE_REPLY_ONE_HIDDEN',
        createdAt: '2026-12-24T14:26:00Z',
        updatedAt: '2026-12-24T14:26:00Z',
        path: 'src/sessions/refresh.ts',
        line: 26,
        side: 'RIGHT',
        inReplyToId: 101,
      },
      {
        id: 1902,
        author: 'alex',
        body: 'MIDDLE_REPLY_TWO_HIDDEN',
        createdAt: '2026-12-24T14:27:00Z',
        updatedAt: '2026-12-24T14:27:00Z',
        path: 'src/sessions/refresh.ts',
        line: 26,
        side: 'RIGHT',
        inReplyToId: 101,
      },
      {
        id: 1903,
        author: 'mira',
        body: 'PENULTIMATE_REPLY_VISIBLE',
        createdAt: '2026-12-24T14:28:00Z',
        updatedAt: '2026-12-24T14:28:00Z',
        path: 'src/sessions/refresh.ts',
        line: 26,
        side: 'RIGHT',
        inReplyToId: 101,
      },
      {
        id: 1904,
        author: 'alex',
        body: 'LATEST_REPLY_VISIBLE',
        createdAt: '2026-12-24T14:29:00Z',
        updatedAt: '2026-12-24T14:29:00Z',
        path: 'src/sessions/refresh.ts',
        line: 26,
        side: 'RIGHT',
        inReplyToId: 101,
      },
    ];
    const ownSnapshot = {
      ...bundle.snapshot,
      pr: { ...bundle.snapshot.pr, author: 'nicknisi' },
      comments: longComments,
    };
    const folded = foldThreadComments([1, 2, 3, 4, 5], false);
    assert.deepEqual(folded, { visible: [1, 4, 5], hiddenCount: 2 });

    const h = createHarness(120, 44);
    const session = await startDadTui({
      io: h.io,
      github: new FakeGitHubSyncAdapter(ownSnapshot, 'nicknisi'),
      reviewEngine: createDemoEngines(bundle).reviewEngine,
      storyEngine: createDemoEngines(bundle).storyEngine,
      recapEngine: createDemoEngines(bundle).recapEngine,
    });

    // Long thread (#101 now has 5 comments) folds middle replies by default and expands on `e`
    const foldedFrame = session.getLastFrame().join('\n');
    assert.match(foldedFrame, /earlier replies \(press e to expand\)/);
    assert.equal(foldedFrame.includes('MIDDLE_REPLY_ONE_HIDDEN'), false);
    assert.match(foldedFrame, /LATEST_REPLY_VISIBLE/);

    h.sendKey('e');
    const expandedFrame = session.getLastFrame().join('\n');
    assert.match(expandedFrame, /MIDDLE_REPLY_ONE_HIDDEN/);

    // Batch-stage open P0/P1 findings (`B`)
    const beforeStaged = session.getModel().localState.stagedDrafts.length;
    h.sendKey('B');
    assert.ok(session.getModel().localState.stagedDrafts.length > beforeStaged, 'B must batch-stage open blockers');
    const afterFirstBatch = session.getModel().localState.stagedDrafts.length;
    // Pressing B again must be idempotent (no duplicate drafts)
    h.sendKey('B');
    assert.equal(session.getModel().localState.stagedDrafts.length, afterFirstBatch);

    // Own PR: pressing W locks reviewEvent to COMMENT even after Tab/Right Arrow
    h.sendKey('W');
    const submitMode = session.getModel().mode;
    assert.equal(submitMode.kind, 'submitReview');
    if (submitMode.kind === 'submitReview') {
      assert.equal(submitMode.reviewEvent, 'COMMENT');
      assert.equal(submitMode.ownPrOnly, true);
    }
    assert.match(session.getLastFrame().join('\n'), /Own PR: GitHub only allows COMMENT/);
    h.sendKey('\t');
    const submitModeAfterTab = session.getModel().mode;
    if (submitModeAfterTab.kind === 'submitReview') {
      assert.equal(submitModeAfterTab.reviewEvent, 'COMMENT', 'Tab must not unlock APPROVE on own PR');
    }

    session.close();
  });
});
