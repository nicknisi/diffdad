import { counts } from './score.ts';
import type { Finding, Result } from './types.ts';

export const VERIFIED_DUPLICATE = 'verifier confirmed the same root cause as finding';
export const OVERLAP = 'overlapping evidence and suggested repair';

const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu));

function shared(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const word of a) if (b.has(word)) n++;
  return n;
}

// Require both a minimum of concrete detail and overlap in a fifth of the combined vocabulary.
function similar(a: Set<string>, b: Set<string>, minimum: number): boolean {
  const common = shared(a, b);
  return common >= minimum && common >= (a.size + b.size - common) / 5;
}

function compatible(a: Set<string>, b: Set<string>): boolean {
  return !a.size || !b.size || shared(a, b) > 0;
}

// A bare collection can describe an indexed use, but two indexed uses must agree on the property.
function compatibleSymbols(a: Set<string>, b: Set<string>): boolean {
  const matches = (symbols: Set<string>, other: Set<string>) =>
    [...symbols].some((s) => other.has(s.split('[')[0]!) || other.has(s.replaceAll('[]', '')));
  return compatible(a, b) || matches(a, b) || matches(b, a);
}

function evidence(f: Finding) {
  return {
    finding: f,
    title: words(f.title),
    why: words(f.why),
    fix: words(f.fix ?? ''),
    repairs: new Set((f.fix ?? '').match(/`[^`\n]{16,}`/g)),
    symbols: new Set(
      Array.from(`${f.title} ${f.why} ${f.fix}`.matchAll(/`([\w.]+(?:\[\d+\][\w.]*)*)`/g), (m) =>
        m[1]!.replace(/\[\d+\]/g, '[]'),
      ),
    ),
    numbers: new Set(`${f.title} ${f.fix}`.match(/\b\d+\b/g)),
  };
}

/** Input is strongest first. Never suppress a blocker or use an omitted report to bridge two different causes. */
export function foldOverlaps(sorted: Finding[], dropped: Result['dropped']): Finding[] {
  const byFile = new Map<string, ReturnType<typeof evidence>[]>();
  return sorted.filter((finding) => {
    if (
      !counts(finding) ||
      typeof finding.fix !== 'string' ||
      !finding.fix.trim() ||
      typeof finding.why !== 'string' ||
      typeof finding.title !== 'string'
    )
      return true;
    const item = evidence(finding);
    const peers = byFile.get(finding.path) ?? [];
    if (
      finding.priority === 'P2' &&
      !finding.was &&
      peers.some(
        (other) =>
          other.finding.lens !== finding.lens &&
          Math.abs(other.finding.line - finding.line) <= 4 &&
          compatibleSymbols(item.symbols, other.symbols) &&
          compatible(item.numbers, other.numbers) &&
          shared(item.title, other.title) >= 2 &&
          ((similar(item.why, other.why, 6) && similar(item.fix, other.fix, 4)) ||
            (other.finding.line === finding.line &&
              shared(item.repairs, other.repairs) > 0 &&
              shared(item.why, other.why) >= 4)),
      )
    ) {
      dropped.push({ finding, reason: OVERLAP });
      return false;
    }
    peers.push(item);
    byFile.set(finding.path, peers);
    return true;
  });
}
