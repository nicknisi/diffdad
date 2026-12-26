import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createModelHost } from './backends.ts';
import {
  anthropicSession,
  claudeReply,
  codexReply,
  openaiSession,
  piReply,
  runBackendSession,
  type SpawnProcess,
} from './review-engine/backends.ts';

describe('A3: recorded CLI and API driver transcript replays', () => {
  it('replays pi --mode json multi-turn tool-call transcript with token breakdown and cost', async () => {
    const transcript = [
      'non-json startup banner',
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          thinkingLevel: 'medium',
          content: [{ type: 'toolCall', name: 'read' }],
          usage: { input: 500, output: 40, cacheRead: 100, cacheWrite: 50, totalTokens: 690, cost: { total: 0.002 } },
        },
      }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          thinkingLevel: 'medium',
          content: [{ type: 'text', text: '{"findings":[]}' }],
          usage: { input: 600, output: 20, cacheRead: 200, cacheWrite: 0, totalTokens: 820, cost: { total: 0.003 } },
        },
      }),
    ].join('\n');

    const seenEnv: NodeJS.ProcessEnv[] = [];
    const spawn: SpawnProcess = async (_cmd, _args, opts) => {
      seenEnv.push(opts.env);
      return { stdout: transcript, stderr: '', code: 0 };
    };

    const reply = await runBackendSession(
      { prompt: 'review', tools: ['read'], cwd: process.cwd(), model: undefined, thinking: 'medium', backend: 'pi' },
      {
        env: { PATH: '', GH_TOKEN: 'secret-gh', GITHUB_TOKEN: 'secret-gh2' },
        hasCommand: (c) => c === 'pi',
        spawn,
      },
    );
    assert.equal(reply.text, '{"findings":[]}');
    assert.equal(reply.reportedModel, 'anthropic/claude-sonnet-4-6');
    assert.equal(reply.reportedThinking, 'medium');
    assert.equal(reply.usage?.tokens, 1510);
    assert.equal(reply.usage?.breakdown?.turns, 2);
    assert.equal(reply.usage?.breakdown?.toolCalls, 1);
    assert.equal(seenEnv[0]!['GH_TOKEN'], undefined);
    assert.equal(seenEnv[0]!['GITHUB_TOKEN'], undefined);
  });

  it('replays claude -p JSON output with preamble warning, structured_output fallback, and error frame', async () => {
    const okTranscript = [
      'Warning: slow terminal',
      JSON.stringify({
        result: '{"findings":[]}',
        is_error: false,
        total_cost_usd: 0.012,
        modelUsage: { 'claude-opus-4-6': { inputTokens: 10 } },
        effort: 'high',
        usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 50 },
      }),
    ].join('\n');

    const reply = await runBackendSession(
      { prompt: 'review', tools: ['read'], cwd: process.cwd(), model: undefined, thinking: 'high', backend: 'claude' },
      {
        env: { PATH: '' },
        hasCommand: (c) => c === 'claude',
        spawn: async () => ({ stdout: okTranscript, stderr: '', code: 0 }),
      },
    );
    assert.equal(reply.text, '{"findings":[]}');
    assert.equal(reply.usage?.tokens, 175);
    assert.equal(reply.usage?.usd, 0.012);
    assert.equal(reply.reportedModel, 'claude-opus-4-6');
    assert.equal(reply.reportedThinking, 'high');

    assert.throws(() => claudeReply(JSON.stringify({ is_error: true, result: 'rate limited' })), /rate limited/);
    assert.equal(
      claudeReply(JSON.stringify({ structured_output: { findings: [] }, usage: { input_tokens: 1, output_tokens: 1 } }))
        .text,
      '{"findings":[]}',
    );
  });

  it('replays codex exec --json transcript, error frames, non-zero exit, and abort signal', async () => {
    const okTranscript = [
      JSON.stringify({ type: 'thread.started', model: 'gpt-5.4', reasoning_effort: 'medium' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"findings":[]}' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 300, output_tokens: 45 } }),
    ].join('\n');

    const parsed = codexReply(okTranscript);
    assert.equal(parsed.text, '{"findings":[]}');
    assert.equal(parsed.usage?.tokens, 345);
    assert.equal(parsed.reportedModel, 'gpt-5.4');
    assert.equal(parsed.reportedThinking, 'medium');

    assert.throws(
      () => codexReply(JSON.stringify({ type: 'turn.failed', error: { message: 'auth expired' } })),
      /auth expired/,
    );

    await assert.rejects(
      () =>
        runBackendSession(
          { prompt: 'review', tools: [], cwd: process.cwd(), model: undefined, thinking: undefined, backend: 'codex' },
          {
            env: { PATH: '' },
            hasCommand: () => true,
            spawn: async () => ({ stdout: '', stderr: 'fatal crash', code: 1 }),
          },
        ),
      /codex exited with 1: fatal crash/,
    );

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        runBackendSession(
          {
            prompt: 'review',
            tools: [],
            cwd: process.cwd(),
            model: undefined,
            thinking: undefined,
            backend: 'codex',
            signal: controller.signal,
          },
          {
            env: { PATH: '' },
            hasCommand: () => true,
            spawn: async () => ({ stdout: okTranscript, stderr: '', code: 0 }),
          },
        ),
      /review cancelled/,
    );

    // Deduplicated ModelHost wrapper (`packages/tui/src/backends.ts`) reuses the same spawn seam.
    const host = createModelHost({
      backend: 'codex',
      runtime: {
        env: { PATH: '' },
        hasCommand: () => true,
        spawn: async () => ({ stdout: okTranscript, stderr: '', code: 0 }),
      },
    });
    const hostReply = await host.complete({ prompt: 'hi' });
    assert.equal(hostReply.text, '{"findings":[]}');
    assert.equal(hostReply.model, 'gpt-5.4');
  });

  it('replays direct Anthropic and OpenAI tool-call loops and retryable 429 recovery', async () => {
    let anthropicCalls = 0;
    const anth = await anthropicSession(
      { prompt: 'review', tools: ['find'], cwd: process.cwd(), model: 'claude-sonnet-4-6', thinking: 'low' },
      {
        env: { ANTHROPIC_API_KEY: 'test-key' },
        fetch: async () => {
          anthropicCalls += 1;
          if (anthropicCalls === 1) {
            return new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
              status: 429,
              headers: { 'retry-after': '0' },
            });
          }
          if (anthropicCalls === 2) {
            return new Response(
              JSON.stringify({
                stop_reason: 'tool_use',
                content: [{ type: 'tool_use', id: 'tu_1', name: 'find', input: { pattern: 'boundary.test.ts' } }],
                usage: { input_tokens: 20, output_tokens: 10 },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              stop_reason: 'end_turn',
              model: 'claude-sonnet-4-6',
              content: [{ type: 'text', text: '{"findings":[]}' }],
              usage: { input_tokens: 30, output_tokens: 12 },
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(anthropicCalls, 3);
    assert.equal(anth.text, '{"findings":[]}');
    assert.equal(anth.usage?.tokens, 72);

    let openaiCalls = 0;
    const oai = await openaiSession(
      { prompt: 'review', tools: ['find'], cwd: process.cwd(), model: 'gpt-5.4', thinking: 'low' },
      {
        env: { OPENAI_API_KEY: 'test-key' },
        fetch: async () => {
          openaiCalls += 1;
          if (openaiCalls === 1) {
            return new Response(
              JSON.stringify({
                model: 'gpt-5.4',
                choices: [
                  {
                    message: {
                      content: null,
                      tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'find', arguments: '{}' } }],
                    },
                  },
                ],
                usage: { total_tokens: 40 },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              model: 'gpt-5.4',
              choices: [{ message: { content: '{"findings":[]}' } }],
              usage: { total_tokens: 55 },
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(openaiCalls, 2);
    assert.equal(oai.text, '{"findings":[]}');
    assert.equal(oai.usage?.tokens, 95);

    // piReply error reporting when final turn errors
    assert.throws(
      () =>
        piReply(
          JSON.stringify({
            type: 'message_end',
            message: { role: 'assistant', stopReason: 'error', errorMessage: 'quota exceeded' },
          }),
        ),
      /quota exceeded/,
    );
  });
});
