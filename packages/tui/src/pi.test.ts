import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  extractProposedCandidate,
  highFive,
  isCompleteExpression,
  isEligibleSourcePath,
  nodeTestArgs,
} from './high-five.ts';
import {
  argvOf,
  completeReviewArgs,
  formatElapsed,
  looksLikePrRef,
  registerDadExtension,
  renderProgressLines,
  renderReviewLines,
  resolveDadBinary,
  tokenize,
  toolArgv,
  whimsicalStage,
  type DadJsonReport,
  type DadRunner,
  type PiCommandContext,
  type PiExtensionAPI,
  type PiTheme,
  type WidgetComponent,
} from './pi.ts';

const plainTheme: PiTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
};

function sampleReport(overrides: Partial<DadJsonReport['review']> = {}): DadJsonReport {
  return {
    pr: {
      owner: 'nicknisi',
      repo: 'dad',
      number: 108,
      title: 'Add Pi live widget and PR checkout',
      branch: 'feat/pi-parity',
      base: 'main',
      headSha: '92dd38bd28ff0123456789abcdef0123456789ab',
      additions: 120,
      deletions: 14,
      changedFiles: 23,
      url: 'https://github.com/nicknisi/dad/pull/108',
    },
    source: 'github',
    review: {
      head: '92dd38bd28ff0123456789abcdef0123456789ab',
      score: 4,
      impact: {
        level: 2,
        band: 'low',
        by: 'signals',
        reasons: [{ signal: 'code-diff', detail: '23 files touched', from: 'signals' }],
      },
      effort: { minutes: 8, level: 'light', totalLines: 134 },
      findings: [
        {
          priority: 'P1',
          type: 'logic',
          path: 'packages/tui/src/pi.ts',
          line: 42,
          title: 'Missing abort cleanup on widget timer',
          why: 'Timer stays active if child process fails before close.',
          fix: 'Clear timer in finally.',
          lens: 'general',
          check: 'Verified on the error path.',
          fingerprint: 'abcdef123456',
        },
      ],
      sources: ['model', 'multi-lens', 'second-look'],
      ...overrides,
    },
    story: {
      prTitle: 'Add Pi live widget and PR checkout',
      tldr: 'Brings animated Pi progress widget and isolated PR checkouts to dad.',
      verdict: 'caution',
      chapters: [
        {
          id: 'ch-1',
          title: 'Pi widget and message renderer',
          brief: 'Streams NDJSON progress lines into an above-editor widget.',
          risk: 'medium',
        },
      ],
    },
    usage: { runs: 3, ms: 48_900 },
    coverage: { files: 23, reviewed: 23, cached: 0 },
    scope: { kind: 'pr', label: 'nicknisi/dad#108', base: 'main', baseRef: 'main', pr: 'nicknisi/dad#108' },
  };
}

describe('Pi extension utilities (tokenizer, argv, completions, rendering)', () => {
  it('tokenizes quotes and escapes and classifies PR vs base vs subcommand args', () => {
    assert.deepEqual(tokenize('--context "dev-only preview" \'main\' foo\\ bar'), [
      '--context',
      'dev-only preview',
      'main',
      'foo bar',
    ]);
    assert.equal(looksLikePrRef('108'), true);
    assert.equal(looksLikePrRef('nicknisi/dad#108'), true);
    assert.equal(looksLikePrRef('https://github.com/nicknisi/dad/pull/108'), true);
    assert.equal(looksLikePrRef('current'), true);
    assert.equal(looksLikePrRef('main'), false);

    assert.deepEqual(argvOf('108 --quick'), ['--pr', '108', '--quick']);
    assert.deepEqual(argvOf('main --fresh'), ['--base', 'main', '--fresh']);
    assert.deepEqual(argvOf('fix 1,3'), ['fix', '1,3', '--last']);
    assert.deepEqual(argvOf('dismiss 2'), ['dismiss', '2', '--last']);
    assert.throws(() => argvOf('fix 1 --copy'), /uses this agent/);
  });

  it('provides context-aware tab completions for subcommands, flags, and values', () => {
    const top = completeReviewArgs('mo');
    assert.ok(top?.some((c) => c.label === 'models'));

    const postVals = completeReviewArgs('--post ');
    assert.deepEqual(
      postVals?.map((c) => c.label),
      ['summary', 'inline'],
    );

    const inlineEq = completeReviewArgs('108 --thinking=h');
    assert.deepEqual(inlineEq?.[0]?.value, '108 --thinking=high');

    const fixFlags = completeReviewArgs('fix 1 --');
    assert.deepEqual(
      fixFlags?.map((c) => c.label),
      ['--pr', '--base'],
    );
  });

  it('builds tool argv cleanly for PR, local, threads, and demo modes', () => {
    assert.deepEqual(toolArgv({ pr: 'nicknisi/dad#108', quick: true, post: 'inline' }), [
      '--pr',
      'nicknisi/dad#108',
      '--post=inline',
      '--quick',
      '--json',
      '--no-color',
      '--progress-jsonl',
    ]);
    assert.deepEqual(toolArgv({ target: 'demo', section: 'all' }), [
      'demo',
      '--json',
      '--no-color',
      '--progress-jsonl',
    ]);
    assert.deepEqual(toolArgv({ threads: true, pr: '42', post: 'summary' }), [
      'threads',
      '--pr',
      '42',
      '--post=summary',
      '--json',
      '--no-color',
      '--progress-jsonl',
    ]);
  });

  it('renders animated above-editor progress widget with tracking Dad eyes, comet rail, completed stages, and quips', () => {
    assert.equal(formatElapsed(700), '0.7s');
    assert.equal(formatElapsed(48_900), '48.9s');
    assert.equal(formatElapsed(65_000), '1m 05s');
    assert.ok(whimsicalStage('review:general', 100).length > 0);
    assert.ok(whimsicalStage('second-look', 0).length > 0);

    const lines = renderProgressLines(
      {
        startedAt: Date.now() - 48_900,
        initialLabel: 'starting',
        completed: [{ stage: 'pr', label: 'checked out nicknisi/dad#108 (92dd38bd28ff)', state: 'done', ms: 700 }],
        active: [{ stage: 'review:general', label: 'reviewing 23 files (general)', startedAt: Date.now() - 10_000 }],
      },
      100,
      80,
      plainTheme,
      true,
    );
    assert.equal(lines.length, 3);
    assert.match(lines[0] ?? '', /\([◐◑◔-]≈[◐◑◔-]\) dad .*48\.9s/);
    assert.match(lines[1] ?? '', /✓ checked out nicknisi\/dad#108 \(92dd38bd28ff\)\s+0\.7s/);
    assert.match(lines[2] ?? '', /Reading between the lines \(reviewing 23 files \(general\)\)/);
  });

  it('renders compact and expanded score cards and strips untrusted ANSI escape codes', () => {
    const report = sampleReport({
      findings: [
        {
          priority: 'P1',
          type: 'logic',
          path: 'src/a.ts',
          line: 12,
          title: '\u001b[31mInjected ANSI\u001b[0m bug',
          why: 'Bad state',
          fix: 'Guard null',
          lens: 'general',
          check: 'Confirmed',
          fingerprint: '112233445566',
        },
      ],
    });
    const compact = renderReviewLines(report, undefined, false, 90, plainTheme, 'ctrl+o to expand', 'findings');
    assert.ok(compact[0]?.includes('(ಠ≈ಠ)'));
    assert.ok(compact[0]?.includes('4/5 nearly there'));
    assert.ok(
      compact.some((l) => l.includes('11223344') && l.includes('Injected ANSI bug') && l.includes('[verified]')),
    );
    assert.ok(compact.every((l) => !l.includes('\u001b[')));
    assert.ok(compact.some((l) => l.includes('ctrl+o to expand')));

    const expanded = renderReviewLines(report, undefined, true, 90, plainTheme, 'ctrl+o to expand', 'all');
    assert.ok(expanded.some((l) => l.includes('Guard null')));
    assert.ok(expanded.some((l) => l.includes('second look: Confirmed')));
    assert.ok(expanded.some((l) => l.includes('Story chapters')));

    const cleanFive = renderReviewLines(sampleReport({ score: 5, findings: [] }), undefined, false, 90, plainTheme, '');
    assert.ok(cleanFive[0]?.includes('(◎≈^)'));
    assert.ok(cleanFive[0]?.includes('5/5 ship it'));
  });
});

describe('Pi extension registration, widget lifecycle, tool renderers, and native binary integration', () => {
  it('registers /dad, /review, /story, /recap, /high-five, message renderer, deferred dad_review tool, and runs live blood/dad demo', async () => {
    const commands = new Map<
      string,
      {
        description: string;
        getArgumentCompletions?: unknown;
        handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
      }
    >();
    const tools: NonNullable<Parameters<NonNullable<PiExtensionAPI['registerTool']>>[0]>[] = [];
    const renderers = new Map<
      string,
      NonNullable<Parameters<NonNullable<PiExtensionAPI['registerMessageRenderer']>>[1]>
    >();
    const events = new Map<string, (ev: unknown, ctx: PiCommandContext) => void>();
    const sentMessages: { message: Record<string, unknown>; options?: { readonly triggerTurn?: boolean } }[] = [];
    const userMessages: string[] = [];
    let activeTools = ['read', 'bash'];

    const api: PiExtensionAPI = {
      on(ev, fn) {
        events.set(ev, fn);
      },
      getActiveTools: () => activeTools,
      getAllTools: () => [{ name: 'read' }, { name: 'dad_review' }],
      setActiveTools: (next) => {
        activeTools = next;
      },
      registerMessageRenderer(type, fn) {
        renderers.set(type, fn);
      },
      sendMessage(message, options) {
        sentMessages.push({ message, options });
      },
      sendUserMessage(content) {
        userMessages.push(content);
      },
      registerCommand(name, spec) {
        commands.set(name, spec);
      },
      registerTool(spec) {
        tools.push(spec);
      },
    };

    registerDadExtension(api);
    assert.deepEqual([...commands.keys()], ['dad', 'review', 'story', 'recap', 'high-five']);
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.name, 'dad_review');
    assert.equal(tools[0]?.exposure, 'deferred');
    assert.ok(renderers.has('dad-review'));

    // session_start activates deferred dad_review when tool_search isn't active.
    events.get('session_start')?.({}, {});
    assert.ok(activeTools.includes('dad_review'));

    // Run real blood/dad binary via /dad demo with above-editor widget mounted!
    const bin = resolveDadBinary();
    assert.ok(bin.length > 0);

    const widgetMounts: unknown[] = [];
    const statuses: (string | undefined)[] = [];
    let waited = false;
    await commands.get('dad')?.handler('demo', {
      hasUI: true,
      mode: 'tui',
      isIdle: () => false,
      waitForIdle: async () => {
        waited = true;
      },
      ui: {
        notify: () => {},
        setStatus: (_k, text) => statuses.push(text),
        setWidget: (_k, factory) => {
          widgetMounts.push(factory);
          if (typeof factory === 'function') {
            const comp = factory({ requestRender: () => {} }, plainTheme);
            const rendered = comp.render(80);
            assert.ok(rendered[0]?.includes('dad'));
            comp.dispose?.();
          }
        },
      },
    });

    assert.equal(waited, true);
    assert.ok(widgetMounts.some((w) => typeof w === 'function'));
    assert.equal(widgetMounts.at(-1), undefined, 'widget cleared after completion');
    assert.equal(statuses.at(-1), undefined, 'status cleared after completion');
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]?.options?.triggerTurn, false);
    const msg = sentMessages[0]!.message;
    assert.ok(String(msg['content']).includes('## Verified Findings'));

    // Verify custom message renderer produces compact + expanded cards.
    const cardRenderer = renderers.get('dad-review')!;
    const compactCard = cardRenderer(
      { content: String(msg['content']), details: msg['details'] as Record<string, unknown> },
      { expanded: false, outputPad: 1 },
      plainTheme,
    ).render(90);
    assert.ok(compactCard.some((line) => line.includes('workos/authkit-node#412')));

    // Verify tool execution, live progress updates, renderCall, and renderResult.
    const updates: unknown[] = [];
    const toolRes = await tools[0]!.execute(
      'call-1',
      { target: 'demo', section: 'all' },
      undefined,
      (u) => updates.push(u),
      { hasUI: false },
    );
    assert.ok(toolRes.content[0]?.text.includes('workos/authkit-node#412'));
    assert.ok(updates.length >= 2, 'expected live NDJSON progress updates from blood/dad demo');

    const callLine = tools[0]!.renderCall?.({ pr: '108', quick: true }, plainTheme).render(80) ?? [];
    assert.ok(callLine[0]?.includes('(◑≈◑) dad PR #108 --quick'));

    const resLines =
      tools[0]!.renderResult?.(toolRes, { expanded: false, isPartial: false }, plainTheme, {}).render(90) ?? [];
    assert.ok(resLines.some((line) => line.includes('workos/authkit-node#412')));

    // Posting via tool fails closed without UI confirmation.
    await assert.rejects(
      () => tools[0]!.execute('call-2', { pr: '108', post: 'summary' }, undefined, undefined, { hasUI: false }),
      /confirmation/i,
    );
    assert.equal(userMessages.length, 0);
  });

  it('hands /review fix prompt directly to the active Pi agent via sendUserMessage and streams fake stages', async () => {
    const commands = new Map<string, { handler: (args: string, ctx: PiCommandContext) => Promise<void> | void }>();
    const userMessages: string[] = [];
    const sentMessages: { content: string; details?: Record<string, unknown> }[] = [];

    const fakeRunner: DadRunner = async (argv, opts) => {
      if (argv[0] === 'fix') {
        assert.ok(argv.includes('--last'));
        assert.ok(argv.includes('--print'));
        return { code: 0, stdout: 'Please address this review finding from dad:\n1. [P1] src/a.ts:10', stderr: '' };
      }
      opts.onProgress?.({ stage: 'pr', label: 'checked out nicknisi/dad#108 (92dd38bd28ff)', state: 'done' });
      opts.onProgress?.({ stage: 'review:general', label: 'reviewing 23 files (general)', state: 'start' });
      opts.onProgress?.({ stage: 'review:general', label: 'general: 1 finding', state: 'done' });
      return { code: 0, stdout: JSON.stringify(sampleReport()), stderr: '' };
    };

    const api: PiExtensionAPI = {
      registerCommand(name, spec) {
        commands.set(name, spec);
      },
      sendMessage(msg) {
        sentMessages.push({ content: msg.content, details: msg.details });
      },
      sendUserMessage(content) {
        userMessages.push(content);
      },
    };
    registerDadExtension(api, fakeRunner);

    let lastComp: WidgetComponent | undefined;
    await commands.get('review')?.handler('nicknisi/dad#108', {
      hasUI: true,
      mode: 'tui',
      ui: {
        notify: () => {},
        setWidget: (_k, factory) => {
          if (typeof factory === 'function') lastComp = factory({ requestRender: () => {} }, plainTheme);
        },
      },
    });
    assert.ok(lastComp);
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0]?.content.includes('nicknisi/dad#108'));

    await commands.get('review')?.handler('fix 1', { hasUI: true, ui: { notify: () => {} } });
    assert.equal(userMessages.length, 1);
    assert.ok(userMessages[0]?.includes('Please address this review finding from dad'));
  });
});

describe('/high-five expression guard and end-to-end loop', () => {
  it('validates complete return/arrow expressions and rejects strings, templates, comments, and continuations', () => {
    const valid = 'export function add(a: number, b: number) {\n  return a - b;\n}\n';
    const startValid = valid.indexOf('a - b');
    assert.equal(isCompleteExpression(valid, startValid, startValid + 5), true);

    const inTemplate = 'const s = `\n  return a - b;\n`;\n';
    const startTpl = inTemplate.indexOf('a - b');
    assert.equal(isCompleteExpression(inTemplate, startTpl, startTpl + 5), false);

    const inComment = '/*\n  return a - b;\n*/\n';
    const startCmt = inComment.indexOf('a - b');
    assert.equal(isCompleteExpression(inComment, startCmt, startCmt + 5), false);

    const continued = 'function f(a: string) {\n  return a\n    .trim()\n}\n';
    const startCont = continued.indexOf('return a') + 'return '.length;
    assert.equal(isCompleteExpression(continued, startCont, startCont + 1), false);

    const cand = extractProposedCandidate(
      { priority: 'P1', path: 'src/math.ts', line: 2, title: 'Wrong op', why: 'Subtracts instead of adds' },
      valid,
      '{"line":"  return a + b;"}',
    );
    assert.equal(cand.before, '  return a - b;');
    assert.equal(cand.after, '  return a + b;');

    assert.equal(isEligibleSourcePath('src/math.ts'), true);
    assert.equal(isEligibleSourcePath('src/checkout.ts'), true);
    assert.equal(isEligibleSourcePath('src/math.test.ts'), false);
    assert.equal(isEligibleSourcePath('src/tests/math.ts'), false);
    assert.ok(nodeTestArgs('22.15.0', new Set(['--permission', '--test-isolation'])).includes('--permission'));
  });

  it('runs a full review -> baseline test -> propose -> validate -> apply -> 5/5 loop in a temp repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dad-hf-e2e-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
      writeFileSync(join(dir, 'math.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
      writeFileSync(
        join(dir, 'math.test.js'),
        "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from './math.js';\ntest('adds', () => { assert.equal(add(2, 3), 5); });\n",
      );
      git('add', '.');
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
      git('checkout', '-q', '-b', 'feat/bug');
      writeFileSync(join(dir, 'math.js'), 'export function add(a, b) {\n  return a - b;\n}\n');

      let round = 0;
      const report = await highFive(
        'main',
        {
          cwd: dir,
          git: async (args) => execFileSync('git', [...args], { cwd: dir, encoding: 'utf8' }),
          runReview: async () => {
            round += 1;
            const diff = git('-c', 'diff.mnemonicPrefix=false', 'diff', 'main');
            const src = readFileSync(join(dir, 'math.js'), 'utf8');
            if (src.includes('a - b')) {
              return {
                score: 2,
                head: 'deadbeef',
                findings: [
                  {
                    priority: 'P1',
                    type: 'logic',
                    path: 'math.js',
                    line: 2,
                    title: 'Subtracts instead of adding',
                    why: 'add() returns a - b',
                  },
                ],
                sources: ['model'],
                filesReviewed: 1,
                totalFiles: 1,
                baseRef: 'main',
                diff,
              };
            }
            return {
              score: 5,
              head: 'deadbeef',
              findings: [],
              sources: ['model'],
              filesReviewed: 1,
              totalFiles: 1,
              baseRef: 'main',
              diff,
            };
          },
        },
        {
          ready: () => true,
          status: () => {},
          confirm: async () => true,
          propose: async () => '{"line":"  return a + b;"}',
        },
      );

      assert.equal(round, 2);
      assert.ok(report.includes('Applied math.js:2:   return a + b;'), report);
      assert.ok(report.includes('Clean 5/5'), report);
      assert.ok(readFileSync(join(dir, 'math.js'), 'utf8').includes('return a + b;'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
