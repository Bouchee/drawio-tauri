# Windows WebView2 save guard experiment

A Windows Forms test host runs the draw.io 33.0.9 editor. Blood 0.0.23 targets WebAssembly. The module verifies the original bytes and checks UTF-8 before saving. The harness tests a valid save, a simulated same-length conflict and invalid bytes. The host independently checks the destination against its opening snapshot before replacement.

The JavaScript adapter supplies the desktop commands needed by a single fixture. The editor performs selection, duplication, undo, redo and save. C# owns WebView2, navigation, filesystem access and the test lifecycle. This experiment does not demonstrate native Blood compilation on Windows or full desktop compatibility.

## Reproduce

Build the guard on Apple Silicon with a local Blood compiler and a WebAssembly linker.

```sh
export BLOOD_WASM_LD="$(rustc --print sysroot)/lib/rustlib/aarch64-apple-darwin/bin/gcc-ld/wasm-ld"
cd wasm
blood check
blood test
blood lint
blood build wincheck --target wasm32-unknown-unknown --emit cdylib --release -o ../check.wasm
```

Use an empty Windows temporary directory with a local copy of the fixed 33.0.9 dist tree. Copy Host.cs, probe.js, sample.drawio, and check.wasm there. Place the x64 WebView2 loader and .NET Framework WebView2 WinForms and Core DLLs beside the executable. Use a Windows desktop session. The test replaces the temporary sample.drawio. Always start from a fresh fixture.

```bat
%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /platform:x64 /r:Microsoft.Web.WebView2.Core.dll /r:Microsoft.Web.WebView2.WinForms.dll /out:Host.exe Host.cs
start /wait "" Host.exe edit && start /wait "" Host.exe reopen
```

Check [the log](result/run.log), [the saved diagram](result/sample.drawio), [the first window](result/edit.png), and [the reopened window](result/reopen.png). An exception or missing completion signal returns a failure. Each process has a 25-second deadline. Tests use the editor action API. They do not simulate hardware input.
