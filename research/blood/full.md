# Desktop host research · 26 December 2026

The earlier [SVG experiment](README.md) held the WebView constant. The [three-way run](three/README.md) used the upstream editor. This extension adds the native Mac menu, keyboard shortcuts, wheel events, recovery, backups, print preview, PDF output, and process measurements. The Windows run uses a different host.

## Apple Silicon

All three loaded the 33.0.9 Fusion editor. The Blood program reads and saves diagrams, checks the opening bytes, and uses the existing JavaScript bridge. AppKit and WKWebView handle native events, menu rendering and PDF capture. The native menu uses the upstream menu payload and translations. Unsupported commands are still possible. The prototype is single-document and lacks complete recent-file, library, updater and MCP support. Its backup and draft paths are local sidecars. Use disposable test copies only.

The test opened a temporary Grid.drawio with one vertex. Select All, Duplicate, Undo, Save left one vertex. Redo and Save produced two. A second duplicate produced four. After waiting for the draft we terminated just the fixture process. The next process showed the upstream draft dialog. Edit and Save restored four vertices in all three applications. Reading the XML checked the saved positions. The backup contained the previous two vertices. The Cmd-P dialog showed a preview without sending a job. PDFKit reported a single 612 by 792 point page with the two original labels in each CLI export.

The menu inspection used accessibility trees, not every menu action. All displayed File, Edit, View, Arrange, Window and Help. The Electron updater and some system menu items differ. Cmd-M on selected cells opened the data panel in all three. Default line wheel behavior varied across runs. In the repeated sequence the two WKWebView hosts zoomed twice then returned to 100%. Electron scrolled at 100%. Ctrl-wheel zoomed all three. The macOS test used CGEvent, without physical hardware. No speculative wheel patch was applied.

Each memory trial used the same four-shape local drawing. The order rotated over three rounds. After the first large window appeared we waited four seconds, then summed macOS footprint's phys_footprint across four processes. Electron helpers came from the process tree. WebKit services were identified from the new GPU, WebContent and Networking processes during each isolated launch. The sum is an estimate and may count shared memory more than once. The window timer includes launching a small Swift observer and does not measure editor readiness.

| Median | Electron | Rust + Tauri | Blood |
|---|---:|---:|---:|
| Window visible, ms | 392 | 298 | 327 |
| Process footprint, MiB | 460.35 | 403.83 | 380.33 |

[Raw samples](memory.json) include all PIDs and byte counts. The benchmarks used the fixed Tauri release and a local Blood research build. There is no basis here for a language-level performance claim.

## Windows

The [WebView2 test](windows/README.md) used a C# container and a Blood WebAssembly module. The module validates the saved bytes. The editor performed selection, duplication, undo, redo and save. A new process rendered two shapes at x=160 and x=170. It did not test native Windows Blood, native Windows menus or a portable Windows installer. Separate Windows CLI tests verified the Tauri numbering and transparent SVG fixes against Electron.

## Build and scope

Run build-app.sh with an absolute path to the prepared dist directory. This run used the separate fix/cli-check worktree's dist so both hosts received the same SVG fix. Build locally with Blood 0.0.23 and Apple's developer tools. Open the bundle to choose a test copy. Its executable accepts a .drawio path, optionally followed by a fresh .svg or .pdf output. The export buffer is limited to 4 MiB. This is a local experiment with ad hoc signing. Do not distribute the upstream app resources.
