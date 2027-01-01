# draw.io Tauri MCP

The Rust host is licensed under [GPL-3.0-only](../LICENSE). It handles the MCP protocol, tool catalog and references. It
parses pages with roxmltree, preserves mixed compressed and plain pages,
and shares disk commit, conflict and backup checks with the desktop editor.
The codec uses URI encoding, raw DEFLATE and Base64. The maximum inflated
size is 64 MiB per page, measured before URI decoding.

The three disk page tools and reference lookup work with the Rust executable
alone. The seven live tools communicate directly with the running desktop
editor. Creating or opening diagrams and searching shapes start a private
JavaScript worker on demand. It reuses the upstream drawing algorithms from
[jgraph/drawio-mcp](https://github.com/jgraph/drawio-mcp) under the included
[AGPLv3 license](LICENSE). For earlier Apache-licensed sources, see the
[Apache 2.0 license](../LICENSES/Apache-2.0.txt). ELK, libavoid and the shape index are local. No system
Node.js installation is required to use the packaged app.

## Windows installation

Select MCP in the installer. In Magpie, use the installed `drawio-mcp.exe`
as a stdio command without arguments. Quote paths containing spaces.
The MCP component includes its own Node.js runtime (`drawio-js.exe`) and
all 16 tools. The server only runs the copy beside `drawio-mcp.exe`.
A desktop-only installation omits both the server and the runtime.

## Live canvas reads (0.3.0)

The bundled host adds three read-only tools with empty arguments. They query the
last focused editor in the same installation. `get_active_document` returns
the title, path if saved, page, dirty flag and editing state. `get_current_page`
adds live mxGraphModel XML. `get_selection` adds selected IDs, labels, parents
and connector endpoints. Finish typing a label to commit it to the graph model.
An unavailable editor returns an error. Disk page tools still read saved files.

## Live edits (0.4.0)

Use the revision returned by a live read on every edit. Insert rectangles with
`insert_cells` (cells with label, x and y), move, resize, recolor or relabel
vertices with `update_cells` (cells with id and changed fields), and connect
vertices with `connect_cells` (source and target IDs). Use the returned revision
for the next operation. `undo` only reverts the most recent MCP transaction if
still on top. A new edit, changed target, or time-out requires a fresh read.
Normal editor autosave applies. Test these operations with the isolated fixture.

The live tool schemas and editor checks share [edits.json](../src-tauri/src/live/edits.json).
The editor validates the entire batch before changing the model. Send 1–100
cells per batch and keep the serialized arguments within 256 KiB. Positions
range from −100000 to 100000. Dimensions range from 1 to 100000. Labels
use at most 4096 UTF-16 code units. A read-only document still supports
live reads and Save As.

The editor accepts seven fixed operations over a private Unix socket on macOS
or a local named pipe on Windows. Both endpoints check the sibling executable
path and the user ID on macOS or logon session on Windows. Any client allowed
to run the bundled MCP may read and change unsaved diagrams. Only enable it for trusted clients.
No remote port or arbitrary script parameter is exposed.

After building, run `bash scripts/live-test.sh "$app"` from the repository
root to exercise unsaved changes in an isolated test editor.

## Configure a client

After installing the built app, use its absolute path as a single command.

```json
{
  "mcpServers": {
    "drawio": {
      "command": "/Applications/draw.io Tauri.app/Contents/MacOS/drawio-mcp",
      "args": []
    }
  }
}
```

For an existing Magpie drawio entry, set the local override after installation.

```sh
magpie library mcp here drawio "/Applications/draw.io Tauri.app/Contents/MacOS/drawio-mcp"
```

The open tools save XML and CSV diagrams or Mermaid sources under
`~/Drawio MCP`. Save imported Mermaid as .drawio before editing pages.
The create and page tools can write local files with your account permissions.
Only configure the service in trusted clients.

## Safe page edits

Supply `page` as a nonempty string. In-range indices take precedence over
names, then IDs. Numeric names and long IDs are supported. A model's XML
declaration is stripped before embedding it in a plain or compressed page.
New drawings default to owner-only mode (0600). Set sharing permissions
explicitly when another account needs access.

Before each `set_page`, read that page with `get_page` in the same connection.
A list or a read of a different page does not refresh the target. If the target
or file metadata changes, read it again and reconcile edits. The host checks
the current disk snapshot again at commit. Page writes check both the XML
envelope and expanded page XML before replacing a file or its backup.

Run `cargo run --locked --manifest-path mcp/native/Cargo.toml --example check -- "$app" --pages` to test two independent clients.
The DMG build runs these tests against a copy of the Rust host with no drawing worker.

## Development

Run `npm run build` at the repository root to package the complete app.
Test the installed bundle with `cargo run --locked --manifest-path mcp/native/Cargo.toml --example check -- "/Applications/draw.io Tauri.app"`.
The `--symlink` flag launches the host through a temporary symbolic link.
The optional `--open` flag opens three temporary examples and checks their
exported SVG geometry and text. Add `--restart` to stop the test worker and
verify that the same host starts a new one.
Run the native tests with `cargo test --locked --manifest-path mcp/native/Cargo.toml`.
Run the same check example with `--interop` to verify plain and compressed
pages and read-only embedded PNG and SVG files against the desktop CLI.
The nine local tool templates in `native/src/tools.json` describe native
file handling. The catalog shares XML options between open and create.
The update script shows changes to upstream tool declarations for review. The seven
live tools use the desktop IPC operation names. After changing edits.json,
run `npm run prepare:web` and rebuild both executables.
Run the drawing tests with `npm --prefix mcp test` or
`node --test mcp/mcp-tool-server/test/*.test.js`. The worker uses the shared
source directory directly. It needs no npm install or npm publishing credentials.

Use `magpie library mcp here drawio off` to restore the synced command.

## Update from upstream

From a clean full clone run `./mcp/update.sh` at the repository root.
The command fetches jgraph/drawio-mcp main and merges the shared algorithms, vendor files, license and
retained JavaScript sources and tests with Git subtree. It creates
local commits when files change. Resolve conflicts and run `git merge --continue`
or cancel with `git merge --abort`. Keep the merge history when pushing.
Review changes to the local adapter and rerun the tests before rebuilding.
New source and test files outside shared/ and vendor/ stop the update for review.
To include reviewed additions, pass their upstream paths together, for example
`./mcp/update.sh mcp-tool-server/src/new.js mcp-tool-server/test/new.test.js`.
Retained source modules, algorithm tests and test fixtures follow subsequent updates.
Routing uses a local worker thread and the bundled libavoid files. On timeout the
worker returns the supplied edges with a warning. Saving strips the temporary
edgeVersion style key so subsequent calls preserve existing routes.
The standalone JS MCP server, its package manifests and the browser editor
are excluded. The pinned shape index in
`native/examples/bundle.rs` is updated separately. A direct subtree pull of the full upstream would import unrelated apps.
The editor in drawio/ remains a separate submodule.

## Embedded diagrams

Use `list_pages` and `get_page` on a .drawio.png or .drawio.svg exported with a copy of the diagram.
Both formats are read-only. Save the diagram as .drawio before editing its pages.
