import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FetchLike } from './github-sync.ts';
import { extractInlineMarkers, findingFingerprint, inlineMarker as dadInlineMarker } from './hash.ts';
import { inDiffHunk, parseDiff as parseCoreDiff } from './review-engine/diff.ts';
import { legacyFindingFingerprint, toComment } from './review-engine/format.ts';
import { fromThreads, THREADS_QUERY } from './review-engine/threads.ts';
import type { Finding, Result as ReviewCoreResult } from './review-engine/types.ts';
import type { StoryDocument } from './types.ts';

const GITHUB_API = 'https://api.github.com';

/** Sticky comment marker used by `dad` CI Actions to update a single bot-authored summary comment. */
export const DAD_STICKY_MARKER = '<!-- dad-review -->';

export interface CiPrTarget {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

export interface PostInlineOutcome {
  readonly url: string;
  readonly posted: number;
  readonly skipped: number;
  readonly fallback: number;
}

/**
 * Format a GitHub PR summary comment in clean Markdown combining `dad`'s martini-glass TL;DR
 * with `secondlook`'s exact `## Confidence Score: X/5` format (so CI score guards match cleanly).
 */
export function formatPrCommentMarkdown(
  result: ReviewCoreResult,
  story?: StoryDocument | null,
  options: { readonly verbose?: boolean } = {},
): string {
  const baseComment = toComment(result, { verbose: Boolean(options.verbose) }).trim();
  if (!story || !story.tldr.trim()) {
    return `${baseComment}\n`;
  }

  const lines = baseComment.split('\n');
  const heading = lines[0] ?? `## Confidence Score: ${result.score}/5`;
  const rest = lines.slice(1).join('\n').trim();
  const chapterBullets = story.chapters
    .filter((ch) => !ch.suppress)
    .slice(0, 6)
    .map((ch) => `- **${ch.title}** (${ch.risk}): ${ch.brief}`);

  const sections = [
    heading,
    '',
    `> **TL;DR (${story.verdict.toUpperCase()}):** ${story.tldr}`,
    ...(chapterBullets.length > 0
      ? ['', '<details><summary>PR Walkthrough</summary>', '', ...chapterBullets, '', '</details>']
      : []),
    ...(rest ? ['', rest] : []),
  ];
  return `${sections.join('\n')}\n`;
}

export async function loadPriorCoreResult(statePath: string): Promise<ReviewCoreResult | undefined> {
  try {
    const raw = await readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ReviewCoreResult>;
    if (parsed.version === 1 && typeof parsed.head === 'string' && Array.isArray(parsed.findings)) {
      return parsed as ReviewCoreResult;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function saveCoreResultAtomic(statePath: string, result: ReviewCoreResult): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  await rename(tmp, statePath);
}

const OPEN_THREAD_MARKERS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved
          comments(first: 5) {
            nodes { body }
          }
        }
      }
    }
  }
}
`;

async function fetchOpenFindingMarkers(opts: {
  readonly token: string;
  readonly pr: CiPrTarget;
  readonly fetch: FetchLike;
  readonly apiBase: string;
}): Promise<Set<string>> {
  const markers = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const res = await opts.fetch(`${opts.apiBase}/graphql`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'dad-cli',
      },
      body: JSON.stringify({
        query: OPEN_THREAD_MARKERS_QUERY,
        variables: { owner: opts.pr.owner, name: opts.pr.repo, number: opts.pr.number, cursor },
      }),
    });
    if (!res.ok) {
      throw new Error(`Could not inspect existing PR review threads (HTTP ${res.status}); refusing to post.`);
    }
    const json = (await res.json()) as {
      readonly errors?: readonly { readonly message?: string }[];
      readonly data?: {
        readonly repository?: {
          readonly pullRequest?: {
            readonly reviewThreads?: {
              readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
              readonly nodes?: readonly {
                readonly isResolved?: boolean;
                readonly comments?: { readonly nodes?: readonly { readonly body?: string }[] };
              }[];
            };
          };
        };
      };
    };
    if (Array.isArray(json.errors) && json.errors.length > 0) {
      throw new Error(`GraphQL error checking existing PR threads: ${json.errors[0]?.message ?? 'unknown'}`);
    }
    const threads = json.data?.repository?.pullRequest?.reviewThreads;
    if (!threads || !Array.isArray(threads.nodes)) {
      throw new Error('Incomplete GraphQL response while checking existing PR threads; refusing to post.');
    }
    for (const thread of threads.nodes) {
      if (thread.isResolved) continue;
      for (const c of thread.comments?.nodes ?? []) {
        if (typeof c.body !== 'string') continue;
        for (const fp of extractInlineMarkers(c.body)) markers.add(fp);
      }
    }
    if (!threads.pageInfo?.hasNextPage) break;
    if (!threads.pageInfo.endCursor || page === 9) {
      throw new Error('PR has too many review threads to verify deduplication safely; refusing to post.');
    }
    cursor = threads.pageInfo.endCursor;
  }
  return markers;
}

function formatInlineFindingBody(finding: Finding, fp: string): string {
  return [
    dadInlineMarker(fp),
    `**${finding.priority}** · **${finding.title}**`,
    '',
    finding.why,
    ...(finding.fix ? ['', `Suggested fix: ${finding.fix}`] : []),
    ...(finding.check ? ['', `<sub>Second look: ${finding.check}</sub>`] : []),
  ].join('\n');
}

/**
 * Post a deduplicated GitHub PR review (`event: "COMMENT"`) with inline hunk comments for findings
 * inside the diff, skipping findings already present in unresolved `dad` or `secondlook` threads,
 * and folding out-of-hunk findings into the review summary body.
 */
export async function postInlineFromState(options: {
  readonly token: string;
  readonly pr: CiPrTarget;
  readonly result: ReviewCoreResult;
  readonly rawDiff: string;
  readonly story?: StoryDocument | null;
  readonly fetch?: FetchLike;
  readonly apiBase?: string;
}): Promise<PostInlineOutcome> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const apiBase = options.apiBase ?? GITHUB_API;
  const byPath = new Map(parseCoreDiff(options.rawDiff).map((f) => [f.path, f]));
  const selected = options.result.findings.filter((f) => f.preference === undefined);
  const openMarkers =
    selected.length > 0
      ? await fetchOpenFindingMarkers({ token: options.token, pr: options.pr, fetch: fetchFn, apiBase })
      : new Set<string>();

  const comments: Array<{ path: string; line: number; side: 'RIGHT'; body: string }> = [];
  const fallback: Finding[] = [];
  let skipped = 0;

  for (const finding of selected) {
    const file = byPath.get(finding.path);
    const fp =
      finding.id ??
      findingFingerprint({
        path: finding.path,
        title: finding.title,
        type: finding.type ?? 'logic',
        lens: finding.lens,
      });
    const legacyFp = legacyFindingFingerprint(finding);

    if (file && inDiffHunk(file, finding.line)) {
      if (openMarkers.has(fp) || openMarkers.has(legacyFp)) {
        skipped += 1;
        continue;
      }
      openMarkers.add(fp);
      comments.push({
        path: finding.path,
        line: finding.line,
        side: 'RIGHT',
        body: formatInlineFindingBody(finding, fp),
      });
    } else {
      fallback.push(finding);
    }
  }

  const summaryParts = [
    `## Confidence Score: ${options.result.score}/5`,
    ...(options.story?.tldr ? ['', `> **TL;DR (${options.story.verdict.toUpperCase()}):** ${options.story.tldr}`] : []),
    '',
    `Posted ${comments.length} inline comment(s)${skipped > 0 ? `, skipped ${skipped} already-open duplicate(s)` : ''}${fallback.length > 0 ? `, ${fallback.length} finding(s) outside diff hunks listed below` : ''}.`,
  ];
  if (fallback.length > 0) {
    summaryParts.push('');
    for (const f of fallback) {
      summaryParts.push(`- **${f.priority}** \`${f.path}:${f.line}\` **${f.title}**: ${f.why}`);
    }
  }
  summaryParts.push('', `<sub>Last reviewed commit: ${options.result.head}</sub>`);

  const payload: Record<string, unknown> = {
    commit_id: options.result.head,
    event: 'COMMENT',
    body: summaryParts.join('\n'),
  };
  if (comments.length > 0) payload['comments'] = comments;

  const res = await fetchFn(
    `${apiBase}/repos/${options.pr.owner}/${options.pr.repo}/pulls/${options.pr.number}/reviews`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'dad-cli',
      },
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub review post failed (HTTP ${res.status}): ${text.slice(0, 240)}`);
  }
  const data = (await res.json()) as { readonly html_url?: string };
  return {
    url: data.html_url ?? `https://github.com/${options.pr.owner}/${options.pr.repo}/pull/${options.pr.number}`,
    posted: comments.length,
    skipped,
    fallback: fallback.length,
  };
}

/** Score open CodeRabbit review threads on a PR with zero LLM calls via absorbed `fromThreads()`. */
export async function scoreCodeRabbitThreads(options: {
  readonly token: string;
  readonly pr: CiPrTarget;
  readonly fetch?: FetchLike;
  readonly apiBase?: string;
}): Promise<ReviewCoreResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const apiBase = options.apiBase ?? GITHUB_API;
  const res = await fetchFn(`${apiBase}/graphql`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${options.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'dad-cli',
    },
    body: JSON.stringify({
      query: THREADS_QUERY,
      variables: { owner: options.pr.owner, name: options.pr.repo, number: options.pr.number },
    }),
  });
  if (!res.ok) {
    throw new Error(`GitHub GraphQL error fetching PR threads (HTTP ${res.status})`);
  }
  const json = (await res.json()) as {
    readonly errors?: readonly { readonly message?: string }[];
  };
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    throw new Error(`GraphQL error: ${json.errors[0]?.message ?? 'unknown'}`);
  }
  return fromThreads(json);
}
