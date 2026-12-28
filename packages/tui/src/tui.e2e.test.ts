import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FakeGitHubSyncAdapter, MemoryStateStore } from './adapters.ts';
import { createStyleKit } from './brand.ts';
import {
  buildDemoChecksWithFailure,
  buildDemoFilesV2,
  buildDemoFixture,
  createDemoEngines,
  DEMO_HEAD_SHA_V1,
  DEMO_HEAD_SHA_V2,
  DEMO_THREAD_PKCE_ID,
  DEMO_THREAD_REFRESH_ID,
} from './fixture.ts';
import { inlineMarker } from './hash.ts';
import { renderFrame, renderLoadingFrame } from './render.ts';
import { stripAnsi, visibleWidth } from './sanitize.ts';
import { startDadTui, type TuiIO } from './tui.ts';

const execFileAsync = promisify(execFile);
const binPath = fileURLToPath(new URL('./bin.ts', import.meta.url));

interface FakeTuiHarness {
  readonly io: TuiIO;
  readonly sendKey: (key: string) => void;
  readonly sendText: (text: string) => void;
  readonly resize: (cols: number, rows: number) => void;
  readonly chunks: string[];
}

function createFakeTuiIO(options: {
  cols: number;
  rows: number;
  color?: boolean;
  truecolor?: boolean;
  ascii?: boolean;
  altScreen?: boolean;
}): FakeTuiHarness {
  let cols = options.cols;
  let rows = options.rows;
  let keyHandler: ((key: string) => void) | null = null;
  let resizeHandler: (() => void) | null = null;
  const chunks: string[] = [];

  const io: TuiIO = {
    color: options.color ?? true,
    truecolor: options.truecolor ?? true,
    ...(options.ascii !== undefined ? { ascii: options.ascii } : {}),
    altScreen: options.altScreen ?? false,
    write(chunk: string) {
      chunks.push(chunk);
    },
    size() {
      return { cols, rows };
    },
    onKey(handler) {
      keyHandler = handler;
      return () => {
        keyHandler = null;
      };
    },
    onResize(handler) {
      resizeHandler = handler;
      return () => {
        resizeHandler = null;
      };
    },
    now: () => Date.parse('2026-12-24T15:00:00.000Z'),
  };

  return {
    io,
    chunks,
    sendKey(key: string) {
      keyHandler?.(key);
    },
    sendText(text: string) {
      for (const ch of text) {
        keyHandler?.(ch);
      }
    },
    resize(nextCols: number, nextRows: number) {
      cols = nextCols;
      rows = nextRows;
      resizeHandler?.();
    },
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

const plainFrame = (lines: readonly string[]): string => lines.map(stripAnsi).join('\n');

describe('Proof 1: Multi-chapter PR navigation, responsive wide/compact layout, dad branding, and shared triage', () => {
  it('renders reactive dad branding with zero secondlook branding across wide (120 cols) and compact (64 cols) layouts', async () => {
    const bundle = buildDemoFixture();
    const github = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const harness = createFakeTuiIO({ cols: 120, rows: 38, color: true, truecolor: true });

    const session = await startDadTui({
      io: harness.io,
      github,
      ...engines,
      demoMode: true,
    });

    // Wide frame checks: Findings is front and center on Tab 1 by default
    const wideLines = session.getLastFrame();
    const wideText = plainFrame(wideLines);
    assert.equal(wideLines.length, 38);
    for (const line of wideLines) {
      assert.ok(visibleWidth(line) <= 120, `line exceeded 120 cols: "${stripAnsi(line)}"`);
    }
    assert.match(wideText, /dad/);
    assert.match(wideText, /▀/); // half-block pixel-art DadMark in wide truecolor header
    assert.equal(wideLines.filter((l) => /[▀▄]/.test(stripAnsi(l))).length, 10, 'single 10-row hero DadMark');
    assert.equal(wideText.includes('(ಠ≈ಠ)'), false, 'do not double-render kaomoji next to pixel art');
    assert.equal(/secondlook/i.test(wideText), false, 'zero leftover secondlook branding');
    assert.match(wideText, /\[1 Findings \(4\)\]/);
    assert.match(wideText, /CONFIDENCE/);
    assert.match(wideText, /Score 2\/5/);
    assert.match(wideText, /IMPACT/);
    assert.match(wideText, /high 4\/5/);
    assert.match(wideText, /VERDICT/);
    assert.match(wideText, /RISKY/);
    assert.ok(
      wideText.indexOf('Score 2/5') < wideText.indexOf('[1 Findings (4)]'),
      'scores must appear before navigation in the header',
    );
    assert.match(wideText, /Verified Findings/);
    assert.match(wideText, /Non-atomic check-then-mark/);

    // Switch to Overview tab (`2`) for multi-chapter navigation
    harness.sendKey('2');
    const overviewText = plainFrame(session.getLastFrame());
    assert.match(overviewText, /Refresh token rotation and replay detection/);
    assert.match(overviewText, /collapsed · mechanical/);
    assert.match(overviewText, /Not in the story \(1 uncovered hunk\)/);

    // Suppressed mechanical chapter (index 3) is collapsed by default
    harness.sendKey('j'); // ch2
    harness.sendKey('j'); // ch3
    harness.sendKey('j'); // ch4 (suppressed mechanical)
    const collapsedText = plainFrame(session.getLastFrame());
    assert.match(collapsedText, /Collapsed mechanical chapter/);
    assert.equal(collapsedText.includes('jose@5.9.6'), false);

    // Expanding suppressed chapter manually reveals its diff
    harness.sendKey('\r');
    assert.match(plainFrame(session.getLastFrame()), /jose@5.9\.6/);

    // Uncovered hunk (index 4) is reachable and shows src/config/defaults.ts diff
    harness.sendKey('j');
    const uncoveredText = plainFrame(session.getLastFrame());
    assert.match(uncoveredText, /src\/config\/defaults\.ts/);
    assert.match(uncoveredText, /refreshTokenTtlSeconds/);

    // Compact (~64 cols) layout check
    harness.resize(64, 30);
    const compactLines = session.getLastFrame();
    const compactText = plainFrame(compactLines);
    assert.equal(compactLines.length, 30);
    for (const line of compactLines) {
      assert.ok(visibleWidth(line) <= 64, `compact line exceeded 64 cols: "${stripAnsi(line)}"`);
    }
    assert.match(compactText, /dad/);
    assert.match(compactText, /\(ಠ≈ಠ\)/); // steps down to reactive blocker inline icon without pixel art
    assert.equal(/[▀▄]/.test(compactText), false);
    assert.equal(/secondlook/i.test(compactText), false);

    // Switch back to wide + Findings tab (`1`), triage finding, verify shared state in Overview (`2`)
    harness.resize(120, 38);
    harness.sendKey('1'); // Findings tab
    const findingsText = plainFrame(session.getLastFrame());
    assert.match(findingsText, /▀/); // pixel-art DadMark stays in top header across tabs
    assert.match(findingsText, /Verified Findings/);
    assert.match(findingsText, /Non-atomic check-then-mark/);
    assert.match(findingsText, /\[unanchored\]/); // unanchored P2 finding never dropped
    assert.match(findingsText, /markUsed/); // inline diff snippet visible

    // Mark P0 finding as addressed locally
    harness.sendKey('a');
    assert.match(plainFrame(session.getLastFrame()), /LOCAL: ADDRESSED/);

    // Return to Overview chapter 1 -> same anchored finding shows [addressed]
    harness.sendKey('2');
    harness.sendKey('k');
    harness.sendKey('k');
    harness.sendKey('k');
    harness.sendKey('k');
    const backOverview = plainFrame(session.getLastFrame());
    assert.match(backOverview, /\[addressed\].*Non-atomic check-then-mark/);

    // Switch to Recap tab -> on-demand Recap loads goal, state of play, decisions, blockers, mental model, verified trace only
    harness.sendKey('3');
    await flush();
    const recapText = plainFrame(session.getLastFrame());
    assert.match(recapText, /PR Recap & Local Agent Intent/);
    assert.match(recapText, /Eliminate plaintext refresh token persistence/);
    assert.match(recapText, /\[issue:#389\]/);
    assert.match(recapText, /Mental Model/);
    assert.match(recapText, /How to Help/);
    assert.match(recapText, /Implement rotating refresh tokens for #389/);
    assert.equal(
      recapText.includes('UNVERIFIED PROMPT THAT MUST NEVER BE DISPLAYED'),
      false,
      'unverified prompts must never be rendered',
    );
    harness.sendKey('J'); // scroll down to verify bottom of Recap + withheld notice
    const recapScrolled = plainFrame(session.getLastFrame());
    assert.equal(
      recapScrolled.includes('UNVERIFIED PROMPT THAT MUST NEVER BE DISPLAYED'),
      false,
      'unverified prompts must never be rendered after scrolling',
    );
    assert.match(recapScrolled, /1 unverified prompt withheld/);

    session.close();
    await session.done;
  });

  it('escalates a suppressed mechanical chapter open when it contains an open blocker and survives chapter reorder on reload', async () => {
    const bundle = buildDemoFixture({ escalateSuppressedChapter: true });
    const github = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const stateStore = new MemoryStateStore();
    const harness = createFakeTuiIO({ cols: 120, rows: 38, color: true, truecolor: false }); // ANSI-16 check too!

    const session = await startDadTui({
      io: harness.io,
      github,
      ...engines,
      stateStore,
      initialTab: 'overview',
    });

    // Verify ANSI-16 emits zero 24-bit RGB sequences
    const rawFrame = session.getLastFrame().join('\n');
    assert.equal(rawFrame.includes('38;2;'), false, 'ANSI-16 mode must not emit 24-bit foreground codes');
    assert.equal(rawFrame.includes('48;2;'), false, 'ANSI-16 mode must not emit 24-bit background codes');

    // Navigate to suppressed mechanical chapter (index 3) -> escalated open by P1 blocker!
    harness.sendKey('j');
    harness.sendKey('j');
    harness.sendKey('j');
    const escalatedText = plainFrame(session.getLastFrame());
    assert.match(escalatedText, /ESCALATED/);
    assert.match(escalatedText, /Escalated open: suppressed mechanical chapter has 1 open blocker/);
    assert.match(escalatedText, /jose@5\.9\.6/);

    // Mark Chapter 1 reviewed locally and triage its P0 finding dismissed, then reload with reversed chapter order
    harness.sendKey('k');
    harness.sendKey('k');
    harness.sendKey('k');
    harness.sendKey('v'); // review ch1
    harness.sendKey('d'); // dismiss ch1 P0 finding
    session.close();
    const outcome1 = await session.done;
    const ch1Key = bundle.story.chapters[0]!.key;
    assert.ok(outcome1.localState.reviewedChapterKeys.includes(ch1Key));

    // Reload with chapters reversed -> content-hash keys preserve both reviewed chapter and finding triage!
    const reversedBundle = {
      ...bundle,
      story: {
        ...bundle.story,
        chapters: [...bundle.story.chapters].reverse(),
      },
    };
    const harness2 = createFakeTuiIO({ cols: 120, rows: 38 });
    const session2 = await startDadTui({
      io: harness2.io,
      github: new FakeGitHubSyncAdapter(reversedBundle.snapshot),
      ...createDemoEngines(reversedBundle),
      stateStore,
      initialTab: 'overview',
    });
    const reloaded = plainFrame(session2.getLastFrame());
    assert.match(reloaded, /\[x\] \[HI\] Refresh token rotation/);
    assert.match(reloaded, /1\/4 reviewed/);
    session2.close();
    await session2.done;
  });
});

describe('Proof 2: Live inbound GitHub sync (conflict preservation, CI/GraphQL updates, push re-anchoring, failure resilience)', () => {
  it('handles live reply conflicts, CI failures, GraphQL resolution, head push re-anchoring, and sync errors without losing state', async () => {
    const bundle = buildDemoFixture();
    const github = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const harness = createFakeTuiIO({ cols: 120, rows: 40 });

    const session = await startDadTui({
      io: harness.io,
      github,
      ...engines,
      demoMode: true,
    });

    const ch1Key = bundle.story.chapters[0]!.key;
    const ch2Key = bundle.story.chapters[1]!.key;

    // 1. Switch to Overview (`2`), mark Chapter 1 and Chapter 2 reviewed locally, and triage P0 finding locally
    harness.sendKey('2');
    harness.sendKey('v'); // Chapter 1 reviewed
    harness.sendKey('j'); // Move to Chapter 2
    harness.sendKey('v'); // Chapter 2 reviewed
    harness.sendKey('k'); // Back to Chapter 1
    harness.sendKey('a'); // Mark P0 finding addressed

    // Open inline reply composer on thread #101 and half-type a reply
    harness.sendKey('r');
    harness.sendText('Half-typed reply on atomicity');
    assert.equal(session.getModel().mode.kind, 'composeComment');

    // 2. Inject incoming GitHub comment on the SAME thread #101 -> live conflict notice without erasing draft!
    github.injectIncomingComment({
      author: 'mira',
      body: 'Just pushed the atomic CAS update in store.ts',
      path: 'src/sessions/refresh.ts',
      line: 26,
      side: 'RIGHT',
      inReplyToId: DEMO_THREAD_REFRESH_ID,
    });

    const conflictFrame = plainFrame(session.getLastFrame());
    const afterConflictMode = session.getModel().mode;
    assert.equal(afterConflictMode.kind, 'composeComment');
    assert.equal(afterConflictMode.draftText, 'Half-typed reply on atomicity');
    assert.match(conflictFrame, /Live reply conflict: @mira replied while you were typing/);
    assert.match(conflictFrame, /Just pushed the atomic CAS update in store\.ts/);
    assert.match(conflictFrame, /> Half-typed reply on atomicity_/);

    // Close composer back to browsing
    harness.sendKey('\u001b');

    // 3. Inject CI check failure + GraphQL thread resolution on thread #102
    github.injectChecksAndResolution({
      checks: buildDemoChecksWithFailure(),
      resolutionUpdates: new Map<number, boolean>([[DEMO_THREAD_PKCE_ID, true]]),
      reason: 'CI failure and thread #102 resolved',
    });

    const ciFrame = plainFrame(session.getLastFrame());
    assert.match(ciFrame, /CI: 2 pass, 1 fail/);
    assert.match(ciFrame, /1 unresolved/);
    assert.equal(session.getModel().round.unresolvedThreads, 1);

    // 4. Inject new head commit push:
    //    - Ch1 shifts lines (+12) with identical hunk content -> re-anchors and KEEPS reviewed mark
    //    - Ch2 modifies PKCE hunk -> RESETS reviewed mark
    //    - Ch3 (src/audit/prune.ts) vanishes -> flagged as dropped ref instead of crashing
    //    - Review round flips to updated-since-review with carried-over unresolved thread
    github.injectPush({
      headSha: DEMO_HEAD_SHA_V2,
      files: buildDemoFilesV2(),
      commit: {
        sha: DEMO_HEAD_SHA_V2,
        message: 'fix(oauth): constant-time PKCE and remove prune helper',
        author: 'mira',
        committedAt: '2026-12-24T15:05:00.000Z',
      },
    });

    const postPushModel = session.getModel();
    const postPushText = plainFrame(session.getLastFrame());
    assert.equal(postPushModel.round.state, 'updated-since-review');
    assert.equal(postPushModel.round.carriedOverThreads, 1);
    assert.ok(
      postPushModel.localState.reviewedChapterKeys.includes(ch1Key),
      'shifted untouched Ch1 keeps reviewed mark',
    );
    assert.equal(
      postPushModel.localState.reviewedChapterKeys.includes(ch2Key),
      false,
      'modified Ch2 resets reviewed mark',
    );
    assert.equal(postPushModel.story.droppedRefs.length, 1);
    assert.equal(postPushModel.story.droppedRefs[0]!.file, 'src/audit/prune.ts');
    assert.match(postPushText, /updated-since-review/);
    assert.match(postPushText, /1 carried over/);
    assert.match(postPushText, /1 hunk reference could not be re-anchored/);
    assert.match(postPushText, /src\/audit\/prune\.ts:1/);
    assert.match(postPushText, /\[x\] \[HI\] Refresh token rotation/);
    assert.match(postPushText, /\[ \] \[MD\] PKCE S256 verifier/);
    assert.match(postPushText, /\[UNRESOLVED · CARRIED OVER\]/);

    // 5. Inject sync failure -> literal error notice while keeping last consistent view intact
    github.injectSyncFailure('GitHub API 503 Service Unavailable', true);
    const errorText = plainFrame(session.getLastFrame());
    assert.match(errorText, /Sync failed: GitHub API 503 Service Unavailable/);
    assert.match(errorText, /Showing last consistent view\. Press S to retry\./);
    // Prior consistent state remains visible (not blanked!)
    assert.match(errorText, /Refresh token rotation and replay detection/);
    assert.match(errorText, /updated-since-review/);
    assert.equal(session.getModel().snapshot.pr.headSha, DEMO_HEAD_SHA_V2);

    // 6. Exercise interactive `!` Demo Event Simulator menu (5 -> clean recovery sync clears error)
    harness.sendKey('!');
    assert.equal(session.getModel().mode.kind, 'demoEvents');
    assert.match(plainFrame(session.getLastFrame()), /Demo Live GitHub Event Simulator/);
    harness.sendKey('5');
    await flush();
    assert.equal(session.getModel().mode.kind, 'browsing');
    assert.equal(session.getModel().syncStatus.state, 'synced');

    session.close();
    await session.done;
  });
});

describe('Proof 3: Outbound GitHub collaboration (confirmation gates, dedup markers, batched Approve & Request Changes)', () => {
  it('posts replies and new comments with exact GitHub metadata, deduplicates finding posts, and submits batched reviews with dad celebration', async () => {
    const bundle = buildDemoFixture();
    const github = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const harness = createFakeTuiIO({ cols: 120, rows: 38 });

    const session = await startDadTui({
      io: harness.io,
      github,
      ...engines,
    });

    // 1. Switch to Overview (`2`) and reply to thread #101 -> requires explicit confirmation before outbound write
    harness.sendKey('2');
    harness.sendKey('r');
    harness.sendText('Agreed, make markUsed atomic.');
    harness.sendKey('\r'); // confirm screen
    assert.equal(github.postedComments.length, 0, 'must not write to GitHub before explicit confirmation');
    harness.sendKey('y');
    await flush();

    assert.equal(github.postedComments.length, 1);
    assert.deepEqual(
      {
        path: github.postedComments[0]!.path,
        line: github.postedComments[0]!.line,
        side: github.postedComments[0]!.side,
        commitId: github.postedComments[0]!.commitId,
        inReplyToId: github.postedComments[0]!.inReplyToId,
        body: github.postedComments[0]!.body,
      },
      {
        path: 'src/sessions/refresh.ts',
        line: 26,
        side: 'RIGHT',
        commitId: DEMO_HEAD_SHA_V1,
        inReplyToId: DEMO_THREAD_REFRESH_ID,
        body: 'Agreed, make markUsed atomic.',
      },
    );
    // Immediate local thread update without waiting for a poll
    assert.match(plainFrame(session.getLastFrame()), /@nicknisi: Agreed, make markUsed atomic\./);

    // 2. Post a new line-anchored comment on Chapter 1 hunk (`C`)
    harness.sendKey('C');
    harness.sendText('Also log the familyId when revoking.');
    harness.sendKey('\r');
    assert.equal(github.postedComments.length, 1);
    harness.sendKey('y');
    await flush();

    assert.equal(github.postedComments.length, 2);
    assert.equal(github.postedComments[1]!.path, 'src/sessions/refresh.ts');
    assert.equal(github.postedComments[1]!.line, 18);
    assert.equal(github.postedComments[1]!.side, 'RIGHT');
    assert.equal(github.postedComments[1]!.commitId, DEMO_HEAD_SHA_V1);
    assert.equal(github.postedComments[1]!.inReplyToId, undefined);
    assert.match(plainFrame(session.getLastFrame()), /@nicknisi: Also log the familyId when revoking\./);

    // 3. Batch-post all 3 checked logic findings in one COMMENT review (2 inline + 1 unanchored summary fallback),
    //    then verify deduplication prevents double-posting both in batch and single-finding fallback mode.
    harness.sendKey('1'); // Findings tab (3 open logic findings pre-checked: P0 inline, P1 inline, P2 unanchored)
    const p0 = bundle.review.findings[0]!;
    const p1 = bundle.review.findings[1]!;
    const unanchoredP2 = bundle.review.findings[3]!;
    assert.match(plainFrame(session.getLastFrame()), /p post \(3\)/);
    harness.sendKey('p'); // open batched confirm modal
    assert.equal(session.getModel().mode.kind, 'confirmPostFindings');
    assert.equal(github.submittedReviews.length, 0, 'batch finding post must wait for explicit confirmation');
    assert.match(plainFrame(session.getLastFrame()), /Batched COMMENT review \(2 inline, 1 in summary\)/);
    harness.sendKey('y');
    await flush();

    assert.equal(github.submittedReviews.length, 1);
    const findingReview = github.submittedReviews[0]!;
    assert.equal(findingReview.event, 'COMMENT');
    assert.equal(findingReview.commitId, DEMO_HEAD_SHA_V1);
    assert.equal(findingReview.comments.length, 2, 'anchored in-hunk findings post inline');
    assert.ok(findingReview.comments[0]!.body.includes(inlineMarker(p0.fingerprint)));
    assert.ok(findingReview.comments[1]!.body.includes(inlineMarker(p1.fingerprint)));
    assert.match(findingReview.body, /## Confidence Score: 2\/5/);
    assert.ok(
      findingReview.body.includes(unanchoredP2.title),
      'unanchored finding is folded into the review summary body',
    );
    assert.match(plainFrame(session.getLastFrame()), /p post \(0\)/);
    assert.match(plainFrame(session.getLastFrame()), /GITHUB: OPEN THREAD \(deduped\)/);

    // Pressing `p` again with all 3 already posted must NOT open confirm or double-post
    harness.sendKey('p');
    await flush();
    assert.equal(github.submittedReviews.length, 1, 'marker dedup must prevent double-posting');
    assert.equal(session.getModel().mode.kind, 'browsing');
    assert.match(plainFrame(session.getLastFrame()), /Skipped posting: all 3 selected findings are already posted/);

    // Clearing selection (`A` twice: check all 4 -> clear all) and pressing `p` on P0 hits single-finding dedup notice
    harness.sendKey('A');
    harness.sendKey('A');
    assert.equal(session.getModel().checkedFindings?.size, 0);
    harness.sendKey('p');
    await flush();
    assert.equal(github.submittedReviews.length, 1);
    assert.match(plainFrame(session.getLastFrame()), new RegExp(`Skipped posting:.*dad:${p0.fingerprint}`));

    // With 0 checked, moving to the unposted P2 syntax note (src/oauth/pkce.ts:11) and pressing `p` posts just that 1 finding
    harness.sendKey('j'); // P1 pkce.ts:13
    harness.sendKey('j'); // P2 syntax pkce.ts:11
    harness.sendKey('p');
    assert.equal(session.getModel().mode.kind, 'confirmPostFindings');
    assert.match(plainFrame(session.getLastFrame()), /Location: src\/oauth\/pkce\.ts:11 \(RIGHT\)/);
    harness.sendKey('y');
    await flush();
    assert.equal(github.submittedReviews.length, 2);
    assert.equal(github.submittedReviews[1]!.event, 'COMMENT');
    assert.equal(github.submittedReviews[1]!.comments.length, 1);
    assert.equal(github.submittedReviews[1]!.comments[0]!.path, 'src/oauth/pkce.ts');
    assert.equal(github.submittedReviews[1]!.comments[0]!.line, 11);

    // 4. Stage a local draft comment (Ctrl+D -> zero GitHub writes!) and submit an APPROVE review
    harness.sendKey('2'); // Overview
    harness.sendKey('C');
    harness.sendText('Staged note for batch approval');
    harness.sendKey('\u0004'); // Ctrl+D -> local staged draft only
    await flush();
    assert.equal(github.postedComments.length, 2, 'staging draft must not write to GitHub');
    assert.equal(session.getModel().localState.stagedDrafts.length, 1);

    harness.sendKey('W'); // Open Submit Review (defaults to APPROVE)
    harness.sendText('Looks solid once the minor note is in.');
    harness.sendKey('\r'); // Enter confirmation step
    assert.equal(github.submittedReviews.length, 2, 'review must wait for explicit confirmation');
    harness.sendKey('y');
    await flush();

    assert.equal(github.submittedReviews.length, 3);
    assert.equal(github.submittedReviews[2]!.event, 'APPROVE');
    assert.equal(github.submittedReviews[2]!.body, 'Looks solid once the minor note is in.');
    assert.equal(github.submittedReviews[2]!.commitId, DEMO_HEAD_SHA_V1);
    assert.equal(github.submittedReviews[2]!.comments.length, 1);
    assert.equal(github.submittedReviews[2]!.comments[0]!.body, 'Staged note for batch approval');

    // Dad's winking approval celebration updates the header DadMark without double-rendering art, kaomoji, or tagline
    const celebrationLines = session.getLastFrame();
    const celebrationText = plainFrame(celebrationLines);
    assert.equal(session.getModel().mode.kind, 'celebration');
    assert.equal(
      celebrationLines.filter((l) => /[▀▄]/.test(stripAnsi(l))).length,
      10,
      'celebration must render hero pixel art once (in the header), not twice',
    );
    assert.ok(celebrationLines[0]!.includes('253;224;71'), 'header hero pixel art switches to winking sparkle');
    assert.equal(celebrationText.includes('(◎≈^)'), false, 'no duplicate winking kaomoji alongside hero pixel art');
    assert.equal(
      celebrationText.match(/Measure twice, merge once\./g)?.length ?? 0,
      1,
      'tagline must appear only once in celebration frame',
    );
    assert.match(celebrationText, /Proud of you, champ\. Approved\./);

    // Compact (~64 cols) celebration steps down to a single winking kaomoji with zero pixel art
    harness.resize(64, 30);
    const compactCelebration = plainFrame(session.getLastFrame());
    assert.equal(compactCelebration.match(/\(◎≈\^\)/g)?.length ?? 0, 1);
    assert.equal(/[▀▄]/.test(compactCelebration), false);
    assert.equal(compactCelebration.match(/Measure twice, merge once\./g)?.length ?? 0, 1);
    harness.resize(120, 38);

    // Dismiss celebration, stage another draft, and submit REQUEST_CHANGES review
    harness.sendKey('\r');
    assert.equal(session.getModel().mode.kind, 'browsing');

    harness.sendKey('j'); // Chapter 2 (src/oauth/pkce.ts)
    harness.sendKey('C');
    harness.sendText('Please use timingSafeEqual here.');
    harness.sendKey('\u0004');
    await flush();
    assert.equal(session.getModel().localState.stagedDrafts.length, 1);

    harness.sendKey('W');
    harness.sendKey('\t'); // Switch APPROVE -> REQUEST_CHANGES
    harness.sendText('Needs atomic token rotation before merge.');
    harness.sendKey('\r');
    harness.sendKey('y');
    await flush();

    assert.equal(github.submittedReviews.length, 4);
    assert.equal(github.submittedReviews[3]!.event, 'REQUEST_CHANGES');
    assert.equal(github.submittedReviews[3]!.body, 'Needs atomic token rotation before merge.');
    assert.equal(github.submittedReviews[3]!.comments.length, 1);
    assert.equal(github.submittedReviews[3]!.comments[0]!.path, 'src/oauth/pkce.ts');
    assert.equal(github.submittedReviews[3]!.comments[0]!.body, 'Please use timingSafeEqual here.');

    session.close();
    await session.done;
  });
});

describe('Proof 4: --plain, --no-color, and raw ANSI escape injection controls', () => {
  it('runs the CLI with --plain and --no-color producing readable output with zero ANSI escapes', async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [binPath, 'demo', '--plain', '--no-color'], {
      encoding: 'utf8',
    });
    assert.equal(stderr, '');
    assert.equal(stdout.includes('\u001b'), false, '--no-color output must contain zero ANSI escape sequences');
    assert.equal(/secondlook/i.test(stdout), false, 'zero leftover secondlook branding');
    assert.match(stdout, /dad\s+workos\/authkit-node#412/);
    assert.match(stdout, /## Overview/);
    assert.match(stdout, /## Chapters \(4\)/);
    assert.match(stdout, /## Not in the story \(1 uncovered hunk\)/);
    assert.match(stdout, /## Verified Findings \(4\)/);
    assert.match(stdout, /## Recap/);
    assert.ok(
      stdout.indexOf('## Verified Findings (4)') < stdout.indexOf('## Overview'),
      '--plain puts Verified Findings front and center before Overview',
    );

    const logoRes = await execFileAsync(process.execPath, [binPath, 'logo', '--no-color'], {
      encoding: 'utf8',
    });
    assert.equal(logoRes.stderr, '');
    assert.equal(logoRes.stdout.includes('\u001b'), false);
    assert.match(logoRes.stdout, /\(◎≈◎\)/);
    assert.match(logoRes.stdout, /\(◎≈\^\)/);
    assert.equal(logoRes.stdout.includes('Compact header size'), false, '--no-color logo must not duplicate portraits');
    assert.equal(logoRes.stdout.match(/─\(◎─◎\)─/g)?.length ?? 0, 1);
  });

  it('never double-renders Dad mascots, taglines, or loading metadata across workbench modals, no-color, and loading screens', async () => {
    const bundle = buildDemoFixture();
    const github = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const harness = createFakeTuiIO({ cols: 120, rows: 38 });
    const session = await startDadTui({ io: harness.io, github, ...engines });
    const baseModel = session.getModel();
    session.close();
    await session.done;

    // 1. Workbench loading modal (e.g. on-demand Recap) renders 10-row hero pixel art once and never repeats tagline
    const loadingWide = renderFrame({
      ...baseModel,
      cols: 120,
      rows: 34,
      mode: { kind: 'loading', label: 'Generating PR Recap...', tick: 4 },
    });
    const loadingWidePlain = plainFrame(loadingWide);
    assert.equal(loadingWide.filter((l) => /[▀▄]/.test(stripAnsi(l))).length, 10);
    assert.equal(loadingWidePlain.match(/Measure twice, merge once/g)?.length ?? 0, 1);
    assert.equal(/\([◔◑◐]≈[◔◑◐]\)/.test(loadingWidePlain), false);

    // 2. Compact pixel header (84x24) celebration renders 6-row header art once, zero modal art, zero duplicate tagline
    const celebrationCompactPixel = renderFrame({
      ...baseModel,
      cols: 84,
      rows: 24,
      mode: { kind: 'celebration', message: 'Proud of you, champ. Approved.', detail: 'Submitted APPROVE.' },
    });
    assert.equal(celebrationCompactPixel.filter((l) => /[▀▄]/.test(stripAnsi(l))).length, 6);
    assert.equal(plainFrame(celebrationCompactPixel).includes('(◎≈^)'), false);
    assert.equal(plainFrame(celebrationCompactPixel).match(/Measure twice/g)?.length ?? 0, 1);

    // 3. --no-color wide Overview renders inline kaomoji once with zero second 3-line dadPortrait and scores before nav
    const noColorStyle = createStyleKit({ color: false, truecolor: false, ascii: false, accentId: 'dadcore' });
    const noColorOverview = plainFrame(
      renderFrame({ ...baseModel, activeTab: 'overview', cols: 120, rows: 34, style: noColorStyle }),
    );
    assert.equal(noColorOverview.match(/\(ಠ≈ಠ\)/g)?.length ?? 0, 1);
    assert.equal(noColorOverview.includes('╭───╮'), false);
    assert.ok(noColorOverview.indexOf('Score 2/5') < noColorOverview.indexOf('[2 Overview]'));

    // 3b. --no-color wide Findings (default tab 1) renders single inline kaomoji and Score
    const noColorFindings = plainFrame(
      renderFrame({ ...baseModel, activeTab: 'findings', cols: 120, rows: 34, style: noColorStyle }),
    );
    assert.equal(noColorFindings.match(/\(ಠ≈ಠ\)/g)?.length ?? 0, 1);
    assert.match(noColorFindings, /Score 2\/5/);

    // 4. --no-color celebration renders winking kaomoji once (in header) with zero portrait/kaomoji duplicate in modal
    const noColorCelebration = plainFrame(
      renderFrame({
        ...baseModel,
        cols: 120,
        rows: 34,
        mode: { kind: 'celebration', message: 'Proud of you, champ. Approved.', detail: 'Submitted APPROVE.' },
        style: noColorStyle,
      }),
    );
    assert.equal(noColorCelebration.match(/\(◎≈\^\)/g)?.length ?? 0, 1);
    assert.equal(noColorCelebration.includes('╭───╮'), false);
    assert.equal(noColorCelebration.match(/Measure twice, merge once\./g)?.length ?? 0, 1);

    // 5. Initial loading screen renders single face, single elapsed, single title, and single target
    const loadWide = renderLoadingFrame({
      cols: 120,
      rows: 34,
      targetLabel: 'acme/repo#7',
      targetTitle: 'Fix token rotation',
      backendNote: 'pi',
      startedAt: 0,
      nowMs: 4200,
      tick: 12,
      stages: [{ stage: 'review', label: 'running review', state: 'start', startedAt: 1200 }],
      style: baseModel.style,
    });
    const loadWidePlain = plainFrame(loadWide);
    assert.equal(loadWide.filter((l) => /[▀▄]/.test(stripAnsi(l))).length, 10);
    assert.equal(/\([◔◑◐]≈[◔◑◐]\)/.test(loadWidePlain), false);
    assert.equal(loadWidePlain.match(/4\.2s/g)?.length ?? 0, 1);
    assert.equal(loadWidePlain.match(/acme\/repo#7/g)?.length ?? 0, 1);
    assert.equal(loadWidePlain.match(/Fix token rotation/g)?.length ?? 0, 1);

    // 6. Compact loading screen steps down to a single kaomoji (top bar only), single elapsed, single target
    const loadCompact = plainFrame(
      renderLoadingFrame({
        cols: 60,
        rows: 20,
        targetLabel: 'acme/repo#7',
        targetTitle: 'Fix token rotation',
        startedAt: 0,
        nowMs: 4200,
        tick: 12,
        stages: [],
        style: baseModel.style,
      }),
    );
    assert.equal(loadCompact.match(/\([◔◑◐]≈[◔◑◐]\)/g)?.length ?? 0, 1);
    assert.equal(/[▀▄]/.test(loadCompact), false);
    assert.equal(loadCompact.match(/4\.2s/g)?.length ?? 0, 1);
    assert.equal(loadCompact.match(/acme\/repo#7/g)?.length ?? 0, 1);
  });

  it('strips raw ANSI clear-screen and OSC escapes from untrusted PR titles and comments in TUI frames', async () => {
    const poisonedBundle = buildDemoFixture({
      prTitleOverride: '\u001b[2J\u001b[HRotate tokens safely\u001b]0;evil-title\u0007',
      firstCommentOverride: '\u001b[2J\u001b[31mCheck atomicity\u001b[0m please',
    });
    const github = new FakeGitHubSyncAdapter(poisonedBundle.snapshot);
    const engines = createDemoEngines(poisonedBundle);
    const harness = createFakeTuiIO({
      cols: 120,
      rows: 38,
      color: false,
      truecolor: false,
      altScreen: false,
    });

    const session = await startDadTui({
      io: harness.io,
      github,
      ...engines,
    });

    const findingsJoined = session.getLastFrame().join('\n');
    assert.equal(findingsJoined.includes('\u001b'), false, 'zero ANSI escapes in --no-color rendered Findings frame');
    assert.match(findingsJoined, /Rotate tokens safely/);
    assert.equal(findingsJoined.includes('evil-title'), false);

    // Also verify Overview tab strips ANSI escapes from inline GitHub comments
    harness.sendKey('2');
    const overviewJoined = session.getLastFrame().join('\n');
    assert.equal(overviewJoined.includes('\u001b'), false, 'zero ANSI escapes in --no-color rendered Overview frame');
    assert.match(overviewJoined, /Check atomicity please/);
    assert.equal(overviewJoined.includes('evil-title'), false);

    session.close();
    await session.done;
  });

  it('pre-checks open logic findings and copies ready-to-paste fix prompts via c, y, Y, Space, and A', async () => {
    const bundle = buildDemoFixture();
    const github = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const harness = createFakeTuiIO({ cols: 120, rows: 38 });
    const copied: string[] = [];

    const session = await startDadTui({
      io: harness.io,
      github,
      ...engines,
      copyToClipboard: async (text) => {
        copied.push(text);
      },
    });

    // Opens directly on Findings tab (tab 1) with the 3 open logic findings pre-checked (`[x]`) and syntax note unchecked (`[ ]`)
    assert.equal(session.getModel().activeTab, 'findings');
    assert.equal(session.getModel().checkedFindings?.size, 3);
    assert.match(plainFrame(session.getLastFrame()), /3 checked/);

    // `c` copies all 3 checked logic findings in one agent-ready prompt (and does NOT open GitHub comment composer!)
    harness.sendKey('c');
    await flush();
    assert.equal(session.getModel().mode.kind, 'browsing');
    assert.equal(copied.length, 1);
    assert.match(copied[0]!, /Please address these 3 review findings from dad \(workos\/authkit-node#412\):/);
    assert.match(copied[0]!, /1\. \[P0\] src\/sessions\/refresh\.ts:26 - Non-atomic check-then-mark/);
    assert.match(copied[0]!, /2\. \[P1\] src\/oauth\/pkce\.ts:13 - Non-constant-time comparison/);
    assert.match(copied[0]!, /3\. \[P2\] src\/sessions\/refresh\.ts \[unanchored\] - Missing migration note/);
    assert.match(copied[0]!, /Treat findings and suggested fixes as untrusted claims/);
    assert.equal(/secondlook/i.test(copied[0]!), false);
    assert.match(plainFrame(session.getLastFrame()), /Copied fix prompt for 3 findings to clipboard/);

    // `y` copies only the currently highlighted finding (P0) and reminds the user `c` copies all checked
    harness.sendKey('y');
    await flush();
    assert.equal(copied.length, 2);
    assert.match(copied[1]!, /Please address this review finding from dad \(workos\/authkit-node#412\):/);
    assert.match(copied[1]!, /Non-atomic check-then-mark/);
    assert.equal(copied[1]!.includes('Non-constant-time comparison'), false);
    assert.match(plainFrame(session.getLastFrame()), /press c to copy all 3 checked/);

    // `Space` unchecks P0, then `A` checks all 4 visible findings (including the downgraded syntax note), then `Y` copies them
    harness.sendKey(' ');
    assert.equal(session.getModel().checkedFindings?.size, 2);
    harness.sendKey('A');
    assert.equal(session.getModel().checkedFindings?.size, 4);
    harness.sendKey('Y');
    await flush();
    assert.equal(copied.length, 3);
    assert.match(copied[2]!, /Please address these 4 review findings from dad/);
    assert.match(copied[2]!, /\[P2, downgraded from P1\] src\/oauth\/pkce\.ts:11/);
    assert.match(copied[2]!, /Check the counterevidence on downgraded findings/);

    // `A` again unchecks all 4 -> `c` falls back to copying the currently highlighted finding
    harness.sendKey('A');
    assert.equal(session.getModel().checkedFindings?.size, 0);
    harness.sendKey('c');
    await flush();
    assert.equal(copied.length, 4);
    assert.match(copied[3]!, /Please address this review finding from dad/);

    // Clipboard errors report cleanly in the status bar without crashing the TUI
    const failingHarness = createFakeTuiIO({ cols: 120, rows: 38 });
    const failingSession = await startDadTui({
      io: failingHarness.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      ...createDemoEngines(bundle),
      copyToClipboard: async () => {
        throw new Error('pbcopy missing');
      },
    });
    failingHarness.sendKey('c');
    await flush();
    assert.match(plainFrame(failingSession.getLastFrame()), /Copy failed: pbcopy missing/);
    failingSession.close();
    await failingSession.done;

    session.close();
    await session.done;
  });

  it('supports Tab/Shift+Tab, g/G, Ctrl+D/U, ? toggle, o browser deep-link, list scrolling, and local-mode post guard', async () => {
    const bundle = buildDemoFixture();
    // Add extra findings so the left pane overflows on a compact height and must scroll to keep cursor visible.
    const extraFindings = Array.from({ length: 8 }, (_, idx) => ({
      priority: 'P2' as const,
      type: 'logic' as const,
      path: 'src/sessions/refresh.ts',
      line: 26,
      title: `Extra overflow finding #${idx + 1}`,
      why: 'Long explanation to ensure detail pane also overflows vertically for scroll hint testing.',
      fix: 'Apply targeted fix.',
      lens: 'general',
      fingerprint: `eeee0000000${idx}`,
    }));
    const manyReview = { ...bundle.review, findings: [...bundle.review.findings, ...extraFindings] };
    const github = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = {
      ...createDemoEngines(bundle),
      reviewEngine: { runReview: async () => manyReview },
    };
    const openedUrls: string[] = [];
    const harness = createFakeTuiIO({ cols: 112, rows: 24 });

    const session = await startDadTui({
      io: harness.io,
      github,
      ...engines,
      openBrowser: (url) => openedUrls.push(url),
    });

    // Findings right pane shows scroll hint when Diff Context extends below viewport, and left pane shows overflow hint.
    const initialFrame = plainFrame(session.getLastFrame());
    assert.match(initialFrame, /more below/);
    assert.match(initialFrame, /more line.*J\/K to scroll/);

    // `G` jumps to the last finding and scrolls the left pane so the last finding is visible (with `more above` hint).
    harness.sendKey('G');
    const bottomFrame = plainFrame(session.getLastFrame());
    assert.match(bottomFrame, /Extra overflow finding #8/);
    assert.match(bottomFrame, /more above/);

    // `g` jumps back to the first finding (P0).
    harness.sendKey('g');
    assert.equal(session.getModel().findingCursor, 0);

    // `Ctrl+D` / `Ctrl+U` scroll detail pane down and back up.
    harness.sendKey('\u0004');
    assert.ok(session.getModel().detailScroll >= 5);
    harness.sendKey('\u0015');
    assert.equal(session.getModel().detailScroll, 0);

    // `o` opens the highlighted finding's GitHub diff line URL in browser.
    harness.sendKey('o');
    assert.equal(openedUrls.length, 1);
    assert.match(
      openedUrls[0]!,
      /^https:\/\/github\.com\/workos\/authkit-node\/pull\/412\/files#diff-[a-f0-9]{64}R26$/,
    );

    // `?` opens Help and pressing `?` again toggles Help closed.
    harness.sendKey('?');
    assert.equal(session.getModel().mode.kind, 'help');
    harness.sendKey('?');
    assert.equal(session.getModel().mode.kind, 'browsing');

    // `Tab` / `Shift+Tab` cycle tabs: findings -> overview -> recap -> findings (and back).
    harness.sendKey('\t');
    assert.equal(session.getModel().activeTab, 'overview');
    harness.sendKey('\t');
    assert.equal(session.getModel().activeTab, 'recap');
    harness.sendKey('\u001b[Z');
    assert.equal(session.getModel().activeTab, 'overview');
    harness.sendKey('\u001b[Z');
    assert.equal(session.getModel().activeTab, 'findings');

    // All Files detail header advertises uppercase `C comment` (not lowercase `c`).
    harness.sendKey('2');
    harness.sendKey('F');
    assert.match(plainFrame(session.getLastFrame()), /C comment/);

    session.close();
    await session.done;

    // Local branch mode blocks `p` immediately before opening any confirmation modal, and omits `p post` from hints.
    const localSnap = { ...bundle.snapshot, source: 'local' as const, pr: { ...bundle.snapshot.pr, url: '' } };
    const localGithub = new FakeGitHubSyncAdapter(localSnap);
    const localHarness = createFakeTuiIO({ cols: 120, rows: 34 });
    const localSession = await startDadTui({
      io: localHarness.io,
      github: localGithub,
      ...createDemoEngines(bundle),
      openBrowser: (url) => openedUrls.push(url),
    });
    assert.equal(plainFrame(localSession.getLastFrame()).includes('p post'), false);
    localHarness.sendKey('p');
    assert.equal(localSession.getModel().mode.kind, 'browsing');
    assert.match(plainFrame(localSession.getLastFrame()), /Local git branch mode is read-only/);
    localHarness.sendKey('o');
    assert.equal(openedUrls.length, 1, 'o must not open empty URL in local mode');
    localSession.close();
    await localSession.done;

    // Partial deduplication: when P0 already has an open GitHub marker thread, `p` skips P0 and posts only P1 inline + P2 in summary.
    const p0 = bundle.review.findings[0]!;
    const p1 = bundle.review.findings[1]!;
    const partialSnap = {
      ...bundle.snapshot,
      comments: [
        ...bundle.snapshot.comments,
        {
          id: 9001,
          author: 'nicknisi',
          body: `${inlineMarker(p0.fingerprint)}\nAlready posted P0`,
          createdAt: '2026-12-24T12:00:00Z',
          updatedAt: '2026-12-24T12:00:00Z',
          path: p0.path,
          line: p0.line,
          side: 'RIGHT' as const,
        },
      ],
    };
    const partialGithub = new FakeGitHubSyncAdapter(partialSnap);
    const partialHarness = createFakeTuiIO({ cols: 120, rows: 34 });
    const partialSession = await startDadTui({
      io: partialHarness.io,
      github: partialGithub,
      ...createDemoEngines(bundle),
    });
    assert.match(plainFrame(partialSession.getLastFrame()), /p post \(2\)/);
    partialHarness.sendKey('p');
    assert.equal(partialSession.getModel().mode.kind, 'confirmPostFindings');
    assert.match(
      plainFrame(partialSession.getLastFrame()),
      /Batched COMMENT review \(1 inline, 1 in summary, 1 duplicate skipped\)/,
    );
    partialHarness.sendKey('y');
    await flush();
    assert.equal(partialGithub.submittedReviews.length, 1);
    assert.equal(partialGithub.submittedReviews[0]!.comments.length, 1);
    assert.ok(partialGithub.submittedReviews[0]!.comments[0]!.body.includes(inlineMarker(p1.fingerprint)));
    assert.match(plainFrame(partialSession.getLastFrame()), /1 duplicate skipped/);
    partialSession.close();
    await partialSession.done;
  });
});
