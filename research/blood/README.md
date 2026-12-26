# Blood and draw.io on Apple Silicon

See the [extended editor comparison](full.md) and [desktop checks](three/desktop/README.md) for menus, print, recovery, memory and Windows. The following notes describe the original SVG-only run.

2026-12-26 · draw.io Tauri 33.0.9 Preview 1 · research/blood at 5c89a9d

Keep the existing Rust host. This experiment demonstrates one SVG export path through WKWebView. It gives no evidence of a meaningful speed advantage from changing the host language.

## What ran

[Blood 0.0.23](https://github.com/anomalyco/blood/releases/tag/v0.0.23) compiled [main.blood](main.blood). Blood reads a native diagram, calls an external service, checks the output length and creates a fresh SVG file. [control.rs](control.rs) does the same work with Rust 1.101.0.

Both use [webview.m](webview.m) for the hidden WKWebView, local resource scheme, and message handling. The adapter supplies only the cli_job and cli_done operations needed by [desktop.js](../../bridge/desktop.js) for this test. The unmodified [CLI renderer](../../bridge/cli.js) and signed upstream editor resources perform the conversion. A file URL experiment timed out. The working version uses tauri://localhost with read access restricted to the prepared dist tree.

Use only trusted synthetic fixtures. The prototypes use a fixed diagram name, a 4 MiB output buffer, an eight-second deadline, and exclusive file creation. They lack production overwrite recovery, interactive editing, menu and print handling, batch support, and MCP integration. Their executables exclude the editor resources. Comparing binary sizes with the installed app would be misleading.

## Results

The Mac ran macOS 27.3.1 arm64. The installed Rust 1.101.0 build came from 52cb862, which has the same file tree as 5c89a9d. Its drawio-tauri SHA-256 was 5994f98b8ffaec18c360687e069c8db9e00067c6869ca80c91e8dd57b315b281.

| New process per export, median ms | Blood + WKWebView | Rust + WKWebView | Installed Rust + Tauri |
|---|---:|---:|---:|
| One node, Chinese text and path | 376.8 | 379.0 | 456.9 |
| 400 nodes | 416.4 | 417.0 | 490.5 |

[compare.py](compare.py) runs all six orderings three times after one warmup per engine and input. [Raw times](times.json) include startup, rendering, writing and process exit. OS caches remain warm. Even the ranking by mean differs from the ranking by median for the two thin hosts. Resource delivery, process initialization, file replacement and other work differ in the installed app. These results cannot isolate the cost of Tauri.

All three rendered matching SVG for Chinese text and paths, first-page selection, 400 nodes and a custom background. The comparison normalizes only the random root SVG ID and its references. Broken XML, empty files and invalid UTF-8 all returned errors without creating output.

[batch.py](batch.py) checked ten different diagrams against separate Tauri exports. All matched. One Tauri process exported all ten in a median 440.8 ms across six measured runs after warmup. The CLI already [reuses its WebView](../../src-tauri/src/cli/mod.rs#L430) across eligible SVG jobs.

A [repeat after rebuilding both prototypes](repeat.json) measured 374.2, 376.5 and 450.9 ms for the small input, in table order. The larger input took 413.2, 415.5 and 484.9 ms. The batch median was 440.1 ms. Both in-place edits were lost again.

## Existing CLI data loss case

[output_check.py](output_check.py) uses temporary files and the existing DRAWIO_PROFILE read marker. Another writer edits an existing destination after input loading and before export completion. In three runs the Mac CLI preserved a replacement with a new inode, yet overwrote both in-place edits, including one of equal length. The unchanged case exported successfully. The script exits nonzero when an edit is lost.

[Batch planning](../../src-tauri/src/cli/mod.rs#L183) and the [pre-write check](../../src-tauri/src/cli/mod.rs#L378) compare file identity. In-place edits preserve that identity. Keep identity checks for source aliases. For destination changes, consider the existing [storage stamp](../../src-tauri/src/document/storage.rs#L54) at planning and before replacement. A separate check still leaves a small race before rename. This experiment did not change the CLI. Use fresh destination paths for concurrent jobs.

## Reproduction

Use the [normal macOS build prerequisites](../../BUILD.md), Blood 0.0.23 on PATH, Python 3 and a matching installed Tauri app. Run from the repository root in an isolated worktree.

```sh
set -eu
export DRAWIO_FUSION_APP="/Volumes/MACSSD/Applications/draw.io.app"
app="/Volumes/MACSSD/Applications/draw.io Tauri.app/Contents/MacOS/drawio-tauri"
npm ci
npm run prepare:web
node tests/assets.mjs dist
r="$PWD/research/blood"
d=$(mktemp -d)
(
  cd "$r"
  blood check
  blood test
  blood build --release -o "$d/probe"
  clang -fobjc-arc -O3 -c webview.m -o "$d/webview.o"
  rustc -O --edition=2021 control.rs -C link-arg="$d/webview.o" \
    -l framework=WebKit -l framework=AppKit -l framework=Foundation -l objc -o "$d/control"
)
mkdir "$d/home"
export HOME="$d/home" CFFIXED_USER_HOME="$d/home"
python3 "$r/compare.py" "$d/probe" "$d/control" "$app"
python3 "$r/batch.py" "$app"
# Expected failure on the tested PR1 build
python3 "$r/output_check.py" "$app"
```

The original run did not cover Windows. See the [later WebView2 run](windows/README.md). The [Blood Windows guide](https://github.com/anomalyco/blood/blob/v0.0.23/docs/windows-bootstrap.md) specifies Clang, lld-link, MSVC build tools and a Windows SDK. The existing GNU build environment did not expose these tools in the checked paths. Windows would also require a WebView2 adapter.
