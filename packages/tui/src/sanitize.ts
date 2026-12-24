/**
 * Terminal text sanitization and ANSI-safe column layout helpers.
 *
 * Untrusted PR titles, descriptions, comments, diffs, and model replies must pass
 * through `sanitizeTerminalText` or `sanitizeOneLine` before hitting stdout so
 * embedded CSI/OSC/control sequences can never clear the screen or forge UI chrome.
 */

// Matches CSI (\x1b[...), OSC (\x1b]...BEL/ST), and 2-byte ESC sequences.
const ANSI_SEQUENCE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

// Strips remaining C0/C1 control chars while preserving \n in multiline text.
const CONTROL_EXCEPT_NL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
const ALL_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Strip all ANSI escape sequences and non-newline control characters from untrusted text. */
export function sanitizeTerminalText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(ANSI_SEQUENCE_RE, '')
    .replace(/\t/g, '  ')
    .replace(CONTROL_EXCEPT_NL_RE, '');
}

/** Collapse untrusted text to a single safe terminal line with zero escapes or control chars. */
export function sanitizeOneLine(text: string): string {
  return text
    .replace(ANSI_SEQUENCE_RE, '')
    .replace(/\t/g, '  ')
    .replace(/[\r\n]+/g, ' ')
    .replace(ALL_CONTROL_RE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** Strip ANSI sequences and control chars from raw keyboard input while preserving spaces. */
export function sanitizeKeyInput(text: string): string {
  return text.replace(ANSI_SEQUENCE_RE, '').replace(ALL_CONTROL_RE, '');
}

/** Strip every ANSI sequence (used by --no-color verification and width measurement). */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_SEQUENCE_RE, '');
}

/** Visible column width of an ANSI-styled string assuming 1-cell ASCII/Box characters. */
export function visibleWidth(styled: string): number {
  return [...stripAnsi(styled)].length;
}

/** Truncate an ANSI-styled string to at most `maxWidth` visible columns without corrupting escapes. */
export function truncateStyled(styled: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (visibleWidth(styled) <= maxWidth) return styled;
  const limit = Math.max(0, maxWidth - 1);
  let out = '';
  let count = 0;
  let i = 0;
  let sawAnsi = false;
  while (i < styled.length && count < limit) {
    if (styled[i] === '\u001b') {
      ANSI_SEQUENCE_RE.lastIndex = i;
      const match = ANSI_SEQUENCE_RE.exec(styled);
      if (match && match.index === i) {
        out += match[0];
        i += match[0].length;
        sawAnsi = true;
        continue;
      }
    }
    const cp = styled.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    out += ch;
    i += ch.length;
    count += 1;
  }
  const suffix = maxWidth >= 1 ? '…' : '';
  return sawAnsi ? `${out}${suffix}\u001b[0m` : `${out}${suffix}`;
}

/** Pad or truncate a styled string to exact `width` visible columns. */
export function fitStyled(styled: string, width: number): string {
  if (width <= 0) return '';
  const trimmed = truncateStyled(styled, width);
  const pad = Math.max(0, width - visibleWidth(trimmed));
  return pad > 0 ? `${trimmed}${' '.repeat(pad)}` : trimmed;
}

/** Word-wrap sanitized plain text to at most `width` visible columns per line. */
export function wrapPlain(raw: string, width: number): string[] {
  const clean = sanitizeTerminalText(raw);
  const limit = Math.max(10, width);
  const out: string[] = [];
  for (const paragraph of clean.split('\n')) {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      out.push('');
      continue;
    }
    const words = trimmed.split(/ +/).filter(Boolean);
    let line = '';
    const pushLongWord = (word: string): void => {
      const chars = [...word];
      for (let i = 0; i < chars.length; i += limit) {
        const chunk = chars.slice(i, i + limit).join('');
        if (i + limit < chars.length) out.push(chunk);
        else line = chunk;
      }
    };
    for (const word of words) {
      if (!line) {
        if ([...word].length <= limit) line = word;
        else pushLongWord(word);
      } else if ([...line].length + 1 + [...word].length <= limit) {
        line += ` ${word}`;
      } else {
        out.push(line);
        line = '';
        if ([...word].length <= limit) line = word;
        else pushLongWord(word);
      }
    }
    if (line) out.push(line);
  }
  return out.length > 0 ? out : [''];
}
