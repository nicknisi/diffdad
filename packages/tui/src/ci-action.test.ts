import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatPrCommentMarkdown,
  loadPriorCoreResult,
  postInlineFromState,
  saveCoreResultAtomic,
  scoreCodeRabbitThreads,
} from './ci-publish.ts';
import { runCli } from './cli.ts';
import type { Result as ReviewCoreResult } from './review-engine/types.ts';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

const SAMPLE_DIFF = `diff --git a/src/auth.ts b/src/auth.ts
index 1111111..2222222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,3 +10,5 @@ export function rotate(tok: string) {
   const h = hash(tok);
+  markUsed(h);
+  return insertNew(h);
 }
`;

const SAMPLE_RESULT: ReviewCoreResult = {
  version: 1,
  head: '1111111111111111111111111111111111111111',
  score: 3,
  findings: [
    {
      id: 'aaaa1111bbbb',
      priority: 'P0',
      type: 'logic',
      path: 'src/auth.ts',
      line: 11,
      title: 'Non-atomic rotation',
      why: 'Concurrent callers can double-spend the token',
      fix: 'Use atomic CAS',
      lens: 'general',
      check: 'Confirmed race on concurrent refresh',
    },
    {
      id: 'cccc2222dddd',
      priority: 'P1',
      type: 'logic',
      path: 'src/auth.ts',
      line: 12,
      title: 'Already posted finding',
      why: 'Duplicate check',
      lens: 'edge-cases',
    },
    {
      id: 'eeee3333ffff',
      priority: 'P2',
      type: 'logic',
      path: 'src/other.ts',
      line: 99,
      title: 'Out-of-hunk finding',
      why: 'Not inside diff hunk so goes into summary body',
      lens: 'integration',
    },
  ],
  dropped: [],
  coverage: { files: 1, reviewed: 1, cached: 0, failed: [] },
  files: [{ path: 'src/auth.ts', lines: '11,12' }],
  tools: ['read', 'grep', 'find'],
  impact: {
    level: 4,
    band: 'high',
    by: 'signals',
    reasons: [{ signal: 'auth', detail: 'src/auth.ts', from: 'signals' }],
  },
  sources: ['.greptile/rules.md'],
  usage: { ms: 120, runs: 4, tokens: 1200, usd: 0.02 },
};

describe('CI Action core: Markdown comments, state persistence, inline dedup, and CodeRabbit threads', () => {
  it('formats Markdown PR comments with Confidence Score + TL;DR + walkthrough and round-trips atomic state JSON', async () => {
    const md = formatPrCommentMarkdown(SAMPLE_RESULT, {
      prTitle: 'Rotate tokens',
      tldr: 'Adds refresh token rotation but needs atomic CAS.',
      verdict: 'risky',
      chapters: [
        {
          id: 'ch-1',
          key: 'k1',
          title: 'Token rotation',
          brief: 'Hashes and rotates tokens.',
          risk: 'high',
          hunks: [],
        },
      ],
      narratedSha: SAMPLE_RESULT.head,
      droppedRefs: [],
    });
    assert.match(md, /^## Confidence Score: 3\/5/m);
    assert.match(md, /\*\*TL;DR \(RISKY\):\*\* Adds refresh token rotation/);
    assert.match(md, /PR Walkthrough/);
    assert.match(md, /Non-atomic rotation/);

    const dir = mkdtempSync(join(tmpdir(), 'dad-state-'));
    try {
      const stateFile = join(dir, 'pr-42.json');
      await saveCoreResultAtomic(stateFile, SAMPLE_RESULT);
      const loaded = await loadPriorCoreResult(stateFile);
      assert.equal(loaded?.head, SAMPLE_RESULT.head);
      assert.equal(loaded?.score, 3);
      assert.equal(loaded?.findings.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('posts deduplicated inline comments (skipping existing dad/secondlook open markers and folding out-of-hunk findings into summary)', async () => {
    let postedBody: Record<string, unknown> | null = null;
    const mockFetch: typeof globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/graphql')) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        isResolved: false,
                        comments: { nodes: [{ body: '<!-- secondlook:cccc2222dddd --> already open' }] },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/pulls/42/reviews')) {
        postedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ html_url: 'https://github.com/workos/dad/pull/42#pullrequestreview-1' }), {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    };

    const outcome = await postInlineFromState({
      token: 'tok',
      pr: { owner: 'workos', repo: 'dad', number: 42 },
      result: SAMPLE_RESULT,
      rawDiff: SAMPLE_DIFF,
      fetch: mockFetch,
    });
    assert.equal(outcome.posted, 1, 'posts only non-duplicate in-hunk finding');
    assert.equal(outcome.skipped, 1, 'skips finding already open under legacy secondlook marker');
    assert.equal(outcome.fallback, 1, 'folds out-of-hunk finding into review summary body');
    assert.ok(postedBody);
    const comments = (postedBody as Record<string, unknown>)['comments'] as Array<{ body: string; line: number }>;
    assert.equal(comments.length, 1);
    assert.equal(comments[0]!.line, 11);
    assert.match(comments[0]!.body, /<!-- dad:aaaa1111bbbb -->/);
    assert.match(String((postedBody as Record<string, unknown>)['body']), /Out-of-hunk finding/);
  });

  it('scores CodeRabbit threads with zero LLM calls via `dad threads --pr ... --comment`', async () => {
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            repository: {
              nameWithOwner: 'workos/dad',
              pullRequest: {
                headRefOid: '2222222222222222222222222222222222222222',
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            nodes: [
                              {
                                name: 'CodeRabbit',
                                status: 'COMPLETED',
                                conclusion: 'SUCCESS',
                                title: 'Review completed',
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      isResolved: false,
                      path: 'src/auth.ts',
                      line: 11,
                      comments: {
                        nodes: [
                          {
                            author: { login: 'coderabbitai' },
                            body: '_⚠️ Potential issue_ | _🟠 Major_\n\n**Missing null check**\n\nCan dereference undefined.',
                            url: 'https://github.com/workos/dad/pull/42#discussion_r1',
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
        { status: 200 },
      );

    const scored = await scoreCodeRabbitThreads({
      token: 'tok',
      pr: { owner: 'workos', repo: 'dad', number: 42 },
      fetch: mockFetch,
    });
    assert.equal(scored.head, '2222222222222222222222222222222222222222');
    assert.equal(scored.findings.length, 1);
    assert.equal(scored.findings[0]!.priority, 'P1');
    assert.equal(scored.score, 4);

    let out = '';
    const exit = await runCli(['threads', '--pr', 'workos/dad#42', '--comment', '--min-score', '5'], {
      stdout: (c) => {
        out += c;
      },
      stderr: () => {},
      isTTY: false,
      env: { GH_TOKEN: 'tok' },
      fetch: mockFetch,
    });
    assert.equal(exit, 1, 'score 4 fails --min-score 5');
    assert.match(out, /## Confidence Score: 4\/5/);
    assert.match(out, /Last reviewed commit: 2222222222222222222222222222222222222222/);
  });
});

describe('Hardened root action.sh end-to-end execution (worktree isolation, token stripping, bot guard, stale-head refusal)', () => {
  it('runs detached worktree review with GH_TOKEN stripped, updates only github-actions[bot] sticky comment, caches state, and refuses stale PR_HEAD', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dad-action-e2e-'));
    try {
      const repoDir = join(dir, 'repo');
      const binDir = join(dir, 'bin');
      const stateDir = join(dir, 'state');
      const ghLog = join(dir, 'gh.log');
      const tokenLeakLog = join(dir, 'token-check.log');
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });

      // Set up real local git repo with base + head commits.
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.email', 'ci@example.com'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'CI'], { cwd: repoDir });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoDir });
      writeFileSync(join(repoDir, 'app.ts'), 'export const x = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repoDir });
      execFileSync('git', ['commit', '-m', 'base'], { cwd: repoDir });
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

      writeFileSync(join(repoDir, 'app.ts'), 'export const x = 2;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repoDir });
      execFileSync('git', ['commit', '-m', 'pr head'], { cwd: repoDir });
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

      // Wrapper executable that asserts GH_TOKEN/GITHUB_TOKEN/DIFFDAD_GITHUB_TOKEN are UNSET during review,
      // then delegates to the real compiled dist/bin.js!
      const launcherSpy = join(binDir, 'dad-spy');
      const distBin = join(pkgRoot, 'dist', 'bin.js');
      writeFileSync(
        launcherSpy,
        `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" != "post" ]; then
  echo "GH=\${GH_TOKEN:-unset} GITHUB=\${GITHUB_TOKEN:-unset} DIFFDAD=\${DIFFDAD_GITHUB_TOKEN:-unset} CWD=$PWD" >> "${tokenLeakLog}"
fi
exec "${process.execPath}" "${distBin}" "$@"
`,
        'utf8',
      );
      chmodSync(launcherSpy, 0o755);

      // Stub `gh` CLI recording API writes and returning an attacker comment + real bot comment.
      const ghStub = join(binDir, 'gh');
      writeFileSync(
        ghStub,
        `#!/usr/bin/env bash
set -euo pipefail
echo "GH_CALL: $*" >> "${ghLog}"
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  echo '{"headRefOid":"'"\${STUB_LIVE_HEAD:-${headSha}}"'","baseRefOid":"${baseSha}"}'
  exit 0
fi
if [ "$1" = "api" ] && [[ "$2" == *"/issues/"*"/comments" ]] && [ "\${3:-}" = "--paginate" ]; then
  # Return both an untrusted user comment with the marker (id 111) and a real bot comment (id 222).
  # jq inside gh is simulated by piping through real jq using the --jq arg.
  jq_expr=""
  for ((i=1; i<=$#; i++)); do
    arg="\${!i}"
    if [ "$arg" = "--jq" ]; then
      next=$((i+1))
      jq_expr="\${!next}"
    fi
  done
  printf '%s' '[{"id":111,"user":{"login":"evil-user"},"body":"<!-- dad-review -->\\nhijack"},{"id":222,"user":{"login":"github-actions[bot]"},"body":"<!-- dad-review -->\\nold"}]' | jq -r "$jq_expr"
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "-X" ] && [ "$3" = "PATCH" ]; then
  echo '{"id":222}'
  exit 0
fi
echo '{}'
`,
        'utf8',
      );
      chmodSync(ghStub, 0o755);

      const actionPath = join(repoRoot, 'action.sh');
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
        GH_TOKEN: 'super-secret-gh-token',
        GITHUB_TOKEN: 'super-secret-github-token',
        DIFFDAD_GITHUB_TOKEN: 'super-secret-diffdad-token',
        GITHUB_REPOSITORY: 'workos/dad',
        PR: '42',
        BASE: baseSha,
        PR_HEAD: headSha,
        NO_AI: 'true',
        POST: 'summary',
        COMMAND: launcherSpy,
        STATE_DIR: stateDir,
      };

      // 1. Happy path: detached worktree + token-free review + PATCHes bot comment #222 (NOT evil-user #111!) + caches state.
      execFileSync('bash', [actionPath], { cwd: repoDir, env: baseEnv, stdio: 'pipe' });

      const tokenLine = readFileSync(tokenLeakLog, 'utf8').trim();
      assert.match(tokenLine, /GH=unset GITHUB=unset DIFFDAD=unset/, 'review must run with all GitHub tokens unset');
      assert.notEqual(
        tokenLine.includes(`CWD=${repoDir}`),
        true,
        'review must run inside detached worktree, not main checkout',
      );

      const ghCalls = readFileSync(ghLog, 'utf8');
      assert.match(
        ghCalls,
        /PATCH repos\/workos\/dad\/issues\/comments\/222/,
        'must patch only github-actions[bot] comment #222',
      );
      assert.equal(ghCalls.includes('comments/111'), false, 'must never patch untrusted commenter #111');

      const cachedState = join(stateDir, 'workos', 'dad', 'pr-42.json');
      assert.equal(existsSync(cachedState), true, 'incremental state file saved atomically');
      const parsedCache = JSON.parse(readFileSync(cachedState, 'utf8')) as { head: string; score: number };
      assert.equal(parsedCache.head, headSha);
      assert.equal(parsedCache.score, 5);

      // Detached worktree must be cleaned up by trap.
      const worktreeList = execFileSync('git', ['worktree', 'list'], { cwd: repoDir, encoding: 'utf8' });
      assert.equal(worktreeList.trim().split('\n').length, 1, 'detached worktree cleaned up on exit');

      // 2. Stale head refusal: if live PR head differs from PR_HEAD, action exits 2 without posting.
      assert.throws(
        () => {
          execFileSync('bash', [actionPath], {
            cwd: repoDir,
            env: {
              ...baseEnv,
              STUB_LIVE_HEAD: '9999999999999999999999999999999999999999',
            },
            stdio: 'pipe',
          });
        },
        (err: unknown) => (err as { status?: number }).status === 2,
      );

      // 3. Security guard: bun and npx COMMAND overrides are rejected with exit code 2.
      for (const badCmd of ['bun /tmp/evil.ts', 'npx @nicknisi/dad']) {
        assert.throws(
          () => {
            execFileSync('bash', [actionPath], {
              cwd: repoDir,
              env: { ...baseEnv, COMMAND: badCmd },
              stdio: 'pipe',
            });
          },
          (err: unknown) => (err as { status?: number }).status === 2,
          `must reject ${badCmd}`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
