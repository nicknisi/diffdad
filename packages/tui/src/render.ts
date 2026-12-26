import { DAD_COPY, dadFaceInline, dadPortrait, type DadMood, type StyleKit } from './brand.ts';
import type { EffortSummary } from './effort.ts';
import { extractInlineMarkers, normalizePath } from './hash.ts';
import type { DadTuiMode } from './machine.ts';
import { renderDadPixelArt } from './pixel-art.ts';
import {
  chapterCollapseState,
  computeUncoveredHunks,
  draftsAwaitingAgent,
  draftsWithAgentReply,
  findingsForChapter,
  threadsForChapter,
} from './reanchor.ts';
import { fitStyled, sanitizeOneLine, wrapPlain } from './sanitize.ts';
import type {
  ActiveTab,
  CheckRun,
  DiffFile,
  DiffHunk,
  FindingFilter,
  InlineThread,
  LiveConflictNotice,
  LocalReviewState,
  PrSnapshot,
  RecapDocument,
  ReviewResult,
  ReviewRound,
  StoryChapter,
  StoryDocument,
  SyncStatus,
  TraceSessionSummary,
  UncoveredHunk,
  VerifiedFinding,
} from './types.ts';

export interface SelectableDiffLine {
  readonly file: string;
  readonly hunkIndex: number;
  readonly line: number;
  readonly side: 'LEFT' | 'RIGHT';
}

export interface RenderModel {
  readonly cols: number;
  readonly rows: number;
  readonly mode: DadTuiMode;
  readonly activeTab: ActiveTab;
  readonly snapshot: PrSnapshot;
  readonly review: ReviewResult;
  readonly story: StoryDocument;
  readonly recap: RecapDocument | null;
  readonly traces: readonly TraceSessionSummary[];
  readonly threads: readonly InlineThread[];
  readonly round: ReviewRound;
  readonly localState: LocalReviewState;
  readonly syncStatus: SyncStatus;
  readonly manualCollapseOverrides: ReadonlyMap<string, boolean>;
  /** Overview mode: semantic story chapters (default) or raw All Files diff view (`F`). */
  readonly overviewView?: 'chapters' | 'files';
  /** Selected index in Overview list (0..chapters.length-1 = chapters, chapters.length = uncovered hunks if any). */
  readonly chapterCursor: number;
  /** Selected index in Overview `All Files` view. */
  readonly fileCursor?: number;
  /** Active line cursor index inside the active Overview diff hunks (`[`/`]`), or null when unfocused. */
  readonly diffLineCursor?: number | null;
  /** Start index for multi-line visual range selection (`V`), or null when inactive. */
  readonly rangeAnchorIndex?: number | null;
  /** Selected index in Findings list (filtered). */
  readonly findingCursor: number;
  readonly findingFilter: FindingFilter;
  /** Vertical scroll offset inside active detail pane. */
  readonly detailScroll: number;
  /** Transient status toast (dedup warning, comment sent, local state change, etc.). */
  readonly statusMessage: string | null;
  /** Active live reply conflict banner (persisted until acknowledged or composer closed). */
  readonly conflictNotice: LiveConflictNotice | null;
  /** Whether simulated demo event hotkeys are active. */
  readonly demoMode: boolean;
  /** Whether quitting with `q` returns to the PR dashboard (`Q` quits completely). */
  readonly returnToDashboard?: boolean;
  /** Focused open finding fingerprint while stepping inline in Overview (`{` / `}`). */
  readonly activeFindingFp?: string | null;
  /** Full-width diff focus mode (`z`), hiding the left sidebar and collapsing the hero header. */
  readonly focusMode?: boolean;
  /** Chapter IDs that were previously reviewed but edited on a newer push (`[~]` marker). */
  readonly changedSinceReviewedIds?: ReadonlySet<string>;
  /** Non-disruptive notice when a head update arrived while composing and waits to be applied (`R`). */
  readonly pendingUpdateLabel?: string | null;
  /** Thread root IDs expanded past middle-reply folding (`e`). */
  readonly expandedThreadIds?: ReadonlySet<number>;
  /** Toggle full verification ledger in Findings tab (`L`). */
  readonly showVerificationLedger?: boolean;
  /** True while on-demand PR Recap is generating in the background (non-blocking). */
  readonly recapLoading?: boolean;
  /** Animation tick for the inline Recap spinner. */
  readonly recapLoadingTick?: number;
  readonly style: StyleKit;
}

export interface PaletteEntry {
  readonly id: string;
  readonly kind: 'chapter' | 'file' | 'finding' | 'action';
  readonly label: string;
  readonly hint?: string;
  readonly index?: number;
  readonly fingerprint?: string;
  readonly actionId?: string;
}

/** Build searchable workbench palette items across chapters, files, findings, and actions. */
export function buildPaletteEntries(
  model: Pick<RenderModel, 'snapshot' | 'story' | 'review' | 'localState'>,
): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  model.story.chapters.forEach((ch, index) => {
    entries.push({
      id: `ch:${ch.id}`,
      kind: 'chapter',
      label: `${index + 1}. ${ch.title}`,
      hint: `[${ch.risk}] ${ch.hunks.length}h`,
      index,
    });
  });
  model.snapshot.files.forEach((f, index) => {
    entries.push({
      id: `file:${f.file}`,
      kind: 'file',
      label: f.file,
      hint: `${f.hunks.length}h`,
      index,
    });
  });
  for (const f of filteredFindings(model.review.findings, model.localState, 'all')) {
    const status = model.localState.findingTriage[f.fingerprint] ?? 'open';
    entries.push({
      id: `finding:${f.fingerprint}`,
      kind: 'finding',
      label: `[${f.priority}] ${f.title}`,
      hint: `${f.path}${f.line !== undefined ? `:${f.line}` : ''} (${status})`,
      fingerprint: f.fingerprint,
    });
  }
  const actions: readonly { readonly id: string; readonly label: string; readonly hint: string }[] = [
    { id: 'focus', label: 'Toggle Focus Mode (full-width diff)', hint: 'z' },
    { id: 'next-unreviewed', label: 'Jump to next unreviewed / changed chapter', hint: 'n' },
    { id: 'toggle-files', label: 'Toggle Chapters / All Files view', hint: 'F' },
    { id: 'batch-stage', label: 'Batch-stage open P0/P1 findings as local drafts', hint: 'B' },
    { id: 'toggle-threads', label: 'Expand/fold long GitHub inline threads', hint: 'e' },
    { id: 'toggle-ledger', label: 'Toggle Verification Ledger (checked & cleared)', hint: 'L' },
    { id: 'sync', label: 'Sync live GitHub state now', hint: 'S' },
    { id: 'submit-review', label: 'Submit batched GitHub review', hint: 'W' },
    { id: 'accent', label: 'Cycle warm dad accent palette', hint: 't' },
    { id: 'help', label: 'Open keyboard shortcuts help', hint: '?' },
  ];
  for (const a of actions) {
    entries.push({ id: `act:${a.id}`, kind: 'action', label: a.label, hint: a.hint, actionId: a.id });
  }
  return entries;
}

/** Fuzzy/substring filter for the workbench palette (exact substring matches rank before subsequence matches). */
export function filterPaletteEntries(entries: readonly PaletteEntry[], query: string): PaletteEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...entries];
  const scored: { readonly entry: PaletteEntry; readonly score: number }[] = [];
  for (const entry of entries) {
    const hay = `${entry.kind} ${entry.label} ${entry.hint ?? ''}`.toLowerCase();
    const idx = hay.indexOf(q);
    if (idx !== -1) {
      scored.push({ entry, score: idx });
      continue;
    }
    let qi = 0;
    for (let hi = 0; hi < hay.length && qi < q.length; hi++) {
      if (hay[hi] === q[qi]) qi++;
    }
    if (qi === q.length) {
      scored.push({ entry, score: 1000 + hay.length });
    }
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.map((s) => s.entry);
}

/**
 * Fold middle replies of long inline GitHub threads (>= 4 comments) so the diff stays visible.
 * Always keeps the root comment and the final 2 replies.
 */
export function foldThreadComments<T>(
  comments: readonly T[],
  expanded: boolean,
): { readonly visible: readonly T[]; readonly hiddenCount: number } {
  if (expanded || comments.length < 4) {
    return { visible: comments, hiddenCount: 0 };
  }
  return {
    visible: [comments[0]!, comments[comments.length - 2]!, comments[comments.length - 1]!],
    hiddenCount: comments.length - 3,
  };
}

/** Compact reading-effort badge with proportional code-vs-other bar (strictly separate from risk). */
export function formatEffortBadge(effort: EffortSummary, s: StyleKit): string {
  const barLen = 5;
  const total = Math.max(1, effort.totalLines);
  const codeCells =
    effort.codeLines > 0 ? Math.max(1, Math.min(barLen, Math.round((effort.codeLines / total) * barLen))) : 0;
  const fill = s.ascii ? '=' : '▓';
  const empty = s.ascii ? '.' : '░';
  const bar = `${fill.repeat(codeCells)}${empty.repeat(barLen - codeCells)}`;
  const other = Math.max(0, effort.totalLines - effort.codeLines);
  const ratio = other > 0 ? ` ${bar} ${effort.codeLines}c/${other}o` : '';
  return s.info(`Effort ~${effort.minutes}m (${effort.level})${ratio}`);
}

/** Explained blast-radius summary so low/green risk never stands without a reason. */
export function formatRiskSummary(review: ReviewResult, s: StyleKit): string {
  const primary = review.impact.reasons.find((r) => r.signal !== 'scoped-change');
  if (review.impact.band === 'low' && !primary) {
    return s.ok(`Impact low (${review.impact.level}/5) · No high-stakes risks`);
  }
  const detail = primary ? ` · ${sanitizeOneLine(primary.signal)}` : '';
  const text = `Impact ${review.impact.band} (${review.impact.level}/5)${detail}`;
  return review.impact.band === 'high' ? s.err(text) : review.impact.band === 'medium' ? s.warn(text) : s.ok(text);
}

function deskBadge(model: Pick<RenderModel, 'snapshot' | 'localState' | 'style'>): string {
  const { snapshot, localState, style: s } = model;
  const waiting = draftsAwaitingAgent(localState.stagedDrafts).length;
  const replied = draftsWithAgentReply(localState.stagedDrafts).length;
  if (snapshot.source !== 'local' && replied === 0) return '';
  const parts: string[] = [];
  if (waiting > 0) parts.push(`${waiting} wait`);
  if (replied > 0) parts.push(`${replied} reply`);
  if (parts.length === 0) return '';
  return ` · ${s.accentFg(`Desk: ${parts.join(', ')}`)}`;
}

/** Collect selectable diff lines in display order for the active Overview chapter, uncovered hunks, or file. */
export function collectActiveDiffLines(model: {
  readonly overviewView?: 'chapters' | 'files';
  readonly chapterCursor: number;
  readonly fileCursor?: number;
  readonly snapshot: PrSnapshot;
  readonly story: StoryDocument;
}): SelectableDiffLine[] {
  const out: SelectableDiffLine[] = [];
  const pushHunk = (file: string, hunkIndex: number, hunk: DiffHunk): void => {
    for (const dl of hunk.lines) {
      const side: 'LEFT' | 'RIGHT' = dl.type === 'remove' ? 'LEFT' : 'RIGHT';
      const line = side === 'LEFT' ? dl.lineNumber.old : dl.lineNumber.new;
      if (line !== undefined) {
        out.push({ file, hunkIndex, line, side });
      }
    }
  };

  if (model.overviewView === 'files') {
    const file = model.snapshot.files[model.fileCursor ?? 0];
    if (!file) return out;
    file.hunks.forEach((h, idx) => pushHunk(file.file, idx, h));
    return out;
  }

  const uncovered = computeUncoveredHunks(model.snapshot.files, model.story.chapters);
  if (model.chapterCursor === model.story.chapters.length && uncovered.length > 0) {
    for (const item of uncovered) pushHunk(item.file, item.hunkIndex, item.hunk);
    return out;
  }

  const chapter = model.story.chapters[model.chapterCursor];
  if (!chapter) return out;
  const fileMap = new Map<string, DiffFile>(model.snapshot.files.map((f) => [normalizePath(f.file), f]));
  for (const ref of chapter.hunks) {
    const file = fileMap.get(normalizePath(ref.file));
    const hunk = file?.hunks[ref.hunkIndex];
    if (hunk) pushHunk(ref.file, ref.hunkIndex, hunk);
  }
  return out;
}

export function filteredFindings(
  findings: readonly VerifiedFinding[],
  localState: LocalReviewState,
  filter: FindingFilter,
): VerifiedFinding[] {
  const rank = { P0: 0, P1: 1, P2: 2 } as const;
  const sorted = [...findings].sort(
    (a, b) => rank[a.priority] - rank[b.priority] || a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0),
  );
  if (filter === 'all') return sorted;
  return sorted.filter((f) => {
    const status = localState.findingTriage[f.fingerprint] ?? 'open';
    return filter === 'open' ? status === 'open' : status !== 'open';
  });
}

/** Collect fingerprints already present in unresolved GitHub threads for marker-based deduplication. */
export function openFindingMarkers(threads: readonly InlineThread[]): Set<string> {
  const set = new Set<string>();
  for (const thread of threads) {
    if (thread.isResolved) continue;
    for (const comment of thread.comments) {
      for (const fp of extractInlineMarkers(comment.body)) {
        set.add(fp);
      }
    }
  }
  return set;
}

function moodFor(model: RenderModel): DadMood {
  if (model.mode.kind === 'celebration') return 'wink';
  if (model.mode.kind === 'loading' || (model.recapLoading && model.activeTab === 'recap')) return 'reading';
  if (model.syncStatus.state === 'error') return 'error';
  if (model.syncStatus.state === 'syncing') return 'syncing';
  const openBlockers = model.review.findings.filter(
    (f) =>
      (model.localState.findingTriage[f.fingerprint] ?? 'open') === 'open' &&
      (f.priority === 'P0' || f.priority === 'P1'),
  ).length;
  const failingChecks = model.snapshot.checks.some((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out');
  if (openBlockers > 0 || failingChecks) return 'blocker';
  return 'calm';
}

function checksBadge(checks: readonly CheckRun[], s: StyleKit): string {
  if (checks.length === 0) return s.dim('CI: none');
  const failed = checks.filter((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out').length;
  const running = checks.filter((c) => c.status !== 'completed').length;
  const passed = checks.filter((c) => c.conclusion === 'success').length;
  if (failed > 0) return s.err(`CI: ${passed} pass, ${failed} fail`);
  if (running > 0) return s.warn(`CI: ${passed}/${checks.length} (${running} running)`);
  return s.ok(`CI: ${passed}/${checks.length} pass`);
}

function roundBadge(round: ReviewRound, s: StyleKit): string {
  const stateLabel =
    round.state === 'updated-since-review'
      ? s.warn('updated-since-review')
      : round.state === 'changes-requested'
        ? s.err('changes-requested')
        : s.info('awaiting-review');
  const unresolved = `${round.unresolvedThreads} unresolved`;
  const carried = round.carriedOverThreads > 0 ? s.warn(` (${round.carriedOverThreads} carried over)`) : '';
  return `${stateLabel} · ${unresolved}${carried}`;
}

function syncBadge(sync: SyncStatus, s: StyleKit): string {
  if (sync.state === 'error') return s.err('sync:error');
  if (sync.state === 'syncing') return s.warn('syncing');
  if (sync.state === 'synced') return s.ok('synced');
  return s.dim('live');
}

function sliceWithScrollHint(
  lines: readonly string[],
  scroll: number,
  height: number,
  width: number,
  s: StyleKit,
): string[] {
  if (lines.length <= height) return lines.slice(0, height);
  const maxScroll = Math.max(0, lines.length - height);
  const clamped = Math.min(scroll, maxScroll);
  const below = lines.length - (clamped + height);
  if (below > 0 && height >= 2) {
    const visible = lines.slice(clamped, clamped + height - 1);
    visible.push(s.dim(fitStyled(`↓ ${below + 1} more line${below + 1 === 1 ? '' : 's'} (J/K to scroll)`, width)));
    return visible;
  }
  return lines.slice(clamped, clamped + height);
}
function rule(width: number, s: StyleKit): string {
  const ch = s.ascii ? '-' : '─';
  return s.border(ch.repeat(Math.max(1, width)));
}

function renderDiffSnippet(
  files: readonly DiffFile[],
  filePath: string,
  targetLine: number | undefined,
  width: number,
  s: StyleKit,
  radius = 3,
): string[] {
  if (targetLine === undefined) {
    return [s.dim('  [unanchored finding - applies across the diff]')];
  }
  const norm = normalizePath(filePath);
  const diffFile = files.find((f) => normalizePath(f.file) === norm);
  if (!diffFile) return [s.dim(`  (file ${sanitizeOneLine(filePath)} not in current diff)`)];

  for (const hunk of diffFile.hunks) {
    const start = hunk.newStart;
    const end = hunk.newStart + Math.max(hunk.newCount - 1, 0);
    if (targetLine >= start - 2 && targetLine <= end + 2) {
      const idx = hunk.lines.findIndex((l) => l.lineNumber.new === targetLine);
      const center = idx === -1 ? 0 : idx;
      const from = Math.max(0, center - radius);
      const to = Math.min(hunk.lines.length, center + radius + 1);
      const lines: string[] = [s.dim(`  ${sanitizeOneLine(filePath)} ${hunk.header}`)];
      for (const line of hunk.lines.slice(from, to)) {
        lines.push(formatDiffLine(line, targetLine, width, s));
      }
      return lines;
    }
  }
  return [s.dim(`  (line ${targetLine} outside diff hunks in ${sanitizeOneLine(filePath)})`)];
}

function formatDiffLine(
  line: DiffHunk['lines'][number],
  highlightNewLine: number | undefined,
  width: number,
  s: StyleKit,
  selection: 'none' | 'cursor' | 'range' = 'none',
): string {
  const num = line.lineNumber.new ?? line.lineNumber.old ?? 0;
  const numStr = String(num).padStart(4, ' ');
  const op = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
  const isTarget = highlightNewLine !== undefined && line.lineNumber.new === highlightNewLine;
  const marker =
    selection === 'cursor'
      ? s.ascii
        ? '>'
        : '▸'
      : selection === 'range'
        ? s.ascii
          ? '|'
          : '┃'
        : isTarget
          ? s.ascii
            ? '*'
            : '•'
          : ' ';
  const raw = `${marker}${numStr} ${op} ${sanitizeOneLine(line.content)}`;
  const fitted = fitStyled(raw, Math.max(12, width));
  if (selection === 'cursor' || selection === 'range' || isTarget) return s.diffHighlight(fitted);
  if (line.type === 'add') return s.diffAdd(fitted);
  if (line.type === 'remove') return s.diffRemove(fitted);
  return s.dim(fitted);
}

function lineSelectionState(
  globalIdx: number,
  cursor: number | null | undefined,
  anchor: number | null | undefined,
): 'none' | 'cursor' | 'range' {
  if (cursor === null || cursor === undefined) return 'none';
  if (globalIdx === cursor) return 'cursor';
  if (anchor !== null && anchor !== undefined) {
    const lo = Math.min(anchor, cursor);
    const hi = Math.max(anchor, cursor);
    if (globalIdx >= lo && globalIdx <= hi) return 'range';
  }
  return 'none';
}

function formatLineTarget(path: string, line: number, side: 'LEFT' | 'RIGHT', startLine?: number): string {
  const loc =
    startLine !== undefined && startLine !== line
      ? `${Math.min(startLine, line)}-${Math.max(startLine, line)}`
      : `${line}`;
  return `${sanitizeOneLine(path)}:${loc} (${side})`;
}

function renderFileListLines(model: RenderModel, width: number): string[] {
  const { snapshot, review, localState, threads, style: s } = model;
  const fileCursor = model.fileCursor ?? 0;
  const lines: string[] = [s.bold(`All Files (${snapshot.files.length})`) + s.dim('  [F: Chapters]')];
  if (snapshot.files.length === 0) {
    lines.push(s.dim('  (no diff files)'));
    return lines;
  }
  snapshot.files.forEach((f, idx) => {
    const selected = idx === fileCursor;
    const ptr = selected ? (s.ascii ? '>' : '▸') : ' ';
    const norm = normalizePath(f.file);
    const fileFindings = review.findings.filter(
      (fd) => normalizePath(fd.path) === norm && (localState.findingTriage[fd.fingerprint] ?? 'open') === 'open',
    );
    const fileThreads = threads.filter((t) => normalizePath(t.path) === norm && !t.isResolved);
    const badge = f.isNewFile ? '[A]' : f.isDeleted ? '[D]' : '[M]';
    const row = `${ptr} ${badge} ${sanitizeOneLine(f.file)}`;
    lines.push(selected ? s.selectedRow(fitStyled(row, width)) : fitStyled(row, width));
    const meta: string[] = [`${f.hunks.length}h`];
    if (fileFindings.length > 0)
      meta.push(s.severity(fileFindings[0]!.priority, `${fileFindings.length} ${fileFindings[0]!.priority}+`));
    if (fileThreads.length > 0) meta.push(s.warn(`${fileThreads.length} thread${fileThreads.length === 1 ? '' : 's'}`));
    lines.push(fitStyled(`    ${meta.join(' · ')}`, width));
  });
  return lines;
}

function renderFileDetailLines(model: RenderModel, width: number): string[] {
  const { snapshot, review, localState, threads, diffLineCursor, rangeAnchorIndex, style: s } = model;
  const file = snapshot.files[model.fileCursor ?? 0];
  if (!file) return [s.dim('No file selected.')];
  const norm = normalizePath(file.file);
  const lines: string[] = [];
  const flag = file.isNewFile ? ' [new file]' : file.isDeleted ? ' [deleted]' : '';
  lines.push(
    `${s.bold(sanitizeOneLine(file.file))}${s.dim(flag)}  ${s.dim(`(${file.hunks.length}h · [/] line · V range · c comment)`)}`,
  );
  lines.push('');

  const fileFindings = review.findings.filter((f) => normalizePath(f.path) === norm);
  const openMarkers = openFindingMarkers(threads);
  if (fileFindings.length > 0) {
    lines.push(s.bold(`Verified Findings (${fileFindings.length}) · Local triage`));
    for (const f of fileFindings) {
      const status = localState.findingTriage[f.fingerprint] ?? 'open';
      const posted = openMarkers.has(f.fingerprint) ? s.info(' [GH]') : '';
      const statusTag =
        status === 'open' ? s.warn('[open]') : status === 'addressed' ? s.ok('[addressed]') : s.dim('[dismissed]');
      lines.push(
        `  ${s.severity(f.priority, ` ${f.priority} `)} ${statusTag}${posted} :${f.line ?? '?'} ${sanitizeOneLine(f.title)}`,
      );
    }
    lines.push('');
  }

  const fileThreads = threads.filter((t) => normalizePath(t.path) === norm);
  if (fileThreads.length > 0) {
    lines.push(s.bold(`GitHub Threads (${fileThreads.length}) · Published`));
    for (const thread of fileThreads) {
      const stateBadge = thread.isResolved
        ? s.ok('[RESOLVED]')
        : thread.carriedOver
          ? s.warn('[UNRESOLVED · CARRIED OVER]')
          : s.warn('[UNRESOLVED]');
      lines.push(`  #${thread.rootId} :${thread.line ?? '?'} ${stateBadge}`);
      const folded = foldThreadComments(thread.comments, Boolean(model.expandedThreadIds?.has(thread.rootId)));
      folded.visible.forEach((c, idx) => {
        if (idx === 1 && folded.hiddenCount > 0) {
          lines.push(
            s.dim(
              `    ... ${folded.hiddenCount} earlier ${folded.hiddenCount === 1 ? 'reply' : 'replies'} (press e to expand)`,
            ),
          );
        }
        for (const bl of wrapPlain(`@${sanitizeOneLine(c.author)}: ${c.body}`, width - 4)) {
          lines.push(`    ${bl}`);
        }
      });
    }
    lines.push('');
  }

  const fileDrafts = localState.stagedDrafts.filter((d) => normalizePath(d.path) === norm);
  if (fileDrafts.length > 0) {
    lines.push(s.accentBold(`Staged Local Drafts (${fileDrafts.length}) · Not sent to GitHub`));
    for (const d of fileDrafts) {
      const lastReply = d.replies?.[d.replies.length - 1];
      const replyTag = lastReply
        ? lastReply.author === 'agent'
          ? s.ok(' [agent replied]')
          : s.dim(` [${d.replies!.length} replies]`)
        : '';
      lines.push(
        `  [DRAFT]${replyTag} ${formatLineTarget(d.path, d.line, d.side, d.startLine)} ${sanitizeOneLine(d.body)}`,
      );
    }
    lines.push('');
  }

  let flatIdx = 0;
  for (const hunk of file.hunks) {
    lines.push(s.accentBold(`${sanitizeOneLine(file.file)}  ${hunk.header}  #${hunk.contentHash.slice(0, 6)}`));
    const firstFinding = fileFindings.find((f) => f.line !== undefined);
    for (const diffLine of hunk.lines) {
      const hasLineNum = (diffLine.type === 'remove' ? diffLine.lineNumber.old : diffLine.lineNumber.new) !== undefined;
      const sel = hasLineNum ? lineSelectionState(flatIdx++, diffLineCursor, rangeAnchorIndex) : 'none';
      lines.push(formatDiffLine(diffLine, firstFinding?.line, width, s, sel));
    }
    lines.push('');
  }
  return lines;
}

function renderChapterListLines(model: RenderModel, width: number, uncovered: readonly UncoveredHunk[]): string[] {
  const { story, snapshot, review, localState, manualCollapseOverrides, chapterCursor, style: s } = model;
  const reviewedSet = new Set(localState.reviewedChapterKeys);
  const lines: string[] = [];

  const reviewedCount = story.chapters.filter((c) => reviewedSet.has(c.key)).length;
  lines.push(s.bold(`Chapters (${reviewedCount}/${story.chapters.length} reviewed)`) + s.dim('  [F: Files]'));
  if (reviewedCount === story.chapters.length && story.chapters.length > 0) {
    lines.push(s.ok(DAD_COPY.allReviewed));
  }

  story.chapters.forEach((chapter, idx) => {
    const selected = idx === chapterCursor;
    const isReviewed = reviewedSet.has(chapter.key);
    const collapse = chapterCollapseState(
      chapter,
      snapshot.files,
      review.findings,
      localState,
      manualCollapseOverrides,
    );
    const chFindings = findingsForChapter(chapter, snapshot.files, review.findings);
    const openFindings = chFindings.filter((f) => (localState.findingTriage[f.fingerprint] ?? 'open') === 'open');
    const chThreads = threadsForChapter(chapter, snapshot.files, model.threads);
    const unresolvedThreads = chThreads.filter((t) => !t.isResolved).length;

    const ptr = selected ? (s.ascii ? '>' : '▸') : ' ';
    const changedSince = !isReviewed && Boolean(model.changedSinceReviewedIds?.has(chapter.id));
    const revBox = isReviewed ? '[x]' : changedSince ? '[~]' : '[ ]';
    const riskTag = chapter.risk === 'high' ? 'HI' : chapter.risk === 'medium' ? 'MD' : 'LO';
    const row1 = `${ptr} ${revBox} [${riskTag}] ${sanitizeOneLine(chapter.title)}`;
    lines.push(
      selected
        ? s.selectedRow(fitStyled(row1, width))
        : changedSince
          ? s.warn(fitStyled(row1, width))
          : fitStyled(row1, width),
    );

    const metaParts: string[] = [`${chapter.hunks.length}h`];
    if (changedSince) {
      metaParts.push(s.warn('changed since reviewed'));
    }
    if (collapse.escalated) {
      metaParts.push(s.err(`ESCALATED (${collapse.openBlockers} blocker)`));
    } else if (collapse.collapsed) {
      metaParts.push(s.dim('collapsed · mechanical'));
    }
    if (openFindings.length > 0) {
      const top = openFindings[0]!.priority;
      metaParts.push(s.severity(top, `${openFindings.length} ${top}+`));
    }
    if (unresolvedThreads > 0) {
      metaParts.push(s.warn(`${unresolvedThreads} thread${unresolvedThreads === 1 ? '' : 's'}`));
    }
    lines.push(fitStyled(`    ${metaParts.join(' · ')}`, width));
  });

  if (uncovered.length > 0) {
    const idx = story.chapters.length;
    const selected = idx === chapterCursor;
    const ptr = selected ? (s.ascii ? '>' : '▸') : ' ';
    const row = `${ptr} [!] Not in the story (${uncovered.length} uncovered hunk${uncovered.length === 1 ? '' : 's'})`;
    lines.push(selected ? s.selectedRow(fitStyled(row, width)) : s.warn(fitStyled(row, width)));
  }

  return lines;
}

function renderChapterDetailLines(model: RenderModel, width: number, uncovered: readonly UncoveredHunk[]): string[] {
  const { story, snapshot, review, localState, manualCollapseOverrides, chapterCursor, style: s } = model;
  const lines: string[] = [];

  if (chapterCursor === story.chapters.length && uncovered.length > 0) {
    lines.push(
      s.warn(s.bold(`Not in the story (${uncovered.length} uncovered hunk${uncovered.length === 1 ? '' : 's'})`)),
    );
    lines.push(s.dim('Hunks not referenced by any chapter are always shown here so nothing drops silently.'));
    lines.push('');
    let flatIdx = 0;
    for (const item of uncovered) {
      lines.push(s.bold(`${sanitizeOneLine(item.file)}  ${item.hunk.header}`));
      for (const diffLine of item.hunk.lines) {
        const hasLineNum =
          (diffLine.type === 'remove' ? diffLine.lineNumber.old : diffLine.lineNumber.new) !== undefined;
        const sel = hasLineNum ? lineSelectionState(flatIdx++, model.diffLineCursor, model.rangeAnchorIndex) : 'none';
        lines.push(formatDiffLine(diffLine, undefined, width, s, sel));
      }
      lines.push('');
    }
    return lines;
  }

  const chapter: StoryChapter | undefined = story.chapters[chapterCursor];
  if (!chapter) {
    lines.push(s.dim('No chapter selected.'));
    return lines;
  }

  const reviewedSet = new Set(localState.reviewedChapterKeys);
  const isReviewed = reviewedSet.has(chapter.key);
  const changedSince = !isReviewed && Boolean(model.changedSinceReviewedIds?.has(chapter.id));
  const collapse = chapterCollapseState(chapter, snapshot.files, review.findings, localState, manualCollapseOverrides);

  const reviewBadge = isReviewed
    ? s.ok('[Reviewed locally]')
    : changedSince
      ? s.warn('[Changed since reviewed]')
      : s.dim('[Unreviewed locally]');
  lines.push(`${s.bold(sanitizeOneLine(chapter.title))}  ${reviewBadge}`);
  lines.push(s.dim(`key:${chapter.key} · risk:${chapter.risk} · ${chapter.hunks.length} hunk(s)`));
  for (const wrapped of wrapPlain(chapter.brief, width)) {
    lines.push(wrapped);
  }
  lines.push('');

  if (collapse.escalated) {
    lines.push(
      s.err(`Escalated open: suppressed mechanical chapter has ${collapse.openBlockers} open blocker finding(s).`),
    );
    lines.push('');
  }

  if (collapse.collapsed) {
    lines.push(
      s.dim(
        `Collapsed mechanical chapter (${chapter.hunks.length} hunk${chapter.hunks.length === 1 ? '' : 's'}). Press Enter to expand.`,
      ),
    );
    return lines;
  }

  const fileMap = new Map<string, DiffFile>(snapshot.files.map((f) => [normalizePath(f.file), f]));
  const chFindings = findingsForChapter(chapter, snapshot.files, review.findings);
  const chThreads = threadsForChapter(chapter, snapshot.files, model.threads);
  const openMarkers = openFindingMarkers(model.threads);

  // Verified findings anchored to this chapter appear above the diff fold (distinct from story brief)
  if (chFindings.length > 0) {
    lines.push(s.bold(`Verified Findings (${chFindings.length}) · Local triage`));
    for (const f of chFindings) {
      const status = localState.findingTriage[f.fingerprint] ?? 'open';
      const posted = openMarkers.has(f.fingerprint) ? s.info(' [GH]') : '';
      const statusTag =
        status === 'open' ? s.warn('[open]') : status === 'addressed' ? s.ok('[addressed]') : s.dim('[dismissed]');
      lines.push(
        `  ${s.severity(f.priority, ` ${f.priority} `)} ${statusTag}${posted} ${sanitizeOneLine(f.path)}:${f.line ?? '?'} ${sanitizeOneLine(f.title)}`,
      );
    }
    lines.push('');
  }

  // Published GitHub inline threads anchored here (visible above the diff fold)
  if (chThreads.length > 0) {
    lines.push(s.bold(`GitHub Threads (${chThreads.length}) · Published`));
    for (const thread of chThreads) {
      const stateBadge = thread.isResolved
        ? s.ok('[RESOLVED]')
        : thread.carriedOver
          ? s.warn('[UNRESOLVED · CARRIED OVER]')
          : s.warn('[UNRESOLVED]');
      lines.push(`  #${thread.rootId} ${sanitizeOneLine(thread.path)}:${thread.line ?? '?'} ${stateBadge}`);
      const folded = foldThreadComments(thread.comments, Boolean(model.expandedThreadIds?.has(thread.rootId)));
      folded.visible.forEach((c, idx) => {
        if (idx === 1 && folded.hiddenCount > 0) {
          lines.push(
            s.dim(
              `    ... ${folded.hiddenCount} earlier ${folded.hiddenCount === 1 ? 'reply' : 'replies'} (press e to expand)`,
            ),
          );
        }
        for (const bl of wrapPlain(`@${sanitizeOneLine(c.author)}: ${c.body}`, width - 4)) {
          lines.push(`    ${bl}`);
        }
      });
    }
    lines.push('');
  }

  // Local staged drafts anchored in this chapter's files (strictly marked local & unsubmitted)
  const chapterFiles = new Set(chapter.hunks.map((h) => normalizePath(h.file)));
  const localDrafts = localState.stagedDrafts.filter((d) => chapterFiles.has(normalizePath(d.path)));
  if (localDrafts.length > 0) {
    lines.push(s.accentBold(`Staged Local Drafts (${localDrafts.length}) · Not sent to GitHub`));
    for (const d of localDrafts) {
      const lastReply = d.replies?.[d.replies.length - 1];
      const replyTag = lastReply
        ? lastReply.author === 'agent'
          ? s.ok(' [agent replied]')
          : s.dim(` [${d.replies!.length} replies]`)
        : '';
      lines.push(
        `  [DRAFT]${replyTag} ${formatLineTarget(d.path, d.line, d.side, d.startLine)} ${sanitizeOneLine(d.body)}`,
      );
    }
    lines.push('');
  }

  if (chapter.hunks.length === 0) {
    lines.push(s.warn('All hunk references in this chapter were dropped on the latest push.'));
  }

  let flatIdx = 0;
  for (const ref of chapter.hunks) {
    const file = fileMap.get(normalizePath(ref.file));
    const hunk = file?.hunks[ref.hunkIndex];
    lines.push(
      s.accentBold(
        `${sanitizeOneLine(ref.file)}  ${hunk ? hunk.header : '(missing hunk)'}  #${ref.anchor.contentHash.slice(0, 6)}`,
      ),
    );
    if (ref.note) {
      for (const noteLine of wrapPlain(`Note: ${ref.note}`, width - 2)) {
        lines.push(s.info(`  ${noteLine}`));
      }
    }
    if (hunk) {
      const firstFinding = chFindings.find((f) => normalizePath(f.path) === normalizePath(ref.file));
      for (const diffLine of hunk.lines) {
        const hasLineNum =
          (diffLine.type === 'remove' ? diffLine.lineNumber.old : diffLine.lineNumber.new) !== undefined;
        const sel = hasLineNum ? lineSelectionState(flatIdx++, model.diffLineCursor, model.rangeAnchorIndex) : 'none';
        lines.push(formatDiffLine(diffLine, firstFinding?.line, width, s, sel));
      }
    }
    lines.push('');
  }

  return lines;
}

function renderOverviewTab(model: RenderModel, bodyHeight: number, headerHasSummary: boolean): string[] {
  const { cols, snapshot, review, story, localState, style: s } = model;
  const wide = cols >= 100;
  const mood = moodFor(model);
  const uncovered = computeUncoveredHunks(snapshot.files, story.chapters);
  const lines: string[] = [];

  if (!headerHasSummary) {
    const openCount = review.findings.filter(
      (f) => (localState.findingTriage[f.fingerprint] ?? 'open') === 'open',
    ).length;
    const verdictStr = s.verdict(story.verdict, story.verdict.toUpperCase());
    const scoreStr = s.bold(`Score ${review.score}/5`);
    const impactStr = formatRiskSummary(review, s);
    const effortStr = review.effort ? `  ·  ${formatEffortBadge(review.effort, s)}` : '';

    if (wide) {
      const portrait = dadPortrait(mood, s.ascii);
      const rightWidth = cols - 14;
      const tldrLines = wrapPlain(story.tldr, rightWidth);
      const checksLine = snapshot.checks
        .map((c) => {
          const icon = c.conclusion === 'success' ? s.ok('✓') : c.conclusion === 'failure' ? s.err('✗') : s.warn('…');
          return `${icon} ${sanitizeOneLine(c.name)}`;
        })
        .join('  ');

      lines.push(
        fitStyled(
          `${s.accentBold(portrait[0])}  ${verdictStr}  ·  ${scoreStr}  ·  ${impactStr}${effortStr}  ·  ${openCount} open findings`,
          cols,
        ),
      );
      lines.push(fitStyled(`${s.accentBold(portrait[1])}  ${tldrLines[0] ?? ''}`, cols));
      lines.push(
        fitStyled(
          `${s.accentBold(portrait[2])}  ${tldrLines[1] ? `${tldrLines[1]}  ` : ''}${s.dim(DAD_COPY.tagline)}  ·  ${checksLine}`,
          cols,
        ),
      );
    } else {
      lines.push(fitStyled(`${verdictStr} · ${scoreStr} · ${impactStr}${effortStr}`, cols));
      for (const tl of wrapPlain(story.tldr, cols)) {
        lines.push(fitStyled(tl, cols));
      }
    }
    lines.push(rule(cols, s));
  }

  // U1: Inline Findings Stepper Bar right above Overview diff while open findings await triage.
  const openFindingsList = filteredFindings(review.findings, localState, 'open');
  if (openFindingsList.length > 0) {
    const focusedIdx = model.activeFindingFp
      ? openFindingsList.findIndex((f) => f.fingerprint === model.activeFindingFp)
      : -1;
    const focused = focusedIdx >= 0 ? openFindingsList[focusedIdx] : undefined;
    if (focused) {
      const loc = `${sanitizeOneLine(focused.path)}${focused.line !== undefined ? `:${focused.line}` : ''}`;
      const bar = `${s.accentBold(`Finding ${focusedIdx + 1}/${openFindingsList.length}`)} ${s.severity(focused.priority, ` ${focused.priority} `)} ${s.bold(loc)} ${sanitizeOneLine(focused.title)}  ${s.dim('({/} next · d/a/p)')}`;
      lines.push(fitStyled(bar, cols));
    } else {
      const blockers = openFindingsList.filter((f) => f.priority === 'P0' || f.priority === 'P1').length;
      const blockerNote = blockers > 0 ? ` (${blockers} blocker)` : '';
      const bar = `${s.accentBold(`${openFindingsList.length} open finding${openFindingsList.length === 1 ? '' : 's'}${blockerNote}`)}  ${s.dim('({/} step through inline in diff · 2 Findings tab)')}`;
      lines.push(fitStyled(bar, cols));
    }
    lines.push(rule(cols, s));
  }

  const remaining = Math.max(4, bodyHeight - lines.length);

  const isFilesView = model.overviewView === 'files';
  // U5: Focus Mode hides the left sidebar so wide diffs get full terminal width.
  if (model.focusMode) {
    const contextLabel = isFilesView
      ? `File ${(model.fileCursor ?? 0) + 1}/${Math.max(1, snapshot.files.length)}: ${sanitizeOneLine(snapshot.files[model.fileCursor ?? 0]?.file ?? '(none)')}`
      : `Chapter ${Math.min(model.chapterCursor + 1, Math.max(1, story.chapters.length))}/${Math.max(1, story.chapters.length)}: ${sanitizeOneLine(story.chapters[model.chapterCursor]?.title ?? 'Not in the story')}`;
    lines.push(
      fitStyled(
        `${s.accentBold('[FOCUS]')} ${s.bold(contextLabel)}  ${s.dim('j/k switch · [/] line · z/Esc exit')}`,
        cols,
      ),
    );
    const detailAll = isFilesView
      ? renderFileDetailLines(model, cols)
      : renderChapterDetailLines(model, cols, uncovered);
    const visible = sliceWithScrollHint(detailAll, model.detailScroll, Math.max(3, remaining - 1), cols, s);
    for (const row of visible) lines.push(fitStyled(row, cols));
    return lines;
  }

  if (wide) {
    const leftW = Math.min(44, Math.max(32, Math.floor(cols * 0.36)));
    const rightW = Math.max(20, cols - leftW - 3);
    const leftLines = isFilesView ? renderFileListLines(model, leftW) : renderChapterListLines(model, leftW, uncovered);
    const rightAll = isFilesView
      ? renderFileDetailLines(model, rightW)
      : renderChapterDetailLines(model, rightW, uncovered);
    const rightLines = sliceWithScrollHint(rightAll, model.detailScroll, remaining, rightW, s);
    const sep = s.border(s.ascii ? ' | ' : ' │ ');

    for (let i = 0; i < remaining; i++) {
      const left = fitStyled(leftLines[i] ?? '', leftW);
      const right = fitStyled(rightLines[i] ?? '', rightW);
      lines.push(`${left}${sep}${right}`);
    }
  } else {
    // Compact single-column layout (~64 cols): list above, active detail below.
    const leftLines = isFilesView ? renderFileListLines(model, cols) : renderChapterListLines(model, cols, uncovered);
    const detailAll = isFilesView
      ? renderFileDetailLines(model, cols)
      : renderChapterDetailLines(model, cols, uncovered);
    const listCap = Math.min(leftLines.length, Math.max(5, Math.floor(remaining * 0.45)));
    for (let i = 0; i < listCap; i++) {
      lines.push(fitStyled(leftLines[i] ?? '', cols));
    }
    lines.push(rule(cols, s));
    const detailSpace = Math.max(3, remaining - listCap - 1);
    const visibleDetail = sliceWithScrollHint(detailAll, model.detailScroll, detailSpace, cols, s);
    for (let i = 0; i < detailSpace; i++) {
      lines.push(fitStyled(visibleDetail[i] ?? '', cols));
    }
  }

  return lines;
}

function renderVerificationLedgerLines(review: ReviewResult, width: number, s: StyleKit): string[] {
  const v = review.verification;
  if (!v) return [];
  const out: string[] = [];
  out.push(s.accentBold('Checked & Cleared (Verification Ledger)'));
  const noiseNote = v.noiseHunksOmitted > 0 ? ` · ${v.noiseHunksOmitted} noise hunk(s) omitted` : '';
  out.push(fitStyled(`  Covered ${v.reviewedFiles} of ${v.totalFiles} file(s)${noiseNote}`, width));
  if (v.appliedRuleSources.length > 0) {
    out.push(fitStyled(s.dim(`  Rules checked: ${v.appliedRuleSources.slice(0, 5).join(', ')}`), width));
  }
  if (v.cleared.length > 0) {
    out.push('');
    out.push(s.bold(`  Looked into, and cleared (${v.cleared.length}):`));
    for (const c of v.cleared.slice(0, 6)) {
      const loc = `${sanitizeOneLine(c.path)}${c.line !== undefined ? `:${c.line}` : ''}`;
      out.push(
        fitStyled(`    · ${s.dim(loc)} ${sanitizeOneLine(c.title)} - ${s.dim(sanitizeOneLine(c.reason))}`, width),
      );
    }
  }
  return out;
}

function renderFindingsTab(model: RenderModel, bodyHeight: number): string[] {
  const { cols, review, snapshot, localState, findingFilter, findingCursor, style: s } = model;
  const wide = cols >= 100;
  const items = filteredFindings(review.findings, localState, findingFilter);
  const openMarkers = openFindingMarkers(model.threads);
  const lines: string[] = [];

  const openTotal = review.findings.filter(
    (f) => (localState.findingTriage[f.fingerprint] ?? 'open') === 'open',
  ).length;
  const unanchoredTotal = review.findings.filter((f) => f.line === undefined).length;
  const coverageNote = review.verification
    ? ` · ${review.verification.reviewedFiles}/${review.verification.totalFiles} files${review.verification.cleared.length > 0 ? `, ${review.verification.cleared.length} cleared` : ''}`
    : '';
  lines.push(
    fitStyled(
      `${s.bold('Verified Findings')} (filter: ${s.accentBold(findingFilter)} · ${openTotal} open of ${review.findings.length}${unanchoredTotal > 0 ? ` · ${unanchoredTotal} unanchored` : ''}${coverageNote})  ${s.dim('B batch-stage · L ledger')}`,
      cols,
    ),
  );
  lines.push(rule(cols, s));

  const remaining = Math.max(4, bodyHeight - lines.length);
  if (items.length === 0) {
    lines.push(fitStyled(s.ok(`  ${DAD_COPY.noFindings}`), cols));
    if (review.verification) {
      lines.push('');
      for (const l of renderVerificationLedgerLines(review, cols, s)) {
        lines.push(fitStyled(l, cols));
      }
    }
    return lines;
  }

  const clampedCursor = Math.min(findingCursor, items.length - 1);
  const selected = items[clampedCursor]!;

  const listLinesFor = (w: number): string[] => {
    const out: string[] = [];
    items.forEach((f, idx) => {
      const isSel = idx === clampedCursor;
      const ptr = isSel ? (s.ascii ? '>' : '▸') : ' ';
      const status = localState.findingTriage[f.fingerprint] ?? 'open';
      const st = status === 'open' ? 'o' : status === 'addressed' ? '✓' : '×';
      const loc =
        f.line !== undefined ? `${sanitizeOneLine(f.path)}:${f.line}` : `${sanitizeOneLine(f.path)} [unanchored]`;
      const posted = openMarkers.has(f.fingerprint) ? ' [GH]' : '';
      const row = `${ptr} [${f.priority}][${st}]${posted} ${sanitizeOneLine(f.title)}`;
      out.push(isSel ? s.selectedRow(fitStyled(row, w)) : fitStyled(row, w));
      out.push(s.dim(fitStyled(`    ${loc} · ${f.lens} · #${f.fingerprint.slice(0, 6)}`, w)));
    });
    return out;
  };

  const detailLinesFor = (w: number): string[] => {
    const out: string[] = [];
    const status = localState.findingTriage[selected.fingerprint] ?? 'open';
    const posted = openMarkers.has(selected.fingerprint);
    const statusBadge =
      status === 'open'
        ? s.warn('LOCAL: OPEN')
        : status === 'addressed'
          ? s.ok('LOCAL: ADDRESSED')
          : s.dim('LOCAL: DISMISSED');
    const ghBadge = posted ? s.info('GITHUB: OPEN THREAD (deduped)') : s.dim('GITHUB: NOT POSTED');

    out.push(`${s.severity(selected.priority, ` ${selected.priority} `)} ${s.bold(sanitizeOneLine(selected.title))}`);
    out.push(`${statusBadge}  ·  ${ghBadge}`);
    out.push(
      s.dim(
        `${sanitizeOneLine(selected.path)}${selected.line !== undefined ? `:${selected.line}` : ' [unanchored]'} · lens:${selected.lens} · type:${selected.type} · fp:${selected.fingerprint}`,
      ),
    );
    if (selected.was) {
      out.push(s.info(`Downgraded from ${selected.was} during verification`));
    }
    out.push('');
    out.push(s.bold('Why'));
    for (const l of wrapPlain(selected.why, w)) out.push(l);
    if (selected.fix) {
      out.push('');
      out.push(s.bold('Suggested Fix'));
      for (const l of wrapPlain(selected.fix, w)) out.push(s.ok(l));
    }
    if (selected.check) {
      out.push('');
      out.push(s.bold('Verification'));
      for (const l of wrapPlain(selected.check, w)) out.push(s.dim(l));
    }
    out.push('');
    out.push(s.bold('Diff Context'));
    out.push(...renderDiffSnippet(snapshot.files, selected.path, selected.line, w, s));
    if (model.showVerificationLedger && review.verification) {
      out.push('');
      out.push(...renderVerificationLedgerLines(review, w, s));
    }
    return out;
  };

  if (wide) {
    const leftW = Math.min(46, Math.max(34, Math.floor(cols * 0.4)));
    const rightW = Math.max(20, cols - leftW - 3);
    const left = listLinesFor(leftW);
    const rightAll = detailLinesFor(rightW);
    const scroll = Math.min(model.detailScroll, Math.max(0, rightAll.length - remaining));
    const right = rightAll.slice(scroll, scroll + remaining);
    const sep = s.border(s.ascii ? ' | ' : ' │ ');
    for (let i = 0; i < remaining; i++) {
      lines.push(`${fitStyled(left[i] ?? '', leftW)}${sep}${fitStyled(right[i] ?? '', rightW)}`);
    }
  } else {
    const left = listLinesFor(cols);
    const detailAll = detailLinesFor(cols);
    const listCap = Math.min(left.length, Math.max(4, Math.floor(remaining * 0.4)));
    for (let i = 0; i < listCap; i++) lines.push(fitStyled(left[i] ?? '', cols));
    lines.push(rule(cols, s));
    const detailSpace = Math.max(3, remaining - listCap - 1);
    const scroll = Math.min(model.detailScroll, Math.max(0, detailAll.length - detailSpace));
    for (let i = 0; i < detailSpace; i++) lines.push(fitStyled(detailAll[scroll + i] ?? '', cols));
  }

  return lines;
}

function renderRecapLeftSections(recap: RecapDocument, width: number, s: StyleKit): string[] {
  const content: string[] = [];
  content.push(s.accentBold('Goal'));
  for (const l of wrapPlain(recap.goal, width - 2)) content.push(`  ${l}`);
  content.push('');

  content.push(s.accentBold('State of Play'));
  for (const d of recap.stateOfPlay.done) {
    for (const wl of wrapPlain(`[done] ${d}`, width - 2)) content.push(`  ${s.ok(wl)}`);
  }
  for (const w of recap.stateOfPlay.wip) {
    for (const wl of wrapPlain(`[wip]  ${w}`, width - 2)) content.push(`  ${s.warn(wl)}`);
  }
  for (const n of recap.stateOfPlay.notStarted) {
    for (const wl of wrapPlain(`[todo] ${n}`, width - 2)) content.push(`  ${s.dim(wl)}`);
  }
  content.push('');

  if (recap.decisions.length > 0) {
    content.push(s.accentBold('Cited Decisions'));
    for (const dec of recap.decisions) {
      for (const dl of wrapPlain(`• ${dec.decision} [${dec.source.type}:${dec.source.ref}]`, width - 2)) {
        content.push(`  ${dl}`);
      }
      for (const r of wrapPlain(`Reason: ${dec.reason}`, width - 4)) content.push(`    ${s.dim(r)}`);
      if (dec.alternativesRuledOut?.length) {
        for (const alt of wrapPlain(`Ruled out: ${dec.alternativesRuledOut.join('; ')}`, width - 4)) {
          content.push(`    ${s.dim(alt)}`);
        }
      }
    }
    content.push('');
  }

  if (recap.blockers.length > 0) {
    content.push(s.err('Blockers'));
    for (const b of recap.blockers) {
      for (const bl of wrapPlain(`! [${b.type}] ${b.issue}`, width - 2)) content.push(`  ${bl}`);
      for (const e of wrapPlain(`Evidence: ${b.evidence}`, width - 4)) content.push(`    ${s.dim(e)}`);
    }
    content.push('');
  }

  return content;
}

function renderRecapRightSections(
  recap: RecapDocument,
  traces: readonly TraceSessionSummary[],
  width: number,
  s: StyleKit,
): string[] {
  const content: string[] = [];
  content.push(s.accentBold('Mental Model'));
  for (const sk of wrapPlain(`Sketch: ${recap.mentalModel.sketch}`, width - 2)) content.push(`  ${sk}`);
  for (const cf of wrapPlain(`Core files: ${recap.mentalModel.coreFiles.join(', ')}`, width - 2))
    content.push(`  ${cf}`);
  for (const tp of wrapPlain(`Touchpoints: ${recap.mentalModel.touchpoints.join(', ')}`, width - 2))
    content.push(`  ${tp}`);
  content.push('');

  if (recap.howToHelp.length > 0) {
    content.push(s.accentBold('How to Help'));
    for (const h of recap.howToHelp) {
      for (const sl of wrapPlain(`→ ${h.suggestion}`, width - 2)) content.push(`  ${sl}`);
      for (const w of wrapPlain(h.why, width - 4)) content.push(`    ${s.dim(w)}`);
    }
    content.push('');
  }

  if (traces.length > 0) {
    content.push(s.accentBold('Verified Local Session Intent (read-only)'));
    for (const sess of traces) {
      content.push(
        s.dim(`  ${sess.agent} ${sanitizeOneLine(sess.sessionId)} (${sanitizeOneLine(sess.branch ?? 'unknown')})`),
      );
      let withheld = 0;
      for (const prompt of sess.userPrompts) {
        if (!prompt.verified) {
          withheld += 1;
          continue;
        }
        const suffix = prompt.truncated ? ' [truncated]' : '';
        for (const pLine of wrapPlain(`"${prompt.text}"${suffix}`, width - 4)) {
          content.push(`    ${s.info(pLine)}`);
        }
      }
      if (withheld > 0) {
        content.push(`    ${s.dim(`[${withheld} unverified prompt${withheld === 1 ? '' : 's'} withheld]`)}`);
      }
    }
  }
  return content;
}

function renderRecapTab(model: RenderModel, bodyHeight: number): string[] {
  const { cols, recap, traces, style: s } = model;
  const lines: string[] = [];

  lines.push(fitStyled(`${s.bold('PR Recap & Local Agent Intent')}  ${s.dim('(on-demand comprehension)')}`, cols));
  lines.push(rule(cols, s));

  if (model.recapLoading) {
    const tick = model.recapLoadingTick ?? 0;
    const pool = s.ascii ? LOADING_ASCII_SPINNER : LOADING_SPINNER_FRAMES;
    const spin = pool[tick % pool.length] ?? '*';
    const label = recap ? 'Refreshing PR Recap...' : 'Generating PR Recap...';
    const msg = DAD_COPY.loadingFrames[Math.floor(tick / 12) % DAD_COPY.loadingFrames.length]!;
    lines.push(fitStyled(`  ${s.accentBold(spin)} ${s.bold(label)}  ${s.dim('Esc cancel · 1/2 switch tabs')}`, cols));
    if (!recap) {
      lines.push(fitStyled(`    ${s.dim(msg)}`, cols));
      return lines;
    }
  }

  const remaining = Math.max(4, bodyHeight - lines.length);
  if (!recap) {
    lines.push(fitStyled(s.dim(`  ${DAD_COPY.emptyRecap}`), cols));
    return lines;
  }

  if (cols >= 100) {
    const leftW = Math.floor((cols - 3) * 0.54);
    const rightW = Math.max(20, cols - leftW - 3);
    const leftAll = renderRecapLeftSections(recap, leftW, s);
    const rightAll = renderRecapRightSections(recap, traces, rightW, s);
    const leftVis = sliceWithScrollHint(leftAll, model.detailScroll, remaining, leftW, s);
    const rightVis = sliceWithScrollHint(rightAll, model.detailScroll, remaining, rightW, s);
    const sep = s.border(s.ascii ? ' | ' : ' │ ');
    for (let i = 0; i < remaining; i++) {
      lines.push(`${fitStyled(leftVis[i] ?? '', leftW)}${sep}${fitStyled(rightVis[i] ?? '', rightW)}`);
    }
    return lines;
  }

  const combined = [...renderRecapLeftSections(recap, cols, s), ...renderRecapRightSections(recap, traces, cols, s)];
  const visible = sliceWithScrollHint(combined, model.detailScroll, remaining, cols, s);
  for (let i = 0; i < remaining; i++) {
    lines.push(fitStyled(visible[i] ?? '', cols));
  }
  return lines;
}

function renderModalLines(model: RenderModel, bodyHeight: number, headerHasPixelArt = false): string[] {
  const { mode, cols, snapshot, localState, style: s } = model;
  const lines: string[] = [];
  const boxW = Math.max(24, Math.min(cols - 2, 86));

  const pushBox = (title: string, inner: readonly string[]): void => {
    lines.push(s.accentBold(`┌─ ${title} ${'─'.repeat(Math.max(1, boxW - title.length - 5))}┐`));
    for (const l of inner) {
      lines.push(fitStyled(`  ${l}`, cols));
    }
    lines.push(s.border(`└${'─'.repeat(Math.max(1, boxW - 2))}┘`));
  };

  if (mode.kind === 'composeComment') {
    const loc = formatLineTarget(mode.path, mode.line, mode.side, mode.startLine);
    const target =
      mode.mode === 'reply'
        ? `Reply to GitHub thread #${mode.inReplyToId} (${sanitizeOneLine(mode.path)}:${mode.line})`
        : `New inline comment at ${loc}`;
    const inner: string[] = [s.bold(target), ''];
    if (mode.conflict) {
      inner.push(
        s.err(`${DAD_COPY.conflictPrefix} @${sanitizeOneLine(mode.conflict.author)} replied while you were typing:`),
      );
      for (const cl of wrapPlain(`"${mode.conflict.body}"`, boxW - 6)) {
        inner.push(s.warn(`  ${cl}`));
      }
      inner.push(s.dim('  Your draft below was preserved. Review before sending.'));
      inner.push('');
    }
    inner.push(s.dim('Draft text (type freely, Backspace deletes, Ctrl+G opens $EDITOR):'));
    inner.push(`> ${sanitizeOneLine(mode.draftText)}_`);
    inner.push('');
    inner.push(
      mode.mode === 'new'
        ? 'Enter: Confirm GitHub post   Ctrl+D: Stage draft   Ctrl+G: $EDITOR   Esc: Cancel'
        : `Enter: Confirm GitHub reply   Ctrl+G: $EDITOR${model.demoMode ? '   Ctrl+E: Simulate live reply' : ''}   Esc: Cancel`,
    );
    pushBox('Compose Comment', inner);
  } else if (mode.kind === 'confirmPostComment') {
    const loc = formatLineTarget(mode.path, mode.line, mode.side, mode.startLine);
    const inner: string[] = [
      s.warn('Explicit confirmation required before writing to GitHub:'),
      `Target: ${loc} · commit ${snapshot.pr.headSha.slice(0, 7)}`,
      ...(mode.inReplyToId !== undefined ? [`In reply to thread: #${mode.inReplyToId}`] : []),
      ...(mode.findingFingerprint ? [`Dedup marker: dad:${mode.findingFingerprint}`] : []),
      '',
      ...wrapPlain(mode.body, boxW - 4),
      '',
    ];
    if (mode.conflict) {
      inner.push(
        s.err(
          `Warning: @${sanitizeOneLine(mode.conflict.author)} replied to this thread: "${sanitizeOneLine(mode.conflict.body)}"`,
        ),
      );
      inner.push('');
    }
    inner.push(s.bold('Press y to publish to GitHub, or n / Esc to cancel.'));
    pushBox('Confirm GitHub Comment', inner);
  } else if (mode.kind === 'confirmResolveThread') {
    const verb = mode.resolve ? 'Resolve' : 'Unresolve';
    const inner: string[] = [
      s.warn('Explicit confirmation required before mutating thread state on GitHub:'),
      `Action: ${verb} GitHub review thread #${mode.threadRootId} (${sanitizeOneLine(mode.path)}:${mode.line ?? '?'})`,
      `GraphQL node: ${sanitizeOneLine(mode.threadNodeId)}`,
      '',
      s.bold(`Press y to ${verb.toLowerCase()} thread on GitHub, or n / Esc to cancel.`),
    ];
    pushBox(`${verb} GitHub Thread`, inner);
  } else if (mode.kind === 'submitReview') {
    const events: readonly ('APPROVE' | 'REQUEST_CHANGES' | 'COMMENT')[] = mode.ownPrOnly
      ? ['COMMENT']
      : ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'];
    const eventRow = events
      .map((ev, i) => (ev === mode.reviewEvent ? s.accentBold(`[${i + 1} ${ev}]`) : s.dim(` ${i + 1} ${ev} `)))
      .join('  ');

    const inner: string[] = [
      `Verdict: ${eventRow}`,
      ...(mode.ownPrOnly ? [s.warn('Own PR: GitHub only allows COMMENT reviews on your own pull request.')] : []),
      `Commit:  ${snapshot.pr.headSha.slice(0, 7)}`,
      '',
      s.bold(`Batched staged local drafts (${localState.stagedDrafts.length}):`),
      ...(localState.stagedDrafts.length === 0
        ? [s.dim(`  ${DAD_COPY.noDrafts}`)]
        : localState.stagedDrafts.map(
            (d) => `  • ${formatLineTarget(d.path, d.line, d.side, d.startLine)}: ${sanitizeOneLine(d.body)}`,
          )),
      '',
      s.bold('Review summary:'),
      `> ${sanitizeOneLine(mode.summaryText)}${mode.confirming ? '' : '_'}`,
      '',
    ];
    if (mode.confirming) {
      inner.push(
        s.warn(
          `Confirm publishing ${mode.reviewEvent} review with ${localState.stagedDrafts.length} batched comment(s) to GitHub?`,
        ),
      );
      inner.push(s.bold('Press y to submit to GitHub, or n / Esc to go back.'));
    } else {
      inner.push('Tab/←/→: Switch event   Type summary   Ctrl+G: $EDITOR   Enter: Confirm   Esc: Cancel');
    }
    pushBox('Submit GitHub Review', inner);
  } else if (mode.kind === 'celebration') {
    const textCol: string[] = [
      `${s.accentBold(dadFaceInline('wink', s.ascii))}  ${s.ok(s.bold(mode.message))}`,
      '',
      sanitizeOneLine(mode.detail),
      s.dim(DAD_COPY.tagline),
      '',
      s.dim('Press Enter or Esc to return to the PR.'),
    ];
    if (headerHasPixelArt) {
      pushBox('Review Approved', ['', ...textCol]);
    } else {
      const useHero = s.color && !s.ascii && bodyHeight >= 15 && cols >= 64;
      const art = renderDadPixelArt({
        mood: 'wink',
        size: useHero ? 'hero' : 'mini',
        color: s.color,
        truecolor: s.truecolor,
        ascii: s.ascii,
        accent: s.accent,
      });
      const paddedText = ['', ...textCol];
      const rowCount = Math.max(art.length, paddedText.length);
      const padArt = ' '.repeat(useHero ? 22 : s.color && !s.ascii ? 16 : 10);
      const inner: string[] = [];
      for (let i = 0; i < rowCount; i++) {
        const left = art[i] ?? padArt;
        const right = paddedText[i] ?? '';
        inner.push(right ? `${left}   ${right}` : left);
      }
      pushBox('Review Approved', inner);
    }
  } else if (mode.kind === 'demoEvents') {
    const inner: string[] = [
      'Trigger a simulated live GitHub sync event (zero network calls):',
      '',
      '  1  Incoming reply from @mira on thread #101 (tests live reply conflict)',
      '  2  CI unit-tests failure + GraphQL resolve thread #102',
      '  3  New head push: shift Ch1 lines, edit Ch2, drop Ch4 ref (updated-since-review)',
      '  4  Simulate GitHub sync error (literal notice, preserves last consistent view)',
      '  5  Trigger clean manual recovery sync',
      '',
      'Press 1-5 to fire an event, or Esc to cancel.',
    ];
    pushBox('Demo Live GitHub Event Simulator', inner);
  } else if (mode.kind === 'loading') {
    const pool = s.ascii ? LOADING_ASCII_SPINNER : LOADING_SPINNER_FRAMES;
    const spin = pool[mode.tick % pool.length] ?? '*';
    const msg = DAD_COPY.loadingFrames[mode.tick % DAD_COPY.loadingFrames.length]!;
    if (headerHasPixelArt) {
      pushBox('Working on it...', [
        '',
        `${s.accentBold(spin)} ${s.bold(sanitizeOneLine(mode.label))}`,
        '',
        s.dim(msg),
        '',
        s.dim('Esc cancel · q quit'),
      ]);
    } else {
      const useHero = s.color && !s.ascii && bodyHeight >= 15 && cols >= 64;
      const art = renderDadPixelArt({
        mood: 'reading',
        size: useHero ? 'hero' : 'mini',
        color: s.color,
        truecolor: s.truecolor,
        ascii: s.ascii,
        accent: s.accent,
        tick: mode.tick,
      });
      const textCol: string[] = ['', `${s.accentBold(spin)} ${s.bold(sanitizeOneLine(mode.label))}`, '', s.dim(msg)];
      const inner: string[] = [];
      for (let i = 0; i < Math.max(art.length, textCol.length); i++) {
        inner.push(`${art[i] ?? ''}   ${textCol[i] ?? ''}`.trimEnd());
      }
      pushBox('Working on it...', inner);
    }
  } else if (mode.kind === 'palette') {
    const matches = filterPaletteEntries(buildPaletteEntries(model), mode.query);
    const clamped = Math.min(mode.cursor, Math.max(0, matches.length - 1));
    const maxVisible = Math.max(4, Math.min(12, bodyHeight - 8));
    const startIdx = Math.max(0, clamped - maxVisible + 1);
    const slice = matches.slice(startIdx, startIdx + maxVisible);
    const kindBadge = (k: PaletteEntry['kind']): string =>
      k === 'chapter' ? '[CH]' : k === 'file' ? '[FILE]' : k === 'finding' ? '[FIND]' : '[CMD]';
    const inner: string[] = [
      `Search: > ${sanitizeOneLine(mode.query)}_`,
      '',
      ...(slice.length === 0
        ? [s.dim('  No matching chapters, files, findings, or commands.')]
        : slice.map((item, idx) => {
            const absIdx = startIdx + idx;
            const selected = absIdx === clamped;
            const ptr = selected ? (s.ascii ? '>' : '▸') : ' ';
            const hint = item.hint ? `  ${s.dim(sanitizeOneLine(item.hint))}` : '';
            const row = `${ptr} ${kindBadge(item.kind)} ${sanitizeOneLine(item.label)}${hint}`;
            return selected ? s.selectedRow(fitStyled(row, boxW - 4)) : fitStyled(row, boxW - 4);
          })),
      '',
      s.dim(`${matches.length} match(es) · ↑/↓ select · Enter jump/run · Esc close`),
    ];
    pushBox('Jump & Command Palette', inner);
  } else if (mode.kind === 'help') {
    const inner: string[] = [
      s.accentBold('Navigation'),
      '  1/2/3       Switch tabs: Overview · Findings · Recap   / or :  Jump & command palette',
      '  j/k or ↑/↓  Move selection   J/K or PgUp/PgDn  Scroll detail pane   n  Next unreviewed/changed',
      '  [ / ]       Step diff line cursor   V  Toggle multi-line range   F  Chapters / All Files',
      '  { / }       Step open findings inline on Overview   z  Focus mode (full-width diff)',
      '  Enter       Expand/collapse mechanical chapter   e  Expand/fold long GitHub threads',
      '  Esc         Unwind one layer (modal -> range -> cursor -> finding -> focus -> files)',
      '  t           Cycle warm dad accent palette',
      '',
      s.accentBold('Local Reviewer State (saved by content hash, never sent to GitHub)'),
      '  v / Space   Toggle chapter reviewed locally   [~] marks chapters changed since review',
      '  d / a / u   Triage finding: dismiss / addressed / reopen   f  Filter   L  Verification ledger',
      '  B           Batch-stage all open P0/P1 findings as local drafts   c -> Ctrl+D  Stage draft',
      '',
      s.accentBold('Published GitHub Actions (always require explicit confirmation)'),
      '  r           Reply to active GitHub inline thread   x  Resolve/unresolve thread (GraphQL)',
      '  c           Post new line or multi-line range comment (Ctrl+G opens $EDITOR)',
      '  p           Post verified finding inline (with marker deduplication)',
      '  W           Submit batched GitHub review (Approve / Request Changes / Comment)',
      '  S / R       Sync live GitHub state now / apply pending update   !  Demo events   q  Quit',
    ];
    pushBox('dad Help', inner);
  }

  while (lines.length < bodyHeight) lines.push('');
  return lines.slice(0, bodyHeight);
}

/**
 * Pure frame renderer producing exact `rows` lines each bounded to `cols` visible columns.
 * Handles wide (>=100 cols), compact (~64 cols), truecolor, ANSI-16, and --no-color cleanly.
 */
export function renderFrame(model: RenderModel): string[] {
  const { cols, rows, snapshot, review, round, localState, syncStatus, style: s } = model;
  const mood = moodFor(model);
  const tick = model.mode.kind === 'loading' ? model.mode.tick : model.recapLoading ? (model.recapLoadingTick ?? 0) : 0;
  const recapTabLabel = model.recapLoading ? '3 Recap…' : '3 Recap';

  const prRef = `${sanitizeOneLine(snapshot.pr.owner)}/${sanitizeOneLine(snapshot.pr.repo)}#${snapshot.pr.number}`;
  const face = dadFaceInline(mood, s.ascii, tick);
  const sha = snapshot.pr.headSha.slice(0, 7);

  const openFindingsCount = review.findings.filter(
    (f) => (localState.findingTriage[f.fingerprint] ?? 'open') === 'open',
  ).length;

  const tab = (id: ActiveTab, label: string): string =>
    model.activeTab === id ? s.accentBold(`[${label}]`) : s.dim(` ${label} `);

  const localDeskBadge = deskBadge({ snapshot, localState, style: s });
  const draftBadge = localDeskBadge
    ? localDeskBadge
    : localState.stagedDrafts.length > 0
      ? ` · ${s.accentFg(`${localState.stagedDrafts.length} staged`)}`
      : '';

  const useHeroHeader = !model.focusMode && s.color && !s.ascii && cols >= 88 && rows >= 28;
  const useCompactPixelHeader = !model.focusMode && !useHeroHeader && s.color && !s.ascii && cols >= 80 && rows >= 20;
  const usePixelHeader = useHeroHeader || useCompactPixelHeader;
  const headerLines: string[] = [];

  if (useHeroHeader) {
    const art = renderDadPixelArt({
      mood,
      size: 'hero',
      color: s.color,
      truecolor: s.truecolor,
      ascii: s.ascii,
      accent: s.accent,
      tick,
    });
    const reviewedCount = model.story.chapters.filter((c) => localState.reviewedChapterKeys.includes(c.key)).length;
    const rightW = Math.max(24, cols - 25);
    const verdictStr = s.verdict(model.story.verdict, model.story.verdict.toUpperCase());
    const scoreStr = s.bold(`Score ${review.score}/5`);
    const impactStr = formatRiskSummary(review, s);
    const effortStr = review.effort ? `  ·  ${formatEffortBadge(review.effort, s)}` : '';
    const tldrLines = wrapPlain(model.story.tldr, rightW);
    const checksInline = snapshot.checks
      .map((c) => {
        const icon = c.conclusion === 'success' ? s.ok('✓') : c.conclusion === 'failure' ? s.err('✗') : s.warn('…');
        return `${icon} ${sanitizeOneLine(c.name)}`;
      })
      .join('  ');

    const rightRows: readonly string[] = [
      `${s.accentBold(`${face} dad`)}  ${s.bold(prRef)}  ${s.dim(`[${sha}]`)}`,
      s.bold(sanitizeOneLine(snapshot.pr.title)),
      `${tab('overview', '1 Overview')} ${tab('findings', `2 Findings (${openFindingsCount})`)} ${tab('recap', recapTabLabel)}  ·  ${syncBadge(syncStatus, s)}${draftBadge}`,
      `${checksBadge(snapshot.checks, s)}  ·  ${roundBadge(round, s)}`,
      `${verdictStr}  ·  ${scoreStr}  ·  ${impactStr}${effortStr}  ·  ${reviewedCount}/${model.story.chapters.length} reviewed`,
      '',
      tldrLines[0] ?? '',
      tldrLines[1] ?? '',
      checksInline,
      `${s.dim(`${DAD_COPY.tagline}  (${s.accent.name} · t accent${model.demoMode ? ' · ! demo events' : ''})`)}`,
    ];
    for (let i = 0; i < art.length; i++) {
      headerLines.push(fitStyled(` ${art[i]}  ${rightRows[i] ?? ''}`, cols));
    }
    headerLines.push(rule(cols, s));
  } else if (useCompactPixelHeader) {
    const art = renderDadPixelArt({
      mood,
      size: 'header',
      color: s.color,
      truecolor: s.truecolor,
      ascii: s.ascii,
      accent: s.accent,
      tick,
    });
    const reviewedCount = model.story.chapters.filter((c) => localState.reviewedChapterKeys.includes(c.key)).length;
    const rightW = Math.max(24, cols - 19);
    const verdictStr = s.verdict(model.story.verdict, model.story.verdict.toUpperCase());
    const scoreStr = s.bold(`Score ${review.score}/5`);
    const impactStr = formatRiskSummary(review, s);
    const effortStr = review.effort ? `  ·  ${formatEffortBadge(review.effort, s)}` : '';
    const tldrLines = wrapPlain(model.story.tldr, rightW);
    const checksInline = snapshot.checks
      .map((c) => {
        const icon = c.conclusion === 'success' ? s.ok('✓') : c.conclusion === 'failure' ? s.err('✗') : s.warn('…');
        return `${icon} ${sanitizeOneLine(c.name)}`;
      })
      .join('  ');

    const rightRows: readonly string[] = [
      `${s.accentBold(`${face} dad`)}  ${s.bold(prRef)}  ${sanitizeOneLine(snapshot.pr.title)}  ${s.dim(`[${sha}]`)}`,
      `${tab('overview', '1 Overview')} ${tab('findings', `2 Findings (${openFindingsCount})`)} ${tab('recap', recapTabLabel)}  ·  ${syncBadge(syncStatus, s)}${draftBadge}`,
      `${checksBadge(snapshot.checks, s)}  ·  ${roundBadge(round, s)}`,
      `${verdictStr}  ·  ${scoreStr}  ·  ${impactStr}${effortStr}  ·  ${reviewedCount}/${model.story.chapters.length} reviewed`,
      tldrLines[0] ?? '',
      `${checksInline}  ·  ${s.dim(`${DAD_COPY.tagline} (${s.accent.name} · t)`)}`,
    ];
    for (let i = 0; i < art.length; i++) {
      headerLines.push(fitStyled(` ${art[i]}  ${rightRows[i] ?? ''}`, cols));
    }
    headerLines.push(rule(cols, s));
  } else {
    headerLines.push(
      fitStyled(
        `${s.accentBold(`${face} dad`)}  ${s.bold(prRef)}  ${sanitizeOneLine(snapshot.pr.title)}  ${s.dim(`[${sha}]`)}`,
        cols,
      ),
    );
    headerLines.push(
      fitStyled(
        `${tab('overview', '1 Overview')} ${tab('findings', `2 Findings (${openFindingsCount})`)} ${tab('recap', recapTabLabel)} ${checksBadge(snapshot.checks, s)} · ${roundBadge(round, s)} · ${syncBadge(syncStatus, s)}${draftBadge}`,
        cols,
      ),
    );
  }

  const banners: string[] = [];
  if (model.pendingUpdateLabel) {
    banners.push(
      fitStyled(
        s.warn(
          `[Update waiting] ${sanitizeOneLine(model.pendingUpdateLabel)} · ${model.mode.kind === 'browsing' ? 'press R to refresh diff' : 'will apply after closing editor'}`,
        ),
        cols,
      ),
    );
  }
  if (syncStatus.state === 'error' && syncStatus.errorMessage) {
    banners.push(
      fitStyled(
        s.err(`${DAD_COPY.errorSyncPrefix} ${sanitizeOneLine(syncStatus.errorMessage)} ${DAD_COPY.errorOfflineHint}`),
        cols,
      ),
    );
  }
  if (model.story.droppedRefs.length > 0) {
    const first = model.story.droppedRefs[0]!;
    banners.push(
      fitStyled(
        s.warn(
          `${DAD_COPY.errorDroppedRefs(model.story.droppedRefs.length)} (${sanitizeOneLine(first.file)}:${first.previousStart})`,
        ),
        cols,
      ),
    );
  }
  if (model.conflictNotice && model.mode.kind === 'browsing') {
    banners.push(
      fitStyled(
        s.err(
          `${DAD_COPY.conflictPrefix} @${sanitizeOneLine(model.conflictNotice.author)} commented on thread #${model.conflictNotice.threadRootId}: "${sanitizeOneLine(model.conflictNotice.body)}"`,
        ),
        cols,
      ),
    );
  }
  if (model.statusMessage) {
    banners.push(fitStyled(s.info(sanitizeOneLine(model.statusMessage)), cols));
  }

  const quitHint = model.returnToDashboard ? 'q back · Q quit' : 'q quit';
  const footerHints =
    model.mode.kind === 'browsing'
      ? cols >= 100
        ? `1/2/3 · / jump · j/k · n next · {/} find · [/] line · z focus · F files · v rev · B stage · r/c/W · ? · ${quitHint}`
        : `1/2/3 · / · j/k · n · {/} · z · r/c/W · ? · ${model.returnToDashboard ? 'q/Q' : 'q'}`
      : 'Esc back/cancel · q quit';
  const footer = fitStyled(s.dim(footerHints), cols);

  const chromeRows = headerLines.length + banners.length + 2; // header + banners + 1 rule + 1 footer
  const bodyHeight = Math.max(4, rows - chromeRows);

  const body =
    model.mode.kind !== 'browsing'
      ? renderModalLines(model, bodyHeight, usePixelHeader)
      : model.activeTab === 'overview'
        ? renderOverviewTab(model, bodyHeight, usePixelHeader)
        : model.activeTab === 'findings'
          ? renderFindingsTab(model, bodyHeight)
          : renderRecapTab(model, bodyHeight);

  const paddedBody = body.slice(0, bodyHeight);
  while (paddedBody.length < bodyHeight) paddedBody.push('');

  return [...headerLines, ...banners, ...paddedBody, rule(cols, s), footer];
}

const LOADING_SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const LOADING_ASCII_SPINNER = ['|', '/', '-', '\\'] as const;

export interface LoadingStageEntry {
  readonly stage: string;
  readonly label: string;
  readonly state: 'start' | 'done' | 'fail';
  readonly startedAt: number;
  readonly endedAt?: number;
}

export interface LoadingRenderModel {
  readonly cols: number;
  readonly rows: number;
  readonly targetLabel: string;
  readonly targetTitle?: string;
  readonly backendNote?: string;
  readonly startedAt: number;
  readonly nowMs: number;
  readonly tick: number;
  readonly stages: readonly LoadingStageEntry[];
  readonly error?: string;
  readonly returnToDashboard?: boolean;
  readonly style: StyleKit;
}

function formatElapsedShort(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const secs = Math.floor(safe / 1000);
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s`;
}

function renderCometRail(width: number, tick: number, s: StyleKit): string {
  const len = Math.max(8, width);
  const pos = (1 - Math.cos(tick * 0.14)) / 2;
  const center = pos * (len - 1);
  if (s.ascii || !s.color) {
    let raw = '';
    for (let i = 0; i < len; i++) {
      const d = Math.abs(i - center);
      raw += d < 1.2 ? '=' : d < 2.6 ? '-' : '.';
    }
    return s.color ? s.accentFg(raw) : raw;
  }
  if (!s.truecolor) {
    let out = '';
    for (let i = 0; i < len; i++) {
      const d = Math.abs(i - center);
      out += d < 1.8 ? s.accentBold('━') : s.border('─');
    }
    return out;
  }
  const [ar, ag, ab] = s.accent.rgb;
  const peak: readonly [number, number, number] = [255, 246, 230];
  const base: readonly [number, number, number] = [66, 76, 94];
  const mix = (
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    t: number,
  ): readonly [number, number, number] => [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
  let out = '';
  for (let i = 0; i < len; i++) {
    const d = Math.abs(i - center);
    if (d < 1.3) {
      const c = mix(peak, [ar, ag, ab], d / 1.3);
      out += `\u001b[38;2;${c[0]};${c[1]};${c[2]}m━`;
    } else if (d < 3.4) {
      const c = mix([ar, ag, ab], base, (d - 1.3) / 2.1);
      out += `\u001b[38;2;${c[0]};${c[1]};${c[2]}m${d < 2.4 ? '━' : '╸'}`;
    } else {
      out += `\u001b[38;2;${base[0]};${base[1]};${base[2]}m─`;
    }
  }
  return `${out}\u001b[0m`;
}

/**
 * Render an immediate, live-animated `dad` loading / progress screen while fetching PR data,
 * running the multi-lens review engine + second look, and writing narrative chapters.
 */
export function renderLoadingFrame(model: LoadingRenderModel): string[] {
  const { cols, rows, style: s } = model;
  const isErr = Boolean(model.error);
  const mood: DadMood = isErr ? 'error' : 'reading';
  const eyeTick = Math.floor(model.tick / 10);
  const face = dadFaceInline(mood, s.ascii, eyeTick);
  const spinnerPool = s.ascii ? LOADING_ASCII_SPINNER : LOADING_SPINNER_FRAMES;
  const spin = spinnerPool[model.tick % spinnerPool.length] ?? '*';
  const elapsed = formatElapsedShort(model.nowMs - model.startedAt);
  const safeTarget = sanitizeOneLine(model.targetLabel);
  const safeTitle = model.targetTitle ? sanitizeOneLine(model.targetTitle) : '';
  const safeBackend = model.backendNote ? sanitizeOneLine(model.backendNote) : '';
  const dadPhrase = DAD_COPY.loadingFrames[Math.floor(model.tick / 35) % DAD_COPY.loadingFrames.length]!;

  // Top bar (compact so centered card has generous breathing room)
  const topLeft = `${s.accentBold(`${face} dad`)}  ${s.bold(safeTarget)}${safeTitle ? `  ${s.dim(safeTitle)}` : ''}`;
  const topRight = isErr
    ? s.err(`✗ load failed · ${elapsed}`)
    : `${s.accentBold(`${spin} reading...`)}  ${s.dim(elapsed)}`;
  const headerLines: string[] = [fitStyled(`${topLeft}   ${topRight}`, cols), rule(cols, s)];

  const footerText = isErr
    ? `r retry · t accent · ${model.returnToDashboard ? 'q/Esc back to dashboard · Q quit' : 'q/Esc quit'}`
    : `t accent (${s.accent.name}) · ${model.returnToDashboard ? 'q/Esc cancel (back to dashboard) · Q quit' : 'q/Esc cancel'}`;
  const footer = fitStyled(s.dim(footerText), cols);

  const bodyHeight = Math.max(6, rows - headerLines.length - 2);
  const cardW = Math.max(40, Math.min(cols - 4, 94));
  const innerW = Math.max(24, cardW - 4);
  const useHeroArt = s.color && !s.ascii && cols >= 82 && bodyHeight >= 16;
  const useHeaderArt = !useHeroArt && s.color && !s.ascii && cols >= 62 && bodyHeight >= 11;

  const contentLines: string[] = [];

  if (useHeroArt || useHeaderArt) {
    const art = renderDadPixelArt({
      mood,
      size: useHeroArt ? 'hero' : 'header',
      color: s.color,
      truecolor: s.truecolor,
      ascii: s.ascii,
      accent: s.accent,
      tick: eyeTick,
    });
    const artW = useHeroArt ? 22 : 16;
    const textW = Math.max(20, innerW - artW - 3);
    const rightCol: string[] = [
      '',
      isErr
        ? s.err(s.bold(`Could not load ${safeTarget}`))
        : `${s.accentBold(spin)} ${s.bold(`Reviewing ${safeTarget}`)}  ${s.dim(elapsed)}`,
      ...(safeTitle ? [s.dim(safeTitle)] : []),
      ...(safeBackend ? [s.dim(`Engine: ${safeBackend}`)] : []),
      '',
      isErr ? s.warn('Press r to retry, or q to go back.') : s.dim(dadPhrase),
      '',
      ...(isErr ? [] : [renderCometRail(Math.min(textW, 44), model.tick, s)]),
    ];
    const rowCount = Math.max(art.length, rightCol.length);
    const emptyArt = ' '.repeat(artW);
    for (let i = 0; i < rowCount; i++) {
      const left = art[i] ?? emptyArt;
      const right = rightCol[i] ? fitStyled(rightCol[i]!, textW) : '';
      contentLines.push(right ? `${left}   ${right}` : left);
    }
  } else {
    contentLines.push(
      isErr
        ? s.err(s.bold(`${face} Could not load ${safeTarget}`))
        : `${s.accentBold(`${face} ${spin}`)} ${s.bold(`Reviewing ${safeTarget}`)}  ${s.dim(elapsed)}`,
    );
    if (safeTitle) contentLines.push(s.dim(safeTitle));
    if (safeBackend) contentLines.push(s.dim(`Engine: ${safeBackend}`));
    contentLines.push(isErr ? s.warn('Press r to retry, or q to go back.') : s.dim(dadPhrase));
    if (!isErr) contentLines.push(renderCometRail(Math.min(innerW, 44), model.tick, s));
  }

  contentLines.push('');

  if (model.stages.length === 0) {
    contentLines.push(`  ${s.accentBold(spin)} ${s.dim('preparing pull request and review pipeline...')}`);
  } else {
    const maxStages = Math.max(3, bodyHeight - contentLines.length - (isErr ? 5 : 3));
    for (const entry of model.stages.slice(-maxStages)) {
      const dur = formatElapsedShort((entry.endedAt ?? model.nowMs) - entry.startedAt);
      const icon =
        entry.state === 'done'
          ? s.ok(s.ascii ? '+' : '✓')
          : entry.state === 'fail'
            ? s.err(s.ascii ? 'x' : '✗')
            : s.accentBold(spin);
      const label = sanitizeOneLine(entry.label);
      const styledLabel =
        entry.state === 'start' ? s.bold(label) : entry.state === 'fail' ? s.err(label) : s.dim(label);
      contentLines.push(fitStyled(`  ${icon} ${styledLabel}  ${s.dim(dur)}`, innerW));
    }
  }

  if (model.error) {
    contentLines.push('');
    for (const errLine of wrapPlain(sanitizeOneLine(model.error), Math.max(20, innerW - 2)).slice(0, 3)) {
      contentLines.push(`  ${s.err(errLine)}`);
    }
  }

  const hBar = s.ascii ? '-' : '─';
  const vBar = s.ascii ? '|' : '│';
  const tl = s.ascii ? '+' : '╭';
  const tr = s.ascii ? '+' : '╮';
  const bl = s.ascii ? '+' : '╰';
  const br = s.ascii ? '+' : '╯';
  const cardTitle = isErr ? ' Load Failed ' : ' Reading PR ';
  const rightTag = ` ${elapsed} `;
  const topLeftSeg = `${hBar}${cardTitle}`;
  const topRightSeg = `${rightTag}${hBar}`;
  const midDash = Math.max(1, cardW - 2 - topLeftSeg.length - topRightSeg.length);

  const cardLines: string[] = [
    `${s.accentFg(`${tl}${hBar}`)}${s.accentBold(cardTitle)}${s.accentFg(hBar.repeat(midDash))}${s.dim(rightTag)}${s.accentFg(`${hBar}${tr}`)}`,
    ...contentLines
      .slice(0, Math.max(3, bodyHeight - 2))
      .map((line) => `${s.accentFg(vBar)} ${fitStyled(line, innerW)} ${s.accentFg(vBar)}`),
    s.accentFg(`${bl}${hBar.repeat(Math.max(0, cardW - 2))}${br}`),
  ];

  const topPad = Math.max(0, Math.floor((bodyHeight - cardLines.length) / 2));
  const leftPad = ' '.repeat(Math.max(0, Math.floor((cols - cardW) / 2)));
  const body: string[] = [];
  for (let i = 0; i < topPad; i++) body.push('');
  for (const row of cardLines) body.push(fitStyled(`${leftPad}${row}`, cols));
  while (body.length < bodyHeight) body.push('');

  return [...headerLines, ...body.slice(0, bodyHeight), rule(cols, s), footer];
}
