import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultCacheDir, defaultStatePath, FakeGitHubSyncAdapter } from './adapters.ts';
import {
  createModelHost,
  doctorBackends,
  extractJsonObject,
  parsePiJsonReply,
  resolveBackend,
  sanitizedSubprocessEnv,
  type ModelHost,
} from './backends.ts';
import { ReviewDiskCache } from './cache.ts';
import { runCli } from './cli.ts';
import {
  isLineInDiff,
  parseDiff,
  parseGitHubRemoteUrl,
  parseLinkedIssues,
  parsePrRef,
  validateCommentRange,
} from './diff-parser.ts';
import {
  DEFAULT_REVIEW_THINKING,
  DEFAULT_SUMMARY_THINKING,
  HeuristicReviewEngine,
  HeuristicStoryEngine,
  LiveRecapEngine,
  LiveReviewEngine,
  LiveStoryEngine,
  withDiskCache,
} from './engines.ts';
import { buildDemoFixture, createDemoEngines } from './fixture.ts';
import { GhGitHubSyncAdapter, LocalGitSyncAdapter, pickPrInteractive, resolveGitHubToken } from './github-sync.ts';
import { findLocalTraces } from './local-trace.ts';
import { registerDadExtension, type PiExtensionAPI } from './pi.ts';
import type { Host as ReviewCoreHost } from './review-engine/types.ts';
import { createStyleKit } from './brand.ts';
import { renderFrame } from './render.ts';
import { stripAnsi } from './sanitize.ts';
import { startDadTui, type TuiIO } from './tui.ts';
import type { OpenPrSummary } from './types.ts';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));

function createTestHarness(
  cols = 120,
  rows = 38,
): {
  readonly io: TuiIO;
  readonly sendKey: (key: string) => void;
  suspendCount: number;
} {
  let keyHandler: ((key: string) => void) | null = null;
  const harness = {
    suspendCount: 0,
    io: {
      color: true,
      truecolor: true,
      ascii: false,
      altScreen: false,
      write() {},
      size() {
        return { cols, rows };
      },
      onKey(handler: (key: string) => void) {
        keyHandler = handler;
        return () => {
          keyHandler = null;
        };
      },
      async suspend<T>(fn: () => Promise<T> | T): Promise<T> {
        harness.suspendCount += 1;
        return await fn();
      },
    } satisfies TuiIO,
    sendKey(key: string) {
      if (!keyHandler) throw new Error('No key handler registered');
      keyHandler(key);
    },
  };
  return harness;
}

const SAMPLE_UNIFIED_DIFF = `diff --git a/src/auth.ts b/src/auth.ts
index 1111111..2222222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,4 +10,6 @@ export function verify(token: string) {
   const h = hash(token);
-  return db.find(token);
+  const rec = db.findByHash(h);
+  if (!rec) return null;
+  return rec;
 }
@@ -30,2 +32,3 @@ export function revoke(id: string) {
   db.delete(id);
+  audit('revoke', id);
 }
diff --git a/src/new-helper.ts b/src/new-helper.ts
new file mode 100644
--- /dev/null
+++ b/src/new-helper.ts
@@ -0,0 +1,2 @@
+export const VERSION = 1;
+export const OK = true;
`;

describe('A1: diff parser, PR ref parsing, GhGitHubSyncAdapter, LocalGitSyncAdapter, PR picker, and XDG paths', () => {
  it('parses unified diffs, validates single/multi-line comment ranges, and parses PR/remote/issue refs', () => {
    const files = parseDiff(SAMPLE_UNIFIED_DIFF);
    assert.equal(files.length, 2);
    assert.equal(files[0]!.file, 'src/auth.ts');
    assert.equal(files[0]!.hunks.length, 2);
    assert.equal(files[1]!.isNewFile, true);
    assert.equal(files[0]!.hunks[0]!.contentHash.length, 12);

    assert.equal(isLineInDiff(files, 'src/auth.ts', 12, 'RIGHT'), true);
    assert.equal(isLineInDiff(files, 'src/auth.ts', 11, 'LEFT'), true);
    assert.equal(isLineInDiff(files, 'src/auth.ts', 999, 'RIGHT'), false);

    assert.equal(validateCommentRange(files, 'src/auth.ts', 13, 'RIGHT', 11, 'RIGHT'), null);
    assert.match(validateCommentRange(files, 'src/auth.ts', 33, 'RIGHT', 11, 'RIGHT') ?? '', /same diff hunk/);
    assert.match(validateCommentRange(files, 'src/auth.ts', 99, 'RIGHT') ?? '', /not part of any diff hunk/);

    assert.deepEqual(parsePrRef('https://github.com/workos/dad/pull/42/files'), {
      owner: 'workos',
      repo: 'dad',
      number: 42,
    });
    assert.deepEqual(parsePrRef('workos/dad#42'), { owner: 'workos', repo: 'dad', number: 42 });
    assert.deepEqual(parsePrRef('#42', { owner: 'workos', repo: 'dad' }), {
      owner: 'workos',
      repo: 'dad',
      number: 42,
    });
    assert.deepEqual(parseGitHubRemoteUrl('git@github.com:nicknisi/dad.git'), {
      owner: 'nicknisi',
      repo: 'dad',
    });
    assert.deepEqual(parseGitHubRemoteUrl('https://github.com/nicknisi/dad.git'), {
      owner: 'nicknisi',
      repo: 'dad',
    });
    assert.deepEqual(parseLinkedIssues('Fixes #12 and closes other/repo#99 and fixes #12', 'nicknisi', 'dad'), [
      { owner: 'nicknisi', repo: 'dad', number: 12 },
      { owner: 'other', repo: 'repo', number: 99 },
    ]);
    assert.equal(defaultStatePath({ XDG_STATE_HOME: '/tmp/xdg-state' }), '/tmp/xdg-state/dad/review-state.json');
    assert.equal(defaultCacheDir({ XDG_CACHE_HOME: '/tmp/xdg-cache' }), '/tmp/xdg-cache/dad');
  });

  it('fetches PR snapshots via ETag + SHA diff cache, guards inline lines, flips ranges, and mutates GraphQL thread resolution', async () => {
    let diffFetches = 0;
    const calls: Array<{ url: string; method: string; body?: string; etag?: string | null }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const accept = headers.get('accept') ?? '';
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, ...(body ? { body } : {}), etag: headers.get('if-none-match') });

      if (url.endsWith('/user')) {
        return new Response(JSON.stringify({ login: 'nicknisi' }), { status: 200 });
      }
      if (url.endsWith('/pulls/42') && accept === 'application/vnd.github.v3.diff') {
        diffFetches += 1;
        return new Response(SAMPLE_UNIFIED_DIFF, { status: 200 });
      }
      if (url.endsWith('/pulls/42')) {
        if (headers.get('if-none-match') === '"etag-v1"') {
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify({
            number: 42,
            title: 'Hash refresh tokens',
            body: 'Fixes #12',
            state: 'open',
            draft: false,
            merged: false,
            html_url: 'https://github.com/workos/dad/pull/42',
            user: { login: 'mira' },
            head: { ref: 'feat/auth', sha: 'abc1234567890' },
            base: { ref: 'main' },
            updated_at: '2026-12-24T10:00:00Z',
            additions: 6,
            deletions: 1,
            changed_files: 2,
          }),
          { status: 200, headers: { etag: '"etag-v1"' } },
        );
      }
      if (url.includes('/pulls/42/comments') && method === 'POST') {
        const parsed = JSON.parse(body ?? '{}') as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: 501,
            user: { login: 'nicknisi' },
            body: parsed['body'],
            created_at: '2026-12-24T10:05:00Z',
            updated_at: '2026-12-24T10:05:00Z',
            path: parsed['path'],
            line: parsed['line'],
            side: parsed['side'],
            start_line: parsed['start_line'] ?? null,
            start_side: parsed['start_side'] ?? null,
          }),
          { status: 201 },
        );
      }
      if (url.includes('/pulls/42/comments')) {
        return new Response(
          JSON.stringify([
            {
              id: 201,
              user: { login: 'nicknisi' },
              body: 'Check null branch',
              created_at: '2026-12-24T09:00:00Z',
              updated_at: '2026-12-24T09:00:00Z',
              path: 'src/auth.ts',
              line: 12,
              original_line: 12,
              side: 'RIGHT',
              start_line: null,
              original_start_line: null,
              start_side: null,
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes('/issues/42/comments')) return new Response('[]', { status: 200 });
      if (url.includes('/pulls/42/reviews')) return new Response('[]', { status: 200 });
      if (url.includes('/pulls/42/commits')) {
        return new Response(
          JSON.stringify([
            {
              sha: 'abc1234567890',
              author: { login: 'mira' },
              commit: { message: 'feat: hash tokens', committer: { date: '2026-12-24T08:00:00Z' } },
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes('/check-runs')) {
        return new Response(
          JSON.stringify({
            check_runs: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', details_url: null }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/graphql')) {
        if (body?.includes('resolveReviewThread')) {
          return new Response(
            JSON.stringify({ data: { resolveReviewThread: { thread: { id: 'PRRT_1', isResolved: true } } } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{ id: 'PRRT_1', isResolved: false, comments: { nodes: [{ databaseId: 201 }] } }],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/issues/42/timeline')) {
        return new Response(
          JSON.stringify([
            {
              event: 'head_ref_force_pushed',
              actor: { login: 'mira' },
              before_commit: { sha: '0000001' },
              after_commit: { sha: 'abc1234' },
              created_at: '2026-12-24T08:30:00Z',
            },
          ]),
          { status: 200 },
        );
      }
      if (url.endsWith('/issues/12')) {
        return new Response(
          JSON.stringify({ title: 'Stop storing plaintext tokens', state: 'open', body: 'Details' }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new GhGitHubSyncAdapter({
      token: 'tok-test',
      owner: 'workos',
      repo: 'dad',
      number: 42,
      fetch: mockFetch,
    });

    const snap1 = await adapter.fetchSnapshot();
    assert.equal(adapter.viewerLogin, 'nicknisi');
    assert.equal(snap1.files.length, 2);
    assert.equal(snap1.resolutionByCommentId.get(201), false);
    assert.equal(snap1.threadIdByCommentId?.get(201), 'PRRT_1');
    assert.equal(diffFetches, 1);

    // Second fetch sends ETag (304) and reuses SHA-cached diff without re-fetching it.
    await adapter.fetchSnapshot();
    assert.equal(diffFetches, 1);
    assert.ok(calls.some((c) => c.etag === '"etag-v1"'));

    // Multi-line range with reversed endpoints flips cleanly before POST.
    const posted = await adapter.postComment({
      path: 'src/auth.ts',
      line: 11,
      side: 'RIGHT',
      startLine: 13,
      startSide: 'RIGHT',
      commitId: snap1.pr.headSha,
      body: 'Wrap lookup + guard',
    });
    assert.equal(posted.startLine, 11);
    assert.equal(posted.line, 13);

    // Out-of-hunk line is rejected locally before hitting GitHub.
    await assert.rejects(
      () =>
        adapter.postComment({
          path: 'src/auth.ts',
          line: 999,
          side: 'RIGHT',
          commitId: snap1.pr.headSha,
          body: 'Invalid line',
        }),
      /not part of any diff hunk/,
    );

    await adapter.resolveThread('PRRT_1', true);
    assert.ok(calls.some((c) => c.url.endsWith('/graphql') && c.body?.includes('resolveReviewThread')));

    const extras = await adapter.fetchRecapExtras();
    assert.equal(extras.forcePushes.length, 1);
    assert.equal(extras.linkedIssues.length, 1);
    assert.equal(extras.linkedIssues[0]!.number, 12);

    assert.equal(await resolveGitHubToken({ env: { DIFFDAD_GITHUB_TOKEN: 'env-tok' } }), 'env-tok');
  });

  it('reads local git diffs via LocalGitSyncAdapter and supports interactive PR picker filtering/selection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dad-local-git-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
      writeFileSync(join(dir, 'app.ts'), 'export const a = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
      execFileSync('git', ['checkout', '-b', 'feat/demo'], { cwd: dir });
      writeFileSync(join(dir, 'app.ts'), 'export const a = 2;\nexport const b = 3;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'feat: bump a and add b'], { cwd: dir });

      const local = new LocalGitSyncAdapter({ cwd: dir, base: 'main' });
      const snap = await local.fetchSnapshot();
      assert.equal(snap.source, 'local');
      assert.equal(snap.pr.branch, 'feat/demo');
      assert.equal(snap.files.length, 1);
      assert.equal(snap.files[0]!.file, 'app.ts');
      await assert.rejects(() => local.postComment(), /read-only for GitHub writes/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const prs: OpenPrSummary[] = [
      {
        owner: 'workos',
        repo: 'dad',
        number: 10,
        title: 'First PR',
        author: 'alice',
        draft: false,
        updatedAt: '2026-12-24T10:00:00Z',
        url: 'https://github.com/workos/dad/pull/10',
        reason: 'review-requested',
      },
      {
        owner: 'workos',
        repo: 'dad',
        number: 20,
        title: 'Auth PKCE update',
        author: 'mira',
        draft: false,
        updatedAt: '2026-12-24T11:00:00Z',
        url: 'https://github.com/workos/dad/pull/20',
        reason: 'repo',
      },
    ];
    const h = createTestHarness(100, 24);
    const pending = pickPrInteractive(prs, { io: h.io });
    h.sendKey('/');
    h.sendKey('p');
    h.sendKey('k');
    h.sendKey('c');
    h.sendKey('e');
    h.sendKey('\r');
    h.sendKey('\r');
    const chosen = await pending;
    assert.equal(chosen.kind, 'pr');
    if (chosen.kind === 'pr') assert.equal(chosen.pr.number, 20);
  });
});

describe('A2: backends, LiveReviewEngine/LiveStoryEngine/LiveRecapEngine, local traces, and disk cache', () => {
  it('sanitizes GitHub tokens from subprocess env, parses pi JSONL, and runs Anthropic HTTP backend', async () => {
    const clean = sanitizedSubprocessEnv({
      PATH: '/usr/bin',
      GH_TOKEN: 'secret-1',
      GITHUB_TOKEN: 'secret-2',
      DIFFDAD_GITHUB_TOKEN: 'secret-3',
      ANTHROPIC_API_KEY: 'ok-key',
    });
    assert.equal(clean['GH_TOKEN'], undefined);
    assert.equal(clean['GITHUB_TOKEN'], undefined);
    assert.equal(clean['DIFFDAD_GITHUB_TOKEN'], undefined);
    assert.equal(clean['ANTHROPIC_API_KEY'], 'ok-key');

    const piOut = [
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', model: 'claude-sonnet', content: [{ type: 'text', text: '{"ok":true}' }] },
      }),
    ].join('\n');
    assert.deepEqual(parsePiJsonReply(piOut), { text: '{"ok":true}', model: 'claude-sonnet' });
    assert.deepEqual(extractJsonObject('```json\n{"a":1}\n```'), { a: 1 });

    assert.equal(resolveBackend('auto', { env: { ANTHROPIC_API_KEY: 'k' }, hasCommand: () => false }), 'anthropic');
    const doc = doctorBackends({ env: { OPENAI_API_KEY: 'k' }, hasCommand: () => false });
    assert.equal(doc.detected, 'openai');

    const host = createModelHost({
      backend: 'anthropic',
      runtime: {
        env: { ANTHROPIC_API_KEY: 'test-key' },
        fetch: async () =>
          new Response(
            JSON.stringify({ content: [{ type: 'text', text: '{"score":5}' }], model: 'claude-sonnet-4-6' }),
            {
              status: 200,
            },
          ),
      },
    });
    const reply = await host.complete({ prompt: 'hi' });
    assert.equal(reply.text, '{"score":5}');
  });

  it('runs the absorbed Greptile-grade 3-lens + verifier review core with tools, base-commit .greptile/rules.md & AGENTS.md, story, recap, local traces, and disk cache', async () => {
    const bundle = buildDemoFixture();
    let storyRecapCalls = 0;
    const seenLenses: string[] = [];
    const seenPrompts = new Map<string, string>();
    const seenToolsByLens = new Map<string, readonly string[]>();

    const reviewHost: ReviewCoreHost = {
      tools: ['read', 'grep', 'find'],
      async readBase(path) {
        if (path === '.greptile/rules.md') {
          return '- Always verify atomic token rotation on refresh.\n';
        }
        if (path === 'AGENTS.md') {
          return '# Repo rules\nNever store plaintext refresh tokens.\n';
        }
        return undefined;
      },
      async run(req) {
        seenLenses.push(req.lens);
        seenPrompts.set(req.lens, req.prompt);
        seenToolsByLens.set(req.lens, req.tools);
        if (req.lens === 'general') {
          return {
            text: JSON.stringify({
              findings: [
                {
                  priority: 'P0',
                  type: 'logic',
                  path: 'src/sessions/refresh.ts',
                  line: 26,
                  title: 'Non-atomic token mark',
                  why: 'Concurrent refresh can replay token before markUsed commits',
                  fix: 'Wrap markUsed and insertToken in one atomic CAS transaction',
                },
              ],
            }),
          };
        }
        if (req.lens === 'edge-cases') {
          return {
            text: JSON.stringify({
              findings: [
                {
                  priority: 'P1',
                  type: 'logic',
                  path: 'src/oauth/pkce.ts',
                  line: 14,
                  title: 'False positive nit',
                  why: 'Speculative issue without concrete trigger',
                  fix: 'N/A',
                },
              ],
            }),
          };
        }
        if (req.lens === 'integration') {
          return { text: JSON.stringify({ findings: [] }) };
        }
        if (req.lens === 'verify') {
          // Real secondlook RATINGS_SCHEMA: finding #1 confirmed blocker (high block/mention), finding #2 dropped false positive.
          return {
            text: JSON.stringify({
              findings: [
                {
                  n: 1,
                  block: 95,
                  mention: 98,
                  why: 'Confirmed race between markUsed and insertToken on concurrent refresh',
                },
                {
                  n: 2,
                  block: 5,
                  mention: 10,
                  why: 'False positive dropped after checking caller validation',
                },
              ],
            }),
          };
        }
        return { text: JSON.stringify({ findings: [] }) };
      },
    };

    const fakeHost: ModelHost = {
      backend: 'anthropic',
      model: 'test-model',
      async complete(req) {
        storyRecapCalls += 1;
        if (req.prompt.includes('Organize this PR diff')) {
          return {
            backend: 'anthropic',
            model: 'test-model',
            text: JSON.stringify({
              tldr: 'Adds refresh rotation and PKCE.',
              verdict: 'caution',
              chapters: [
                {
                  id: 'ch-1',
                  title: 'Refresh rotation',
                  brief: 'Hashes and rotates tokens.',
                  risk: 'high',
                  hunks: [{ file: 'src/sessions/refresh.ts', hunkIndex: 0, note: 'Check atomicity' }],
                },
              ],
            }),
          };
        }
        return {
          backend: 'anthropic',
          model: 'test-model',
          text: JSON.stringify({
            goal: 'Secure refresh tokens',
            stateOfPlay: { done: ['Hashed lookup'], wip: [], notStarted: [] },
            decisions: [],
            blockers: [],
            mentalModel: { coreFiles: ['src/sessions/refresh.ts'], touchpoints: [], sketch: 'token -> sha256' },
            howToHelp: [{ suggestion: 'Verify CAS', why: 'Prevents replay' }],
          }),
        };
      },
    };

    // Multi-agent local trace test with identity-rung filtering.
    const traceRoot = mkdtempSync(join(tmpdir(), 'dad-trace-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'dad-cache-'));
    try {
      const piDir = join(traceRoot, 'pi');
      mkdirSync(piDir, { recursive: true });
      writeFileSync(
        join(piDir, 'match.jsonl'),
        [
          JSON.stringify({
            type: 'session',
            id: 'pi-412',
            gitBranch: 'feat/refresh-rotation',
            cwd: '/tmp/authkit-node',
            timestamp: '2026-12-24T10:00:00Z',
          }),
          JSON.stringify({
            role: 'user',
            content: 'Implement rotating refresh tokens with SHA-256 hashing',
            timestamp: '2026-12-24T10:01:00Z',
          }),
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(piDir, 'unrelated.jsonl'),
        [
          JSON.stringify({
            type: 'session',
            id: 'pi-other',
            gitBranch: 'feat/unrelated',
            cwd: '/tmp/other-repo',
            timestamp: '2026-12-24T12:00:00Z',
          }),
          JSON.stringify({ role: 'user', content: 'SECRET UNRELATED PROMPT', timestamp: '2026-12-24T12:01:00Z' }),
        ].join('\n'),
        'utf8',
      );

      const traces = await findLocalTraces({
        branch: 'feat/refresh-rotation',
        repoDirHints: ['authkit-node'],
        changedFiles: ['src/sessions/refresh.ts'],
        roots: [{ agent: 'pi', dir: piDir }],
      });
      assert.equal(traces.length, 1);
      assert.equal(traces[0]!.agent, 'pi');
      assert.equal(traces[0]!.userPrompts[0]!.verified, true);
      assert.match(traces[0]!.userPrompts[0]!.text, /rotating refresh tokens/);

      const cache = new ReviewDiskCache(cacheDir);
      const engines = withDiskCache({
        cache,
        modelKey: 'anthropic:test-model',
        reviewEngine: new LiveReviewEngine({ reviewHost }),
        storyEngine: new LiveStoryEngine({ host: fakeHost }),
        recapEngine: new LiveRecapEngine({ host: fakeHost, traceRoots: [{ agent: 'pi', dir: piDir }] }),
      });

      const rev1 = await engines.reviewEngine.runReview(bundle.snapshot);
      // Must have run ALL 3 specialist lenses + independent verifier with read/grep/find codebase tools!
      assert.ok(seenLenses.includes('general'), 'general lens ran');
      assert.ok(seenLenses.includes('edge-cases'), 'edge-cases specialist lens ran');
      assert.ok(seenLenses.includes('integration'), 'integration specialist lens ran');
      assert.ok(seenLenses.includes('verify'), 'second-look verifier ran');
      assert.match(seenPrompts.get('general') ?? '', /Always verify atomic token rotation/);
      assert.match(seenPrompts.get('general') ?? '', /Never store plaintext refresh tokens/);
      assert.deepEqual(seenToolsByLens.get('general'), ['read', 'grep', 'find']);
      assert.ok(rev1.sources.includes('.greptile/rules.md'), 'base-commit .greptile/rules.md recorded in sources');
      assert.ok(rev1.sources.includes('AGENTS.md'), 'base-commit AGENTS.md recorded in sources');
      assert.ok(rev1.sources.includes('tools:read,grep,find'));

      assert.equal(rev1.findings.length, 1, 'false positive dropped by real secondlook settle()');
      assert.equal(rev1.findings[0]!.priority, 'P0');
      assert.match(rev1.findings[0]!.check ?? '', /Confirmed race/);
      assert.equal(rev1.score, 3, 'Greptile-calibrated score: 5 - (1 P0 * 2) = 3');
      assert.equal(
        seenLenses.filter((l) => l === 'verify').length,
        2,
        'non-quick mode runs two independent second-look verification readings',
      );

      const story1 = await engines.storyEngine.generateStory(bundle.snapshot, rev1);
      assert.equal(story1.chapters.length, 1);
      assert.equal(story1.chapters[0]!.hunks[0]!.note, 'Check atomicity');

      const recap1 = await engines.recapEngine.generateRecap(bundle.snapshot);
      assert.equal(recap1.recap.goal, 'Secure refresh tokens');
      assert.equal(recap1.traces.length, 1);

      const reviewCallsAfterCold = seenLenses.length;
      const storyCallsAfterCold = storyRecapCalls;
      // Second run hits disk cache with zero new model calls.
      const rev2 = await engines.reviewEngine.runReview(bundle.snapshot);
      await engines.storyEngine.generateStory(bundle.snapshot, rev2);
      await engines.recapEngine.generateRecap(bundle.snapshot);
      assert.equal(seenLenses.length, reviewCallsAfterCold);
      assert.equal(storyRecapCalls, storyCallsAfterCold);

      // Mutating PR title invalidates metaHash cleanly.
      const renamedSnapshot = {
        ...bundle.snapshot,
        pr: { ...bundle.snapshot.pr, title: 'Renamed PR title' },
      };
      await engines.storyEngine.generateStory(renamedSnapshot, rev2);
      assert.equal(storyRecapCalls, storyCallsAfterCold + 1);

      // Cross-repo guard: when reviewing a remote PR whose repo doesn't match cwd, local disk tools are disabled.
      let sawToolsWhenBlocked: unknown = 'unset';
      const crossRepoEngine = new LiveReviewEngine({
        backend: 'anthropic',
        quick: true,
        allowLocalTools: false,
        runtime: {
          env: { ANTHROPIC_API_KEY: 'test-key' },
          fetch: async (_url, init) => {
            const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { tools?: unknown };
            sawToolsWhenBlocked = parsedBody.tools;
            return new Response(
              JSON.stringify({
                content: [{ type: 'text', text: '{"findings":[]}' }],
                stop_reason: 'end_turn',
                model: 'claude-sonnet-4-6',
              }),
              { status: 200 },
            );
          },
        },
      });
      const crossRes = await crossRepoEngine.runReview(bundle.snapshot);
      assert.equal(sawToolsWhenBlocked, undefined, 'must not expose local repo tools when reviewing a different repo');
      assert.ok(crossRes.sources.includes('diff-only'));
    } finally {
      rmSync(traceRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

describe('A3: TUI diff line cursor, multi-line range comment, $EDITOR handoff, GraphQL resolve, All Files, and Ctrl+E conflict', () => {
  it('supports line cursor + V range comment, $EDITOR suspend, confirmed GraphQL thread resolve, All Files toggle, and Ctrl+E demo conflict', async () => {
    const bundle = buildDemoFixture();
    const gh = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const harness = createTestHarness(120, 38);

    const session = await startDadTui({
      io: harness.io,
      github: gh,
      reviewEngine: engines.reviewEngine,
      storyEngine: engines.storyEngine,
      recapEngine: engines.recapEngine,
      demoMode: true,
      openEditor: async (initial) => `${initial} [edited in $EDITOR]`.trim(),
    });

    // 1. Toggle All Files view (`F`) and back to Chapters (`F`).
    harness.sendKey('F');
    assert.match(stripAnsi(session.getLastFrame().join('\n')), /All Files \(/);
    harness.sendKey('F');
    assert.match(stripAnsi(session.getLastFrame().join('\n')), /Chapters \(/);

    // 2. Step line cursor (`]`, `]`), start visual range (`V`), extend (`]`, `]`), open comment (`c`),
    //    hand off to $EDITOR (`Ctrl+G`), confirm (`Enter` -> `y`).
    harness.sendKey(']');
    harness.sendKey(']');
    harness.sendKey('V');
    harness.sendKey(']');
    harness.sendKey(']');
    harness.sendKey('c');
    harness.sendKey('\u0007'); // Ctrl+G -> $EDITOR via io.suspend()
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(harness.suspendCount, 1);
    harness.sendKey('\r');
    harness.sendKey('y');
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(gh.postedComments.length, 1);
    assert.ok(gh.postedComments[0]!.startLine !== undefined, 'multi-line comment captured startLine');
    assert.notEqual(gh.postedComments[0]!.startLine, gh.postedComments[0]!.line);
    assert.match(gh.postedComments[0]!.body, /\[edited in \$EDITOR\]/);

    // 3. Confirmed GraphQL thread resolve (`x` -> `n` cancels with 0 mutations; `x` -> `y` resolves).
    harness.sendKey('x');
    assert.match(stripAnsi(session.getLastFrame().join('\n')), /Resolve GitHub Thread/);
    harness.sendKey('n');
    assert.equal(gh.resolvedThreadMutations.length, 0);

    harness.sendKey('x');
    harness.sendKey('y');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(gh.resolvedThreadMutations.length, 1);
    assert.equal(gh.resolvedThreadMutations[0]!.resolve, true);

    // 4. Demo mid-reply live conflict (`r` -> type draft -> `Ctrl+E` -> draft preserved + conflict shown).
    harness.sendKey('r');
    harness.sendKey('M');
    harness.sendKey('y');
    harness.sendKey(' ');
    harness.sendKey('d');
    harness.sendKey('r');
    harness.sendKey('a');
    harness.sendKey('f');
    harness.sendKey('t');
    harness.sendKey('\u0005'); // Ctrl+E
    const frameText = stripAnsi(session.getLastFrame().join('\n'));
    assert.match(frameText, /Live reply conflict:/);
    assert.match(frameText, /> My draft_/);

    harness.sendKey('\u001b');
    harness.sendKey('q');
    await session.done;
  });
});

describe('A4: CLI modes, Pi extension, GitHub Action security guard, and compiled dist/bin.js', () => {
  it('supports dad doctor, --json, --min-score exit code, Pi extension commands/tool, action.sh bun ban, and compiled dist/bin.js', async () => {
    let out = '';
    const docCode = await runCli(['doctor', '--no-color'], {
      stdout: (c) => {
        out += c;
      },
      stderr: () => {},
      isTTY: false,
      env: { DIFFDAD_GITHUB_TOKEN: 'tok', ANTHROPIC_API_KEY: 'key' },
    });
    assert.equal(docCode, 0);
    assert.match(out, /dad doctor/);
    assert.match(out, /authenticated/);

    let jsonOut = '';
    const minScoreCode = await runCli(['demo', '--json', '--min-score', '4'], {
      stdout: (c) => {
        jsonOut += c;
      },
      stderr: () => {},
      isTTY: false,
      env: {},
    });
    assert.equal(minScoreCode, 1, 'demo score 2/5 must fail --min-score 4');
    const parsedJson = JSON.parse(jsonOut) as { review: { score: number }; story: { chapters: unknown[] } };
    assert.equal(parsedJson.review.score, 2);
    assert.equal(parsedJson.story.chapters.length, 4);

    // Pi extension registers /dad, /review, /story, /recap and dad_review tool.
    const commands = new Map<
      string,
      { handler: (args: string, ctx: { ui?: { notify: (m: string) => void } }) => Promise<void> | void }
    >();
    const toolHolder: {
      exec?: (
        id: string,
        params: Record<string, unknown>,
      ) => Promise<{ readonly content: readonly { readonly text: string }[] }>;
    } = {};
    const fakePi: PiExtensionAPI = {
      registerCommand(name, spec) {
        commands.set(name, spec);
      },
      registerTool(spec) {
        toolHolder.exec = (id, params) => spec.execute(id, params);
      },
    };
    registerDadExtension(fakePi);
    assert.deepEqual([...commands.keys()].sort(), ['dad', 'recap', 'review', 'story']);
    assert.ok(toolHolder.exec);
    const toolRes = await toolHolder.exec('call-1', { target: 'demo', section: 'findings' });
    assert.match(toolRes.content[0]!.text, /Non-atomic check-then-mark/);

    // action.sh rejects bun/npx overrides with exit code 2 (pure Node security contract).
    assert.throws(
      () => {
        execFileSync('bash', [join(pkgRoot, 'action.sh')], {
          env: {
            ...process.env,
            PR: '1',
            GITHUB_REPOSITORY: 'workos/dad',
            COMMAND: 'bun /tmp/malicious.ts',
          },
          stdio: 'pipe',
        });
      },
      (err: unknown) => (err as { status?: number }).status === 2,
    );

    // Compiled dist/bin.js runs directly in Node without native TS flags.
    const distOut = execFileSync(process.execPath, [join(pkgRoot, 'dist', 'bin.js'), 'demo', '--json', '--no-color'], {
      encoding: 'utf8',
    });
    const distJson = JSON.parse(distOut) as { pr: { number: number }; review: { score: number } };
    assert.equal(distJson.pr.number, 412);
    assert.equal(distJson.review.score, 2);
  });

  it('runs HeuristicReviewEngine + HeuristicStoryEngine with zero LLM calls', async () => {
    const bundle = buildDemoFixture();
    const rev = await new HeuristicReviewEngine().runReview(bundle.snapshot);
    assert.equal(rev.score, 5);
    assert.equal(rev.impact.band, 'high');
    const story = await new HeuristicStoryEngine().generateStory(bundle.snapshot, rev);
    assert.ok(story.chapters.length >= 2);
    assert.ok(story.chapters.some((c) => c.suppress === true));
  });
});

describe('Loading screen: immediate frame 0, live ProgressEvents, instant q cancel, and [r] retry', () => {
  it('paints loading screen before fetch/review settle, streams stage progress, supports q cancel, and retries on error', async () => {
    const bundle = buildDemoFixture();
    const demoEngines = createDemoEngines(bundle);

    // 1. Immediate frame 0 + streamed review-engine stages + clean handoff
    let releaseReview!: () => void;
    const reviewGate = new Promise<void>((r) => {
      releaseReview = r;
    });
    const loadingFrames: string[] = [];
    const harness1 = createTestHarness(120, 38);
    const startPromise = startDadTui({
      io: harness1.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      reviewEngine: {
        async runReview(snap, onProgress) {
          onProgress?.({ stage: 'review', label: 'reviewing 3 files across 3 lenses', state: 'start' });
          await reviewGate;
          onProgress?.({ stage: 'verify', label: 'checking 2 findings (second look)', state: 'start' });
          onProgress?.({ stage: 'verify', label: 'verified 2 findings', state: 'done' });
          return demoEngines.reviewEngine.runReview(snap);
        },
      },
      storyEngine: demoEngines.storyEngine,
      recapEngine: demoEngines.recapEngine,
      targetLabel: 'workos/authkit-node#412',
      targetTitle: bundle.snapshot.pr.title,
      backendNote: 'pi (claude-sonnet-4-6)',
      returnToDashboard: true,
      onLoadingFrame: (lines) => {
        loadingFrames.push(stripAnsi(lines.join('\n')));
      },
    });

    try {
      // Wait a tick so fetchSnapshot completes and reviewGate is suspended mid-review.
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(loadingFrames.length >= 2, 'must render loading frames before review resolves');
      const midLoading = loadingFrames[loadingFrames.length - 1]!;
      assert.match(midLoading, /Reading PR/);
      assert.match(midLoading, /workos\/authkit-node#412/);
      assert.match(midLoading, /pi \(claude-sonnet-4-6\)/);
      assert.match(midLoading, /reviewing 3 files across 3 lenses/);
      assert.match(midLoading, /q\/Esc cancel/);
    } finally {
      releaseReview();
    }
    const session1 = await startPromise;
    assert.match(loadingFrames.join('\n'), /verified 2 findings/);
    assert.match(stripAnsi(session1.getLastFrame().join('\n')), /Overview/);
    session1.close();
    await session1.done;

    // 2. Instant q cancellation mid-flight during a never-resolving LLM review -> exitReason: 'back'
    const harness2 = createTestHarness(120, 38);
    const cancelFrames: string[] = [];
    const cancelSessionPromise = startDadTui({
      io: harness2.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      reviewEngine: {
        runReview: () => new Promise(() => {}),
      },
      storyEngine: demoEngines.storyEngine,
      recapEngine: demoEngines.recapEngine,
      targetLabel: 'acme/authkit#412',
      returnToDashboard: true,
      onLoadingFrame: (lines) => {
        cancelFrames.push(stripAnsi(lines.join('\n')));
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(cancelFrames.length >= 1);
    harness2.sendKey('q');
    const cancelledSession = await cancelSessionPromise;
    const cancelOutcome = await cancelledSession.done;
    assert.equal(cancelOutcome.exitReason, 'back');

    // 3. Error recovery: attempt 1 fails -> Load Failed screen -> pressing `r` retries and succeeds
    let attempts = 0;
    const harness3 = createTestHarness(120, 38);
    const errFrames: string[] = [];
    const retryPromise = startDadTui({
      io: harness3.io,
      github: {
        viewerLogin: 'nicknisi',
        async fetchSnapshot() {
          attempts += 1;
          if (attempts === 1) throw new Error('GitHub API 502 Bad Gateway');
          return bundle.snapshot;
        },
        postComment: async () => {
          throw new Error('unused');
        },
        submitReview: async () => {
          throw new Error('unused');
        },
      },
      reviewEngine: demoEngines.reviewEngine,
      storyEngine: demoEngines.storyEngine,
      recapEngine: demoEngines.recapEngine,
      targetLabel: 'acme/authkit#412',
      returnToDashboard: true,
      onLoadingFrame: (lines) => {
        errFrames.push(stripAnsi(lines.join('\n')));
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const failedFrame = errFrames[errFrames.length - 1] ?? '';
    assert.match(failedFrame, /Load Failed/);
    assert.match(failedFrame, /GitHub API 502 Bad Gateway/);
    assert.match(failedFrame, /Press r to retry/);
    harness3.sendKey('r');
    const recoveredSession = await retryPromise;
    assert.equal(attempts, 2);
    assert.match(stripAnsi(recoveredSession.getLastFrame().join('\n')), /Overview/);
    recoveredSession.close();
    await recoveredSession.done;
  });

  it('defaults pi thinking to medium for review and low for story/recap while honoring explicit overrides', async () => {
    const bundle = buildDemoFixture();
    const spawnedArgs: string[][] = [];
    const makePiStdout = (json: unknown): string =>
      `${JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          provider: 'test',
          model: 'fast-model',
          content: [{ type: 'text', text: JSON.stringify(json) }],
        },
      })}\n`;

    const runtime = {
      hasCommand: () => true,
      spawn: async (_cmd: 'pi' | 'claude' | 'codex', args: readonly string[]) => {
        spawnedArgs.push([...args]);
        return { stdout: makePiStdout({ findings: [] }), stderr: '', code: 0 };
      },
    };

    const reviewEngine = new LiveReviewEngine({ backend: 'pi', quick: true, allowLocalTools: false, runtime });
    await reviewEngine.runReview(bundle.snapshot);
    assert.ok(spawnedArgs.length >= 1);
    const reviewIdx = spawnedArgs[0]!.indexOf('--thinking');
    assert.equal(spawnedArgs[0]![reviewIdx + 1], DEFAULT_REVIEW_THINKING);

    const explicitReviewEngine = new LiveReviewEngine({
      backend: 'pi',
      thinking: 'high',
      quick: true,
      allowLocalTools: false,
      runtime,
    });
    spawnedArgs.length = 0;
    await explicitReviewEngine.runReview(bundle.snapshot);
    assert.equal(spawnedArgs[0]![spawnedArgs[0]!.indexOf('--thinking') + 1], 'high');

    // Story + Recap default to low when host has no explicit thinking, and honor explicit thinking when set.
    const hostCalls: (string | undefined)[] = [];
    const storyRecapRuntime = {
      hasCommand: () => true,
      spawn: async (_cmd: 'pi' | 'claude' | 'codex', args: readonly string[]) => {
        const idx = args.indexOf('--thinking');
        hostCalls.push(idx >= 0 ? args[idx + 1] : undefined);
        return { stdout: makePiStdout({ goal: 'Test recap', tldr: 'Test', chapters: [] }), stderr: '', code: 0 };
      },
    };
    const defaultHost = createModelHost({ backend: 'pi', runtime: storyRecapRuntime });
    const rev = await new HeuristicReviewEngine().runReview(bundle.snapshot);
    await new LiveStoryEngine({ host: defaultHost }).generateStory(bundle.snapshot, rev);
    await new LiveRecapEngine({ host: defaultHost, traceRoots: [] }).generateRecap(bundle.snapshot);
    assert.deepEqual(hostCalls, [DEFAULT_SUMMARY_THINKING, DEFAULT_SUMMARY_THINKING]);

    hostCalls.length = 0;
    const explicitHost = createModelHost({ backend: 'pi', thinking: 'high', runtime: storyRecapRuntime });
    await new LiveRecapEngine({ host: explicitHost, traceRoots: [] }).generateRecap(bundle.snapshot);
    assert.deepEqual(hostCalls, ['high']);
  });

  it('keeps Recap generation inline and non-blocking (tab switch + Esc abort) and never duplicates hero Dad art', async () => {
    const bundle = buildDemoFixture();
    const demoEngines = createDemoEngines(bundle);
    let recapCalls = 0;
    let lastSignal: AbortSignal | undefined;
    let resolveRecap!: (value: Awaited<ReturnType<typeof demoEngines.recapEngine.generateRecap>>) => void;

    const harness = createTestHarness(120, 38);
    const session = await startDadTui({
      io: harness.io,
      github: new FakeGitHubSyncAdapter(bundle.snapshot),
      reviewEngine: demoEngines.reviewEngine,
      storyEngine: demoEngines.storyEngine,
      recapEngine: {
        generateRecap: (_snap, opts) => {
          recapCalls += 1;
          lastSignal = opts?.signal;
          return new Promise((resolve) => {
            resolveRecap = resolve;
          });
        },
      },
    });

    try {
      // Trigger on-demand Recap on tab 3 while staying in browsing mode.
      harness.sendKey('3');
      const recapFrame = stripAnsi(session.getLastFrame().join('\n'));
      assert.equal(session.getModel().mode.kind, 'browsing', 'Recap generation must not lock TUI in loading modal');
      assert.equal(session.getModel().recapLoading, true);
      assert.match(recapFrame, /Generating PR Recap\.\.\./);
      assert.match(recapFrame, /Esc cancel · 1\/2 switch tabs/);
      assert.equal(recapFrame.includes('Working on it...'), false, 'must not render blocking Working on it... modal');
      // Hero pixel art has 10 rows of half-blocks in header only (never duplicated into a second 10-row portrait below).
      const pixelRows = session.getLastFrame().filter((line) => line.includes('▀')).length;
      assert.equal(pixelRows, 10, 'must render only the single header hero Dad portrait, never a duplicate');

      // User can switch freely to tabs 1 and 2 while Recap runs in the background.
      harness.sendKey('1');
      assert.equal(session.getModel().activeTab, 'overview');
      assert.match(stripAnsi(session.getLastFrame().join('\n')), /3 Recap…/);
      harness.sendKey('2');
      assert.equal(session.getModel().activeTab, 'findings');

      // Returning to tab 3 does not duplicate the in-flight Recap request.
      harness.sendKey('3');
      assert.equal(recapCalls, 1);

      // Pressing Esc on Recap cancels the in-flight request via AbortSignal.
      harness.sendKey('\u001b');
      assert.equal(lastSignal?.aborted, true, 'Esc must abort the Recap AbortSignal');
      assert.equal(session.getModel().recapLoading, false);
      assert.match(stripAnsi(session.getLastFrame().join('\n')), /Canceled PR Recap generation\./);

      // Late resolution of the cancelled promise must not clobber recap state.
      resolveRecap(await demoEngines.recapEngine.generateRecap(bundle.snapshot));
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(session.getModel().recap, null);

      // Also verify modal loading/celebration frames omit duplicate hero art when header already has pixel art.
      const baseModel = session.getModel();
      const loadingModalLines = renderFrame({
        ...baseModel,
        mode: { kind: 'loading', label: 'Working...', tick: 0 },
        style: createStyleKit({ color: true, truecolor: true, ascii: false, accentId: 'dadcore' }),
      });
      assert.equal(
        loadingModalLines.filter((line) => line.includes('▀')).length,
        10,
        'loading modal must not duplicate hero Dad pixel art when header already shows it',
      );
      const celebrationModalLines = renderFrame({
        ...baseModel,
        mode: { kind: 'celebration', message: 'Approved', detail: 'Nice work' },
        style: createStyleKit({ color: true, truecolor: true, ascii: false, accentId: 'dadcore' }),
      });
      assert.equal(
        celebrationModalLines.filter((line) => line.includes('▀')).length,
        10,
        'celebration modal must not duplicate hero Dad pixel art when header already shows it',
      );
    } finally {
      session.close();
      await session.done;
    }
  });
});
