import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { FakeGitHubSyncAdapter, FileStateStore, MemoryStateStore } from './adapters.ts';
import { buildDemoFixture } from './fixture.ts';
import { DadMcpServer, MCP_PROTOCOL_VERSION, runDadMcpStdio, type JsonRpcNotification } from './mcp.ts';

describe('dad mcp stdio server (JSON-RPC 2.0, tools, resources, progress, write guard)', () => {
  it('performs MCP handshake, lists read-only tools by default, blocks unopted GitHub writes, and serves resources', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dad-mcp-'));
    try {
      const env = { XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir, XDG_CACHE_HOME: dir };
      const notifications: JsonRpcNotification[] = [];
      const server = new DadMcpServer({
        cwd: dir,
        env,
        notify: (n) => notifications.push(n),
      });

      const init = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.equal(init?.id, 1);
      const initResult = init!.result as { protocolVersion: string; serverInfo: { name: string } };
      assert.equal(initResult.protocolVersion, MCP_PROTOCOL_VERSION);
      assert.equal(initResult.serverInfo.name, 'dad');

      assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

      const toolsResp = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const toolNames = ((toolsResp!.result as { tools: { name: string }[] }).tools ?? []).map((t) => t.name);
      assert.deepEqual(toolNames, [
        'dad_review',
        'dad_story',
        'dad_recap',
        'dad_dashboard',
        'dad_pr_state',
        'dad_triage',
        'dad_threads',
        'dad_open_drafts',
        'dad_reply_draft',
      ]);
      assert.ok(!toolNames.includes('dad_post_comment'), 'write tools must stay hidden without --allow-github-writes');

      // Direct call to write tool without opt-in must return an MCP tool error.
      const blocked = await server.handleMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'dad_post_comment',
          arguments: { pr: 'workos/authkit-node#412', path: 'src/a.ts', line: 10, body: 'hi' },
        },
      });
      const blockedRes = blocked!.result as { isError?: boolean; content: { text: string }[] };
      assert.equal(blockedRes.isError, true);
      assert.match(blockedRes.content[0]!.text, /--allow-github-writes/);

      // dad_review on demo streams MCP notifications/progress when progressToken is provided.
      const revResp = await server.handleMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'dad_review',
          arguments: { target: 'demo' },
          _meta: { progressToken: 'tok-review-1' },
        },
      });
      const revData = (revResp!.result as { structuredContent: { score: number; findings: { fingerprint: string }[] } })
        .structuredContent;
      assert.equal(revData.score, 2);
      assert.ok(revData.findings.length >= 2);
      assert.ok(
        notifications.some(
          (n) => n.method === 'notifications/progress' && n.params?.['progressToken'] === 'tok-review-1',
        ),
        'must forward ProgressEvent updates as MCP notifications/progress',
      );

      // dad_story + dad_recap + dad_pr_state on demo.
      const storyResp = await server.handleMessage({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'dad_story', arguments: { target: 'demo' } },
      });
      const storyData = (
        storyResp!.result as { structuredContent: { chapters: { key: string }[]; uncoveredHunks: unknown[] } }
      ).structuredContent;
      assert.equal(storyData.chapters.length, 4);
      assert.ok(storyData.uncoveredHunks.length >= 1);

      const recapResp = await server.handleMessage({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'dad_recap', arguments: { target: 'demo' } },
      });
      const recapData = (recapResp!.result as { structuredContent: { recap: { goal: string }; traces: unknown[] } })
        .structuredContent;
      assert.ok(recapData.recap.goal.length > 10);
      assert.ok(recapData.traces.length >= 1);

      // dad_triage persists local state only and reflects in dad://state resource.
      const fp = revData.findings[0]!.fingerprint;
      const chKey = storyData.chapters[0]!.key;
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'dad_triage',
          arguments: { pr: 'workos/authkit-node#412', action: 'triage_finding', fingerprint: fp, status: 'addressed' },
        },
      });
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'dad_triage',
          arguments: { pr: 'workos/authkit-node#412', action: 'toggle_chapter', chapterKey: chKey, reviewed: true },
        },
      });
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'dad_triage',
          arguments: {
            pr: 'workos/authkit-node#412',
            action: 'stage_draft',
            path: 'src/sessions/refresh.ts',
            line: 26,
            body: 'Wrap markUsed in a transaction.',
          },
        },
      });

      const resList = await server.handleMessage({ jsonrpc: '2.0', id: 10, method: 'resources/list' });
      const uris = ((resList!.result as { resources: { uri: string }[] }).resources ?? []).map((r) => r.uri);
      assert.deepEqual(uris, ['dad://config', 'dad://state', 'dad://doctor']);

      const stateRes = await server.handleMessage({
        jsonrpc: '2.0',
        id: 11,
        method: 'resources/read',
        params: { uri: 'dad://state' },
      });
      const stateJson = JSON.parse((stateRes!.result as { contents: { text: string }[] }).contents[0]!.text) as {
        count: number;
        prs: { prKey: string; stagedDrafts: number; reviewedChapters: number; triagedFindings: number }[];
      };
      assert.equal(stateJson.count, 1);
      assert.equal(stateJson.prs[0]!.prKey, 'workos/authkit-node#412');
      assert.equal(stateJson.prs[0]!.stagedDrafts, 1);
      assert.equal(stateJson.prs[0]!.reviewedChapters, 1);
      assert.equal(stateJson.prs[0]!.triagedFindings, 1);

      const doctorRes = await server.handleMessage({
        jsonrpc: '2.0',
        id: 12,
        method: 'resources/read',
        params: { uri: 'dad://doctor' },
      });
      const doctorJson = JSON.parse((doctorRes!.result as { contents: { text: string }[] }).contents[0]!.text) as {
        allowGithubWrites: boolean;
      };
      assert.equal(doctorJson.allowGithubWrites, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enables deduped comment posting, batched draft submission, and GraphQL thread resolution with allowGithubWrites', async () => {
    const bundle = buildDemoFixture();
    const fakeGh = new FakeGitHubSyncAdapter(bundle.snapshot);
    const store = new MemoryStateStore();
    const resolvedCalls: { id: string; resolve: boolean }[] = [];
    fakeGh.resolveThread = async (threadNodeId, resolve) => {
      resolvedCalls.push({ id: threadNodeId, resolve });
    };

    const server = new DadMcpServer({
      allowGithubWrites: true,
      env: { DIFFDAD_GITHUB_TOKEN: 'test-tok' },
      stateStore: store,
      githubFactory: () => fakeGh,
      fetchSection: async () => ({
        prs: [
          {
            owner: 'workos',
            repo: 'authkit-node',
            number: 412,
            title: bundle.snapshot.pr.title,
            author: 'mira',
            draft: false,
            state: 'open',
            reason: 'review-requested',
            updatedAt: '2026-12-24T12:00:00Z',
            url: bundle.snapshot.pr.url,
          },
        ],
        rateLimitRemaining: 29,
      }),
    });

    const toolsResp = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const toolNames = ((toolsResp!.result as { tools: { name: string }[] }).tools ?? []).map((t) => t.name);
    assert.ok(toolNames.includes('dad_post_comment'));
    assert.ok(toolNames.includes('dad_submit_review'));
    assert.ok(toolNames.includes('dad_resolve_thread'));

    // Stage a local draft first, check dad_dashboard sees it, then flush via dad_submit_review.
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dad_triage',
        arguments: {
          pr: 'workos/authkit-node#412',
          action: 'stage_draft',
          path: 'src/sessions/refresh.ts',
          line: 26,
          body: 'Use atomic conditional UPDATE here.',
        },
      },
    });

    const dashResp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'dad_dashboard', arguments: { tab: '1' } },
    });
    const dashData = (
      dashResp!.result as { structuredContent: { prs: { prKey: string; local: { stagedDrafts: number } }[] } }
    ).structuredContent;
    assert.equal(dashData.prs[0]!.local.stagedDrafts, 1);

    // Post finding comment with dedup marker -> first posts, second skips duplicate!
    const post1 = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'dad_post_comment',
        arguments: {
          pr: 'workos/authkit-node#412',
          path: 'src/sessions/refresh.ts',
          line: 26,
          body: 'Non-atomic token markUsed.',
          findingFingerprint: 'abc123456789',
        },
      },
    });
    assert.equal((post1!.result as { structuredContent: { posted: boolean } }).structuredContent.posted, true);

    const post2 = await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'dad_post_comment',
        arguments: {
          pr: 'workos/authkit-node#412',
          path: 'src/sessions/refresh.ts',
          line: 26,
          body: 'Non-atomic token markUsed.',
          findingFingerprint: 'abc123456789',
        },
      },
    });
    assert.equal(
      (post2!.result as { structuredContent: { skippedDuplicate: boolean } }).structuredContent.skippedDuplicate,
      true,
    );

    // Submit review flushes staged local drafts and clears local store!
    const submitResp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'dad_submit_review',
        arguments: {
          pr: 'workos/authkit-node#412',
          event: 'REQUEST_CHANGES',
          body: 'Fix refresh race first.',
        },
      },
    });
    const submitData = (
      submitResp!.result as { structuredContent: { submitted: boolean; flushedStagedDrafts: number } }
    ).structuredContent;
    assert.equal(submitData.submitted, true);
    assert.equal(submitData.flushedStagedDrafts, 1);
    const afterState = await store.load('workos/authkit-node#412');
    assert.equal(afterState.stagedDrafts.length, 0);

    // GraphQL thread resolve
    const resolveResp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'dad_resolve_thread',
        arguments: { pr: 'workos/authkit-node#412', threadNodeId: 'PRRT_kwDO_test_1', resolve: true },
      },
    });
    assert.equal((resolveResp!.result as { structuredContent: { updated: boolean } }).structuredContent.updated, true);
    assert.deepEqual(resolvedCalls, [{ id: 'PRRT_kwDO_test_1', resolve: true }]);
  });

  it('speaks strict JSON-RPC over stdio streams (newline and Content-Length) and compiled dist/bin.js mcp', async () => {
    const input = new PassThrough();
    const outChunks: string[] = [];
    const runPromise = runDadMcpStdio({
      stdin: input,
      stdout: {
        write(c: string) {
          outChunks.push(c);
        },
      },
      stderr: { write() {} },
      stateStore: new FileStateStore(join(tmpdir(), `dad-mcp-unused-${Date.now()}.json`)),
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    input.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}\n`);
    input.end();

    assert.equal(await runPromise, 0);
    const lines = outChunks
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: number; result?: unknown });
    assert.equal(lines.length, 2);
    assert.equal(lines[0]!.id, 1);
    assert.equal(lines[1]!.id, 2);

    // End-to-end check on compiled dist/bin.js mcp over real stdio pipes.
    const distBin = join(import.meta.dirname, '..', 'dist', 'bin.js');
    const proc = spawnSync(process.execPath, [distBin, 'mcp'], {
      input:
        [
          JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: {} }),
          JSON.stringify({
            jsonrpc: '2.0',
            id: 'rev',
            method: 'tools/call',
            params: { name: 'dad_review', arguments: { target: 'demo' } },
          }),
        ].join('\n') + '\n',
      encoding: 'utf8',
    });
    assert.equal(proc.status, 0, proc.stderr);
    const responses = proc.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: string; result?: { structuredContent?: { score?: number } } });
    assert.equal(responses.length, 2);
    assert.equal(responses[0]!.id, 'init');
    assert.equal(responses[1]!.id, 'rev');
    assert.equal(responses[1]!.result?.structuredContent?.score, 2);
  });

  it('supports local desk handoff polling (waitMs) and never leaks internal replies during dad_submit_review', async () => {
    const bundle = buildDemoFixture();
    const gh = new FakeGitHubSyncAdapter(bundle.snapshot);
    const store = new MemoryStateStore();
    const server = new DadMcpServer({
      allowGithubWrites: true,
      stateStore: store,
      githubFactory: () => gh,
      env: { GITHUB_TOKEN: 'test-token' },
    });

    // waitMs polls until a draft arrives asynchronously.
    setTimeout(() => {
      void server.handleMessage({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'dad_triage',
          arguments: { pr: 'local', action: 'stage_draft', path: 'src/x.ts', line: 5, body: 'Handle empty array' },
        },
      });
    }, 30);

    const waited = await server.handleMessage({
      jsonrpc: '2.0',
      id: 100,
      method: 'tools/call',
      params: { name: 'dad_open_drafts', arguments: { pr: 'local', waitMs: 500 } },
    });
    const waitedData = (waited!.result as { structuredContent: { count: number; drafts: { id: string }[] } })
      .structuredContent;
    assert.equal(waitedData.count, 1);

    // Stage a PR draft carrying internal replies in store, then submit review -> GitHub sees only top-level body.
    await store.save('workos/authkit-node#412', {
      findingTriage: {},
      reviewedChapterKeys: [],
      stagedDrafts: [
        {
          id: 'd-pr-1',
          path: 'src/sessions/refresh.ts',
          line: 26,
          side: 'RIGHT',
          body: 'Top-level PR comment',
          createdAt: '2026-04-01T00:00:00Z',
          replies: [{ author: 'agent', body: 'INTERNAL_AGENT_NOTE_DO_NOT_LEAK', createdAt: '2026-04-01T00:01:00Z' }],
        },
      ],
    });
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: {
        name: 'dad_submit_review',
        arguments: { pr: 'workos/authkit-node#412', event: 'COMMENT', body: 'Looks close' },
      },
    });
    assert.equal(gh.submittedReviews.length, 1);
    assert.equal(gh.submittedReviews[0]!.comments.length, 1);
    assert.equal(gh.submittedReviews[0]!.comments[0]!.body, 'Top-level PR comment');
    assert.equal(JSON.stringify(gh.submittedReviews[0]!.comments).includes('INTERNAL_AGENT_NOTE_DO_NOT_LEAK'), false);
  });
});
