# Building on Apple Silicon

## Prerequisites

- An Apple Silicon Mac with Xcode Command Line Tools, Git, Rust stable and Node.js with npm.
- The official [draw.io 33.0.6 macOS app](https://github.com/jgraph/drawio-desktop/releases/tag/v33.0.6).
  Copy `draw.io.app` from the disk image to `/Applications`.

The public editor sources omit the Fusion theme. The build verifies the official
app's signature, version and resource hashes before copying the required frontend
files and the HTML export module into the local build. The source release contains no extracted Fusion files.
If the official app is elsewhere, set `DRAWIO_FUSION_APP` to its full `.app` path.

The build uses macOS disk image tools and SetFile from Xcode Command Line Tools.
Keep the volume name and background path in sync with scripts/dmg-layout.bin.
If the output already exists, use the new release/build.* directory printed by the build.

## Get the source

For the current branch, follow the [README](README.md).
For the 33.0.6 source archive, verify SHA256SUMS, extract the archive
and fetch the matching editor before proceeding to **Build and run**.

```sh
shasum -a 256 -c SHA256SUMS
tar -xzf drawio-tauri-33.0.6-source.tar.gz
cd drawio-tauri-33.0.6
git clone --depth 1 --branch v33.0.6 https://github.com/jgraph/drawio.git drawio
test "$(git -C drawio rev-parse HEAD)" = d2c1132c3aa9419de52377d4e80412d9f55578e0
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
node src/test/assets.mjs dist "$app"
open "$app"
```

The local build uses an ad hoc signature and has no Apple notarization.
Use `npm start` to run a development build.

## Disk image (current branch)

`npm run build` creates both the app bundle and a compressed disk image.
To package an existing release build again, run `npm run postbuild`.

```sh
cd release  # For repeated builds, use the printed output directory.
shasum -a 256 -c drawio-tauri-33.0.6-macos-arm64.dmg.sha256
open drawio-tauri-33.0.6-macos-arm64.dmg
cd ..
```

Drag the application to Applications and eject the volume.
The disk image contains local Fusion resources. Keep it out of public source releases.

## Verification

```sh
npm test
npm --prefix mcp test
npm run smoke
node src/test/cli.mjs "$app/Contents/MacOS/drawio-tauri"
```

The window and export tests require a macOS desktop session. The smoke test
opens temporary diagrams, uses a private pasteboard and terminates a test process
to verify draft recovery. It substitutes file pickers and close confirmations.
