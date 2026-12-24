import type { Coverage, Finding, Score } from './types.ts';

/** True for a finding that can lower the score. Syntax and style notes are shown to the author but never hold a change. */
export const counts = (finding: Pick<Finding, 'type'>): boolean => (finding.type ?? 'logic') === 'logic';

export function priorityCounts(findings: readonly Pick<Finding, 'priority' | 'type'>[]) {
  const totals = { P0: 0, P1: 0, P2: 0 };
  for (const f of findings) if (counts(f)) totals[f.priority]++;
  return totals;
}

/**
 * The 1-5 score, computed from the findings that count and passed the second look. No model picks this number.
 * 5: no findings. 4: only P2, or one P1. Each P1 after that takes one more point, and a P0 counts as two.
 * This is the table Greptile's scores follow: it gives the same score on 95% of 1,663 first reviews of real pull requests.
 * A review that didn't cover every file, or had a session fail, never scores above 3.
 */
export function score(findings: readonly Pick<Finding, 'priority' | 'type'>[], coverage: Coverage): Score {
  const { P0, P1, P2 } = priorityCounts(findings);
  const blocking = P0 * 2 + P1;
  const earned = (blocking > 0 ? Math.max(1, 5 - blocking) : P2 > 0 ? 4 : 5) as Score;
  const complete = coverage.failed.length === 0 && coverage.reviewed + coverage.cached >= coverage.files;
  return complete || earned <= 3 ? earned : 3;
}
