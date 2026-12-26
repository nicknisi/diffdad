import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MemoryStateStore } from './adapters.ts';
import { runCli } from './cli.ts';
import {
  buildDashboardSections,
  defaultConfigPath,
  ensureStarterConfig,
  loadDadConfig,
  normalizeSearchQuery,
  parseDadConfigText,
  stripJsonComments,
} from './config.ts';
import { createDashboardMemory, runDashboard } from './dashboard.ts';
import { stripAnsi } from './sanitize.ts';
import type { TuiIO } from './tui.ts';
import type { OpenPrSummary } from './types.ts';

function createDashboardHarness(
  cols = 120,
  rows = 38,
): {
  readonly io: TuiIO;
  readonly sendKey: (key: string) => void;
  readonly frames: string[];
  suspendCount: number;
} {
  let keyHandler: ((key: string) => void) | null = null;
  const harness = {
    frames: [] as string[],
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
      now: () => Date.parse('2026-12-24T12:00:00Z'),
    } satisfies TuiIO,
    sendKey(key: string) {
      if (!keyHandler) throw new Error('No key handler registered');
      keyHandler(key);
    },
  };
  return harness;
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 15));

describe('~/.config/dad/config.json loader, JSONC stripping, and filter builder', () => {
  it('strips // and /* */ comments while preserving URLs inside strings and builds default + custom tabs', () => {
    const raw = `{
      // User accent and custom filter
      "accent": "paprika",
      "pollSeconds": 45,
      /* block comment */
      "filters": [
        { "title": "WorkOS", "query": "org:workos -author:@me draft:false" },
        { "title": "Recently Merged", "query": "author:@me is:merged" }
      ]
    }`;
    const stripped = stripJsonComments(raw);
    assert.equal(stripped.includes('// User'), false);
    assert.equal(stripJsonComments('{"url":"https://github.com/a/b"}'), '{"url":"https://github.com/a/b"}');

    const parsed = parseDadConfigText(raw);
    assert.equal(parsed.warning, undefined);
    assert.equal(parsed.config.accent, 'paprika');
    assert.equal(parsed.config.pollSeconds, 45);
    assert.equal(parsed.config.filters?.length, 2);

    const sections = buildDashboardSections(parsed.config, { owner: 'workos', repo: 'dad' });
    assert.deepEqual(
      sections.map((s) => s.title),
      ['Needs Review', 'Assigned', 'This Repo', 'WorkOS', 'Recently Merged'],
    );
    assert.equal(sections[3]!.query, 'is:pr is:open archived:false org:workos -author:@me draft:false');
    // Explicitly merged query must NOT get is:open prepended.
    assert.equal(sections[4]!.query, 'is:pr archived:false author:@me is:merged');
    assert.equal(normalizeSearchQuery('author:@me', true), 'is:pr is:open archived:false author:@me');

    // includeDefaults: false keeps only custom filters.
    const customOnly = buildDashboardSections(
      { includeDefaults: false, filters: [{ title: 'Mine', query: 'author:@me' }] },
      { owner: 'workos', repo: 'dad' },
    );
    assert.deepEqual(
      customOnly.map((s) => s.title),
      ['Mine'],
    );
    assert.equal(defaultConfigPath({ XDG_CONFIG_HOME: '/tmp/xdg' }), '/tmp/xdg/dad/config.json');
  });

  it('degrades gracefully on malformed JSON and scaffolds starter config on demand', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dad-cfg-'));
    try {
      const cfgPath = join(dir, 'dad', 'config.json');
      const missing = await loadDadConfig({ path: cfgPath });
      assert.equal(missing.exists, false);
      assert.equal(missing.warning, undefined);

      const created = await ensureStarterConfig(cfgPath);
      assert.equal(created, true);
      const loadedStarter = await loadDadConfig({ path: cfgPath });
      assert.equal(loadedStarter.exists, true);
      assert.equal(loadedStarter.warning, undefined);
      assert.equal(loadedStarter.config.filters?.[0]?.title, 'My PRs');

      writeFileSync(cfgPath, '{ bad json', 'utf8');
      const broken = await loadDadConfig({ path: cfgPath });
      assert.equal(broken.exists, true);
      assert.match(broken.warning ?? '', /Invalid JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Persistent tabbed Dashboard TUI', () => {
  const samplePrs: Record<string, readonly OpenPrSummary[]> = {
    'default-needs-review': [
      {
        owner: 'workos',
        repo: 'authkit-node',
        number: 412,
        title: 'Add rotating refresh-token sessions',
        author: 'mira',
        draft: false,
        updatedAt: '2026-12-24T11:30:00Z',
        url: 'https://github.com/workos/authkit-node/pull/412',
        reason: 'review-requested',
        body: 'Implements hashed refresh token rotation and PKCE verifier checks.',
        labels: ['security', 'auth'],
      },
      {
        owner: 'workos',
        repo: 'authkit-node',
        number: 419,
        title: 'Draft: session cookie SameSite toggle',
        author: 'sam',
        draft: true,
        updatedAt: '2026-12-24T10:00:00Z',
        url: 'https://github.com/workos/authkit-node/pull/419',
        reason: 'review-requested',
      },
    ],
    'default-assigned': [
      {
        owner: 'workos',
        repo: 'dad',
        number: 77,
        title: 'Ship dashboard filters',
        author: 'nicknisi',
        draft: false,
        updatedAt: '2026-12-24T11:45:00Z',
        url: 'https://github.com/workos/dad/pull/77',
        reason: 'assigned',
      },
    ],
  };

  it('lazy-fetches per tab, caches switches, displays local state badges, hot-reloads $EDITOR config, and supports jump/browser', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dad-dash-'));
    try {
      const cfgPath = join(dir, 'config.json');
      const stateStore = new MemoryStateStore();
      await stateStore.save('workos/authkit-node#412', {
        findingTriage: { abc123: 'addressed' },
        reviewedChapterKeys: ['ch1', 'ch2'],
        stagedDrafts: [
          {
            id: 'd1',
            path: 'src/a.ts',
            line: 10,
            side: 'RIGHT',
            body: 'Check lock',
            createdAt: '2026-12-24T11:00:00Z',
          },
        ],
      });

      const fetchedIds: string[] = [];
      const openedUrls: string[] = [];
      const harness = createDashboardHarness(120, 38);
      const memory = createDashboardMemory('dadcore');
      let lastFrameText = '';

      const pending = runDashboard({
        io: harness.io,
        token: 'tok',
        configPath: cfgPath,
        initialConfig: {},
        stateStore,
        backendLabel: 'pi',
        memory,
        fetchSection: async (sec) => {
          fetchedIds.push(sec.id);
          return { prs: samplePrs[sec.id] ?? [], rateLimitRemaining: 28 };
        },
        openBrowser: (url) => openedUrls.push(url),
        editConfigFile: async (path) => {
          // Verify starter config was scaffolded, then add a custom filter tab.
          assert.ok(readFileSync(path, 'utf8').includes('"filters"'));
          writeFileSync(
            path,
            JSON.stringify({
              accent: 'tomato',
              includeDefaults: true,
              filters: [{ title: 'WorkOS', query: 'org:workos' }],
            }),
            'utf8',
          );
        },
        onFrame: (lines) => {
          lastFrameText = stripAnsi(lines.join('\n'));
        },
      });

      await tick();
      // Only active tab (Needs Review) was fetched on startup — lazy per tab!
      assert.deepEqual(fetchedIds, ['default-needs-review']);
      assert.match(lastFrameText, /PR Dashboard/);
      assert.equal(
        lastFrameText.includes('(◎≈◎)'),
        false,
        'wide dashboard must not double-render kaomoji next to pixel art',
      );
      assert.match(lastFrameText, /2 ch · 1 draft · 1 triaged/);
      assert.match(lastFrameText, /Implements hashed refresh token rotation/);

      // Open in browser (`o`)
      harness.sendKey('o');
      assert.deepEqual(openedUrls, ['https://github.com/workos/authkit-node/pull/412']);

      // Switch to tab 2 (`2`), then back to tab 1 (`1`) — tab 1 hits cache without re-fetching!
      harness.sendKey('2');
      await tick();
      assert.deepEqual(fetchedIds, ['default-needs-review', 'default-assigned']);
      harness.sendKey('1');
      await tick();
      assert.deepEqual(fetchedIds, ['default-needs-review', 'default-assigned']);

      // Explicit refresh (`r`) re-fetches active tab.
      harness.sendKey('r');
      await tick();
      assert.deepEqual(fetchedIds, ['default-needs-review', 'default-assigned', 'default-needs-review']);

      // Edit config via `$EDITOR` (`e`) -> suspends TUI and hot-reloads new WorkOS tab!
      harness.sendKey('e');
      await tick();
      assert.equal(harness.suspendCount, 1);
      assert.match(lastFrameText, /3 WorkOS/);

      // Fuzzy filter (`/`) then select PR #419 (`draft`).
      harness.sendKey('/');
      for (const ch of 'cookie') harness.sendKey(ch);
      harness.sendKey('\r');
      harness.sendKey('\r');
      const choice = await pending;
      assert.deepEqual(choice, {
        kind: 'pr',
        pr: { owner: 'workos', repo: 'authkit-node', number: 419 },
        title: 'Draft: session cookie SameSite toggle',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports offline mode, jump-to-PR modal (a), and compact 64-col layout', async () => {
    const harness = createDashboardHarness(64, 24);
    let lastFrameText = '';
    const pending = runDashboard({
      io: harness.io,
      token: null,
      configPath: '/tmp/nonexistent-dad.json',
      initialConfig: {},
      stateStore: new MemoryStateStore(),
      backendLabel: 'deterministic',
      onFrame: (lines) => {
        lastFrameText = stripAnsi(lines.join('\n'));
      },
    });
    await tick();
    assert.match(lastFrameText, /Not authenticated with GitHub/);
    assert.equal(lastFrameText.match(/\(◎≈◎\)/g)?.length ?? 0, 1);
    assert.equal(/[▀▄]/.test(lastFrameText), false);

    // Jump to PR modal (`a`)
    harness.sendKey('a');
    for (const ch of 'workos/dad#99') harness.sendKey(ch);
    harness.sendKey('\r');
    const choice = await pending;
    assert.deepEqual(choice, {
      kind: 'pr',
      pr: { owner: 'workos', repo: 'dad', number: 99 },
    });
  });

  it('runs the full bare `dad` return-to-dashboard loop (Dashboard -> Demo workbench -> q back -> q quit) and `dad config`', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dad-cli-dash-'));
    try {
      let cfgOut = '';
      const cfgCode = await runCli(['config', '--no-color'], {
        stdout: (c) => {
          cfgOut += c;
        },
        stderr: () => {},
        isTTY: false,
        env: { XDG_CONFIG_HOME: dir },
      });
      assert.equal(cfgCode, 0);
      assert.match(cfgOut, /dad config/);
      assert.match(cfgOut, /Needs Review/);

      // Full return-to-dashboard loop:
      // 1st screen: Dashboard -> press `D` to enter demo PR workbench
      // 2nd screen: Demo PR workbench -> press `q` to return to Dashboard
      // 3rd screen: Dashboard again -> press `q` to exit cleanly!
      let screenIndex = 0;
      const firstScreens: string[] = [];
      const lastScreens: string[] = [];
      let stdout = '';
      const code = await runCli([], {
        stdout: (c) => {
          stdout += c;
        },
        stderr: () => {},
        isTTY: true,
        env: { XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir, DIFFDAD_GITHUB_TOKEN: 'tok' },
        fetchSection: async () => ({ prs: [] }),
        createIO: () => {
          screenIndex += 1;
          const idx = screenIndex;
          let handler: ((k: string) => void) | null = null;
          let sentKey = false;
          return {
            color: true,
            truecolor: true,
            ascii: false,
            altScreen: false,
            write(chunk: string) {
              const plain = stripAnsi(chunk);
              if (!firstScreens[idx - 1]) firstScreens[idx - 1] = plain;
              lastScreens[idx - 1] = plain;
            },
            size: () => ({ cols: 120, rows: 38 }),
            onKey(h) {
              handler = h;
              // Drive the transition once the settled screen registers its key handler.
              setTimeout(() => {
                if (!handler || sentKey) return;
                sentKey = true;
                if (idx === 1)
                  handler('D'); // Dashboard -> Demo PR workbench
                else if (idx === 2)
                  handler('q'); // Demo PR workbench -> Back to Dashboard
                else if (idx === 3) handler('q'); // Dashboard -> Quit
              }, 30);
              return () => {
                handler = null;
              };
            },
          };
        },
      });
      assert.equal(code, 0);
      assert.equal(screenIndex, 3, 'must visit Dashboard -> PR Workbench -> Dashboard before quitting');
      assert.match(firstScreens[0] ?? '', /PR Dashboard/);
      assert.match(firstScreens[1] ?? '', /Reading PR/);
      assert.match(lastScreens[1] ?? '', /q back · Q quit/);
      assert.match(lastScreens[2] ?? '', /PR Dashboard/);
      assert.match(stdout, /Measure twice, merge once/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
