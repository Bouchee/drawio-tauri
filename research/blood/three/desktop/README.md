# Mac desktop checks

Use an unlocked test session with Accessibility and Screen Recording access. Close existing draw.io processes. The fixture apps use isolated preferences and disposable drawings. The recovery experiment deliberately stops the child processes without saving. Menu, scroll and dialog checks move input focus. Do not interact with the test windows during a run.

From this directory, provide the three executable paths in the order below.

```sh
src="$PWD"
blood=/Volumes/MACSSD/drawio-blood/release/DrawBlood.app/Contents/MacOS/DrawBlood
tauri="/Volumes/MACSSD/drawio-cli-check/src-tauri/target/aarch64-apple-darwin/release/bundle/macos/draw.io Tauri.app/Contents/MacOS/drawio-tauri"
electron="/Volumes/MACSSD/Applications/draw.io.app/Contents/MacOS/draw.io"
cd "$(mktemp -d)"
for helper in actions wheel dump; do swiftc "$src/$helper.swift" -o "$helper"; done
swiftc "$src/../duplicate.swift" -o duplicate
swiftc -parse-as-library "$src/../snap.swift" -o snap
python3 "$src/lab.py" memory "$blood" "$tauri" "$electron"
python3 "$src/lab.py" wheel "$blood" "$tauri" "$electron"
python3 "$src/lab.py" exercise "$blood" "$tauri" "$electron" | tee run.log
python3 "$src/lab.py" recovery "$blood" "$tauri" "$electron" "$(head -1 run.log)"
```

The recovery click assumes a 1200 × 800 test window, or 1200 × 832 in Blood. The script checks the frame and focus before sending it. Adapt it if the dialog layout changes. Compare the screenshots from the wheel run. The exercise run only checks the dialog and file lifecycle. Use inspect.swift with PDFKit to check PDF page sizes and labels. The tests never submit a print job.
