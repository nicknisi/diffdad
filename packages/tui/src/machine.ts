import type { LiveConflictNotice } from './types.ts';

export type ReviewSubmitEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/**
 * Mutually exclusive TUI lifecycle modes modeled on secondlook's `tui-machine.ts`.
 * Every modal owns only the data valid while that mode is active, making
 * impossible flag overlaps compile-time errors.
 */
export type DadTuiMode =
  | { readonly kind: 'browsing' }
  | { readonly kind: 'help' }
  | { readonly kind: 'demoEvents' }
  | {
      readonly kind: 'palette';
      readonly query: string;
      readonly cursor: number;
    }
  | {
      readonly kind: 'composeComment';
      readonly mode: 'reply' | 'new';
      readonly path: string;
      readonly line: number;
      readonly side: 'LEFT' | 'RIGHT';
      readonly startLine?: number;
      readonly startSide?: 'LEFT' | 'RIGHT';
      readonly inReplyToId?: number;
      readonly draftText: string;
      readonly conflict: LiveConflictNotice | null;
    }
  | {
      readonly kind: 'confirmPostComment';
      readonly mode: 'reply' | 'new';
      readonly path: string;
      readonly line: number;
      readonly side: 'LEFT' | 'RIGHT';
      readonly startLine?: number;
      readonly startSide?: 'LEFT' | 'RIGHT';
      readonly inReplyToId?: number;
      readonly body: string;
      readonly findingFingerprint?: string;
      readonly conflict: LiveConflictNotice | null;
    }
  | {
      readonly kind: 'confirmResolveThread';
      readonly threadRootId: number;
      readonly threadNodeId: string;
      readonly path: string;
      readonly line?: number;
      readonly resolve: boolean;
    }
  | {
      readonly kind: 'submitReview';
      readonly reviewEvent: ReviewSubmitEvent;
      readonly summaryText: string;
      readonly confirming: boolean;
      readonly ownPrOnly?: boolean;
    }
  | {
      readonly kind: 'celebration';
      readonly message: string;
      readonly detail: string;
    }
  | {
      readonly kind: 'loading';
      readonly label: string;
      readonly tick: number;
    }
  | { readonly kind: 'closed' };

export type DadTuiEvent =
  | { readonly type: 'quit' }
  | { readonly type: 'openHelp' }
  | { readonly type: 'openDemoEvents' }
  | { readonly type: 'openPalette' }
  | { readonly type: 'editPaletteQuery'; readonly query: string }
  | { readonly type: 'movePaletteCursor'; readonly cursor: number }
  | { readonly type: 'closeModal' }
  | {
      readonly type: 'openComposer';
      readonly mode: 'reply' | 'new';
      readonly path: string;
      readonly line: number;
      readonly side: 'LEFT' | 'RIGHT';
      readonly startLine?: number;
      readonly startSide?: 'LEFT' | 'RIGHT';
      readonly inReplyToId?: number;
      readonly initialText?: string;
    }
  | { readonly type: 'editText'; readonly text: string }
  | { readonly type: 'replyConflict'; readonly notice: LiveConflictNotice }
  | { readonly type: 'requestConfirmComment' }
  | {
      readonly type: 'openConfirmFindingPost';
      readonly path: string;
      readonly line: number;
      readonly side: 'LEFT' | 'RIGHT';
      readonly body: string;
      readonly findingFingerprint: string;
    }
  | {
      readonly type: 'openConfirmResolveThread';
      readonly threadRootId: number;
      readonly threadNodeId: string;
      readonly path: string;
      readonly line?: number;
      readonly resolve: boolean;
    }
  | { readonly type: 'confirmOutbound' }
  | { readonly type: 'stageComposerDraft' }
  | { readonly type: 'openSubmitReview'; readonly reviewEvent?: ReviewSubmitEvent; readonly ownPrOnly?: boolean }
  | { readonly type: 'setReviewEvent'; readonly reviewEvent: ReviewSubmitEvent }
  | { readonly type: 'requestConfirmReview' }
  | { readonly type: 'backToReviewForm' }
  | { readonly type: 'showCelebration'; readonly message: string; readonly detail: string }
  | { readonly type: 'startLoading'; readonly label: string }
  | { readonly type: 'tick' }
  | { readonly type: 'finishLoading' };

export type DadTuiEffect =
  | { readonly type: 'cleanupAndResolve' }
  | {
      readonly type: 'executePostComment';
      readonly mode: 'reply' | 'new';
      readonly path: string;
      readonly line: number;
      readonly side: 'LEFT' | 'RIGHT';
      readonly startLine?: number;
      readonly startSide?: 'LEFT' | 'RIGHT';
      readonly inReplyToId?: number;
      readonly body: string;
      readonly findingFingerprint?: string;
    }
  | {
      readonly type: 'saveStagedDraft';
      readonly path: string;
      readonly line: number;
      readonly side: 'LEFT' | 'RIGHT';
      readonly startLine?: number;
      readonly startSide?: 'LEFT' | 'RIGHT';
      readonly body: string;
    }
  | {
      readonly type: 'executeResolveThread';
      readonly threadRootId: number;
      readonly threadNodeId: string;
      readonly resolve: boolean;
    }
  | {
      readonly type: 'executeSubmitReview';
      readonly reviewEvent: ReviewSubmitEvent;
      readonly summaryText: string;
    };

export const IGNORE: unique symbol = Symbol('dad.tui.ignore');
type Ignore = typeof IGNORE;

export interface DadTuiStep {
  readonly state: DadTuiMode;
  readonly effects: readonly DadTuiEffect[];
}

export interface DadTuiTransition extends DadTuiStep {
  readonly handled: boolean;
}

type Handler<Current extends DadTuiMode, E extends DadTuiEvent> =
  | ((state: Current, event: E) => DadTuiMode | DadTuiStep)
  | Ignore;

export type DadTuiMachineTable = {
  readonly [K in DadTuiMode['kind']]: {
    readonly [T in DadTuiEvent['type']]: Handler<Extract<DadTuiMode, { kind: K }>, Extract<DadTuiEvent, { type: T }>>;
  };
};

const emit = (state: DadTuiMode, ...effects: DadTuiEffect[]): DadTuiStep => ({ state, effects });
const isStep = (value: DadTuiMode | DadTuiStep): value is DadTuiStep => 'state' in value && 'effects' in value;

const ALL_IGNORED: { readonly [T in DadTuiEvent['type']]: Ignore } = {
  quit: IGNORE,
  openHelp: IGNORE,
  openDemoEvents: IGNORE,
  openPalette: IGNORE,
  editPaletteQuery: IGNORE,
  movePaletteCursor: IGNORE,
  closeModal: IGNORE,
  openComposer: IGNORE,
  editText: IGNORE,
  replyConflict: IGNORE,
  requestConfirmComment: IGNORE,
  openConfirmFindingPost: IGNORE,
  openConfirmResolveThread: IGNORE,
  confirmOutbound: IGNORE,
  stageComposerDraft: IGNORE,
  openSubmitReview: IGNORE,
  setReviewEvent: IGNORE,
  requestConfirmReview: IGNORE,
  backToReviewForm: IGNORE,
  showCelebration: IGNORE,
  startLoading: IGNORE,
  tick: IGNORE,
  finishLoading: IGNORE,
};

const CLOSE_CLEAN = (): DadTuiStep => emit({ kind: 'closed' }, { type: 'cleanupAndResolve' });

export const DAD_TUI_STATES: DadTuiMachineTable = {
  browsing: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    openHelp: () => ({ kind: 'help' }),
    openDemoEvents: () => ({ kind: 'demoEvents' }),
    openPalette: () => ({ kind: 'palette', query: '', cursor: 0 }),
    openComposer: (_state, event) => ({
      kind: 'composeComment',
      mode: event.mode,
      path: event.path,
      line: event.line,
      side: event.side,
      ...(event.startLine !== undefined ? { startLine: event.startLine } : {}),
      ...(event.startSide !== undefined ? { startSide: event.startSide } : {}),
      ...(event.inReplyToId !== undefined ? { inReplyToId: event.inReplyToId } : {}),
      draftText: event.initialText ?? '',
      conflict: null,
    }),
    openConfirmFindingPost: (_state, event) => ({
      kind: 'confirmPostComment',
      mode: 'new',
      path: event.path,
      line: event.line,
      side: event.side,
      body: event.body,
      findingFingerprint: event.findingFingerprint,
      conflict: null,
    }),
    openConfirmResolveThread: (_state, event) => ({
      kind: 'confirmResolveThread',
      threadRootId: event.threadRootId,
      threadNodeId: event.threadNodeId,
      path: event.path,
      ...(event.line !== undefined ? { line: event.line } : {}),
      resolve: event.resolve,
    }),
    openSubmitReview: (_state, event) => ({
      kind: 'submitReview',
      reviewEvent: event.ownPrOnly ? 'COMMENT' : (event.reviewEvent ?? 'APPROVE'),
      summaryText: '',
      confirming: false,
      ...(event.ownPrOnly ? { ownPrOnly: true } : {}),
    }),
    showCelebration: (_state, event) => ({
      kind: 'celebration',
      message: event.message,
      detail: event.detail,
    }),
    startLoading: (_state, event) => ({
      kind: 'loading',
      label: event.label,
      tick: 0,
    }),
  },
  help: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
  },
  demoEvents: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
  },
  palette: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
    editPaletteQuery: (state, event) => ({ ...state, query: event.query, cursor: 0 }),
    movePaletteCursor: (state, event) => ({ ...state, cursor: Math.max(0, event.cursor) }),
  },
  composeComment: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
    editText: (state, event) => ({ ...state, draftText: event.text }),
    /**
     * Live inbound sync conflict: attach the incoming comment notice while
     * preserving the reviewer's half-typed draft text untouched.
     */
    replyConflict: (state, event) => ({ ...state, conflict: event.notice }),
    requestConfirmComment: (state) => {
      const body = state.draftText.trim();
      if (!body) return state;
      return {
        kind: 'confirmPostComment',
        mode: state.mode,
        path: state.path,
        line: state.line,
        side: state.side,
        ...(state.startLine !== undefined ? { startLine: state.startLine } : {}),
        ...(state.startSide !== undefined ? { startSide: state.startSide } : {}),
        ...(state.inReplyToId !== undefined ? { inReplyToId: state.inReplyToId } : {}),
        body,
        conflict: state.conflict,
      };
    },
    stageComposerDraft: (state) => {
      const body = state.draftText.trim();
      if (!body || state.mode !== 'new') return state;
      return emit(
        { kind: 'browsing' },
        {
          type: 'saveStagedDraft',
          path: state.path,
          line: state.line,
          side: state.side,
          ...(state.startLine !== undefined ? { startLine: state.startLine } : {}),
          ...(state.startSide !== undefined ? { startSide: state.startSide } : {}),
          body,
        },
      );
    },
  },
  confirmPostComment: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
    replyConflict: (state, event) => ({ ...state, conflict: event.notice }),
    confirmOutbound: (state) =>
      emit(
        { kind: 'browsing' },
        {
          type: 'executePostComment',
          mode: state.mode,
          path: state.path,
          line: state.line,
          side: state.side,
          ...(state.startLine !== undefined ? { startLine: state.startLine } : {}),
          ...(state.startSide !== undefined ? { startSide: state.startSide } : {}),
          ...(state.inReplyToId !== undefined ? { inReplyToId: state.inReplyToId } : {}),
          body: state.body,
          ...(state.findingFingerprint ? { findingFingerprint: state.findingFingerprint } : {}),
        },
      ),
  },
  confirmResolveThread: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
    confirmOutbound: (state) =>
      emit(
        { kind: 'browsing' },
        {
          type: 'executeResolveThread',
          threadRootId: state.threadRootId,
          threadNodeId: state.threadNodeId,
          resolve: state.resolve,
        },
      ),
  },
  submitReview: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
    editText: (state, event) => (state.confirming ? state : { ...state, summaryText: event.text }),
    setReviewEvent: (state, event) =>
      state.confirming || state.ownPrOnly ? state : { ...state, reviewEvent: event.reviewEvent },
    requestConfirmReview: (state) => ({ ...state, confirming: true }),
    backToReviewForm: (state) => ({ ...state, confirming: false }),
    confirmOutbound: (state) => {
      if (!state.confirming) return state;
      return emit(
        { kind: 'browsing' },
        {
          type: 'executeSubmitReview',
          reviewEvent: state.reviewEvent,
          summaryText: state.summaryText.trim(),
        },
      );
    },
  },
  celebration: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
  },
  loading: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
    tick: (state) => ({ ...state, tick: state.tick + 1 }),
    finishLoading: () => ({ kind: 'browsing' }),
    showCelebration: (_state, event) => ({
      kind: 'celebration',
      message: event.message,
      detail: event.detail,
    }),
  },
  closed: {
    ...ALL_IGNORED,
  },
};

export function transitionDadTui(state: DadTuiMode, event: DadTuiEvent): DadTuiTransition {
  const row = DAD_TUI_STATES[state.kind] as Record<
    DadTuiEvent['type'],
    ((s: DadTuiMode, e: DadTuiEvent) => DadTuiMode | DadTuiStep) | Ignore
  >;
  const handler = row[event.type];
  if (handler === IGNORE) return { state, effects: [], handled: false };
  const result = handler(state, event);
  return isStep(result)
    ? { state: result.state, effects: result.effects, handled: true }
    : { state: result, effects: [], handled: true };
}
