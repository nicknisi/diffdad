import { score } from './score.ts';
import type { Finding, Result } from './types.ts';

// shortcut: CodeRabbit only. Its check run is how this knows the head commit was reviewed, so another bot needs its own way to tell.
const BOT = 'coderabbitai';
const CHECK = 'CodeRabbit';

/** One call for everything the score rests on: the open threads, and whether the bot finished reviewing the head commit. */
export const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      headRefOid
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { isResolved path line originalLine comments(first: 1) { nodes { author { login } body url } } }
      }
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { ... on CheckRun { name status conclusion title } } } } } } }
    }
  }
}`;

interface Thread {
  isResolved?: boolean;
  path?: string;
  line?: number | null;
  originalLine?: number | null;
  comments?: { nodes?: { author?: { login?: string } | null; body?: string; url?: string }[] };
}

interface PullRequest {
  headRefOid?: string;
  reviewThreads?: { pageInfo?: { hasNextPage?: boolean }; nodes?: Thread[] };
  commits?: {
    nodes?: {
      commit?: {
        statusCheckRollup?: {
          contexts?: {
            nodes?: { name?: string; status?: string; conclusion?: string | null; title?: string | null }[];
          };
        } | null;
      };
    }[];
  };
}

const PRIORITY = { critical: 'P0', major: 'P1', minor: 'P2', trivial: 'P2', info: 'P2' } as const;
const SEVERITIES = ['critical', 'major', 'minor', 'trivial', 'info'] as const;

/** A thread's first comment as a finding. CodeRabbit opens with a line that names the severity, then a line in bold that says what is wrong. */
function findingOf(thread: Thread): Finding {
  const first = thread.comments?.nodes?.[0];
  const lines = (first?.body ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  // Not \b: an older layout wraps the word in underscores, which count as word characters.
  const named = /(?<![a-z])(critical|major|minor|trivial|info)(?![a-z])/i.exec(lines[0] ?? '')?.[1]?.toLowerCase();
  const severity = SEVERITIES.find((each) => each === named);
  const title = (lines.slice(1).find((line) => /^\*\*.+\*\*$/.test(line)) ?? lines[1] ?? '(untitled)').replace(
    /\*\*/g,
    '',
  );
  return {
    // An open thread whose severity can't be read counts as blocking: guessing low would be how a 5 gets through.
    priority: severity === undefined ? 'P1' : PRIORITY[severity],
    // Trivial and info threads are notes. They are listed and do not change the score.
    type: severity === 'trivial' || severity === 'info' ? 'style' : 'logic',
    path: thread.path ?? '',
    line: thread.line ?? thread.originalLine ?? 1,
    title,
    why: `${severity === undefined ? 'Severity not recognized, so counted as blocking. ' : ''}${first?.url ?? ''}`,
    lens: 'coderabbit',
  };
}

/**
 * A result scored from the review threads CodeRabbit has open on a pull request, with the same score table as a review of our own.
 * It throws instead of scoring when CodeRabbit has not finished reviewing the head commit: no open threads on a commit
 * nobody looked at would otherwise read as a 5.
 */
export function fromThreads(response: unknown): Result {
  // SAFETY: the shape of GitHub's answer to THREADS_QUERY. Every field is read as optional.
  const pr = (response as { data?: { repository?: { pullRequest?: PullRequest | null } | null } }).data?.repository
    ?.pullRequest;
  const head = pr?.headRefOid;
  if (!pr || !head) throw new Error('GitHub returned no such pull request');
  const checks = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  const check = checks.find((each) => each.name === CHECK);
  const at = head.slice(0, 12);
  if (!check) throw new Error(`no score: ${CHECK} has not looked at ${at} (it has no check on that commit)`);
  if (check.status !== 'COMPLETED' || check.conclusion !== 'SUCCESS') {
    const said = check.status !== 'COMPLETED' ? 'still running' : (check.title ?? check.conclusion ?? 'not successful');
    throw new Error(`no score: ${CHECK} has not reviewed ${at} (its check says "${said}")`);
  }
  // shortcut: one page of threads. Refused rather than scored from part of them, page through if a pull request gets there.
  if (pr.reviewThreads?.pageInfo?.hasNextPage) throw new Error('no score: more than 100 review threads');

  const all = (pr.reviewThreads?.nodes ?? []).filter((thread) => thread.comments?.nodes?.[0]?.author?.login === BOT);
  const open = all.filter((thread) => !thread.isResolved);
  const findings = open.map(findingOf);
  const coverage = { files: 0, reviewed: 0, cached: 0, failed: [] };
  return {
    version: 1,
    head,
    score: score(findings, coverage),
    findings,
    dropped: [],
    coverage,
    files: [],
    tools: [],
    origin: `${open.length} open ${CHECK} ${open.length === 1 ? 'thread' : 'threads'} (${all.length - open.length} resolved)`,
    sources: [],
    usage: { ms: 0, runs: 0, tokens: 0, usd: 0 },
  };
}
