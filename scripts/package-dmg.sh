#!/bin/bash
set -euo pipefail
name=$(node -p 'require("./src-tauri/tauri.conf.json").productName')
version=$(node -p 'require("./src-tauri/tauri.conf.json").version')
app="src-tauri/target/aarch64-apple-darwin/release/bundle/macos/$name.app"
release=release
file="drawio-tauri-$version-macos-arm64.dmg"
if [[ -e "$release/$file" || -e "$release/$file.sha256" ]]; then
  release=$(mktemp -d release/build.XXXXXXXX)
fi
mkdir -p "$release"
tmp=$(mktemp -d)
mount="$tmp/volume"
mounted=false
cleanup() {
  if $mounted; then hdiutil detach "$mount" || return 1; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
mcp=(--locked --features tauri-editor --target-dir target/tauri-mcp)
cargo build "${mcp[@]}" --release --target aarch64-apple-darwin --bin drawio-mcp
cargo run "${mcp[@]}" --example bundle -- "$app"
codesign --verify --strict --deep "$app"
cargo run "${mcp[@]}" --example check -- "$app" --symlink
mkdir -p "$tmp/Standalone.app/Contents/MacOS"
cp "$app/Contents/MacOS/drawio-mcp" "$tmp/Standalone.app/Contents/MacOS/"
cargo run "${mcp[@]}" --example check -- "$tmp/Standalone.app" --pages

# Finder resolves the layout's background alias by volume name and relative path.
[[ "$name" == "draw.io Tauri" ]]
hdiutil create -size 512m -fs HFS+ -volname "$name" "$tmp/stage.dmg"
mkdir "$mount"
hdiutil attach -nobrowse -mountpoint "$mount" "$tmp/stage.dmg"
mounted=true
cp src-tauri/icons/dmg-background.png "$mount/.background.png"
cp src-tauri/icons/icon.icns "$mount/.VolumeIcon.icns"
cp scripts/dmg-layout.bin "$mount/.DS_Store"
ditto "$app" "$mount/$name.app"
ln -s /Applications "$mount/Applications"
SetFile -a C "$mount"
hdiutil detach "$mount"
mounted=false
hdiutil convert -quiet "$tmp/stage.dmg" -format UDZO -o "$tmp/$file"
hdiutil verify -quiet "$tmp/$file"
(cd "$tmp" && shasum -a 256 "$file" > "$file.sha256")
mv -n "$tmp/$file" "$tmp/$file.sha256" "$release/"
(cd "$release" && shasum -a 256 -c "$file.sha256")
echo "Created $release/$file"
