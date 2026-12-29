#!/bin/bash
set -euo pipefail
app=$(cd "$1" && pwd -P)
tmp=$(mktemp -d "$PWD/src-tauri/target/live.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
cp -R dist "$tmp/web"
printf '\n' >> "$tmp/web/desktop.js"
cat examples/fixture.js >> "$tmp/web/desktop.js"
TAURI_CONFIG=$(node -p 'JSON.stringify({build:{frontendDist:process.argv[1]}})' "$tmp/web") cargo build --locked --manifest-path src-tauri/Cargo.toml
fixture="$tmp/Fixture.app"
mkdir -p "$fixture/Contents/MacOS"
cp "$app"/Contents/MacOS/{drawio-js,drawio-mcp} src-tauri/target/debug/drawio-tauri "$fixture/Contents/MacOS/"
ln -s "$app/Contents/Resources" "$fixture/Contents/Resources"
cargo build --locked --features tauri-editor --target-dir target/tauri-mcp --example check
timeout 60 target/tauri-mcp/debug/examples/check "$fixture" --live
