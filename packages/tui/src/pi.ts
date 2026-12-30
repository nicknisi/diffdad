import { execFile, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { highFive, type HighFiveFinding, type HighFiveReviewResult } from './high-five.ts';

const execFileAsync = promisify(execFile);

const STATUS = 'review';
const WIDGET = 'dad';
const MESSAGE_TYPE = 'dad-review';
const TICK_MS = 65;
const QUIP_HOLD_TICKS = 50;
const RAIL_MAX = 22;
const COMPACT_FINDINGS = 5;
const PLAIN_PREVIEW_LINES = 12;

// Strip ANSI CSI/OSC sequences and control chars so untrusted model or diff text can never corrupt Pi's TUI.
const ANSI_RE = /\u001b(?:\[[0-9;?]*[A-Za-z]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

export type ActiveTab = 'overview' | 'findings' | 'recap';

export interface PiTheme {
  fg(color: string, text: string): string;
  bg(color: string, text: string): string;
  bold(text: string): string;
}

export interface PiTui {
  requestRender(): void;
}

export interface WidgetComponent {
  render(width: number): string[];
  invalidate(): void;
  dispose?(): void;
}

export interface PiMessageRenderOptions {
  readonly expanded: boolean;
  readonly outputPad?: number;
  keyHint?(key: string, label: string): string;
}

export interface PiToolRenderContext {
  readonly isError?: boolean;
  keyHint?(key: string, label: string): string;
}

export interface PiCommandContext {
  readonly cwd?: string;
  readonly hasUI?: boolean;
  readonly mode?: string;
  readonly model?: unknown;
  isIdle?(): boolean;
  waitForIdle?(): Promise<void>;
  isProjectTrusted?(): boolean;
  readonly modelRegistry?: {
    complete(
      model: unknown,
      request: {
        readonly systemPrompt: string;
        readonly messages: readonly { readonly role: string; readonly content: string; readonly timestamp: number }[];
      },
      options?: { readonly signal?: AbortSignal },
    ): Promise<{
      readonly stopReason: string;
      readonly content: string | readonly { readonly type: string; readonly text?: string }[];
    }>;
  };
  readonly ui?: {
    notify(message: string, level?: 'info' | 'warning' | 'error'): void;
    setStatus?(key: string, text: string | undefined): void;
    setWidget?(
      key: string,
      widget: ((tui: PiTui, theme: PiTheme) => WidgetComponent) | readonly string[] | undefined,
      options?: { readonly placement?: 'aboveEditor' | 'belowEditor' },
    ): void;
    confirm?(title: string, message: string, options?: { readonly signal?: AbortSignal }): Promise<boolean>;
  };
}

export interface PiToolUpdate {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly details?: Record<string, unknown>;
}

export interface PiExtensionAPI {
  on?(event: string, handler: (event: unknown, ctx: PiCommandContext) => void | Promise<void>): void;
  getActiveTools?(): string[];
  getAllTools?(): readonly { readonly name: string }[];
  setActiveTools?(names: string[]): void;
  sendMessage?(
    message: {
      readonly customType: string;
      readonly content: string;
      readonly display: boolean;
      readonly details?: Record<string, unknown>;
    },
    options?: { readonly triggerTurn?: boolean },
  ): void;
  sendUserMessage?(content: string): void;
  registerMessageRenderer?(
    customType: string,
    renderer: (
      message: {
        readonly content: string | readonly { readonly type: string; readonly text?: string }[];
        readonly details?: Record<string, unknown>;
      },
      options: PiMessageRenderOptions,
      theme: PiTheme,
    ) => WidgetComponent,
  ): void;
  registerCommand(
    name: string,
    spec: {
      readonly description: string;
      getArgumentCompletions?(
        prefix: string,
      ): { readonly value: string; readonly label: string; readonly description?: string }[] | null;
      handler(args: string, ctx: PiCommandContext): Promise<void> | void;
    },
  ): void;
  registerTool?(spec: {
    readonly name: string;
    readonly label: string;
    readonly exposure?: 'direct' | 'deferred' | 'codemode' | 'model-only' | 'hidden';
    readonly description: string;
    readonly promptSnippet?: string;
    readonly promptGuidelines?: readonly string[];
    readonly parameters: Record<string, unknown>;
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: (update: PiToolUpdate) => void,
      ctx?: PiCommandContext,
    ): Promise<{
      readonly content: readonly { readonly type: 'text'; readonly text: string }[];
      readonly details?: Record<string, unknown>;
    }>;
    renderCall?(args: Record<string, unknown>, theme: PiTheme): WidgetComponent;
    renderResult?(
      result: {
        readonly content: readonly { readonly type: string; readonly text?: string }[];
        readonly details?: Record<string, unknown>;
      },
      options: { readonly expanded: boolean; readonly isPartial: boolean },
      theme: PiTheme,
      context: PiToolRenderContext,
    ): WidgetComponent;
  }): void;
}

// --- Structured Report & Progress Types -------------------------------------

export interface ProgressEvent {
  readonly stage: string;
  readonly label: string;
  readonly state: 'start' | 'done' | 'fail';
}

export interface ActiveStage {
  readonly stage: string;
  readonly label: string;
  readonly startedAt: number;
}

export interface CompletedStage {
  readonly stage: string;
  readonly label: string;
  readonly state: 'done' | 'fail';
  readonly ms: number;
}

export interface ProgressSnapshot {
  readonly startedAt: number;
  readonly initialLabel: string;
  readonly active: readonly ActiveStage[];
  readonly completed: readonly CompletedStage[];
}

export interface DadFinding {
  readonly priority: 'P0' | 'P1' | 'P2' | string;
  readonly type?: string;
  readonly path: string;
  readonly line?: number;
  readonly title: string;
  readonly why: string;
  readonly fix?: string;
  readonly lens: string;
  readonly check?: string;
  readonly was?: string;
  readonly fingerprint: string;
}

export interface DadPostResult {
  readonly mode: 'summary' | 'inline' | string;
  readonly url: string;
  readonly updated?: boolean;
  readonly posted?: number;
  readonly skipped?: number;
  readonly fallback?: number;
}

export interface DadJsonReport {
  readonly pr: {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly title: string;
    readonly branch: string;
    readonly base: string;
    readonly headSha: string;
    readonly additions: number;
    readonly deletions: number;
    readonly changedFiles: number;
    readonly url: string;
  };
  readonly source: string;
  readonly review: {
    readonly head: string;
    readonly score: number;
    readonly impact: {
      readonly level: number;
      readonly band: string;
      readonly by: string;
      readonly reasons: readonly { readonly signal: string; readonly detail: string; readonly from: string }[];
    };
    readonly effort?: {
      readonly minutes: number;
      readonly level: string;
      readonly totalLines: number;
    };
    readonly findings: readonly DadFinding[];
    readonly sources: readonly string[];
  };
  readonly story?: {
    readonly prTitle: string;
    readonly tldr: string;
    readonly verdict: string;
    readonly chapters: readonly {
      readonly id: string;
      readonly title: string;
      readonly brief: string;
      readonly risk: string;
      readonly suppress?: boolean;
    }[];
  };
  readonly recap?: {
    readonly goal: string;
    readonly stateOfPlay: {
      readonly done: readonly string[];
      readonly wip: readonly string[];
      readonly notStarted: readonly string[];
    };
  };
  readonly posted?: DadPostResult;
  readonly usage?: { readonly runs: number; readonly ms: number };
  readonly coverage?: { readonly files: number; readonly reviewed: number; readonly cached: number };
  readonly scope?: {
    readonly kind: string;
    readonly label: string;
    readonly base: string;
    readonly baseRef: string;
    readonly pr?: string;
  };
}

interface ReviewDetails {
  report?: DadJsonReport;
  posted?: DadPostResult;
  progress?: ProgressSnapshot;
  section?: 'all' | ActiveTab;
}

export interface ToolParams {
  target?: string;
  pr?: string;
  base?: string;
  section?: 'all' | ActiveTab;
  post?: 'none' | 'summary' | 'inline';
  types?: string;
  impact?: 'signals' | 'model';
  context?: string;
  model?: string;
  thinking?: string;
  backend?: string;
  quick?: boolean;
  sweep?: boolean;
  fresh?: boolean;
  noTools?: boolean;
  noPreferences?: boolean;
  noAi?: boolean;
  verbose?: boolean;
  threads?: boolean;
}

// --- Whimsical Stage Quips & Completions ------------------------------------

const STAGE_QUIPS: Record<string, readonly string[]> = {
  starting: ['Warming up the side-eye', 'Squinting at the diff'],
  pr: ['Checking out the receipts', 'Pulling down the PR'],
  local: ['Reading the local diff', 'Sizing up the branch'],
  effort: ['Measuring twice', 'Weighing the change'],
  rules: ['Checking the house rules', 'Reading base-commit guidelines'],
  review: ['Side-eyeing the diff', 'Hunting for quiet bugs', 'Reading between the lines', 'Checking the edge cases'],
  verify: [
    'Taking a second look',
    'Fact-checking the blockers',
    'Making sure we are not crying wolf',
    'Double-checking the receipts',
  ],
  story: ['Drafting the walkthrough', 'Ordering chapters by risk'],
  recap: ['Connecting the dots', 'Summarizing session intent'],
  impact: ['Weighing the blast radius', 'Sizing up what is at stake'],
  post: ['Pinning notes to the PR', 'Delivering the verdict'],
  threads: ['Tallying CodeRabbit threads', 'Reading the comment trail'],
};

const DEFAULT_QUIP = 'Taking a closer look';

type CompletionOption = { readonly label: string; readonly insert: string; readonly description: string };

const SUBCOMMAND_COMPLETIONS: readonly CompletionOption[] = [
  { label: 'doctor', insert: 'doctor', description: 'Check local backend setup, GitHub auth, and model lineup' },
  { label: 'models', insert: 'models', description: 'Show or update the per-role reviewer lineup' },
  { label: 'show', insert: 'show', description: 'Show the saved review without running a model' },
  { label: 'findings', insert: 'findings', description: 'List saved open findings with numbers and IDs' },
  { label: 'fix', insert: 'fix ', description: 'Ask this agent to fix selected findings: 1, 1,3, P1 or all' },
  { label: 'dismiss', insert: 'dismiss ', description: 'Dismiss a finding by number or ID' },
  { label: 'again', insert: 'again', description: 'Run the last review again with saved options' },
  { label: 'history', insert: 'history', description: 'List recent saved reviews' },
  { label: 'status', insert: 'status', description: 'Show saved review state and staleness without a model' },
  { label: 'post', insert: 'post ', description: 'Post the last saved review to GitHub (summary or inline)' },
  { label: 'threads', insert: 'threads', description: 'Score open CodeRabbit review threads (no model)' },
  { label: 'review', insert: 'review', description: 'Force a review run' },
  { label: 'demo', insert: 'demo', description: 'Run the offline demo PR fixture ($0 spend)' },
];

const FLAG_COMPLETIONS: readonly CompletionOption[] = [
  { label: '--pr', insert: '--pr ', description: 'Pull request number, owner/repo#n, URL, or current' },
  { label: '--base', insert: '--base ', description: 'Override the automatic local base' },
  { label: '--post', insert: '--post ', description: 'Post to PR: summary or inline' },
  { label: '--inline', insert: '--inline', description: 'Shorthand for --post inline' },
  { label: '--impact', insert: '--impact ', description: 'Score impact 1-5: signals or model' },
  { label: '--types', insert: '--types ', description: 'Finding types: logic, syntax, style, or all' },
  { label: '--quick', insert: '--quick', description: 'Use one logic reviewer instead of three' },
  { label: '--sweep', insert: '--sweep', description: 'Run one fresh thorough review without edits' },
  { label: '--fresh', insert: '--fresh', description: 'Skip cache and re-review everything' },
  { label: '--verbose', insert: '--verbose', description: 'Include full second-look confirmations and notes' },
  { label: '--model', insert: '--model ', description: 'Model id for review sessions' },
  { label: '--thinking', insert: '--thinking ', description: 'Thinking level for review sessions' },
  {
    label: '--backend',
    insert: '--backend ',
    description: 'Model backend: auto, pi, claude, codex, anthropic, openai',
  },
  { label: '--no-tools', insert: '--no-tools', description: 'Review from diff alone without read/grep/find' },
  { label: '--no-ai', insert: '--no-ai', description: 'Deterministic heuristic mode ($0 spend)' },
  { label: '--no-preferences', insert: '--no-preferences', description: 'Skip personal preference notes' },
  { label: '--context', insert: '--context ', description: 'Describe what this change is meant to do' },
];

const FLAG_VALUE_COMPLETIONS: Record<string, readonly CompletionOption[]> = {
  '--post': [
    { label: 'summary', insert: 'summary', description: 'Upsert one sticky summary comment' },
    { label: 'inline', insert: 'inline', description: 'Post inline review threads + summary' },
  ],
  '--impact': [
    { label: 'signals', insert: 'signals', description: 'Deterministic diff signals (no extra session)' },
    { label: 'model', insert: 'model', description: 'Signals plus one rubric model session' },
  ],
  '--types': [
    { label: 'logic', insert: 'logic', description: 'Bugs and logic issues only (default)' },
    { label: 'all', insert: 'all', description: 'Logic, syntax, and style findings' },
    { label: 'syntax', insert: 'syntax', description: 'Syntax and API misuse notes' },
    { label: 'style', insert: 'style', description: 'Style and consistency notes' },
  ],
  '--thinking': [
    { label: 'off', insert: 'off', description: 'Disable reasoning' },
    { label: 'minimal', insert: 'minimal', description: 'Minimal reasoning' },
    { label: 'low', insert: 'low', description: 'Low reasoning' },
    { label: 'medium', insert: 'medium', description: 'Medium reasoning (default)' },
    { label: 'high', insert: 'high', description: 'High reasoning' },
    { label: 'xhigh', insert: 'xhigh', description: 'Extra-high reasoning' },
    { label: 'max', insert: 'max', description: 'Maximum reasoning' },
  ],
  '--backend': [
    { label: 'auto', insert: 'auto', description: 'Auto-detect CLI or API key (default)' },
    { label: 'pi', insert: 'pi', description: 'Isolated pi -p sessions' },
    { label: 'claude', insert: 'claude', description: 'Isolated Claude Code CLI sessions' },
    { label: 'codex', insert: 'codex', description: 'Isolated Codex CLI sessions' },
    { label: 'anthropic', insert: 'anthropic', description: 'Direct Anthropic Messages API' },
    { label: 'openai', insert: 'openai', description: 'Direct OpenAI-compatible API' },
  ],
};

const TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: {
      type: 'string',
      description: 'Optional PR ref (owner/repo#123, URL, #123, or "current"), "demo", or empty for local branch diff.',
    },
    pr: {
      type: 'string',
      description: 'Pull request number, owner/repo#number, GitHub URL, or "current" for the current branch PR.',
    },
    base: {
      type: 'string',
      description: 'Git base ref for local changes (default: current PR base or Git default). Cannot be used with pr.',
    },
    section: {
      type: 'string',
      enum: ['all', 'overview', 'findings', 'recap'],
      description: 'Which section to emphasize (default: findings when reviewing, all for full walkthrough).',
    },
    post: {
      type: 'string',
      enum: ['none', 'summary', 'inline'],
      description:
        'Post the review to the PR: "none" (default), "summary" (upsert one sticky comment), or "inline" (inline hunk review threads + summary).',
    },
    types: {
      type: 'string',
      description: 'Finding types: "logic" (default), "all", or comma-separated list of logic, syntax, style.',
    },
    impact: {
      type: 'string',
      enum: ['signals', 'model'],
      description: 'Score impact 1 to 5 ("signals" is deterministic code; "model" adds one rubric session).',
    },
    context: {
      type: 'string',
      description: 'What this change is meant to do (defaults to PR title and body when reviewing a PR).',
    },
    model: { type: 'string', description: 'Model id override for review sessions.' },
    thinking: { type: 'string', description: 'Thinking level for review sessions (default: medium).' },
    backend: { type: 'string', description: 'Model backend: auto, pi, claude, codex, anthropic, openai.' },
    quick: {
      type: 'boolean',
      description: 'Use one general logic reviewer instead of three. Still verifies blockers.',
    },
    sweep: { type: 'boolean', description: 'Run one fresh thorough review without edits. Incompatible with quick.' },
    fresh: { type: 'boolean', description: 'Bypass on-disk cache and re-review everything.' },
    noTools: { type: 'boolean', description: 'Review from the diff alone without read/grep/find tools.' },
    noPreferences: { type: 'boolean', description: 'Skip personal preference notes, keeping repository rules.' },
    noAi: { type: 'boolean', description: 'Skip model calls and return deterministic heuristic output ($0 spend).' },
    verbose: { type: 'boolean', description: 'Include full second-look confirmations and syntax/style note details.' },
    threads: {
      type: 'boolean',
      description: 'Score CodeRabbit open review threads on the PR with no model instead of running a review.',
    },
  },
};

// --- Text, ANSI, & Layout Helpers -------------------------------------------

function sanitize(text: string): string {
  return text
    .replace(ANSI_RE, '')
    .replace(/\t/g, '  ')
    .replace(/\p{Cc}/gu, '');
}

function oneLine(text: string): string {
  return sanitize(text.replace(ANSI_RE, '').replace(/[\r\n]+/g, ' ')).trim();
}

export function formatElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const totalSec = Math.floor(safe / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs < 10 ? `0${secs}` : secs}s`;
}

function charWidth(cp: number): number {
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  ) {
    return 0;
  }
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3040 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

function visWidth(styled: string): number {
  let width = 0;
  for (const ch of styled.replace(ANSI_RE, '')) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charWidth(cp);
  }
  return width;
}

function fitLine(styled: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (visWidth(styled) <= maxWidth) return styled;
  const target = Math.max(0, maxWidth - 1);
  let out = '';
  let vis = 0;
  let i = 0;
  let hasAnsi = false;
  while (i < styled.length) {
    if (styled[i] === '\u001b') {
      ANSI_RE.lastIndex = i;
      const match = ANSI_RE.exec(styled);
      if (match && match.index === i) {
        out += match[0];
        hasAnsi = true;
        i += match[0].length;
        continue;
      }
    }
    const cp = styled.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const w = charWidth(cp);
    if (vis + w > target) break;
    out += ch;
    vis += w;
    i += ch.length;
  }
  return `${out}…${hasAnsi ? '\u001b[22;39m' : ''}`;
}

function wrapPlain(text: string, width: number): string[] {
  const limit = Math.max(12, width);
  const clean = oneLine(text);
  const lines: string[] = [];
  let line = '';
  let used = 0;
  for (const [token] of clean.matchAll(/\s*\S+/g)) {
    let part = token;
    if (line && used + visWidth(part) > limit) {
      lines.push(line);
      line = '';
      used = 0;
      part = part.trimStart();
    }
    for (const ch of part) {
      const size = charWidth(ch.codePointAt(0) ?? 32);
      if (used + size > limit) {
        lines.push(line);
        line = '';
        used = 0;
      }
      line += ch;
      used += size;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function cachedComponent(renderLines: (width: number) => string[]): WidgetComponent {
  let cachedWidth: number | undefined;
  let cached: string[] | undefined;
  return {
    render(width: number): string[] {
      if (cached && cachedWidth === width) return cached;
      cachedWidth = width;
      cached = renderLines(width);
      return cached;
    },
    invalidate(): void {
      cachedWidth = undefined;
      cached = undefined;
    },
  };
}

function boxMessageLines(lines: readonly string[], outputPad: number, width: number, theme: PiTheme): string[] {
  const pad = Math.max(0, Math.min(outputPad, Math.floor(Math.max(0, width - 1) / 2)));
  const prefix = ' '.repeat(pad);
  const inner = Math.max(1, width - pad * 2);
  const bg = (row: string): string => {
    const fill = ' '.repeat(Math.max(0, width - visWidth(row)));
    return theme.bg('customMessageBg', `${row}${fill}`);
  };
  const blank = bg('');
  return [blank, ...lines.map((line) => bg(`${prefix}${fitLine(line, inner)}`)), blank];
}

function normalizeStage(stage: string): string {
  if (stage.startsWith('verify') || stage === 'second-look') return 'verify';
  if (stage.startsWith('review')) return 'review';
  return stage;
}

/** Return a brand-appropriate dry quip for a review stage, rotating slowly as `tick` advances. */
export function whimsicalStage(stage: string, tick = 0): string {
  const quips = STAGE_QUIPS[normalizeStage(stage)];
  if (!quips || quips.length === 0) return DEFAULT_QUIP;
  const index = Math.floor(Math.max(0, tick) / QUIP_HOLD_TICKS) % quips.length;
  return quips[index] ?? quips[0] ?? DEFAULT_QUIP;
}

function eyeGlyph(tick: number): { eye: string; blinking: boolean; unitPos: number } {
  const unitPos = (1 - Math.cos(tick * 0.14)) / 2;
  const blinking = tick % 48 >= 46;
  const eye = blinking ? '-' : unitPos < 0.35 ? '◐' : unitPos > 0.65 ? '◑' : '◔';
  return { eye, blinking, unitPos };
}

function styledDadEyes(tick: number, theme: PiTheme): string {
  const { eye, blinking } = eyeGlyph(tick);
  const pupil = theme.bold(theme.fg(blinking ? 'dim' : 'text', eye));
  return `${theme.fg('accent', '(')}${pupil}${theme.fg('accent', '≈')}${pupil}${theme.fg('accent', ')')}`;
}

function cometRail(unitPos: number, len: number, theme: PiTheme): string {
  const center = unitPos * (len - 1);
  let out = '';
  for (let i = 0; i < len; i++) {
    const d = Math.abs(i - center);
    if (d < 1.2) out += theme.bold(theme.fg('accent', '━'));
    else if (d < 2.6) out += theme.fg('accent', d < 2.0 ? '━' : '╸');
    else out += theme.fg('borderMuted', '─');
  }
  return out;
}

function isLogicFinding(f: DadFinding): boolean {
  return !f.type || f.type === 'logic';
}

function orderedFindings(findings: readonly DadFinding[]): DadFinding[] {
  const rank: Record<string, number> = { P0: 0, P1: 1, P2: 2 };
  const byRank = (a: DadFinding, b: DadFinding): number =>
    (rank[a.priority] ?? 2) - (rank[b.priority] ?? 2) || a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0);
  return [...findings.filter(isLogicFinding).sort(byRank), ...findings.filter((f) => !isLogicFinding(f)).sort(byRank)];
}

function scoreMeta(score: number): { color: 'success' | 'accent' | 'warning' | 'error'; vibe: string } {
  if (score >= 5) return { color: 'success', vibe: 'ship it' };
  if (score === 4) return { color: 'accent', vibe: 'nearly there' };
  if (score === 3) return { color: 'warning', vibe: 'hold up' };
  if (score === 2) return { color: 'error', vibe: 'needs fixes' };
  return { color: 'error', vibe: 'hard stop' };
}

function resultMascot(report: DadJsonReport, theme: PiTheme): string {
  if (report.review.score >= 5 && report.review.findings.length === 0) {
    return theme.bold(theme.fg('success', '(◎≈^)'));
  }
  const hasP0 = report.review.findings.some((f) => isLogicFinding(f) && f.priority === 'P0');
  if (hasP0) return theme.bold(theme.fg('error', '(ಠ≈ಠ)'));
  const hasP1 = report.review.findings.some((f) => isLogicFinding(f) && f.priority === 'P1');
  if (hasP1) return theme.bold(theme.fg('warning', '(ಠ≈ಠ)'));
  return theme.bold(theme.fg('accent', '(◑≈◑)'));
}

function shortSha(head: string): string {
  return head.replace(/^([0-9a-f]{12})[0-9a-f]{28}(?![0-9a-f])/i, '$1');
}

function formatPostSummary(posted: DadPostResult): string {
  const url = oneLine(posted.url);
  if (posted.mode === 'summary') {
    return `${posted.updated ? 'updated' : 'posted'} PR summary: ${url}`;
  }
  const parts = [`${posted.posted ?? 0} inline`];
  if ((posted.skipped ?? 0) > 0) parts.push(`${posted.skipped} already open`);
  if ((posted.fallback ?? 0) > 0) parts.push(`${posted.fallback} in summary`);
  return `posted review (${parts.join(', ')}): ${url}`;
}

export function renderProgressLines(
  snapshot: ProgressSnapshot,
  tick: number,
  width: number,
  theme: PiTheme,
  showRail: boolean,
): string[] {
  const lines: string[] = [];
  const elapsed = formatElapsed(Date.now() - snapshot.startedAt);
  const { eye, unitPos } = eyeGlyph(tick);

  if (showRail) {
    const eyes = styledDadEyes(tick, theme);
    const wordmark = width >= 44 ? ` ${theme.bold(theme.fg('toolTitle', 'dad'))}` : '';
    const reserved = 2 + 5 + (wordmark ? 4 : 0) + 1 + 2 + elapsed.length + 1;
    const railLen = Math.max(8, Math.min(RAIL_MAX, width - reserved));
    const rail = cometRail(unitPos, railLen, theme);
    lines.push(fitLine(`  ${eyes}${wordmark} ${rail}  ${theme.fg('dim', elapsed)}`, width));
  }

  for (const done of snapshot.completed.slice(-3)) {
    const icon = done.state === 'done' ? theme.fg('success', '✓') : theme.fg('error', '✗');
    const color = done.state === 'done' ? 'muted' : 'error';
    lines.push(
      fitLine(`  ${icon} ${theme.fg(color, oneLine(done.label))}  ${theme.fg('dim', formatElapsed(done.ms))}`, width),
    );
  }

  const activeGlyph = theme.fg('accent', eye === '-' ? '◔' : eye);
  const hasLensSubstage = snapshot.active.some((item) => item.stage.startsWith('review:'));
  const visibleActive = hasLensSubstage ? snapshot.active.filter((item) => item.stage !== 'review') : snapshot.active;
  if (visibleActive.length === 0) {
    const finishing = snapshot.completed.length > 0;
    const quip = finishing ? 'Wrapping up the verdict' : whimsicalStage('starting', tick);
    const detail = finishing ? 'finalizing' : oneLine(snapshot.initialLabel);
    lines.push(fitLine(`  ${activeGlyph} ${theme.fg('text', quip)} ${theme.fg('dim', `(${detail})`)}`, width));
  } else {
    for (const item of visibleActive) {
      const quip = whimsicalStage(item.stage, tick);
      lines.push(
        fitLine(`  ${activeGlyph} ${theme.fg('text', quip)} ${theme.fg('dim', `(${oneLine(item.label)})`)}`, width),
      );
    }
  }
  return lines;
}

export function renderReviewLines(
  report: DadJsonReport,
  posted: DadPostResult | undefined,
  expanded: boolean,
  width: number,
  theme: PiTheme,
  expandHint: string,
  section?: 'all' | ActiveTab,
): string[] {
  const lines: string[] = [];
  const review = report.review;
  const meta = scoreMeta(review.score);
  const ordered = orderedFindings(review.findings);
  const blocking = ordered.filter((f) => isLogicFinding(f) && f.priority !== 'P2').length;
  const noteCount = ordered.filter((f) => !isLogicFinding(f)).length;
  const headlineParts: string[] = [];
  if (blocking === 0) headlineParts.push('nothing blocking');
  else headlineParts.push(`${blocking} blocking ${blocking === 1 ? 'finding' : 'findings'}`);
  if (noteCount > 0) headlineParts.push(`${noteCount} ${noteCount === 1 ? 'note' : 'notes'}`);
  const targetLabel =
    report.pr.number > 0 ? `${report.pr.owner}/${report.pr.repo}#${report.pr.number}` : report.pr.branch || 'local';
  headlineParts.push(oneLine(targetLabel));

  lines.push(
    fitLine(
      `${resultMascot(report, theme)}  ${theme.bold(theme.fg(meta.color, `${review.score}/5 ${meta.vibe}`))}  ${theme.fg('text', headlineParts.join(' · '))}`,
      width,
    ),
  );

  const metaBits: string[] = [];
  if (review.head) metaBits.push(theme.fg('dim', oneLine(shortSha(review.head))));
  const fileCount = report.coverage?.files ?? report.pr.changedFiles;
  const reviewedCount = report.coverage ? report.coverage.reviewed + report.coverage.cached : fileCount;
  const cachedCount = report.coverage?.cached ?? 0;
  metaBits.push(
    theme.fg(
      'muted',
      `${reviewedCount}/${fileCount} ${fileCount === 1 ? 'file' : 'files'}${cachedCount > 0 ? ` (${cachedCount} cached)` : ''}`,
    ),
  );
  if (review.effort) {
    metaBits.push(theme.fg('dim', `~${review.effort.minutes}m ${review.effort.level}`));
  }
  const ic = review.impact.band === 'low' ? 'success' : review.impact.band === 'medium' ? 'warning' : 'error';
  metaBits.push(theme.fg(ic, `impact ${review.impact.level}/5 ${review.impact.band}`));
  if (report.usage && (report.usage.runs > 0 || report.usage.ms > 0)) {
    const runs = `${report.usage.runs} ${report.usage.runs === 1 ? 'session' : 'sessions'}`;
    metaBits.push(theme.fg('dim', `${runs} · ${formatElapsed(report.usage.ms)}`));
  }
  lines.push(fitLine(metaBits.join(theme.fg('dim', ' · ')), width));

  if (report.scope) {
    const scopeText =
      report.scope.kind === 'pr'
        ? `PR ${oneLine(report.scope.label)} against ${oneLine(report.scope.base)}`
        : `branch ${oneLine(report.scope.label)} against ${oneLine(report.scope.baseRef)}`;
    lines.push(fitLine(theme.fg('dim', scopeText), width));
  }

  const effectivePost = posted ?? report.posted;
  if (effectivePost) {
    lines.push(fitLine(`${theme.fg('success', '✓')} ${theme.fg('muted', formatPostSummary(effectivePost))}`, width));
  }

  if (report.story?.tldr && (section === 'all' || section === 'overview' || expanded)) {
    for (const row of wrapPlain(`TL;DR (${report.story.verdict.toUpperCase()}): ${report.story.tldr}`, width - 2)) {
      lines.push(fitLine(`  ${theme.fg('muted', row)}`, width));
    }
  }

  const visible = expanded ? ordered : ordered.slice(0, COMPACT_FINDINGS);
  for (const finding of visible) {
    const isLogic = isLogicFinding(finding);
    const badge = !isLogic
      ? theme.fg('dim', (finding.type ?? 'note').padEnd(6))
      : finding.priority === 'P0'
        ? theme.bold(theme.fg('error', 'P0'))
        : finding.priority === 'P1'
          ? theme.bold(theme.fg('warning', 'P1'))
          : theme.fg('accent', 'P2');
    const loc = theme.fg('muted', `${oneLine(finding.path)}:${finding.line ?? '?'}`);
    const title = expanded
      ? theme.bold(theme.fg('text', oneLine(finding.title)))
      : theme.fg('text', oneLine(finding.title));
    const tag =
      isLogic && finding.priority !== 'P2' && finding.check
        ? ` ${theme.fg('success', '[verified]')}`
        : finding.was
          ? ` ${theme.fg('dim', `(was ${finding.was})`)}`
          : '';
    const id = theme.fg('dim', finding.fingerprint.slice(0, 8));
    lines.push(fitLine(`  ${id}  ${badge}  ${loc}  ${title}${tag}`, width));
    if (expanded) {
      const bodyW = width - 6;
      const detail = finding.fix ? `${finding.why} Fix: ${finding.fix}` : finding.why;
      for (const row of wrapPlain(detail, bodyW)) {
        lines.push(fitLine(`      ${theme.fg('muted', row)}`, width));
      }
      if (finding.check) {
        for (const row of wrapPlain(`second look: ${finding.check}`, bodyW)) {
          lines.push(fitLine(`      ${theme.fg('dim', row)}`, width));
        }
      }
    }
  }

  if (expanded) {
    if (report.story && report.story.chapters.length > 0) {
      lines.push('');
      lines.push(fitLine(theme.fg('muted', 'Story chapters'), width));
      for (const ch of report.story.chapters.filter((c) => !c.suppress).slice(0, 6)) {
        lines.push(fitLine(`  ${theme.fg('accent', ch.risk.padEnd(6))} ${theme.fg('text', oneLine(ch.title))}`, width));
        for (const row of wrapPlain(ch.brief, width - 6)) {
          lines.push(fitLine(`      ${theme.fg('dim', row)}`, width));
        }
      }
    }
    if (review.impact.reasons.length > 0) {
      lines.push('');
      lines.push(
        fitLine(
          `${theme.fg('muted', 'Impact')}  ${theme.bold(theme.fg(ic, `${review.impact.level}/5 ${review.impact.band}`))}`,
          width,
        ),
      );
      for (const reason of review.impact.reasons) {
        lines.push(fitLine(`  ${theme.fg('dim', `${oneLine(reason.signal)}: ${oneLine(reason.detail)}`)}`, width));
      }
    }
    if (review.sources.length > 0) {
      lines.push(fitLine(theme.fg('dim', `Sources: ${review.sources.join(', ')}`), width));
    }
  } else {
    const hiddenCount = ordered.length - visible.length;
    const hasMore =
      hiddenCount > 0 ||
      ordered.length > 0 ||
      review.impact.reasons.length > 0 ||
      Boolean(report.story?.chapters.length);
    if (hasMore) {
      const parts: string[] = [];
      if (hiddenCount > 0) parts.push(`+${hiddenCount} more`);
      if (expandHint) parts.push(expandHint);
      if (parts.length > 0) lines.push(fitLine(`  ${theme.fg('dim', parts.join(' · '))}`, width));
    }
  }

  return lines;
}

function renderPlainLines(
  text: string,
  expanded: boolean,
  width: number,
  theme: PiTheme,
  expandHint: string,
  isError = false,
): string[] {
  const mascot = isError ? theme.bold(theme.fg('error', '(×_×)')) : theme.bold(theme.fg('accent', '(◑≈◑)'));
  const rawLines = text
    .split('\n')
    .map((line) => sanitize(line))
    .filter((line, idx, all) => line.length > 0 || (idx > 0 && idx < all.length - 1));
  if (rawLines.length <= 1) {
    const single = rawLines[0] ?? (isError ? 'Review failed' : 'Done');
    const color = isError ? 'error' : 'text';
    return [fitLine(`${mascot} ${theme.bold(theme.fg('toolTitle', 'dad'))}  ${theme.fg(color, single)}`, width)];
  }
  const lines = [fitLine(`${mascot} ${theme.bold(theme.fg('toolTitle', 'dad'))}`, width)];
  const shown = expanded ? rawLines : rawLines.slice(0, PLAIN_PREVIEW_LINES);
  const bodyColor = isError ? 'error' : 'toolOutput';
  for (const row of shown) lines.push(fitLine(`  ${theme.fg(bodyColor, row)}`, width));
  const hidden = rawLines.length - shown.length;
  if (hidden > 0) {
    const hint = expandHint ? ` · ${expandHint}` : '';
    lines.push(fitLine(`  ${theme.fg('dim', `+${hidden} more lines${hint}`)}`, width));
  }
  return lines;
}

function formatReportPlainText(report: DadJsonReport, section: 'all' | ActiveTab): string {
  const lines: string[] = [];
  const label =
    report.pr.number > 0
      ? `${report.pr.owner}/${report.pr.repo}#${report.pr.number}`
      : `${report.pr.branch} (vs ${report.pr.base})`;
  lines.push(`dad review · ${label}`);
  lines.push(
    `Score: ${report.review.score}/5 · Impact: ${report.review.impact.level}/5 (${report.review.impact.band}) · Head: ${shortSha(report.review.head)}`,
  );
  if (report.posted) {
    lines.push(`Posted: ${formatPostSummary(report.posted)}`);
  }

  if (report.story && (section === 'all' || section === 'overview')) {
    lines.push('');
    lines.push(`## PR Story (${report.story.verdict.toUpperCase()})`);
    if (report.story.tldr) lines.push(report.story.tldr);
    for (const ch of report.story.chapters.filter((c) => !c.suppress)) {
      lines.push(`- [${ch.risk}] ${ch.title}: ${ch.brief}`);
    }
  }

  if (section === 'all' || section === 'findings') {
    lines.push('');
    lines.push('## Verified Findings');
    const ordered = orderedFindings(report.review.findings);
    if (ordered.length === 0) {
      lines.push('No findings.');
    } else {
      for (const f of ordered) {
        const badge = isLogicFinding(f) ? f.priority : (f.type ?? 'note');
        const loc = `${f.path}:${f.line ?? '?'}`;
        const tag = f.check ? ' [verified]' : f.was ? ` (was ${f.was})` : '';
        lines.push(`- ${f.fingerprint.slice(0, 8)} [${badge}] ${loc} — ${f.title}${tag}`);
        lines.push(`  ${f.why}${f.fix ? ` Fix: ${f.fix}` : ''}`);
        if (f.check) lines.push(`  Second look: ${f.check}`);
      }
    }
  }

  if (report.recap && (section === 'all' || section === 'recap')) {
    lines.push('');
    lines.push('## PR Recap');
    if (report.recap.goal) lines.push(`Goal: ${report.recap.goal}`);
    if (report.recap.stateOfPlay.done.length > 0) {
      lines.push(`Done: ${report.recap.stateOfPlay.done.join('; ')}`);
    }
    if (report.recap.stateOfPlay.wip.length > 0) {
      lines.push(`WIP: ${report.recap.stateOfPlay.wip.join('; ')}`);
    }
  }

  return sanitize(lines.join('\n')).trimEnd();
}

function summarizeCallArgs(args: ToolParams): string {
  const parts: string[] = [];
  if (args.threads) parts.push('threads');
  const pr = args.pr !== undefined ? oneLine(String(args.pr)) : '';
  const target = args.target !== undefined ? oneLine(String(args.target)) : '';
  const base = args.base !== undefined ? oneLine(String(args.base)) : '';
  if (pr) parts.push(/^\d+$/.test(pr) ? `PR #${pr}` : `PR ${pr}`);
  else if (target) parts.push(target);
  else if (base) parts.push(`base ${base}`);
  else if (!args.threads) parts.push('branch');
  if (args.section && args.section !== 'findings') parts.push(`--tab=${args.section}`);
  if (args.post && args.post !== 'none') parts.push(`--post=${oneLine(String(args.post))}`);
  if (args.impact) parts.push(`--impact=${oneLine(String(args.impact))}`);
  if (args.types) parts.push(`--types=${oneLine(String(args.types))}`);
  if (args.quick && !args.threads) parts.push('--quick');
  if (args.sweep && !args.threads) parts.push('--sweep');
  if (args.fresh) parts.push('--fresh');
  if (args.noAi) parts.push('--no-ai');
  if (args.noTools) parts.push('--no-tools');
  if (args.verbose) parts.push('--verbose');
  if (args.model) parts.push(`--model=${oneLine(String(args.model))}`);
  if (args.thinking) parts.push(`--thinking=${oneLine(String(args.thinking))}`);
  return parts.join(' ');
}

function extractMessageText(content: string | readonly { readonly type: string; readonly text?: string }[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter(
      (block): block is { readonly type: 'text'; readonly text: string } =>
        block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('\n');
}

// --- Binary Resolution & Streaming Runner -----------------------------------

function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDadBinary(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = env['DAD_BIN']?.trim();
  if (override) return override;

  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, `dad-${process.platform}-${process.arch}`),
    resolve(here, '..', '..', '..', 'blood', 'dad'),
    resolve(here, '..', '..', 'blood', 'dad'),
    join(env['HOME'] ?? '', '.local', 'bin', 'dad'),
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return 'dad';
}

export interface RunDadResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type DadRunner = (
  argv: readonly string[],
  options: {
    readonly cwd: string;
    readonly signal?: AbortSignal;
    readonly onProgress?: (event: ProgressEvent) => void;
  },
) => Promise<RunDadResult>;

export function spawnDadBinary(
  argv: readonly string[],
  options: {
    readonly cwd: string;
    readonly signal?: AbortSignal;
    readonly onProgress?: (event: ProgressEvent) => void;
  },
): Promise<RunDadResult> {
  return new Promise((resolveRun, rejectRun) => {
    if (options.signal?.aborted) {
      rejectRun(new Error('Aborted'));
      return;
    }
    const bin = resolveDadBinary();
    const child = spawn(bin, [...argv], {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrLines: string[] = [];
    let stderrBuf = '';
    let settled = false;
    let killTimer: ReturnType<typeof globalThis.setTimeout> | undefined;

    const cleanupAbort = (): void => {
      if (killTimer !== undefined) {
        globalThis.clearTimeout(killTimer);
        killTimer = undefined;
      }
      options.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killTimer = globalThis.setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 500);
      if (typeof killTimer === 'object' && killTimer !== null && 'unref' in killTimer) {
        killTimer.unref();
      }
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const handleStderrLine = (rawLine: string): void => {
      const line = rawLine.trim();
      if (!line) return;
      if (line.startsWith('{') && line.endsWith('}')) {
        try {
          const parsed = JSON.parse(line) as { type?: unknown; stage?: unknown; label?: unknown; state?: unknown };
          if (
            parsed.type === 'progress' &&
            typeof parsed.stage === 'string' &&
            typeof parsed.label === 'string' &&
            (parsed.state === 'start' || parsed.state === 'done' || parsed.state === 'fail')
          ) {
            options.onProgress?.({ stage: parsed.stage, label: parsed.label, state: parsed.state });
            return;
          }
        } catch {
          // not progress JSON, treat as regular stderr
        }
      }
      stderrLines.push(rawLine);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      let nl = stderrBuf.indexOf('\n');
      while (nl !== -1) {
        handleStderrLine(stderrBuf.slice(0, nl));
        stderrBuf = stderrBuf.slice(nl + 1);
        nl = stderrBuf.indexOf('\n');
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      rejectRun(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      if (stderrBuf.trim()) handleStderrLine(stderrBuf);
      if (options.signal?.aborted) {
        rejectRun(new Error('Aborted'));
        return;
      }
      resolveRun({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: stderrLines.join('\n').trim(),
      });
    });
  });
}

// --- Command Tokenizer, Argv Builder, & Completions -------------------------

/** Split a command string into argv tokens, respecting single/double quotes and backslash escapes. */
export function tokenize(input: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let hasToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? '';
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i] ?? '';
      } else if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      hasToken = true;
      current += input[++i] ?? '';
    } else if (ch === '"' || ch === "'") {
      hasToken = true;
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      hasToken = true;
      current += ch;
    }
  }
  if (hasToken) out.push(current);
  return out;
}

export function looksLikePrRef(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === 'current') return true;
  if (/^#?\d+$/.test(trimmed)) return true;
  if (/^[^/\s]+\/[^#\s]+#\d+$/.test(trimmed)) return true;
  if (/^https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/i.test(trimmed)) return true;
  return false;
}

const NON_REVIEW_SUBCOMMANDS = new Set([
  'doctor',
  'models',
  'show',
  'findings',
  'fix',
  'dismiss',
  'history',
  'status',
  'post',
  'threads',
  'config',
  'logo',
]);

/** Bare refs are review targets; follow-up actions default to the last review. */
export function argvOf(args: string): string[] {
  const words = tokenize(args);
  const first = words[0];
  if (first === 'fix' || first === 'dismiss') {
    if (first === 'fix' && words.some((arg) => /^--(?:editor|copy|print|backend|model|thinking)(?:=|$)/.test(arg))) {
      throw new Error('/review fix uses this agent. Use the dad CLI for output or model overrides.');
    }
    if (!words.some((arg) => /^--(?:base|pr|last)(?:=|$)/.test(arg))) words.push('--last');
    return words;
  }
  if (
    !first ||
    first.startsWith('-') ||
    first === 'demo' ||
    first === 'local' ||
    first === 'again' ||
    first === 'review' ||
    NON_REVIEW_SUBCOMMANDS.has(first)
  ) {
    return words;
  }
  return [looksLikePrRef(first) ? '--pr' : '--base', ...words];
}

/** Context-aware argument completions for `/review` and `/dad`, preserving earlier tokens in `value`. */
export function completeReviewArgs(
  argumentPrefix: string,
): { value: string; label: string; description?: string }[] | null {
  const match = /^(.*?)(\S*)$/.exec(argumentPrefix);
  const before = match?.[1] ?? '';
  const current = match?.[2] ?? '';

  const eq = /^(--(?:post|impact|types|thinking|backend)=)(.*)$/.exec(current);
  if (eq) {
    const flagPrefix = eq[1] ?? '';
    const valuePrefix = (eq[2] ?? '').toLowerCase();
    const flagName = flagPrefix.slice(0, -1);
    const options = FLAG_VALUE_COMPLETIONS[flagName] ?? [];
    const items = options
      .filter((opt) => opt.label.toLowerCase().startsWith(valuePrefix))
      .map((opt) => ({
        value: `${before}${flagPrefix}${opt.label}`,
        label: `${flagPrefix}${opt.label}`,
        description: opt.description,
      }));
    return items.length > 0 ? items : null;
  }

  const prior = tokenize(before);
  const prev = prior.at(-1);
  let candidates: readonly CompletionOption[];

  if (prev && prev in FLAG_VALUE_COMPLETIONS) {
    candidates = FLAG_VALUE_COMPLETIONS[prev] ?? [];
  } else if (prior.length === 1 && prior[0] === 'post' && !current.startsWith('-')) {
    candidates = FLAG_VALUE_COMPLETIONS['--post'] ?? [];
  } else if (prior.length === 0) {
    candidates = [...SUBCOMMAND_COMPLETIONS, ...FLAG_COMPLETIONS];
  } else {
    const used = new Set(prior.map((tok) => tok.split('=')[0]));
    const selection = prior[0] === 'fix' || prior[0] === 'dismiss';
    candidates = FLAG_COMPLETIONS.filter(
      (opt) => !used.has(opt.label) && (!selection || opt.label === '--base' || opt.label === '--pr'),
    );
  }

  const lower = current.toLowerCase();
  const items = candidates
    .filter((opt) => opt.label.toLowerCase().startsWith(lower))
    .map((opt) => ({
      value: `${before}${opt.insert}`,
      label: opt.label,
      description: opt.description,
    }));
  return items.length > 0 ? items : null;
}

/** Build CLI argv from typed `dad_review` tool parameters. */
export function toolArgv(params: ToolParams): string[] {
  const argv: string[] = [];
  if (params.threads) {
    argv.push('threads');
    const pr = params.pr ?? params.target;
    if (pr) argv.push('--pr', pr);
    if (params.post && params.post !== 'none') argv.push(`--post=${params.post}`);
    if (params.verbose) argv.push('--verbose');
    argv.push('--json', '--no-color', '--progress-jsonl');
    return argv;
  }

  const target = params.target?.trim() ?? '';
  if (target === 'demo') {
    argv.push('demo');
  } else if (params.pr) {
    argv.push('--pr', params.pr);
  } else if (target) {
    argv.push(looksLikePrRef(target) ? '--pr' : '--base', target);
  } else if (params.base) {
    argv.push('--base', params.base);
  } else {
    argv.push('local');
  }

  if (params.post && params.post !== 'none') argv.push(`--post=${params.post}`);
  if (params.types) argv.push('--types', params.types);
  if (params.impact) argv.push('--impact', params.impact);
  if (params.context) argv.push(`--context=${params.context}`);
  if (params.model) argv.push('--model', params.model);
  if (params.thinking) argv.push('--thinking', params.thinking);
  if (params.backend) argv.push('--backend', params.backend);
  if (params.quick) argv.push('--quick');
  if (params.sweep) argv.push('--sweep');
  if (params.fresh) argv.push('--fresh');
  if (params.noTools) argv.push('--no-tools');
  if (params.noPreferences) argv.push('--no-preferences');
  if (params.noAi) argv.push('--no-ai');
  if (params.verbose) argv.push('--verbose');

  const section = params.section;
  if (section && section !== 'all') {
    argv.push('--tab', section);
  }
  argv.push('--json', '--no-color', '--progress-jsonl');
  return argv;
}

function isJsonReport(value: unknown): value is DadJsonReport {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<DadJsonReport>;
  return Boolean(v.pr && v.review && typeof v.review.score === 'number' && Array.isArray(v.review.findings));
}

function prepareCommandArgv(
  baseArgv: readonly string[],
  section: 'all' | ActiveTab,
): { readonly argv: string[]; readonly expectJsonReport: boolean; readonly isFix: boolean } {
  const first = baseArgv[0];
  if (first === 'fix') {
    return { argv: [...baseArgv, '--print', '--no-color'], expectJsonReport: false, isFix: true };
  }
  if (first === 'show') {
    const out = [...baseArgv, '--no-color'];
    if (!out.includes('--json')) out.push('--json');
    return { argv: out, expectJsonReport: true, isFix: false };
  }
  if (first === 'threads') {
    const out = [...baseArgv, '--no-color', '--progress-jsonl'];
    if (!out.includes('--json')) out.push('--json');
    return { argv: out, expectJsonReport: true, isFix: false };
  }
  if (first && NON_REVIEW_SUBCOMMANDS.has(first)) {
    const out = [...baseArgv, '--no-color'];
    if (first === 'post') out.push('--progress-jsonl');
    return { argv: out, expectJsonReport: false, isFix: false };
  }

  // Review runs (`local`, `demo`, `again`, `review`, `--pr`, `--base`, or bare flags)
  const out = [...baseArgv];
  const hasPrArg = out.some((tok) => tok === '--pr' || tok.startsWith('--pr='));
  if (out.length === 0 || (first && first.startsWith('-') && !hasPrArg)) {
    out.unshift('local');
  }
  const hasExplicitFormat = out.includes('--plain') || out.includes('--comment') || out.includes('--json');
  const expectJsonReport = !out.includes('--plain') && !out.includes('--comment');
  if (!hasExplicitFormat) out.push('--json');
  if (!out.includes('--no-color')) out.push('--no-color');
  if (!out.includes('--progress-jsonl')) out.push('--progress-jsonl');
  if (section !== 'all' && !out.includes('--tab')) {
    out.push('--tab', section);
  }
  return { argv: out, expectJsonReport, isFix: false };
}

// --- Animated Above-Editor Widget Manager -----------------------------------

interface ActiveRun {
  readonly ctx: PiCommandContext;
  readonly startedAt: number;
  initialLabel: string;
  readonly active: Map<string, ActiveStage>;
  readonly completed: CompletedStage[];
  tick: number;
  timer?: ReturnType<typeof globalThis.setInterval> | undefined;
  requestRender?: (() => void) | undefined;
}

function createIndicatorManager() {
  const runs: ActiveRun[] = [];

  const stopTimer = (run: ActiveRun): void => {
    if (run.timer !== undefined) {
      globalThis.clearInterval(run.timer);
      run.timer = undefined;
    }
    run.requestRender = undefined;
  };

  const snapshotOf = (run: ActiveRun): ProgressSnapshot => ({
    startedAt: run.startedAt,
    initialLabel: run.initialLabel,
    active: [...run.active.values()],
    completed: [...run.completed],
  });

  const statusLineFor = (run: ActiveRun): string => {
    const current = [...run.active.values()].at(-1);
    if (!current) {
      if (run.completed.length > 0) return '(◑≈◑) dad: Wrapping up the verdict…';
      return `(◑≈◑) dad: ${whimsicalStage('starting')} (${run.initialLabel})…`;
    }
    return `(◑≈◑) dad: ${whimsicalStage(current.stage)} (${oneLine(current.label)})…`;
  };

  const mountWidget = (run: ActiveRun): void => {
    const { ctx } = run;
    const hasUI = ctx.hasUI ?? Boolean(ctx.ui);
    if (!hasUI || !ctx.ui) return;
    ctx.ui.setStatus?.(STATUS, statusLineFor(run));
    const useTuiWidget = typeof ctx.ui.setWidget === 'function' && (ctx.mode === 'tui' || ctx.mode === undefined);
    if (!useTuiWidget) return;
    stopTimer(run);
    ctx.ui.setWidget?.(
      WIDGET,
      (tui, theme) => {
        run.requestRender = () => tui.requestRender();
        run.timer = globalThis.setInterval(() => {
          run.tick += 1;
          tui.requestRender();
        }, TICK_MS);
        if (typeof run.timer === 'object' && run.timer !== null && 'unref' in run.timer) {
          run.timer.unref();
        }
        return {
          render: (width: number) => renderProgressLines(snapshotOf(run), run.tick, width, theme, true),
          invalidate: () => {},
          dispose: () => stopTimer(run),
        };
      },
      { placement: 'aboveEditor' },
    );
  };

  const start = (ctx: PiCommandContext, initialLabel: string) => {
    const run: ActiveRun = {
      ctx,
      startedAt: Date.now(),
      initialLabel,
      active: new Map(),
      completed: [],
      tick: 0,
    };
    runs.push(run);
    mountWidget(run);

    return {
      setInitialLabel(label: string): void {
        run.initialLabel = label;
        if (runs.at(-1) === run && (ctx.hasUI ?? Boolean(ctx.ui))) {
          ctx.ui?.setStatus?.(STATUS, statusLineFor(run));
          run.requestRender?.();
        }
      },
      emit(event: ProgressEvent): ProgressSnapshot {
        const now = Date.now();
        if (event.state === 'start') {
          const existing = run.active.get(event.stage);
          run.active.set(event.stage, {
            stage: event.stage,
            label: event.label,
            startedAt: existing?.startedAt ?? now,
          });
        } else {
          const existing = run.active.get(event.stage);
          run.active.delete(event.stage);
          run.completed.push({
            stage: event.stage,
            label: event.label,
            state: event.state,
            ms: existing ? Math.max(0, now - existing.startedAt) : 0,
          });
        }
        if (runs.at(-1) === run && (ctx.hasUI ?? Boolean(ctx.ui))) {
          ctx.ui?.setStatus?.(STATUS, statusLineFor(run));
          run.requestRender?.();
        }
        return snapshotOf(run);
      },
      finish(): void {
        stopTimer(run);
        const idx = runs.indexOf(run);
        if (idx === -1) return;
        const wasTop = idx === runs.length - 1;
        runs.splice(idx, 1);
        if (!wasTop) return;
        const next = runs.at(-1);
        if (next) {
          mountWidget(next);
          return;
        }
        if (ctx.hasUI ?? Boolean(ctx.ui)) {
          if (typeof ctx.ui?.setWidget === 'function' && (ctx.mode === 'tui' || ctx.mode === undefined)) {
            ctx.ui.setWidget(WIDGET, undefined);
          }
          ctx.ui?.setStatus?.(STATUS, undefined);
        }
      },
    };
  };

  const clearAll = (ctx?: PiCommandContext): void => {
    if (runs.length === 0) return;
    const lastCtx = ctx ?? runs.at(-1)?.ctx;
    while (runs.length > 0) {
      const run = runs.pop();
      if (run) stopTimer(run);
    }
    if (lastCtx && (lastCtx.hasUI ?? Boolean(lastCtx.ui))) {
      if (typeof lastCtx.ui?.setWidget === 'function' && (lastCtx.mode === 'tui' || lastCtx.mode === undefined)) {
        lastCtx.ui.setWidget(WIDGET, undefined);
      }
      lastCtx.ui?.setStatus?.(STATUS, undefined);
    }
  };

  return { start, clearAll };
}

// --- Extension Registration -------------------------------------------------

/**
 * Pi coding agent extension entrypoint for `dad`.
 * Registers `/review`, `/dad`, `/story`, `/recap`, `/high-five`, custom score card renderer,
 * animated above-editor progress widget, and the `dad_review` tool.
 */
export function registerDadExtension(pi: PiExtensionAPI, runner: DadRunner = spawnDadBinary): void {
  const indicator = createIndicatorManager();
  let activeHighFive: AbortController | undefined;

  pi.on?.('session_shutdown', (_event, ctx) => {
    activeHighFive?.abort();
    indicator.clearAll(ctx);
  });

  pi.on?.('session_start', () => {
    if (
      typeof pi.getActiveTools !== 'function' ||
      typeof pi.getAllTools !== 'function' ||
      typeof pi.setActiveTools !== 'function'
    ) {
      return;
    }
    const active = pi.getActiveTools();
    if (active.includes('tool_search') || active.includes('dad_review')) return;
    if (pi.getAllTools().some((tool) => tool.name === 'dad_review')) {
      pi.setActiveTools([...active, 'dad_review']);
    }
  });

  pi.registerMessageRenderer?.(MESSAGE_TYPE, (message, options, theme) => {
    const details = (message.details ?? {}) as ReviewDetails;
    const expandHint = options.keyHint?.('app.tools.expand', 'to expand') ?? 'ctrl+o to expand';
    const pad = Math.max(0, options.outputPad ?? 1);
    if (details.report) {
      const { report, posted, section } = details;
      return cachedComponent((width) => {
        const inner = Math.max(20, width - pad * 2);
        return boxMessageLines(
          renderReviewLines(report, posted, options.expanded, inner, theme, expandHint, section),
          pad,
          width,
          theme,
        );
      });
    }
    const text = extractMessageText(message.content);
    return cachedComponent((width) => {
      const inner = Math.max(20, width - pad * 2);
      return boxMessageLines(renderPlainLines(text, options.expanded, inner, theme, expandHint), pad, width, theme);
    });
  });

  const deliverMessage = (ctx: PiCommandContext, content: string, details?: ReviewDetails): void => {
    if (typeof pi.sendMessage === 'function') {
      pi.sendMessage(
        {
          customType: MESSAGE_TYPE,
          content,
          display: true,
          ...(details ? { details: details as Record<string, unknown> } : {}),
        },
        { triggerTurn: false },
      );
      return;
    }
    ctx.ui?.notify(content, 'info');
  };

  const runSlashCommand = async (rawArgs: string, section: 'all' | ActiveTab, ctx: PiCommandContext): Promise<void> => {
    const cwd = ctx.cwd ?? process.cwd();
    const busy = typeof ctx.isIdle === 'function' && !ctx.isIdle();
    const progress = indicator.start(ctx, busy ? 'waiting for turn to finish' : 'starting');
    try {
      await ctx.waitForIdle?.();
      if (busy) progress.setInitialLabel('reading diff');

      const parsedArgv = argvOf(rawArgs);
      const { argv, expectJsonReport, isFix } = prepareCommandArgv(parsedArgv, section);

      const res = await runner(argv, {
        cwd,
        onProgress: (ev) => {
          progress.emit(ev);
        },
      });

      if (res.code !== 0) {
        throw new Error(res.stderr || res.stdout.trim() || `dad exited with code ${res.code}`);
      }

      if (isFix) {
        const prompt = res.stdout.trim();
        if (!prompt) throw new Error('No fix prompt generated');
        await ctx.waitForIdle?.();
        if (typeof pi.sendUserMessage === 'function') {
          pi.sendUserMessage(prompt);
          return;
        }
        deliverMessage(ctx, prompt);
        return;
      }

      if (expectJsonReport) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.stdout);
        } catch {
          parsed = undefined;
        }
        if (isJsonReport(parsed)) {
          const text = formatReportPlainText(parsed, section);
          deliverMessage(ctx, text, {
            report: parsed,
            ...(parsed.posted ? { posted: parsed.posted } : {}),
            section,
          });
          return;
        }
      }

      deliverMessage(ctx, sanitize(res.stdout).trimEnd() || 'Done');
    } catch (error) {
      const hasUI = ctx.hasUI ?? Boolean(ctx.ui);
      if (!hasUI || !ctx.ui) throw error;
      ctx.ui.notify(`Review failed: ${oneLine(error instanceof Error ? error.message : String(error))}`, 'error');
    } finally {
      progress.finish();
    }
  };

  pi.registerCommand('dad', {
    description:
      'Run combined dad PR story, verified findings, and recap: /dad [base | pr | demo | show | findings | fix | dismiss | again | history | status | post | threads | doctor | models]',
    getArgumentCompletions: completeReviewArgs,
    handler: (args, ctx) => runSlashCommand(args, 'all', ctx),
  });

  pi.registerCommand('review', {
    description:
      'Review a branch or PR: /review [base | pr | show | findings | fix | dismiss | again | history | status | post | threads | doctor | models] [--sweep]',
    getArgumentCompletions: completeReviewArgs,
    handler: (args, ctx) => runSlashCommand(args, 'findings', ctx),
  });

  pi.registerCommand('story', {
    description: 'Run dad martini-glass semantic story overview on current branch or PR',
    getArgumentCompletions: completeReviewArgs,
    handler: (args, ctx) => runSlashCommand(args, 'overview', ctx),
  });

  pi.registerCommand('recap', {
    description: 'Run dad PR recap and verified local session intent',
    getArgumentCompletions: completeReviewArgs,
    handler: (args, ctx) => runSlashCommand(args, 'recap', ctx),
  });

  pi.registerCommand('high-five', {
    description: 'Review, test and fix local changes, up to five reviews: /high-five [base]',
    async handler(args, ctx) {
      if (activeHighFive) {
        ctx.ui?.notify('/high-five is already running', 'warning');
        return;
      }
      const { signal } = (activeHighFive = new AbortController());
      const cwd = ctx.cwd ?? process.cwd();
      try {
        await ctx.waitForIdle?.();
        if (signal.aborted) return;
        const model = ctx.model;
        const report = await highFive(
          args.trim(),
          {
            cwd,
            signal,
            git: async (gitArgs, dir) => {
              const { stdout } = await execFileAsync('git', [...gitArgs], {
                cwd: dir ?? cwd,
                signal,
                maxBuffer: 16 * 1024 * 1024,
              });
              return stdout;
            },
            configFingerprint: async () => {
              const cfgPath = join(
                process.env['XDG_CONFIG_HOME']?.trim() || join(process.env['HOME'] ?? '', '.config'),
                'dad',
                'config.json',
              );
              return readFile(cfgPath, 'utf8').catch(() => '');
            },
            runReview: async ({ base, statePath, signal: runSignal }): Promise<HighFiveReviewResult> => {
              const argv = ['local', '--json', '--no-color', '--tab', 'findings', '--state', statePath];
              if (base) argv.push('--base', base);
              const res = await runner(argv, { cwd, ...(runSignal ? { signal: runSignal } : {}) });
              if (res.code !== 0) {
                throw new Error(res.stderr || res.stdout.trim() || `dad exited with code ${res.code}`);
              }
              const parsed = JSON.parse(res.stdout) as DadJsonReport;
              const baseRef = base || parsed.pr.base || 'main';
              const { stdout: mbRaw } = await execFileAsync('git', ['merge-base', baseRef, 'HEAD'], {
                cwd,
                signal: runSignal,
              });
              const { stdout: diff } = await execFileAsync(
                'git',
                [
                  '-c',
                  'diff.mnemonicPrefix=false',
                  '-c',
                  'core.quotePath=false',
                  'diff',
                  '--no-ext-diff',
                  '--no-color',
                  '-M',
                  mbRaw.trim(),
                ],
                { cwd, signal: runSignal, maxBuffer: 16 * 1024 * 1024 },
              );
              const findings: HighFiveFinding[] = parsed.review.findings.map((f) => ({
                priority: f.priority,
                ...(f.type ? { type: f.type } : {}),
                path: f.path,
                ...(f.line !== undefined ? { line: f.line } : {}),
                title: f.title,
                why: f.why,
                ...(f.fix ? { fix: f.fix } : {}),
                ...(f.check ? { check: f.check } : {}),
                ...(f.was ? { was: f.was } : {}),
                fingerprint: f.fingerprint,
              }));
              const totalFiles = parsed.coverage?.files ?? parsed.pr.changedFiles;
              const filesReviewed = parsed.coverage ? parsed.coverage.reviewed + parsed.coverage.cached : totalFiles;
              return {
                score: parsed.review.score,
                head: parsed.review.head,
                findings,
                sources: parsed.review.sources,
                filesReviewed,
                totalFiles,
                baseRef,
                diff,
              };
            },
          },
          {
            ready: () =>
              Boolean(ctx.hasUI) &&
              Boolean(ctx.isProjectTrusted?.()) &&
              (typeof ctx.isIdle !== 'function' || ctx.isIdle()) &&
              !signal.aborted,
            status: (text) => ctx.ui?.setStatus?.('high-five', text),
            confirm: async (message) => Boolean(await ctx.ui?.confirm?.('/high-five', message, { signal })),
            propose: async (systemPrompt, content) => {
              if (!model || !ctx.modelRegistry) throw new Error('Select a Pi model to propose fixes');
              const reply = await ctx.modelRegistry.complete(
                model,
                {
                  systemPrompt,
                  messages: [{ role: 'user', content, timestamp: Date.now() }],
                },
                { signal },
              );
              if (reply.stopReason !== 'stop') throw new Error('Incomplete fix proposal');
              return extractMessageText(reply.content);
            },
          },
        );
        if (!signal.aborted) {
          deliverMessage(ctx, report);
        }
      } finally {
        activeHighFive = undefined;
        ctx.ui?.setStatus?.('high-five', undefined);
      }
    },
  });

  pi.registerTool?.({
    name: 'dad_review',
    label: 'dad',
    exposure: 'deferred',
    description:
      'Review the current branch or a GitHub pull request with dad (3 specialist lenses + second-look blocker verification, martini-glass story chapters, and PR recap), score it 1 to 5, and optionally post a sticky summary comment or inline PR review comments. Pass pr (number, owner/repo#number, URL, or "current") to review a PR in an isolated checkout without touching the working tree, sweep: true for one fresh thorough review, and post ("summary" or "inline") only when the user asked to post.',
    promptSnippet:
      'Review a local branch or GitHub PR with dad (1 to 5 score, story chapters, recap) and optionally post sticky summary or inline PR review comments',
    promptGuidelines: [
      'dad_review: only pass post ("summary" or "inline") when the user explicitly asked to post to the PR.',
    ],
    parameters: TOOL_PARAMETERS,
    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      const params = (rawParams ?? {}) as ToolParams;
      const effectiveCtx = ctx ?? {};
      const cwd = effectiveCtx.cwd ?? process.cwd();
      const section: 'all' | ActiveTab =
        params.section === 'all' ||
        params.section === 'overview' ||
        params.section === 'findings' ||
        params.section === 'recap'
          ? params.section
          : params.target === 'demo'
            ? 'all'
            : 'findings';

      // Require explicit user confirmation before posting to GitHub; fail closed without UI.
      if (params.post && params.post !== 'none') {
        const hasUI = Boolean(effectiveCtx.hasUI);
        const targetLabel = params.pr ?? params.target ?? 'the current branch PR';
        const approved =
          hasUI &&
          typeof effectiveCtx.ui?.confirm === 'function' &&
          (await effectiveCtx.ui.confirm(
            'Post to GitHub?',
            `Post dad ${params.post} review to ${oneLine(targetLabel)}?`,
            ...(signal ? [{ signal }] : []),
          ));
        if (!approved) {
          throw new Error('Posting to GitHub was cancelled or requires an interactive Pi confirmation.');
        }
      }

      const progress = indicator.start(effectiveCtx, 'starting');
      try {
        const argv = toolArgv({ ...params, section });
        const res = await runner(argv, {
          cwd,
          ...(signal ? { signal } : {}),
          onProgress: (event) => {
            const snapshot = progress.emit(event);
            onUpdate?.({
              content: [{ type: 'text', text: event.state === 'start' ? `${event.label}…` : event.label }],
              details: { progress: snapshot },
            });
          },
        });
        if (res.code !== 0) {
          throw new Error(res.stderr || res.stdout.trim() || `dad exited with code ${res.code}`);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.stdout);
        } catch {
          parsed = undefined;
        }
        if (isJsonReport(parsed)) {
          const text = formatReportPlainText(parsed, section);
          return {
            content: [{ type: 'text', text }],
            details: {
              report: parsed,
              ...(parsed.posted ? { posted: parsed.posted } : {}),
              section,
            },
          };
        }
        return {
          content: [{ type: 'text', text: sanitize(res.stdout).trimEnd() }],
          details: {},
        };
      } finally {
        progress.finish();
      }
    },
    renderCall(rawArgs, theme) {
      const args = (rawArgs ?? {}) as ToolParams;
      const summary = summarizeCallArgs(args);
      return cachedComponent((width) => [
        fitLine(
          `${theme.bold(theme.fg('accent', '(◑≈◑)'))} ${theme.bold(theme.fg('toolTitle', 'dad'))}${
            summary ? ` ${theme.fg('muted', summary)}` : ''
          }`,
          width,
        ),
      ]);
    },
    renderResult(toolResult, { expanded, isPartial }, theme, context) {
      const details = (toolResult.details ?? {}) as ReviewDetails;
      if (isPartial) {
        if (details.progress) {
          const snapshot = details.progress;
          return cachedComponent((width) => renderProgressLines(snapshot, 0, width, theme, false));
        }
        const text = extractMessageText(toolResult.content);
        return cachedComponent((width) => [
          fitLine(`  ${theme.fg('accent', '◑')} ${theme.fg('muted', oneLine(text) || 'Taking a closer look…')}`, width),
        ]);
      }
      const expandHint = context.keyHint?.('app.tools.expand', 'to expand') ?? 'ctrl+o to expand';
      if (context.isError) {
        const text = extractMessageText(toolResult.content);
        return cachedComponent((width) => renderPlainLines(text, expanded, width, theme, expandHint, true));
      }
      if (details.report) {
        return cachedComponent((width) =>
          renderReviewLines(details.report!, details.posted, expanded, width, theme, expandHint, details.section),
        );
      }
      const text = extractMessageText(toolResult.content);
      return cachedComponent((width) => renderPlainLines(text, expanded, width, theme, expandHint));
    },
  });
}

export default registerDadExtension;
