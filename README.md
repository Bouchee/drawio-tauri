# draw.io Tauri for macOS and Windows

An independent desktop client for editing `.drawio` files on Apple Silicon and Windows x64.
It runs draw.io 33.0.9 in WKWebView or WebView2. Rust handles local files,
recovery, native menus and command-line exports.

**Source release** · [Build instructions](BUILD.md) · [中文使用指南](docs/usage.zh-CN.md) · [四层目录与维护入口](docs/architecture.zh-CN.md) · [Releases](https://github.com/Bouchee/drawio-tauri/releases)

## Source layout

- **Upstream** — `drawio/` pins the official editor. `upstream/` verifies the signed desktop app, extracts its assets and applies focused patches.
- **Bridge** — `bridge/` connects the editor to Tauri commands and events.
- **Host** — `src-tauri/` owns desktop windows, native menus, local files, printing and the CLI.
- **Extensions** — `mcp/` contains the MCP host and its separately tracked upstream algorithms.

Desktop tests live in `tests/`. Packaging and integration scripts live in `scripts/`.

## Build

Install Xcode Command Line Tools, Rust stable, and Node.js with npm. Copy the
[official draw.io 33.0.9 app](https://github.com/jgraph/drawio-desktop/releases/tag/v33.0.9)
to `/Applications`. The build reads Fusion resources and the HTML export module from the signed app.
The finished client runs independently of Electron.

```sh
git clone --recurse-submodules --shallow-submodules https://github.com/Bouchee/drawio-tauri.git
cd drawio-tauri
npm ci
npm run build
# Open the DMG path printed by the build.
```

Drag **draw.io Tauri** to **Applications**. The disk image and its SHA-256 checksum are in `release/`.

Build the Windows x64 installer [on Windows](BUILD.md#windows-x64-installer-on-windows) or on the same Mac with `npm run build:windows`.
See [BUILD.md](BUILD.md#windows-x64-installer-from-macos) for prerequisites, installation scopes and CLI setup.
Both installers are built locally. GitHub releases contain source and build instructions.

## Working with diagrams

- Open and save local diagrams, import Visio and Mermaid files, and manage local shape libraries.
- Export SVG, PNG and vector PDF. The PDF dialog includes editable diagram data by default. Clear **Include a copy of my diagram** before sharing a PDF without its source.
- Recover unsaved work after a crash. Automatic backup keeps the previous version by default. Set the draft interval to zero to disable draft writes.

Saving an editable PDF rewrites the document. Keep the original if it contains signatures or third-party annotations.

## Command line

After copying the built app to `/Applications`, run these commands in a logged-in macOS desktop session.

```sh
app="/Applications/draw.io Tauri.app/Contents/MacOS/drawio-tauri"
"$app" -x -o diagram.svg diagram.drawio
"$app" -x -a -e --crop -o diagram.pdf diagram.drawio
"$app" -xr -k -f svg -o exports diagrams
```

The last command walks subdirectories. With `-k`, a conflict with `diagram.svg` creates `diagram-1.svg`, then `diagram-2.svg`, and so on. Without `-k`, exports can replace existing files.

## Scope and attribution

This fork supports bundled plugins, optional Google Fonts,
local templates, viewer links and embedding. Restart after changing plugins or Google Fonts.
URL imports ask for confirmation before downloading. The client does not install external plugins
or application updates. For other platforms, see
[draw.io Desktop](https://github.com/jgraph/drawio-desktop).

This project is independent of JGraph. The Tauri desktop code and native
Rust MCP host use [GPL-3.0-only](LICENSE). The upstream draw.io MCP
drawing modules use [AGPL-3.0-only](mcp/LICENSE).
The [upstream editor](https://github.com/jgraph/drawio/tree/v33.0.9)
and third-party assets retain their respective licenses.

## Local MCP server

The macOS app includes a Rust stdio MCP server and a private Node.js runtime.
On Windows, select MCP during setup to install both. In Magpie, enter the quoted
path to `drawio-mcp.exe` in the installation directory without arguments.
On macOS, use `/Applications/draw.io Tauri.app/Contents/MacOS/drawio-mcp` as the command,
with no arguments. [Setup, tools and development](mcp/README.md).
