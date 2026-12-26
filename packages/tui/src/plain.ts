import { createStyleKit, DAD_COPY, dadFaceInline } from './brand.ts';
import { normalizePath } from './hash.ts';
import { chapterCollapseState, computeUncoveredHunks, findingsForChapter, threadsForChapter } from './reanchor.ts';
import { sanitizeOneLine, wrapPlain } from './sanitize.ts';
import type {
  AccentId,
  ActiveTab,
  DiffFile,
  InlineThread,
  LocalReviewState,
  PrSnapshot,
  RecapDocument,
  ReviewResult,
  ReviewRound,
  StoryDocument,
  TraceSessionSummary,
} from './types.ts';

export interface PlainRenderInput {
  readonly snapshot: PrSnapshot;
  readonly review: ReviewResult;
  readonly story: StoryDocument;
  readonly recap: RecapDocument | null;
  readonly traces: readonly TraceSessionSummary[];
  readonly threads: readonly InlineThread[];
  readonly round: ReviewRound;
  readonly localState: LocalReviewState;
  readonly color: boolean;
  readonly truecolor: boolean;
  readonly ascii: boolean;
  readonly accentId: AccentId;
  readonly width?: number;
  readonly section?: 'all' | ActiveTab;
}

/**
 * Deterministic non-TTY / `--plain` / `--no-color` formatter.
 * Guarantees zero ANSI escape sequences whenever `color` is false and
 * sanitizes all untrusted PR, comment, diff, and model strings.
 */
export function formatPlainReview(input: PlainRenderInput): string {
  const {
    snapshot,
    review,
    story,
    recap,
    traces,
    threads,
    round,
    localState,
    color,
    truecolor,
    ascii,
    accentId,
    width = 96,
    section = 'all',
  } = input;

  const s = createStyleKit({ color, truecolor, ascii, accentId });
  const lines: string[] = [];
  const openBlockers = review.findings.filter(
    (f) =>
      (localState.findingTriage[f.fingerprint] ?? 'open') === 'open' && (f.priority === 'P0' || f.priority === 'P1'),
  ).length;
  const face = dadFaceInline(openBlockers > 0 ? 'blocker' : 'calm', ascii);

  const prRef = `${sanitizeOneLine(snapshot.pr.owner)}/${sanitizeOneLine(snapshot.pr.repo)}#${snapshot.pr.number}`;
  lines.push(
    `${s.accentBold(`${face} dad`)}  ${s.bold(prRef)}  ${sanitizeOneLine(snapshot.pr.title)} [${snapshot.pr.headSha.slice(0, 7)}]`,
  );
  lines.push(s.dim(DAD_COPY.tagline));
  lines.push('');

  const includeOverview = section === 'all' || section === 'overview';
  const includeFindings = section === 'all' || section === 'findings';
  const includeRecap = section === 'all' || section === 'recap';

  const fileMap = new Map<string, DiffFile>(snapshot.files.map((f) => [normalizePath(f.file), f]));
  const reviewedSet = new Set(localState.reviewedChapterKeys);
  const manualOverrides = new Map<string, boolean>();
  const uncovered = computeUncoveredHunks(snapshot.files, story.chapters);

  if (includeOverview) {
    lines.push(s.bold('## Overview'));
    const effortText = review.effort ? `  |  Effort: ~${review.effort.minutes}m (${review.effort.level})` : '';
    lines.push(
      `Verdict: ${s.verdict(story.verdict, story.verdict.toUpperCase())}  |  Score: ${review.score}/5  |  Impact: ${review.impact.band} (${review.impact.level}/5)${effortText}`,
    );
    lines.push(
      `Round: ${round.state} (${round.unresolvedThreads} unresolved${round.carriedOverThreads > 0 ? `, ${round.carriedOverThreads} carried over` : ''})`,
    );
    const checksSummary = snapshot.checks.map((c) => `${c.name}:${c.conclusion ?? c.status}`).join(', ');
    lines.push(`Checks: ${sanitizeOneLine(checksSummary || 'none')}`);
    lines.push('');
    for (const l of wrapPlain(`TL;DR: ${story.tldr}`, width)) {
      lines.push(l);
    }
    if (story.droppedRefs.length > 0) {
      lines.push(s.warn(DAD_COPY.errorDroppedRefs(story.droppedRefs.length)));
    }
    lines.push('');

    lines.push(s.bold(`## Chapters (${story.chapters.length})`));
    story.chapters.forEach((chapter, idx) => {
      const reviewed = reviewedSet.has(chapter.key) ? '[x]' : '[ ]';
      const collapse = chapterCollapseState(chapter, snapshot.files, review.findings, localState, manualOverrides);
      const statusSuffix = collapse.escalated
        ? ` [ESCALATED: ${collapse.openBlockers} open blocker]`
        : collapse.collapsed
          ? ' [collapsed: mechanical]'
          : '';
      lines.push(
        `${idx + 1}. ${reviewed} [${chapter.risk.toUpperCase()}] ${sanitizeOneLine(chapter.title)}${statusSuffix}`,
      );
      for (const bl of wrapPlain(chapter.brief, width - 3)) {
        lines.push(`   ${bl}`);
      }
      if (!collapse.collapsed) {
        for (const ref of chapter.hunks) {
          const hunk = fileMap.get(normalizePath(ref.file))?.hunks[ref.hunkIndex];
          lines.push(`   - ${sanitizeOneLine(ref.file)} ${hunk ? hunk.header : '(missing)'}`);
          if (ref.note) lines.push(`     Note: ${sanitizeOneLine(ref.note)}`);
        }
        const chFindings = findingsForChapter(chapter, snapshot.files, review.findings);
        for (const f of chFindings) {
          const st = localState.findingTriage[f.fingerprint] ?? 'open';
          lines.push(
            `     Finding [${f.priority}][${st}] ${sanitizeOneLine(f.path)}:${f.line ?? '?'} ${sanitizeOneLine(f.title)}`,
          );
        }
        const chThreads = threadsForChapter(chapter, snapshot.files, threads);
        for (const t of chThreads) {
          lines.push(
            `     Thread #${t.rootId} (${t.isResolved ? 'resolved' : 'unresolved'}) ${sanitizeOneLine(t.path)}:${t.line ?? '?'}`,
          );
          for (const c of t.comments) {
            lines.push(`       @${sanitizeOneLine(c.author)}: ${sanitizeOneLine(c.body)}`);
          }
        }
      }
    });

    if (uncovered.length > 0) {
      lines.push('');
      lines.push(
        s.warn(`## Not in the story (${uncovered.length} uncovered hunk${uncovered.length === 1 ? '' : 's'})`),
      );
      for (const item of uncovered) {
        lines.push(`- ${sanitizeOneLine(item.file)} ${item.hunk.header}`);
      }
    }
    lines.push('');
  }

  if (includeFindings) {
    lines.push(s.bold(`## Verified Findings (${review.findings.length})`));
    if (review.findings.length === 0) {
      lines.push(DAD_COPY.noFindings);
    } else {
      for (const f of review.findings) {
        const st = localState.findingTriage[f.fingerprint] ?? 'open';
        const loc =
          f.line !== undefined ? `${sanitizeOneLine(f.path)}:${f.line}` : `${sanitizeOneLine(f.path)} [unanchored]`;
        lines.push(`- [${f.priority}] [${st}] ${loc} - ${sanitizeOneLine(f.title)} (#${f.fingerprint.slice(0, 6)})`);
        for (const wl of wrapPlain(f.why, width - 4)) lines.push(`    ${wl}`);
        if (f.fix) {
          for (const fl of wrapPlain(`Fix: ${f.fix}`, width - 4)) lines.push(`    ${fl}`);
        }
      }
    }
    lines.push('');
  }

  if (includeRecap && recap) {
    lines.push(s.bold('## Recap'));
    for (const gl of wrapPlain(`Goal: ${recap.goal}`, width)) lines.push(gl);
    lines.push(`Done: ${recap.stateOfPlay.done.map(sanitizeOneLine).join('; ') || 'none'}`);
    lines.push(`WIP: ${recap.stateOfPlay.wip.map(sanitizeOneLine).join('; ') || 'none'}`);
    lines.push(`Not started: ${recap.stateOfPlay.notStarted.map(sanitizeOneLine).join('; ') || 'none'}`);
    for (const dec of recap.decisions) {
      lines.push(
        `- Decision [${dec.source.type}:${sanitizeOneLine(dec.source.ref)}]: ${sanitizeOneLine(dec.decision)}`,
      );
    }
    for (const blk of recap.blockers) {
      lines.push(`- Blocker [${blk.type}]: ${sanitizeOneLine(blk.issue)} (${sanitizeOneLine(blk.evidence)})`);
    }
    lines.push(`Mental model: ${sanitizeOneLine(recap.mentalModel.sketch)}`);
    for (const h of recap.howToHelp) {
      lines.push(`- How to help: ${sanitizeOneLine(h.suggestion)}`);
    }
    if (traces.length > 0) {
      lines.push('');
      lines.push(s.bold('## Verified Local Session Intent'));
      for (const sess of traces) {
        const verified = sess.userPrompts.filter((p) => p.verified);
        const withheld = sess.userPrompts.length - verified.length;
        lines.push(
          `- ${sess.agent} ${sanitizeOneLine(sess.sessionId)} (${verified.length} verified, ${withheld} withheld):`,
        );
        for (const prompt of verified) {
          lines.push(`    "${sanitizeOneLine(prompt.text)}"`);
        }
      }
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}
