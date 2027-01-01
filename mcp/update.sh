#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
test -z "$(git status --porcelain)" || { echo "Commit or stash changes first." >&2; exit 1; }
url=https://github.com/jgraph/drawio-mcp.git
git remote get-url mcp-upstream >/dev/null 2>&1 || git remote add mcp-upstream "$url"
test "$(git remote get-url mcp-upstream)" = "$url" || { echo "Unexpected mcp-upstream URL" >&2; exit 1; }
git fetch --no-tags mcp-upstream main
tip=$(git rev-parse FETCH_HEAD)
base=$(git log HEAD --format=%H --grep='^Filtered jgraph/drawio-mcp at [0-9a-f]*$' -1)
test -n "$base" || { echo "Missing MCP baseline. Use a full clone." >&2; exit 1; }
old=$(git show -s --format=%s "$base" | awk '{print $NF}')
git merge-base --is-ancestor "$old" "$tip" || { echo "Review rewritten upstream history." >&2; exit 1; }

# Keep the original layout for relative imports, but exclude unrelated apps and plugins.
for path in LICENSE shared mcp-tool-server/src/index.js mcp-tool-server/vendor; do
  git cat-file -e "$tip:$path"
done
# A source or fixture added outside the retained paths needs review first.
# Pass its upstream path explicitly to include it in this merge.
for path do
  case "$path" in
    mcp-tool-server/src/*|mcp-tool-server/test/*) test "$(git cat-file -t "$tip:$path")" = blob ;;
    *) echo "Unexpected MCP path: $path" >&2; exit 1 ;;
  esac
done
tree=$(
  tmp=$(mktemp -d)
  trap 'rm -f "$tmp/index" "$tmp/files" "$tmp/source" "$tmp/$base" "$tmp/$tip"; rmdir "$tmp"' EXIT
  export GIT_INDEX_FILE="$tmp/index"
  # The native host adapts these browser tools. Show changes without running incoming JS.
  for rev in "$base" "$tip"; do
    git show "$rev:mcp-tool-server/src/index.js" >"$tmp/source"
    sed -n '/^const tools =/,/^function liveEditorOptions(/p' "$tmp/source" >"$tmp/$rev"
    if ! test -s "$tmp/$rev"; then
      echo "Review the catalog in $rev: upstream tool declarations moved" >&2
    fi
  done
  if ! cmp -s "$tmp/$base" "$tmp/$tip"; then
    echo "Review the following changes against native/src/tools.json and tools.rs" >&2
    diff -u "$tmp/$base" "$tmp/$tip" >&2 || test "$?" = 1
  fi
  # Follow selected source paths, never the old npm entry points or browser tests.
  set -- "$@" LICENSE shared mcp-tool-server/vendor mcp-tool-server/AGENTS.md mcp-tool-server/CLAUDE.md
  git ls-tree -r --name-only "$base" -- mcp-tool-server/src mcp-tool-server/test >"$tmp/files"
  while IFS= read -r path; do
    set -- "$@" "$path"
  done <"$tmp/files"
  git --literal-pathspecs ls-tree -r "$tip" -- "$@" >"$tmp/files"
  git update-index --index-info <"$tmp/files"
  git diff --no-renames --diff-filter=A --name-only "$old" "$tip" -- mcp-tool-server/src mcp-tool-server/test >"$tmp/files"
  while IFS= read -r path; do
    git --literal-pathspecs ls-files --error-unmatch -- "$path" >/dev/null 2>&1 ||
      { echo "Review new MCP file before syncing: $path" >&2; exit 1; }
  done <"$tmp/files"
  git write-tree
)
if test "$tree" = "$(git rev-parse "$base^{tree}")"; then
  echo "MCP files are current at $tip"
  exit 0
fi
test "$old" != "$tip" || { echo "Filtered paths changed at the same upstream revision." >&2; exit 1; }
next=$(git commit-tree "$tree" -p "$base" -m "Filtered jgraph/drawio-mcp at $tip" -m "Include the drawing modules, algorithm tests, shared sources and license.")
git subtree merge --prefix=mcp -m "Update draw.io MCP from $tip

Merge the filtered upstream snapshot with local Tauri changes." "$next"
