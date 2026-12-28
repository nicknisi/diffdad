import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { FakeGitHubSyncAdapter, MemoryStateStore } from './adapters.ts';
import { ReviewDiskCache } from './cache.ts';
import {
  HeuristicStoryEngine,
  lensSessionBudget,
  LiveRecapEngine,
  LiveReviewEngine,
  LiveStoryEngine,
  withDiskCache,
} from './engines.ts';
import { buildDemoFixture, createDemoEngines } from './fixture.ts';
import { DEFAULT_PI_THINKING, piArgs, piReply, piRpcArgs, SESSION_MS, spawnPiRpc } from './review-engine/backends.ts';
import { review } from './review-engine/review.ts';
import type { Host, ProgressEvent as CoreProgressEvent } from './review-engine/types.ts';
import { stripAnsi } from './sanitize.ts';
import { applyProgressEvent, startDadTui, type TuiIO } from './tui.ts';

function makeFakeTuiIO(nowFn: () => number = () => 1_000): {
  readonly io: TuiIO;
  readonly sendKey: (k: string) => void;
} {
  let onKeyFn: ((k: string) => void) | null = null;
  const io: TuiIO = {
    write() {},
    size: () => ({ cols: 120, rows: 38 }),
    color: false,
    truecolor: false,
    altScreen: false,
    onKey(handler) {
      onKeyFn = handler;
      return () => {
        onKeyFn = null;
      };
    },
    now: nowFn,
    setInterval: () => 0 as unknown as ReturnType<typeof globalThis.setInterval>,
    clearInterval: () => {},
  };
  return { io, sendKey: (k) => onKeyFn?.(k) };
}

describe('pipeline performance, turn budgets, per-stage timing, and concurrency', () => {
  it('defaults pi thinking to medium instead of inheriting user settings and keeps SESSION_MS <= 5m', () => {
    const jsonArgs = piArgs({ tools: ['read', 'grep', 'find'], model: undefined, thinking: undefined });
    const thinkIdx = jsonArgs.indexOf('--thinking');
    assert.notEqual(thinkIdx, -1, 'piArgs must always pass --thinking explicitly');
    assert.equal(jsonArgs[thinkIdx + 1], DEFAULT_PI_THINKING);
    assert.ok(jsonArgs.includes('--no-session'));
    assert.ok(jsonArgs.includes('--no-extensions'));
    assert.ok(jsonArgs.includes('--no-context-files'));
    assert.ok(jsonArgs.includes('--no-mcp'));

    const explicitArgs = piArgs({ tools: [], model: 'sonnet', thinking: 'high' });
    assert.equal(explicitArgs[explicitArgs.indexOf('--thinking') + 1], 'high');
    assert.ok(explicitArgs.includes('--no-tools'));

    const rpcArgs = piRpcArgs({ tools: ['read'], model: undefined, thinking: undefined });
    assert.equal(rpcArgs[0], '--mode');
    assert.equal(rpcArgs[1], 'rpc');
    assert.equal(rpcArgs[rpcArgs.indexOf('--thinking') + 1], DEFAULT_PI_THINKING);
    assert.ok(SESSION_MS <= 5 * 60_000, `SESSION_MS should be <= 5m, got ${SESSION_MS}`);

    assert.deepEqual(lensSessionBudget('general'), { maxToolTurns: 10, thinking: 'medium' });
    assert.deepEqual(lensSessionBudget('verify'), { maxToolTurns: 4, thinking: 'medium' });
    assert.deepEqual(lensSessionBudget('general:closing'), { maxToolTurns: 3, thinking: 'low' });
    assert.deepEqual(lensSessionBudget('verify', 'high'), { maxToolTurns: 4, thinking: 'high' });
  });

  it('enforces pi RPC tool-turn budget with graceful steer, hard abort fallback, and timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dad-rpc-test-'));
    try {
      // Case A: emits tool turns until steered at maxToolTurns=2, then returns final JSON cleanly.
      const gracefulScript = join(dir, 'fake-pi-graceful.mjs');
      writeFileSync(
        gracefulScript,
        `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
let seenSteer = false;
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function toolTurn(n) {
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'test',
      model: 'mock-model',
      thinkingLevel: 'medium',
      content: [{ type: 'toolCall', name: 'read', arguments: { path: 'a.ts' } }],
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: 0.001 } },
    },
  });
}
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'prompt') {
    emit({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: { disposition: 'started' } });
    toolTurn(1);
    toolTurn(2);
    // Wait briefly for steer to arrive before finishing.
    setTimeout(() => {
      emit({
        type: 'message_end',
        message: {
          role: 'assistant',
          provider: 'test',
          model: 'mock-model',
          thinkingLevel: 'medium',
          content: [{ type: 'text', text: JSON.stringify({ findings: [], steered: seenSteer }) }],
          usage: { input: 100, output: 30, cacheRead: 50, cacheWrite: 0, totalTokens: 180, cost: { total: 0.001 } },
        },
      });
      emit({ type: 'agent_settled', aborted: false });
    }, 30);
  } else if (cmd.type === 'steer') {
    seenSteer = true;
    emit({ type: 'response', command: 'steer', success: true, data: { disposition: 'queued' } });
  }
});
`,
      );
      chmodSync(gracefulScript, 0o755);

      const rawOut = await spawnPiRpc([], dir, 'review this', {
        env: process.env,
        command: gracefulScript,
        maxToolTurns: 2,
        timeoutMs: 5_000,
      });
      const reply = piReply(rawOut);
      const parsed = JSON.parse(reply.text) as { steered: boolean };
      assert.equal(parsed.steered, true, 'spawnPiRpc must send steer command at maxToolTurns');
      assert.equal(reply.usage?.breakdown?.turns, 3);
      assert.equal(reply.usage?.breakdown?.toolCalls, 2);

      // Case B: ignores steer and exceeds maxToolTurns + 1 -> receives hard abort.
      const runawayScript = join(dir, 'fake-pi-runaway.mjs');
      writeFileSync(
        runawayScript,
        `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function toolTurn() {
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'test',
      model: 'mock-model',
      content: [{ type: 'toolCall', name: 'read' }],
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
    },
  });
}
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'prompt') {
    toolTurn();
    toolTurn();
    toolTurn();
    toolTurn();
  } else if (cmd.type === 'abort') {
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        provider: 'test',
        model: 'mock-model',
        content: [{ type: 'text', text: '{"findings":[],"abortedByBudget":true}' }],
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 },
      },
    });
    emit({ type: 'agent_settled', aborted: true });
  }
});
`,
      );
      chmodSync(runawayScript, 0o755);

      const abortedOut = await spawnPiRpc([], dir, 'review this', {
        env: process.env,
        command: runawayScript,
        maxToolTurns: 2,
        timeoutMs: 5_000,
      });
      assert.equal(JSON.parse(piReply(abortedOut).text).abortedByBudget, true);

      // Case C: hung process times out cleanly.
      const hangScript = join(dir, 'fake-pi-hang.mjs');
      writeFileSync(hangScript, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n');
      chmodSync(hangScript, 0o755);

      await assert.rejects(
        () => spawnPiRpc([], dir, 'hang', { env: process.env, command: hangScript, timeoutMs: 150 }),
        /pi timed out/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs general, edge-cases, and integration in parallel, scopes closing diffs to open files, and calibrates Gemini BARS', async () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,2 @@',
      ' export const a = 1;',
      '+export const aBug = "UNIQUE_MARKER_A";',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,1 +1,2 @@',
      ' export const b = 1;',
      '+export const bBug = "UNIQUE_MARKER_B";',
      'diff --git a/src/c.ts b/src/c.ts',
      '--- a/src/c.ts',
      '+++ b/src/c.ts',
      '@@ -1,1 +1,2 @@',
      ' export const c = 1;',
      '+export const cBug = "UNIQUE_MARKER_C";',
      '',
    ].join('\n');

    // Barrier that only releases once ALL 3 discovery lenses are running concurrently.
    const activeLenses = new Set<string>();
    let releaseWave!: () => void;
    const waveReady = new Promise<void>((r) => {
      releaseWave = r;
    });
    const progressEvents: CoreProgressEvent[] = [];
    let closingPromptSeen = '';

    const host: Host = {
      tools: ['read'],
      readBase: async () => undefined,
      progress: (e) => progressEvents.push(e),
      run: async (req) => {
        if (req.lens === 'general' || req.lens === 'edge-cases' || req.lens === 'integration') {
          activeLenses.add(req.lens);
          if (activeLenses.size === 3) releaseWave();
          await waveReady;
          if (req.lens === 'general') {
            // Omit src/c.ts from covered to trigger a scoped closing turn.
            return {
              text: JSON.stringify({
                findings: [
                  {
                    priority: 'P1',
                    path: 'src/a.ts',
                    line: 2,
                    title: 'Confirmed blocker',
                    why: 'breaks a',
                    fix: 'fix a',
                  },
                  {
                    priority: 'P1',
                    path: 'src/b.ts',
                    line: 2,
                    title: 'Borderline gemini issue',
                    why: 'minor b',
                    fix: 'fix b',
                  },
                ],
                covered: ['src/a.ts', 'src/b.ts'],
                unchecked: [],
              }),
            };
          }
          return {
            text: JSON.stringify({ findings: [], covered: ['src/a.ts', 'src/b.ts', 'src/c.ts'], unchecked: [] }),
          };
        }
        if (req.lens === 'general:closing') {
          closingPromptSeen = req.prompt;
          return { text: JSON.stringify({ findings: [], covered: ['src/c.ts'], unchecked: [] }) };
        }
        if (req.lens === 'verify') {
          return {
            model: 'cloudflare-google/gemini-4-neon',
            text: JSON.stringify({
              findings: [
                { n: 1, block: 65, mention: 90, why: 'real blocker' },
                { n: 2, block: 50, mention: 70, why: 'worth a note, not merge-blocking' },
              ],
            }),
          };
        }
        return { text: '{"findings":[]}' };
      },
    };

    const res = await review({ diff, head: 'head-par' }, host);
    assert.equal(activeLenses.size, 3, 'general, edge-cases, and integration must start concurrently');
    assert.equal(res.coverage.reviewed, 3);
    assert.deepEqual(res.coverage.failed, []);

    // Closing prompt must include ONLY uncovered src/c.ts, not already-covered src/a.ts or src/b.ts.
    assert.ok(closingPromptSeen.includes('UNIQUE_MARKER_C'), 'closing prompt must contain open file diff');
    assert.ok(!closingPromptSeen.includes('UNIQUE_MARKER_A'), 'closing prompt must omit already-covered src/a.ts');
    assert.ok(!closingPromptSeen.includes('UNIQUE_MARKER_B'), 'closing prompt must omit already-covered src/b.ts');

    // Gemini BARS [55, 45]: block=65 stays P1, block=50/mention=70 downgrades to P2 (instead of blocking under fallback 45/35).
    const fA = res.findings.find((f) => f.path === 'src/a.ts');
    const fB = res.findings.find((f) => f.path === 'src/b.ts');
    assert.equal(fA?.priority, 'P1');
    assert.equal(fB?.priority, 'P2');
    assert.equal(fB?.was, 'P1');

    // Distinct per-stage progress events emitted for rules, each lens, closing, and verify.
    const stages = new Set(progressEvents.map((e) => e.stage));
    for (const expected of [
      'rules',
      'lens:general',
      'lens:edge-cases',
      'lens:integration',
      'closing:general',
      'verify',
    ]) {
      assert.ok(stages.has(expected), `expected progress stage "${expected}"`);
    }
  });

  it('tracks independent per-stage startedAt/endedAt in applyProgressEvent without masking later sub-phases', () => {
    let stages = applyProgressEvent([], { stage: 'review', label: 'wave 1', state: 'start' }, 1_000);
    stages = applyProgressEvent(stages, { stage: 'review', label: 'wave 2', state: 'start' }, 5_000);
    stages = applyProgressEvent(stages, { stage: 'review', label: 'wave 2 done', state: 'done' }, 8_000);

    assert.equal(stages.length, 2, 'changing label on start must close previous phase and append a new timed entry');
    assert.equal(stages[0]!.label, 'wave 1');
    assert.equal(stages[0]!.state, 'done');
    assert.equal(stages[0]!.startedAt, 1_000);
    assert.equal(stages[0]!.endedAt, 5_000);
    assert.equal(stages[1]!.label, 'wave 2 done');
    assert.equal(stages[1]!.state, 'done');
    assert.equal(stages[1]!.startedAt, 5_000);
    assert.equal(stages[1]!.endedAt, 8_000);
  });

  it('opens interactive TUI as soon as story is ready under progressiveReview, streams background review updates, and aborts on close', async () => {
    const bundle = buildDemoFixture();
    const demoEngines = createDemoEngines(bundle);

    let releaseReview!: () => void;
    const reviewGate = new Promise<void>((r) => {
      releaseReview = r;
    });
    const frames: string[] = [];
    let clock = 1_000;
    const harness = makeFakeTuiIO(() => clock);

    const session = await startDadTui({
      io: harness.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      reviewEngine: {
        async runReview(snap, onProgress) {
          onProgress?.({ stage: 'lens:general', label: 'general: reviewing 4 files', state: 'start' });
          await reviewGate;
          clock += 3_000;
          onProgress?.({ stage: 'lens:general', label: 'general: 2 candidates', state: 'done' });
          return demoEngines.reviewEngine.runReview(snap);
        },
      },
      storyEngine: demoEngines.storyEngine,
      recapEngine: demoEngines.recapEngine,
      stateStore: new MemoryStateStore(),
      progressiveReview: true,
      onFrame(lines) {
        frames.push(stripAnsi(lines.join('\n')));
      },
    });

    // Interactive workbench is already painted on Findings (Tab 1) before reviewGate releases!
    assert.ok(frames.length >= 1, 'must paint interactive workbench before background review settles');
    assert.equal(session.getModel().activeTab, 'findings');
    assert.match(frames[0]!, /\[1 Findings \(0\)\]/);
    assert.match(frames[0]!, /Score …/);
    assert.equal(
      frames[0]!.match(/Reviewing in background:/g)?.length ?? 0,
      1,
      'Reviewing in background notice must render once (never duplicated in banner + empty Findings pane)',
    );
    assert.ok(session.getModel().review.sources.includes('pending'));

    // Releasing review hot-swaps verified findings, pre-checks open logic findings, updates score, and clears background banner.
    releaseReview();
    const finalReview = await session.waitForReview();
    assert.equal(finalReview.score, 2);
    assert.equal(session.getModel().review.score, 2);
    assert.equal(session.getModel().backgroundReviewNote, null);
    assert.equal(session.getModel().checkedFindings?.size, 3);
    assert.match(frames.at(-1)!, /Score 2\/5/);
    assert.match(frames.at(-1)!, /Non-atomic check-then-mark/);
    session.close();
    await session.done;

    // Closing early aborts in-flight review AbortSignal.
    let aborted = false;
    const harness2 = makeFakeTuiIO();
    const session2 = await startDadTui({
      io: harness2.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      reviewEngine: {
        runReview(_snap, _onProgress, signal) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('review cancelled'));
            });
          });
        },
      },
      storyEngine: demoEngines.storyEngine,
      recapEngine: demoEngines.recapEngine,
      progressiveReview: true,
    });
    session2.close();
    await session2.done;
    assert.equal(aborted, true, 'closing TUI during background review must abort in-flight review signal');
  });

  it('defaults LiveStoryEngine thinking to minimal when host has no explicit thinking override', async () => {
    const bundle = buildDemoFixture();
    const seenThinking: Array<string | undefined> = [];
    const engine = new LiveStoryEngine({
      host: {
        backend: 'pi',
        async complete(req) {
          seenThinking.push(req.thinking);
          return { text: '{}', backend: 'pi' };
        },
      },
    });
    await engine.generateStory(bundle.snapshot, bundle.review);
    assert.deepEqual(seenThinking, ['minimal']);

    const explicitSeen: Array<string | undefined> = [];
    const engineWithExplicit = new LiveStoryEngine({
      host: {
        backend: 'pi',
        thinking: 'high',
        async complete(req) {
          explicitSeen.push(req.thinking);
          return { text: '{}', backend: 'pi' };
        },
      },
    });
    await engineWithExplicit.generateStory(bundle.snapshot, bundle.review);
    assert.deepEqual(explicitSeen, [undefined]);
  });

  it('rethrows on abort in LiveStoryEngine and LiveReviewEngine and never poisons withDiskCache', async () => {
    const bundle = buildDemoFixture();
    const dir = mkdtempSync(join(tmpdir(), 'dad-abort-cache-'));
    try {
      const cache = new ReviewDiskCache(dir);
      const ac = new AbortController();

      const cached = withDiskCache({
        cache,
        modelKey: 'pi:test:medium:full:tools:signals',
        reviewEngine: new LiveReviewEngine({
          reviewHost: {
            tools: [],
            readBase: async () => undefined,
            async run() {
              ac.abort(new Error('review cancelled'));
              throw new Error('review cancelled');
            },
          },
        }),
        storyEngine: new LiveStoryEngine({
          host: {
            backend: 'pi',
            async complete(req) {
              if (req.signal?.aborted) throw new Error('story cancelled');
              ac.abort(new Error('story cancelled'));
              throw new Error('story cancelled');
            },
          },
        }),
        recapEngine: new LiveRecapEngine({ host: null }),
      });

      await assert.rejects(
        () => cached.storyEngine.generateStory(bundle.snapshot, bundle.review, undefined, ac.signal),
        /story cancelled/,
      );
      assert.equal(
        await cache.get(bundle.snapshot, 'story', 'pi:test:medium:full:tools:signals'),
        null,
        'aborted LiveStoryEngine must not persist heuristic fallback into disk cache',
      );

      const acReview = new AbortController();
      const reviewCached = withDiskCache({
        cache,
        modelKey: 'pi:test:medium:full:tools:signals',
        reviewEngine: new LiveReviewEngine({
          reviewHost: {
            tools: [],
            readBase: async () => undefined,
            async run() {
              acReview.abort(new Error('review cancelled'));
              throw new Error('review cancelled');
            },
          },
        }),
        storyEngine: new HeuristicStoryEngine(),
        recapEngine: new LiveRecapEngine({ host: null }),
      });

      await assert.rejects(
        () => reviewCached.reviewEngine.runReview(bundle.snapshot, undefined, acReview.signal),
        /review cancelled/,
      );
      assert.equal(
        await cache.get(bundle.snapshot, 'review', 'pi:test:medium:full:tools:signals'),
        null,
        'aborted LiveReviewEngine must not persist incomplete/empty review into disk cache',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows Review failed and Score ! when progressive background review rejects, and aborts sibling work on retry', async () => {
    const bundle = buildDemoFixture();
    const demoEngines = createDemoEngines(bundle);

    // 1. Background review rejection under progressiveReview must never show green "Clean diff" or stuck "Score …".
    let failReview!: (err: Error) => void;
    const reviewGate = new Promise<never>((_resolve, reject) => {
      failReview = reject;
    });
    const frames: string[] = [];
    const harness = makeFakeTuiIO();
    const session = await startDadTui({
      io: harness.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      reviewEngine: { runReview: () => reviewGate },
      storyEngine: demoEngines.storyEngine,
      recapEngine: demoEngines.recapEngine,
      progressiveReview: true,
      onFrame(lines) {
        frames.push(stripAnsi(lines.join('\n')));
      },
    });
    failReview(new Error('backend quota exhausted'));
    await session.waitForReview();
    const last = frames.at(-1)!;
    assert.match(last, /Score !/);
    assert.match(last, /Review failed: backend quota exhausted/);
    assert.equal(last.includes('Clean diff'), false, 'failed background review must not render Clean diff');
    assert.equal(last.includes('Score …'), false, 'failed background review must not remain stuck on Score …');
    session.close();
    await session.done;

    // 2. Loading failure/retry aborts the in-flight sibling review so attempt 1 cannot leak into attempt 2.
    let attempt1Aborted = false;
    let reviewCalls = 0;
    let storyCalls = 0;
    const harness2 = makeFakeTuiIO();
    const sessionPromise = startDadTui({
      io: harness2.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      reviewEngine: {
        runReview(_snap, _onProgress, signal) {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () => {
                attempt1Aborted = true;
                reject(new Error('aborted'));
              });
            });
          }
          return demoEngines.reviewEngine.runReview(bundle.snapshot);
        },
      },
      storyEngine: {
        async generateStory(snap, rev) {
          storyCalls += 1;
          if (storyCalls === 1) throw new Error('transient story failure');
          return demoEngines.storyEngine.generateStory(snap, rev);
        },
      },
      recapEngine: demoEngines.recapEngine,
      progressiveReview: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(attempt1Aborted, true, 'catch block in loading loop must abort in-flight sibling review before retry');
    harness2.sendKey('r');
    const retriedSession = await sessionPromise;
    await retriedSession.waitForReview();
    assert.equal(retriedSession.getModel().review.score, 2);
    retriedSession.close();
    await retriedSession.done;
  });
});
