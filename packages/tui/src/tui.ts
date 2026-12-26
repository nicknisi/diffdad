import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  GitHubSyncAdapter,
  InboundSyncEvent,
  LocalStateStore,
  ProgressEvent,
  RecapEngineAdapter,
  ReviewEngineAdapter,
  StoryEngineAdapter,
} from './adapters.ts';
import { EMPTY_LOCAL_STATE, FakeGitHubSyncAdapter, MemoryStateStore } from './adapters.ts';
import { createStyleKit, DAD_COPY, nextAccentId } from './brand.ts';
import {
  buildDemoChecksWithFailure,
  buildDemoFilesV2,
  DEMO_HEAD_SHA_V2,
  DEMO_THREAD_PKCE_ID,
  DEMO_THREAD_REFRESH_ID,
} from './fixture.ts';
import { inlineMarker, normalizePath } from './hash.ts';
import {
  transitionDadTui,
  type DadTuiEffect,
  type DadTuiEvent,
  type DadTuiMode,
  type ReviewSubmitEvent,
} from './machine.ts';
import {
  chapterCollapseState,
  computeUncoveredHunks,
  detectReplyConflict,
  findingsForChapter,
  reanchorStory,
  threadsForChapter,
} from './reanchor.ts';
import {
  buildPaletteEntries,
  collectActiveDiffLines,
  filterPaletteEntries,
  filteredFindings,
  openFindingMarkers,
  renderFrame,
  renderLoadingFrame,
  type LoadingStageEntry,
  type PaletteEntry,
  type RenderModel,
} from './render.ts';
import { createDismissalRecord } from './review-engine/learned.ts';
import { buildInlineThreads, deriveReviewRound } from './review-round.ts';
import { sanitizeKeyInput } from './sanitize.ts';
import type {
  AccentId,
  ActiveTab,
  FindingFilter,
  InlineThread,
  LiveConflictNotice,
  LocalReviewState,
  LocalTriageStatus,
  PrSnapshot,
  RecapDocument,
  ReviewResult,
  ReviewRound,
  StagedDraftComment,
  StoryDocument,
  SyncStatus,
  TraceSessionSummary,
  VerifiedFinding,
} from './types.ts';

const ALT_ENTER = '\u001b[?1049h';
const ALT_EXIT = '\u001b[?1049l';
const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';
const SYNC_START = '\u001b[?2026h';
const SYNC_END = '\u001b[?2026l';
const HOME_CLEAR = '\u001b[H\u001b[2J';
const OSC_PROGRESS_INDETERMINATE = '\u001b]9;4;3;0\u0007';
const OSC_PROGRESS_CLEAR = '\u001b]9;4;0;0\u0007';
const LOADING_TICK_MS = 65;

export interface TuiIO {
  write(chunk: string): void;
  size(): { cols: number; rows: number };
  readonly color: boolean;
  readonly truecolor: boolean;
  readonly ascii?: boolean;
  /** Emit alt-screen and cursor control sequences (true for live TTYs, optional false for headless capture). */
  readonly altScreen?: boolean;
  onKey(handler: (key: string) => void): () => void;
  onResize?(handler: () => void): () => void;
  /** Temporarily hand terminal control to an external interactive process (e.g. `$EDITOR`). */
  suspend?<T>(fn: () => Promise<T> | T): Promise<T>;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setInterval>;
  clearInterval?: (id: ReturnType<typeof globalThis.setInterval>) => void;
}

export interface RunDadTuiOptions {
  readonly io: TuiIO;
  readonly github: GitHubSyncAdapter;
  readonly reviewEngine: ReviewEngineAdapter;
  readonly storyEngine: StoryEngineAdapter;
  readonly recapEngine: RecapEngineAdapter;
  readonly stateStore?: LocalStateStore;
  readonly initialTab?: ActiveTab;
  readonly accentId?: AccentId;
  readonly demoMode?: boolean;
  /** When true, pressing `q` returns to the dashboard (`exitReason: 'back'`) and `Q` quits completely. */
  readonly returnToDashboard?: boolean;
  /** Optional label shown immediately on the loading screen before PR metadata arrives (e.g. `owner/repo#42`). */
  readonly targetLabel?: string;
  /** Optional PR title shown immediately on the loading screen (e.g. when opened from the Dashboard). */
  readonly targetTitle?: string;
  /** Optional backend summary shown on the loading screen (e.g. `pi (claude-sonnet-4-6)`). */
  readonly backendNote?: string;
  /** Preload Recap instead of waiting for tab entry (default false: generated on demand). */
  readonly preloadRecap?: boolean;
  /** Optional periodic polling interval in ms (disabled when 0 or omitted). */
  readonly pollIntervalMs?: number;
  /** Optional hook receiving every rendered frame (lines) for deterministic test inspection. */
  readonly onFrame?: (lines: readonly string[], model: RenderModel) => void;
  /** Optional hook receiving every rendered loading screen frame for deterministic testing. */
  readonly onLoadingFrame?: (lines: readonly string[]) => void;
  /** Optional custom `$EDITOR` runner (defaults to spawning `$VISUAL` / `$EDITOR` / `vi`). */
  readonly openEditor?: (initialText: string, headerComment: string) => Promise<string | null>;
}

/** Open `initialText` in `$VISUAL` / `$EDITOR` / `vi`, returning edited text or null on failure. */
export function editInExternalEditor(
  initialText: string,
  headerComment: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const editorRaw = env['VISUAL']?.trim() || env['EDITOR']?.trim() || 'vi';
  const parts = editorRaw.split(/\s+/).filter(Boolean);
  const cmd = parts[0] ?? 'vi';
  const extraArgs = parts.slice(1);
  const dir = mkdtempSync(join(tmpdir(), 'dad-edit-'));
  const filePath = join(dir, 'comment.md');
  try {
    const template = `${initialText}\n\n# dad: ${headerComment}\n# dad: Lines starting with "# dad:" are stripped on save.\n`;
    writeFileSync(filePath, template, 'utf8');
    const res = spawnSync(cmd, [...extraArgs, filePath], { stdio: 'inherit' });
    if (res.error || (res.status !== null && res.status !== 0)) return null;
    const raw = readFileSync(filePath, 'utf8');
    return raw
      .split(/\r?\n/)
      .filter((l) => !l.startsWith('# dad:'))
      .join('\n')
      .trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface DadTuiOutcome {
  readonly exitReason: 'back' | 'quit';
  readonly localState: LocalReviewState;
  readonly snapshot: PrSnapshot;
  readonly story: StoryDocument;
  readonly round: ReviewRound;
  readonly syncStatus: SyncStatus;
  readonly lastFrame: readonly string[];
}

export interface DadTuiSession {
  readonly done: Promise<DadTuiOutcome>;
  readonly getModel: () => RenderModel;
  readonly getLastFrame: () => readonly string[];
  readonly syncNow: () => Promise<void>;
  readonly close: () => void;
}

/**
 * Start the interactive `dad` terminal workbench.
 * Returns both a `done` promise (resolved when the reviewer quits) and live
 * inspection handles for deterministic automated testing.
 */
export async function startDadTui(options: RunDadTuiOptions): Promise<DadTuiSession> {
  const {
    io,
    github,
    reviewEngine,
    storyEngine,
    recapEngine,
    stateStore = new MemoryStateStore(),
    initialTab = 'overview',
    demoMode = false,
    returnToDashboard = false,
    targetLabel: initialTargetLabel,
    targetTitle: initialTargetTitle,
    backendNote,
    preloadRecap = false,
    pollIntervalMs = 0,
    onFrame,
    onLoadingFrame,
    openEditor,
  } = options;

  let accentId: AccentId = options.accentId ?? 'dadcore';
  const useAltScreen = io.altScreen ?? io.color;
  const now = io.now ?? (() => Date.now());
  const schedule = io.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const unschedule =
    io.clearInterval ?? ((id: ReturnType<typeof globalThis.setInterval>) => globalThis.clearInterval(id));

  // Enter alt-screen and paint an animated loading screen IMMEDIATELY before any network/LLM awaits.
  if (useAltScreen) {
    io.write(`${ALT_ENTER}${HIDE_CURSOR}${OSC_PROGRESS_INDETERMINATE}`);
  }

  let loadingTargetLabel = initialTargetLabel ?? (demoMode ? 'demo PR' : 'pull request');
  let loadingTargetTitle = initialTargetTitle;
  let loadStartedAt = now();
  let loadTick = 0;
  let loadStages: LoadingStageEntry[] = [];
  let loadError: string | undefined;
  let lastLoadingFrame: readonly string[] = [];
  let loadCancelled = false;
  let loadAbort = new AbortController();
  let cancelExitReason: 'back' | 'quit' = returnToDashboard ? 'back' : 'quit';
  let loadTimer: ReturnType<typeof globalThis.setInterval> | undefined;
  let resolveCancel!: () => void;
  const cancelPromise = new Promise<'cancelled'>((resolve) => {
    resolveCancel = () => resolve('cancelled');
  });
  let resolveRetryOrCancel: ((action: 'retry' | 'cancel') => void) | null = null;

  const stopLoadTimer = (): void => {
    if (loadTimer !== undefined) {
      unschedule(loadTimer);
      loadTimer = undefined;
    }
  };

  const renderLoading = (): void => {
    if (loadCancelled) return;
    const { cols, rows } = io.size();
    const lines = renderLoadingFrame({
      cols: Math.max(40, cols),
      rows: Math.max(12, rows),
      targetLabel: loadingTargetLabel,
      ...(loadingTargetTitle ? { targetTitle: loadingTargetTitle } : {}),
      ...(backendNote ? { backendNote } : {}),
      startedAt: loadStartedAt,
      nowMs: now(),
      tick: loadTick,
      stages: loadStages,
      ...(loadError ? { error: loadError } : {}),
      returnToDashboard,
      style: createStyleKit({
        color: io.color,
        truecolor: io.truecolor,
        ascii: io.ascii ?? false,
        accentId,
      }),
    });
    lastLoadingFrame = lines;
    onLoadingFrame?.(lines);
    const body = lines.join('\n');
    if (useAltScreen) {
      io.write(`${SYNC_START}${HOME_CLEAR}${body}${SYNC_END}`);
    } else {
      io.write(`${body}\n`);
    }
  };

  const pushProgress = (event: ProgressEvent): void => {
    if (loadCancelled) return;
    const at = now();
    const existingIdx = loadStages.findIndex((s) => s.stage === event.stage && s.state === 'start');
    if (existingIdx >= 0) {
      const prev = loadStages[existingIdx]!;
      loadStages = [
        ...loadStages.slice(0, existingIdx),
        {
          stage: event.stage,
          label: event.label,
          state: event.state,
          startedAt: prev.startedAt,
          ...(event.state !== 'start' ? { endedAt: at } : {}),
        },
        ...loadStages.slice(existingIdx + 1),
      ];
    } else {
      loadStages = [
        ...loadStages,
        {
          stage: event.stage,
          label: event.label,
          state: event.state,
          startedAt: at,
          ...(event.state !== 'start' ? { endedAt: at } : {}),
        },
      ];
    }
    renderLoading();
  };

  const triggerCancel = (reason: 'back' | 'quit'): void => {
    if (loadCancelled) return;
    loadCancelled = true;
    loadAbort.abort();
    cancelExitReason = reason;
    stopLoadTimer();
    resolveCancel();
    if (resolveRetryOrCancel) {
      const fn = resolveRetryOrCancel;
      resolveRetryOrCancel = null;
      fn('cancel');
    }
  };

  const startLoadTimer = (): void => {
    stopLoadTimer();
    loadTimer = schedule(() => {
      if (loadCancelled || loadError) return;
      loadTick += 1;
      renderLoading();
    }, LOADING_TICK_MS);
    (loadTimer as unknown as { unref?: () => void })?.unref?.();
  };

  const unsubLoadKey = io.onKey((key) => {
    if (key === '\u0003' || key === 'Q') {
      triggerCancel('quit');
      return;
    }
    if (key === 'q' || key === '\u001b') {
      triggerCancel(returnToDashboard ? 'back' : 'quit');
      return;
    }
    if (key === 't') {
      accentId = nextAccentId(accentId);
      renderLoading();
      return;
    }
    if ((key === 'r' || key === '\r' || key === '\n') && loadError && resolveRetryOrCancel) {
      const fn = resolveRetryOrCancel;
      resolveRetryOrCancel = null;
      fn('retry');
    }
  });
  const unsubLoadResize = io.onResize?.(() => renderLoading());

  const raceCancel = async <T>(promise: Promise<T>): Promise<T | null> => {
    // Prevent unhandled rejection if user cancels while background fetch/LLM work is still running.
    promise.catch(() => {});
    const winner = await Promise.race([
      promise.then((value) => ({ cancelled: false as const, value })),
      cancelPromise.then(() => ({ cancelled: true as const })),
    ]);
    return winner.cancelled ? null : winner.value;
  };

  let snapshot!: PrSnapshot;
  let prKey = '';
  let localState: LocalReviewState = EMPTY_LOCAL_STATE;
  let review!: ReviewResult;
  let story!: StoryDocument;
  let recap: RecapDocument | null = null;
  let traces: readonly TraceSessionSummary[] = [];

  const cleanupLoading = (exitAltScreen: boolean): void => {
    stopLoadTimer();
    unsubLoadKey();
    unsubLoadResize?.();
    if (useAltScreen) {
      io.write(exitAltScreen ? `${OSC_PROGRESS_CLEAR}${SHOW_CURSOR}${ALT_EXIT}` : OSC_PROGRESS_CLEAR);
    }
  };

  while (!loadCancelled) {
    loadAbort = new AbortController();
    loadStartedAt = now();
    loadTick = 0;
    loadStages = [];
    loadError = undefined;
    if (useAltScreen) io.write(OSC_PROGRESS_INDETERMINATE);
    startLoadTimer();
    pushProgress({
      stage: 'github',
      label: `fetching ${loadingTargetLabel} metadata, diff, and threads`,
      state: 'start',
    });

    try {
      const fetched = await raceCancel(github.fetchSnapshot());
      if (loadCancelled || !fetched) break;
      snapshot = fetched;
      prKey = `${snapshot.pr.owner}/${snapshot.pr.repo}#${snapshot.pr.number}`;
      loadingTargetLabel = prKey;
      loadingTargetTitle = snapshot.pr.title;
      pushProgress({
        stage: 'github',
        label: `fetched ${prKey} (${snapshot.files.length} file${snapshot.files.length === 1 ? '' : 's'}, +${snapshot.pr.additions}/-${snapshot.pr.deletions})`,
        state: 'done',
      });

      const loadedLocal = await raceCancel(stateStore.load(prKey));
      if (loadCancelled || !loadedLocal) break;
      localState = loadedLocal;

      pushProgress({ stage: 'review', label: 'running verified review engine', state: 'start' });
      const rev = await raceCancel(reviewEngine.runReview(snapshot, pushProgress));
      if (loadCancelled || !rev) break;
      review = rev;
      if (loadStages.some((st) => st.stage === 'review' && st.state === 'start')) {
        pushProgress({
          stage: 'review',
          label: `review complete · score ${review.score}/5 (${review.findings.length} finding${review.findings.length === 1 ? '' : 's'})`,
          state: 'done',
        });
      }

      pushProgress({ stage: 'story', label: 'writing PR overview and narrative chapters', state: 'start' });
      const st = await raceCancel(storyEngine.generateStory(snapshot, review, pushProgress));
      if (loadCancelled || !st) break;
      story = st;
      if (loadStages.some((entry) => entry.stage === 'story' && entry.state === 'start')) {
        pushProgress({
          stage: 'story',
          label: `organized ${story.chapters.length} chapter${story.chapters.length === 1 ? '' : 's'}`,
          state: 'done',
        });
      }

      if (preloadRecap) {
        pushProgress({ stage: 'recap', label: 'building PR recap and checking local traces', state: 'start' });
        const generated = await raceCancel(recapEngine.generateRecap(snapshot, { signal: loadAbort.signal }));
        if (loadCancelled || !generated) break;
        recap = generated.recap;
        traces = generated.traces;
        pushProgress({ stage: 'recap', label: 'recap ready', state: 'done' });
      }
      break;
    } catch (err) {
      if (loadCancelled) break;
      stopLoadTimer();
      if (useAltScreen) io.write(OSC_PROGRESS_CLEAR);
      const msg = err instanceof Error ? err.message : String(err);
      const activeStage = [...loadStages].reverse().find((s) => s.state === 'start');
      if (activeStage) {
        pushProgress({ stage: activeStage.stage, label: `${activeStage.stage} failed: ${msg}`, state: 'fail' });
      }
      loadError = msg;
      renderLoading();
      const decision = await new Promise<'retry' | 'cancel'>((resolve) => {
        if (loadCancelled) {
          resolve('cancel');
          return;
        }
        resolveRetryOrCancel = resolve;
      });
      if (decision === 'cancel' || loadCancelled) {
        loadCancelled = true;
        break;
      }
    }
  }

  if (loadCancelled) {
    cleanupLoading(true);
    const emptySnapshot: PrSnapshot = snapshot ?? {
      source: 'github',
      pr: {
        owner: '',
        repo: '',
        number: 0,
        title: loadingTargetTitle ?? '',
        body: '',
        author: '',
        base: 'main',
        branch: '',
        headSha: '',
        url: '',
        state: 'open',
        draft: false,
        additions: 0,
        deletions: 0,
        changedFiles: 0,
      },
      files: [],
      comments: [],
      reviews: [],
      checks: [],
      commits: [],
      resolutionByCommentId: {},
      fetchedAt: new Date(now()).toISOString(),
    };
    const emptyStory: StoryDocument = story ?? {
      prTitle: emptySnapshot.pr.title,
      tldr: '',
      verdict: 'caution',
      chapters: [],
      narratedSha: '',
      droppedRefs: [],
    };
    const emptyRound: ReviewRound = { state: 'awaiting-review', unresolvedThreads: 0, carriedOverThreads: 0 };
    const cancelledSync: SyncStatus = { state: 'synced', lastSyncedAt: new Date(now()).toISOString() };
    const outcome: DadTuiOutcome = {
      exitReason: cancelExitReason,
      localState,
      snapshot: emptySnapshot,
      story: emptyStory,
      round: emptyRound,
      syncStatus: cancelledSync,
      lastFrame: lastLoadingFrame,
    };
    const emptyReview: ReviewResult = review ?? {
      head: '',
      score: 5,
      impact: { level: 1, band: 'low', by: 'signals', reasons: [] },
      findings: [],
      sources: [],
    };
    return {
      done: Promise.resolve(outcome),
      getModel: () => ({
        cols: Math.max(40, io.size().cols),
        rows: Math.max(12, io.size().rows),
        mode: { kind: 'closed' },
        activeTab: initialTab,
        snapshot: emptySnapshot,
        review: emptyReview,
        story: emptyStory,
        recap: null,
        traces: [],
        threads: [],
        round: emptyRound,
        localState,
        syncStatus: cancelledSync,
        manualCollapseOverrides: new Map(),
        chapterCursor: 0,
        findingCursor: 0,
        findingFilter: 'all',
        detailScroll: 0,
        statusMessage: null,
        conflictNotice: null,
        demoMode,
        returnToDashboard,
        style: createStyleKit({ color: io.color, truecolor: io.truecolor, ascii: io.ascii ?? false, accentId }),
      }),
      getLastFrame: () => lastLoadingFrame,
      syncNow: async () => {},
      close: () => {},
    };
  }

  // Hand off seamlessly from the loading screen to the live workbench inside the same alt-screen.
  cleanupLoading(false);

  const initialNarratedSha = story.narratedSha;
  let lastNarratedSha: string | null = initialNarratedSha;

  let threads: InlineThread[] = [];
  let round: ReviewRound = { state: 'awaiting-review', unresolvedThreads: 0, carriedOverThreads: 0 };
  const recomputeGithubDerived = (): void => {
    threads = buildInlineThreads({
      comments: snapshot.comments,
      prAuthor: snapshot.pr.author,
      resolutionByCommentId: snapshot.resolutionByCommentId,
      ...(snapshot.threadIdByCommentId ? { threadIdByCommentId: snapshot.threadIdByCommentId } : {}),
      headSha: snapshot.pr.headSha,
      lastNarratedSha,
      commits: snapshot.commits,
    });
    round = deriveReviewRound({
      headSha: snapshot.pr.headSha,
      lastNarratedSha,
      comments: snapshot.comments,
      reviews: snapshot.reviews,
      commits: snapshot.commits,
      prAuthor: snapshot.pr.author,
      resolutionByCommentId: snapshot.resolutionByCommentId,
    });
  };
  recomputeGithubDerived();

  let mode: DadTuiMode = { kind: 'browsing' };
  let activeTab: ActiveTab = initialTab;
  let overviewView: 'chapters' | 'files' = 'chapters';
  let chapterCursor = 0;
  let fileCursor = 0;
  let diffLineCursor: number | null = null;
  let rangeAnchorIndex: number | null = null;
  let findingCursor = 0;
  let findingFilter: FindingFilter = 'all';
  let detailScroll = 0;
  let activeFindingFp: string | null = null;
  let focusMode = false;
  const changedSinceReviewedIds = new Set<string>();
  let pendingSnapshotUpdate: { readonly snapshot: PrSnapshot; readonly reason: string } | null = null;
  const expandedThreadIds = new Set<number>();
  let showVerificationLedger = false;
  let recapAbort: AbortController | null = null;
  let recapLoadingTick = 0;
  let recapTimer: ReturnType<typeof globalThis.setInterval> | undefined;
  let statusMessage: string | null = null;
  let conflictNotice: LiveConflictNotice | null = null;
  let syncStatus: SyncStatus = {
    state: 'synced',
    lastSyncedAt: new Date(io.now?.() ?? Date.now()).toISOString(),
  };
  const manualCollapseOverrides = new Map<string, boolean>();
  let lastFrame: readonly string[] = [];
  let draftCounter = 1;
  let exitReason: 'back' | 'quit' = returnToDashboard ? 'back' : 'quit';
  let finished = false;
  let resolveDone!: (outcome: DadTuiOutcome) => void;
  const done = new Promise<DadTuiOutcome>((resolve) => {
    resolveDone = resolve;
  });

  const buildModel = (): RenderModel => {
    const { cols, rows } = io.size();
    return {
      cols: Math.max(40, cols),
      rows: Math.max(12, rows),
      mode,
      activeTab,
      snapshot,
      review,
      story,
      recap,
      traces,
      threads,
      round,
      localState,
      syncStatus,
      manualCollapseOverrides,
      overviewView,
      chapterCursor,
      fileCursor,
      diffLineCursor,
      rangeAnchorIndex,
      findingCursor,
      findingFilter,
      detailScroll,
      statusMessage,
      conflictNotice,
      demoMode,
      returnToDashboard,
      activeFindingFp,
      focusMode,
      changedSinceReviewedIds,
      pendingUpdateLabel: pendingSnapshotUpdate?.reason ?? null,
      expandedThreadIds,
      showVerificationLedger,
      recapLoading: recapAbort !== null,
      recapLoadingTick,
      style: createStyleKit({
        color: io.color,
        truecolor: io.truecolor,
        ascii: io.ascii ?? false,
        accentId,
      }),
    };
  };

  const render = (): void => {
    if (finished) return;
    const model = buildModel();
    const lines = renderFrame(model);
    lastFrame = lines;
    onFrame?.(lines, model);
    const body = lines.join('\n');
    if (useAltScreen) {
      io.write(`${SYNC_START}${HOME_CLEAR}${body}${SYNC_END}`);
    } else {
      io.write(`${body}\n`);
    }
  };

  const persistLocal = async (): Promise<void> => {
    await stateStore.save(prKey, localState);
  };

  const clearLineSelection = (): void => {
    diffLineCursor = null;
    rangeAnchorIndex = null;
  };

  const clampCursors = (): void => {
    const uncovered = computeUncoveredHunks(snapshot.files, story.chapters);
    const maxChapterIdx = Math.max(0, story.chapters.length + (uncovered.length > 0 ? 1 : 0) - 1);
    if (chapterCursor > maxChapterIdx) chapterCursor = maxChapterIdx;
    if (fileCursor >= snapshot.files.length) fileCursor = Math.max(0, snapshot.files.length - 1);
    const diffLines = collectActiveDiffLines({ overviewView, chapterCursor, fileCursor, snapshot, story });
    if (diffLineCursor !== null && diffLineCursor >= diffLines.length) {
      diffLineCursor = diffLines.length > 0 ? diffLines.length - 1 : null;
      rangeAnchorIndex = null;
    }
    const fItems = filteredFindings(review.findings, localState, findingFilter);
    if (findingCursor >= fItems.length) findingCursor = Math.max(0, fItems.length - 1);
  };

  const activeFinding = (): VerifiedFinding | undefined => {
    if (activeTab === 'findings') {
      const items = filteredFindings(review.findings, localState, findingFilter);
      return items[Math.min(findingCursor, Math.max(0, items.length - 1))];
    }
    if (activeFindingFp) {
      const focused = review.findings.find((fd) => fd.fingerprint === activeFindingFp);
      if (focused) return focused;
    }
    if (overviewView === 'files') {
      const f = snapshot.files[fileCursor];
      if (!f) return undefined;
      const norm = normalizePath(f.file);
      return review.findings.find((fd) => normalizePath(fd.path) === norm);
    }
    const ch = story.chapters[chapterCursor];
    if (!ch) return undefined;
    return findingsForChapter(ch, snapshot.files, review.findings)[0];
  };

  const activeReplyThread = (): InlineThread | undefined => {
    if (overviewView === 'files') {
      const f = snapshot.files[fileCursor];
      if (f) {
        const norm = normalizePath(f.file);
        const fileThreads = threads.filter((t) => normalizePath(t.path) === norm);
        const unresolved = fileThreads.find((t) => !t.isResolved);
        if (unresolved) return unresolved;
        if (fileThreads[0]) return fileThreads[0];
      }
    }
    const ch = story.chapters[chapterCursor];
    if (ch) {
      const chThreads = threadsForChapter(ch, snapshot.files, threads);
      const unresolved = chThreads.find((t) => !t.isResolved);
      if (unresolved) return unresolved;
      if (chThreads[0]) return chThreads[0];
    }
    return threads.find((t) => !t.isResolved) ?? threads[0];
  };

  const activeResolvableThread = (): InlineThread | undefined => {
    const pick = (list: readonly InlineThread[]): InlineThread | undefined =>
      list.find((t) => !t.isResolved && Boolean(t.threadNodeId)) ?? list.find((t) => Boolean(t.threadNodeId));
    if (overviewView === 'files') {
      const f = snapshot.files[fileCursor];
      if (f) {
        const norm = normalizePath(f.file);
        const found = pick(threads.filter((t) => normalizePath(t.path) === norm));
        if (found) return found;
      }
    }
    const ch = story.chapters[chapterCursor];
    if (ch) {
      const found = pick(threadsForChapter(ch, snapshot.files, threads));
      if (found) return found;
    }
    return pick(threads) ?? activeReplyThread();
  };

  const activeCommentTarget = (): {
    readonly path: string;
    readonly line: number;
    readonly side: 'LEFT' | 'RIGHT';
    readonly startLine?: number;
    readonly startSide?: 'LEFT' | 'RIGHT';
  } | null => {
    if (activeTab === 'overview' && diffLineCursor !== null) {
      const selectable = collectActiveDiffLines({ overviewView, chapterCursor, fileCursor, snapshot, story });
      const endItem = selectable[diffLineCursor];
      if (endItem) {
        if (rangeAnchorIndex !== null && rangeAnchorIndex !== diffLineCursor) {
          const anchorItem = selectable[rangeAnchorIndex];
          if (anchorItem && anchorItem.file === endItem.file && anchorItem.hunkIndex === endItem.hunkIndex) {
            const first = rangeAnchorIndex < diffLineCursor ? anchorItem : endItem;
            const last = rangeAnchorIndex < diffLineCursor ? endItem : anchorItem;
            return {
              path: last.file,
              line: last.line,
              side: last.side,
              ...(first.line !== last.line ? { startLine: first.line, startSide: first.side } : {}),
            };
          }
        }
        return { path: endItem.file, line: endItem.line, side: endItem.side };
      }
    }
    if (activeTab === 'findings') {
      const f = activeFinding();
      if (f && f.line !== undefined) return { path: f.path, line: f.line, side: 'RIGHT' };
    }
    if (overviewView === 'files') {
      const file = snapshot.files[fileCursor];
      const hunk = file?.hunks[0];
      if (file && hunk) return { path: file.file, line: hunk.newStart, side: 'RIGHT' };
    }
    const uncovered = computeUncoveredHunks(snapshot.files, story.chapters);
    if (chapterCursor === story.chapters.length && uncovered[0]) {
      return { path: uncovered[0].file, line: uncovered[0].hunk.newStart, side: 'RIGHT' };
    }
    const ch = story.chapters[chapterCursor];
    const ref = ch?.hunks[0];
    if (ref) {
      return { path: ref.file, line: ref.anchor.newStart, side: 'RIGHT' };
    }
    const firstFile = snapshot.files[0];
    const firstHunk = firstFile?.hunks[0];
    if (firstFile && firstHunk) {
      return { path: firstFile.file, line: firstHunk.newStart, side: 'RIGHT' };
    }
    return null;
  };

  const applyIncomingSnapshot = (nextSnapshot: PrSnapshot, reason: string, forceApply = false): void => {
    const prevSnapshot = snapshot;
    const activeReplyRootId =
      mode.kind === 'composeComment' || mode.kind === 'confirmPostComment' ? mode.inReplyToId : undefined;

    const detectedConflict = detectReplyConflict(
      prevSnapshot.comments,
      nextSnapshot.comments,
      activeReplyRootId,
      github.viewerLogin,
    );
    if (detectedConflict) {
      conflictNotice = detectedConflict;
      dispatch({ type: 'replyConflict', notice: detectedConflict });
    }

    const headChanged = nextSnapshot.pr.headSha !== prevSnapshot.pr.headSha;
    // U3: Never shift diff/chapters under the reviewer while they are typing a comment or review summary.
    if (!forceApply && headChanged && (mode.kind === 'composeComment' || mode.kind === 'submitReview')) {
      pendingSnapshotUpdate = { snapshot: nextSnapshot, reason };
      syncStatus = {
        state: 'synced',
        lastSyncedAt: new Date(io.now?.() ?? Date.now()).toISOString(),
        note: `Update buffered: ${reason}`,
      };
      render();
      return;
    }

    pendingSnapshotUpdate = null;
    snapshot = nextSnapshot;

    if (headChanged) {
      // Preserve lastNarratedSha from before the push so ReviewRound flags updated-since-review
      // and marks unresolved pre-push threads as carried over.
      lastNarratedSha = prevSnapshot.pr.headSha;
      const reanchored = reanchorStory(
        story,
        nextSnapshot.files,
        localState.reviewedChapterKeys,
        nextSnapshot.pr.headSha,
      );
      story = reanchored.story;
      for (const id of reanchored.resetChapterIds) {
        changedSinceReviewedIds.add(id);
      }
      localState = {
        ...localState,
        reviewedChapterKeys: reanchored.preservedReviewedKeys,
      };
      void persistLocal();

      const parts: string[] = [`Synced push ${nextSnapshot.pr.headSha.slice(0, 7)}`];
      if (reanchored.movedCount > 0) parts.push(`${reanchored.movedCount} hunk(s) re-anchored`);
      if (reanchored.resetChapterTitles.length > 0) {
        parts.push(`reviewed reset: ${reanchored.resetChapterTitles.join(', ')}`);
      }
      if (reanchored.droppedRefs.length > 0) {
        parts.push(`${reanchored.droppedRefs.length} dropped ref(s)`);
      }
      statusMessage = parts.join(' · ');
    } else {
      statusMessage = reason;
    }

    recomputeGithubDerived();
    clampCursors();
    syncStatus = {
      state: 'synced',
      lastSyncedAt: new Date(io.now?.() ?? Date.now()).toISOString(),
      note: reason,
    };
    render();
  };

  const applySyncError = (message: string): void => {
    syncStatus = {
      state: 'error',
      ...(syncStatus.lastSyncedAt ? { lastSyncedAt: syncStatus.lastSyncedAt } : {}),
      errorMessage: message,
    };
    render();
  };

  const syncNow = async (): Promise<void> => {
    syncStatus = { ...syncStatus, state: 'syncing' };
    render();
    try {
      const next = await github.fetchSnapshot();
      applyIncomingSnapshot(next, 'Synced with GitHub');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      applySyncError(message);
    }
  };

  const stopRecapTimer = (): void => {
    if (recapTimer !== undefined) {
      unschedule(recapTimer);
      recapTimer = undefined;
    }
  };

  const cancelRecap = (notify = true): void => {
    if (!recapAbort) return;
    const active = recapAbort;
    recapAbort = null;
    stopRecapTimer();
    active.abort();
    if (notify && !finished) {
      statusMessage = 'Canceled PR Recap generation.';
      render();
    }
  };

  const loadRecapOnDemand = async (): Promise<void> => {
    if (recapAbort) return;
    const controller = new AbortController();
    recapAbort = controller;
    recapLoadingTick = 0;
    stopRecapTimer();
    recapTimer = schedule(() => {
      if (finished || recapAbort !== controller) return;
      recapLoadingTick += 1;
      render();
    }, LOADING_TICK_MS);
    (recapTimer as unknown as { unref?: () => void })?.unref?.();
    render();
    try {
      const generated = await recapEngine.generateRecap(snapshot, { signal: controller.signal });
      if (controller.signal.aborted || recapAbort !== controller || finished) return;
      recap = generated.recap;
      traces = generated.traces;
      statusMessage = 'Recap ready.';
    } catch (err) {
      if (controller.signal.aborted || recapAbort !== controller || finished) return;
      const message = err instanceof Error ? err.message : String(err);
      applySyncError(`Recap generation failed: ${message}`);
    } finally {
      if (recapAbort === controller) {
        recapAbort = null;
        stopRecapTimer();
        if (!finished) render();
      }
    }
  };

  let unsubKey: (() => void) | undefined;
  let unsubResize: (() => void) | undefined;
  let unsubSync: (() => void) | undefined;
  let pollTimer: ReturnType<typeof globalThis.setInterval> | undefined;

  const cleanupAndResolve = (): void => {
    if (finished) return;
    finished = true;
    cancelRecap(false);
    unsubKey?.();
    unsubResize?.();
    unsubSync?.();
    if (pollTimer !== undefined) {
      (io.clearInterval ?? globalThis.clearInterval)(pollTimer);
      pollTimer = undefined;
    }
    if (useAltScreen) {
      io.write(`${OSC_PROGRESS_CLEAR}${SHOW_CURSOR}${ALT_EXIT}`);
    }
    resolveDone({
      exitReason,
      localState,
      snapshot,
      story,
      round,
      syncStatus,
      lastFrame,
    });
  };

  const runEffect = async (effect: DadTuiEffect): Promise<void> => {
    if (effect.type === 'cleanupAndResolve') {
      cleanupAndResolve();
      return;
    }
    if (effect.type === 'saveStagedDraft') {
      const draft: StagedDraftComment = {
        id: `draft-${draftCounter++}`,
        path: effect.path,
        line: effect.line,
        side: effect.side,
        ...(effect.startLine !== undefined ? { startLine: effect.startLine } : {}),
        ...(effect.startSide !== undefined ? { startSide: effect.startSide } : {}),
        body: effect.body,
        createdAt: new Date(io.now?.() ?? Date.now()).toISOString(),
      };
      localState = {
        ...localState,
        stagedDrafts: [...localState.stagedDrafts, draft],
      };
      await persistLocal();
      const loc =
        effect.startLine !== undefined && effect.startLine !== effect.line
          ? `${effect.startLine}-${effect.line}`
          : `${effect.line}`;
      statusMessage = `Staged local draft at ${effect.path}:${loc} (not sent to GitHub yet).`;
      render();
      return;
    }
    if (effect.type === 'executeResolveThread') {
      if (!github.resolveThread) {
        applySyncError('Current adapter does not support GraphQL thread resolution.');
        return;
      }
      try {
        await github.resolveThread(effect.threadNodeId, effect.resolve);
        const nextRes = new Map<number, boolean>(snapshot.resolutionByCommentId);
        const targetThread = threads.find((t) => t.rootId === effect.threadRootId);
        if (targetThread) {
          for (const c of targetThread.comments) nextRes.set(c.id, effect.resolve);
        }
        snapshot = { ...snapshot, resolutionByCommentId: nextRes };
        recomputeGithubDerived();
        statusMessage = `${effect.resolve ? 'Resolved' : 'Unresolved'} GitHub thread #${effect.threadRootId}.`;
        render();
      } catch (err) {
        applySyncError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (effect.type === 'executePostComment') {
      // Guard finding posts with marker deduplication right before outbound write.
      if (effect.findingFingerprint) {
        const markers = openFindingMarkers(threads);
        if (markers.has(effect.findingFingerprint)) {
          statusMessage = DAD_COPY.dedupNotice(effect.findingFingerprint);
          render();
          return;
        }
      }
      try {
        const created = await github.postComment({
          path: effect.path,
          line: effect.line,
          side: effect.side,
          ...(effect.startLine !== undefined ? { startLine: effect.startLine } : {}),
          ...(effect.startSide !== undefined ? { startSide: effect.startSide } : {}),
          commitId: snapshot.pr.headSha,
          ...(effect.inReplyToId !== undefined ? { inReplyToId: effect.inReplyToId } : {}),
          body: effect.body,
        });
        // Optimistic immediate local thread update without waiting for a poll.
        const nextThreadIds = snapshot.threadIdByCommentId
          ? new Map<number, string>(snapshot.threadIdByCommentId)
          : undefined;
        if (nextThreadIds && effect.inReplyToId !== undefined) {
          const parentNodeId = nextThreadIds.get(effect.inReplyToId);
          if (parentNodeId) nextThreadIds.set(created.id, parentNodeId);
        }
        snapshot = {
          ...snapshot,
          comments: [...snapshot.comments, created],
          ...(nextThreadIds ? { threadIdByCommentId: nextThreadIds } : {}),
        };
        conflictNotice = null;
        recomputeGithubDerived();
        const loc =
          effect.startLine !== undefined && effect.startLine !== effect.line
            ? `${effect.startLine}-${effect.line}`
            : `${effect.line}`;
        statusMessage =
          effect.inReplyToId !== undefined
            ? `Posted reply to thread #${effect.inReplyToId} on GitHub.`
            : `Posted inline comment at ${effect.path}:${loc} on GitHub.`;
        render();
      } catch (err) {
        applySyncError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (effect.type === 'executeSubmitReview') {
      try {
        const batched = localState.stagedDrafts.map((d) => ({
          path: d.path,
          line: d.line,
          side: d.side,
          ...(d.startLine !== undefined ? { startLine: d.startLine } : {}),
          ...(d.startSide !== undefined ? { startSide: d.startSide } : {}),
          body: d.body,
        }));
        const submitted = await github.submitReview({
          event: effect.reviewEvent,
          body: effect.summaryText,
          commitId: snapshot.pr.headSha,
          comments: batched,
        });
        snapshot = {
          ...snapshot,
          reviews: [...snapshot.reviews, submitted.review],
          comments: [...snapshot.comments, ...submitted.comments],
        };
        localState = {
          ...localState,
          stagedDrafts: [],
        };
        await persistLocal();
        recomputeGithubDerived();

        if (effect.reviewEvent === 'APPROVE') {
          dispatch({
            type: 'showCelebration',
            message: DAD_COPY.approvalCelebration,
            detail: `Submitted APPROVE on ${snapshot.pr.headSha.slice(0, 7)} with ${batched.length} batched comment(s).`,
          });
        } else if (effect.reviewEvent === 'REQUEST_CHANGES') {
          statusMessage = `${DAD_COPY.requestChangesSent} (${batched.length} batched comment(s) sent).`;
        } else {
          statusMessage = `${DAD_COPY.commentReviewSent} (${batched.length} batched comment(s) sent).`;
        }
        render();
      } catch (err) {
        applySyncError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const dispatch = (event: DadTuiEvent): boolean => {
    const step = transitionDadTui(mode, event);
    mode = step.state;
    for (const effect of step.effects) {
      void runEffect(effect);
    }
    return step.handled;
  };

  const fireDemoEvent = (slot: string): void => {
    if (!(github instanceof FakeGitHubSyncAdapter)) {
      statusMessage = 'Demo event simulator requires FakeGitHubSyncAdapter.';
      render();
      return;
    }
    if (slot === '1') {
      github.injectIncomingComment({
        author: 'mira',
        body: 'Good catch - I am wrapping markUsed + insertToken in a single SQL transaction now.',
        path: 'src/sessions/refresh.ts',
        line: 26,
        side: 'RIGHT',
        inReplyToId: DEMO_THREAD_REFRESH_ID,
      });
    } else if (slot === '2') {
      github.injectChecksAndResolution({
        checks: buildDemoChecksWithFailure(),
        resolutionUpdates: new Map<number, boolean>([[DEMO_THREAD_PKCE_ID, true]]),
        reason: 'CI unit-tests failed and thread #102 resolved via GraphQL',
      });
    } else if (slot === '3') {
      github.injectPush({
        headSha: DEMO_HEAD_SHA_V2,
        files: buildDemoFilesV2(),
        commit: {
          sha: DEMO_HEAD_SHA_V2,
          message: 'fix(oauth): use timingSafeEqual for PKCE and drop unused prune helper',
          author: 'mira',
          committedAt: '2026-12-24T15:05:00.000Z',
        },
        reason: 'New commit pushed (shifted Ch1, updated Ch2, dropped Ch4)',
      });
    } else if (slot === '4') {
      github.injectSyncFailure('GitHub API 503 Service Unavailable during background sync', true);
    } else if (slot === '5') {
      void syncNow();
    }
  };

  const isOwnPr = (): boolean =>
    Boolean(
      snapshot.pr.author &&
      github.viewerLogin &&
      snapshot.pr.author.trim().toLowerCase() === github.viewerLogin.trim().toLowerCase(),
    );

  const jumpToFinding = (finding: VerifiedFinding): void => {
    activeFindingFp = finding.fingerprint;
    activeTab = 'overview';
    detailScroll = 0;
    const chIdx = story.chapters.findIndex((ch) =>
      findingsForChapter(ch, snapshot.files, [finding]).some((f) => f.fingerprint === finding.fingerprint),
    );
    if (chIdx >= 0) {
      overviewView = 'chapters';
      chapterCursor = chIdx;
    } else {
      const fNorm = normalizePath(finding.path);
      const fIdx = snapshot.files.findIndex((f) => normalizePath(f.file) === fNorm);
      if (fIdx >= 0) {
        overviewView = 'files';
        fileCursor = fIdx;
      }
    }
    rangeAnchorIndex = null;
    if (finding.line !== undefined) {
      const selectable = collectActiveDiffLines({ overviewView, chapterCursor, fileCursor, snapshot, story });
      const fNorm = normalizePath(finding.path);
      const lineIdx = selectable.findIndex(
        (item) => normalizePath(item.file) === fNorm && item.line === finding.line && item.side === 'RIGHT',
      );
      diffLineCursor = lineIdx >= 0 ? lineIdx : null;
    } else {
      diffLineCursor = null;
    }
    statusMessage = `Finding [${finding.priority}] ${finding.path}${finding.line !== undefined ? `:${finding.line}` : ''}: ${finding.title}`;
  };

  const stepOpenFinding = (delta: 1 | -1): void => {
    const open = filteredFindings(review.findings, localState, 'open');
    if (open.length === 0) {
      activeFindingFp = null;
      statusMessage = 'No open findings left to step through.';
      render();
      return;
    }
    const curIdx = activeFindingFp ? open.findIndex((f) => f.fingerprint === activeFindingFp) : -1;
    const nextIdx = curIdx === -1 ? (delta > 0 ? 0 : open.length - 1) : (curIdx + delta + open.length) % open.length;
    jumpToFinding(open[nextIdx]!);
    render();
  };

  const jumpNextUnreviewedChapter = (): void => {
    if (story.chapters.length === 0) return;
    const reviewedSet = new Set(localState.reviewedChapterKeys);
    const orderedOffsets = Array.from(
      { length: story.chapters.length },
      (_, i) => (chapterCursor + 1 + i) % story.chapters.length,
    );
    // Prioritize chapters edited since the user last reviewed them (`[~]`), then never-reviewed chapters (`[ ]`).
    const changedIdx = orderedOffsets.find(
      (idx) => changedSinceReviewedIds.has(story.chapters[idx]!.id) && !reviewedSet.has(story.chapters[idx]!.key),
    );
    const unreviewedIdx = orderedOffsets.find((idx) => !reviewedSet.has(story.chapters[idx]!.key));
    const targetIdx = changedIdx ?? unreviewedIdx;
    if (targetIdx === undefined) {
      statusMessage = DAD_COPY.allReviewed;
      render();
      return;
    }
    activeTab = 'overview';
    overviewView = 'chapters';
    chapterCursor = targetIdx;
    detailScroll = 0;
    clearLineSelection();
    const ch = story.chapters[targetIdx]!;
    statusMessage = changedSinceReviewedIds.has(ch.id)
      ? `Jumped to changed chapter: "${ch.title}"`
      : `Jumped to unreviewed chapter: "${ch.title}"`;
    render();
  };

  const batchStageOpenBlockers = (): void => {
    const openMarkers = openFindingMarkers(threads);
    const alreadyStaged = new Set(
      localState.stagedDrafts.map((d) => d.findingFingerprint).filter((fp): fp is string => Boolean(fp)),
    );
    const candidates = filteredFindings(review.findings, localState, 'open').filter(
      (f) =>
        (f.priority === 'P0' || f.priority === 'P1') &&
        f.line !== undefined &&
        !openMarkers.has(f.fingerprint) &&
        !alreadyStaged.has(f.fingerprint),
    );
    if (candidates.length === 0) {
      statusMessage = 'No unstaged open P0/P1 findings available to batch-stage.';
      render();
      return;
    }
    const nowIso = new Date(io.now?.() ?? Date.now()).toISOString();
    const added: StagedDraftComment[] = candidates.map((f) => ({
      id: `draft-${draftCounter++}`,
      path: f.path,
      line: f.line!,
      side: 'RIGHT',
      findingFingerprint: f.fingerprint,
      createdAt: nowIso,
      body: [
        inlineMarker(f.fingerprint),
        `**${f.priority}** **${f.title}**`,
        '',
        f.why,
        ...(f.fix ? ['', `Suggested fix: ${f.fix}`] : []),
      ].join('\n'),
    }));
    localState = {
      ...localState,
      stagedDrafts: [...localState.stagedDrafts, ...added],
    };
    void persistLocal();
    statusMessage = `Staged ${added.length} open blocker finding${added.length === 1 ? '' : 's'} as local drafts (press W to submit).`;
    render();
  };

  const toggleThreadFolding = (): void => {
    const activeThreads =
      overviewView === 'files'
        ? (() => {
            const f = snapshot.files[fileCursor];
            return f ? threads.filter((t) => normalizePath(t.path) === normalizePath(f.file)) : [];
          })()
        : (() => {
            const ch = story.chapters[chapterCursor];
            return ch ? threadsForChapter(ch, snapshot.files, threads) : [];
          })();
    const foldable = activeThreads.filter((t) => t.comments.length >= 4);
    if (foldable.length === 0) {
      statusMessage = 'No long inline threads (>= 4 comments) to expand or fold here.';
      render();
      return;
    }
    const anyCollapsed = foldable.some((t) => !expandedThreadIds.has(t.rootId));
    for (const t of foldable) {
      if (anyCollapsed) expandedThreadIds.add(t.rootId);
      else expandedThreadIds.delete(t.rootId);
    }
    statusMessage = anyCollapsed
      ? `Expanded ${foldable.length} long inline thread${foldable.length === 1 ? '' : 's'}.`
      : `Folded ${foldable.length} long inline thread${foldable.length === 1 ? '' : 's'}.`;
    render();
  };

  const openSubmitReviewModal = (): void => {
    const own = isOwnPr();
    dispatch({
      type: 'openSubmitReview',
      reviewEvent: own ? 'COMMENT' : 'APPROVE',
      ...(own ? { ownPrOnly: true } : {}),
    });
    render();
  };

  const executePaletteEntry = (entry: PaletteEntry): void => {
    dispatch({ type: 'closeModal' });
    if (entry.kind === 'chapter' && entry.index !== undefined) {
      activeTab = 'overview';
      overviewView = 'chapters';
      chapterCursor = entry.index;
      detailScroll = 0;
      clearLineSelection();
      statusMessage = `Jumped to ${entry.label}`;
      render();
      return;
    }
    if (entry.kind === 'file' && entry.index !== undefined) {
      activeTab = 'overview';
      overviewView = 'files';
      fileCursor = entry.index;
      detailScroll = 0;
      clearLineSelection();
      statusMessage = `Opened ${entry.label}`;
      render();
      return;
    }
    if (entry.kind === 'finding' && entry.fingerprint) {
      const f = review.findings.find((item) => item.fingerprint === entry.fingerprint);
      if (f) {
        if (f.line !== undefined) {
          jumpToFinding(f);
        } else {
          activeTab = 'findings';
          findingFilter = 'all';
          const items = filteredFindings(review.findings, localState, 'all');
          const idx = items.findIndex((item) => item.fingerprint === f.fingerprint);
          findingCursor = idx >= 0 ? idx : 0;
          detailScroll = 0;
        }
      }
      render();
      return;
    }
    if (entry.kind === 'action') {
      switch (entry.actionId) {
        case 'focus':
          activeTab = 'overview';
          focusMode = !focusMode;
          statusMessage = focusMode ? 'Entered Focus Mode (press z or Esc to exit).' : 'Exited Focus Mode.';
          render();
          return;
        case 'next-unreviewed':
          jumpNextUnreviewedChapter();
          return;
        case 'toggle-files':
          activeTab = 'overview';
          overviewView = overviewView === 'chapters' ? 'files' : 'chapters';
          detailScroll = 0;
          clearLineSelection();
          render();
          return;
        case 'batch-stage':
          batchStageOpenBlockers();
          return;
        case 'toggle-threads':
          toggleThreadFolding();
          return;
        case 'toggle-ledger':
          activeTab = 'findings';
          showVerificationLedger = !showVerificationLedger;
          render();
          return;
        case 'sync':
          void syncNow();
          return;
        case 'submit-review':
          openSubmitReviewModal();
          return;
        case 'accent':
          accentId = nextAccentId(accentId);
          statusMessage = `Accent palette: ${accentId}`;
          render();
          return;
        case 'help':
          dispatch({ type: 'openHelp' });
          render();
          return;
      }
    }
    render();
  };

  const setFindingTriage = (status: LocalTriageStatus): void => {
    const finding = activeFinding();
    if (!finding) return;
    let nextDismissals = localState.dismissals;
    if (status === 'dismissed') {
      const record = createDismissalRecord({
        priority: finding.priority,
        type: finding.type,
        path: finding.path,
        title: finding.title,
        lens: finding.lens,
        dismissedAt: new Date(io.now?.() ?? Date.now()).toISOString(),
      });
      nextDismissals = [record, ...(localState.dismissals ?? [])].slice(0, 200);
    }
    localState = {
      ...localState,
      findingTriage: {
        ...localState.findingTriage,
        [finding.fingerprint]: status,
      },
      ...(nextDismissals !== undefined ? { dismissals: nextDismissals } : {}),
    };
    if (activeFindingFp === finding.fingerprint && status !== 'open') {
      const remainingOpen = filteredFindings(review.findings, localState, 'open');
      if (remainingOpen.length > 0 && activeTab === 'overview') {
        jumpToFinding(remainingOpen[0]!);
      } else {
        activeFindingFp = null;
      }
    }
    void persistLocal();
    clampCursors();
    statusMessage = `Local triage: marked #${finding.fingerprint.slice(0, 6)} as ${status} (not sent to GitHub).`;
    render();
  };

  const toggleChapterReviewed = (): void => {
    const chapter = story.chapters[chapterCursor];
    if (!chapter) return;
    const set = new Set(localState.reviewedChapterKeys);
    if (set.has(chapter.key)) {
      set.delete(chapter.key);
      statusMessage = `Marked "${chapter.title}" unreviewed locally.`;
    } else {
      set.add(chapter.key);
      changedSinceReviewedIds.delete(chapter.id);
      statusMessage =
        set.size === story.chapters.length
          ? DAD_COPY.allReviewed
          : `Marked "${chapter.title}" reviewed locally (key:${chapter.key.slice(0, 6)}).`;
    }
    localState = {
      ...localState,
      reviewedChapterKeys: [...set],
    };
    void persistLocal();
    render();
  };

  const cycleReviewEvent = (current: ReviewSubmitEvent, delta: number): ReviewSubmitEvent => {
    const order: readonly ReviewSubmitEvent[] = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'];
    const idx = order.indexOf(current);
    return order[(idx + delta + order.length) % order.length]!;
  };

  const launchEditor = async (initialText: string, headerComment: string): Promise<void> => {
    const run = async (): Promise<string | null> =>
      openEditor ? openEditor(initialText, headerComment) : editInExternalEditor(initialText, headerComment);
    try {
      const edited = io.suspend ? await io.suspend(run) : await run();
      if (edited !== null && !finished) {
        dispatch({ type: 'editText', text: edited });
        statusMessage = 'Updated text from external editor.';
      }
    } catch (err) {
      statusMessage = `Editor failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    render();
  };

  const handleKey = (key: string): void => {
    if (finished) return;
    if (key === '\u0003') {
      exitReason = 'quit';
      dispatch({ type: 'quit' });
      return;
    }

    if (mode.kind === 'composeComment') {
      if (key === '\u001b') {
        dispatch({ type: 'closeModal' });
        render();
        return;
      }
      if (key === '\r' || key === '\n') {
        dispatch({ type: 'requestConfirmComment' });
        render();
        return;
      }
      if (key === '\u0004') {
        // Ctrl+D: stage as local unsubmitted draft
        dispatch({ type: 'stageComposerDraft' });
        render();
        return;
      }
      if (key === '\u0007') {
        // Ctrl+G: open $EDITOR via TuiIO.suspend()
        const target = `${mode.path}:${mode.startLine ? `${mode.startLine}-` : ''}${mode.line}`;
        void launchEditor(mode.draftText, `Editing comment for ${target}`);
        return;
      }
      if (key === '\u0005' && demoMode && mode.mode === 'reply' && mode.inReplyToId !== undefined) {
        // Ctrl+E: trigger simulated live reply conflict right while typing in demo mode
        if (github instanceof FakeGitHubSyncAdapter) {
          github.injectIncomingComment({
            author: 'mira',
            body: 'Just pushed the SQL transaction wrapper on this thread -- check the updated diff!',
            path: mode.path,
            line: mode.line,
            side: mode.side,
            inReplyToId: mode.inReplyToId,
          });
        }
        return;
      }
      if (key === '\u007f' || key === '\b') {
        dispatch({ type: 'editText', text: mode.draftText.slice(0, -1) });
        render();
        return;
      }
      if (key.length >= 1 && !key.startsWith('\u001b')) {
        const clean = sanitizeKeyInput(key);
        if (clean) {
          dispatch({ type: 'editText', text: mode.draftText + clean });
          render();
        }
      }
      return;
    }

    if (mode.kind === 'confirmPostComment' || mode.kind === 'confirmResolveThread') {
      if (key === 'y' || key === 'Y') {
        dispatch({ type: 'confirmOutbound' });
        render();
      } else if (key === 'n' || key === 'N' || key === '\u001b') {
        dispatch({ type: 'closeModal' });
        statusMessage =
          mode.kind === 'confirmResolveThread'
            ? 'Canceled GitHub thread resolution change.'
            : 'Canceled outbound GitHub comment.';
        render();
      }
      return;
    }

    if (mode.kind === 'submitReview') {
      if (mode.confirming) {
        if (key === 'y' || key === 'Y') {
          dispatch({ type: 'confirmOutbound' });
          render();
        } else if (key === 'n' || key === 'N' || key === '\u001b') {
          dispatch({ type: 'backToReviewForm' });
          render();
        }
        return;
      }
      if (key === '\u001b') {
        dispatch({ type: 'closeModal' });
        render();
        return;
      }
      if (key === '\u0007') {
        // Ctrl+G: open $EDITOR for review summary
        void launchEditor(mode.summaryText, `Editing ${mode.reviewEvent} review summary`);
        return;
      }
      if (key === '\t' || key === '\u001b[C') {
        dispatch({ type: 'setReviewEvent', reviewEvent: cycleReviewEvent(mode.reviewEvent, 1) });
        render();
        return;
      }
      if (key === '\u001b[D') {
        dispatch({ type: 'setReviewEvent', reviewEvent: cycleReviewEvent(mode.reviewEvent, -1) });
        render();
        return;
      }
      if (key === '\r' || key === '\n') {
        dispatch({ type: 'requestConfirmReview' });
        render();
        return;
      }
      if (key === '\u007f' || key === '\b') {
        dispatch({ type: 'editText', text: mode.summaryText.slice(0, -1) });
        render();
        return;
      }
      if (key.length >= 1 && !key.startsWith('\u001b')) {
        const clean = sanitizeKeyInput(key);
        if (clean) {
          dispatch({ type: 'editText', text: mode.summaryText + clean });
          render();
        }
      }
      return;
    }

    if (mode.kind === 'palette') {
      const matches = filterPaletteEntries(buildPaletteEntries({ snapshot, story, review, localState }), mode.query);
      if (key === '\u001b') {
        dispatch({ type: 'closeModal' });
        render();
        return;
      }
      if (key === '\r' || key === '\n') {
        const picked = matches[Math.min(mode.cursor, Math.max(0, matches.length - 1))];
        if (picked) {
          executePaletteEntry(picked);
        } else {
          dispatch({ type: 'closeModal' });
          render();
        }
        return;
      }
      if (key === '\u001b[B' || key === '\u000e') {
        dispatch({
          type: 'movePaletteCursor',
          cursor: matches.length > 0 ? Math.min(matches.length - 1, mode.cursor + 1) : 0,
        });
        render();
        return;
      }
      if (key === '\u001b[A' || key === '\u0010') {
        dispatch({ type: 'movePaletteCursor', cursor: Math.max(0, mode.cursor - 1) });
        render();
        return;
      }
      if (key === '\u007f' || key === '\b') {
        dispatch({ type: 'editPaletteQuery', query: mode.query.slice(0, -1) });
        render();
        return;
      }
      if (key.length >= 1 && !key.startsWith('\u001b')) {
        const clean = sanitizeKeyInput(key);
        if (clean) {
          dispatch({ type: 'editPaletteQuery', query: mode.query + clean });
          render();
        }
      }
      return;
    }

    if (mode.kind === 'demoEvents') {
      if (key === '\u001b' || key === 'q') {
        dispatch({ type: 'closeModal' });
        render();
        return;
      }
      if (['1', '2', '3', '4', '5'].includes(key)) {
        dispatch({ type: 'closeModal' });
        fireDemoEvent(key);
        return;
      }
      return;
    }

    if (mode.kind === 'celebration' || mode.kind === 'help') {
      if (key === 'q') {
        dispatch({ type: 'quit' });
      } else if (key === '\u001b' || key === '\r' || key === '\n' || key === ' ') {
        dispatch({ type: 'closeModal' });
        render();
      }
      return;
    }

    if (mode.kind === 'loading') {
      if (key === 'q') dispatch({ type: 'quit' });
      else if (key === '\u001b') {
        dispatch({ type: 'closeModal' });
        render();
      }
      return;
    }

    // Browsing mode
    if (key === 'q') {
      exitReason = returnToDashboard ? 'back' : 'quit';
      dispatch({ type: 'quit' });
      return;
    }
    if (key === 'Q') {
      exitReason = 'quit';
      dispatch({ type: 'quit' });
      return;
    }
    if (key === '?') {
      dispatch({ type: 'openHelp' });
      render();
      return;
    }
    if (key === '/' || key === ':') {
      dispatch({ type: 'openPalette' });
      render();
      return;
    }
    if (key === '!' && demoMode) {
      dispatch({ type: 'openDemoEvents' });
      render();
      return;
    }
    if (key === '1') {
      activeTab = 'overview';
      detailScroll = 0;
      render();
      return;
    }
    if (key === '2') {
      activeTab = 'findings';
      detailScroll = 0;
      clampCursors();
      render();
      return;
    }
    if (key === '3') {
      activeTab = 'recap';
      detailScroll = 0;
      render();
      if (!recap && !recapAbort) {
        void loadRecapOnDemand();
      }
      return;
    }
    if (key === 'g' && activeTab === 'recap') {
      void loadRecapOnDemand();
      return;
    }
    if (key === 't') {
      accentId = nextAccentId(accentId);
      statusMessage = `Accent palette: ${accentId}`;
      render();
      return;
    }
    if (key === 'S') {
      void syncNow();
      return;
    }
    if (key === 'R') {
      if (pendingSnapshotUpdate) {
        const pending = pendingSnapshotUpdate;
        applyIncomingSnapshot(pending.snapshot, pending.reason, true);
      } else {
        void syncNow();
      }
      return;
    }
    if (key === 'z' && activeTab === 'overview') {
      focusMode = !focusMode;
      statusMessage = focusMode ? 'Entered Focus Mode (press z or Esc to exit).' : 'Exited Focus Mode.';
      render();
      return;
    }
    if (key === 'n') {
      jumpNextUnreviewedChapter();
      return;
    }
    if (key === '}' || key === '{') {
      stepOpenFinding(key === '}' ? 1 : -1);
      return;
    }
    if (key === 'e' && activeTab === 'overview') {
      toggleThreadFolding();
      return;
    }
    if (key === 'B') {
      batchStageOpenBlockers();
      return;
    }
    if (key === 'L' && activeTab === 'findings') {
      showVerificationLedger = !showVerificationLedger;
      statusMessage = showVerificationLedger ? 'Showing Verification Ledger.' : 'Hiding Verification Ledger.';
      render();
      return;
    }
    if (key === 'F' && activeTab === 'overview') {
      overviewView = overviewView === 'chapters' ? 'files' : 'chapters';
      detailScroll = 0;
      clearLineSelection();
      statusMessage =
        overviewView === 'files' ? 'Overview: All Files raw diff view.' : 'Overview: Semantic chapters view.';
      render();
      return;
    }
    // U6: Strict single-step Esc cascade: recap cancel -> range -> line cursor -> inline finding -> focus mode -> All Files.
    if (key === '\u001b') {
      if (activeTab === 'recap' && recapAbort) {
        cancelRecap(true);
        return;
      }
      if (rangeAnchorIndex !== null) {
        rangeAnchorIndex = null;
        statusMessage = 'Cleared range selection.';
        render();
        return;
      }
      if (diffLineCursor !== null) {
        diffLineCursor = null;
        statusMessage = 'Cleared diff line selection.';
        render();
        return;
      }
      if (activeFindingFp !== null) {
        activeFindingFp = null;
        statusMessage = 'Cleared inline finding focus.';
        render();
        return;
      }
      if (focusMode) {
        focusMode = false;
        statusMessage = 'Exited Focus Mode.';
        render();
        return;
      }
      if (activeTab === 'overview' && overviewView === 'files') {
        overviewView = 'chapters';
        detailScroll = 0;
        statusMessage = 'Overview: Semantic chapters view.';
        render();
        return;
      }
      return;
    }
    if ((key === ']' || key === '[') && activeTab === 'overview') {
      const selectable = collectActiveDiffLines({ overviewView, chapterCursor, fileCursor, snapshot, story });
      if (selectable.length > 0) {
        if (diffLineCursor === null) {
          diffLineCursor = 0;
        } else {
          diffLineCursor = Math.max(0, Math.min(selectable.length - 1, diffLineCursor + (key === ']' ? 1 : -1)));
        }
        // Keep range anchor only if still within same file + hunk.
        if (rangeAnchorIndex !== null) {
          const anchor = selectable[rangeAnchorIndex];
          const cur = selectable[diffLineCursor];
          if (!anchor || !cur || anchor.file !== cur.file || anchor.hunkIndex !== cur.hunkIndex) {
            rangeAnchorIndex = null;
          }
        }
        const cur = selectable[diffLineCursor]!;
        const rangeLabel =
          rangeAnchorIndex !== null && rangeAnchorIndex !== diffLineCursor
            ? ` (range ${Math.min(selectable[rangeAnchorIndex]!.line, cur.line)}-${Math.max(selectable[rangeAnchorIndex]!.line, cur.line)})`
            : '';
        statusMessage = `Line ${cur.file}:${cur.line} (${cur.side})${rangeLabel} · V range · c comment`;
      }
      render();
      return;
    }
    if (key === 'V' && activeTab === 'overview') {
      const selectable = collectActiveDiffLines({ overviewView, chapterCursor, fileCursor, snapshot, story });
      if (selectable.length > 0) {
        if (diffLineCursor === null) diffLineCursor = 0;
        if (rangeAnchorIndex === null) {
          rangeAnchorIndex = diffLineCursor;
          const cur = selectable[diffLineCursor]!;
          statusMessage = `Range selection started at ${cur.file}:${cur.line}. Step with [ / ] then press c.`;
        } else {
          rangeAnchorIndex = null;
          statusMessage = 'Range selection cleared.';
        }
      }
      render();
      return;
    }
    if (key === 'j' || key === '\u001b[B') {
      if (activeTab === 'overview') {
        if (overviewView === 'files') {
          if (fileCursor < snapshot.files.length - 1) {
            fileCursor += 1;
            detailScroll = 0;
            clearLineSelection();
          }
        } else {
          const uncovered = computeUncoveredHunks(snapshot.files, story.chapters);
          const total = story.chapters.length + (uncovered.length > 0 ? 1 : 0);
          if (chapterCursor < total - 1) {
            chapterCursor += 1;
            detailScroll = 0;
            clearLineSelection();
          }
        }
      } else if (activeTab === 'findings') {
        const items = filteredFindings(review.findings, localState, findingFilter);
        if (findingCursor < items.length - 1) {
          findingCursor += 1;
          detailScroll = 0;
        }
      } else {
        detailScroll += 2;
      }
      render();
      return;
    }
    if (key === 'k' || key === '\u001b[A') {
      if (activeTab === 'overview') {
        if (overviewView === 'files') {
          if (fileCursor > 0) {
            fileCursor -= 1;
            detailScroll = 0;
            clearLineSelection();
          }
        } else if (chapterCursor > 0) {
          chapterCursor -= 1;
          detailScroll = 0;
          clearLineSelection();
        }
      } else if (activeTab === 'findings') {
        if (findingCursor > 0) {
          findingCursor -= 1;
          detailScroll = 0;
        }
      } else {
        detailScroll = Math.max(0, detailScroll - 2);
      }
      render();
      return;
    }
    if (key === 'J' || key === '\u001b[6~') {
      detailScroll += 5;
      render();
      return;
    }
    if (key === 'K' || key === '\u001b[5~') {
      detailScroll = Math.max(0, detailScroll - 5);
      render();
      return;
    }
    if ((key === '\r' || key === '\n') && activeTab === 'overview') {
      const ch = story.chapters[chapterCursor];
      if (!ch) return;
      const state = chapterCollapseState(ch, snapshot.files, review.findings, localState, manualCollapseOverrides);
      if (state.escalated) {
        statusMessage = 'Suppressed chapter stays expanded while an open blocker finding remains.';
      } else {
        manualCollapseOverrides.set(ch.key, !state.collapsed);
        statusMessage = state.collapsed ? `Expanded "${ch.title}".` : `Collapsed "${ch.title}".`;
      }
      render();
      return;
    }
    if ((key === 'v' || key === ' ') && activeTab === 'overview') {
      toggleChapterReviewed();
      return;
    }
    if (key === 'd') {
      setFindingTriage('dismissed');
      return;
    }
    if (key === 'a') {
      setFindingTriage('addressed');
      return;
    }
    if (key === 'u') {
      setFindingTriage('open');
      return;
    }
    if (key === 'f' && activeTab === 'findings') {
      const order: readonly FindingFilter[] = ['all', 'open', 'handled'];
      findingFilter = order[(order.indexOf(findingFilter) + 1) % order.length]!;
      findingCursor = 0;
      detailScroll = 0;
      render();
      return;
    }
    if (key === 'r') {
      const thread = activeReplyThread();
      if (!thread) {
        statusMessage = 'No GitHub inline thread available to reply to.';
        render();
        return;
      }
      dispatch({
        type: 'openComposer',
        mode: 'reply',
        path: thread.path,
        line: thread.line ?? 1,
        side: thread.side,
        inReplyToId: thread.rootId,
      });
      render();
      return;
    }
    if (key === 'x') {
      const thread = activeResolvableThread();
      if (!thread) {
        statusMessage = 'No GitHub inline thread available to resolve or unresolve.';
        render();
        return;
      }
      if (!thread.threadNodeId || !github.resolveThread) {
        statusMessage = `Cannot toggle thread #${thread.rootId}: GraphQL thread node ID unavailable.`;
        render();
        return;
      }
      dispatch({
        type: 'openConfirmResolveThread',
        threadRootId: thread.rootId,
        threadNodeId: thread.threadNodeId,
        path: thread.path,
        ...(thread.line !== undefined ? { line: thread.line } : {}),
        resolve: !thread.isResolved,
      });
      render();
      return;
    }
    if (key === 'c') {
      const target = activeCommentTarget();
      if (!target) {
        statusMessage = 'No diff hunk target available for a line-anchored comment.';
        render();
        return;
      }
      dispatch({
        type: 'openComposer',
        mode: 'new',
        path: target.path,
        line: target.line,
        side: target.side,
        ...(target.startLine !== undefined ? { startLine: target.startLine } : {}),
        ...(target.startSide !== undefined ? { startSide: target.startSide } : {}),
      });
      render();
      return;
    }
    if (key === 'p') {
      const finding = activeFinding();
      if (!finding) {
        statusMessage = 'No verified finding selected to post.';
        render();
        return;
      }
      if (finding.line === undefined) {
        statusMessage = 'Cannot post unanchored finding inline (no diff line).';
        render();
        return;
      }
      const markers = openFindingMarkers(threads);
      if (markers.has(finding.fingerprint)) {
        statusMessage = DAD_COPY.dedupNotice(finding.fingerprint);
        render();
        return;
      }
      const body = [
        inlineMarker(finding.fingerprint),
        `**${finding.priority}** **${finding.title}**`,
        '',
        finding.why,
        ...(finding.fix ? ['', `Suggested fix: ${finding.fix}`] : []),
      ].join('\n');
      dispatch({
        type: 'openConfirmFindingPost',
        path: finding.path,
        line: finding.line,
        side: 'RIGHT',
        body,
        findingFingerprint: finding.fingerprint,
      });
      render();
      return;
    }
    if (key === 'W') {
      openSubmitReviewModal();
      return;
    }
  };

  unsubKey = io.onKey(handleKey);
  unsubResize = io.onResize?.(() => render());
  unsubSync = github.subscribe?.((event: InboundSyncEvent) => {
    if (event.type === 'snapshot') {
      applyIncomingSnapshot(event.snapshot, event.reason);
    } else {
      applySyncError(event.message);
    }
  });

  if (pollIntervalMs > 0) {
    const setInt = io.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
    pollTimer = setInt(() => {
      if (!finished) void syncNow();
    }, pollIntervalMs);
  }

  render();

  return {
    done,
    getModel: buildModel,
    getLastFrame: () => lastFrame,
    syncNow,
    close: () => dispatch({ type: 'quit' }),
  };
}

/** Create a real Node TTY `TuiIO` backed by `process.stdin` / `process.stdout` (zero Bun APIs). */
export function createProcessTuiIO(options: {
  readonly color: boolean;
  readonly truecolor: boolean;
  readonly ascii?: boolean;
}): TuiIO {
  return {
    color: options.color,
    truecolor: options.truecolor,
    ...(options.ascii !== undefined ? { ascii: options.ascii } : {}),
    altScreen: true,
    write(chunk: string) {
      process.stdout.write(chunk);
    },
    size() {
      return {
        cols: process.stdout.columns ?? 100,
        rows: process.stdout.rows ?? 32,
      };
    },
    onKey(handler: (key: string) => void) {
      const stdin = process.stdin;
      const wasRaw = stdin.isRaw;
      if (stdin.isTTY) stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding('utf8');
      const onData = (chunk: string): void => {
        handler(chunk);
      };
      stdin.on('data', onData);
      return () => {
        stdin.off('data', onData);
        if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
        stdin.pause();
      };
    },
    onResize(handler: () => void) {
      process.stdout.on('resize', handler);
      return () => {
        process.stdout.off('resize', handler);
      };
    },
    async suspend<T>(fn: () => Promise<T> | T): Promise<T> {
      const stdin = process.stdin;
      const wasRaw = Boolean(stdin.isRaw);
      if (stdin.isTTY && wasRaw) stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write(`${SHOW_CURSOR}${ALT_EXIT}`);
      try {
        return await fn();
      } finally {
        process.stdout.write(`${ALT_ENTER}${HIDE_CURSOR}`);
        if (stdin.isTTY && wasRaw) stdin.setRawMode(true);
        stdin.resume();
      }
    },
  };
}
