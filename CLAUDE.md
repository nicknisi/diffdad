# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

Diff Dad (`dad`) is a native CLI, interactive terminal workbench, multi-lens PR review engine, and stdio MCP server written in Blood (`blood-lang.org`). `dad` turns GitHub PRs and local git branches into verified findings, risk-ordered semantic chapters, and PR recaps in a single fast native binary.

## Commands

```sh
export PATH="$HOME/.blood/bin:$PATH"   # Blood 0.0.25 toolchain

cd blood && blood check                # Typecheck Blood package
cd blood && blood lint                 # Lint Blood package (CI-gating)
cd blood && blood test                 # Run all Blood unit and pkg/tui TestApp suites
cd blood && blood build dad.main --release -o dad   # Build release binary

bun run build                          # Build blood/dad release binary
bun run test                           # Run Blood tests, outside-in acceptance suite, and Pi shim tests
bun run test:blood                     # Run Blood unit + TUI tests
bun run test:acceptance                # Run acceptance/blood-parity.test.ts against blood/dad
bun run test:tui                       # Run Pi extension shim tests
bun run typecheck                      # Typecheck Pi shim and Astro site
bun run lint                           # oxlint (TS/JS files)
bun run format:check                   # oxfmt check
bun run site:build                     # Build marketing/docs site
```

Run the CLI locally after building:

```sh
./blood/dad demo
./blood/dad local --no-ai --plain
./blood/dad owner/repo#123
./blood/dad mcp
```

## Architecture

- **`blood/`** - Native Blood `0.0.25` package (`package.blood` / `package.lock`, `namespace dad.*`):
  - `main.blood`, `cli.blood`: CLI argument parsing, command routing, and interactive loop entry point
  - `types.blood`, `proc.blood`: Shared `@derive(std.Json)` camelCase contracts, token-stripped subprocess runner, XDG paths, and mockable `HttpClient` service over system `curl --config -` (secrets passed via stdin, never argv)
  - `hash.blood`, `diff_parser.blood`, `diff_noise.blood`, `effort.blood`, `reanchor.blood`, `review_round.blood`: Content hashing (12-hex SHA-256), unified diff parsing, noise stripping, effort scoring, anchor re-resolution, and thread/round tracking
  - `github_sync.blood`: GitHub REST/GraphQL sync and local git diff/commit adapter
  - `backends.blood`: Unified model runner for `pi` (JSONL + RPC turn budgets), `claude` (with `--disallowedTools` confinement), `codex`, `anthropic`, and `openai`
  - `rules.blood`, `learned.blood`, `repo_impact.blood`, `review_engine.blood`, `story_engine.blood`, `recap_engine.blood`: Base-ref guideline discovery, dismissal summaries, caller/SQL migration impact analysis, multi-lens + verifier review, story chapters, and recap generation
  - `tui_dashboard.blood`, `tui_workbench.blood`: Retained-frame `pkg/tui` + `pkg/terminal` + `pkg/syntax` + `pkg/fuzzy` Dashboard and PR Workbench UIs
  - `mcp.blood`: Stdio NDJSON MCP server (`2025-03-26`) with 9 read/local tools, 3 write-gated GitHub tools (`--allow-github-writes`), and 3 resources
  - `plain.blood`, `ci_publish.blood`, `brand.blood`, `pixel_art.blood`, `sanitize.blood`, `config.blood`, `state.blood`, `cache.blood`, `fixture.blood`, `local_trace.blood`
- **`acceptance/blood-parity.test.ts`** - Outside-in acceptance suite exercising the compiled `blood/dad` binary (CLI flags, `demo`, `local --state`, `mcp` write gates, `pi` token sanitization, PTY TUI interaction, and Blood toolchain gates).
- **`packages/tui/`** - Thin zero-dependency TypeScript Pi extension shim (`src/pi.ts`) delegating to the `dad` binary, plus the composite GitHub Action (`action.yml`, `action.sh`).
- **`packages/site/`** - Astro documentation and marketing site.

## Key Invariants

- Never leak `GH_TOKEN`, `GITHUB_TOKEN`, or `DIFFDAD_GITHUB_TOKEN` into model subprocess environments (`dad.proc.sanitized_env()`).
- Pass HTTP auth headers to `curl` only through `--config -` stdin, never CLI arguments.
- Discover repo rules pinned at the base git commit (`git ls-tree` / `git show <sha>:<path>`) and guard local codebase tools + local rules against foreign PR repositories.
- Keep `blood check`, `blood lint`, `blood test`, `acceptance/blood-parity.test.ts`, and `packages/tui` Pi shim tests green before pushing.
