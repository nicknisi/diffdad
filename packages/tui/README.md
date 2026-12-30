# @nicknisi/dad

Review GitHub pull requests and local changes in the terminal. The package includes the native `dad` CLI for macOS and Linux on arm64 and x64, plus a Pi extension. Use Node.js 22.15+ on the 22.x line, 23.11+, or a current LTS release.

```sh
npx @nicknisi/dad demo          # Try a sample PR without credentials
npm install -g @nicknisi/dad
dad doctor                     # Check GitHub auth and model backends
dad owner/repo#123             # Review a pull request
dad local --no-ai              # Review the local branch without a model
dad --help
```

Run `dad mcp` for the stdio MCP server. In Pi, use `pi install npm:@nicknisi/dad` to register `/dad`, `/review`, `/story`, `/recap`, and the `dad_review` tool.

See the [installation guide](https://diff.dad/#install) for standalone binaries that don't need Node.js.
