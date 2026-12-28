import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import {
  defaultCacheDir,
  defaultStatePath,
  FakeGitHubSyncAdapter,
  FileStateStore,
  MemoryStateStore,
  type GitHubSyncAdapter,
  type LocalStateStore,
  type RecapEngineAdapter,
  type ReviewEngineAdapter,
  type StoryEngineAdapter,
} from './adapters.ts';
import { createModelHost, doctorBackends, parseBackend, type BackendChoice } from './backends.ts';
import { ACCENT_PALETTES, createStyleKit, DAD_COPY, dadFaceInline, getAccentPalette, type DadMood } from './brand.ts';
import { ReviewDiskCache } from './cache.ts';
import {
  formatPrCommentMarkdown,
  loadPriorCoreResult,
  postInlineFromState,
  saveCoreResultAtomic,
  scoreCodeRabbitThreads,
} from './ci-publish.ts';
import { buildDashboardSections, ensureStarterConfig, loadDadConfig, type DashboardSection } from './config.ts';
import { createDashboardMemory, runDashboard } from './dashboard.ts';
import { runDadMcpStdio } from './mcp.ts';
import { parsePrRef, synthesizeUnifiedDiff, type ParsedPrRef } from './diff-parser.ts';
import {
  buildPreliminaryReview,
  HeuristicReviewEngine,
  HeuristicStoryEngine,
  LiveRecapEngine,
  LiveReviewEngine,
  LiveStoryEngine,
  reconcileStoryVerdict,
  withDiskCache,
} from './engines.ts';
import { buildDemoFixture, createDemoEngines } from './fixture.ts';
import {
  GhGitHubSyncAdapter,
  inferRepoFromGit,
  LocalGitSyncAdapter,
  resolveGitHubToken,
  type SearchSectionResult,
} from './github-sync.ts';
import { renderDadPixelArt } from './pixel-art.ts';
import { formatPlainReview } from './plain.ts';
import type { Result as ReviewCoreResult } from './review-engine/types.ts';
import { buildInlineThreads, deriveReviewRound } from './review-round.ts';
import { createProcessTuiIO, startDadTui, type TuiIO } from './tui.ts';
import type {
  AccentId,
  ActiveTab,
  FindingType,
  PrSnapshot,
  RecapDocument,
  ReviewResult,
  StoryDocument,
} from './types.ts';

export const CLI_USAGE = `dad - Measure twice, merge once.
Combined PR comprehension, verified findings, and live GitHub terminal workbench.

Usage:
  dad [options]                                     Open the tabbed PR Dashboard TUI (configured via ~/.config/dad/config.json)
  dad <pr-url | owner/repo#123 | #123> [options]    Review a live GitHub PR directly in the TUI
  dad local [--base <ref>] [options]                Review current git branch locally (zero GitHub calls)
  dad demo [options]                                Launch offline PR demo with simulated live GitHub events
  dad threads --pr <ref> [--comment] [--min-score]  Score open CodeRabbit review threads (zero LLM calls)
  dad post inline --state <file> --base <ref> --pr <ref>  Publish deduplicated inline comments from a saved review state
  dad mcp [--allow-github-writes]                   Start the stdio MCP server for Claude Code, Codex, Cursor, Pi, and Riker
  dad config [--edit]                               Show or edit ~/.config/dad/config.json dashboard filters and defaults
  dad doctor                                        Check GitHub auth, model backends, config, and XDG paths
  dad logo [options]                                Preview the pixel-art DadMark and reactive terminal icons

Options:
  --plain                   Print non-interactive report to stdout (automatic when stdout is not a TTY)
  --comment                 Emit GitHub Markdown PR comment (## Confidence Score: X/5 + TL;DR + findings)
  --state <path>            Read prior review JSON for incremental follow-up and write updated result atomically
  --context <text>          Explicit PR intent/scope context (also reads DAD_ACTION_CONTEXT)
  --types <list>            Finding types: logic, syntax, style, or all (default: logic)
  --pr <ref>                Explicit PR reference (owner/repo#123, URL, or #123) for threads / post inline
  --json                    Print structured JSON (snapshot, review, story, recap, round) to stdout
  --no-ai                   Zero-LLM deterministic mode (heuristic story + impact signals, $0 spend)
  --no-cache                Bypass on-disk review/story/recap cache
  --backend <name>          Model backend: auto, pi, claude, codex, anthropic, openai (default: auto)
  --model <id>              Override model ID for the chosen backend
  --thinking <level>        Thinking level for CLI backends
  --quick                   Use 1 general reviewer instead of all 3 specialist lenses (still verifies blockers)
  --no-tools                Review strictly from the diff without read/grep/find codebase tools
  --impact <signals|model>  Impact mode: signals (free code signals) or model (adds rubric session)
  --base <ref>              Base git ref for \`dad local\` (auto-detects origin/HEAD or main)
  --poll <seconds>          Background GitHub poll interval for live PRs (default: 30, 0 disables)
  --min-score <1-5>         Exit with status 1 when verified review score is below this threshold
  --edit                    Used with \`dad config\` to open ~/.config/dad/config.json in $EDITOR
  --no-color                Disable all ANSI color and escape sequences
  --ansi16                  Force ANSI-16 palette instead of 24-bit truecolor
  --ascii                   Use pure ASCII glasses + mustache dad mascot and borders
  --accent <name>           Warm dad accent: ${ACCENT_PALETTES.map((a) => a.id).join(', ')} (default: dadcore)
  --tab <name>              Starting PR workbench view: findings, overview, recap (default: findings)
  --escalate-demo           Attach an open P1 blocker to the suppressed mechanical chapter in demo mode
  -h, --help                Show this help

Dashboard keys:
  1-9 / Tab   Switch filter tabs                 j / k  Move selection   Enter  Open PR workbench
  /           Fuzzy search active tab            a      Jump to any PR URL or owner/repo#123
  l           Review local git branch            r      Refresh active tab   o  Open in browser
  e           Edit ~/.config/dad/config.json     D      Offline demo   t  Accent   ?  Help   q  Quit

PR workbench keys:
  1/2/3 / Tab Findings · Overview · Recap        Space / A  Check finding / all in filter
  c / y / Y   Copy fix prompt (checked/current)  p          Post checked findings as GitHub review
  j / k / g/G Move selection / top-bottom        J/K /^D/^U Scroll detail pane
  d / a / u   Triage finding (dismiss/addr/open) f          Filter findings (all/open/handled)
  [ / ] / V   Diff line cursor & range           F          Toggle Chapters / All Files raw diff
  v / Space   Toggle chapter reviewed (Overview) r / x      Reply / resolve GitHub thread
  C           New line/range comment ($EDITOR)   o          Open PR / finding diff in browser
  W           Submit batched GitHub review       S          Sync live GitHub state   q/Q  Back/Quit
`;

export interface CliRuntime {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
  readonly isTTY: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly createIO?: (opts: { color: boolean; truecolor: boolean; ascii: boolean }) => TuiIO;
  readonly fetchSection?: (section: DashboardSection) => Promise<SearchSectionResult>;
  readonly editConfigFile?: (path: string) => Promise<void> | void;
  readonly openBrowser?: (url: string) => void;
}

const VALID_ACCENTS = new Set<string>(ACCENT_PALETTES.map((p) => p.id));
const VALID_TABS = new Set<string>(['overview', 'findings', 'recap']);

function detectTruecolor(env: Readonly<Record<string, string | undefined>>): boolean {
  const ct = (env['COLORTERM'] ?? '').toLowerCase();
  return ct === 'truecolor' || ct === '24bit';
}

function parseFindingTypes(raw: string | undefined): readonly FindingType[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'all') return ['logic', 'syntax', 'style'];
  const valid = new Set<FindingType>(['logic', 'syntax', 'style']);
  const out: FindingType[] = [];
  for (const part of trimmed.split(',')) {
    const p = part.trim() as FindingType;
    if (!valid.has(p)) throw new Error(`--types must be logic, syntax, style, or all, not "${raw}"`);
    if (!out.includes(p)) out.push(p);
  }
  return out.length > 0 ? out : undefined;
}

function buildLiveEngines(options: {
  readonly github: GitHubSyncAdapter;
  readonly cwd: string;
  readonly noAi: boolean;
  readonly noCache: boolean;
  readonly backend: BackendChoice;
  readonly model?: string;
  readonly thinking?: string;
  readonly quick: boolean;
  readonly noTools: boolean;
  readonly impact: 'signals' | 'model';
  readonly types?: readonly FindingType[];
  readonly contextOverride?: string;
  readonly priorResult?: ReviewCoreResult;
  readonly onCoreResult?: (result: ReviewCoreResult) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof globalThis.fetch;
}): {
  readonly reviewEngine: ReviewEngineAdapter;
  readonly storyEngine: StoryEngineAdapter;
  readonly recapEngine: RecapEngineAdapter;
  readonly note: string;
} {
  if (options.noAi) {
    return {
      reviewEngine: new HeuristicReviewEngine(options.onCoreResult ? { onCoreResult: options.onCoreResult } : {}),
      storyEngine: new HeuristicStoryEngine(),
      recapEngine: new LiveRecapEngine({ host: null, github: options.github, cwd: options.cwd }),
      note: 'deterministic (--no-ai)',
    };
  }

  let host = null;
  let modelKey = 'heuristic';
  let note = 'deterministic (no model backend detected)';
  try {
    host = createModelHost({
      backend: options.backend,
      ...(options.model ? { model: options.model } : {}),
      ...(options.thinking ? { thinking: options.thinking } : {}),
      runtime: {
        env: options.env,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      },
    });
    modelKey = `${host.backend}:${host.model ?? 'default'}:${options.thinking ?? 'default'}:${options.quick ? 'quick' : 'full'}:${options.noTools ? 'notools' : 'tools'}:${options.impact}`;
    note = `${host.backend}${host.model ? ` (${host.model})` : ''}`;
  } catch (err) {
    if (options.backend !== 'auto') throw err;
  }

  const rawReview: ReviewEngineAdapter = host
    ? new LiveReviewEngine({
        backend: host.backend,
        ...(options.model ? { model: options.model } : {}),
        ...(options.thinking ? { thinking: options.thinking } : {}),
        cwd: options.cwd,
        github: options.github,
        quick: options.quick,
        noTools: options.noTools,
        impact: options.impact,
        ...(options.types ? { types: options.types } : {}),
        ...(options.contextOverride ? { contextOverride: options.contextOverride } : {}),
        ...(options.priorResult ? { priorResult: options.priorResult } : {}),
        ...(options.onCoreResult ? { onCoreResult: options.onCoreResult } : {}),
        runtime: {
          env: options.env as NodeJS.ProcessEnv,
          ...(options.fetch ? { fetch: options.fetch } : {}),
        },
      })
    : new HeuristicReviewEngine(options.onCoreResult ? { onCoreResult: options.onCoreResult } : {});
  const rawStory: StoryEngineAdapter = host
    ? new LiveStoryEngine({ host, cwd: options.cwd })
    : new HeuristicStoryEngine();
  const rawRecap: RecapEngineAdapter = new LiveRecapEngine({
    host,
    github: options.github,
    cwd: options.cwd,
  });

  if (options.noCache || !host || options.onCoreResult) {
    return { reviewEngine: rawReview, storyEngine: rawStory, recapEngine: rawRecap, note };
  }

  const cache = new ReviewDiskCache(defaultCacheDir(options.env));
  const cached = withDiskCache({
    cache,
    modelKey,
    reviewEngine: rawReview,
    storyEngine: rawStory,
    recapEngine: rawRecap,
  });
  return { ...cached, note };
}

async function runPlainOrJson(options: {
  readonly github: GitHubSyncAdapter;
  readonly reviewEngine: ReviewEngineAdapter;
  readonly storyEngine: StoryEngineAdapter;
  readonly recapEngine: RecapEngineAdapter;
  readonly stateStore: LocalStateStore;
  readonly color: boolean;
  readonly truecolor: boolean;
  readonly ascii: boolean;
  readonly accentId: AccentId;
  readonly section: 'all' | ActiveTab;
  readonly asJson: boolean;
  readonly asComment: boolean;
  readonly statePath?: string;
  readonly getCoreResult?: () => ReviewCoreResult | undefined;
  readonly minScore: number | null;
  readonly stdout: (chunk: string) => void;
}): Promise<number> {
  const snapshot: PrSnapshot = await options.github.fetchSnapshot();
  const preliminary = buildPreliminaryReview(snapshot);
  const [review, rawStory]: readonly [ReviewResult, StoryDocument] = await Promise.all([
    options.reviewEngine.runReview(snapshot),
    options.storyEngine.generateStory(snapshot, preliminary),
  ]);
  const story: StoryDocument = reconcileStoryVerdict(rawStory, review);

  const coreResult: ReviewCoreResult = options.getCoreResult?.() ?? {
    version: 1,
    head: snapshot.pr.headSha,
    score: review.score,
    findings: review.findings.map((f) => ({
      id: f.fingerprint,
      priority: f.priority,
      type: f.type,
      path: f.path,
      line: f.line ?? 1,
      title: f.title,
      why: f.why,
      ...(f.fix ? { fix: f.fix } : {}),
      lens: f.lens,
      ...(f.check ? { check: f.check } : {}),
      ...(f.was ? { was: f.was } : {}),
    })),
    dropped: [],
    coverage: { files: snapshot.files.length, reviewed: snapshot.files.length, cached: 0, failed: [] },
    files: snapshot.files.map((f) => ({ path: f.file, lines: '' })),
    tools: [],
    impact: {
      level: review.impact.level,
      band: review.impact.band,
      by: review.impact.by,
      reasons: review.impact.reasons.map((r) => ({ ...r })),
    },
    sources: [...review.sources],
    usage: { ms: 0, runs: 0, tokens: 0, usd: 0 },
  };

  if (options.statePath) {
    await saveCoreResultAtomic(options.statePath, coreResult);
  }

  if (options.asComment) {
    options.stdout(formatPrCommentMarkdown(coreResult, story));
    if (options.minScore !== null && review.score < options.minScore) return 1;
    return 0;
  }

  const { recap, traces }: { readonly recap: RecapDocument; readonly traces: readonly unknown[] } =
    await options.recapEngine.generateRecap(snapshot);
  const prKey = `${snapshot.pr.owner}/${snapshot.pr.repo}#${snapshot.pr.number}`;
  const localState = await options.stateStore.load(prKey);
  const threads = buildInlineThreads({
    comments: snapshot.comments,
    prAuthor: snapshot.pr.author,
    resolutionByCommentId: snapshot.resolutionByCommentId,
    ...(snapshot.threadIdByCommentId ? { threadIdByCommentId: snapshot.threadIdByCommentId } : {}),
    headSha: snapshot.pr.headSha,
    lastNarratedSha: story.narratedSha,
    commits: snapshot.commits,
  });
  const round = deriveReviewRound({
    headSha: snapshot.pr.headSha,
    lastNarratedSha: story.narratedSha,
    comments: snapshot.comments,
    reviews: snapshot.reviews,
    commits: snapshot.commits,
    prAuthor: snapshot.pr.author,
    resolutionByCommentId: snapshot.resolutionByCommentId,
  });

  if (options.asJson) {
    options.stdout(
      `${JSON.stringify(
        {
          pr: snapshot.pr,
          source: snapshot.source ?? 'github',
          round,
          review,
          story,
          recap,
          traces,
          threads,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const out = formatPlainReview({
      snapshot,
      review,
      story,
      recap,
      traces: traces as Parameters<typeof formatPlainReview>[0]['traces'],
      threads,
      round,
      localState,
      color: options.color,
      truecolor: options.truecolor,
      ascii: options.ascii,
      accentId: options.accentId,
      section: options.section,
    });
    options.stdout(out);
  }

  if (options.minScore !== null && review.score < options.minScore) {
    return 1;
  }
  return 0;
}

export async function runCli(
  argv: readonly string[],
  runtime: CliRuntime = {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    env: process.env,
    cwd: process.cwd(),
  },
): Promise<number> {
  const cwd = runtime.cwd ?? process.cwd();
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        plain: { type: 'boolean', default: false },
        comment: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        'no-ai': { type: 'boolean', default: false },
        'no-cache': { type: 'boolean', default: false },
        local: { type: 'boolean', default: false },
        quick: { type: 'boolean', default: false },
        'no-tools': { type: 'boolean', default: false },
        'allow-github-writes': { type: 'boolean', default: false },
        impact: { type: 'string', default: 'signals' },
        state: { type: 'string' },
        context: { type: 'string' },
        types: { type: 'string' },
        pr: { type: 'string' },
        edit: { type: 'boolean', default: false },
        backend: { type: 'string' },
        model: { type: 'string' },
        thinking: { type: 'string' },
        base: { type: 'string' },
        poll: { type: 'string' },
        'min-score': { type: 'string' },
        'no-color': { type: 'boolean', default: false },
        ansi16: { type: 'boolean', default: false },
        ascii: { type: 'boolean', default: false },
        accent: { type: 'string' },
        tab: { type: 'string', default: 'findings' },
        'escalate-demo': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    runtime.stderr(`dad: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.values.help) {
    runtime.stdout(CLI_USAGE);
    return 0;
  }

  const loadedConfig = await loadDadConfig({ env: runtime.env });
  const cfg = loadedConfig.config;

  const rawAccent = String(parsed.values.accent ?? cfg.accent ?? 'dadcore').toLowerCase();
  if (!VALID_ACCENTS.has(rawAccent)) {
    runtime.stderr(`dad: unknown --accent "${rawAccent}". Valid: ${[...VALID_ACCENTS].join(', ')}\n`);
    return 2;
  }
  const accentId = rawAccent as AccentId;

  const rawTab = String(parsed.values.tab ?? 'findings').toLowerCase();
  if (!VALID_TABS.has(rawTab)) {
    runtime.stderr(`dad: unknown --tab "${rawTab}". Valid: findings, overview, recap\n`);
    return 2;
  }
  const initialTab = rawTab as ActiveTab;

  let backendChoice: BackendChoice = cfg.backend ?? 'auto';
  if (parsed.values.backend !== undefined) {
    try {
      backendChoice = parseBackend(String(parsed.values.backend)) ?? 'auto';
    } catch (err) {
      runtime.stderr(`dad: ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
  }
  const effectiveModel = typeof parsed.values.model === 'string' ? parsed.values.model : cfg.model;
  const effectiveThinking = typeof parsed.values.thinking === 'string' ? parsed.values.thinking : cfg.thinking;

  const rawImpact = String(parsed.values.impact ?? 'signals').toLowerCase();
  if (rawImpact !== 'signals' && rawImpact !== 'model') {
    runtime.stderr(`dad: --impact must be "signals" or "model", not "${rawImpact}"\n`);
    return 2;
  }
  const impactMode: 'signals' | 'model' = rawImpact;

  let minScore: number | null = null;
  if (parsed.values['min-score'] !== undefined) {
    const n = Number(parsed.values['min-score']);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      runtime.stderr('dad: --min-score must be an integer from 1 to 5\n');
      return 2;
    }
    minScore = n;
  }

  const pollSeconds = parsed.values.poll !== undefined ? Number(parsed.values.poll) : (cfg.pollSeconds ?? 30);
  const pollIntervalMs = Number.isFinite(pollSeconds) && pollSeconds > 0 ? Math.round(pollSeconds * 1000) : 0;

  const noColor =
    Boolean(parsed.values['no-color']) || Boolean(runtime.env['NO_COLOR']) || runtime.env['TERM'] === 'dumb';
  const color = !noColor;
  const truecolor = color && !parsed.values.ansi16 && detectTruecolor(runtime.env);
  const ascii = Boolean(parsed.values.ascii);
  let findingTypes: readonly FindingType[] | undefined;
  try {
    findingTypes = parseFindingTypes(typeof parsed.values.types === 'string' ? parsed.values.types : undefined);
  } catch (err) {
    runtime.stderr(`dad: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const statePath =
    typeof parsed.values.state === 'string' && parsed.values.state.trim() ? parsed.values.state.trim() : undefined;
  const contextOverride =
    typeof parsed.values.context === 'string' && parsed.values.context.trim()
      ? parsed.values.context.trim()
      : runtime.env['DAD_ACTION_CONTEXT']?.trim() || undefined;
  const asComment = Boolean(parsed.values.comment);
  const asJson = Boolean(parsed.values.json);
  const plain = asComment || asJson || Boolean(parsed.values.plain) || !runtime.isTTY;

  const subcommand = parsed.positionals[0];

  // 1. `dad logo`
  if (subcommand === 'logo') {
    const accent = getAccentPalette(accentId);
    const s = createStyleKit({ color, truecolor, ascii, accentId });
    const heroMoods: readonly [DadMood, string][] = [
      ['calm', 'calm'],
      ['wink', 'approved (wink)'],
      ['blocker', 'diff-appointed'],
      ['reading', 'reading'],
    ];
    const rendered = heroMoods.map(([mood, label]) => ({
      label,
      lines: renderDadPixelArt({ mood, size: 'hero', color, truecolor, ascii, accent }),
    }));
    const rows = Math.max(...rendered.map((r) => r.lines.length));
    const colW = color && !ascii ? 22 : 10;
    const out: string[] = [`${s.accentBold('dad')}  ${s.dim(`${DAD_COPY.tagline} (${accent.name})`)}`, ''];
    for (let y = 0; y < rows; y++) {
      out.push(rendered.map((r) => r.lines[y] ?? ' '.repeat(colW)).join('   '));
    }
    out.push(rendered.map((r) => r.label.padEnd(colW, ' ')).join('   '));
    if (color && !ascii) {
      const headerRendered = heroMoods.map(([mood, label]) => ({
        label,
        lines: renderDadPixelArt({ mood, size: 'header', color, truecolor, ascii, accent }),
      }));
      const headerRows = Math.max(...headerRendered.map((r) => r.lines.length));
      const headerColW = 16;
      out.push('', s.bold('Compact header size (16x12 px · 6 rows):'));
      for (let y = 0; y < headerRows; y++) {
        out.push(headerRendered.map((r) => r.lines[y] ?? ' '.repeat(headerColW)).join('   '));
      }
      out.push(headerRendered.map((r) => r.label.padEnd(headerColW, ' ')).join('   '));
    }
    out.push(
      '',
      `${s.bold('1-line reactive icons:')}  calm ${dadFaceInline('calm', ascii)}  ·  reading ${dadFaceInline('reading', ascii, 1)}  ·  blocker ${dadFaceInline('blocker', ascii)}  ·  wink ${dadFaceInline('wink', ascii)}  ·  error ${dadFaceInline('error', ascii)}`,
      `${s.dim(`Accents: ${ACCENT_PALETTES.map((p) => p.id).join(', ')} (--accent <name>, --ansi16, --ascii, --no-color)`)}`,
    );
    runtime.stdout(`${out.join('\n')}\n`);
    return 0;
  }

  // 2. `dad config [--edit]`
  if (subcommand === 'config') {
    const defaultRepo = await inferRepoFromGit(cwd);
    if (parsed.values.edit) {
      await ensureStarterConfig(loadedConfig.path);
      if (runtime.editConfigFile) {
        await runtime.editConfigFile(loadedConfig.path);
      } else {
        const editorRaw = runtime.env['VISUAL']?.trim() || runtime.env['EDITOR']?.trim() || 'vi';
        const parts = editorRaw.split(/\s+/).filter(Boolean);
        spawnSync(parts[0] ?? 'vi', [...parts.slice(1), loadedConfig.path], { stdio: 'inherit' });
      }
      const reloaded = await loadDadConfig({ path: loadedConfig.path });
      const secs = buildDashboardSections(reloaded.config, defaultRepo);
      runtime.stdout(`Saved ${loadedConfig.path} (${secs.length} dashboard tab${secs.length === 1 ? '' : 's'}).\n`);
      if (reloaded.warning) runtime.stderr(`dad: ${reloaded.warning}\n`);
      return 0;
    }
    const s = createStyleKit({ color, truecolor, ascii, accentId });
    const sections = buildDashboardSections(cfg, defaultRepo);
    const lines: string[] = [
      `${s.accentBold(`${dadFaceInline('calm', ascii)} dad config`)}`,
      `  Path:     ${loadedConfig.path}${loadedConfig.exists ? '' : ' (not created yet - run `dad config --edit`)'}`,
      `  Accent:   ${accentId}  ·  Backend: ${backendChoice}  ·  Poll: ${pollSeconds}s`,
      `  Defaults: ${cfg.includeDefaults === false ? 'disabled' : 'enabled (Needs Review, Assigned, This Repo)'}`,
      ...(loadedConfig.warning ? [`  Warning:  ${loadedConfig.warning}`] : []),
      '  Dashboard tabs:',
      ...sections.map((sec, i) => `    ${i + 1}. ${sec.title}${sec.custom ? ' [custom]' : ''}  ->  ${sec.query}`),
    ];
    runtime.stdout(`${lines.join('\n')}\n`);
    return 0;
  }

  // 3. `dad doctor`
  if (subcommand === 'doctor') {
    const s = createStyleKit({ color, truecolor, ascii, accentId });
    const doc = doctorBackends({ env: runtime.env });
    let ghStatus = 'missing (run `gh auth login` or set DIFFDAD_GITHUB_TOKEN)';
    try {
      await resolveGitHubToken({ env: runtime.env });
      ghStatus = 'authenticated';
    } catch {
      // Keep missing message.
    }
    const repo = await inferRepoFromGit(cwd);
    const sections = buildDashboardSections(cfg, repo);
    const lines: string[] = [
      `${s.accentBold(`${dadFaceInline('calm', ascii)} dad doctor`)}`,
      `  Node:         ${process.version}`,
      `  GitHub auth:  ${ghStatus}`,
      `  Git repo:     ${repo ? `${repo.owner}/${repo.repo}` : '(not in a GitHub git repo)'}`,
      `  Config file:  ${loadedConfig.path}${loadedConfig.exists ? ` (${sections.length} dashboard tabs)` : ' (default - run `dad config --edit` to customize)'}`,
      ...(loadedConfig.warning ? [`  Config warn:  ${loadedConfig.warning}`] : []),
      `  State file:   ${defaultStatePath(runtime.env)}`,
      `  Cache dir:    ${defaultCacheDir(runtime.env)}`,
      `  Auto backend: ${doc.detected ?? 'none (use --no-ai or install pi/claude/codex)'}`,
      '  Backends:',
      ...doc.entries.map((e) => `    ${e.available ? s.ok('✓') : s.dim('·')} ${e.backend.padEnd(10)} ${e.detail}`),
    ];
    runtime.stdout(`${lines.join('\n')}\n`);
    return 0;
  }

  // 3b. `dad threads --pr <ref> [--comment] [--min-score N]` (CodeRabbit thread scoring, zero LLM calls)
  if (subcommand === 'threads') {
    const defaultRepo = await inferRepoFromGit(cwd);
    const prInput =
      (typeof parsed.values.pr === 'string' ? parsed.values.pr : undefined) ?? parsed.positionals[1] ?? '';
    const target = parsePrRef(prInput, defaultRepo);
    if (!target) {
      runtime.stderr('dad threads: provide --pr <owner/repo#number | URL | number>\n');
      return 2;
    }
    let token: string;
    try {
      token = await resolveGitHubToken({ env: runtime.env });
    } catch (err) {
      runtime.stderr(`dad threads: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    const coreResult = await scoreCodeRabbitThreads({
      token,
      pr: target,
      ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
    });
    if (statePath) await saveCoreResultAtomic(statePath, coreResult);
    if (asJson) {
      runtime.stdout(`${JSON.stringify(coreResult, null, 2)}\n`);
    } else {
      runtime.stdout(formatPrCommentMarkdown(coreResult));
    }
    if (minScore !== null && coreResult.score < minScore) return 1;
    return 0;
  }

  // 3c. `dad post inline --state <file> --base <ref> --pr <ref>` (zero model calls; publishes deduped inline review)
  if (subcommand === 'post' && parsed.positionals[1] === 'inline') {
    if (!statePath) {
      runtime.stderr('dad post inline: --state <path> is required\n');
      return 2;
    }
    const defaultRepo = await inferRepoFromGit(cwd);
    const prInput =
      (typeof parsed.values.pr === 'string' ? parsed.values.pr : undefined) ?? parsed.positionals[2] ?? '';
    const target = parsePrRef(prInput, defaultRepo);
    if (!target) {
      runtime.stderr('dad post inline: provide --pr <owner/repo#number | URL | number>\n');
      return 2;
    }
    const prior = await loadPriorCoreResult(statePath);
    if (!prior) {
      runtime.stderr(`dad post inline: could not read valid review result JSON at "${statePath}"\n`);
      return 2;
    }
    let token: string;
    try {
      token = await resolveGitHubToken({ env: runtime.env });
    } catch (err) {
      runtime.stderr(`dad post inline: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    const localDiffAdapter = new LocalGitSyncAdapter({
      cwd,
      ...(typeof parsed.values.base === 'string' ? { base: parsed.values.base } : {}),
      includeWorkingTree: false,
    });
    const localSnap = await localDiffAdapter.fetchSnapshot();
    const rawDiff = localSnap.rawDiff ?? synthesizeUnifiedDiff(localSnap.files);
    const outcome = await postInlineFromState({
      token,
      pr: target,
      result: prior,
      rawDiff,
      ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
    });
    runtime.stdout(
      `Posted ${outcome.posted} inline comment(s) (skipped ${outcome.skipped} duplicate(s), ${outcome.fallback} in summary): ${outcome.url}\n`,
    );
    return 0;
  }

  const runDemo = async (
    returnToDashboard = false,
    activeAccent: AccentId = accentId,
  ): Promise<{
    readonly code: number;
    readonly exitReason: 'back' | 'quit';
  }> => {
    const bundle = buildDemoFixture({
      escalateSuppressedChapter: Boolean(parsed.values['escalate-demo']),
    });
    const github = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const stateStore = new MemoryStateStore();
    if (plain) {
      const code = await runPlainOrJson({
        github,
        reviewEngine: engines.reviewEngine,
        storyEngine: engines.storyEngine,
        recapEngine: engines.recapEngine,
        stateStore,
        color,
        truecolor,
        ascii,
        accentId: activeAccent,
        section: parsed.values.plain ? 'all' : initialTab,
        asJson,
        asComment,
        ...(statePath ? { statePath } : {}),
        minScore,
        stdout: runtime.stdout,
      });
      return { code, exitReason: 'quit' };
    }
    const io = runtime.createIO
      ? runtime.createIO({ color, truecolor, ascii })
      : createProcessTuiIO({ color, truecolor, ascii });
    const session = await startDadTui({
      io,
      github,
      reviewEngine: engines.reviewEngine,
      storyEngine: engines.storyEngine,
      recapEngine: engines.recapEngine,
      stateStore,
      initialTab,
      accentId: activeAccent,
      demoMode: true,
      returnToDashboard,
      targetLabel: 'workos/authkit-node#412 (demo)',
      backendNote: 'offline fixture',
      preloadRecap: false,
      ...(runtime.openBrowser ? { openBrowser: runtime.openBrowser } : {}),
    });
    const outcome = await session.done;
    if (!returnToDashboard) runtime.stdout(`${DAD_COPY.tagline}\n`);
    return { code: 0, exitReason: outcome.exitReason };
  };

  // 3d. `dad mcp [--allow-github-writes]` (stdio JSON-RPC 2.0 MCP server)
  if (subcommand === 'mcp') {
    return runDadMcpStdio({
      cwd,
      env: runtime.env,
      allowGithubWrites: Boolean(parsed.values['allow-github-writes']),
      defaultBackend: backendChoice,
      ...(effectiveModel ? { defaultModel: effectiveModel } : {}),
      ...(effectiveThinking ? { defaultThinking: effectiveThinking } : {}),
      defaultNoAi: Boolean(parsed.values['no-ai']),
      ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
    });
  }

  // 4. `dad demo`
  if (subcommand === 'demo') {
    return (await runDemo(false)).code;
  }

  const runTarget = async (
    github: GitHubSyncAdapter,
    stateStore: LocalStateStore,
    livePollMs: number,
    returnToDashboard = false,
    activeAccent: AccentId = accentId,
    targetMeta?: { readonly label: string; readonly title?: string },
  ): Promise<{ readonly code: number; readonly exitReason: 'back' | 'quit' }> => {
    const priorResult = statePath ? await loadPriorCoreResult(statePath) : undefined;
    let capturedCoreResult: ReviewCoreResult | undefined;
    const engines = buildLiveEngines({
      github,
      cwd,
      noAi: Boolean(parsed.values['no-ai']),
      noCache: Boolean(parsed.values['no-cache']),
      backend: backendChoice,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveThinking ? { thinking: effectiveThinking } : {}),
      quick: Boolean(parsed.values.quick),
      noTools: Boolean(parsed.values['no-tools']),
      impact: impactMode,
      ...(findingTypes ? { types: findingTypes } : {}),
      ...(contextOverride ? { contextOverride } : {}),
      ...(priorResult ? { priorResult } : {}),
      ...(statePath || asComment
        ? {
            onCoreResult: (r) => {
              capturedCoreResult = r;
            },
          }
        : {}),
      env: runtime.env,
      ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
    });

    if (plain) {
      const code = await runPlainOrJson({
        github,
        reviewEngine: engines.reviewEngine,
        storyEngine: engines.storyEngine,
        recapEngine: engines.recapEngine,
        stateStore,
        color,
        truecolor,
        ascii,
        accentId: activeAccent,
        section: parsed.values.plain ? 'all' : initialTab,
        asJson,
        asComment,
        ...(statePath ? { statePath } : {}),
        getCoreResult: () => capturedCoreResult,
        minScore,
        stdout: runtime.stdout,
      });
      return { code, exitReason: 'quit' };
    }

    const io = runtime.createIO
      ? runtime.createIO({ color, truecolor, ascii })
      : createProcessTuiIO({ color, truecolor, ascii });
    const session = await startDadTui({
      io,
      github,
      reviewEngine: engines.reviewEngine,
      storyEngine: engines.storyEngine,
      recapEngine: engines.recapEngine,
      stateStore,
      initialTab,
      accentId: activeAccent,
      demoMode: false,
      returnToDashboard,
      ...(targetMeta?.label ? { targetLabel: targetMeta.label } : {}),
      ...(targetMeta?.title ? { targetTitle: targetMeta.title } : {}),
      backendNote: engines.note,
      preloadRecap: false,
      progressiveReview: !parsed.values['no-ai'],
      pollIntervalMs: livePollMs,
      ...(runtime.openBrowser ? { openBrowser: runtime.openBrowser } : {}),
    });
    const outcome = await session.done;
    if (!returnToDashboard) runtime.stdout(`${DAD_COPY.tagline}\n`);
    return { code: 0, exitReason: outcome.exitReason };
  };

  // 5. `dad local` or `dad --local` or `--base` with `--comment`/`--state` (CI detached worktree review)
  if (
    subcommand === 'local' ||
    parsed.values.local ||
    (!subcommand && (typeof parsed.values.base === 'string' || asComment || Boolean(statePath)))
  ) {
    const github = new LocalGitSyncAdapter({
      cwd,
      ...(typeof parsed.values.base === 'string' ? { base: parsed.values.base } : {}),
      includeWorkingTree: !(asComment || Boolean(statePath)),
    });
    return (
      await runTarget(github, new FileStateStore(defaultStatePath(runtime.env)), 0, false, accentId, {
        label: `local branch${typeof parsed.values.base === 'string' ? ` (vs ${parsed.values.base})` : ''}`,
      })
    ).code;
  }

  // 6. Explicit PR reference: `dad <url | owner/repo#123 | #123 | 123>`
  const defaultRepo = await inferRepoFromGit(cwd);
  let targetPr: ParsedPrRef | null = null;
  if (subcommand) {
    targetPr = parsePrRef(subcommand, defaultRepo);
    if (!targetPr) {
      runtime.stderr(
        `dad: unrecognized command or PR reference "${subcommand}". Try \`dad\`, \`dad demo\`, \`dad local\`, \`dad config\`, \`dad doctor\`, or \`dad owner/repo#123\`.\n`,
      );
      return 2;
    }
  }

  if (targetPr) {
    let token: string;
    try {
      token = await resolveGitHubToken({ env: runtime.env });
    } catch (err) {
      runtime.stderr(`dad: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    const github = new GhGitHubSyncAdapter({
      token,
      owner: targetPr.owner,
      repo: targetPr.repo,
      number: targetPr.number,
      ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
    });
    return (
      await runTarget(github, new FileStateStore(defaultStatePath(runtime.env)), pollIntervalMs, false, accentId, {
        label: `${targetPr.owner}/${targetPr.repo}#${targetPr.number}`,
      })
    ).code;
  }

  // 7. Bare `dad`: non-TTY/plain falls back to demo report; TTY opens the persistent tabbed Dashboard TUI.
  if (plain) {
    return (await runDemo(false)).code;
  }

  let token: string | null = null;
  try {
    token = await resolveGitHubToken({ env: runtime.env });
  } catch {
    token = null;
  }
  const stateStore = new FileStateStore(defaultStatePath(runtime.env));
  const memory = createDashboardMemory(accentId);
  const backendLabel = parsed.values['no-ai']
    ? 'deterministic (--no-ai)'
    : backendChoice === 'auto'
      ? (doctorBackends({ env: runtime.env }).detected ?? 'deterministic')
      : backendChoice;

  let currentConfig = loadedConfig;
  while (true) {
    const io = runtime.createIO
      ? runtime.createIO({ color, truecolor, ascii })
      : createProcessTuiIO({ color, truecolor, ascii });
    const choice = await runDashboard({
      io,
      token,
      configPath: currentConfig.path,
      initialConfig: currentConfig.config,
      ...(currentConfig.warning ? { configWarning: currentConfig.warning } : {}),
      repo: defaultRepo,
      stateStore,
      backendLabel,
      accentId: memory.accentId ?? accentId,
      memory,
      ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
      ...(runtime.fetchSection ? { fetchSection: runtime.fetchSection } : {}),
      ...(runtime.editConfigFile ? { editConfigFile: runtime.editConfigFile } : {}),
      ...(runtime.openBrowser ? { openBrowser: runtime.openBrowser } : {}),
    });

    if (choice.kind === 'quit') {
      runtime.stdout(`${DAD_COPY.tagline}\n`);
      return 0;
    }

    const activeAccent = memory.accentId ?? accentId;
    let res: { readonly code: number; readonly exitReason: 'back' | 'quit' };
    if (choice.kind === 'demo') {
      res = await runDemo(true, activeAccent);
    } else if (choice.kind === 'local') {
      const localAdapter = new LocalGitSyncAdapter({
        cwd,
        ...(typeof parsed.values.base === 'string' ? { base: parsed.values.base } : {}),
      });
      res = await runTarget(localAdapter, stateStore, 0, true, activeAccent, {
        label: `local branch${typeof parsed.values.base === 'string' ? ` (vs ${parsed.values.base})` : ''}`,
      });
    } else {
      if (!token) {
        runtime.stderr('dad: GitHub token required to open remote PR.\n');
        return 1;
      }
      const ghAdapter = new GhGitHubSyncAdapter({
        token,
        owner: choice.pr.owner,
        repo: choice.pr.repo,
        number: choice.pr.number,
        ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
      });
      res = await runTarget(ghAdapter, stateStore, pollIntervalMs, true, activeAccent, {
        label: `${choice.pr.owner}/${choice.pr.repo}#${choice.pr.number}`,
        ...(choice.title ? { title: choice.title } : {}),
      });
    }

    if (res.exitReason === 'quit') {
      runtime.stdout(`${DAD_COPY.tagline}\n`);
      return res.code;
    }
    // Refresh config in case it changed before returning to the dashboard.
    currentConfig = await loadDadConfig({ path: currentConfig.path });
  }
}
