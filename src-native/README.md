# Single-file SVG export on Apple Silicon

This experimental Rust executable uses Tao and Wry. It loads the prepared draw.io 33.0.9 editor and the existing JavaScript bridge in a hidden WebView. The Wry host implements `cli_job`, `cli_done` and diagnostic `report` for this export path.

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
src-native/target/release/drawio-native -x --timeout 8 -o output.svg input.drawio
```

The default asset directory is the build checkout's `dist/`. The command exports the first page of one local diagram. The output directory must exist. Choose a fresh output name. The host validates the SVG before committing it and refuses to overwrite an existing file. The timeout defaults to eight seconds. Zero disables it.

## Desktop bridge

Page scripts use `window.desktop.invoke(command, args, options)`. The Tauri adapter in `bridge/host.js` forwards the original arguments, including binary buffers and headers. Wry injects its transport before the page loads. For older P1 assets with `desktop.js` and no `host.js`, Wry also supplies the previous `__TAURI__.core.invoke` entry.

Wry sends JSON calls with a per-page request ID. Each promise receives one result or error. Set `options.timeoutMs` for a per-call deadline. The CLI deadline applies to the entire render. Wry listeners can subscribe with `window.desktop.on('host-ready', handler)` before the load event and call the returned function to unsubscribe. Page closure or a final reply retires outstanding calls and subscriptions.

## Verify and compare

```sh
cargo test --locked --manifest-path src-native/Cargo.toml
node --test tests/ipc.mjs
node tests/native-ipc.mjs
node tests/native-svg.mjs "/Applications/draw.io Tauri.app/Contents/MacOS/drawio-tauri"
```

The IPC tests cover out-of-order replies in isolated JS contexts and concurrent calls in real WebViews.

For the SVG comparison, pass the path of the matching Tauri executable. The optional second argument selects the candidate executable. The third sets an even round count, with zero for correctness checks only.

The script runs both hosts on the same inputs. It checks output equality apart from the random root ID and its references. It also checks invalid input, timeout and existing output handling. For each measured size it warms both hosts, then alternates their order over 18 rounds. Each sample covers process launch through exit. The JSON records milliseconds. The Wry host reads assets from disk and supports fewer operations. These timings compare the two complete export paths.

Use `node tests/benchmark.mjs "/Applications/draw.io Tauri.app"` to measure the desktop baseline separately. The ready marker precedes the delayed canvas sample. The RSS value covers the main process only.
