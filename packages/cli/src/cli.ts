#!/usr/bin/env bun
import { CLI_USAGE, runCli as runTuiCli } from '@diffdad/tui/cli';
import { resolveGitHubToken } from './auth';
import { getConfigPath, LOCAL_CLIS, readConfig } from './config';
import { GitHubClient } from './github/client';
import { type ParsedPr, parsePrRef } from './github/pr-ref';
import { cacheNarrative, clearCache, computePromptMetaHash, getCachedNarrative } from './narrative/cache';
import { generateNarrative, resolveAiPath, resolveProviderKey, setCliOverride } from './narrative/engine';
import { reanchorNarrativeWithDrops } from './narrative/validator';
import { migrateLegacyData } from './paths';
import { getCachedRecap } from './recap/cache';
import { describeRepoContext, resolveRepoContext } from './repo/snapshot';
import { createServer, type ServerContext } from './server';
import { daemonStatus, DEFAULT_DAEMON_PORT, isDaemonAlive, startDaemon } from './daemon/daemon';

const a = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  purple: '\x1b[38;5;99m',
  green: '\x1b[38;5;78m',
  red: '\x1b[38;5;204m',
  yellow: '\x1b[38;5;221m',
  cyan: '\x1b[38;5;117m',
  gray: '\x1b[38;5;243m',
  white: '\x1b[97m',
};

const DAD_JOKES = [
  "I'm not mad, just diff-appointed.",
  'Why do programmers prefer dark mode? Because light attracts bugs.',
  "What did the merge conflict say? 'We need to resolve our differences.'",
  "I'd tell you a Git joke, but I'm afraid you'd rebase it.",
  'Why did the developer go broke? Because he used up all his cache.',
  'I reviewed your code. It was a-parent-ly good.',
  'Measure twice, merge once.',
  "This PR? Son, I'm proud of you.",
  'I used to hate rebasing. Then it grew on me.',
  'What do you call a pull request from your kid? A chip off the old block.',
  'Your code is like my lawn — time to review it.',
  "I'm reading this diff so you don't have to. You're welcome.",
  'A clean diff is a happy diff.',
  "Don't worry about that force push, champ. We all make mistakes.",
  'Back in my day, we reviewed diffs uphill both ways.',
  "Hi diff, I'm dad.",
];

const LEGACY_WEB_HELP_FOOTER = `
Legacy Web UI (browser mode):
  dad web <pr>                                      Review a PR in the local web UI (or pass --web to any command)
  dad daemon [status | install | uninstall]         Run or manage the legacy web Command Center daemon
  dad web config                                    Print/open the legacy web settings page URL
  dad cache clear                                   Clear cached legacy web narratives
  dad web --help                                    Show legacy web UI options and flags
  dad --version, -v                                 Show installed version
`;

const USAGE = `dad web - Legacy browser UI (GitHub PRs as narrated stories)

Usage:
  dad web <pr>                       Review a PR in the browser (also: dad --web <pr>)
  dad web review <pr>                Same as above (explicit subcommand)
  dad daemon                         Start the per-machine review daemon: a
                                     long-lived process that polls GitHub for
                                     review requests and serves the command
                                     center — a cross-repo queue of every PR
                                     waiting on you.
  dad daemon status                  Report whether the daemon is running.
  dad daemon install                 Install a launchd agent so the daemon
                                     survives terminal close and starts at login
                                     (macOS). Idempotent.
  dad daemon uninstall               Remove the launchd agent.
  dad web config                     Print a link to the in-app settings page
                                     (and open it when the daemon is running)
  dad cache clear                    Clear all cached narratives
  dad web --help, -h                 Show this help

Flags:
  --with=claude|codex|pi             Force a specific local AI CLI
  --no-cache                         Regenerate narrative even if cached
  --no-open                          Do not auto-open the browser
  --port=<n>                         Use a specific port

PR argument formats:
  https://github.com/owner/repo/pull/123
  owner/repo#123
  139                                (bare PR number; requires being inside a git repo with a GitHub remote)
`;

/**
 * The CLI's PR argument. A thin re-export of the shared `parsePrRef` (see github/pr-ref.ts) — the
 * daemon's add-PR route parses the same forms, so both doors accept exactly the same references.
 * A bare number (`139`) returns null here and is resolved by `resolvePrArg` via `inferRepoFromGit`.
 */
export const parsePrArg = parsePrRef;

export async function inferRepoFromGit(): Promise<{ owner: string; repo: string } | null> {
  try {
    const proc = Bun.spawn(['git', 'remote', 'get-url', 'origin'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const exitCode = await proc.exited;
    if (exitCode !== 0) return null;

    const url = (await new Response(proc.stdout).text()).trim();
    if (!url) return null;

    // git@github.com:owner/repo(.git)?
    const sshMatch = url.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
    if (sshMatch) {
      const [, owner, repo] = sshMatch;
      if (owner && repo) return { owner, repo };
    }

    // https://github.com/owner/repo(.git)?
    const httpsMatch = url.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
    if (httpsMatch) {
      const [, owner, repo] = httpsMatch;
      if (owner && repo) return { owner, repo };
    }

    return null;
  } catch {
    return null;
  }
}

async function resolvePrArg(prArg: string): Promise<ParsedPr | number> {
  let parsed = parsePrArg(prArg);
  if (parsed) return parsed;
  const trimmed = prArg.trim();
  if (/^\d+$/.test(trimmed)) {
    const inferred = await inferRepoFromGit();
    if (!inferred) {
      console.error(
        `error: bare PR number "${trimmed}" requires being inside a git repo with a GitHub "origin" remote`,
      );
      return 2;
    }
    parsed = { owner: inferred.owner, repo: inferred.repo, number: Number(trimmed) };
    console.log(`  ${a.dim}Inferred repo from git remote: ${a.cyan}${inferred.owner}/${inferred.repo}${a.reset}`);
    return parsed;
  }
  console.error(`error: could not parse PR argument: ${prArg}`);
  console.error('expected: https://github.com/owner/repo/pull/123, owner/repo#123, or a bare PR number (e.g. 139)');
  return 2;
}

async function reviewCommand(prArg: string | undefined, argv: readonly string[]): Promise<number> {
  if (!prArg) {
    console.error('error: missing PR argument');
    console.error('usage: dad web <pr-url-or-shorthand>');
    return 2;
  }

  const resolved = await resolvePrArg(prArg);
  if (typeof resolved === 'number') return resolved;
  const parsed = resolved;

  const token = await resolveGitHubToken();
  if (!token) {
    console.error(`\n  ${a.red}${a.bold}error:${a.reset} no GitHub token found.`);
    console.error(
      `  ${a.dim}set DIFFDAD_GITHUB_TOKEN, run ${a.cyan}gh auth login${a.reset}${a.dim}, or add one on the Settings page (${a.cyan}dad web config${a.reset}${a.dim})\n`,
    );
    return 1;
  }

  const withFlag = argv.find((f) => f.startsWith('--with='));
  if (withFlag) setCliOverride(withFlag.split('=')[1]!);

  const config = await readConfig();
  const github = new GitHubClient(token);

  const slug = `${parsed.owner}/${parsed.repo}#${parsed.number}`;
  console.log(`\n  ${a.purple}${a.bold}Diff Dad${a.reset}  ${a.dim}—${a.reset}  ${a.white}${slug}${a.reset}`);
  console.log(`  ${a.dim}Fetching PR data...${a.reset}`);

  let metadata, files, comments;
  try {
    [metadata, files, comments] = await Promise.all([
      github.getPR(parsed.owner, parsed.repo, parsed.number),
      github.getDiff(parsed.owner, parsed.repo, parsed.number),
      github.getComments(parsed.owner, parsed.repo, parsed.number),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('404')) {
      console.error(
        `\n  ${a.red}${a.bold}error:${a.reset} PR #${parsed.number} not found in ${a.cyan}${parsed.owner}/${parsed.repo}${a.reset}`,
      );
      console.error(
        `  ${a.dim}If this PR is in a different repo, use: ${a.cyan}dad owner/repo#${parsed.number}${a.reset}\n`,
      );
    } else {
      console.error(`\n  ${a.red}${a.bold}error:${a.reset} ${msg}\n`);
    }
    return 1;
  }

  const [checkRuns, reviews] = await Promise.all([
    github.getCheckRuns(parsed.owner, parsed.repo, metadata.headSha).catch(() => []),
    github.getReviews(parsed.owner, parsed.repo, parsed.number).catch(() => []),
  ]);

  const stateLabel =
    metadata.state === 'merged'
      ? `${a.purple}merged${a.reset}`
      : metadata.state === 'closed'
        ? `${a.red}closed${a.reset}`
        : metadata.draft
          ? `${a.gray}draft${a.reset}`
          : `${a.green}open${a.reset}`;

  console.log(`\n  ${a.bold}${metadata.title}${a.reset}`);
  console.log(
    `  ${stateLabel}  ${a.green}+${metadata.additions}${a.reset} ${a.red}-${metadata.deletions}${a.reset}  ${a.dim}${files.length} files · ${comments.length} comments · ${checkRuns.length} checks${a.reset}`,
  );

  if (reviews.length > 0) {
    const reviewLine = reviews
      .map((r) => {
        const icon =
          r.state === 'APPROVED'
            ? `${a.green}✓${a.reset}`
            : r.state === 'CHANGES_REQUESTED'
              ? `${a.red}✗${a.reset}`
              : `${a.gray}●${a.reset}`;
        return `${icon} ${a.dim}${r.user}${a.reset}`;
      })
      .join('  ');
    console.log(`  ${reviewLine}`);
  }

  const noCache = argv.includes('--no-cache');
  const metaHash = computePromptMetaHash(metadata);
  const providerKey = await resolveProviderKey(config);
  const cached = noCache
    ? null
    : await getCachedNarrative(parsed.owner, parsed.repo, parsed.number, metadata.headSha, metaHash, providerKey);
  const cachedRecap = noCache ? null : await getCachedRecap(parsed.owner, parsed.repo, parsed.number, metadata.headSha);

  // Re-resolve any stale hunk refs against the diff just fetched for this SHA before serving, and
  // record how many references the cached narrative could not re-anchor.
  const reanchored = cached ? reanchorNarrativeWithDrops(cached, files) : null;
  if (reanchored && reanchored.droppedRefs > 0) {
    console.warn(
      `\n  ${a.dim}⚠ ${reanchored.droppedRefs} narrative reference(s) could not be re-anchored to the current diff.${a.reset}`,
    );
  }

  const ctx: ServerContext = {
    narrative: reanchored ? reanchored.narrative : null,
    pr: metadata,
    files,
    comments,
    checkRuns,
    reviews,
    github,
    owner: parsed.owner,
    repo: parsed.repo,
    headSha: metadata.headSha,
    // A cached narrative was generated against this head; a fresh generation sets it below once done.
    narratedSha: cached ? metadata.headSha : null,
    droppedRefs: reanchored ? reanchored.droppedRefs : undefined,
    recap: cachedRecap,
    recapGenerating: false,
    recapError: null,
    // Filled in below: on the generation path from the snapshot the prompt was built with, on the
    // cached path by the server's background refresh.
    repoContext: null,
    capStats: null,
  };

  const { app, broadcast, refreshRepoContext, blastRadius } = createServer(ctx);
  const portFlag = argv.find((f) => f.startsWith('--port='));
  const port = portFlag ? parseInt(portFlag.split('=')[1] ?? '0') : 0;
  // Loopback only: the server has no auth and serves private data (session prompts, billable AI routes).
  const server = Bun.serve({ fetch: app.fetch, port, hostname: '127.0.0.1', idleTimeout: 255 });
  const url = `http://localhost:${server.port}`;

  if (cached) {
    console.log(`\n  ${a.dim}Using cached narrative ${a.gray}(${metadata.headSha.slice(0, 7)})${a.reset}`);
    // Nothing on this path resolved a snapshot (no prompt was built), and collapse selection needs one.
    // Deliberately not awaited: a snapshot older than the staleness bound refetches the whole tarball,
    // and the reviewer should be reading the diff by then, not watching a spinner.
    void refreshRepoContext();
  }

  console.log(`\n  ${a.purple}${a.bold}${url}${a.reset}`);
  const joke = DAD_JOKES[Math.floor(Math.random() * DAD_JOKES.length)];
  console.log(`\n  ${a.italic}${a.gray}"${joke}"${a.reset}\n`);

  if (!argv.includes('--no-open')) {
    const { default: open } = await import('open');
    await open(url);
  }

  if (!cached) {
    const withCli = argv.find((f) => f.startsWith('--with='))?.split('=')[1];
    const { path: aiPath, effectiveConfig } = resolveAiPath(config);
    const envCli = process.env.DIFFDAD_CLI;
    const envCliHint = envCli && LOCAL_CLIS.includes(envCli as (typeof LOCAL_CLIS)[number]) ? envCli : undefined;
    const providerHint =
      withCli ??
      (aiPath === 'api' ? (effectiveConfig.aiProvider ?? 'anthropic') : (config.defaultCli ?? envCliHint ?? 'claude'));
    // Resolve the base-branch snapshot before the prompt is built: `computeRisk` runs inside the
    // synchronous prompt builders, so it cannot be lazily fetched from in there. The first fetch on a
    // repo is a real download, hence the two status lines — a silent multi-second pause reads as a hang.
    console.log(`  ${a.dim}Resolving repo context ${a.gray}(${metadata.base})${a.reset}`);
    const repoContext = await resolveRepoContext(github, parsed.owner, parsed.repo, metadata.base);
    // The same snapshot backs the prompt and the collapse boundary, so the reviewer's boundary always
    // describes the narrative they are reading.
    ctx.repoContext = repoContext;
    console.log(`  ${repoContext.available ? a.dim : a.yellow}${describeRepoContext(repoContext)}${a.reset}`);

    const waitJoke = DAD_JOKES[Math.floor(Math.random() * DAD_JOKES.length)];
    console.log(
      `  ${a.yellow}Generating narrative${a.reset} ${a.gray}via${a.reset} ${a.cyan}${providerHint}${a.reset}`,
    );
    if (aiPath === 'local-cli' && !withCli && !config.defaultCli && !envCliHint) {
      console.log(
        `  ${a.dim}Tip: set ${a.cyan}ANTHROPIC_API_KEY${a.reset}${a.dim} for ~5-10× faster generation (the local CLI path has significant harness overhead).${a.reset}`,
      );
    }
    console.log(`  ${a.italic}${a.gray}"${waitJoke}"${a.reset}`);
    const isTty = Boolean(process.stdout.isTTY);
    const startedAt = Date.now();
    let totalChars = 0;
    const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    let spinnerFrame = 0;
    const fmtElapsed = () => {
      const s = Math.floor((Date.now() - startedAt) / 1000);
      const m = Math.floor(s / 60);
      return m > 0 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
    };
    const render = () => {
      if (!isTty) return;
      const frame = spinnerFrames[spinnerFrame++ % spinnerFrames.length];
      const chars = totalChars > 0 ? `${a.gray} — ${totalChars.toLocaleString()} chars${a.reset}` : '';
      process.stdout.write(`\r  ${a.dim}${frame} ${fmtElapsed()} elapsed${a.reset}${chars}`);
    };
    render();
    const heartbeat = setInterval(render, 250);
    let result: Awaited<ReturnType<typeof generateNarrative>>;
    try {
      result = await generateNarrative(metadata, files, [], config, undefined, {
        repoContext,
        cacheKey: {
          owner: parsed.owner,
          repo: parsed.repo,
          number: parsed.number,
          sha: metadata.headSha,
          metaHash,
          providerKey,
        },
        // --no-cache must skip the cached plan too, not just the completed narrative.
        force: noCache,
        comments,
        onProgress: ({ chars }) => {
          totalChars = chars;
          broadcast('narrative-progress', { chars });
        },
        onPartial: (partial) => {
          broadcast('narrative.partial', { narrative: partial, pr: metadata, files, comments });
        },
        onPlan: (plan) => {
          broadcast('plan-ready', { plan });
        },
        onChapter: ({ themeId, index, chapter }) => {
          broadcast('chapter-ready', { themeId, index, chapter });
        },
      });
    } catch (err) {
      clearInterval(heartbeat);
      if (isTty) process.stdout.write('\r\x1b[2K');
      // Without this, a generation failure (expired AWS profile, network drop, model 4xx) escapes as an
      // unhandled rejection and Bun dumps a raw stack trace — burying the actionable message. Surface it
      // in the same clean format as the other review errors, and tell any open browser tab too.
      const msg = err instanceof Error ? err.message : String(err);
      broadcast('narrative-error', { message: msg });
      console.error(`\n  ${a.red}${a.bold}error:${a.reset} ${msg}\n`);
      // Message-only keeps expected failures readable; the stack is one env var away for real bugs.
      if (process.env.DIFFDAD_DEBUG && err instanceof Error && err.stack) {
        console.error(`${a.dim}${err.stack}${a.reset}\n`);
      }
      // broadcast() only enqueues into the SSE stream controllers; returning 1 hits process.exit(1)
      // in main() before the socket flushes, and the open tab never sees the error. Give the write an
      // I/O tick to reach the wire before the server dies.
      await new Promise((resolve) => setTimeout(resolve, 250));
      return 1;
    }
    clearInterval(heartbeat);
    if (isTty) process.stdout.write('\r\x1b[2K');
    const generated = result.narrative;
    const usedProvider = result.provider;
    ctx.narrative = generated;
    ctx.narratedSha = metadata.headSha;
    // Absent when the planner pass came off the plan cache — the banner then says nothing rather than
    // claim a diff nobody measured was complete.
    ctx.capStats = result.capStats ?? null;
    await cacheNarrative(parsed.owner, parsed.repo, parsed.number, metadata.headSha, metaHash, providerKey, generated);
    console.log(
      `  ${a.green}✓${a.reset} ${generated.chapters.length} chapters generated ${a.dim}via ${usedProvider} in ${fmtElapsed()}${a.reset}`,
    );
    broadcast('narrative', {
      narrative: generated,
      pr: metadata,
      files,
      comments,
      // The browser opened before generation finished, so its bootstrap GET carried no narrative and no
      // collapse. This event is the only place the first review's boundary can arrive.
      ...blastRadius(),
      capStats: ctx.capStats ?? undefined,
    });
  }

  await new Promise<never>(() => {});
  return 0;
}

async function daemonCommand(sub: string | undefined, argv: readonly string[]): Promise<number> {
  const portFlag = argv.find((f) => f.startsWith('--port='));
  const port = portFlag ? parseInt(portFlag.split('=')[1] ?? '0', 10) || undefined : undefined;

  switch (sub) {
    case undefined:
    case 'start':
      return await startDaemon({ port, open: !argv.includes('--no-open') });
    case 'status':
      return await daemonStatus(port);
    case 'install': {
      const { install } = await import('./daemon/launchd');
      const result = await install();
      if (result.ok) {
        console.log(`\n  ${a.green}✓${a.reset} ${result.message}`);
        console.log(`  ${a.dim}plist: ${a.reset}${a.cyan}${result.path}${a.reset}`);
        console.log(`\n  ${a.dim}The daemon now survives terminal close and restarts at login.${a.reset}`);
        console.log(`  ${a.dim}Check it with ${a.cyan}dad daemon status${a.reset}${a.dim}.${a.reset}\n`);
        return 0;
      }
      console.error(`\n  ${a.red}${a.bold}error:${a.reset} ${result.message}\n`);
      return 1;
    }
    case 'uninstall': {
      const { uninstall } = await import('./daemon/launchd');
      const result = await uninstall();
      if (result.ok) {
        console.log(`\n  ${a.green}✓${a.reset} ${result.message}\n`);
        return 0;
      }
      console.error(`\n  ${a.red}${a.bold}error:${a.reset} ${result.message}\n`);
      return 1;
    }
    default:
      console.error(`error: unknown daemon subcommand: ${sub}`);
      console.error('usage: dad daemon [start|status|install|uninstall]');
      return 2;
  }
}

/**
 * Render the `dad config` pointer: configuration now lives on the in-app settings page, so the CLI
 * just hands over the URL and the on-disk config path. Pure (no I/O) so its output is unit-tested
 * without spawning a process. When the daemon is up the caller also opens the URL — the "(opening…)"
 * suffix says so; when it's down we point at `dad daemon` instead and open nothing.
 *
 * The URL assumes the default daemon port: the pidfile records liveness, not the port, so a daemon
 * started with a custom `--port` gets a slightly-wrong URL. The printed config path is always right.
 */
export function formatConfigPointer(opts: { url: string; configPath: string; daemonUp: boolean }): string {
  const { url, configPath, daemonUp } = opts;
  const settingsSuffix = daemonUp
    ? `  ${a.dim}(opening…)${a.reset}`
    : `  ${a.dim}(run ${a.cyan}dad daemon${a.reset}${a.dim} to open it)${a.reset}`;
  return [
    `\n  ${a.purple}${a.bold}Diff Dad${a.reset} ${a.dim}is configured in the app now.${a.reset}`,
    `  ${a.dim}Settings:${a.reset}  ${a.purple}${url}${a.reset}${settingsSuffix}`,
    `  ${a.dim}File:${a.reset}      ${a.cyan}${configPath}${a.reset}\n`,
  ].join('\n');
}

async function configCommand(sub?: string): Promise<number> {
  const daemonUp = isDaemonAlive();
  const url = `http://localhost:${DEFAULT_DAEMON_PORT}/settings`;
  console.log(formatConfigPointer({ url, configPath: getConfigPath(), daemonUp }));
  // `show`/`reset` (and any other muscle-memory subcommand) redirect here rather than error — the
  // page covers viewing values, and reset is `rm` on the printed path.
  if (sub) {
    console.log(`  ${a.dim}(\`config ${sub}\` moved into the app — the settings page covers it now)${a.reset}\n`);
  }
  if (daemonUp) {
    try {
      const { default: open } = await import('open');
      await open(url);
    } catch {
      // Headless / no browser available — the printed URL is the fallback. Exit 0 regardless.
    }
  }
  return 0;
}

export type Command = 'review' | 'daemon' | 'config' | 'cache' | 'pr-shorthand';

/** Map the first positional token to a command. Unknown tokens are PR shorthands. */
export function classifyCommand(cmd: string | undefined): Command {
  switch (cmd) {
    case 'review':
      return 'review';
    case 'daemon':
      return 'daemon';
    case 'config':
      return 'config';
    case 'cache':
      return 'cache';
    default:
      return 'pr-shorthand';
  }
}

const TUI_VALUE_FLAGS = new Set([
  '--impact',
  '--state',
  '--context',
  '--types',
  '--pr',
  '--backend',
  '--model',
  '--thinking',
  '--base',
  '--poll',
  '--min-score',
  '--accent',
  '--tab',
]);

export type CliRoute =
  | { readonly kind: 'version' }
  | { readonly kind: 'help' }
  | { readonly kind: 'legacy'; readonly argv: string[] }
  | { readonly kind: 'tui'; readonly argv: string[] };

/**
 * Route an invocation between the default TUI CLI (`@diffdad/tui`) and the legacy browser/daemon
 * CLI. Keeps `dad web ...`, `--web`, `dad daemon ...`, and `dad cache ...` on the legacy path while
 * sending everything else to the TUI.
 */
export function routeInvocation(argv: readonly string[]): CliRoute {
  const dashDash = argv.indexOf('--');
  const head = dashDash === -1 ? [...argv] : argv.slice(0, dashDash);
  const tail = dashDash === -1 ? [] : argv.slice(dashDash);

  const webFlagIndices: number[] = [];
  let hasVersionFlag = false;
  let hasHelpFlag = false;
  let firstPosIdx = -1;

  for (let i = 0; i < head.length; i++) {
    const arg = head[i]!;
    if (TUI_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg === '--web') {
      webFlagIndices.push(i);
      continue;
    }
    if (arg === '--version') {
      hasVersionFlag = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      hasHelpFlag = true;
      continue;
    }
    if (arg.startsWith('-')) continue;
    if (firstPosIdx === -1) firstPosIdx = i;
  }

  const firstPos = firstPosIdx === -1 ? undefined : head[firstPosIdx];

  if (webFlagIndices.length > 0) {
    const drop = new Set(webFlagIndices);
    if (firstPos === 'web') drop.add(firstPosIdx);
    const strippedHead = head.filter((_, i) => !drop.has(i));
    return { kind: 'legacy', argv: [...strippedHead, ...tail] };
  }

  if (firstPos === 'web') {
    const strippedHead = head.filter((_, i) => i !== firstPosIdx);
    return { kind: 'legacy', argv: [...strippedHead, ...tail] };
  }

  if (firstPos === 'daemon' || firstPos === 'cache') {
    return { kind: 'legacy', argv: [...argv] };
  }

  if (hasVersionFlag || (head.length === 1 && (head[0] === '-v' || head[0] === '-V'))) {
    return { kind: 'version' };
  }

  if (hasHelpFlag || (firstPos === 'help' && head.length === 1)) {
    return { kind: 'help' };
  }

  if (firstPos === 'review') {
    const strippedHead = head.filter((_, i) => i !== firstPosIdx);
    return { kind: 'tui', argv: [...strippedHead, ...tail] };
  }

  return { kind: 'tui', argv: [...argv] };
}

async function printVersion(): Promise<number> {
  const pkg = await import('../package.json');
  console.log(pkg.version ?? '0.0.0');
  return 0;
}

async function runLegacyCli(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  if (argv.includes('--version')) {
    return await printVersion();
  }

  const positional = argv.filter((a) => !a.startsWith('--'));
  const [cmd, ...rest] = positional;

  if (!cmd || cmd === '-h' || cmd === 'help') {
    console.log(USAGE);
    return 0;
  }

  if (cmd === '-v' || cmd === '-V') {
    return await printVersion();
  }

  // One-time relocation of durable data (queue + agent-comment threads) out of the legacy ~/.cache
  // dir into the proper app-data location. Best-effort and idempotent — never blocks a command.
  await migrateLegacyData().catch(() => {});

  switch (classifyCommand(cmd)) {
    case 'review':
      return await reviewCommand(rest[0], argv);
    case 'daemon':
      return await daemonCommand(rest[0], argv);
    case 'config':
      return await configCommand(rest[0]);
    case 'cache': {
      if (rest[0] === 'clear') {
        const count = await clearCache();
        console.log(count > 0 ? `Cleared ${count} cached narrative${count === 1 ? '' : 's'}.` : 'Cache already empty.');
        return 0;
      }
      console.error('usage: dad cache clear');
      return 2;
    }
    case 'pr-shorthand':
      return await reviewCommand(cmd, argv);
  }
}

async function main(route: CliRoute): Promise<number> {
  switch (route.kind) {
    case 'version':
      return await printVersion();
    case 'help':
      console.log(`${CLI_USAGE.trimEnd()}\n${LEGACY_WEB_HELP_FOOTER}`);
      return 0;
    case 'legacy':
      return await runLegacyCli(route.argv);
    case 'tui':
      return await runTuiCli(route.argv);
  }
}

if (import.meta.main) {
  const route = routeInvocation(Bun.argv.slice(2));
  const exitCode = await main(route);
  if (route.kind === 'legacy') {
    process.exit(exitCode);
  }
  process.exitCode = exitCode;
}
