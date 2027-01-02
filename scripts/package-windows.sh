#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
target=x86_64-pc-windows-gnu
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc
manifest=mcp/native/Cargo.toml
assets=src-tauri/target/win-assets
mkdir -p "$assets"
cargo build --locked --manifest-path "$manifest" --release --target "$target" --bin drawio-mcp
cargo run --locked --manifest-path "$manifest" --example bundle -- "$assets" --windows
rustc --edition=2021 --target "$target" -C linker="$CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER" -C opt-level=s -C strip=symbols src-tauri/windows/cli.rs -o src-tauri/target/cli.exe
node scripts/windows-installer.mjs
node_modules/.bin/tauri build --target "$target" --bundles nsis
release=release
hash=(shasum -a 256)
if command -v sha256sum >/dev/null; then hash=(sha256sum); fi
name=$(node -p 'require("./src-tauri/tauri.conf.json").productName')
version=$(node -p 'require("./src-tauri/tauri.conf.json").version')
file="${name}_${version}_x64-setup.exe"
mkdir -p "$release"
if [[ -e "$release/$file" || -e "$release/$file.sha256" ]]; then
  release=$(mktemp -d release/build.XXXXXXXX)
fi
cp "src-tauri/target/$target/release/bundle/nsis/$file" "$release/"
(cd "$release" && "${hash[@]}" "$file" | tee "$file.sha256")
echo "Created $release/$file"
