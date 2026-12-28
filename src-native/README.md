# Command-line export on Apple Silicon

This experimental Rust executable runs the draw.io 33.0.9 editor in a hidden Wry WebView. It shares the export options, output handling, macOS font lookup and vector PDF capture with the Tauri app. It runs independently of Tauri.

## Build and run

Run the commands from the repository root. Follow the [Mac build prerequisites](../BUILD.md). For a fresh checkout, prepare the web assets first.

```sh
git submodule update --init drawio
npm ci
DRAWIO_FUSION_APP=/Applications/draw.io.app npm run prepare:web
```

Use the location of the official draw.io app on your Mac. You can also use a matching prepared directory with `--dist /path/to/dist`. Use only trusted assets. The editor receives the input document.

```sh
cargo build --release --locked --manifest-path src-native/Cargo.toml
exe=src-native/target/release/drawio-native
"$exe" --help
"$exe" -x --timeout 8 -o output.svg input.drawio
"$exe" -x -p 1 -t --width 1600 -o first.png input.drawio
"$exe" -x -a -e --crop -o pages.pdf input.drawio
"$exe" -xr -k --timeout 60 -f pdf -o exports diagrams
```

**Existing output files are replaced by default.** Use `-k` to keep them and number new exports. The default per-file timeout is now 0 (unlimited). Set `--timeout` in seconds for unattended jobs. Earlier single-file builds refused existing targets and used an eight-second timeout.

Export PDF (default), PNG, JPG/JPEG, SVG, XML, HTML or JSON. A single output file's extension takes precedence over `-f`. Recursive batches preserve relative paths. An individual render failure leaves subsequent jobs in the queue. Exit codes are 0 for success, 1 for file or conversion errors and 2 for argument errors. See the [CLI examples](../docs/usage.zh-CN.md).

The default asset directory is the build checkout's `dist/`. Finish `npm test` or `npm run prepare:web` before starting exports. Both commands rebuild this directory.

## Desktop bridge

Page scripts use `window.desktop.invoke(command, args, options)`. The Tauri adapter in `bridge/host.js` forwards the original arguments, including binary buffers and headers. Wry injects its transport before the page loads. For older P1 assets with `desktop.js` and no `host.js`, Wry also supplies the previous `__TAURI__.core.invoke` entry.

Wry creates a fresh page per job. It handles `cli_job`, `cli_done`, `report`, `local_fonts` and `capture_pdf`. It sends JSON calls with a per-page request ID. Each promise receives one result or error. Set `options.timeoutMs` for a per-call deadline. The CLI deadline applies to one file. Wry listeners can subscribe with `window.desktop.on('host-ready', handler)` before the load event and call the returned function to unsubscribe. Page closure or a final reply retires outstanding calls and subscriptions.

## Verify and compare

```sh
cargo test --locked --manifest-path src-native/Cargo.toml
node --test tests/ipc.mjs
node tests/native-ipc.mjs
node tests/cli.mjs src-native/target/release/drawio-native
node tests/native-svg.mjs "/Applications/draw.io Tauri.app/Contents/MacOS/drawio-tauri"
```

The IPC tests cover out-of-order replies in isolated JS contexts and concurrent calls in real WebViews.

For the SVG comparison, pass the path of the matching Tauri executable. The optional second argument selects the candidate executable. The third sets an even round count, with zero for correctness checks only.

The script runs both hosts on the same inputs. It checks output equality apart from the random root ID and its references. It also checks invalid input, timeout and existing output handling. For each measured size it warms both hosts, then alternates their order over 18 rounds. Each sample covers process launch through exit. The JSON records milliseconds. The Wry host reads assets from disk. These timings compare the two complete export paths.

Use `node tests/benchmark.mjs "/Applications/draw.io Tauri.app"` to measure the desktop baseline separately. The ready marker precedes the delayed canvas sample. The RSS value covers the main process only.
