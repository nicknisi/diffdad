import type { AccentId, Priority, Verdict } from './types.ts';

export type DadMood = 'calm' | 'reading' | 'blocker' | 'wink' | 'syncing' | 'error';

export type Rgb = readonly [number, number, number];

export interface AccentPalette {
  readonly id: AccentId;
  readonly name: string;
  readonly rgb: Rgb;
  readonly ansi16: string;
}

export const ACCENT_PALETTES: readonly AccentPalette[] = [
  { id: 'dadcore', name: 'Dadcore', rgb: [255, 122, 69], ansi16: '33' },
  { id: 'paprika', name: 'Paprika', rgb: [242, 114, 62], ansi16: '33' },
  { id: 'classic', name: 'Iris', rgb: [118, 120, 237], ansi16: '35' },
  { id: 'tomato', name: 'Tomato', rgb: [224, 94, 75], ansi16: '31' },
  { id: 'forest', name: 'Forest', rgb: [82, 168, 120], ansi16: '32' },
  { id: 'plum', name: 'Plum', rgb: [164, 122, 206], ansi16: '35' },
  { id: 'sky', name: 'Sky', rgb: [92, 164, 220], ansi16: '36' },
];

export function getAccentPalette(id: AccentId): AccentPalette {
  return ACCENT_PALETTES.find((p) => p.id === id) ?? ACCENT_PALETTES[0]!;
}

export function nextAccentId(current: AccentId): AccentId {
  const idx = ACCENT_PALETTES.findIndex((p) => p.id === current);
  return ACCENT_PALETTES[(idx + 1) % ACCENT_PALETTES.length]!.id;
}

/**
 * Dad microcopy inspired by `packages/web/src/lib/microcopy.ts`.
 * Whimsy belongs strictly in chrome, loading, empty, and approval celebration states.
 * Error, offline, conflict, and recovery strings stay plain and literal.
 */
export const DAD_COPY = {
  tagline: 'Measure twice, merge once.',
  altTagline: "I'm not mad, just diff-appointed.",
  loadingFrames: [
    "Reading the diff so you don't have to...",
    'Putting on my reading glasses...',
    'Asking the code what it means...',
    'Organizing the chapters...',
    'Measure twice, merge once...',
  ] as readonly string[],
  allReviewed: 'Every chapter reviewed. Proud of you, champ.',
  noFindings: 'Clean diff. Not a scratch on it.',
  noDrafts: 'No staged comments. Clean slate.',
  approvalCelebration: 'Proud of you, champ. Approved.',
  requestChangesSent: "Changes requested. You'll get 'em next time.",
  commentReviewSent: 'Review submitted to GitHub.',
  emptyUncovered: 'Every hunk is covered by a chapter.',
  emptyRecap: 'Press g to generate a PR Recap on demand.',
  // Literal operational copy (never whimsical):
  errorSyncPrefix: 'Sync failed:',
  errorOfflineHint: 'Showing last consistent view. Press S to retry.',
  errorDroppedRefs: (count: number) =>
    `${count} hunk reference${count === 1 ? '' : 's'} could not be re-anchored after the latest push.`,
  conflictPrefix: 'Live reply conflict:',
  dedupNotice: (fp: string) => `Skipped posting: an unresolved GitHub thread already carries marker dad:${fp}.`,
} as const;

/**
 * Compact 1-line glasses + mustache dad kaomoji (`(◎≈◎)` family) for headers,
 * Pi footers, compact widths, and plain CLI output.
 */
export function dadFaceInline(mood: DadMood, ascii: boolean, tick = 0): string {
  if (ascii) {
    switch (mood) {
      case 'wink':
        return '(o~^)';
      case 'blocker':
        return '(!~!)';
      case 'reading':
        return tick % 2 === 0 ? '(o~o)' : '(°~°)';
      case 'syncing':
        return tick % 2 === 0 ? '(O~O)' : '(o~o)';
      case 'error':
        return '(x_x)';
      case 'calm':
        return '(o~o)';
    }
  }
  switch (mood) {
    case 'wink':
      return '(◎≈^)';
    case 'blocker':
      return '(ಠ≈ಠ)';
    case 'reading':
      return tick % 3 === 0 ? '(◔≈◔)' : tick % 3 === 1 ? '(◑≈◑)' : '(◐≈◐)';
    case 'syncing':
      return tick % 2 === 0 ? '(◉≈◉)' : '(◎≈◎)';
    case 'error':
      return '(×_×)';
    case 'calm':
      return '(◎≈◎)';
  }
}

/**
 * 3-line DadMark portrait with round glasses, bridge, temple tips, and handlebar mustache
 * used for `--no-color`, `--ascii`, and short terminals where half-block pixel art doesn't fit.
 */
export function dadPortrait(mood: DadMood, ascii: boolean, tick = 0): readonly [string, string, string] {
  if (ascii) {
    switch (mood) {
      case 'wink':
        return ['  .---.  ', ' (-o-^-) *', '  \\=u=/  '];
      case 'blocker':
        return ['  .---.  ', ' (-!-!-) ', '  \\=^=/  '];
      case 'reading':
        return ['  .---.  ', tick % 2 === 0 ? ' (-o-o-) ' : ' (-.-o-) ', '  \\=~=/  '];
      case 'syncing':
        return ['  .---.  ', tick % 2 === 0 ? ' (-O-O-) ' : ' (-o-o-) ', '  \\=^=/  '];
      case 'error':
        return ['  .---.  ', ' (-x-x-) ', '  \\---/  '];
      case 'calm':
        return ['  .---.  ', ' (-o-o-) ', '  \\=^=/  '];
    }
  }
  switch (mood) {
    case 'wink':
      return ['  ╭───╮  ', ' ─(◎─^)─ *', '  ╰═u═╯  '];
    case 'blocker':
      return ['  ╭───╮  ', ' ─(ಠ─ಠ)─ ', '  ╰═^═╯  '];
    case 'reading':
      return ['  ╭───╮  ', tick % 3 === 0 ? ' ─(◔─◔)─ ' : tick % 3 === 1 ? ' ─(◑─◑)─ ' : ' ─(◐─◐)─ ', '  ╰═~═╯  '];
    case 'syncing':
      return ['  ╭───╮  ', tick % 2 === 0 ? ' ─(◉─◉)─ ' : ' ─(◎─◎)─ ', '  ╰═^═╯  '];
    case 'error':
      return ['  ╭───╮  ', ' ─(×─×)─ ', '  ╰───╯  '];
    case 'calm':
      return ['  ╭───╮  ', ' ─(◎─◎)─ ', '  ╰═^═╯  '];
  }
}

export interface StyleKit {
  readonly color: boolean;
  readonly truecolor: boolean;
  readonly ascii: boolean;
  readonly accent: AccentPalette;
  bold(text: string): string;
  dim(text: string): string;
  accentFg(text: string): string;
  accentBold(text: string): string;
  severity(priority: Priority, text: string): string;
  verdict(verdict: Verdict, text: string): string;
  ok(text: string): string;
  warn(text: string): string;
  err(text: string): string;
  info(text: string): string;
  pill(tone: 'ok' | 'warn' | 'err' | 'accent' | 'dim', text: string): string;
  diffAdd(text: string): string;
  diffRemove(text: string): string;
  diffHighlight(text: string): string;
  selectedRow(text: string): string;
  border(text: string): string;
}

const fgRgb = (rgb: Rgb, text: string, bold = false): string =>
  `\u001b[${bold ? '1;' : ''}38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\u001b[0m`;

const bgRgb = (bg: Rgb, fg: Rgb, text: string, bold = false): string =>
  `\u001b[${bold ? '1;' : ''}48;2;${bg[0]};${bg[1]};${bg[2]};38;2;${fg[0]};${fg[1]};${fg[2]}m${text}\u001b[0m`;

const ansi = (code: string, text: string): string => `\u001b[${code}m${text}\u001b[0m`;

/**
 * Create a styling kit that honors `--no-color`, ANSI-16, and 24-bit truecolor.
 * Color strictly encodes semantic severity / CI / sync state; dad accent is chrome-only.
 */
export function createStyleKit(options: {
  readonly color: boolean;
  readonly truecolor: boolean;
  readonly ascii: boolean;
  readonly accentId: AccentId;
}): StyleKit {
  const { color, truecolor, ascii } = options;
  const accent = getAccentPalette(options.accentId);

  if (!color) {
    const id = (t: string): string => t;
    return {
      color: false,
      truecolor: false,
      ascii,
      accent,
      bold: id,
      dim: id,
      accentFg: id,
      accentBold: id,
      severity: (_p, t) => t,
      verdict: (_v, t) => t,
      ok: id,
      warn: id,
      err: id,
      info: id,
      pill: (_tone, t) => t,
      diffAdd: id,
      diffRemove: id,
      diffHighlight: id,
      selectedRow: id,
      border: id,
    };
  }

  return {
    color: true,
    truecolor,
    ascii,
    accent,
    bold: (t) => ansi('1', t),
    dim: (t) => ansi('2', t),
    accentFg: (t) => (truecolor ? fgRgb(accent.rgb, t) : ansi(accent.ansi16, t)),
    accentBold: (t) => (truecolor ? fgRgb(accent.rgb, t, true) : ansi(`1;${accent.ansi16}`, t)),
    severity: (priority, t) => {
      if (priority === 'P0') return truecolor ? bgRgb([92, 16, 20], [254, 202, 202], t, true) : ansi('1;31', t);
      if (priority === 'P1') return truecolor ? bgRgb([88, 42, 8], [253, 230, 138], t, true) : ansi('1;33', t);
      return truecolor ? bgRgb([14, 52, 76], [186, 230, 253], t) : ansi('36', t);
    },
    verdict: (verdict, t) => {
      if (verdict === 'safe') return truecolor ? fgRgb([74, 222, 128], t, true) : ansi('1;32', t);
      if (verdict === 'caution') return truecolor ? fgRgb([251, 191, 36], t, true) : ansi('1;33', t);
      return truecolor ? fgRgb([248, 113, 113], t, true) : ansi('1;31', t);
    },
    ok: (t) => (truecolor ? fgRgb([74, 222, 128], t) : ansi('32', t)),
    warn: (t) => (truecolor ? fgRgb([251, 191, 36], t) : ansi('33', t)),
    err: (t) => (truecolor ? fgRgb([248, 113, 113], t, true) : ansi('1;31', t)),
    info: (t) => (truecolor ? fgRgb([125, 211, 252], t) : ansi('36', t)),
    pill: (tone, t) => {
      if (tone === 'ok') return truecolor ? bgRgb([14, 52, 32], [134, 239, 172], t, true) : ansi('1;32', t);
      if (tone === 'warn') return truecolor ? bgRgb([88, 46, 8], [253, 230, 138], t, true) : ansi('1;33', t);
      if (tone === 'err') return truecolor ? bgRgb([92, 16, 20], [254, 202, 202], t, true) : ansi('1;31', t);
      if (tone === 'accent') {
        const [r, g, b] = accent.rgb;
        return truecolor
          ? bgRgb([Math.round(r * 0.24), Math.round(g * 0.24), Math.round(b * 0.24)], accent.rgb, t, true)
          : ansi(`1;${accent.ansi16}`, t);
      }
      return truecolor ? bgRgb([34, 38, 48], [186, 196, 212], t) : ansi('2', t);
    },
    diffAdd: (t) => (truecolor ? bgRgb([10, 44, 24], [187, 247, 208], t) : ansi('32', t)),
    diffRemove: (t) => (truecolor ? bgRgb([56, 16, 22], [254, 202, 202], t) : ansi('31', t)),
    diffHighlight: (t) => (truecolor ? bgRgb([34, 48, 72], [248, 250, 252], t, true) : ansi('7', t)),
    selectedRow: (t) => (truecolor ? bgRgb([42, 38, 52], [248, 250, 252], t, true) : ansi('7', t)),
    border: (t) => (truecolor ? fgRgb([100, 116, 139], t) : ansi('2', t)),
  };
}
