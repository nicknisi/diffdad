import { defaultCacheDir, FakeGitHubSyncAdapter, type GitHubSyncAdapter } from './adapters.ts';
import { createModelHost, parseBackend } from './backends.ts';
import { dadFaceInline } from './brand.ts';
import { ReviewDiskCache } from './cache.ts';
import { parsePrRef } from './diff-parser.ts';
import {
  DEFAULT_THINKING_CACHE_KEY,
  HeuristicReviewEngine,
  HeuristicStoryEngine,
  LiveRecapEngine,
  LiveReviewEngine,
  LiveStoryEngine,
  withDiskCache,
} from './engines.ts';
import { buildDemoFixture, createDemoEngines } from './fixture.ts';
import { GhGitHubSyncAdapter, inferRepoFromGit, LocalGitSyncAdapter, resolveGitHubToken } from './github-sync.ts';
import { formatPlainReview } from './plain.ts';
import { buildInlineThreads, deriveReviewRound } from './review-round.ts';
import { sanitizeTerminalText } from './sanitize.ts';
import type { ActiveTab } from './types.ts';

/**
 * Minimal structural Pi Extension API surface (duck-typed so `packages/tui` keeps zero
 * third-party runtime dependencies and passes strict Node >= 22 pure-ESM boundary tests).
 */
export interface PiCommandContext {
  readonly cwd?: string;
  readonly ui?: {
    notify(message: string, level?: 'info' | 'warning' | 'error'): void;
    setStatus?(key: string, text: string | undefined): void;
  };
}

export interface PiExtensionAPI {
  registerCommand(
    name: string,
    spec: {
      readonly description: string;
      handler(args: string, ctx: PiCommandContext): Promise<void> | void;
    },
  ): void;
  registerTool?(spec: {
    readonly name: string;
    readonly label: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: PiCommandContext,
    ): Promise<{
      readonly content: readonly { readonly type: 'text'; readonly text: string }[];
      readonly details?: Record<string, unknown>;
    }>;
  }): void;
}

async function runPiReviewCommand(rawArgs: string, section: 'all' | ActiveTab, ctx: PiCommandContext): Promise<string> {
  const cwd = ctx.cwd ?? process.cwd();
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  const noAi = tokens.includes('--no-ai');
  const isDemo = tokens[0] === 'demo';
  const refArg = tokens.find((t) => !t.startsWith('--') && t !== 'demo' && t !== 'local');
  const backendFlagIdx = tokens.indexOf('--backend');
  const backendChoice =
    backendFlagIdx >= 0 && tokens[backendFlagIdx + 1] ? (parseBackend(tokens[backendFlagIdx + 1]) ?? 'auto') : 'auto';

  if (isDemo) {
    const bundle = buildDemoFixture();
    const gh = new FakeGitHubSyncAdapter(bundle.snapshot);
    const engines = createDemoEngines(bundle);
    const snapshot = await gh.fetchSnapshot();
    const review = await engines.reviewEngine.runReview(snapshot);
    const story = await engines.storyEngine.generateStory(snapshot, review);
    const { recap, traces } = await engines.recapEngine.generateRecap(snapshot);
    const threads = buildInlineThreads({
      comments: snapshot.comments,
      prAuthor: snapshot.pr.author,
      resolutionByCommentId: snapshot.resolutionByCommentId,
      headSha: snapshot.pr.headSha,
      lastNarratedSha: story.narratedSha,
      commits: snapshot.commits,
    });
    const round = deriveReviewRound({
      headSha: snapshot.pr.headSha,
      lastNarratedSha: story.narratedSha,
      comments: snapshot.comments,
      reviews: snapshot.reviews,
      commits: snapshot.commits,
      prAuthor: snapshot.pr.author,
      resolutionByCommentId: snapshot.resolutionByCommentId,
    });
    return sanitizeTerminalText(
      formatPlainReview({
        snapshot,
        review,
        story,
        recap,
        traces,
        threads,
        round,
        localState: { findingTriage: {}, reviewedChapterKeys: [], stagedDrafts: [] },
        color: false,
        truecolor: false,
        ascii: false,
        accentId: 'dadcore',
        section,
      }),
    );
  }

  let github: GitHubSyncAdapter;
  if (refArg) {
    const defaultRepo = await inferRepoFromGit(cwd);
    const pr = parsePrRef(refArg, defaultRepo);
    if (!pr) {
      throw new Error(`Could not parse PR reference "${refArg}". Use owner/repo#123 or a GitHub PR URL.`);
    }
    const token = await resolveGitHubToken();
    github = new GhGitHubSyncAdapter({ token, owner: pr.owner, repo: pr.repo, number: pr.number });
  } else {
    github = new LocalGitSyncAdapter({ cwd });
  }

  let host = null;
  if (!noAi) {
    try {
      host = createModelHost({ backend: backendChoice });
    } catch {
      host = null;
    }
  }
  const cache = new ReviewDiskCache(defaultCacheDir());
  const rawEngines = {
    reviewEngine: host ? new LiveReviewEngine({ backend: host.backend, cwd, github }) : new HeuristicReviewEngine(),
    storyEngine: host ? new LiveStoryEngine({ host, cwd }) : new HeuristicStoryEngine(),
    recapEngine: new LiveRecapEngine({ host, github, cwd }),
  };
  const engines = host
    ? withDiskCache({
        cache,
        modelKey: `${host.backend}:${host.model ?? 'default'}:${host.thinking?.trim() || DEFAULT_THINKING_CACHE_KEY}`,
        ...rawEngines,
      })
    : rawEngines;

  const snapshot = await github.fetchSnapshot();
  const review = await engines.reviewEngine.runReview(snapshot);
  const story = await engines.storyEngine.generateStory(snapshot, review);
  const { recap, traces } = await engines.recapEngine.generateRecap(snapshot);
  const threads = buildInlineThreads({
    comments: snapshot.comments,
    prAuthor: snapshot.pr.author,
    resolutionByCommentId: snapshot.resolutionByCommentId,
    headSha: snapshot.pr.headSha,
    lastNarratedSha: story.narratedSha,
    commits: snapshot.commits,
  });
  const round = deriveReviewRound({
    headSha: snapshot.pr.headSha,
    lastNarratedSha: story.narratedSha,
    comments: snapshot.comments,
    reviews: snapshot.reviews,
    commits: snapshot.commits,
    prAuthor: snapshot.pr.author,
    resolutionByCommentId: snapshot.resolutionByCommentId,
  });

  return sanitizeTerminalText(
    formatPlainReview({
      snapshot,
      review,
      story,
      recap,
      traces,
      threads,
      round,
      localState: { findingTriage: {}, reviewedChapterKeys: [], stagedDrafts: [] },
      color: false,
      truecolor: false,
      ascii: false,
      accentId: 'dadcore',
      section,
    }),
  );
}

/**
 * Pi coding agent extension entrypoint for `dad`.
 * Registers `/dad`, `/review`, `/story`, `/recap`, and the `dad_review` tool.
 */
export function registerDadExtension(pi: PiExtensionAPI): void {
  const register = (name: string, description: string, section: 'all' | ActiveTab): void => {
    pi.registerCommand(name, {
      description,
      async handler(args, ctx) {
        ctx.ui?.setStatus?.('dad', `${dadFaceInline('reading', false)} dad reviewing...`);
        try {
          const text = await runPiReviewCommand(args, section, ctx);
          ctx.ui?.notify(text, 'info');
        } catch (err) {
          ctx.ui?.notify(`dad: ${err instanceof Error ? err.message : String(err)}`, 'error');
        } finally {
          ctx.ui?.setStatus?.('dad', undefined);
        }
      },
    });
  };

  register('dad', 'Run combined dad PR story, verified findings, and recap (local branch, PR ref, or demo)', 'all');
  register('review', 'Run dad verified findings review on current branch or PR', 'findings');
  register('story', 'Run dad martini-glass semantic story overview on current branch or PR', 'overview');
  register('recap', 'Run dad PR recap and verified local session intent', 'recap');

  pi.registerTool?.({
    name: 'dad_review',
    label: 'dad PR review',
    description:
      'Run host-free dad code review (verified findings, martini-glass story chapters, and PR recap) on the current git branch, a GitHub PR ref, or the offline demo fixture.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Optional PR ref (owner/repo#123 or URL), "demo", or empty for local branch diff.',
        },
        section: {
          type: 'string',
          enum: ['all', 'overview', 'findings', 'recap'],
          description: 'Which section to render (default: all).',
        },
        noAi: {
          type: 'boolean',
          description: 'Skip model calls and return deterministic heuristic output ($0 spend).',
        },
      },
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const target = typeof params['target'] === 'string' ? params['target'] : '';
      const section =
        params['section'] === 'overview' || params['section'] === 'findings' || params['section'] === 'recap'
          ? params['section']
          : 'all';
      const args = [target, params['noAi'] ? '--no-ai' : ''].filter(Boolean).join(' ');
      const text = await runPiReviewCommand(args, section, ctx ?? {});
      return { content: [{ type: 'text', text }] };
    },
  });
}

export default registerDadExtension;
