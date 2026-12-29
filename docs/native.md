# Native editor and command-line export on macOS and Windows x64

The native Rust executable runs the draw.io 33.0.9 editor in a Wry WebView hosted by Tao. It shares the export options, output handling, platform font lookup and vector PDF capture with the Tauri app. It runs independently of Tauri.

## Editor windows

Start without arguments or use `-c` for a blank Fusion window. Pass one or more local paths to open separate windows. **File → Open** switches the document in the current window. **New** opens a separate window. A copy includes your unsaved edits and needs its own filename. The editor supports draw.io and XML diagrams, plus PNG, SVG and PDF files with embedded diagram data.

Use **Save** to update a diagram or **Save As** to work on a copy. The editor checks for external changes before writing. If both copies changed, save your edits under a different name to keep both versions. By default, replacing an existing file keeps the previous version in a sibling file named `.$filename.bkp`. This file also contains diagram data.

Save, cancel or discard changes before closing or switching diagrams. During quit, the editor asks about one modified window at a time. Cancelling or failing to save stops the remaining close requests. Windows you already closed stay closed.

The macOS app bundle receives document URLs through Launch Services. On Windows, later launches forward local paths to the same executable, asset directory and profile in the current logon session. Opening a file again creates another window. The `-x` export path runs independently in a hidden window. This build does not register file associations.

## PDF and printing

Choose **Export as → PDF** to create a vector PDF. Select **Include a copy of my diagram** to reopen the exported diagram for editing. The export keeps your original diagram open. Choose a different destination from the source file.

Open an editable PDF and choose **Save** to update it in place. The editor restores export settings such as cropping, scale and border. PDF autosave starts off and has a separate preference. A PDF without embedded diagram data cannot be opened as a diagram.

Choose **Print** or press Command+P on macOS or Ctrl+P on Windows. Check the pages in Fusion before opening the system print panel. Cancel the panel to return to the diagram.

## Menus and shortcuts

macOS uses the system menu bar for the focused editor. Windows uses the Fusion menu inside each window. Use Command on macOS and Ctrl on Windows with N, O, S, Shift+S, W or Q to create, open, save, save as, close or quit. The View menu switches full screen on macOS. Use F11 on Windows.

When editing a label, Undo stops at the beginning of its text history. Finish editing the label to undo changes to the diagram. Interface Size adjusts the WebView separately from the canvas zoom.

## Links and fonts

Links to pages and shapes stay inside the diagram. For HTTP, HTTPS and mailto links, check the address in the system dialog before choosing OK. Cancel keeps the link closed. URLs with credentials are rejected.

Returning to an editor window refreshes its local font choices. An open font picker keeps your typed text. If the refresh fails, the last available list stays in use.

## Scrolling and image menus

By default, the mouse wheel zooms the canvas. Hold Alt to scroll vertically or Shift to scroll horizontally. Precision scrolling pans the canvas. macOS supplies the device precision flag. Windows uses Fusion's gesture detection, so the result depends on the device driver.

Set `zoomWheel` to `false` in the editor configuration to scroll with the mouse wheel. Restart the editor to apply the change. The editor keeps Fusion preferences in its WebView profile. Command-line exports use private sessions.

While editing a rich-text label, right-click an embedded image to copy or save it. Save Image As writes a separate image. It does not change the open diagram's file binding. Ordinary WebView downloads stay disabled.

## Clipboard

Use Copy, Cut and Paste to move editable selections between windows. Paste preserves the graph when the clipboard also contains a preview. If an application supplies a bitmap with placeholder HTML, the editor uses the bitmap. Use Copy as Image to share the selection as a PNG.

The Cut menu action waits for the clipboard write before removing cells. For a system cut event, the WebView reports whether it accepted the data. It cannot confirm the final system write. Use Undo to recover a cut selection.

## Draft recovery

The editor checks for changes every five seconds by default and when a window loses focus. A crash can still lose edits made since the last successful snapshot. After an interruption, reopen a saved diagram to review its draft. Untitled drafts open in separate windows at startup. Review the recovered contents before saving. A live window keeps its own draft locked. Unreadable drafts remain on disk.

Saved diagrams use adjacent `.$filename.dtmp` files with numbered variants for concurrent edits. They contain diagram XML and may sync to other devices. Untitled drafts use `io.github.bouchee.drawio.native/drafts` under the user's Application Support directory on macOS or local application data on Windows. Set `DRAWIO_NATIVE_DATA_DIR` to an absolute directory to isolate the untitled drafts for testing. Use temporary diagrams to isolate adjacent drafts as well.

## Build and run

Run the commands from the repository root. Follow the [Mac build prerequisites](../BUILD.md). For a fresh checkout, prepare the web assets first.

```sh
git submodule update --init drawio
npm ci
DRAWIO_FUSION_APP=/Applications/draw.io.app npm run prepare:web
```

Use the location of the official draw.io app on your Mac. You can also use a matching prepared directory with `--dist /path/to/dist`. Use only trusted assets. The editor receives the input document.

```sh
cargo build --release --locked --bins
exe=target/release/drawio-native
"$exe"
"$exe" "my diagram.drawio" "second diagram.drawio"
"$exe" --help
"$exe" -x --timeout 8 -o output.svg input.drawio
"$exe" -x -p 1 -t --width 1600 -o first.png input.drawio
"$exe" -x -a -e --crop -o pages.pdf input.drawio
"$exe" -xr -k --timeout 60 -f pdf -o exports diagrams
```

**Existing output files are replaced by default.** Use `-k` to keep them and number new exports. The default per-file timeout is now 0 (unlimited). Set `--timeout` in seconds for unattended jobs. Earlier single-file builds refused existing targets and used an eight-second timeout.

Export PDF (default), PNG, JPG/JPEG, SVG, XML, HTML or JSON. A single output file's extension takes precedence over `-f`. Recursive batches preserve relative paths. An individual render failure leaves subsequent jobs in the queue. Exit codes are 0 for success, 1 for file or conversion errors and 2 for argument errors. See the [CLI examples](../docs/usage.zh-CN.md).

The executable first looks for a trusted `dist/` next to the binary, then uses the build checkout's `dist/`. An explicit `--dist` takes precedence. Run `npm run prepare:web` before starting either mode.

## Check a standalone build

The root Cargo package builds `drawio-native` and `drawio-mcp` from [src/](../src).
Both use the same library for file storage and local IPC. The desktop and client
share a lockfile. Run `cargo run --locked` to launch the editor after preparing
the assets. Neither program requires `src-tauri/`. The legacy host retains its
own manifest for comparison.

After installing the prerequisites above, set `DRAWIO_FUSION_APP` to an absolute
path and run the following check from the repository root.

```sh
node tests/native-standalone.mjs
```

This check creates a temporary source tree without the old host or previous build
outputs. It prepares and checks Fusion assets, verifies that preparation never
creates `src-tauri/`, and runs Cargo checks for the editor and paired client.
Use the desktop tests below to verify the linked programs in a logged-in session.

In a standalone checkout use `npm run prepare:web`. The full checkout also generates
the Tauri configuration keys and window bounds. Reserve `npm test`, `npm run smoke`
and `npm run check:windows` for the full checkout.

## Windows x64

Use the [Windows build prerequisites](../BUILD.md) and a signed draw.io installation matching the pinned editor. Run these commands in PowerShell.

```powershell
git submodule update --init drawio
npm ci
$env:DRAWIO_FUSION_APP = 'C:\Program Files\draw.io'
npm run prepare:web
$env:CARGO_BUILD_TARGET = 'x86_64-pc-windows-gnu'
node tests/native-standalone.mjs
$build = cargo build --locked --release --bins --message-format=json
if ($LASTEXITCODE) { throw 'Native build failed' }
$loader = $build | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object {
  $_.reason -eq 'build-script-executed' -and $_.package_id -like '*#webview2-com-sys@*'
}
if (@($loader).Count -ne 1) { throw 'Expected one WebView2 loader' }
$exe = 'target\x86_64-pc-windows-gnu\release\drawio-native.exe'
Copy-Item (Join-Path $loader.out_dir 'x64/WebView2Loader.dll') (Split-Path $exe)
& $exe "my diagram.drawio"
& $exe -x --timeout 20 -o first.svg input.drawio
node tests/native-window.mjs $exe
node tests/native-ipc.mjs $exe
node tests/cli.mjs $exe
```

Keep `WebView2Loader.dll` alongside the GNU executable. For a debug build, use its own build output and debug directory. When moving the binary, also supply the prepared assets. Run WebView2 tests in a signed-in desktop session. A non-interactive SSH shell can fail with an invalid window handle (0x80070578). WebView2 initialization can block before the event loop checks `--timeout`. Use an external process deadline for unattended tests.

## Live canvas over MCP

The default build pairs the client with the native editor. The legacy packaging
scripts select `--features tauri-editor --target-dir target/tauri-mcp` to build
a separate client for Tauri.
Keep the two executables together in a dedicated directory. On Windows use the
corresponding `.exe` files and keep WebView2Loader.dll beside them.

```sh
cargo build --locked --bins
node tests/native-live.mjs target/debug/drawio-native read
node tests/native-live.mjs target/debug/drawio-native edit
node tests/native-live.mjs target/debug/drawio-native undo
```

Run these checks from the repository root after preparing the web assets.
Keep the desktop unlocked so the temporary Fusion windows can receive focus.
Each check starts a private copy of the editor, opens temporary documents and
communicates over the paired client's standard input and output.

To use the pair directly, launch `drawio-native --dist /absolute/path/to/dist`
and use the adjacent `drawio-mcp` as the stdio command. Give different installations
separate binary directories. A different profile alone does not isolate the endpoint.
The [seven live tools](../mcp/README.md#live-canvas-reads-030) operate on the
most recently focused editor, including unsaved changes. They require no JS worker.
Drawing and shape search still need the [packaged resources](../mcp/README.md).

Read the current revision before writing. On a conflict or timeout, read the page
again before deciding whether to make another edit. A batch is one undo step.
Undo only applies while the latest MCP edit is still at the top of that document's
history. Normal autosave and recovery settings apply.

## Desktop bridge

Page scripts use `window.desktop.invoke(command, args, options)`. The Tauri adapter in `bridge/host.js` forwards the original arguments, including binary buffers and headers. Wry injects its transport before the page loads. For older P1 assets with `desktop.js` and no `host.js`, Wry also supplies the previous `__TAURI__.core.invoke` entry.

Each window owns its WebView, request sequence, document IDs and recovery choices. The editor receives a document handle from `ready` or the system picker. Use its ID for reads, writes, change detection and refresh. Closing a handle retires its ID. The editor receives `close-requested` before a normal window close.

For exports Wry creates a fresh page per job. It handles `cli_job`, `cli_done`, `report`, `local_fonts` and `capture_pdf`. It sends JSON calls with a per-page request ID. Each promise receives one result or error. Set `options.timeoutMs` for a per-call deadline. The CLI deadline applies to one file. Wry listeners can subscribe with `window.desktop.on('host-ready', handler)` before the load event and call the returned function to unsubscribe. Page closure or a final reply retires outstanding calls and subscriptions.

## Verify and compare

```sh
cargo test --locked
cargo build --locked --bins
node --test tests/ipc.mjs tests/policy-sync.mjs
node tests/native-files.mjs target/debug/drawio-native
node tests/native-window.mjs
node tests/native-pdf.mjs target/debug/drawio-native
node tests/native-recovery.mjs target/debug/drawio-native
node tests/native-menu.mjs target/debug/drawio-native
node tests/native-clipboard.mjs target/debug/drawio-native
node tests/native-links.mjs target/debug/drawio-native
node tests/native-pointer.mjs target/debug/drawio-native
node tests/native-ipc.mjs
node tests/cli.mjs target/release/drawio-native
```

For a side-by-side comparison, pass the Tauri binary as the second argument to
`native-files.mjs` and `native-pdf.mjs`. Run
`node tests/native-svg.mjs <tauri-binary> <native-binary> 0` for SVG comparison.

The menu, file and recovery tests require a **debug** native executable. The recovery test terminates its own isolated editor process after verifying draft writes, then restarts it. Each test supplies temporary picker responses via `DRAWIO_TEST_DIR/picks.json` and exercises real file I/O. The optional Tauri executable checks the saved files independently. On Windows, pass the corresponding `.exe` paths. Release builds always use the system file picker.

The links test intercepts external requests in a temporary editor and checks navigation and the font picker. Verify the system confirmation and browser separately with a loopback URL.

The PDF test checks the exported files and intercepts the last call to the system print panel. Set `DRAWIO_PDF_ARTIFACTS` to an existing temporary folder to keep output samples. Separately verify the system panel in two test windows. Cancel each time and check that the original diagram remains editable.

The pointer test uses synthetic events, a temporary profile and a picker queue. Check physical wheel and trackpad behavior separately, including the first gesture after switching windows.

The clipboard test uses synthetic events and an isolated clipboard stub. A separate system clipboard test replaces the current clipboard contents. Use only disposable samples for that check.

The menu test checks Fusion actions, keyboard handling, modal dialogs and the saved files. Check system shortcuts separately in a signed-in session with two modified diagrams. Save the front diagram, verify that the other file is unchanged and repeat after switching windows.

The window test uses a temporary copy of `dist` to exercise editing and the unsaved changes dialog. The IPC tests cover out-of-order replies in isolated JS contexts and concurrent calls in real WebViews.

For the SVG comparison, pass the path of the matching Tauri executable. The optional second argument selects the candidate executable. The third sets an even round count, with zero for correctness checks only.

The script runs both hosts on the same inputs. It checks output equality apart from the random root ID and its references. It also checks invalid input, timeout and existing output handling. For each measured size it warms both hosts, then alternates their order over 18 rounds. Each sample covers process launch through exit. The JSON records milliseconds. The Wry host reads assets from disk. These timings compare the two complete export paths.

Use `node tests/benchmark.mjs "/Applications/draw.io Tauri.app"` to measure the desktop baseline separately. The ready marker precedes the delayed canvas sample. The RSS value covers the main process only.
