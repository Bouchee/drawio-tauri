# Building on Apple Silicon

## Prerequisites

- An Apple Silicon Mac with Xcode Command Line Tools, Git, Rust stable and Node.js with npm.
- The official [draw.io 33.0.9 macOS app](https://github.com/jgraph/drawio-desktop/releases/tag/v33.0.9).
  Copy `draw.io.app` from the disk image to `/Applications`.

Both platforms use the web assets from their signed desktop release. The build
checks the signature, version and SHA-256 of each extracted file. It checks
ElectronApp.js against the pinned editor and reuses its file actions, recent
files, PDF autosave and menu events. Menus.js supplies desktop preferences,
Help and zoom actions. The signed app supplies menu-labels.js, app-menu.js,
company-storage.js, export-title.js, print-options.js, context-menu.js and html-export.js. The editor's own
PrintDialog handles print and PDF options, presets and preview. The signed
getPrintOptions function supplies paper dimensions and orientation. macOS
passes the rendered PDF sheets to PDFKit. Windows calls WebView2 ShowPrintUI with
COREWEBVIEW2_PRINT_DIALOG_KIND_SYSTEM to open the Windows print dialog.
CSS sets the page layout. The printer driver controls paper preferences.
The signed main process supplies the native close prompt and button order. ElectronApp.js supplies the PDF reader fallback and desktop dialog flags. Keep extracted resources out of source releases.

Before running Cargo directly, run `npm run prepare:web`. It extracts the editor
keys from the signed company-config.js for Rust. Review any key changes before
updating the allowlist digest in upstream/extract.mjs. The native loader retains
its source permissions and separate desktop settings.
When updating the editor, start with [upstream/prepare.mjs](upstream/prepare.mjs) and check the extraction boundaries in [upstream/patches/](upstream/patches/).
Run the asset tests against the new release on both platforms. Verify native
menus with a blank window, a bound file and a modal dialog.
If the official app is elsewhere, set `DRAWIO_FUSION_APP` to its full `.app` path.

The build uses macOS disk image tools and SetFile from Xcode Command Line Tools.
Keep the volume name and background path in sync with scripts/dmg-layout.bin.
If the output already exists, use the new release/build.* directory printed by the build.

## Get the source

For the current branch, follow the [README](README.md).
For the 33.0.9 source archive, verify SHA256SUMS, extract the archive
and fetch the matching editor before proceeding to **Build and run**.

```sh
shasum -a 256 -c SHA256SUMS
tar -xzf drawio-tauri-33.0.9-source.tar.gz
cd drawio-tauri-33.0.9
git clone --depth 1 --branch v33.0.9 https://github.com/jgraph/drawio.git drawio
test "$(git -C drawio rev-parse HEAD)" = cdf72adce764bcc945fab900b1213df3013418ec
```

The packaging step builds the locked Rust MCP crate and verifies SHA-256 digests of the
Node.js 24.24.0 ARM64 distribution and upstream shape index. Network access
is required on the first build. The package includes the runtime license.
The app is signed again after installing the helpers. The stdio smoke test
runs before DMG creation.

## Build and run

Run from the project root. Check the editor revision before building.

```sh
test "$(cat drawio/VERSION)" = "$(node -p "require('./package.json').version")" || exit 1
npm ci
npm run build
app="src-tauri/target/aarch64-apple-darwin/release/bundle/macos/draw.io Tauri.app"
node tests/assets.mjs dist "$app"
open "$app"
```

The local build uses an ad hoc signature and has no Apple notarization.
Use `npm start` to run a development build.

## Disk image (current branch)

`npm run build` creates both the app bundle and a compressed disk image.
To package an existing release build again, run `npm run postbuild`.

```sh
cd release  # For repeated builds, use the printed output directory.
shasum -a 256 -c drawio-tauri-33.0.9-macos-arm64.dmg.sha256
open drawio-tauri-33.0.9-macos-arm64.dmg
cd ..
```

Drag the application to Applications and eject the volume.
The disk image contains local Fusion resources. Keep it out of public source releases.

## Verification

```sh
npm test
npm --prefix mcp test
npm run smoke
node tests/cli.mjs "$app/Contents/MacOS/drawio-tauri"
```

The window and export tests require a macOS desktop session. The smoke test
opens temporary diagrams, uses a private pasteboard and terminates a test process
to verify draft recovery. It substitutes file pickers and close confirmations.

## Windows checks for both hosts

On the migration branch, prepare the editor assets and install the Windows GNU target and MinGW-w64. Run `npm run check:windows` from the repository root. It checks both hosts and both MCP client configurations with `--locked --all-targets`. The Tauri check skips installer resources. Any failed check fails the command.

To check the [standalone build](docs/native.md#check-a-standalone-build), run `node tests/native-standalone.mjs`. This prepares assets and checks the native programs in a temporary copy without `src-tauri/`.

For each migration step, verify linking and run the affected tests on both a Mac and a Windows x64 desktop. Record the compiler checks, test runs and actual export results separately. See the [standalone CLI instructions](docs/native.md) for the WebView2 runtime checks.

## Windows x64 installer on Windows

Use Windows x64 with Git Bash, Node.js, npm, the Rust GNU toolchain, and MinGW-w64.
Put Git Bash and the MinGW-w64 compiler, assembler and resource compiler on PATH.
Install the signed Windows edition of draw.io 33.0.9. Keep the drawio submodule at the pinned revision.

Run these commands in PowerShell. Adjust the installation directory if needed.

```powershell
$env:DRAWIO_FUSION_APP = 'C:\Program Files\draw.io'
$env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu'
npm ci
npm run prepare:web
npm test
npm run smoke -- --windows
npm run build:windows
```

The build checks the publisher, product version, signed archive header hash and individual resource hashes.
If verification fails, check the installation path and version. The build requires the original signed files.
The installer and checksum are in `release/`. The Windows smoke test checks shortcuts, wheel classification, unsaved changes, libraries, synchronization, imports, and editable PDF export. Add --close-only for the shorter close and keyboard checks.

## Windows x64 installer from macOS

Use the same signed Fusion input and npm dependencies as above. On the Mac, run:

```sh
brew install mingw-w64 makensis
rustup target add x86_64-pc-windows-gnu
npm run build:windows
```

Find the unsigned NSIS installer and SHA-256 file in `release/`. The first build downloads
the Tauri CLI 2.13.1 NSIS template and verifies its SHA-256 before applying the installer changes.
Setup requests the highest available privileges. Current-user installation is the default.
The all-users option requires administrator privileges. Windows needs WebView2.
Setup can download the runtime if missing.

For a new installation, setup selects only the Open with entry.
Personal installations use the current account's local application folder.
All-users installations offer a folder chooser. Upgrades retain the saved options for the selected scope.

Select MCP to install the server and its private Node.js runtime together.
The 16 tools do not require a system Node.js installation. Configure Magpie to launch `drawio-mcp.exe` from the installation directory
without arguments. Run both programs in the same Windows logon session.

The optional PATH entry exposes `drawio-tauri` and, when installed, `drawio-mcp` through
the bin directory. Open a new terminal after setup. Registering the .drawio file type adds
an Open with entry. Setting the default requires confirmation in Windows Settings.

Silent installation supports `/S /CurrentUser` or `/S /AllUsers` with `/MCP=1 /ADDPATH=0 /ASSOCIATE=0`.
Set each flag to 0 or 1. Omitted flags keep the previous choices in the selected scope.
