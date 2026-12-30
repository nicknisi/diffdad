#!/usr/bin/env bash
# Pack the exact four release binaries, with no install-time downloads or scripts.
set -euo pipefail
tag=${1:?expected release tag}
artifacts=$(cd "${2:?expected release archive directory}" && pwd)
cd "$(dirname "${BASH_SOURCE[0]}")/.."
version=$(node -p "require('./packages/tui/package.json').version")
[[ "$tag" == "v$version" ]] || { echo "Release $tag does not match npm version $version" >&2; exit 1; }

# Stage outside the workspace so stale dist files cannot enter the published package.
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp LICENSE packages/tui/{README.md,package.json,action.sh,action.yml} "$stage/"
bun run build:tui --outDir "$stage/dist"

unpack() {
  tar -xOzf "$artifacts/dad-$1.tar.gz" dad > "$stage/dist/dad-$2"
  chmod 755 "$stage/dist/dad-$2"
}
unpack darwin-arm64 darwin-arm64
unpack darwin-x86_64 darwin-x64
unpack linux-aarch64 linux-arm64
unpack linux-x86_64 linux-x64

npm pack "$stage" --pack-destination "$artifacts"
npm install --prefix "$stage/check" --ignore-scripts --no-audit --no-fund --no-package-lock \
  "$artifacts/nicknisi-dad-$version.tgz"
dad="$stage/check/node_modules/.bin/dad"
[[ "$("$dad" --version)" == "$version" ]]
"$dad" demo --json > /dev/null
