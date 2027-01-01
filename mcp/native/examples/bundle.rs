use sha2::{Digest, Sha256};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
fn run(c: &mut Command) {
    assert!(c.status().unwrap().success(), "{c:?}")
}
fn verify(path: &Path, expected: &str) -> bool {
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path).unwrap(), &mut hash).unwrap();
    format!("{:x}", hash.finalize()) == expected
}
fn fetch(name: &str, url: &str, sha: &str) -> PathBuf {
    let dir = Path::new("mcp/native/target");
    let path = dir.join(name);
    if !path.exists() {
        let temp = tempfile::NamedTempFile::new_in(dir).unwrap();
        run(Command::new("curl")
            .args(["-fsSL", "--retry", "2", "-o"])
            .arg(temp.path())
            .arg(url));
        assert!(verify(temp.path(), sha), "checksum mismatch: {name}");
        temp.persist(&path).unwrap();
    } else {
        assert!(
            verify(&path, sha),
            "checksum mismatch, remove invalid cache: {}",
            path.display()
        )
    }
    path
}
fn main() {
    let app = std::path::absolute(env::args_os().nth(1).expect("app path")).unwrap();
    let windows = env::args_os().nth(2).as_deref() == Some(std::ffi::OsStr::new("--windows"));
    let (bin, out, node, sha, target) = if windows {
        (
            app.clone(),
            app.join("Resources/mcp"),
            "node-v24.24.0-win-x64",
            "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
            "x86_64-pc-windows-gnu",
        )
    } else {
        assert!(app.join("Contents/MacOS/drawio-tauri").is_file());
        (
            app.join("Contents/MacOS"),
            app.join("Contents/Resources/mcp"),
            "node-v24.24.0-darwin-arm64",
            "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
            "aarch64-apple-darwin",
        )
    };
    let suffix = if windows { ".exe" } else { "" };
    let ext = if windows { "zip" } else { "tar.gz" };
    let archive = fetch(
        &format!("{node}.{ext}"),
        &format!("https://nodejs.org/dist/v24.24.0/{node}.{ext}"),
        sha,
    );
    let index=fetch("search-index.json","https://raw.githubusercontent.com/jgraph/drawio-mcp/8b465de2f3a619014401651c8821c9935633c661/shape-search/search-index.json","4514828507e2a9233b1c36f49b96c042ef0f8243cbe33daed79bd1864754df41");

    if out.exists() {
        fs::remove_dir_all(&out).unwrap()
    }
    let server = out.join("mcp-tool-server");
    let vendor = server.join("vendor/libavoid");
    fs::create_dir_all(&vendor).unwrap();
    let js = bin.join(format!("drawio-js{suffix}"));
    let host = bin.join(format!("drawio-mcp{suffix}"));
    for (src, dest) in [
        (if windows { "node.exe" } else { "bin/node" }, js.clone()),
        ("LICENSE", out.join("NODE-LICENSE")),
    ] {
        if dest.is_symlink() || dest.exists() {
            fs::remove_file(&dest).unwrap()
        }
        run(Command::new("tar")
            .arg("-xOf")
            .arg(&archive)
            .arg(format!("{node}/{src}"))
            .stdout(Stdio::from(fs::File::create_new(dest).unwrap())));
    }
    #[cfg(unix)]
    run(Command::new("chmod").arg("755").arg(&js));
    fs::copy(
        format!("mcp/native/target/{target}/release/drawio-mcp{suffix}"),
        &host,
    )
    .unwrap();
    fs::copy(index, out.join("search-index.json")).unwrap();
    for src in [
        "mcp/native/worker.mjs",
        "mcp/LICENSE",
        "mcp/package.json",
        "drawio/src/main/webapp/js/elk/drawio-elk.min.js",
        "mcp/mcp-tool-server/vendor/libavoid/libavoid-routing.js",
    ] {
        fs::copy(src, out.join(Path::new(src).file_name().unwrap())).unwrap();
    }
    let shared_excludes = [
        "*.md",
        "*.xsd",
        "icon-search.js",
        "selection.js",
        "description.js",
        "xml-check.js",
    ];
    #[cfg(windows)]
    for (src, dest, excludes) in [
        ("mcp/shared", out.join("shared"), &shared_excludes[..]),
        ("mcp/mcp-tool-server/src", server.join("src"), &[][..]),
    ] {
        let mut command = Command::new("robocopy");
        command.arg(src).arg(dest).args(["/E", "/R:1", "/W:1"]);
        if !excludes.is_empty() {
            command.arg("/XF").args(excludes);
        }
        let status = command.status().unwrap();
        // Robocopy uses codes below 8 for successful copies and differences.
        assert!(matches!(status.code(), Some(0..=7)), "{status}");
    }
    #[cfg(unix)]
    {
        run(Command::new("rsync")
            .arg("-a")
            .args(shared_excludes.map(|name| format!("--exclude={name}")))
            .arg("mcp/shared")
            .arg(&out));
        run(Command::new("cp")
            .args(["-R", "mcp/mcp-tool-server/src"])
            .arg(server));
    }
    for name in ["libavoid-node.mjs", "libavoid.wasm", "LICENSE"] {
        fs::copy(
            Path::new("mcp/mcp-tool-server/vendor/libavoid").join(name),
            vendor.join(name),
        )
        .unwrap();
    }
    if windows {
        return;
    }
    for path in [js, host, app] {
        run(Command::new("codesign")
            .args(["--force", "--sign", "-"])
            .arg(path))
    }
}
#[test]
fn reject_invalid_digest() {
    let f = tempfile::NamedTempFile::new().unwrap();
    assert!(!verify(f.path(), &"0".repeat(64)))
}
