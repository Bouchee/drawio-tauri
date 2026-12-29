# draw.io for macOS and Windows

A Rust desktop app with the familiar [draw.io](https://github.com/jgraph/drawio) Fusion editor. Work offline, save diagrams locally and open your existing `.drawio` files.

## What sets it apart

- **Runs without Electron.** The app uses the system web engine on each platform, WKWebView on macOS and WebView2 on Windows.
- **AI edits the diagram you’re working on.** Through the [local MCP server](mcp/README.md#native-editor-builds), your assistant can see your selection and unsaved changes. Ask it to connect “Review” to “Approved” and label the arrow “Yes”. You can see the result immediately and undo it in one step.
- **One PDF for reading and editing.** Export sharp vector graphics with searchable text, including Chinese labels. Embed the diagram so anyone with draw.io can reopen the same PDF and edit the shapes and connectors.
- **Batch exports.** Turn a whole folder of diagrams into SVG, PNG or PDF files from the command line.

## Everyday editing

Open diagrams side by side and copy shapes and connectors between windows. Recover drafts after a crash, keep the previous version when you save and review changes made by another app.

## Getting started

Build from source for [Apple Silicon Macs](docs/native.md#build-and-run) or [Windows x64](docs/native.md#windows-x64) · [Tauri 版中文使用指南](docs/usage.zh-CN.md)

## Project and licenses

This project is independent of JGraph. The [Rust app](docs/native.md), [Tauri edition](BUILD.md) and Rust MCP server use [GPL-3.0-only](LICENSE). The [draw.io MCP drawing modules](https://github.com/jgraph/drawio-mcp) use [AGPL-3.0-only](mcp/LICENSE). The editor and third-party assets retain their respective licenses.
