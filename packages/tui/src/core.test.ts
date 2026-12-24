import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createStyleKit, dadFaceInline, dadPortrait, getAccentPalette } from './brand.ts';
import { PIXEL_SPRITES, renderDadPixelArt } from './pixel-art.ts';
import {
  buildDemoFilesV1,
  buildDemoFilesV2,
  buildDemoFixture,
  DEMO_HEAD_SHA_V1,
  DEMO_HEAD_SHA_V2,
  DEMO_THREAD_PKCE_ID,
  DEMO_THREAD_REFRESH_ID,
} from './fixture.ts';
import {
  computeChapterKey,
  computeHunkAnchor,
  extractInlineMarkers,
  findingFingerprint,
  hashHunkLines,
  inlineMarker,
  resolveAnchor,
} from './hash.ts';
import { transitionDadTui, type DadTuiMode } from './machine.ts';
import { chapterCollapseState, computeUncoveredHunks, detectReplyConflict, reanchorStory } from './reanchor.ts';
import { buildInlineThreads, deriveReviewRound } from './review-round.ts';
import {
  fitStyled,
  sanitizeOneLine,
  sanitizeTerminalText,
  stripAnsi,
  truncateStyled,
  visibleWidth,
} from './sanitize.ts';
import type { LocalReviewState } from './types.ts';

describe('content hashing and hunk anchoring', () => {
  it('keeps hunk contentHash and chapterKey identical when lines shift without editing content', () => {
    const v1 = buildDemoFilesV1();
    const v2 = buildDemoFilesV2();

    const ch1V1 = [
      { file: v1[0]!.file, anchor: computeHunkAnchor(v1[0]!, 0) },
      { file: v1[1]!.file, anchor: computeHunkAnchor(v1[1]!, 0) },
    ];
    const ch1V2 = [
      { file: v2[0]!.file, anchor: computeHunkAnchor(v2[0]!, 0) },
      { file: v2[1]!.file, anchor: computeHunkAnchor(v2[1]!, 0) },
    ];

    assert.notEqual(v1[0]!.hunks[0]!.newStart, v2[0]!.hunks[0]!.newStart);
    assert.equal(v1[0]!.hunks[0]!.contentHash, v2[0]!.hunks[0]!.contentHash);
    assert.equal(computeChapterKey(ch1V1), computeChapterKey(ch1V2));
    // Reversing member-hunk order produces the same chapter key.
    assert.equal(computeChapterKey(ch1V1), computeChapterKey([...ch1V1].reverse()));

    const resolved = resolveAnchor(v2, ch1V1[0]!.anchor);
    assert.ok(resolved);
    assert.equal(resolved.match, 'moved');
    assert.equal(resolved.hunk.newStart, 30);
  });

  it('changes hunk contentHash and resets reviewed mark when chapter content changes', () => {
    const bundle = buildDemoFixture();
    const ch1 = bundle.story.chapters[0]!;
    const ch2 = bundle.story.chapters[1]!;

    const result = reanchorStory(bundle.story, buildDemoFilesV2(), [ch1.key, ch2.key], DEMO_HEAD_SHA_V2);

    assert.ok(result.preservedReviewedKeys.includes(ch1.key), 'untouched shifted chapter keeps reviewed key');
    assert.equal(result.preservedReviewedKeys.includes(ch2.key), false, 'modified chapter drops reviewed key');
    assert.deepEqual(result.resetChapterTitles, [ch2.title]);
    assert.equal(result.droppedRefs.length, 1);
    assert.equal(result.droppedRefs[0]!.file, 'src/audit/prune.ts');
  });

  it('produces stable finding fingerprints and extracts both dad and legacy markers', () => {
    const fp = findingFingerprint({
      path: 'a/src/oauth/pkce.ts',
      title: 'Non-constant-time comparison!',
      type: 'logic',
      lens: 'general',
    });
    const fpSame = findingFingerprint({
      path: 'src/oauth/pkce.ts',
      title: 'non constant time comparison',
      type: 'logic',
      lens: 'general',
    });
    assert.equal(fp, fpSame);
    assert.match(fp, /^[0-9a-f]{12}$/);

    const marker = inlineMarker(fp);
    assert.equal(marker, `<!-- dad:${fp} -->`);
    assert.deepEqual(extractInlineMarkers(`${marker}\nBody text\n<!-- secondlook:abcdef012345 -->`), [
      fp,
      'abcdef012345',
    ]);
  });

  it('hashes raw hunk lines deterministically', () => {
    const file = buildDemoFilesV1()[0]!;
    assert.equal(hashHunkLines(file.hunks[0]!.lines), file.hunks[0]!.contentHash);
  });
});

describe('uncovered hunks, mechanical escalation, and review-round derivation', () => {
  it('detects uncovered hunks so nothing drops silently', () => {
    const bundle = buildDemoFixture();
    const uncovered = computeUncoveredHunks(bundle.snapshot.files, bundle.story.chapters);
    assert.equal(uncovered.length, 1);
    assert.equal(uncovered[0]!.file, 'src/config/defaults.ts');
  });

  it('collapses suppressed mechanical chapters by default and escalates open when holding an open blocker', () => {
    const base = buildDemoFixture();
    const suppressed = base.story.chapters.find((c) => c.suppress)!;
    const emptyLocal: LocalReviewState = { findingTriage: {}, reviewedChapterKeys: [], stagedDrafts: [] };

    const normal = chapterCollapseState(suppressed, base.snapshot.files, base.review.findings, emptyLocal, new Map());
    assert.deepEqual(normal, { collapsed: true, escalated: false, openBlockers: 0 });

    const escalatedBundle = buildDemoFixture({ escalateSuppressedChapter: true });
    const escalatedSuppressed = escalatedBundle.story.chapters.find((c) => c.suppress)!;
    const escalated = chapterCollapseState(
      escalatedSuppressed,
      escalatedBundle.snapshot.files,
      escalatedBundle.review.findings,
      emptyLocal,
      new Map(),
    );
    assert.deepEqual(escalated, { collapsed: false, escalated: true, openBlockers: 1 });

    // Dismissing the blocker allows the suppressed chapter to collapse again.
    const lockFinding = escalatedBundle.review.findings.find((f) => f.path === 'pnpm-lock.yaml')!;
    const afterDismiss = chapterCollapseState(
      escalatedSuppressed,
      escalatedBundle.snapshot.files,
      escalatedBundle.review.findings,
      { findingTriage: { [lockFinding.fingerprint]: 'dismissed' }, reviewedChapterKeys: [], stagedDrafts: [] },
      new Map(),
    );
    assert.deepEqual(afterDismiss, { collapsed: true, escalated: false, openBlockers: 0 });
  });

  it('derives review round with updated-since-review precedence and GraphQL thread resolution', () => {
    const bundle = buildDemoFixture();
    const initial = deriveReviewRound({
      headSha: DEMO_HEAD_SHA_V1,
      lastNarratedSha: DEMO_HEAD_SHA_V1,
      comments: bundle.snapshot.comments,
      reviews: bundle.snapshot.reviews,
      commits: bundle.snapshot.commits,
      prAuthor: bundle.snapshot.pr.author,
      resolutionByCommentId: bundle.snapshot.resolutionByCommentId,
    });
    assert.equal(initial.state, 'awaiting-review');
    assert.equal(initial.unresolvedThreads, 2);
    assert.equal(initial.carriedOverThreads, 0);

    const resolvedMap = new Map(bundle.snapshot.resolutionByCommentId);
    resolvedMap.set(DEMO_THREAD_PKCE_ID, true);
    const afterPush = deriveReviewRound({
      headSha: DEMO_HEAD_SHA_V2,
      lastNarratedSha: DEMO_HEAD_SHA_V1,
      comments: bundle.snapshot.comments,
      reviews: [
        ...bundle.snapshot.reviews,
        { id: 2002, user: 'nicknisi', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-24T14:40:00.000Z' },
      ],
      commits: [...bundle.snapshot.commits, { sha: DEMO_HEAD_SHA_V2, committedAt: '2026-12-24T15:05:00.000Z' }],
      prAuthor: bundle.snapshot.pr.author,
      resolutionByCommentId: resolvedMap,
    });
    assert.equal(afterPush.state, 'updated-since-review');
    assert.equal(afterPush.unresolvedThreads, 1);
    assert.equal(afterPush.carriedOverThreads, 1);

    const threads = buildInlineThreads({
      comments: bundle.snapshot.comments,
      prAuthor: bundle.snapshot.pr.author,
      resolutionByCommentId: resolvedMap,
      headSha: DEMO_HEAD_SHA_V2,
      lastNarratedSha: DEMO_HEAD_SHA_V1,
      commits: [...bundle.snapshot.commits, { sha: DEMO_HEAD_SHA_V2, committedAt: '2026-12-24T15:05:00.000Z' }],
    });
    const refreshThread = threads.find((t) => t.rootId === DEMO_THREAD_REFRESH_ID)!;
    const pkceThread = threads.find((t) => t.rootId === DEMO_THREAD_PKCE_ID)!;
    assert.equal(refreshThread.carriedOver, true);
    assert.equal(pkceThread.isResolved, true);
  });

  it('detects live reply conflicts only on the active reply thread from another author', () => {
    const bundle = buildDemoFixture();
    const incoming = {
      id: 999,
      author: 'mira',
      body: 'Already pushed the transaction fix',
      createdAt: '2026-12-24T14:35:00.000Z',
      updatedAt: '2026-12-24T14:35:00.000Z',
      path: 'src/sessions/refresh.ts',
      line: 26,
      side: 'RIGHT' as const,
      inReplyToId: DEMO_THREAD_REFRESH_ID,
    };
    const conflict = detectReplyConflict(
      bundle.snapshot.comments,
      [...bundle.snapshot.comments, incoming],
      DEMO_THREAD_REFRESH_ID,
      'nicknisi',
    );
    assert.ok(conflict);
    assert.equal(conflict.author, 'mira');
    assert.equal(conflict.threadRootId, DEMO_THREAD_REFRESH_ID);

    // Own comment does not flag conflict.
    const selfReply = detectReplyConflict(
      bundle.snapshot.comments,
      [...bundle.snapshot.comments, { ...incoming, author: 'nicknisi' }],
      DEMO_THREAD_REFRESH_ID,
      'nicknisi',
    );
    assert.equal(selfReply, null);
  });
});

describe('ANSI sanitization, dad branding, and TUI state machine', () => {
  it('strips CSI clear-screen, OSC title, and control chars from untrusted input', () => {
    const poisoned = '\u001b[2J\u001b[H\u001b]0;spoofed\u0007Clean title\x07\x1b[31m!';
    assert.equal(sanitizeOneLine(poisoned), 'Clean title!');
    assert.equal(sanitizeTerminalText('line1\u001b[2J\nline2\u001b[0m'), 'line1\nline2');
    assert.equal(stripAnsi('\u001b[1;33mhello\u001b[0m'), 'hello');
  });

  it('truncates and fits styled text without breaking ANSI resets or exceeding column width', () => {
    const styled = '\u001b[38;2;255;122;69mA very long dad review line that needs clamping\u001b[0m';
    const truncated = truncateStyled(styled, 16);
    assert.equal(visibleWidth(truncated), 16);
    assert.ok(truncated.endsWith('\u001b[0m'));
    assert.equal(visibleWidth(fitStyled(styled, 20)), 20);
  });

  it('renders reactive Unicode and ASCII dad mascots and pixel art across truecolor, ANSI-16, and no-color', () => {
    assert.equal(dadFaceInline('calm', false), '(◎≈◎)');
    assert.equal(dadFaceInline('wink', false), '(◎≈^)');
    assert.equal(dadFaceInline('blocker', false), '(ಠ≈ಠ)');
    assert.equal(dadFaceInline('calm', true), '(o~o)');
    assert.equal(dadFaceInline('wink', true), '(o~^)');
    assert.equal(dadPortrait('wink', false).length, 3);

    // Every hero sprite is exact 22x20 and every mini sprite is exact 16x14
    for (const grid of Object.values(PIXEL_SPRITES.hero)) {
      assert.equal(grid.length, 20);
      for (const row of grid) assert.equal(row.length, 22);
    }
    for (const grid of Object.values(PIXEL_SPRITES.mini)) {
      assert.equal(grid.length, 14);
      for (const row of grid) assert.equal(row.length, 16);
    }
    for (const grid of Object.values(PIXEL_SPRITES.header)) {
      assert.equal(grid.length, 12);
      for (const row of grid) assert.equal(row.length, 16);
    }

    const accent = getAccentPalette('dadcore');
    const heroTrue = renderDadPixelArt({
      mood: 'wink',
      size: 'hero',
      color: true,
      truecolor: true,
      ascii: false,
      accent,
    });
    assert.equal(heroTrue.length, 10);
    assert.ok(heroTrue.join('\n').includes('▀'));
    assert.ok(heroTrue.join('\n').includes('38;2;255;122;69')); // live accent RGB

    const headerTrue = renderDadPixelArt({
      mood: 'calm',
      size: 'header',
      color: true,
      truecolor: true,
      ascii: false,
      accent,
    });
    assert.equal(headerTrue.length, 6);
    assert.ok(headerTrue.join('\n').includes('▀'));

    const miniAnsi16 = renderDadPixelArt({
      mood: 'calm',
      size: 'mini',
      color: true,
      truecolor: false,
      ascii: false,
      accent,
    });
    assert.equal(miniAnsi16.length, 7);
    assert.ok(miniAnsi16.join('\n').includes('▀'));
    assert.equal(miniAnsi16.join('\n').includes('38;2;'), false);
    assert.equal(miniAnsi16.join('\n').includes('48;2;'), false);

    const noColorArt = renderDadPixelArt({
      mood: 'wink',
      size: 'hero',
      color: false,
      truecolor: false,
      ascii: false,
      accent,
    });
    assert.equal(noColorArt.length, 3);
    assert.equal(noColorArt.join('\n').includes('\u001b'), false);

    const noColor = createStyleKit({ color: false, truecolor: false, ascii: false, accentId: 'dadcore' });
    assert.equal(noColor.accentBold('dad').includes('\u001b'), false);
    assert.equal(noColor.severity('P0', 'P0').includes('\u001b'), false);

    const ansi16 = createStyleKit({ color: true, truecolor: false, ascii: false, accentId: 'dadcore' });
    assert.ok(ansi16.accentBold('dad').includes('\u001b['));
    assert.equal(ansi16.accentBold('dad').includes('38;2;'), false);
  });

  it('preserves composer draft text across replyConflict transitions and gates outbound writes', () => {
    let mode: DadTuiMode = { kind: 'browsing' };
    mode = transitionDadTui(mode, {
      type: 'openComposer',
      mode: 'reply',
      path: 'src/sessions/refresh.ts',
      line: 26,
      side: 'RIGHT',
      inReplyToId: 101,
    }).state;
    mode = transitionDadTui(mode, { type: 'editText', text: 'Half-typed reply' }).state;
    mode = transitionDadTui(mode, {
      type: 'replyConflict',
      notice: { threadRootId: 101, author: 'mira', body: 'Fixed!', createdAt: '2026-12-24T15:00:00Z' },
    }).state;

    assert.equal(mode.kind, 'composeComment');
    assert.equal(mode.draftText, 'Half-typed reply');
    assert.equal(mode.conflict?.author, 'mira');

    // Requesting confirm does NOT emit executePostComment yet.
    const toConfirm = transitionDadTui(mode, { type: 'requestConfirmComment' });
    assert.equal(toConfirm.state.kind, 'confirmPostComment');
    assert.equal(toConfirm.effects.length, 0);

    // Explicit confirm emits executePostComment.
    const confirmed = transitionDadTui(toConfirm.state, { type: 'confirmOutbound' });
    assert.equal(confirmed.state.kind, 'browsing');
    assert.equal(confirmed.effects.length, 1);
    assert.equal(confirmed.effects[0]!.type, 'executePostComment');
  });
});
