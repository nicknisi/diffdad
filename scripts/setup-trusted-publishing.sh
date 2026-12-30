#!/usr/bin/env bash
# Run interactively with npm >= 11.15 and 2FA before the first automated release.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

registry=https://registry.npmjs.org
repo=nicknisi/dad
workflow=release.yml
name=$(node -p "require('./packages/tui/package.json').name")

if [[ ! -t 0 || ! -t 1 ]] || ! command -v script >/dev/null; then
  echo 'Run in an interactive terminal with the script utility installed (needed for npm 2FA).' >&2
  exit 1
fi
npm whoami --registry="$registry" >/dev/null 2>&1 || {
  echo "Not logged in: run npm login --registry=$registry" >&2
  exit 1
}

# Check the package, not the version: npm can stage a new version before it is readable.
package_status() {
  curl -sSI --max-time 15 -o /dev/null -w '%{http_code}' "$registry/${name//\//%2f}"
}

status=$(package_status)
case "$status" in
  200) echo "$name already exists, skipping publish" ;;
  404)
    version=$(node -p "require('./packages/tui/package.json').version")
    artifacts=$(mktemp -d)
    trap 'rm -rf "$artifacts"' EXIT
    gh release download "v$version" --repo "$repo" --dir "$artifacts" --pattern 'dad-*.tar.gz' --pattern checksums.txt
    (cd "$artifacts" && shasum -a 256 -c checksums.txt)
    bun install --frozen-lockfile
    bash scripts/pack-npm.sh "v$version" "$artifacts"
    # A previous attempt can still be propagating when npm rejects a duplicate publish.
    if ! npm publish "$artifacts/nicknisi-dad-$version.tgz" --access public --registry="$registry"; then
      echo "Publish failed, checking whether $name was already staged..." >&2
    fi
    echo "Waiting up to 10 minutes for npm to make $name available..."
    for ((attempt=0; attempt<120; attempt++)); do
      sleep 5
      status=$(package_status)
      [[ $status == 200 ]] && break
    done
    if [[ $status != 200 ]]; then
      echo "Cannot confirm $name on npm (HTTP $status). Check the publish output and rerun." >&2
      exit 1
    fi
    ;;
  *) echo "Unexpected npm registry response: HTTP $status" >&2; exit 1 ;;
esac

# npm prompts for 2FA only with a TTY on both ends. Show prompts live without saving auth URLs.
list_publishers() {
  local args=(npm trust list "$name" --no-color --registry="$registry")
  if [[ $OSTYPE == linux* ]]; then
    local cmd
    printf -v cmd '%q ' "${args[@]}"
    SHELL=/bin/bash script -qec "$cmd" /dev/null
  else
    script -q /dev/null "${args[@]}"
  fi | tee /dev/tty | tr -d '\r'
}

publishers=$(list_publishers)
# Match all fields on the same publisher, not another repo's release.yml.
if awk -v repo="$repo" -v file="$workflow" '
  /^type: / { github = ($2 == "github"); repository = workflow = environment = "" }
  /^repository: / { repository = $2 }
  /^file: / { workflow = $2 }
  /^environment: / { environment = $2 }
  /^permissions: publish(,|$)/ && github && repository == repo && workflow == file && !environment { found = 1 }
  END { exit !found }
' <<< "$publishers"; then
  echo "$name already trusts $repo ($workflow)"
else
  npm trust github "$name" --file "$workflow" --repo "$repo" --allow-publish --yes --registry="$registry"
fi
