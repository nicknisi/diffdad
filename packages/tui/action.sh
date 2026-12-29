#!/usr/bin/env bash
# Review the pushed PR head in a detached git worktree with GitHub tokens stripped,
# verify the score and PR target, then publish with the workflow token.
set -euo pipefail

: "${PR:?no pull request number: this action runs on pull_request events, or takes one as the pr input}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY must be set}"

state="${STATE_DIR:-$HOME/.cache/dad-action}/$GITHUB_REPOSITORY"
body="$(mktemp)"
workspace=''
checkout=''
scratch=''
install_dir=''
trap '
  rm -f "$body"
  if [ -n "$install_dir" ]; then rm -rf -- "$install_dir"; fi
  if [ -n "$checkout" ] && [ -n "$workspace" ]; then
    git -C "$workspace" worktree remove --force "$checkout" 2>/dev/null || true
  fi
  if [ -n "$scratch" ]; then
    rm -f -- "$scratch/pr-$PR.json"
    rm -rf -- "$scratch" 2>/dev/null || true
  fi
' EXIT

# Accept only a trusted executable, never package managers.
resolve_override() {
  local executable extra
  [[ "$COMMAND" != *$'\n'* && "$COMMAND" != *$'\r'* ]] || return 1
  read -r executable extra <<< "$COMMAND"
  case "$executable" in
    dad) executable=$(type -P "$executable") || return 1 ;;
  esac
  [[ "$executable" = /* && -f "$executable" && -x "$executable" && -z "$extra" ]] || return 1
  case "${executable##*/}" in
    npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack|bun|bunx) return 1 ;;
  esac
  launcher=("$executable")
}

# Resolve a compiled native Blood dad binary without trusting the PR checkout.
resolve_command() {
  if [ -n "${COMMAND:-}" ]; then
    if ! resolve_override; then
      echo 'Unsafe or missing command. Leave it empty or pass a trusted absolute path to the compiled dad executable.' >&2
      exit 2
    fi
    return
  fi

  local action_dir candidate
  action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  for candidate in "$action_dir/../../blood/dad" "$action_dir/blood/dad" "$action_dir/dad"; do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      launcher=("$candidate")
      return
    fi
  done

  if candidate="$(type -P dad 2>/dev/null)" && [ -x "$candidate" ]; then
    launcher=("$candidate")
    return
  fi

  local os arch artifact url
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os:$arch" in
    Darwin:arm64) artifact='dad-darwin-arm64.tar.gz' ;;
    Darwin:x86_64) artifact='dad-darwin-x86_64.tar.gz' ;;
    Linux:x86_64) artifact='dad-linux-x86_64.tar.gz' ;;
    Linux:aarch64|Linux:arm64) artifact='dad-linux-aarch64.tar.gz' ;;
    *) echo "No prebuilt dad binary for $os/$arch" >&2; exit 2 ;;
  esac

  install_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/dad-action.XXXXXXXX") || exit 2
  url="https://github.com/nicknisi/diffdad/releases/latest/download/$artifact"
  curl -fsSL "$url" | tar -xz -C "$install_dir" || exit 2
  launcher=("$install_dir/dad")
  [ -x "${launcher[0]}" ] || { echo 'Missing downloaded dad executable.' >&2; exit 2; }
}

resolve_base() {
  if [ -n "${BASE:-}" ] && ! [[ "$BASE" =~ ^[0-9a-f]{40}$ ]]; then
    BASE=$(git rev-parse --verify --end-of-options "$BASE^{commit}") || exit 2
  fi
}

# Verify PR head and base both before review and again right before publishing.
check_target() {
  local refs
  refs=$(gh pr view "$PR" -R "$GITHUB_REPOSITORY" --json headRefOid,baseRefOid) || exit 2
  if [ -z "${PR_HEAD:-}" ]; then
    PR_HEAD=$(jq -er '.headRefOid' <<< "$refs") || exit 2
  fi
  if [ "${SOURCE:-review}" = review ] && [ -z "${BASE:-}" ]; then
    BASE=$(jq -er '.baseRefOid | select(test("^[0-9a-f]{40}$"))' <<< "$refs") || exit 2
  fi
  if ! [[ "$PR_HEAD" =~ ^[0-9a-f]{40}$ ]] || ! jq -e --arg head "$PR_HEAD" --arg base "${BASE:-}" \
    '.headRefOid == $head and ($base == "" or .baseRefOid == $base)' <<< "$refs" > /dev/null; then
    echo 'Pull request head or base changed; refusing to post a stale review.' >&2
    exit 2
  fi
}

marker='<!-- dad-review -->'

post="${POST:-summary}"
case "$post" in
  summary|inline|none) ;;
  *)
    echo "post must be summary, inline, or none, not \"$post\"" >&2
    exit 2
    ;;
esac

echo "$marker" > "$body"
status=0
case "${SOURCE:-review}" in
  review)
    if [ -z "${BASE:-}${EVENT_BASE:-}" ]; then
      echo 'No base to compare against; supply base outside a pull request event.' >&2
      exit 2
    fi
    case "${NO_TOOLS:-false}" in
      true)
        if [ "${NO_AI:-false}" != true ]; then
          case "${BACKEND:-}" in
            pi|claude|anthropic|openai) ;;
            *) echo "no-tools requires an explicit pi, claude, anthropic, or openai backend" >&2; exit 2 ;;
          esac
        fi
        state="$state/no-tools"
        ;;
      false) ;;
      *) echo "no-tools must be true or false" >&2; exit 2 ;;
    esac
    [[ "$PR" =~ ^[1-9][0-9]*$ ]] || { echo "Invalid PR number: $PR" >&2; exit 2; }
    resolve_base
    check_target
    if ! git cat-file -e "$BASE^{commit}" 2>/dev/null; then
      if ! git remote get-url origin >/dev/null 2>&1 ||
        ! GIT_TERMINAL_PROMPT=0 git -c "credential.${GITHUB_SERVER_URL:-https://github.com}.helper=!gh auth git-credential" \
        fetch --no-tags --no-recurse-submodules --no-write-fetch-head origin "$BASE" ||
        ! git cat-file -e "$BASE^{commit}" 2>/dev/null; then
        echo "Cannot load PR base $BASE from origin; check contents: read and fetch full history." >&2
        exit 2
      fi
    fi
    resolve_command
    mkdir -p "$state"
    state=$(cd "$state" && pwd)
    workspace=$PWD
    scratch=$(mktemp -d "$state/.pr-$PR.XXXXXXXX") || exit 2
    cache="$state/pr-$PR.json"
    result="$scratch/pr-$PR.json"
    if [ -f "$cache" ]; then cp "$cache" "$result"; fi
    git worktree add --quiet --detach "$scratch/checkout" "$PR_HEAD" || exit 2
    checkout="$scratch/checkout"
    cd "$checkout"
    args=(--base "$BASE" --state "$result" --comment --no-color)
    [ "${NO_TOOLS:-false}" != true ] || args+=(--no-tools)
    [ "${NO_AI:-false}" != true ] || args+=(--no-ai)
    [ -z "${BACKEND:-}" ] || args+=(--backend "$BACKEND")
    [ -z "${MODEL:-}" ] || args+=(--model "$MODEL")
    [ -z "${THINKING:-}" ] || args+=(--thinking "$THINKING")
    [ "${QUICK:-false}" != true ] || args+=(--quick)
    [ -z "${TYPES:-}" ] || args+=(--types "$TYPES")
    [ -z "${MIN_SCORE:-}" ] || args+=(--min-score "$MIN_SCORE")
    [ -z "${IMPACT:-}" ] || args+=(--impact "$IMPACT")
    context="${CONTEXT:-}"
    if [ -z "$context" ]; then
      if [ -n "${PR_TITLE:-}" ] && [ -n "${PR_BODY:-}" ]; then
        context="${PR_TITLE}"$'\n\n'"${PR_BODY}"
      else
        context="${PR_TITLE:-}${PR_BODY:-}"
      fi
    fi
    [ -z "${CONTEXT:-}" ] || args+=("--context=$context")
    # Strip all GitHub tokens while reviewing untrusted PR code inside the detached worktree.
    env -u GH_TOKEN -u GITHUB_TOKEN -u DIFFDAD_GITHUB_TOKEN \
      DAD_ACTION_PR="$GITHUB_REPOSITORY#$PR" \
      DAD_ACTION_CONTEXT="$context" \
      "${launcher[@]}" "${args[@]}" >> "$body" || status=$?
    [ "$status" -le 1 ] || exit "$status"
    # Verify the review actually ran on PR_HEAD and produced a matching Confidence Score heading.
    if ! score=$(jq -er --arg head "$PR_HEAD" --argjson min "${MIN_SCORE:-0}" --argjson status "$status" \
      'select(.head == $head and ((.score < $min) == ($status == 1))) | .score' "$result") ||
       ! grep -Fxq "## Confidence Score: $score/5" "$body"; then
      echo 'Review did not produce a matching result.' >&2
      exit 2
    fi
    ;;
  coderabbit)
    if [ "$post" = "inline" ]; then
      echo "post=inline is supported only when source is review" >&2
      exit 2
    fi
    [[ "$PR" =~ ^[1-9][0-9]*$ ]] || { echo "Invalid PR number: $PR" >&2; exit 2; }
    args=(threads --pr "$GITHUB_REPOSITORY#$PR" --comment --no-color)
    [ -z "${MIN_SCORE:-}" ] || args+=(--min-score "$MIN_SCORE")
    resolve_base
    resolve_command
    "${launcher[@]}" "${args[@]}" >> "$body" || status=$?
    ;;
  *)
    echo "source must be review or coderabbit, not \"$SOURCE\"" >&2
    exit 2
    ;;
esac

[ "$status" -le 1 ] || exit "$status"

if [ "$post" = "none" ]; then
  cat "$body"
  if [ -n "$scratch" ] && [ -f "$result" ]; then mv -f "$result" "$cache"; fi
  exit "$status"
fi

if [ "$post" = "inline" ]; then
  check_target
  # Zero model calls here: posts marker-deduplicated inline hunk comments from the saved result JSON.
  "${launcher[@]}" post inline --state "$result" --base "$BASE" --pr "$GITHUB_REPOSITORY#$PR"
  mv -f "$result" "$cache"
  exit "$status"
fi

comments="repos/$GITHUB_REPOSITORY/issues/$PR/comments"
# Only patch comments authored by github-actions[bot] so external commenters cannot hijack updates.
mine=".[] | select(.user.login == \"github-actions[bot]\" and (.body | startswith(\"$marker\"))) | .id"
id="$(gh api "$comments" --paginate --jq "$mine" | tail -n 1 || true)"
check_target
if [ "${SOURCE:-review}" = coderabbit ] && ! grep -Fxq "<sub>Last reviewed commit: $PR_HEAD</sub>" "$body"; then
  echo 'No matching CodeRabbit result for the latest PR head.' >&2
  exit 2
fi
if [ -n "$id" ]; then
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$id" -F body=@"$body" > /dev/null
else
  gh api -X POST "$comments" -F body=@"$body" > /dev/null
fi
if [ -n "$scratch" ] && [ -f "$result" ]; then mv -f "$result" "$cache"; fi
exit "$status"
