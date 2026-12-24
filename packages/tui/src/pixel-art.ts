import type { AccentPalette, DadMood, Rgb } from './brand.ts';
import { dadPortrait } from './brand.ts';

export type PixelArtSize = 'hero' | 'mini' | 'header';

type PixelToken = '.' | 'A' | 'I' | 'S' | 'B' | 'W' | 'G' | 'R';

/**
 * Hand-crafted DadMark pixel-art sprites rendered with Unicode half-blocks (`▀`/`▄`)
 * modeled on the `nicknisi-header` Pi startup screen technique (2 vertical pixels per cell).
 *
 * Palette tokens:
 *   `.` transparent (terminal background shows through)
 *   `A` active dad accent badge circle (live-tinted when cycling accents with `t`)
 *   `I` deep navy ink (#15233F: hair, glasses frames, pupils, handlebar mustache, chin)
 *   `S` warm skin (#FFF6E6)
 *   `B` rosy cheek blush (#FFC2A0)
 *   `W` crisp white round glasses lenses (#FFFFFF)
 *   `G` approval sparkle gold (#FDE047)
 *   `R` error alert red (#F87171)
 */

const HERO_CALM: readonly string[] = [
  '......AAAAAAAAAA......',
  '....AAAAAAAAAAAAAA....',
  '...AAAIIIIIIIIIIAAA...',
  '..AAIIIIIIIIIIIIIIAA..',
  '.AAIIIIISSSSSSIIIIIAA.',
  '.AAIIISSSSSSSSSSIIIAA.',
  'AAIIISIIISSSSIIISIIIAA',
  'AAIISIIIIISSIIIIISIIAA',
  'AAIIIWWWWIIIIWWWWIIIAA',
  'AAISIWIIWISSIWIIWISIAA',
  'AAISIWWWWISSIWWWWISIAA',
  'AAIISIIIIISSIIIIISIIAA',
  '.AAISBBSSSSSSSSBBSIAA.',
  '.AAISSIIIIIIIIIISSIAA.',
  '.AAIIIIIIIIIIIIIIIIAA.',
  '..AAIIIIISSSSIIIIIAA..',
  '...AAASSSSIISSSSAAA...',
  '....AAAAIIIIIIAAAA....',
  '......AAAAAAAAAA......',
  '......................',
];

const HERO_WINK: readonly string[] = [
  '......AAAAAAAAAA...G..',
  '....AAAAAAAAAAAAAA..G.',
  '...AAAIIIIIIIIIIAAAG..',
  '..AAIIIIIIIIIIIIIIAA..',
  '.AAIIIIISSSSSSIIIIIAA.',
  '.AAIIISSSSSSSSSSIIIAA.',
  'AAIIISIIISSSSIIISIIIAA',
  'AAIISIIIIISSIIIIISIIAA',
  'AAIIIWWWWIIIIWWWWIIIAA',
  'AAISIWIIWISSIWIIWISIAA',
  'AAISIWWWWISSIIWWIISIAA',
  'AAIISIIIIISSIIIIISIIAA',
  '.AAISBBSSSSSSSSBBSIAA.',
  '.AAISSIIIIIIIIIISSIAA.',
  '.AAIIIIIIIIIIIIIIIIAA.',
  '..AAIIIIISSSSIIIIIAA..',
  '...AAASSSSIISSSSAAA...',
  '....AAAAIIIIIIAAAA....',
  '......AAAAAAAAAA......',
  '......................',
];

const HERO_BLOCKER: readonly string[] = [
  '......AAAAAAAAAA......',
  '....AAAAAAAAAAAAAA....',
  '...AAAIIIIIIIIIIAAA...',
  '..AAIIIIIIIIIIIIIIAA..',
  '.AAIIIIISSSSSSIIIIIAA.',
  '.AAIIISIISSSSIISIIIAA.',
  'AAIIISSSIISSIISSSIIIAA',
  'AAIISIIIIISSIIIIISIIAA',
  'AAIIIWWWWIIIIWWWWIIIAA',
  'AAISIWIIWISSIWIIWISIAA',
  'AAISIWWWWISSIWWWWISIAA',
  'AAIISIIIIISSIIIIISIIAA',
  '.AAISBBSSSSSSSSBBSIAA.',
  '.AAISSIIIIIIIIIISSIAA.',
  '.AAIIIIIIIIIIIIIIIIAA.',
  '..AAIIIIISSSSIIIIIAA..',
  '...AAASSSSIISSSSAAA...',
  '....AAAAIIIIIIAAAA....',
  '......AAAAAAAAAA......',
  '......................',
];

const HERO_READING_RIGHT: readonly string[] = [
  '......AAAAAAAAAA......',
  '....AAAAAAAAAAAAAA....',
  '...AAAIIIIIIIIIIAAA...',
  '..AAIIIIIIIIIIIIIIAA..',
  '.AAIIIIISSSSSSIIIIIAA.',
  '.AAIIISSSSSSSSSSIIIAA.',
  'AAIIISIIISSSSIIISIIIAA',
  'AAIISIIIIISSIIIIISIIAA',
  'AAIIIWWWWIIIIWWWWIIIAA',
  'AAISIWWIIISSIWWIIISIAA',
  'AAISIWWWWISSIWWWWISIAA',
  'AAIISIIIIISSIIIIISIIAA',
  '.AAISBBSSSSSSSSBBSIAA.',
  '.AAISSIIIIIIIIIISSIAA.',
  '.AAIIIIIIIIIIIIIIIIAA.',
  '..AAIIIIISSSSIIIIIAA..',
  '...AAASSSSIISSSSAAA...',
  '....AAAAIIIIIIAAAA....',
  '......AAAAAAAAAA......',
  '......................',
];

const HERO_READING_LEFT: readonly string[] = [
  '......AAAAAAAAAA......',
  '....AAAAAAAAAAAAAA....',
  '...AAAIIIIIIIIIIAAA...',
  '..AAIIIIIIIIIIIIIIAA..',
  '.AAIIIIISSSSSSIIIIIAA.',
  '.AAIIISSSSSSSSSSIIIAA.',
  'AAIIISIIISSSSIIISIIIAA',
  'AAIISIIIIISSIIIIISIIAA',
  'AAIIIWWWWIIIIWWWWIIIAA',
  'AAISIIIWWISSIIIWWISIAA',
  'AAISIWWWWISSIWWWWISIAA',
  'AAIISIIIIISSIIIIISIIAA',
  '.AAISBBSSSSSSSSBBSIAA.',
  '.AAISSIIIIIIIIIISSIAA.',
  '.AAIIIIIIIIIIIIIIIIAA.',
  '..AAIIIIISSSSIIIIIAA..',
  '...AAASSSSIISSSSAAA...',
  '....AAAAIIIIIIAAAA....',
  '......AAAAAAAAAA......',
  '......................',
];

const HERO_ERROR: readonly string[] = [
  '......AAAAAAAAAA......',
  '....AAAAAAAAAAAAAA....',
  '...AAAIIIIIIIIIIAAA...',
  '..AAIIIIIIIIIIIIIIAA..',
  '.AAIIIIISSSSSSIIIIIAA.',
  '.AAIIISSSSSSSSSSIIIAA.',
  'AAIIISSSSSSSSSSSSIIIAA',
  'AAIISIIIIISSIIIIISIIAA',
  'AAIIIRWWRIIIIRWWRIIIAA',
  'AAISIWRRWISSIWRRWISIAA',
  'AAISIRWWRISSIRWWRISIAA',
  'AAIISIIIIISSIIIIISIIAA',
  '.AAISSSSSSSSSSSSSSIAA.',
  '.AAISSIIIIIIIIIISSIAA.',
  '.AAIIIIIIIIIIIIIIIIAA.',
  '..AAIIIIISSSSIIIIIAA..',
  '...AAASSSSIISSSSAAA...',
  '....AAAAIIIIIIAAAA....',
  '......AAAAAAAAAA......',
  '......................',
];

const MINI_CALM: readonly string[] = [
  '....AAAAAAAA....',
  '..AAIIIIIIIIAA..',
  '.AAIIIIIIIIIIAA.',
  '.AIISSSSSSSSIIA.',
  '.AIIIIISSIIIIIA.',
  'AAIWWWIIIIWWWIAA',
  'AAIWIWISSIWIWIAA',
  'AAIWWWISSIWWWIAA',
  '.AIIIIISSIIIIIA.',
  '.AISBSSSSSSBSIA.',
  '.AAIIIIIIIIIIAA.',
  '..AAISSIISSIAA..',
  '...AAIIIIIIAA...',
  '.....AAAAAA.....',
];

const MINI_WINK: readonly string[] = [
  '....AAAAAAAA..G.',
  '..AAIIIIIIIIAA..',
  '.AAIIIIIIIIIIAA.',
  '.AIISSSSSSSSIIA.',
  '.AIIIIISSIIIIIA.',
  'AAIWWWIIIIWWWIAA',
  'AAIWIWISSIIIIIAA',
  'AAIWWWISSIWWWIAA',
  '.AIIIIISSIIIIIA.',
  '.AISBSSSSSSBSIA.',
  '.AAIIIIIIIIIIAA.',
  '..AAISSIISSIAA..',
  '...AAIIIIIIAA...',
  '.....AAAAAA.....',
];

const MINI_BLOCKER: readonly string[] = [
  '....AAAAAAAA....',
  '..AAIIIIIIIIAA..',
  '.AAIIIIIIIIIIAA.',
  '.AIISISSSISIIIA.',
  '.AIIIIISSIIIIIA.',
  'AAIWWWIIIIWWWIAA',
  'AAIWIWISSIWIWIAA',
  'AAIWWWISSIWWWIAA',
  '.AIIIIISSIIIIIA.',
  '.AISBSSSSSSBSIA.',
  '.AAIIIIIIIIIIAA.',
  '..AAISSIISSIAA..',
  '...AAIIIIIIAA...',
  '.....AAAAAA.....',
];

const MINI_READING: readonly string[] = [
  '....AAAAAAAA....',
  '..AAIIIIIIIIAA..',
  '.AAIIIIIIIIIIAA.',
  '.AIISSSSSSSSIIA.',
  '.AIIIIISSIIIIIA.',
  'AAIWWWIIIIWWWIAA',
  'AAIWWIISSIWWIIAA',
  'AAIWWWISSIWWWIAA',
  '.AIIIIISSIIIIIA.',
  '.AISBSSSSSSBSIA.',
  '.AAIIIIIIIIIIAA.',
  '..AAISSIISSIAA..',
  '...AAIIIIIIAA...',
  '.....AAAAAA.....',
];

const MINI_ERROR: readonly string[] = [
  '....AAAAAAAA....',
  '..AAIIIIIIIIAA..',
  '.AAIIIIIIIIIIAA.',
  '.AIISSSSSSSSIIA.',
  '.AIIIIISSIIIIIA.',
  'AAIRWRIIIIRWRIAA',
  'AAIWRWISSIWRWIAA',
  'AAIRWRISSIRWRIAA',
  '.AIIIIISSIIIIIA.',
  '.AISSSSSSSSSSIA.',
  '.AAIIIIIIIIIIAA.',
  '..AAISSIISSIAA..',
  '...AAIIIIIIAA...',
  '.....AAAAAA.....',
];

const HEADER_CALM: readonly string[] = [
  '....AAAAAAAA....',
  '..AAIIIIIIIIAA..',
  '.AASSSSSSSSSSAA.',
  '.AIIIIISSIIIIIA.',
  'AAIWWWIIIIWWWIAA',
  'AAIWIWISSIWIWIAA',
  '.AIIIIISSIIIIIA.',
  '.ASBSSSSSSSSBSA.',
  '.ASSSSIIIISSSSA.',
  '.ASSIIIIIIIISSA.',
  '..AASSSSSSSSAA..',
  '....AAAAAAAA....',
];

const HEADER_WINK: readonly string[] = [
  '....AAAAAAAA..G.',
  '..AAIIIIIIIIAA..',
  '.AASSSSSSSSSSAA.',
  '.AIIIIISSIIIIIA.',
  'AAIWWWIIIIWIWIAA',
  'AAIWIWISSIWWWIAA',
  '.AIIIIISSIIIIIA.',
  '.ASBSSSSSSSSBSA.',
  '.ASSSSIIIISSSSA.',
  '.ASSIIIIIIIISSA.',
  '..AASSSSSSSSAA..',
  '....AAAAAAAA....',
];

const HEADER_BLOCKER: readonly string[] = [
  '....AAAAAAAA....',
  '..AAIIIIIIIIAA..',
  '.AASSSSSSSSSSAA.',
  '.AIIISSSSSSIIIA.',
  'AAIWWIIIIIIWWIAA',
  'AAIWIWISSIWIWIAA',
  '.AIIIIISSIIIIIA.',
  '.ASBSSSSSSSSBSA.',
  '.ASSSSIIIISSSSA.',
  '.ASSIIIIIIIISSA.',
  '..AASSSSSSSSAA..',
  '....AAAAAAAA....',
];

const HEADER_READING: readonly string[] = [
  '....AAAAAAAA....',
  '..AAIIIIIIIIAA..',
  '.AASSSSSSSSSSAA.',
  '.AIIIIISSIIIIIA.',
  'AAIWWWIIIIWWWIAA',
  'AAIWWIISSIWWIIAA',
  '.AIIIIISSIIIIIA.',
  '.ASBSSSSSSSSBSA.',
  '.ASSSSIIIISSSSA.',
  '.ASSIIIIIIIISSA.',
  '..AASSSSSSSSAA..',
  '....AAAAAAAA....',
];

const HEADER_ERROR: readonly string[] = [
  '....AAAAAAAA....',
  '..AAIIIIIIIIAA..',
  '.AASSSSSSSSSSAA.',
  '.AIIIIISSIIIIIA.',
  'AAIRWRIIIIRWRIAA',
  'AAIWRWISSIWRWIAA',
  '.AIIIIISSIIIIIA.',
  '.ASSSSSSSSSSSSA.',
  '.ASSSSIIIISSSSA.',
  '.ASSIIIIIIIISSA.',
  '..AASSSSSSSSAA..',
  '....AAAAAAAA....',
];

export const PIXEL_SPRITES = {
  hero: {
    calm: HERO_CALM,
    wink: HERO_WINK,
    blocker: HERO_BLOCKER,
    readingRight: HERO_READING_RIGHT,
    readingLeft: HERO_READING_LEFT,
    error: HERO_ERROR,
  },
  mini: {
    calm: MINI_CALM,
    wink: MINI_WINK,
    blocker: MINI_BLOCKER,
    reading: MINI_READING,
    error: MINI_ERROR,
  },
  header: {
    calm: HEADER_CALM,
    wink: HEADER_WINK,
    blocker: HEADER_BLOCKER,
    reading: HEADER_READING,
    error: HEADER_ERROR,
  },
} as const;

export function pixelArtDimensions(size: PixelArtSize): { cols: number; rows: number } {
  if (size === 'hero') return { cols: 22, rows: 10 };
  if (size === 'mini') return { cols: 16, rows: 7 };
  return { cols: 16, rows: 6 };
}

const FIXED_RGB: Readonly<Record<Exclude<PixelToken, '.' | 'A'>, Rgb>> = {
  I: [21, 35, 63],
  S: [255, 246, 230],
  B: [255, 194, 160],
  W: [255, 255, 255],
  G: [253, 224, 71],
  R: [248, 113, 113],
};

// Standard ANSI-16 foreground/background indices (zero 24-bit RGB escapes in ANSI-16 mode).
const FIXED_ANSI16: Readonly<Record<Exclude<PixelToken, '.' | 'A'>, { fg: string; bg: string }>> = {
  I: { fg: '30', bg: '40' },
  S: { fg: '97', bg: '107' },
  B: { fg: '91', bg: '101' },
  W: { fg: '97', bg: '107' },
  G: { fg: '93', bg: '103' },
  R: { fg: '31', bg: '41' },
};

function accentAnsi16Bg(fgCode: string): string {
  const num = Number(fgCode);
  return Number.isFinite(num) ? String(num + 10) : '43';
}

function selectSprite(size: PixelArtSize, mood: DadMood, tick: number): readonly string[] {
  if (size === 'hero') {
    if (mood === 'wink') return HERO_WINK;
    if (mood === 'blocker') return HERO_BLOCKER;
    if (mood === 'error') return HERO_ERROR;
    if (mood === 'reading' || mood === 'syncing') {
      return tick % 3 === 0 ? HERO_READING_LEFT : tick % 3 === 1 ? HERO_READING_RIGHT : HERO_CALM;
    }
    return HERO_CALM;
  }
  if (size === 'header') {
    if (mood === 'wink') return HEADER_WINK;
    if (mood === 'blocker') return HEADER_BLOCKER;
    if (mood === 'error') return HEADER_ERROR;
    if (mood === 'reading' || mood === 'syncing') {
      return tick % 2 === 0 ? HEADER_READING : HEADER_CALM;
    }
    return HEADER_CALM;
  }
  if (mood === 'wink') return MINI_WINK;
  if (mood === 'blocker') return MINI_BLOCKER;
  if (mood === 'error') return MINI_ERROR;
  if (mood === 'reading' || mood === 'syncing') {
    return tick % 2 === 0 ? MINI_READING : MINI_CALM;
  }
  return MINI_CALM;
}

function rgbFor(token: Exclude<PixelToken, '.'>, accent: AccentPalette): Rgb {
  return token === 'A' ? accent.rgb : FIXED_RGB[token];
}

function ansi16For(token: Exclude<PixelToken, '.'>, accent: AccentPalette): { fg: string; bg: string } {
  return token === 'A' ? { fg: accent.ansi16, bg: accentAnsi16Bg(accent.ansi16) } : FIXED_ANSI16[token];
}

function renderCell(top: PixelToken, bottom: PixelToken, truecolor: boolean, accent: AccentPalette): string {
  if (top === '.' && bottom === '.') return ' ';
  if (truecolor) {
    if (top !== '.' && bottom !== '.') {
      const [tr, tg, tb] = rgbFor(top, accent);
      const [br, bg, bb] = rgbFor(bottom, accent);
      return `\u001b[38;2;${tr};${tg};${tb};48;2;${br};${bg};${bb}m▀\u001b[0m`;
    }
    if (top !== '.') {
      const [tr, tg, tb] = rgbFor(top, accent);
      return `\u001b[38;2;${tr};${tg};${tb}m▀\u001b[0m`;
    }
    const [br, bg, bb] = rgbFor(bottom as Exclude<PixelToken, '.'>, accent);
    return `\u001b[38;2;${br};${bg};${bb}m▄\u001b[0m`;
  }

  if (top !== '.' && bottom !== '.') {
    const tf = ansi16For(top, accent).fg;
    const bb = ansi16For(bottom, accent).bg;
    return `\u001b[${tf};${bb}m▀\u001b[0m`;
  }
  if (top !== '.') {
    return `\u001b[${ansi16For(top, accent).fg}m▀\u001b[0m`;
  }
  return `\u001b[${ansi16For(bottom as Exclude<PixelToken, '.'>, accent).fg}m▄\u001b[0m`;
}

/**
 * Render the pixel-art DadMark for the active mood, size, and terminal capabilities.
 * - Truecolor: 24-bit half-block pixel art with live-tinted dad accent badge.
 * - ANSI-16: 16-color half-block pixel art (zero 38;2;/48;2; sequences).
 * - `--no-color` or `--ascii`: falls back to the 3-line `dadPortrait` with zero escapes.
 */
export function renderDadPixelArt(options: {
  readonly mood: DadMood;
  readonly size: PixelArtSize;
  readonly color: boolean;
  readonly truecolor: boolean;
  readonly ascii: boolean;
  readonly accent: AccentPalette;
  readonly tick?: number;
}): string[] {
  const { mood, size, color, truecolor, ascii, accent, tick = 0 } = options;
  if (!color || ascii) {
    return [...dadPortrait(mood, ascii, tick)];
  }
  const grid = selectSprite(size, mood, tick);
  const lines: string[] = [];
  for (let y = 0; y < grid.length; y += 2) {
    const topRow = grid[y]!;
    const bottomRow = grid[y + 1] ?? '.'.repeat(topRow.length);
    let line = '';
    for (let x = 0; x < topRow.length; x++) {
      const top = (topRow[x] ?? '.') as PixelToken;
      const bottom = (bottomRow[x] ?? '.') as PixelToken;
      line += renderCell(top, bottom, truecolor, accent);
    }
    lines.push(line);
  }
  return lines;
}
