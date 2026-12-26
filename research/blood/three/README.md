# Desktop comparison · 2026-12-26

The macOS arm64 run compared Electron 33.0.9, the Rust 1.101.0 release binary from fix/cli-check, and the Blood 0.0.23 research bundle. Both WKWebView hosts used the same patched frontend. The installed Tauri application predates the fixes.

## Editor

All three opened a Chinese path, selected all shapes, duplicated them with Command-D and saved with Command-S. A fresh process reopened the result and repeated the same sequence. The model grew from one shape to two and then four. Setting gridSize to 10 in the input aligned the saved positions. A trial without an explicit grid had used different profile defaults. The first-run screenshots also showed a UI introduction in Electron. The tests cover neither full menu parity nor crash recovery.

[gui.py](gui.py) checks the saved XML and captures each test window. It terminates only the child processes after reading their results. This does not test normal quit behavior. The large-window detection time excludes editor readiness and has only two observations per engine.

## SVG

[perf.py](perf.py) measures a new process per file. Each workload uses one warmup for each host followed by all six orderings twice. [Raw milliseconds](timing.json) include startup and file writing. All 78 SVG files matched their respective official outputs after replacing the root ID and its references.

| Nodes | Electron | Tauri | Blood |
|---|---:|---:|---:|
| 1 | 516.4 | 508.3 | 445.2 |
| 400 | 560.4 | 553.8 | 484.3 |

These are workload medians on one Mac. The lightweight Blood adapter implements fewer commands and services. The [matched Rust control](../README.md) from the earlier experiment shows why these results cannot establish a language advantage. The Blood application lacks full menus, backups, recovery, print, MCP, and Windows support. Use only disposable .drawio files. Save writes to the selected file. Closing the prototype can discard unsaved edits.

## Reproduce

Prepare dist using the fixed branch, following BUILD.md. The desktop experiment needs AppKit, WebKit, the Swift compiler, Python 3.10+, and an unlocked test session with accessibility and screen-recording permissions. Close existing draw.io instances before running GUI checks. Use absolute paths for the three executables. The build script refuses to overwrite an existing bundle.

```sh
set -eu
r=/Volumes/MACSSD/drawio-blood/research/blood
fix=/Volumes/MACSSD/drawio-cli-check
bloodapp=/Volumes/MACSSD/drawio-blood/release/DrawBlood.app/Contents/MacOS/DrawBlood
rustapp="$fix/src-tauri/target/release/drawio-tauri"
electron="/Volumes/MACSSD/Applications/draw.io.app/Contents/MacOS/draw.io"
bash "$r/build-app.sh" "$fix/dist"
cd "$(mktemp -d)"
swiftc "$r/three/duplicate.swift" -o duplicate
swiftc -parse-as-library "$r/three/snap.swift" -o snap
python3 "$r/three/gui.py" "$bloodapp" "$rustapp" "$electron"
python3 "$r/three/perf.py" "$bloodapp" "$rustapp" "$electron"
```
