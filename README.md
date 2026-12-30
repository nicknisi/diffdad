<p align="center">
  <img src="packages/site/public/icon-512x512.png" width="120" height="120" alt="Dad" />
</p>

<h1 align="center">Dad (<code>dad</code>)</h1>

<p align="center">
  Measure twice, merge once.<br/>
  A native terminal PR workbench, configurable PR dashboard, 3-lens second-look bug verifier, stdio MCP server, Pi extension, and hardened GitHub Action.
</p>

## Install

### npm

For macOS or Linux (arm64 or x64), use Node.js 22.15+ on the 22.x line or a current LTS version.

```sh
npm install -g @nicknisi/dad
dad demo
```

Or try `npx @nicknisi/dad demo` without a global install. The package bundles the native CLI, including the MCP server. To use the Pi extension, run `pi install npm:@nicknisi/dad`.

### Homebrew

```sh
brew install nicknisi/formulae/dad
```

Or tap once and install:

```sh
brew tap nicknisi/formulae
brew install dad
```

### mise or GitHub Releases

```sh
mise use -g github:nicknisi/dad
dad demo
```

Prebuilt native binaries for macOS (arm64 / x64) and Linux (arm64 / x64) are published on [GitHub Releases](https://github.com/nicknisi/dad/releases) with zero runtime dependencies.

### Build from source

Requires [Blood](https://blood-lang.org) (`0.0.25`):

```sh
git clone https://github.com/nicknisi/dad && cd dad
cd blood && blood build dad.main --release -o dad
./dad demo
```

## Usage

```sh
dad                                  # Open the tabbed PR Dashboard TUI
dad <pr-url | owner/repo#123 | #123> # Review a live GitHub PR in the TUI
dad local [--base <ref>]             # Review current git branch locally (zero GitHub calls)
dad demo                             # Launch offline PR demo with simulated live GitHub events
dad threads --pr <ref>               # Score open CodeRabbit review threads (zero LLM calls)
dad post inline --state <f> --pr <r> # Publish deduplicated inline comments from saved state
dad mcp [--allow-github-writes]      # Start stdio MCP server for Claude Code, Codex, Cursor, Pi
dad config [--edit]                  # Show or edit ~/.config/dad/config.json dashboard tabs
dad doctor                           # Check GitHub auth, AI backends, config, and XDG paths
dad logo                             # Preview pixel-art DadMark and accent palettes
```

Common flags:

```sh
--plain                   # Print non-interactive report to stdout (auto when piped)
--json                    # Emit structured JSON (snapshot, review, story, recap, round)
--comment                 # Emit GitHub Markdown PR comment
--state <path>            # Incremental follow-up review JSON (atomic read/write)
--min-score <1-5>         # Exit with status 1 if verified score is below threshold
--no-ai                   # Zero-LLM deterministic mode (heuristic story + impact signals)
--no-cache                # Bypass ~/.cache/dad/ review/story cache
--backend <name>          # auto | pi | claude | codex | anthropic | openai
--model <id>              # Override model ID for the chosen backend
--thinking <level>        # Thinking level for CLI backends
--quick                   # Run 1 general lens instead of all 3 specialist lenses
--no-tools                # Review strictly from diff without codebase tools
--impact <signals|model>  # Free code signals or extra model rubric pass
--poll <seconds>          # Live GitHub poll interval in TUI (default: 30, 0 disables)
--accent <name>           # dadcore | paprika | classic | tomato | forest | plum | sky
--tab <name>              # findings | overview | recap
```

## Interactive TUI

### PR Dashboard (`dad`)

Opens immediately with the pixel-art DadMark header and loads built-in + custom `~/.config/dad/config.json` filter tabs asynchronously in the background.

| Key                     | Action                                                       |
| ----------------------- | ------------------------------------------------------------ |
| `1-9` / `Tab` / `←` `→` | Switch dashboard tabs                                        |
| `j` / `k` / `↑` / `↓`   | Move selection                                               |
| `Enter`                 | Open PR in the workbench                                     |
| `/`                     | Fuzzy-filter PRs in the active tab                           |
| `a`                     | Jump directly to a PR URL or `owner/repo#123`                |
| `l`                     | Review current local git branch                              |
| `r`                     | Refresh active tab from GitHub                               |
| `o`                     | Open PR in browser                                           |
| `e`                     | Edit `~/.config/dad/config.json` in `$EDITOR` and hot-reload |
| `t` / `D` / `?` / `q`   | Cycle accent / offline demo / help / quit                    |

### PR Workbench (`dad <pr>`, `dad local`, `dad demo`)

Launches straight into an animated `Reading PR` card while GitHub metadata/diff/threads, narrative chapters, and all 3 specialist lenses (`general`, `edge-cases`, `integration`) run concurrently in parallel.

| Key                             | Action                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------- |
| `1` / `2` / `3` / `Tab`         | Switch tabs: **Findings**, **Overview**, **Recap**                                      |
| `j` / `k` / `g` / `G`           | Move selection / jump top-bottom (`g` refreshes Recap on Recap tab)                     |
| `J` / `K` / `Ctrl+D` / `Ctrl+U` | Scroll detail/diff pane                                                                 |
| `Space` / `A`                   | Check/uncheck finding (or all visible) on Findings; toggle chapter reviewed on Overview |
| `d` / `a` / `u` / `f`           | Triage finding (dismiss / addressed / open) / cycle filter                              |
| `c` / `y` / `Y`                 | Copy agent-ready fix prompt (checked / current / all open)                              |
| `p`                             | Batch-post checked findings as a deduplicated GitHub review                             |
| `[` / `]` / `V`                 | Move diff line cursor & select multi-line range (Overview)                              |
| `F` / `v`                       | Toggle Chapters vs All Files / toggle chapter reviewed                                  |
| `C` / `W`                       | Compose inline comment / submit GitHub review (`Ctrl+G` opens `$EDITOR`)                |
| `r` / `x`                       | Reply to / resolve GitHub inline thread (`Ctrl+G` opens `$EDITOR`)                      |
| `S` / `o` / `t` / `!`           | Sync GitHub now / open in browser / cycle accent / demo event                           |
| `?` / `q` / `Q`                 | Help / back to dashboard (or quit) / quit                                               |

## Architecture

```
blood/          Native Blood implementation (CLI, pkg/tui Workbench & Dashboard,
                parallel multi-lens review engine, GitHub sync, stdio MCP server)
packages/tui/   npm launcher and Pi extension (@nicknisi/dad) + GitHub Action
packages/site/  Astro documentation & marketing site (diff.dad)
acceptance/     Outside-in CLI, MCP, subprocess confinement, and PTY acceptance suite
```

### Security Model

- Outbound HTTPS uses system `curl` with headers passed via `--config -` stdin so tokens never appear in argv.
- All model subprocesses run with `GH_TOKEN`, `GITHUB_TOKEN`, and `DIFFDAD_GITHUB_TOKEN` stripped from their environment.
- Repo rules are pinned to the base git commit; foreign PR reviews disable local repo rules and codebase tools.
- MCP GitHub write tools are refused unless started explicitly with `dad mcp --allow-github-writes`.

## Development

```sh
bun run check:blood    # blood check + blood lint (0 warnings)
bun run build          # compile native release binary at blood/dad
bun run test           # Blood unit tests + acceptance suite + Pi shim test
bun run lint           # oxlint
bun run format:check   # oxfmt
bun run typecheck      # tsc for packages/tui and Astro check for packages/site
```

### Releases

Merging a release-please PR builds four native tarballs. After they are attached to the GitHub release, `release.yml` renders the Homebrew formula from `scripts/dad.rb.erb` and publishes the same binaries to npm with OIDC and provenance.

Before the first automated npm release, run this once from the repository root in an interactive macOS or Linux terminal with npm 11.15+ and 2FA:

```sh
npm login --registry=https://registry.npmjs.org
./scripts/setup-trusted-publishing.sh
```

The script skips publishing an existing package and checks trust for `nicknisi/dad` and `release.yml`. To bootstrap a missing package, it needs Bun, `gh`, and a matching GitHub release with checksums.

## License

MIT
