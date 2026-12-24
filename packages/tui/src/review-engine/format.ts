import { createHash } from 'node:crypto';
import { OVERLAP, VERIFIED_DUPLICATE } from './duplicates.ts';
import { counts, priorityCounts } from './score.ts';
import type { Finding, Impact, Result, Usage } from './types.ts';

const RANK = { P0: 0, P1: 1, P2: 2 } as const;

const ordered = (findings: readonly Finding[]): Finding[] =>
  [...findings].sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.path.localeCompare(b.path) || a.line - b.line);

const capital = (text: string): string => text.replace(/^./, (first) => first.toUpperCase());

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;

export function suggestedFix(finding: Finding): string {
  return typeof finding.fix === 'string' ? oneLine(finding.fix) : '';
}

export function findingDetail(finding: Finding): string {
  const fix = suggestedFix(finding);
  return fix ? `${finding.why} Fix: ${fix}`.trim() : finding.why;
}

/** Left by versions before 0.13. Old saved reviews can still hold it. */
export const REJECTED = 'verifier rejected: ';
export const MINOR = 'not worth raising: ';
export const RESOLVED = 'fixed since the last review: ';
export const LATE = 'in code the last review already covered';
const NOTES = 'on syntax and style, not counted in the score';

export interface TextOptions {
  /** Wrap long lines to this width. Defaults to 100. Set 0 to disable wrapping. */
  width?: number;
  /** Add ANSI colors and emphasis for interactive terminals. Defaults to false. */
  color?: boolean;
  /** Include second-look confirmations on kept blockers and full bodies for syntax/style notes. Defaults to false. */
  verbose?: boolean;
}

const ANSI = {
  bold: '1',
  dim: '2',
  red: '31',
  green: '32',
  yellow: '33',
  cyan: '36',
  boldRed: '1;31',
  boldGreen: '1;32',
  boldYellow: '1;33',
  boldCyan: '1;36',
} as const;

const style = (color: boolean, code: string, text: string): string =>
  color ? `\u001b[${code}m${text}\u001b[0m` : text;

/** Wrap single-line text onto lines of at most `width` chars, indenting every line (or continuations with `nextIndent`). */
function wrap(text: string, width: number, indent: string, nextIndent: string = indent): string[] {
  if (width <= 0) return [`${indent}${text}`];
  const limit = Math.max(width, indent.length + 20);
  const words = text.split(/(?<! ) (?! )/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let prefix = indent;
  let line = '';
  for (const word of words) {
    if (!line) {
      line = word;
    } else if (prefix.length + line.length + 1 + word.length <= limit) {
      line += ` ${word}`;
    } else {
      lines.push(`${prefix}${line}`);
      prefix = nextIndent;
      line = word;
    }
  }
  if (line) lines.push(`${prefix}${line}`);
  return lines;
}

// A full commit hash is cut for the terminal. The comment keeps it whole, for tools that match on it.
/** A full commit id cut to 12 characters. What follows it, such as `-dirty`, stays. */
const short = (head: string): string => head.replace(/^([0-9a-f]{12})[0-9a-f]{28}(?![0-9a-f])/i, '$1');

// Finding text is written by a model that read the code under review, so it is untrusted: keep it to one line with no control characters.
export const oneLine = (text: string): string =>
  text
    .replace(/[^\S ]+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();

// For a Markdown table cell: no HTML, no table breaks, no hidden link targets, no @mentions or #references.
// shortcut: bare URLs still become links, defang them if a comment is ever seen carrying one that matters.
const cell = (text: string): string =>
  oneLine(text)
    .replace(/[\\`*_[\]<>|~]/g, '\\$&')
    .replace(/[@#]/g, '$&\u200b')
    // GitHub collapses ordinary spaces in rendered prose and tables.
    .replace(/ {2,}/g, (spaces) => ' ' + '&nbsp;'.repeat(spaces.length - 1));

const scoreColor = (score: Result['score']): string =>
  score === 5 ? ANSI.boldGreen : score === 4 ? ANSI.boldCyan : score === 3 ? ANSI.boldYellow : ANSI.boldRed;

const bandColor = (band: Impact['band']): string =>
  band === 'low' ? ANSI.green : band === 'medium' ? ANSI.yellow : ANSI.red;

const priorityColor = (priority: Finding['priority']): string =>
  priority === 'P0' ? ANSI.boldRed : priority === 'P1' ? ANSI.boldYellow : ANSI.cyan;

/** `4/5  high`, the diff signals, and every rubric verdict when the model pass ran. */
const stake = (impact: Impact, color: boolean, width: number): string[] => {
  const level = style(color, bandColor(impact.band), `${impact.level}/5  ${impact.band}`);
  const failed =
    impact.error === undefined
      ? ''
      : style(color, ANSI.dim, `  (from the diff alone: the model pass failed, ${oneLine(impact.error)})`);
  const head = `${level}${failed}`;
  const signalLines = (reason: Impact['reasons'][number]): string[] =>
    wrap(`${oneLine(reason.signal)}: ${oneLine(reason.detail)}`, width, '            ', '              ');
  if (impact.rubric && impact.rubric.length > 0) {
    const signals = impact.reasons.filter((reason) => reason.from === 'signals').flatMap(signalLines);
    const verdicts = impact.rubric.flatMap((entry) => {
      const name = oneLine(entry.category).padEnd(12);
      const rawLabel = oneLine(entry.label);
      const verdictColor = entry.verdict === 1 ? ANSI.green : entry.verdict === 2 ? ANSI.yellow : ANSI.red;
      const clean = oneLine(entry.why);
      if (!clean) return [`            ${name}  ${style(color, verdictColor, rawLabel)}`];
      const pad = ' '.repeat(Math.max(0, 6 - rawLabel.length));
      const tag = `${name}  ${style(color, verdictColor, rawLabel)}${pad}  `;
      const plainLen = 12 + 12 + 2 + Math.max(6, rawLabel.length) + 2;
      const wrapped = wrap(clean, width > 0 ? Math.max(width - plainLen, 20) : 0, '');
      return [
        `            ${tag}${wrapped[0] ?? ''}`,
        ...wrapped.slice(1).map((line) => `${' '.repeat(plainLen)}${line}`),
      ];
    });
    return [head, ...signals, ...verdicts];
  }
  return [head, ...impact.reasons.flatMap(signalLines)];
};

/** Why the score is what it is. Follows score(): an incomplete review with nothing blocking is capped at 3. */
function reason(result: Result): string {
  const { coverage } = result;
  const findings = result.findings.filter(counts);
  const blocking = findings.filter((finding) => finding.priority !== 'P2').length;
  const incomplete = coverage.failed.length > 0 || coverage.reviewed + coverage.cached < coverage.files;
  if (blocking > 0) {
    return `${plural(blocking, 'blocking finding')}${incomplete ? ', and the review is incomplete' : ''}`;
  }
  if (incomplete) return 'capped at 3: the review is incomplete';
  return findings.length > 0 ? `nothing blocking, ${plural(findings.length, 'smaller finding')}` : 'nothing blocking';
}

function covered(result: Result): string {
  const { files, reviewed, cached } = result.coverage;
  if (files === 0) return 'no files to review: every changed file is ignored';
  return `${reviewed + cached} of ${plural(files, 'file')} reviewed${cached > 0 ? ` (${cached} carried over unchanged)` : ''}`;
}

export function deltaLine(result: Result): string | undefined {
  const delta = result.delta;
  if (!delta) return undefined;
  const before = delta.previousCounts;
  const after = priorityCounts(result.findings);
  const difference =
    before && delta.previousScore === result.score
      ? (['P0', 'P1', 'P2'] as const)
          .filter((p) => before[p] !== after[p])
          .map((p) => ` · ${p} ${before[p]}→${after[p]}`)
          .join('')
      : '';
  const missing = delta.notReported.length;
  return `${delta.previousScore}/5 → ${result.score}/5${difference} · ${delta.fixed ?? 0} fixed · ${delta.remaining} remaining · ${delta.added.length} new${missing ? ` · ${missing} not reported again` : ''}`;
}

/** Keep runner names and costs local, not in posted review comments. */
export function reviewerLines(result: Result): string[] {
  if (!Array.isArray(result.sessions)) return [];
  const totals = new Map<
    string,
    { runs: number; tokens: number | undefined; usd: number | undefined; details: Usage['breakdown'] }
  >();
  for (const s of result.sessions) {
    if (!s || typeof s.lens !== 'string' || typeof s.backend !== 'string') continue;
    const model = s.reportedModel || (s.model ? s.model + ' (requested)' : 'backend default');
    const thinking = s.reportedThinking || (s.thinking ? s.thinking + ' (requested)' : 'unknown');
    const label = oneLine(`${s.lens} · ${s.backend} · ${model} · ${thinking}${s.failed ? ' · failed' : ''}`);
    const row = totals.get(label) ?? {
      runs: 0,
      tokens: 0,
      usd: 0,
      details: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, toolCalls: 0 },
    };
    // Never mix a partial breakdown with totals for the entire reviewer group.
    if (row.details && s.breakdown) {
      for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'turns', 'toolCalls'] as const) {
        const value = s.breakdown[field];
        if (!Number.isSafeInteger(value) || value < 0) {
          row.details = undefined;
          break;
        }
        row.details[field] += value;
      }
    } else row.details = undefined;
    row.runs++;
    row.tokens = row.tokens !== undefined && typeof s.tokens === 'number' ? row.tokens + s.tokens : undefined;
    row.usd = row.usd !== undefined && typeof s.usd === 'number' ? row.usd + s.usd : undefined;
    totals.set(label, row);
  }
  return [...totals].flatMap(([label, { runs, tokens, usd, details }]) => {
    const summary = `${label}${runs > 1 ? ' ×' + runs : ''} · ${tokens === undefined ? 'tokens n/a' : tokens + ' tokens'} · ${usd === undefined ? 'cost n/a' : '$' + usd.toFixed(4)}`;
    if (!details) return [summary];
    return [
      summary,
      `  ${details.input} input · ${details.output} output · ${details.cacheRead} cache read · ${details.cacheWrite} cache write · ${plural(details.turns, 'turn')} · ${plural(details.toolCalls, 'tool request')}`,
    ];
  });
}

export function scopeLine(result: Result): string {
  const s = result.scope;
  if (!s) return '';
  const target = s.kind === 'pr' ? 'Pushed PR ' + s.label : 'Local ' + s.label + (s.pr ? ' (' + s.pr + ')' : '');
  return oneLine(
    `${target} vs ${short(s.baseRef)} (merge base ${short(s.base)})${s.fallback ? ' · ' + s.fallback : ''}`,
  );
}

export function ruleLine(result: Result): string {
  const named = result.appliedRules?.length
    ? ' · ' + [...new Set(result.appliedRules.flatMap((r) => r.ids.map(oneLine)))].join(', ')
    : '';
  const limited = result.files.some((file) => file.guidanceTruncated)
    ? ' · base guidance truncated (check the full base files)'
    : '';
  const skipped = result.ignored?.length ? ' · ignored: ' + result.ignored.map(oneLine).join(', ') : '';
  const preferences = result.preferencesDisabled
    ? 'off'
    : result.preferences
        ?.map((p) => `${oneLine(p.id)}: ${p.error ? 'skipped: ' + oneLine(p.error) : p.paths.map(oneLine).join(', ')}`)
        .join('; ');
  return `rules from: ${result.sources.map(oneLine).join(', ') || 'built-in checks only'}${named}${limited}${skipped}${preferences ? ' · preferences: ' + preferences : ''}`;
}

/** A Result as plain (or ANSI-colored) text, for a terminal. */
export function toText(result: Result, options: TextOptions = {}): string {
  const color = options.color ?? false;
  const width = options.width ?? 100;
  const verbose = options.verbose ?? false;

  const lines = [`Confidence  ${style(color, scoreColor(result.score), `${result.score}/5`)}  ${reason(result)}`];
  if (result.impact) {
    const [top = '', ...details] = stake(result.impact, color, width);
    lines.push(`Impact      ${top}`, ...details);
  }
  lines.push(
    style(
      color,
      ANSI.dim,
      `${short(result.head)}  ${result.origin === undefined ? covered(result) : `from ${oneLine(result.origin)}, not from a review by secondlook`}`,
    ),
    '',
  );

  if (result.scope) {
    lines.push(...wrap(scopeLine(result), width, '', '  '));
    if (result.scope.untracked)
      lines.push(
        `not reviewed: ${plural(result.scope.untracked, 'new path')} git does not track yet (git add to include)`,
      );
    lines.push('');
  }
  const delta = deltaLine(result);
  if (delta) {
    lines.push(delta);
    // The ones it checked and found fixed are listed below, with what fixed each.
    for (const previous of result.delta!.notReported) lines.push(...wrap(oneLine(previous), width, '  - '));
    lines.push('');
  }
  const counted = ordered(result.findings.filter(counts));
  const notes = ordered(result.findings.filter((finding) => !counts(finding)));
  counted.forEach((finding, index) => {
    if (index > 0) lines.push('');
    const badge = style(color, priorityColor(finding.priority), finding.priority);
    const where = `${oneLine(finding.path)}:${finding.line}`;
    const tag = finding.was
      ? style(color, ANSI.dim, `  was ${finding.was}`)
      : finding.check
        ? style(color, ANSI.green, '  [verified]')
        : '';
    const id = findingFingerprint(finding);
    const fresh = result.delta?.added.includes(id) ? 'new ' : '';
    lines.push(`  ${badge}  ${where}${tag}  ${fresh}${id.slice(0, 8)}`);
    lines.push(...wrap(oneLine(finding.title), width, '      ').map((line) => style(color, ANSI.bold, line)));
    const why = oneLine(findingDetail(finding));
    if (why) lines.push(...wrap(why, width, '      '));
    // Show second-look reasoning when it downgraded a blocker, or when --verbose is asked for (keeps confirmed findings concise).
    if (finding.check && (finding.was || verbose)) {
      lines.push(
        ...wrap(`second look: ${oneLine(finding.check)}`, width, '      ', '        ').map((line) =>
          style(color, ANSI.dim, line),
        ),
      );
    }
  });
  if (counted.length === 0) lines.push(style(color, ANSI.dim, '  no findings'));

  if (notes.length > 0) {
    const hint = verbose ? '' : ' (--verbose for details)';
    lines.push('', style(color, ANSI.dim, `  ${plural(notes.length, 'note')} ${NOTES}${hint}`));
    for (const note of notes) {
      const kind = oneLine(note.preference ? 'preference:' + note.preference : (note.type ?? '')).padEnd(6);
      lines.push(`  ${style(color, ANSI.cyan, kind)}  ${oneLine(note.path)}:${note.line}  ${oneLine(note.title)}`);
      if (verbose) {
        const why = oneLine(findingDetail(note));
        if (why) lines.push(...wrap(why, width, '          ').map((line) => style(color, ANSI.dim, line)));
      }
    }
  }

  lines.push('');
  for (const failed of result.coverage.failed) {
    lines.push(style(color, ANSI.red, `session "${oneLine(failed.lens)}" failed: ${oneLine(failed.error)}`));
  }
  let duplicates = 0;
  let late = 0;
  let minor = 0;
  for (const { finding, reason: why } of result.dropped) {
    if (
      !verbose &&
      (why === OVERLAP || why === 'duplicate finding at the same line' || why.startsWith(VERIFIED_DUPLICATE))
    ) {
      duplicates++;
      continue;
    }
    if (!verbose && why === LATE) {
      late++;
      continue;
    }
    if (!verbose && why.startsWith(MINOR)) {
      minor++;
      continue;
    }
    const fixed = why.startsWith(RESOLVED);
    lines.push(
      ...wrap(
        `${fixed ? 'fixed' : 'set aside'}: ${oneLine(finding.path)}:${finding.line} ${oneLine(finding.title)} (${oneLine(fixed ? why.slice(RESOLVED.length) : why)})`,
        width,
        '',
        '  ',
      ).map((line) => style(color, ANSI.dim, line)),
    );
  }
  if (duplicates) lines.push(`${plural(duplicates, 'duplicate report')} combined (--verbose for details)`);
  if (minor) lines.push(`${plural(minor, 'smaller point')} left out of the review (--verbose for details)`);
  if (late) lines.push(`${plural(late, 'report')} ${LATE}, not scored (--verbose for details)`);
  if (result.scope || result.sources.length > 0) {
    lines.push(...wrap(ruleLine(result), width, '', '  ').map((line) => style(color, ANSI.dim, line)));
  }
  for (const line of reviewerLines(result))
    lines.push(...wrap(line, width, '  ', '    ').map((row) => style(color, ANSI.dim, row)));
  const { ms, runs, usd } = result.usage;
  const partial = Array.isArray(result.sessions) && result.sessions.some((s) => s?.usd === undefined);
  if (result.origin === undefined) {
    lines.push(
      style(
        color,
        ANSI.dim,
        `${plural(runs, 'session')}  ${Math.round(ms / 1000)}s${usd > 0 ? `  $${usd.toFixed(2)}${partial ? ' reported (partial)' : ''}` : ''}`,
      ),
    );
  }
  if (result.scope) {
    const next = result.coverage.failed.length
      ? 'Run sl again to finish the review.'
      : !result.coverage.files
        ? 'Check the ignore rules before relying on this score.'
        : result.findings.length
          ? 'Use sl findings --all to inspect findings or sl again to re-review.'
          : 'No findings. Run sl again after changes.';
    lines.push('Next: ' + next);
  }
  return lines.join('\n');
}

export interface CommentOptions {
  /** Include second-look confirmation text on kept blockers. Defaults to false. */
  verbose?: boolean;
}

// Keep the original normalization for persisted IDs and GitHub markers, not displayed examples.
const identityText = (text: string): string => oneLine(text.replace(/\s+/g, ' '));

const ID_RE = /^[0-9a-f]{12}$/i;

/** Deterministic 12-char identity anchored on path, code anchor, lens, and finding kind (independent of wording). */
export function findingId(path: string, anchor: string, lens: string, kind: string): string {
  return createHash('sha256')
    .update(`${identityText(path)}\0${anchor}\0${lens}\0${kind}`)
    .digest('hex')
    .slice(0, 12);
}

/** Legacy 12-char fingerprint based on path, line, and title (fallback and dual-match for pre-id PR markers). */
export function legacyFindingFingerprint(finding: Finding): string {
  return createHash('sha256')
    .update(`${identityText(finding.path)}\0${finding.line}\0${identityText(finding.title)}`)
    .digest('hex')
    .slice(0, 12);
}

/** Stable 12-char fingerprint identifying a finding for triage and inline PR comment deduplication. */
export function findingFingerprint(finding: Finding): string {
  if (finding.id && ID_RE.test(finding.id)) return finding.id.toLowerCase();
  return legacyFindingFingerprint(finding);
}

/** Hidden HTML marker embedded in each inline PR review comment so re-runs skip duplicates. */
export const inlineMarker = (finding: Finding): string => `<!-- secondlook:${findingFingerprint(finding)} -->`;

/** Untrusted finding rendered as a safe GitHub inline PR review comment body. */
export function toInlineBody(finding: Finding, options: CommentOptions = {}): string {
  const verbose = options.verbose ?? false;
  const priority = finding.priority === 'P2' ? 'P2' : `**${finding.priority}**`;
  const tag = finding.was ? ` (was ${finding.was})` : finding.check ? ' `[verified]`' : '';
  const typeTag = !counts(finding) && finding.type ? ` (${cell(finding.type)})` : '';
  const parts = [`${inlineMarker(finding)}\n${priority}${typeTag}${tag} **${cell(finding.title)}**`];
  const why = cell(findingDetail(finding));
  if (why) parts.push(why);
  if (finding.check && (finding.was || verbose)) parts.push(`_Second look:_ ${cell(finding.check)}`);
  return parts.join('\n\n');
}

function commentHeaderAndImpact(result: Result): string[] {
  const parts = [
    `## Confidence Score: ${result.score}/5\n<sub>Last reviewed commit: ${result.head}</sub>`,
    `${capital(reason(result))}. ${result.origin === undefined ? capital(covered(result)) : `Scored from ${cell(result.origin)}, not from a review by secondlook`}.`,
  ];
  if (result.impact) {
    const { impact } = result;
    const failed =
      impact.error === undefined ? '' : ` From the diff alone: the model pass failed (${cell(impact.error)}).`;
    const items =
      impact.rubric && impact.rubric.length > 0
        ? [
            ...impact.reasons
              .filter((each) => each.from === 'signals')
              .map((each) => `- ${cell(each.signal)}: ${cell(each.detail)}`),
            ...impact.rubric.map((entry) => {
              const label = entry.verdict > 1 ? `**${cell(entry.label)}**` : cell(entry.label);
              const detail = cell(entry.why);
              return `- ${cell(entry.category)} (${label})${detail ? `: ${detail}` : ''}`;
            }),
          ]
        : impact.reasons.map((each) => `- ${cell(each.signal)}: ${cell(each.detail)}`);
    // What is at stake if the change is wrong. It is separate from the score and never changes it.
    parts.push([`**Impact: ${impact.level}/5 (${impact.band}).**${failed}`, ...items].join('\n'));
  }
  return parts;
}

function findingsTable(findings: readonly Finding[], verbose: boolean): string {
  const rows = ordered(findings).map((finding) => {
    const priority = finding.priority === 'P2' ? 'P2' : `**${finding.priority}**`;
    const tag = finding.was ? ` (was ${finding.was})` : finding.check ? ' `[verified]`' : '';
    const check = finding.check && (finding.was || verbose) ? `<br>Second look: ${cell(finding.check)}` : '';
    return `| ${priority} | ${cell(finding.path)}:${finding.line} | **${cell(finding.title)}**${tag}<br>${cell(findingDetail(finding))}${check} |`;
  });
  return ['| | Where | Finding |', '| --- | --- | --- |', ...rows].join('\n');
}

function commentFooter(result: Result, notes: readonly Finding[]): string[] {
  const parts: string[] = [];
  if (notes.length > 0) {
    const items = ordered(notes).map(
      (note) =>
        `- ${cell(note.type ?? '')}: ${cell(note.path)}:${note.line} **${cell(note.title)}**<br>${cell(findingDetail(note))}`,
    );
    parts.push(
      `<details><summary>${plural(notes.length, 'note')} ${NOTES}</summary>\n\n${items.join('\n')}\n\n</details>`,
    );
  }
  if (result.coverage.failed.length > 0) {
    parts.push(
      result.coverage.failed.map((failed) => `Session "${cell(failed.lens)}" failed: ${cell(failed.error)}`).join('\n'),
    );
  }
  if (result.dropped.length > 0) {
    const items = result.dropped.map(
      ({ finding, reason: why }) => `- ${cell(finding.path)}:${finding.line} ${cell(finding.title)}: ${cell(why)}`,
    );
    parts.push(
      `<details><summary>${plural(result.dropped.length, 'finding')} set aside</summary>\n\n${items.join('\n')}\n\n</details>`,
    );
  }
  if (result.scope) parts.push(`<sub>${cell(scopeLine(result))}</sub>`);
  if (result.sources.length > 0 || result.scope) {
    // User configuration and private preference identifiers are not part of a published summary.
    const { preferences: _preferences, preferencesDisabled: _disabled, ...publicResult } = result;
    const rules = cell(capital(ruleLine(publicResult)));
    const sources = result.sources
      .slice(0, 5)
      .map((p) => cell(p.slice(0, 80)))
      .join(', ');
    parts.push(
      `<sub>${rules.length <= 4096 ? rules : `Rules from: ${sources || 'built-in checks'} · ${result.ignored?.length ?? 0} ignored paths · full list in local report`}</sub>`,
    );
  }
  return parts;
}

/**
 * A Result as a pull request comment. The first line is `Confidence Score: N/5` and the second names the commit,
 * the two things tools that read Greptile's summary comment look for. Both come before any model-written text,
 * so a finding can't pose as either.
 */
export function toComment(result: Result, options: CommentOptions = {}): string {
  const verbose = options.verbose ?? false;
  const findings = result.findings.filter((finding) => finding.preference === undefined);
  const dropped = result.dropped.filter(
    ({ finding, reason }) =>
      finding.preference === undefined &&
      reason !== LATE &&
      !reason.startsWith(RESOLVED) &&
      !reason.startsWith(MINOR) &&
      !reason.startsWith(REJECTED),
  );
  const parts = commentHeaderAndImpact({ ...result, findings });
  const counted = findings.filter(counts);
  const notes = findings.filter((finding) => !counts(finding));
  if (counted.length === 0) parts.push('No findings.');
  else parts.push(findingsTable(counted, verbose));
  parts.push(...commentFooter({ ...result, dropped }, notes));
  return parts.join('\n\n');
}

/**
 * Summary body for a GitHub PR review when attachable findings are posted as inline comments.
 * Only findings that could not attach to a diff hunk appear in the fallback table.
 */
export function toReviewSummary(
  result: Result,
  inlinePosted: number,
  skippedDuplicates: number,
  fallback: readonly Finding[],
  options: CommentOptions & { includePreferences?: boolean } = {},
): string {
  const verbose = options.verbose ?? false;
  const parts = commentHeaderAndImpact(result);
  const notes: string[] = [];
  if (inlinePosted > 0) notes.push(`Posted ${plural(inlinePosted, 'inline comment')}.`);
  if (skippedDuplicates > 0) notes.push(`Skipped ${plural(skippedDuplicates, 'already-open thread')}.`);
  if (notes.length > 0) parts.push(notes.join(' '));
  const visible = options.includePreferences
    ? fallback
    : fallback.filter((finding) => finding.preference === undefined);
  const fallbackCounted = visible.filter(counts);
  const fallbackNotes = visible.filter((finding) => !counts(finding));
  if (fallbackCounted.length > 0) parts.push(findingsTable(fallbackCounted, verbose));
  else if (inlinePosted === 0 && skippedDuplicates === 0 && fallbackNotes.length === 0) parts.push('No findings.');
  // An inline selection is not approval to publish other, discarded reports.
  parts.push(...commentFooter({ ...result, dropped: [] }, fallbackNotes));
  return parts.join('\n\n');
}
