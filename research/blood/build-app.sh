#!/bin/bash
# Local research only. The upstream resources must not be redistributed.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
dist=${1:-"$root/dist"}
app="$root/release/DrawBlood.app"
test -f "$dist/index.html"
if [[ -e "$app" ]]; then echo "Already exists: $app" >&2; exit 1; fi
mkdir -p "$root/release"
stage=$(mktemp -d "$root/release/blood.XXXXXXXX")
bundle="$stage/DrawBlood.app"
mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Resources"
(cd "$here" && blood check && blood test && blood build --release -o "$bundle/Contents/MacOS/DrawBlood")
ditto "$dist" "$bundle/Contents/Resources/dist"
cp "$root/src-tauri/icons/icon.icns" "$bundle/Contents/Resources/"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>DrawBlood</string>
<key>CFBundleIdentifier</key><string>local.research.drawblood</string>
<key>CFBundleName</key><string>DrawBlood</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>icon.icns</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
</dict></plist>
PLIST
codesign --force --sign - "$bundle"
codesign --verify --deep --strict "$bundle"
mv "$bundle" "$app"
rmdir "$stage"
echo "$app"
