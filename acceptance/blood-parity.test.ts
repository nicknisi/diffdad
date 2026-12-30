import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const BLOOD_DIR = join(REPO_ROOT, 'blood');
const DEFAULT_BLOOD_BIN = join(BLOOD_DIR, 'dad');
const TS_BIN = join(REPO_ROOT, 'packages', 'tui', 'src', 'bin.ts');

// Allow running the suite against either the Blood binary (default) or the TS reference CLI
// via DAD_TARGET=ts to prove the test assertions themselves match current behavior.
const TARGET_MODE = process.env.DAD_TARGET === 'ts' ? 'ts' : 'blood';
const HAS_TS_REF = existsSync(TS_BIN);

function targetCommand(args: readonly string[]): { readonly cmd: string; readonly argv: string[] } {
  if (TARGET_MODE === 'ts') {
    return { cmd: process.execPath, argv: [TS_BIN, ...args] };
  }
  return { cmd: DEFAULT_BLOOD_BIN, argv: [...args] };
}

function runTarget(
  args: readonly string[],
  opts: {
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly input?: string;
    readonly timeout?: number;
  } = {},
) {
  const { cmd, argv } = targetCommand(args);
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) delete env[k];
  }
  const res = spawnSync(cmd, argv, {
    cwd: opts.cwd ?? REPO_ROOT,
    env,
    input: opts.input,
    encoding: 'utf8',
    timeout: opts.timeout ?? 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error,
  };
}

function runTsRef(
  args: readonly string[],
  opts: { readonly cwd?: string; readonly env?: Record<string, string | undefined> } = {},
) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
  const res = spawnSync(process.execPath, [TS_BIN, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function hasAnsi(text: string): boolean {
  return /\x1b\[|\x1b\]/.test(text);
}

function createSampleGitRepo(): { readonly dir: string; readonly cleanup: () => void } {
  const dir = makeTempDir('dad-accept-repo-');
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Test Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      },
    });

  git(['init', '-b', 'main']);
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, '.greptile'), { recursive: true });
  writeFileSync(join(dir, 'AGENTS.md'), '# Repo Rules\n- Always validate inputs before DB writes.\n');
  writeFileSync(
    join(dir, '.greptile', 'config.json'),
    JSON.stringify({
      rules: [{ id: 'no-raw-sql', rule: 'Avoid string interpolation in SQL queries.', scope: ['src/**'] }],
    }),
  );
  writeFileSync(
    join(dir, 'src', 'auth.ts'),
    [
      "import { hash } from './crypto';",
      "import { db } from './db';",
      '',
      'export function verifySession(token: string): boolean {',
      '  if (!token) return false;',
      '  return db.has(hash(token));',
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'src', 'imports-only.ts'),
    ["import { a } from './a';", "import { b } from './b';", '', 'export const sum = () => a() + b();', ''].join('\n'),
  );
  git(['add', '.']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial commit']);

  git(['checkout', '-b', 'feat/session-rotation']);
  writeFileSync(
    join(dir, 'src', 'auth.ts'),
    [
      "import { hash } from './crypto';",
      "import { db } from './db';",
      '',
      'export function verifySession(token: string): boolean {',
      '  if (!token || token.length < 16) return false;',
      '  const digest = hash(token);',
      '  return db.has(digest) && !db.isRevoked(digest);',
      '}',
      '',
    ].join('\n'),
  );
  // Import-only reorder (noise candidate)
  writeFileSync(
    join(dir, 'src', 'imports-only.ts'),
    ["import { b } from './b';", "import { a } from './a';", '', 'export const sum = () => a() + b();', ''].join('\n'),
  );
  git(['add', '.']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'Add session revocation check']);

  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function sendMcpRequests(
  extraArgs: readonly string[],
  requests: readonly Record<string, unknown>[],
  env: Record<string, string | undefined> = {},
): Promise<{ readonly status: number; readonly responses: Record<string, unknown>[]; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const { cmd, argv } = targetCommand(['mcp', ...extraArgs]);
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete mergedEnv[k];
    }
    const child = spawn(cmd, argv, { cwd: REPO_ROOT, env: mergedEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const responses: Record<string, unknown>[] = [];
    let buf = '';
    let stderr = '';
    let idx = 0;

    const sendNext = () => {
      if (idx < requests.length) {
        child.stdin.write(JSON.stringify(requests[idx++]) + '\n');
      } else {
        child.stdin.end();
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          responses.push(JSON.parse(line) as Record<string, unknown>);
          sendNext();
        } catch (err) {
          child.kill('SIGKILL');
          rejectPromise(err);
          return;
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      resolvePromise({ status: -1, responses, stderr: String(err) });
    });
    child.on('close', (code) => {
      resolvePromise({ status: code ?? -1, responses, stderr });
    });

    sendNext();
  });
}

describe('A1: CLI basics, help, version, logo, config, doctor, and flag validation', () => {
  it('prints help with core commands and exits 0', () => {
    const res = runTarget(['--help']);
    assert.equal(res.status, 0, res.stderr);
    for (const token of [
      'dad',
      'local',
      'demo',
      'threads',
      'post inline',
      'mcp',
      'config',
      'doctor',
      'logo',
      '--plain',
      '--json',
      '--comment',
    ]) {
      assert.ok(res.stdout.includes(token), `expected --help to mention "${token}"`);
    }
  });

  it('prints --version on blood target', () => {
    if (TARGET_MODE === 'ts') return; // packages/tui/src/bin.ts omits --version (handled in packages/cli); Blood binary owns --version directly
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
    const res = runTarget(['--version']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), pkg.version);
  });

  it('rejects invalid flag values with exit code 2', () => {
    for (const badArgs of [
      ['demo', '--accent', 'neon-zebra'],
      ['demo', '--tab', 'bogus'],
      ['demo', '--impact', 'cosmic'],
      ['demo', '--types', 'invalid-type'],
      ['demo', '--min-score', '9'],
      ['demo', '--backend', 'nonexistent-ai'],
    ]) {
      const res = runTarget(badArgs);
      assert.equal(res.status, 2, `expected exit 2 for ${badArgs.join(' ')}, got ${res.status}`);
      assert.ok(res.stderr.trim().length > 0, `expected error message on stderr for ${badArgs.join(' ')}`);
    }
  });

  it('renders logo --no-color --ascii without ANSI escapes', () => {
    const res = runTarget(['logo', '--no-color', '--ascii']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(hasAnsi(res.stdout), false, 'logo --no-color emitted ANSI escape sequences');
    for (const word of ['Measure twice, merge once', 'dadcore', 'paprika', 'classic', 'forest', 'plum', 'sky']) {
      assert.ok(res.stdout.includes(word), `expected logo output to contain "${word}"`);
    }
  });

  it('prints config and doctor using isolated XDG directories without ANSI when --no-color is set', () => {
    const xdg = makeTempDir('dad-accept-xdg-');
    try {
      const env = {
        XDG_CONFIG_HOME: join(xdg, 'config'),
        XDG_STATE_HOME: join(xdg, 'state'),
        XDG_CACHE_HOME: join(xdg, 'cache'),
      };
      const cfg = runTarget(['config', '--no-color'], { env });
      assert.equal(cfg.status, 0, cfg.stderr);
      assert.equal(hasAnsi(cfg.stdout), false);
      assert.ok(cfg.stdout.includes(join(xdg, 'config', 'dad', 'config.json')));
      assert.ok(cfg.stdout.includes('Needs Review'));

      const doc = runTarget(['doctor', '--no-color'], { env });
      assert.equal(doc.status, 0, doc.stderr);
      assert.equal(hasAnsi(doc.stdout), false);
      assert.ok(doc.stdout.includes('dad doctor'));
      assert.ok(doc.stdout.includes(join(xdg, 'state', 'dad', 'review-state.json')));
      assert.ok(doc.stdout.includes(join(xdg, 'cache', 'dad')));
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });
});

describe('A2: dad demo parity (--json, --plain, --comment, --min-score, --escalate-demo)', () => {
  it('emits structured demo --json matching the exact contract and TS reference', () => {
    const res = runTarget(['demo', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout) as Record<string, any>;

    for (const key of ['pr', 'source', 'round', 'review', 'story', 'recap', 'traces', 'threads']) {
      assert.ok(key in data, `missing top-level JSON key "${key}"`);
    }
    assert.equal(data.source, 'github');
    assert.equal(data.pr.owner, 'workos');
    assert.equal(data.pr.repo, 'authkit-node');
    assert.equal(data.pr.number, 412);
    assert.equal(data.review.score, 2);
    assert.equal(data.review.impact.level, 4);
    assert.equal(data.review.impact.band, 'high');
    assert.equal(data.review.findings.length, 4);
    assert.equal(data.story.verdict, 'risky');
    assert.equal(data.story.chapters.length, 4);
    assert.equal(data.round.state, 'awaiting-review');
    assert.equal(data.round.unresolvedThreads, 2);

    // Differential check against TS CLI while it exists side-by-side
    if (TARGET_MODE === 'blood' && HAS_TS_REF) {
      const tsRes = runTsRef(['demo', '--json']);
      assert.equal(tsRes.status, 0, tsRes.stderr);
      const tsData = JSON.parse(tsRes.stdout) as Record<string, any>;
      assert.deepEqual(
        data.review.findings.map((f: any) => ({ p: f.priority, path: f.path, line: f.line, fp: f.fingerprint })),
        tsData.review.findings.map((f: any) => ({ p: f.priority, path: f.path, line: f.line, fp: f.fingerprint })),
      );
      assert.deepEqual(
        data.story.chapters.map((c: any) => ({ id: c.id, key: c.key, risk: c.risk })),
        tsData.story.chapters.map((c: any) => ({ id: c.id, key: c.key, risk: c.risk })),
      );
    }
  });

  it('emits clean demo --plain --no-color with Findings before Overview before Chapters', () => {
    const res = runTarget(['demo', '--plain', '--no-color']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(hasAnsi(res.stdout), false, '--plain --no-color leaked ANSI escapes');
    const idxFindings = res.stdout.indexOf('## Verified Findings');
    const idxOverview = res.stdout.indexOf('## Overview');
    const idxChapters = res.stdout.indexOf('## Chapters');
    assert.ok(idxFindings >= 0 && idxOverview > idxFindings && idxChapters > idxOverview);
  });

  it('emits GitHub Markdown comment for demo --comment and enforces --min-score', () => {
    const comment = runTarget(['demo', '--comment']);
    assert.equal(comment.status, 0, comment.stderr);
    assert.ok(comment.stdout.includes('## Confidence Score: 2/5'));
    assert.ok(comment.stdout.includes('> **TL;DR (RISKY):**'));
    assert.ok(comment.stdout.includes('<details><summary>PR Walkthrough</summary>'));
    assert.ok(comment.stdout.includes('<sub>Last reviewed commit:'));
    assert.ok(comment.stdout.includes('src/sessions/refresh.ts:26'));

    const failScore = runTarget(['demo', '--plain', '--no-color', '--min-score', '3']);
    assert.equal(failScore.status, 1);

    const passScore = runTarget(['demo', '--plain', '--no-color', '--min-score', '2']);
    assert.equal(passScore.status, 0);
  });

  it('attaches an open P1 blocker to the mechanical chapter with --escalate-demo', () => {
    const res = runTarget(['demo', '--escalate-demo', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout) as Record<string, any>;
    assert.ok(data.review.findings.length >= 5, 'expected escalated finding to be added');
    assert.ok(
      data.review.findings.some((f: any) => f.priority === 'P1' && f.path === 'pnpm-lock.yaml'),
      'expected escalated P1 finding on pnpm-lock.yaml',
    );
  });
});

describe('A3: dad local --no-ai end-to-end on a real git repository + --state round-trip', () => {
  it('analyzes local branch diff, discovers base-ref rules, strips noise, and round-trips --state', () => {
    const repo = createSampleGitRepo();
    const stateDir = makeTempDir('dad-accept-state-');
    const statePath = join(stateDir, 'pr-local.json');
    const fakeHome = makeTempDir('dad-accept-home-');
    const isoEnv = {
      HOME: fakeHome,
      XDG_CONFIG_HOME: join(fakeHome, '.config'),
      XDG_STATE_HOME: join(fakeHome, '.local', 'state'),
      XDG_CACHE_HOME: join(fakeHome, '.cache'),
    };
    try {
      const res = runTarget(['local', '--base', 'main', '--no-ai', '--json', '--state', statePath], {
        cwd: repo.dir,
        env: isoEnv,
      });
      assert.equal(res.status, 0, res.stderr);
      const data = JSON.parse(res.stdout) as Record<string, any>;
      assert.equal(data.source, 'local');
      assert.ok(data.review.score >= 1 && data.review.score <= 5);
      assert.ok(data.story.chapters.length >= 1, 'expected at least 1 story chapter');
      assert.ok(data.review.effort, 'expected effort summary on local review');
      assert.ok(data.review.effort.codeLines > 0, 'expected non-zero codeLines');
      assert.ok(existsSync(statePath), 'expected --state file to be written');
      const savedState = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, any>;
      assert.ok(typeof savedState.head === 'string' && savedState.head.length >= 7);

      // Re-run incrementally with --state and --comment
      const res2 = runTarget(['local', '--base', 'main', '--no-ai', '--comment', '--state', statePath], {
        cwd: repo.dir,
        env: isoEnv,
      });
      assert.equal(res2.status, 0, res2.stderr);
      assert.ok(res2.stdout.includes('## Confidence Score:'));

      // Plain no-color local report
      const plain = runTarget(['local', '--base', 'main', '--no-ai', '--plain', '--no-color'], {
        cwd: repo.dir,
        env: isoEnv,
      });
      assert.equal(plain.status, 0, plain.stderr);
      assert.equal(hasAnsi(plain.stdout), false);
    } finally {
      repo.cleanup();
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe('A4: dad mcp stdio JSON-RPC contract and write-gate confinement', () => {
  it('handles initialize, tools/list, resources/list, demo queries, local triage/drafts, and refuses GitHub writes by default', async () => {
    const xdg = makeTempDir('dad-accept-mcp-');
    try {
      const env = {
        XDG_CONFIG_HOME: join(xdg, 'config'),
        XDG_STATE_HOME: join(xdg, 'state'),
        XDG_CACHE_HOME: join(xdg, 'cache'),
      };
      const { status, responses, stderr } = await sendMcpRequests(
        [],
        [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'accept', version: '1.0' } },
          },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} },
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'dad_review', arguments: { target: 'demo' } },
          },
          { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'dad_story', arguments: { target: 'demo' } } },
          {
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/call',
            params: {
              name: 'dad_triage',
              arguments: {
                pr: 'local',
                action: 'stage_draft',
                path: 'src/sessions/refresh.ts',
                line: 26,
                body: 'Please make markUsed atomic.',
              },
            },
          },
          {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name: 'dad_open_drafts', arguments: { pr: 'local' } },
          },
          {
            jsonrpc: '2.0',
            id: 8,
            method: 'tools/call',
            params: {
              name: 'dad_post_comment',
              arguments: {
                pr: 'workos/authkit-node#412',
                path: 'src/sessions/refresh.ts',
                line: 26,
                body: 'Should be blocked',
              },
            },
          },
        ],
        env,
      );
      assert.equal(status, 0, stderr);
      assert.equal(responses.length, 8, `expected 8 MCP responses, got ${responses.length}`);

      const byId = new Map(responses.map((r) => [r.id, r]));
      const init = byId.get(1)?.result as any;
      assert.equal(init.protocolVersion, '2025-03-26');
      assert.equal(init.serverInfo.name, 'dad');

      const toolsResult = byId.get(2)?.result as { tools: { name: string }[] } | undefined;
      assert.ok(toolsResult, 'expected tools/list result');
      const toolNames = toolsResult.tools.map((t) => t.name);
      for (const name of [
        'dad_review',
        'dad_story',
        'dad_recap',
        'dad_dashboard',
        'dad_pr_state',
        'dad_triage',
        'dad_threads',
        'dad_open_drafts',
        'dad_reply_draft',
      ]) {
        assert.ok(toolNames.includes(name), `missing MCP read/local tool ${name}`);
      }
      for (const writeName of ['dad_post_comment', 'dad_submit_review', 'dad_resolve_thread']) {
        assert.equal(
          toolNames.includes(writeName),
          false,
          `write tool ${writeName} must be hidden without --allow-github-writes`,
        );
      }

      const resResult = byId.get(3)?.result as { resources: { uri: string }[] } | undefined;
      assert.ok(resResult, 'expected resources/list result');
      const resources = resResult.resources.map((r) => r.uri);
      assert.deepEqual(resources, ['dad://config', 'dad://state', 'dad://doctor']);

      const reviewCall = byId.get(4)?.result as any;
      assert.ok(!reviewCall.isError, 'dad_review demo failed');
      const reviewPayload = JSON.parse(reviewCall.content[0].text);
      assert.equal(reviewPayload.score, 2);

      const storyCall = byId.get(5)?.result as any;
      assert.ok(!storyCall.isError, 'dad_story demo failed');
      const storyPayload = JSON.parse(storyCall.content[0].text);
      assert.equal(storyPayload.chapters.length, 4);

      const triageCall = byId.get(6)?.result as any;
      assert.ok(!triageCall.isError, 'dad_triage stage-comment failed');

      const draftsCall = byId.get(7)?.result as any;
      assert.ok(!draftsCall.isError, 'dad_open_drafts failed');
      assert.ok(draftsCall.content[0].text.includes('Please make markUsed atomic.'));

      const blockedWrite = byId.get(8) as any;
      assert.ok(
        blockedWrite.error || blockedWrite.result?.isError,
        'dad_post_comment must fail when --allow-github-writes is not set',
      );

      // Now verify --allow-github-writes exposes all 12 tools
      const withWrites = await sendMcpRequests(
        ['--allow-github-writes'],
        [{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }],
        env,
      );
      assert.equal(withWrites.status, 0, withWrites.stderr);
      const writeToolsRes = withWrites.responses[0]?.result as { tools: { name: string }[] } | undefined;
      assert.ok(writeToolsRes, 'expected tools/list result with writes');
      const writeTools = writeToolsRes.tools.map((t) => t.name);
      assert.equal(writeTools.length, 12);
      for (const writeName of ['dad_post_comment', 'dad_submit_review', 'dad_resolve_thread']) {
        assert.ok(writeTools.includes(writeName), `expected ${writeName} with --allow-github-writes`);
      }
    } finally {
      rmSync(xdg, { recursive: true, force: true });
    }
  });
});

describe('A5: Model subprocess confinement and GitHub token sanitization', () => {
  it('strips GH_TOKEN, GITHUB_TOKEN, and DIFFDAD_GITHUB_TOKEN from spawned pi CLI and passes isolation flags', () => {
    const repo = createSampleGitRepo();
    const binDir = makeTempDir('dad-accept-fakebin-');
    const logDir = join(binDir, 'pi-captures');
    mkdirSync(logDir, { recursive: true });
    const xdg = makeTempDir('dad-accept-xdg-');
    try {
      const fakePi = join(binDir, 'pi');
      writeFileSync(
        fakePi,
        `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const payload = {
  argv: process.argv.slice(2),
  leakedTokens: {
    GH_TOKEN: process.env.GH_TOKEN ?? null,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
    DIFFDAD_GITHUB_TOKEN: process.env.DIFFDAD_GITHUB_TOKEN ?? null,
  },
};
const out = path.join(${JSON.stringify(logDir)}, process.pid + '-' + Date.now() + '.json');
fs.writeFileSync(out, JSON.stringify(payload));
const reply = JSON.stringify({
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: JSON.stringify({ findings: [], summary: 'ok', verdict: 'safe', tldr: 'ok', chapters: [] }) }],
    provider: 'test',
    model: 'fake-pi',
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0 } },
  },
});
process.stdout.write(reply + '\\n');
`,
      );
      chmodSync(fakePi, 0o755);

      const res = runTarget(
        ['local', '--base', 'main', '--backend', 'pi', '--quick', '--no-tools', '--no-cache', '--plain', '--no-color'],
        {
          cwd: repo.dir,
          env: {
            HOME: xdg,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            GH_TOKEN: 'ghp_secret_1',
            GITHUB_TOKEN: 'ghp_secret_2',
            DIFFDAD_GITHUB_TOKEN: 'ghp_secret_3',
            XDG_CONFIG_HOME: join(xdg, 'config'),
            XDG_STATE_HOME: join(xdg, 'state'),
            XDG_CACHE_HOME: join(xdg, 'cache'),
          },
        },
      );
      assert.equal(res.status, 0, res.stderr);
      const captureFiles = readdirSync(logDir).filter((f) => f.endsWith('.json'));
      assert.ok(captureFiles.length > 0, 'fake pi executable was never invoked');
      for (const file of captureFiles) {
        const captured = JSON.parse(readFileSync(join(logDir, file), 'utf8')) as {
          argv: string[];
          leakedTokens: Record<string, string | null>;
        };
        assert.equal(captured.leakedTokens.GH_TOKEN, null, 'GH_TOKEN leaked to model subprocess');
        assert.equal(captured.leakedTokens.GITHUB_TOKEN, null, 'GITHUB_TOKEN leaked to model subprocess');
        assert.equal(
          captured.leakedTokens.DIFFDAD_GITHUB_TOKEN,
          null,
          'DIFFDAD_GITHUB_TOKEN leaked to model subprocess',
        );
        for (const flag of ['--no-session', '--no-extensions', '--no-skills', '--no-mcp', '--no-tools']) {
          assert.ok(
            captured.argv.includes(flag),
            `expected isolation flag ${flag} in pi argv: ${captured.argv.join(' ')}`,
          );
        }
      }
    } finally {
      repo.cleanup();
      rmSync(binDir, { recursive: true, force: true });
      rmSync(xdg, { recursive: true, force: true });
    }
  });
});

describe('A6: Interactive TUI PTY smoke test (PR Workbench)', () => {
  it('launches dad demo in a real PTY, handles tab switches + navigation + help + clean quit', async () => {
    const { cmd, argv } = targetCommand(['demo', '--no-color']);
    const pyScript = `
import os, pty, select, subprocess, sys, time, fcntl, termios, struct

cmd = sys.argv[1:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 120, 0, 0))
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)

out = bytearray()
def drain(duration):
    end = time.time() + duration
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                chunk = os.read(master, 8192)
                if not chunk:
                    break
                out.extend(chunk)
            except OSError:
                break
        if proc.poll() is not None:
            break

drain(0.6)
for key in [b'j', b'2', b'3', b'1', b'?', b'?', b'q']:
    if proc.poll() is not None:
        break
    os.write(master, key)
    drain(0.18)

drain(0.5)
if proc.poll() is None:
    try:
        proc.wait(timeout=0.5)
    except subprocess.TimeoutExpired:
        try:
            os.write(master, b'Q')
            drain(0.5)
        except OSError:
            pass
if proc.poll() is None:
    proc.terminate()
    proc.wait(timeout=3)

os.close(master)
sys.stdout.buffer.write(out)
sys.exit(proc.returncode if proc.returncode is not None else 1)
`;
    const res = spawnSync('python3', ['-c', pyScript, cmd, ...argv], {
      cwd: REPO_ROOT,
      env: { ...process.env, TERM: 'xterm-256color' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.equal(
      res.status,
      0,
      `PTY TUI exited with ${res.status}: stdout=${res.stdout.slice(-300)} stderr=${res.stderr}`,
    );
    assert.ok(
      res.stdout.includes('Findings') || res.stdout.includes('refresh') || res.stdout.includes('authkit-node'),
      'expected rendered workbench frame output in PTY',
    );
  });
});

describe('A7: Blood toolchain and compiled binary gates', () => {
  it('passes blood check, blood lint, blood test, and fast --version cold start', () => {
    if (TARGET_MODE === 'ts') return;
    const bloodPath = `${process.env.HOME}/.blood/bin:${process.env.PATH ?? ''}`;
    const env = { ...process.env, PATH: bloodPath };

    assert.ok(existsSync(join(BLOOD_DIR, 'package.blood')), 'blood/package.blood does not exist yet');

    for (const sub of [['check'], ['lint'], ['test']]) {
      const r = spawnSync('blood', sub, { cwd: BLOOD_DIR, env, encoding: 'utf8', timeout: 120_000 });
      assert.equal(r.status, 0, `blood ${sub.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
    }

    assert.ok(existsSync(DEFAULT_BLOOD_BIN), `expected compiled binary at ${DEFAULT_BLOOD_BIN}`);
    const t0 = performance.now();
    const ver = runTarget(['--version']);
    const elapsedMs = performance.now() - t0;
    assert.equal(ver.status, 0, ver.stderr);
    assert.ok(elapsedMs < 500, `expected native binary cold start < 500ms, got ${elapsedMs.toFixed(1)}ms`);
  });
});

describe('A8: Second Look parity (progress JSONL, models, doctor --json, saved reviews)', () => {
  it('emits NDJSON progress events on stderr and enriched JsonReport on stdout for demo', () => {
    const res = runTarget(['demo', '--progress-jsonl', '--json', '--no-color']);
    assert.equal(res.status, 0, res.stderr);
    const events = res.stderr
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; stage: string; state: string });
    assert.ok(events.some((e) => e.type === 'progress' && e.stage === 'pr' && e.state === 'done'));
    assert.ok(events.some((e) => e.type === 'progress' && e.stage === 'review' && e.state === 'done'));
    const json = JSON.parse(res.stdout) as { coverage?: { files: number }; scope?: { kind: string } };
    assert.ok((json.coverage?.files ?? 0) > 0);
    assert.equal(json.scope?.kind, 'pr');
  });

  it('persists per-role reviewer assignments via models and reports them in doctor --json', () => {
    const xdgCfg = makeTempDir('dad-a8-cfg-');
    try {
      const env = { XDG_CONFIG_HOME: xdgCfg };
      const setRes = runTarget(['models', 'verify', '--backend', 'claude', '--model', 'sonnet', '--thinking', 'high'], {
        env,
      });
      assert.equal(setRes.status, 0, setRes.stderr);
      assert.ok(setRes.stdout.includes('verify'));
      assert.ok(setRes.stdout.includes('claude'));
      assert.ok(setRes.stdout.includes('sonnet'));

      const docRes = runTarget(['doctor', '--json'], { env });
      assert.equal(docRes.status, 0, docRes.stderr);
      const doc = JSON.parse(docRes.stdout) as { reviewers: { role: string; backend: string; model?: string }[] };
      const verify = doc.reviewers.find((r) => r.role === 'verify');
      assert.equal(verify?.backend, 'claude');
      assert.equal(verify?.model, 'sonnet');

      const resetRes = runTarget(['models', 'verify', '--reset', '--json'], { env });
      assert.equal(resetRes.status, 0, resetRes.stderr);
      const lineup = JSON.parse(resetRes.stdout) as { role: string; backend: string }[];
      assert.equal(lineup.find((r) => r.role === 'verify')?.backend, 'auto');
    } finally {
      rmSync(xdgCfg, { recursive: true, force: true });
    }
  });

  it('saves local reviews and serves history, status, show, findings, and again', () => {
    const repoDir = makeTempDir('dad-a8-repo-');
    const xdgState = makeTempDir('dad-a8-state-');
    const xdgCfg = makeTempDir('dad-a8-cfg2-');
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(repoDir, 'app.ts'), 'export const x = 1;\n');
      git('add', 'app.ts');
      git(
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=t@e.com',
        'commit',
        '-q',
        '-m',
        'init',
      );
      git('checkout', '-q', '-b', 'feat/parity');
      writeFileSync(join(repoDir, 'app.ts'), 'export const x = 2;\n');
      git('add', 'app.ts');
      git(
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=t@e.com',
        'commit',
        '-q',
        '-m',
        'update x',
      );

      const env = { XDG_STATE_HOME: xdgState, XDG_CONFIG_HOME: xdgCfg };
      const rev = runTarget(['local', '--no-ai', '--json', '--progress-jsonl'], { cwd: repoDir, env });
      assert.equal(rev.status, 0, rev.stderr);
      assert.ok(rev.stderr.includes('"stage":"local"'));

      const hist = runTarget(['history', '--json'], { cwd: repoDir, env });
      assert.equal(hist.status, 0, hist.stderr);
      const histItems = JSON.parse(hist.stdout) as { label: string }[];
      assert.equal(histItems.length, 1);
      assert.ok(histItems[0]?.label.includes('feat/parity'));

      const st = runTarget(['status', '--json'], { cwd: repoDir, env });
      assert.equal(st.status, 0, st.stderr);
      const statusObj = JSON.parse(st.stdout) as { stale: boolean; score: number };
      assert.equal(statusObj.stale, false);
      assert.ok(statusObj.score >= 1 && statusObj.score <= 5);

      // Edit file to verify staleness detection
      writeFileSync(join(repoDir, 'app.ts'), 'export const x = 3;\n');
      const st2 = runTarget(['status', '--json'], { cwd: repoDir, env });
      assert.equal(st2.status, 0, st2.stderr);
      assert.equal((JSON.parse(st2.stdout) as { stale: boolean }).stale, true);

      const show = runTarget(['show', '--json'], { cwd: repoDir, env });
      assert.equal(show.status, 0, show.stderr);
      assert.ok(JSON.parse(show.stdout).review);

      const again = runTarget(['again', '--no-ai', '--plain', '--no-color'], { cwd: repoDir, env });
      assert.equal(again.status, 0, again.stderr);
      assert.ok(again.stdout.includes('feat/parity'));
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(xdgState, { recursive: true, force: true });
      rmSync(xdgCfg, { recursive: true, force: true });
    }
  });
});
