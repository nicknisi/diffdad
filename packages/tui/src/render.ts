import { DAD_COPY, dadFaceInline, type DadMood, type StyleKit } from './brand.ts';
import { extractInlineMarkers, normalizePath } from './hash.ts';
import type { DadTuiMode } from './machine.ts';
import { renderDadPixelArt } from './pixel-art.ts';
import { chapterCollapseState, computeUncoveredHunks, findingsForChapter, threadsForChapter } from './reanchor.ts';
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
  /** Finding fingerprints currently checked `[x]` for clipboard copy (`c` / `Y`) and batch GitHub posting (`p`). */
  readonly checkedFindings?: ReadonlySet<string>;
  /** Finding fingerprints posted in a GitHub review summary body during this session (for unanchored/out-of-hunk items). */
  readonly postedSummaryFingerprints?: ReadonlySet<string>;
  /** Vertical scroll offset inside active detail pane. */
  readonly detailScroll: number;
  /** Transient status toast (dedup warning, comment sent, local state change, etc.). */
  readonly statusMessage: string | null;
  /** Active live background review progress notice while interactive workbench is open early. */
  readonly backgroundReviewNote?: string | null;
  /** Terminal error from a failed background review (distinct from a clean 0-finding diff). */
  readonly backgroundReviewError?: string | null;
  /** Active live reply conflict banner (persisted until acknowledged or composer closed). */
  readonly conflictNotice: LiveConflictNotice | null;
  /** Whether simulated demo event hotkeys are active. */
  readonly demoMode: boolean;
  /** Whether quitting with `q` returns to the PR dashboard (`Q` quits completely). */
  readonly returnToDashboard?: boolean;
  readonly style: StyleKit;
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
  if (model.mode.kind === 'loading') return 'reading';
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

function sliceListWindow(options: {
  readonly header?: readonly string[];
  readonly blocks: readonly (readonly string[])[];
  readonly cursor: number;
  readonly height: number;
  readonly width: number;
  readonly style: StyleKit;
}): string[] {
  const header = options.header ?? [];
  const { blocks, height, width, style: s } = options;
  if (blocks.length === 0) return header.slice(0, height);
  const avail = Math.max(1, height - header.length);
  const totalLines = blocks.reduce((sum, b) => sum + b.length, 0);
  if (totalLines <= avail) {
    return [...header, ...blocks.flat()];
  }

  const clamped = Math.max(0, Math.min(options.cursor, blocks.length - 1));
  let start = 0;
  while (start < clamped) {
    const topHint = start > 0 ? 1 : 0;
    const bottomHint = clamped < blocks.length - 1 ? 1 : 0;
    let span = 0;
    for (let i = start; i <= clamped; i++) span += blocks[i]!.length;
    if (topHint + span + bottomHint <= avail) break;
    start += 1;
  }

  const topHint = start > 0 ? 1 : 0;
  let end = start;
  let used = topHint;
  while (end < blocks.length) {
    const nextLen = blocks[end]!.length;
    const needsBottom = end < blocks.length - 1 ? 1 : 0;
    if (used + nextLen + needsBottom > avail && end > start) break;
    used += nextLen;
    end += 1;
  }

  const out: string[] = [...header];
  if (start > 0 && out.length < height) {
    const arrow = s.ascii ? '^' : '↑';
    out.push(s.dim(fitStyled(`${arrow} ${start} more above`, width)));
  }
  for (let i = start; i < end; i++) {
    for (const line of blocks[i]!) {
      if (out.length < height) out.push(line);
    }
  }
  if (end < blocks.length && out.length < height) {
    const arrow = s.ascii ? 'v' : '↓';
    out.push(s.dim(fitStyled(`${arrow} ${blocks.length - end} more below`, width)));
  }
  return out;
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

function renderFileListLines(model: RenderModel, width: number, maxHeight: number): string[] {
  const { snapshot, review, localState, threads, style: s } = model;
  const fileCursor = model.fileCursor ?? 0;
  const header = [s.bold(`All Files (${snapshot.files.length})`) + s.dim('  [F: Chapters]')];
  if (snapshot.files.length === 0) {
    return [...header, s.dim('  (no diff files)')];
  }
  const blocks: string[][] = snapshot.files.map((f, idx) => {
    const selected = idx === fileCursor;
    const ptr = selected ? (s.ascii ? '>' : '▸') : ' ';
    const norm = normalizePath(f.file);
    const fileFindings = review.findings.filter(
      (fd) => normalizePath(fd.path) === norm && (localState.findingTriage[fd.fingerprint] ?? 'open') === 'open',
    );
    const fileThreads = threads.filter((t) => normalizePath(t.path) === norm && !t.isResolved);
    const badge = f.isNewFile ? '[A]' : f.isDeleted ? '[D]' : '[M]';
    const row = `${ptr} ${badge} ${sanitizeOneLine(f.file)}`;
    const meta: string[] = [`${f.hunks.length}h`];
    if (fileFindings.length > 0)
      meta.push(s.severity(fileFindings[0]!.priority, `${fileFindings.length} ${fileFindings[0]!.priority}+`));
    if (fileThreads.length > 0) meta.push(s.warn(`${fileThreads.length} thread${fileThreads.length === 1 ? '' : 's'}`));
    return [
      selected ? s.selectedRow(fitStyled(row, width)) : fitStyled(row, width),
      fitStyled(`    ${meta.join(' · ')}`, width),
    ];
  });
  return sliceListWindow({ header, blocks, cursor: fileCursor, height: maxHeight, width, style: s });
}

function renderFileDetailLines(model: RenderModel, width: number): string[] {
  const { snapshot, review, localState, threads, diffLineCursor, rangeAnchorIndex, style: s } = model;
  const file = snapshot.files[model.fileCursor ?? 0];
  if (!file) return [s.dim('No file selected.')];
  const norm = normalizePath(file.file);
  const lines: string[] = [];
  const flag = file.isNewFile ? ' [new file]' : file.isDeleted ? ' [deleted]' : '';
  lines.push(
    `${s.bold(sanitizeOneLine(file.file))}${s.dim(flag)}  ${s.dim(`(${file.hunks.length}h · [/] line · V range · C comment)`)}`,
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
      for (const c of thread.comments) {
        for (const bl of wrapPlain(`@${sanitizeOneLine(c.author)}: ${c.body}`, width - 4)) {
          lines.push(`    ${bl}`);
        }
      }
    }
    lines.push('');
  }

  const fileDrafts = localState.stagedDrafts.filter((d) => normalizePath(d.path) === norm);
  if (fileDrafts.length > 0) {
    lines.push(s.accentBold(`Staged Local Drafts (${fileDrafts.length}) · Not sent to GitHub`));
    for (const d of fileDrafts) {
      lines.push(`  [DRAFT] ${formatLineTarget(d.path, d.line, d.side, d.startLine)} ${sanitizeOneLine(d.body)}`);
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

function renderChapterListLines(
  model: RenderModel,
  width: number,
  uncovered: readonly UncoveredHunk[],
  maxHeight: number,
): string[] {
  const { story, snapshot, review, localState, manualCollapseOverrides, chapterCursor, style: s } = model;
  const reviewedSet = new Set(localState.reviewedChapterKeys);
  const header: string[] = [];

  const reviewedCount = story.chapters.filter((c) => reviewedSet.has(c.key)).length;
  header.push(s.bold(`Chapters (${reviewedCount}/${story.chapters.length} reviewed)`) + s.dim('  [F: Files]'));
  if (reviewedCount === story.chapters.length && story.chapters.length > 0) {
    header.push(s.ok(DAD_COPY.allReviewed));
  }

  const blocks: string[][] = story.chapters.map((chapter, idx) => {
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
    const revBox = isReviewed ? '[x]' : '[ ]';
    const riskTag = chapter.risk === 'high' ? 'HI' : chapter.risk === 'medium' ? 'MD' : 'LO';
    const row1 = `${ptr} ${revBox} [${riskTag}] ${sanitizeOneLine(chapter.title)}`;

    const metaParts: string[] = [`${chapter.hunks.length}h`];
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
    return [
      selected ? s.selectedRow(fitStyled(row1, width)) : fitStyled(row1, width),
      fitStyled(`    ${metaParts.join(' · ')}`, width),
    ];
  });

  if (uncovered.length > 0) {
    const idx = story.chapters.length;
    const selected = idx === chapterCursor;
    const ptr = selected ? (s.ascii ? '>' : '▸') : ' ';
    const row = `${ptr} [!] Not in the story (${uncovered.length} uncovered hunk${uncovered.length === 1 ? '' : 's'})`;
    blocks.push([selected ? s.selectedRow(fitStyled(row, width)) : s.warn(fitStyled(row, width))]);
  }

  return sliceListWindow({ header, blocks, cursor: chapterCursor, height: maxHeight, width, style: s });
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
  const collapse = chapterCollapseState(chapter, snapshot.files, review.findings, localState, manualCollapseOverrides);

  const reviewBadge = isReviewed ? s.ok('[Reviewed locally]') : s.dim('[Unreviewed locally]');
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
      for (const c of thread.comments) {
        for (const bl of wrapPlain(`@${sanitizeOneLine(c.author)}: ${c.body}`, width - 4)) {
          lines.push(`    ${bl}`);
        }
      }
    }
    lines.push('');
  }

  // Local staged drafts anchored in this chapter's files (strictly marked local & unsubmitted)
  const chapterFiles = new Set(chapter.hunks.map((h) => normalizePath(h.file)));
  const localDrafts = localState.stagedDrafts.filter((d) => chapterFiles.has(normalizePath(d.path)));
  if (localDrafts.length > 0) {
    lines.push(s.accentBold(`Staged Local Drafts (${localDrafts.length}) · Not sent to GitHub`));
    for (const d of localDrafts) {
      lines.push(`  [DRAFT] ${formatLineTarget(d.path, d.line, d.side, d.startLine)} ${sanitizeOneLine(d.body)}`);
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

function formatScoreStrip(
  review: ReviewResult,
  verdict: RenderModel['story']['verdict'],
  s: StyleKit,
  width: number,
): readonly [labels: string, values: string] {
  const filledGlyph = s.ascii ? '*' : '●';
  const emptyGlyph = s.ascii ? '.' : '○';

  let confVal: string;
  if (review.sources.includes('failed')) {
    confVal = s.pill('err', ' Score ! ');
  } else if (review.sources.includes('pending')) {
    confVal = `${s.pill('dim', ' Score … ')} ${s.dim(emptyGlyph.repeat(5))}`;
  } else {
    const tone: 'ok' | 'warn' | 'err' = review.score >= 4 ? 'ok' : review.score === 3 ? 'warn' : 'err';
    const pipFn = tone === 'ok' ? s.ok : tone === 'warn' ? s.warn : s.err;
    const pips = `${pipFn(filledGlyph.repeat(review.score))}${s.dim(emptyGlyph.repeat(5 - review.score))}`;
    confVal = `${s.pill(tone, ` Score ${review.score}/5 `)} ${pips}`;
  }

  const impactTone: 'ok' | 'warn' | 'err' =
    review.impact.band === 'high' ? 'err' : review.impact.band === 'medium' ? 'warn' : 'ok';
  const impactPipFn = impactTone === 'ok' ? s.ok : impactTone === 'warn' ? s.warn : s.err;
  const impactLevel = Math.max(0, Math.min(5, review.impact.level));
  const impactPips = `${impactPipFn(filledGlyph.repeat(impactLevel))}${s.dim(emptyGlyph.repeat(5 - impactLevel))}`;
  const impactVal = `${s.pill(impactTone, ` ${review.impact.band} ${review.impact.level}/5 `)} ${impactPips}`;

  const verdictTone: 'ok' | 'warn' | 'err' = verdict === 'safe' ? 'ok' : verdict === 'caution' ? 'warn' : 'err';
  const verdictVal = s.pill(verdictTone, ` ${verdict.toUpperCase()} `);

  const colsSpec: { readonly label: string; readonly value: string; readonly w: number }[] = [
    { label: 'CONFIDENCE', value: confVal, w: 20 },
    { label: 'IMPACT', value: impactVal, w: 21 },
    { label: 'VERDICT', value: verdictVal, w: 12 },
  ];
  if (review.effort && width >= 66) {
    colsSpec.push({
      label: 'EFFORT',
      value: `${s.bold(`~${review.effort.minutes}m`)} ${s.dim(review.effort.level)}`,
      w: 16,
    });
  }

  const labels = colsSpec.map((c) => fitStyled(s.dim(c.label), c.w)).join('  ');
  const values = colsSpec.map((c) => fitStyled(c.value, c.w)).join('  ');
  return [labels, values];
}

function formatScoreRow(review: ReviewResult, verdict: RenderModel['story']['verdict'], s: StyleKit): string {
  const filledGlyph = s.ascii ? '*' : '●';
  const emptyGlyph = s.ascii ? '.' : '○';
  let scoreStr: string;
  if (review.sources.includes('failed')) {
    scoreStr = s.pill('err', ' Score ! ');
  } else if (review.sources.includes('pending')) {
    scoreStr = `${s.dim(emptyGlyph.repeat(5))} ${s.pill('dim', ' Score … ')}`;
  } else {
    const tone: 'ok' | 'warn' | 'err' = review.score >= 4 ? 'ok' : review.score === 3 ? 'warn' : 'err';
    const pipFn = tone === 'ok' ? s.ok : tone === 'warn' ? s.warn : s.err;
    const pips = `${pipFn(filledGlyph.repeat(review.score))}${s.dim(emptyGlyph.repeat(5 - review.score))}`;
    scoreStr = `${pips} ${s.pill(tone, ` Score ${review.score}/5 `)}`;
  }

  const verdictStr = s.verdict(verdict, verdict.toUpperCase());
  const impactFn = review.impact.band === 'high' ? s.err : review.impact.band === 'medium' ? s.warn : s.ok;
  const impactStr = impactFn(`Impact ${review.impact.band} (${review.impact.level}/5)`);
  const effortStr = review.effort ? `  ·  ${s.dim(`Effort ~${review.effort.minutes}m`)}` : '';
  return `${scoreStr}  ·  ${verdictStr}  ·  ${impactStr}${effortStr}`;
}

function renderOverviewTab(model: RenderModel, bodyHeight: number): string[] {
  const { cols, snapshot, story, style: s } = model;
  const wide = cols >= 100;
  const uncovered = computeUncoveredHunks(snapshot.files, story.chapters);
  const lines: string[] = [];

  const tldrLines = wrapPlain(story.tldr, cols).slice(0, 2);
  for (const tl of tldrLines) {
    lines.push(fitStyled(tl, cols));
  }
  if (tldrLines.length > 0) lines.push(rule(cols, s));

  const remaining = Math.max(4, bodyHeight - lines.length);

  const isFilesView = model.overviewView === 'files';
  if (wide) {
    const leftW = Math.min(44, Math.max(32, Math.floor(cols * 0.36)));
    const rightW = Math.max(20, cols - leftW - 3);
    const leftLines = isFilesView
      ? renderFileListLines(model, leftW, remaining)
      : renderChapterListLines(model, leftW, uncovered, remaining);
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
    const maxListCap = Math.max(5, Math.floor(remaining * 0.45));
    const leftLines = isFilesView
      ? renderFileListLines(model, cols, maxListCap)
      : renderChapterListLines(model, cols, uncovered, maxListCap);
    const detailAll = isFilesView
      ? renderFileDetailLines(model, cols)
      : renderChapterDetailLines(model, cols, uncovered);
    const listCap = Math.min(leftLines.length, maxListCap);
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

function renderFindingsTab(model: RenderModel, bodyHeight: number): string[] {
  const { cols, review, snapshot, localState, findingFilter, findingCursor, checkedFindings, style: s } = model;
  const wide = cols >= 100;
  const items = filteredFindings(review.findings, localState, findingFilter);
  const openMarkers = openFindingMarkers(model.threads);
  const lines: string[] = [];

  const openTotal = review.findings.filter(
    (f) => (localState.findingTriage[f.fingerprint] ?? 'open') === 'open',
  ).length;
  const checkedTotal = checkedFindings ? review.findings.filter((f) => checkedFindings.has(f.fingerprint)).length : 0;
  const postableChecked = checkedFindings
    ? review.findings.filter(
        (f) =>
          checkedFindings.has(f.fingerprint) &&
          !openMarkers.has(f.fingerprint) &&
          !model.postedSummaryFingerprints?.has(f.fingerprint),
      ).length
    : 0;
  const unanchoredTotal = review.findings.filter((f) => f.line === undefined).length;
  const isLocal = snapshot.source === 'local';
  const actionHint = isLocal
    ? checkedTotal > 0
      ? `Space/A check · c copy (${checkedTotal}) · y copy 1`
      : 'Space/A check · c copy 1'
    : checkedTotal > 0
      ? `Space/A check · c copy (${checkedTotal}) · p post (${postableChecked}) · y 1`
      : 'Space/A check · c copy 1 · p post 1';
  lines.push(
    fitStyled(
      `${s.bold('Verified Findings')} (filter: ${s.accentBold(findingFilter)} · ${openTotal} open of ${review.findings.length} · ${checkedTotal} checked${unanchoredTotal > 0 ? ` · ${unanchoredTotal} unanchored` : ''})  ${s.dim(actionHint)}`,
      cols,
    ),
  );
  lines.push(rule(cols, s));

  const remaining = Math.max(4, bodyHeight - lines.length);
  if (items.length === 0) {
    if (model.backgroundReviewError) {
      lines.push(fitStyled(s.err(`  Review failed: ${sanitizeOneLine(model.backgroundReviewError)}`), cols));
      lines.push(
        fitStyled(
          s.dim('  Findings could not be verified for this run · Press 2 for Overview or reopen to retry.'),
          cols,
        ),
      );
    } else if (model.backgroundReviewNote) {
      lines.push(fitStyled(s.warn(`  ${sanitizeOneLine(model.backgroundReviewNote)}`), cols));
      lines.push(
        fitStyled(
          s.dim(
            '  Findings appear here automatically when verification finishes · Press 2 for Overview while waiting.',
          ),
          cols,
        ),
      );
    } else {
      lines.push(fitStyled(s.ok(`  ${DAD_COPY.noFindings}`), cols));
    }
    return lines;
  }

  const clampedCursor = Math.min(findingCursor, items.length - 1);
  const selected = items[clampedCursor]!;

  const listLinesFor = (w: number, maxHeight: number): string[] => {
    const blocks: string[][] = items.map((f, idx) => {
      const isSel = idx === clampedCursor;
      const ptr = isSel ? (s.ascii ? '>' : '▸') : ' ';
      const box = checkedFindings?.has(f.fingerprint) ? s.ok('[x]') : s.dim('[ ]');
      const status = localState.findingTriage[f.fingerprint] ?? 'open';
      const st = status === 'open' ? 'o' : status === 'addressed' ? '✓' : '×';
      const loc =
        f.line !== undefined ? `${sanitizeOneLine(f.path)}:${f.line}` : `${sanitizeOneLine(f.path)} [unanchored]`;
      const posted =
        openMarkers.has(f.fingerprint) || model.postedSummaryFingerprints?.has(f.fingerprint) ? ' [GH]' : '';
      const row = `${ptr} ${box} [${f.priority}][${st}]${posted} ${sanitizeOneLine(f.title)}`;
      return [
        isSel ? s.selectedRow(fitStyled(row, w)) : fitStyled(row, w),
        s.dim(fitStyled(`    ${loc} · ${f.lens} · #${f.fingerprint.slice(0, 6)}`, w)),
      ];
    });
    return sliceListWindow({ blocks, cursor: clampedCursor, height: maxHeight, width: w, style: s });
  };

  const detailLinesFor = (w: number): string[] => {
    const out: string[] = [];
    const status = localState.findingTriage[selected.fingerprint] ?? 'open';
    const postedInline = openMarkers.has(selected.fingerprint);
    const postedSummary = model.postedSummaryFingerprints?.has(selected.fingerprint) ?? false;
    const statusBadge =
      status === 'open'
        ? s.warn('LOCAL: OPEN')
        : status === 'addressed'
          ? s.ok('LOCAL: ADDRESSED')
          : s.dim('LOCAL: DISMISSED');
    const ghBadge = postedInline
      ? s.info('GITHUB: OPEN THREAD (deduped)')
      : postedSummary
        ? s.info('GITHUB: POSTED IN SUMMARY')
        : s.dim('GITHUB: NOT POSTED');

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
    return out;
  };

  if (wide) {
    const leftW = Math.min(46, Math.max(34, Math.floor(cols * 0.4)));
    const rightW = Math.max(20, cols - leftW - 3);
    const left = listLinesFor(leftW, remaining);
    const rightAll = detailLinesFor(rightW);
    const right = sliceWithScrollHint(rightAll, model.detailScroll, remaining, rightW, s);
    const sep = s.border(s.ascii ? ' | ' : ' │ ');
    for (let i = 0; i < remaining; i++) {
      lines.push(`${fitStyled(left[i] ?? '', leftW)}${sep}${fitStyled(right[i] ?? '', rightW)}`);
    }
  } else {
    const maxListCap = Math.max(4, Math.floor(remaining * 0.4));
    const left = listLinesFor(cols, maxListCap);
    const detailAll = detailLinesFor(cols);
    const listCap = Math.min(left.length, maxListCap);
    for (let i = 0; i < listCap; i++) lines.push(fitStyled(left[i] ?? '', cols));
    lines.push(rule(cols, s));
    const detailSpace = Math.max(3, remaining - listCap - 1);
    const visibleDetail = sliceWithScrollHint(detailAll, model.detailScroll, detailSpace, cols, s);
    for (let i = 0; i < detailSpace; i++) lines.push(fitStyled(visibleDetail[i] ?? '', cols));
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

const LOADING_SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const LOADING_ASCII_SPINNER = ['|', '/', '-', '\\'] as const;

function renderModalLines(model: RenderModel, bodyHeight: number): string[] {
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
  } else if (mode.kind === 'confirmPostFindings') {
    const prRef = `${sanitizeOneLine(snapshot.pr.owner)}/${sanitizeOneLine(snapshot.pr.repo)}#${snapshot.pr.number}`;
    const total = mode.inline.length + mode.fallback.length;
    const parts: string[] = [];
    if (mode.inline.length > 0) parts.push(`${mode.inline.length} inline`);
    if (mode.fallback.length > 0) parts.push(`${mode.fallback.length} in summary`);
    if (mode.skippedDuplicates > 0) {
      parts.push(`${mode.skippedDuplicates} duplicate${mode.skippedDuplicates === 1 ? '' : 's'} skipped`);
    }
    const inner: string[] = [
      s.warn('Explicit confirmation required before writing to GitHub:'),
      `Target: ${prRef} · commit ${snapshot.pr.headSha.slice(0, 7)}`,
      `Action: Batched COMMENT review (${parts.join(', ')})`,
      '',
    ];
    if (total === 1) {
      const single = mode.inline[0] ?? mode.fallback[0]!;
      const isInline = mode.inline.length === 1;
      inner.push(
        isInline
          ? `Location: ${sanitizeOneLine(single.path)}:${single.line} (RIGHT) · marker dad:${single.fingerprint}`
          : `Location: ${sanitizeOneLine(single.path)}${single.line !== undefined ? `:${single.line}` : ''} [review summary fallback]`,
      );
      inner.push('');
      inner.push(`${s.severity(single.priority, ` ${single.priority} `)} ${s.bold(sanitizeOneLine(single.title))}`);
      const previewBudget = Math.max(2, bodyHeight - 12);
      const bodyLines = [
        ...wrapPlain(single.why, boxW - 4),
        ...(single.fix ? ['', ...wrapPlain(`Suggested fix: ${single.fix}`, boxW - 4).map((l) => s.ok(l))] : []),
      ];
      for (const l of bodyLines.slice(0, previewBudget)) inner.push(l);
      if (bodyLines.length > previewBudget) inner.push(s.dim('...'));
    } else {
      const previewItems = [
        ...mode.inline.map((f) => ({ f, fallback: false })),
        ...mode.fallback.map((f) => ({ f, fallback: true })),
      ];
      const maxBullets = Math.max(2, Math.min(6, bodyHeight - (mode.fallback.length > 0 ? 11 : 9)));
      for (const { f, fallback } of previewItems.slice(0, maxBullets)) {
        const loc = f.line !== undefined ? `${sanitizeOneLine(f.path)}:${f.line}` : sanitizeOneLine(f.path);
        const tag = fallback ? s.dim(' [summary]') : '';
        inner.push(
          fitStyled(
            `• ${s.severity(f.priority, ` ${f.priority} `)} ${loc}${tag}  ${sanitizeOneLine(f.title)}`,
            boxW - 4,
          ),
        );
      }
      if (previewItems.length > maxBullets) {
        inner.push(s.dim(`  ...and ${previewItems.length - maxBullets} more`));
      }
      if (mode.fallback.length > 0) {
        inner.push('');
        inner.push(s.dim('Findings outside diff hunks are included in the review summary body.'));
      }
    }
    inner.push('');
    inner.push(s.bold('Press y to publish to GitHub, or n / Esc to cancel.'));
    pushBox('Confirm GitHub Review', inner);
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
    const events: readonly ('APPROVE' | 'REQUEST_CHANGES' | 'COMMENT')[] = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'];
    const eventRow = events
      .map((ev, i) => (ev === mode.reviewEvent ? s.accentBold(`[${i + 1} ${ev}]`) : s.dim(` ${i + 1} ${ev} `)))
      .join('  ');

    const inner: string[] = [
      `Verdict: ${eventRow}`,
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
    const inner: string[] = [
      '',
      s.ok(s.bold(mode.message)),
      '',
      sanitizeOneLine(mode.detail),
      s.dim(DAD_COPY.tagline),
      '',
      s.dim('Press Enter or Esc to return to the PR.'),
    ];
    pushBox('Review Approved', inner);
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
    const msg = DAD_COPY.loadingFrames[mode.tick % DAD_COPY.loadingFrames.length]!;
    const spinnerPool = s.ascii ? LOADING_ASCII_SPINNER : LOADING_SPINNER_FRAMES;
    const spin = spinnerPool[mode.tick % spinnerPool.length] ?? '*';
    const inner: string[] = ['', `${s.accentBold(spin)} ${s.bold(sanitizeOneLine(mode.label))}`, '', s.dim(msg)];
    pushBox('Working on it...', inner);
  } else if (mode.kind === 'help') {
    const inner: string[] = [
      s.accentBold('Navigation'),
      '  1/2/3 / Tab Switch tabs: Findings · Overview · Recap (Shift+Tab back)',
      '  j/k or ↑/↓  Move selection   g / G  First / last item',
      '  J/K / ^D/^U Scroll detail pane (also PgUp / PgDn)',
      '  [ / ]       Step diff line cursor   V  Toggle multi-line range   F  Chapters / All Files',
      '  Enter       Expand/collapse suppressed mechanical chapter',
      '  o           Open PR (or current finding diff) in browser   t  Cycle accent',
      '',
      s.accentBold('Findings & Copy to Agent (clipboard)'),
      '  Space / A   Toggle [x] selection on current finding / all in filter',
      '  c           Copy fix prompt for all [x] checked findings (or current if none)',
      '  y / Y       Copy current finding only / checked findings in current filter',
      '  d / a / u   Triage finding locally: dismiss / addressed / reopen   f  Filter',
      '  v / Space   Toggle chapter reviewed locally (on Overview tab)',
      '',
      s.accentBold('Published GitHub Actions (always require explicit confirmation)'),
      '  p           Post [x] checked findings (or current) as one batched COMMENT review',
      '  r           Reply to active GitHub inline thread   x  Resolve/unresolve thread (GraphQL)',
      '  C           Post new line or range comment (Ctrl+G: $EDITOR · Ctrl+D: stage draft)',
      '  W           Submit batched GitHub review (Approve / Request Changes / Comment)',
      '  S           Sync live GitHub state now   !  Demo simulated sync events',
      '  ? / Esc     Toggle help / close modal   q  Quit',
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
  const tick = model.mode.kind === 'loading' ? model.mode.tick : 0;

  const prRef = `${sanitizeOneLine(snapshot.pr.owner)}/${sanitizeOneLine(snapshot.pr.repo)}#${snapshot.pr.number}`;
  const face = dadFaceInline(mood, s.ascii, tick);
  const sha = snapshot.pr.headSha.slice(0, 7);

  const openFindingsCount = review.findings.filter(
    (f) => (localState.findingTriage[f.fingerprint] ?? 'open') === 'open',
  ).length;

  const tab = (id: ActiveTab, label: string): string =>
    model.activeTab === id ? s.pill('accent', `[${label}]`) : s.dim(` ${label} `);

  const draftBadge =
    localState.stagedDrafts.length > 0 ? `  ·  ${s.accentFg(`${localState.stagedDrafts.length} staged`)}` : '';
  const scoreRow = formatScoreRow(review, model.story.verdict, s);
  const navRow = `${tab('findings', `1 Findings (${openFindingsCount})`)}  ${tab('overview', '2 Overview')}  ${tab('recap', '3 Recap')}`;
  const statusMeta = `${checksBadge(snapshot.checks, s)}  ·  ${roundBadge(round, s)}  ·  ${syncBadge(syncStatus, s)}${draftBadge}`;

  const useHeroHeader = s.color && !s.ascii && cols >= 88 && rows >= 28;
  const useCompactPixelHeader = !useHeroHeader && s.color && !s.ascii && cols >= 80 && rows >= 20;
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
    const [scoreLabels, scoreValues] = formatScoreStrip(review, model.story.verdict, s, Math.max(24, cols - 25));
    const rightRows: readonly string[] = [
      `${s.accentBold('dad')}  ${s.bold(prRef)}  ${s.dim(`[${sha}]`)}`,
      s.bold(sanitizeOneLine(snapshot.pr.title)),
      '',
      scoreLabels,
      scoreValues,
      '',
      navRow,
      '',
      statusMeta,
      '',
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
    const rightRows: readonly string[] = [
      `${s.accentBold('dad')}  ${s.bold(prRef)}  ${s.dim(`[${sha}]`)}`,
      s.bold(sanitizeOneLine(snapshot.pr.title)),
      scoreRow,
      '',
      navRow,
      statusMeta,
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
    headerLines.push(fitStyled(scoreRow, cols));
    headerLines.push(fitStyled(`${navRow}  ·  ${statusMeta}`, cols));
    headerLines.push(rule(cols, s));
  }

  const banners: string[] = [];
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
  // Avoid double-rendering background review status when the empty Findings tab already displays it.
  const findingsShowsBgNote =
    model.mode.kind === 'browsing' &&
    model.activeTab === 'findings' &&
    filteredFindings(review.findings, localState, model.findingFilter).length === 0;
  if (model.backgroundReviewNote && !findingsShowsBgNote) {
    banners.push(fitStyled(s.warn(sanitizeOneLine(model.backgroundReviewNote)), cols));
  }
  if (model.statusMessage) {
    banners.push(fitStyled(s.info(sanitizeOneLine(model.statusMessage)), cols));
  }

  const quitHint = model.returnToDashboard ? 'q back · Q quit' : 'q quit';
  const demoHint = model.demoMode ? ' · ! sim' : '';
  const demoShort = model.demoMode ? ' · !' : '';
  const checkedCount = model.checkedFindings
    ? review.findings.filter((f) => model.checkedFindings!.has(f.fingerprint)).length
    : 0;
  const openMarkers = openFindingMarkers(model.threads);
  const postableChecked = model.checkedFindings
    ? review.findings.filter(
        (f) =>
          model.checkedFindings!.has(f.fingerprint) &&
          !openMarkers.has(f.fingerprint) &&
          !model.postedSummaryFingerprints?.has(f.fingerprint),
      ).length
    : 0;
  const isLocal = snapshot.source === 'local';
  const copyAllLabel = checkedCount > 0 ? `c copy (${checkedCount})` : 'c copy';
  const postAllLabel = checkedCount > 0 ? `p post (${postableChecked})` : 'p post';
  const postShortLabel = checkedCount > 0 ? `p (${postableChecked})` : 'p';
  const footerHints =
    model.mode.kind === 'browsing'
      ? model.activeTab === 'findings'
        ? cols >= 100
          ? isLocal
            ? `1/2/3 · Space/A · ${copyAllLabel} · y 1 · f filter · d/a/u · C draft${demoHint} · ? · ${quitHint}`
            : `1/2/3 · Space/A · ${copyAllLabel} · ${postAllLabel} · y 1 · f filter · d/a/u · C/W · o${demoHint} · ? · ${quitHint}`
          : isLocal
            ? `1/2/3 · Space/A · ${copyAllLabel} · y 1 · d/a/u · C${demoShort} · ? · ${model.returnToDashboard ? 'q/Q' : 'q'}`
            : `1/2/3 · Space/A · ${copyAllLabel} · ${postShortLabel} · d/a/u · C/W${demoShort} · ? · ${model.returnToDashboard ? 'q/Q' : 'q'}`
        : model.activeTab === 'overview'
          ? cols >= 100
            ? `1/2/3 · [/] line · V range · F files · v rev · ${copyAllLabel} · r/x/C/W${isLocal ? '' : ' · o'} · S${demoHint} · ? · ${quitHint}`
            : `1/2/3 · j/k · [/] · F · ${copyAllLabel} · r/x/C/W${demoShort} · ? · ${model.returnToDashboard ? 'q/Q' : 'q'}`
          : cols >= 100
            ? `1/2/3 · j/k · g refresh · ${copyAllLabel} · W review${isLocal ? '' : ' · o'} · S sync${demoHint} · ? · ${quitHint}`
            : `1/2/3 · j/k · g · ${copyAllLabel} · W${demoShort} · ? · ${model.returnToDashboard ? 'q/Q' : 'q'}`
      : 'Esc back/cancel · q quit';
  const footer = fitStyled(s.dim(footerHints), cols);

  const chromeRows = headerLines.length + banners.length + 2; // header + banners + 1 rule + 1 footer
  const bodyHeight = Math.max(4, rows - chromeRows);

  const body =
    model.mode.kind !== 'browsing'
      ? renderModalLines(model, bodyHeight)
      : model.activeTab === 'findings'
        ? renderFindingsTab(model, bodyHeight)
        : model.activeTab === 'overview'
          ? renderOverviewTab(model, bodyHeight)
          : renderRecapTab(model, bodyHeight);

  const paddedBody = body.slice(0, bodyHeight);
  while (paddedBody.length < bodyHeight) paddedBody.push('');

  return [...headerLines, ...banners, ...paddedBody, rule(cols, s), footer];
}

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

  const bodyHeight = Math.max(6, rows - 4);
  const cardW = Math.max(40, Math.min(cols - 4, 94));
  const innerW = Math.max(24, cardW - 4);
  const useHeroArt = s.color && !s.ascii && cols >= 82 && bodyHeight >= 16;
  const useHeaderArt = !useHeroArt && s.color && !s.ascii && cols >= 62 && bodyHeight >= 11;
  const useCardArt = useHeroArt || useHeaderArt;

  // Compact top chrome; card carries the mascot, PR details, spinner, and elapsed timer without repeating them.
  const topLeft = useCardArt ? s.accentBold('dad') : s.accentBold(`${face} dad`);
  const headerLines: string[] = [fitStyled(topLeft, cols), rule(cols, s)];

  const footerText = isErr
    ? `r retry · t accent · ${model.returnToDashboard ? 'q/Esc back to dashboard · Q quit' : 'q/Esc quit'}`
    : `t accent (${s.accent.name}) · ${model.returnToDashboard ? 'q/Esc cancel (back to dashboard) · Q quit' : 'q/Esc cancel'}`;
  const footer = fitStyled(s.dim(footerText), cols);

  const contentLines: string[] = [];

  if (useCardArt) {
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
        : `${s.accentBold(spin)} ${s.bold(`Reviewing ${safeTarget}`)}`,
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
        ? s.err(s.bold(`Could not load ${safeTarget}`))
        : `${s.accentBold(spin)} ${s.bold(`Reviewing ${safeTarget}`)}`,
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
