use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::{read::DeflateDecoder, write::DeflateEncoder, Compression};
use roxmltree::Document;
use serde_json::{json, Value as V};
#[cfg(unix)]
use std::os::unix::fs::{symlink, PermissionsExt};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdout, Command, Stdio},
    thread::sleep,
    time::Duration,
};
const XML: &str = include_str!("model.xml");
fn compress(s: &str) -> String {
    let mut z = DeflateEncoder::new(Vec::new(), Compression::default());
    write!(
        z,
        "{}",
        percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC)
    )
    .unwrap();
    STANDARD.encode(z.finish().unwrap())
}
fn parse(s: &str) -> V {
    serde_json::from_str(s).expect(s)
}
struct Client {
    child: Child,
    out: BufReader<ChildStdout>,
}
impl Drop for Client {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        for _ in 0..100 {
            if self.child.try_wait().unwrap().is_some() {
                return;
            }
            sleep(Duration::from_millis(100))
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        if !std::thread::panicking() {
            panic!("host shutdown timeout")
        }
    }
}
impl Client {
    fn new(host: &Path, tmp: &Path) -> Self {
        let mut command = Command::new(host);
        command.env_clear();
        #[cfg(windows)]
        command
            .env("SystemRoot", env::var_os("SystemRoot").unwrap())
            .env("TEMP", tmp)
            .env("TMP", tmp)
            .env("USERPROFILE", tmp);
        let mut child = command
            .current_dir(tmp)
            .env("HOME", tmp)
            .env("TMPDIR", tmp)
            .env("PATH", "/usr/bin:/bin")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let out = BufReader::new(child.stdout.take().unwrap());
        let mut c = Self { child, out };
        c.send("initialize",json!({"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}));
        c.write(json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}));
        c
    }
    fn write(&mut self, v: V) {
        writeln!(self.child.stdin.as_mut().unwrap(), "{v}").unwrap()
    }
    fn read(&mut self) -> V {
        let mut s = String::new();
        self.out.read_line(&mut s).unwrap();
        parse(&s)
    }
    fn send(&mut self, m: &str, p: V) -> V {
        self.write(json!({"jsonrpc":"2.0","method":m,"id":1,"params":p}));
        let v = self.read();
        assert!(v.get("result").is_some(), "{v}");
        v["result"].clone()
    }
    fn call(&mut self, n: &str, a: V, error: bool) -> String {
        let r = self.send("tools/call", json!({"name":n,"arguments":a}));
        assert_eq!(r["isError"] == true, error, "{n}: {r}");
        r["content"][0]["text"].as_str().unwrap().into()
    }
    fn ok(&mut self, n: &str, a: V) -> String {
        self.call(n, a, false)
    }
    fn bad(&mut self, n: &str, a: V) -> String {
        self.call(n, a, true)
    }
    fn data(&mut self, n: &str, a: V) -> V {
        parse(&self.ok(n, a))
    }
    fn get(&mut self, p: &Path, i: &str) -> String {
        self.ok("get_page", json!({"path":p,"page":i}))
    }
    fn set(&mut self, p: &Path, i: &str, s: &str) {
        self.ok("set_page", json!({"path":p,"page":i,"content":s}));
    }
}
fn model(s: &str) -> String {
    format!(
        r#"<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" vertex="1" parent="1" value="{s}"/></root></mxGraphModel>"#
    )
}
fn bytes(p: &Path) -> Vec<u8> {
    fs::read(p).unwrap()
}
// Run the editor's actual codec against the native page tools without the drawing worker.
fn interop(host: &Path) {
    let dir = tempfile::tempdir().unwrap();
    let tmp = dir.path();
    let mut client = Client::new(host, tmp);
    let cli = host.with_file_name(format!("drawio-tauri{}", env::consts::EXE_SUFFIX));
    let export = |input: &Path, output: &str, flags: &[&str]| {
        let path = tmp.join(output);
        let result = Command::new(&cli)
            .current_dir(tmp)
            .env("HOME", tmp)
            .env("CFFIXED_USER_HOME", tmp)
            .env("WEBVIEW2_USER_DATA_FOLDER", tmp.join("webview"))
            .args(["-x", "--timeout", "20"])
            .args(flags)
            .arg("-o")
            .arg(&path)
            .arg(input)
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
        path
    };
    let source = tmp.join("source.drawio");
    fs::write(&source, format!(r#"<mxfile><diagram id="a" name="A">{XML}</diagram><diagram id="b" name="B">{XML}</diagram></mxfile>"#)).unwrap();
    for (name, flags) in [("plain.xml", &["-u"][..]), ("compressed.xml", &[][..])] {
        let file = export(&source, name, flags);
        let model = client.get(&file, "a");
        assert!(model.contains("输入"));
        client.set(&file, "a", &model.replace("输入", "更新+50%"));
        let text = fs::read_to_string(&file).unwrap();
        let doc = Document::parse(&text).unwrap();
        let page = doc.root_element().first_element_child().unwrap();
        assert_eq!(page.first_element_child().is_some(), name == "plain.xml");
        let roundtrip = export(&file, "decoded.xml", &["-u"]);
        let xml = fs::read_to_string(roundtrip).unwrap();
        assert!(xml.contains("更新+50%") && xml.contains("输入"));
        println!("PASS CLI to MCP to CLI: {name}");
    }
    for ext in ["png", "svg"] {
        let path = export(
            &tmp.join("compressed.xml"),
            &format!("image.drawio.{ext}"),
            &["-e", "-p", "1"],
        );
        let before = bytes(&path);
        assert!(client.get(&path, "0").contains("更新+50%"));
        client.bad("set_page", json!({"path":path,"page":"0","content":XML}));
        assert_eq!(bytes(&path), before);
        let decoded = export(&path, "image.xml", &["-u"]);
        assert!(fs::read_to_string(decoded).unwrap().contains("更新+50%"));
        println!("PASS CLI and MCP read the same read-only {ext} diagram");
    }
}

fn pages(host: &Path) {
    let dir = tempfile::tempdir().unwrap();
    let mut client = Client::new(host, dir.path());
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../mcp-tool-server/test/fixtures");
    #[cfg(windows)]
    let fixtures = if fixtures.is_dir() {
        fixtures
    } else {
        host.parent().unwrap().join("fixtures")
    };
    let mut expected = None;
    for ext in ["png", "svg"] {
        let p = dir.path().join(format!("sample.drawio.{ext}"));
        let source = bytes(&fixtures.join(p.file_name().unwrap()));
        fs::write(&p, &source).unwrap();
        let pages = client.data("list_pages", json!({"path":p}));
        assert_eq!(pages[0]["name"], "Overview");
        assert_eq!(pages[1]["name"], "Details");
        let models = [client.get(&p, "Overview"), client.get(&p, "1")];
        assert_ne!(models[0], models[1]);
        assert_eq!(&models, expected.get_or_insert_with(|| models.clone()));
        client.bad("set_page", json!({"path":p,"page":"0","content":XML}));
        assert_eq!(bytes(&p), source);
        let new = dir.path().join(format!("new.drawio.{ext}"));
        client.bad("create_drawio_file", json!({"path":new,"content":XML}));
        assert!(!new.exists());
        for bad in ["broken", "no-diagram"] {
            let file = fixtures.join(format!("{bad}.drawio.{ext}"));
            client.bad("list_pages", json!({"path":file}));
            client.bad("get_page", json!({"path":file,"page":"0"}));
        }
        let plain = dir.path().join(format!("sample.{ext}"));
        fs::write(&plain, &source).unwrap();
        client.bad("list_pages", json!({"path":plain}));
        assert_eq!(client.get(&p, "0"), models[0]);
    }
    let file = dir.path().join("ordinary.xml");
    let damaged = dir.path().join("damaged.drawio.png");
    let mut compressor = DeflateEncoder::new(Vec::new(), Compression::fast());
    std::io::copy(
        &mut std::io::repeat(0).take(64 * 1024 * 1024 + 1),
        &mut compressor,
    )
    .unwrap();
    let compressed = compressor.finish().unwrap();
    let size = (compressed.len() as u32 + 8).to_be_bytes();
    let png = [
        b"\x89PNG\r\n\x1a\n".as_slice(),
        &size,
        b"zTXtmxfile\0\0",
        &compressed,
        &[0; 4],
    ]
    .concat();
    fs::write(&damaged, &png).unwrap();
    assert!(client
        .bad("list_pages", json!({"path":damaged}))
        .contains("size limit"));
    fs::write(&damaged, &png[..png.len() - 5]).unwrap();
    assert!(client
        .bad("list_pages", json!({"path":damaged}))
        .contains("Truncated"));
    fs::write(&damaged, XML).unwrap();
    assert!(client
        .bad("list_pages", json!({"path":damaged}))
        .contains("signature"));
    fs::write(&file,format!("<mxfile><diagram name='A &amp; &#66; > C'>{XML}</diagram><diagram>{XML}</diagram></mxfile>")).unwrap();
    client.get(&file, "A & B > C");
    client.set(&file, "0", &model("updated"));
    assert_eq!(client.get(&file, "1"), XML.trim());
    for case in [
        "numeric_selectors_and_string_contract",
        "page_declaration_never_embedded",
        "list_never_grants_write",
        "listing_after_external_edit",
        "other_page_read_and_write_do_not_refresh_stale_page",
        "disjoint_edits_preserve_each_other",
        "page_reordering_invalidates_old_index",
        "malformed_compressed_sibling_prevents_commit",
        "write_does_not_grant_another_read",
        "invalid_xml_keeps_both_files",
    ] {
        println!("page test: {case}");
        let dir = tempfile::tempdir().unwrap();
        let tmp = dir.path();
        let p = &tmp.join("多页.drawio");
        let bkp = &tmp.join(".$多页.drawio.bkp");
        fs::write(bkp, "existing backup").unwrap();
        let one = format!(
            r#"<diagram id="a" name="Alpha">{}</diagram>"#,
            model("first")
        );
        let encoded = compress(&model("second"));
        let two = format!(r#"<diagram id="b" name="Beta">{encoded}</diagram>"#);
        let doc = format!("<mxfile>{one}{two}</mxfile>");
        fs::write(p, &doc).unwrap();
        let mut a = Client::new(host, tmp);
        let mut b = Client::new(host, tmp);
        let reject = |c: &mut Client, i: V, s: String, reason: &str| {
            let before = (bytes(p), bytes(bkp));
            let msg = c.bad("set_page", json!({"path":p,"page":i,"content":s}));
            assert!(msg.contains(reason), "{msg}");
            assert_eq!(before, (bytes(p), bytes(bkp)))
        };
        let check_zip = |value: &str| {
            let text = fs::read_to_string(p).unwrap();
            let tree = Document::parse(&text).unwrap();
            let raw = STANDARD
                .decode(
                    tree.root_element()
                        .last_element_child()
                        .unwrap()
                        .text()
                        .unwrap(),
                )
                .unwrap();
            let mut s = String::new();
            DeflateDecoder::new(&raw[..])
                .read_to_string(&mut s)
                .unwrap();
            assert_eq!(
                percent_encoding::percent_decode_str(&s)
                    .decode_utf8()
                    .unwrap(),
                model(value)
            )
        };
        match case {
            "numeric_selectors_and_string_contract" => {
                let huge = "999999999999999999999999";
                fs::write(
                    p,
                    doc.replace("Alpha", "2025")
                        .replace("Beta", "2026")
                        .replace("id=\"b\"", &format!("id=\"{huge}\"")),
                )
                .unwrap();
                assert_eq!(a.get(p, "2026"), model("second"));
                a.set(p, huge, &model("updated"));
                assert_eq!(a.get(p, huge), model("updated"));
                a.set(p, "2026", &model("again"));
                a.get(p, "0");
                for i in json!([0, 1, "", null, false]).as_array().unwrap() {
                    a.bad("get_page", json!({"path":p,"page":i}));
                    reject(&mut a, i.clone(), model("invalid"), "string")
                }
            }
            "page_declaration_never_embedded" => {
                for i in ["0", "1"] {
                    a.get(p, i);
                    a.set(
                        p,
                        i,
                        &format!(
                            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>{}",
                            model("中文")
                        ),
                    );
                    assert_eq!(a.get(p, i), model("中文"))
                }
                check_zip("中文")
            }
            "list_never_grants_write" => {
                a.ok("list_pages", json!({"path":p}));
                reject(&mut a, json!("0"), model("blind"), "get_page");
                a.get(p, "Alpha");
                reject(&mut a, json!("Beta"), model("blind"), "get_page")
            }
            "listing_after_external_edit" => {
                a.get(p, "0");
                b.get(p, "a");
                b.set(p, "Alpha", &model("new"));
                a.ok("list_pages", json!({"path":p}));
                reject(&mut a, json!("a"), model("stale"), "get_page")
            }
            "other_page_read_and_write_do_not_refresh_stale_page" => {
                a.get(p, "b");
                b.get(p, "1");
                b.set(p, "Beta", &model("外部修改"));
                a.get(p, "0");
                reject(&mut a, json!("Beta"), model("stale"), "get_page");
                a.set(p, "Alpha", &model("different"));
                reject(&mut a, json!("1"), model("stale"), "get_page");
                assert_eq!(a.get(p, "1"), model("外部修改"));
                let before = bytes(p);
                a.set(p, "b", &model("确认修改"));
                assert_eq!(bytes(bkp), before);
                assert_eq!(b.get(p, "0"), model("different"));
                check_zip("确认修改")
            }
            "disjoint_edits_preserve_each_other" => {
                a.get(p, "Alpha");
                b.get(p, "Beta");
                b.set(p, "1", &model("client-B"));
                a.set(p, "0", &model("client-A"));
                assert_eq!(b.get(p, "0"), model("client-A"));
                assert_eq!(a.get(p, "1"), model("client-B"))
            }
            "page_reordering_invalidates_old_index" => {
                a.get(p, "0");
                fs::write(p, format!("<mxfile>{two}{one}</mxfile>")).unwrap();
                reject(&mut a, json!("0"), model("wrong-page"), "get_page")
            }
            "malformed_compressed_sibling_prevents_commit" => {
                fs::write(
                    p,
                    doc.replace(
                        &encoded,
                        &compress(&model("second").replace("<root>", "<root>]]>")),
                    ),
                )
                .unwrap();
                a.get(p, "0");
                reject(&mut a, json!("0"), model("change"), "XML")
            }
            "write_does_not_grant_another_read" => {
                a.get(p, "0");
                a.set(p, "0", &model("same"));
                reject(&mut a, json!("0"), model("again"), "get_page")
            }
            "invalid_xml_keeps_both_files" => {
                for i in ["0", "1"] {
                    a.get(p, i);
                    for bad in [
                        model("x").replace("value=", "1bad="),
                        model("x").replace("<root>", "<root>]]>"),
                    ] {
                        reject(&mut a, json!(i), bad, "XML")
                    }
                }
            }
            _ => unreachable!(),
        }
    }
    println!("Embedded image checks, XML checks and 10 page cases passed");
}
fn flag(s: &str) -> bool {
    env::args().skip(2).any(|a| a == s)
}
fn worker(c: &Client) -> Option<u32> {
    let r = Command::new("/usr/bin/pgrep")
        .args(["-P", &c.child.id().to_string(), "-x", "drawio-js"])
        .output()
        .unwrap();
    if r.status.code() == Some(1) {
        return None;
    }
    assert!(r.status.success());
    Some(String::from_utf8(r.stdout).unwrap().trim().parse().unwrap())
}
fn smoke(c: &mut Client, tmp: &Path, bin: &Path) {
    let list = c.send("tools/list", json!({}));
    let mut names: Vec<_> = list["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["name"].as_str().unwrap())
        .collect();
    names.sort();
    assert_eq!(names.join(" "),"connect_cells create_drawio_file get_active_document get_current_page get_drawio_reference get_page get_selection insert_cells list_pages open_drawio_csv open_drawio_mermaid open_drawio_xml search_shapes set_page undo update_cells");
    if flag("--live") || flag("--no-editor") {
        for n in READS {
            assert!(c.bad(n, json!({})).contains("Open a diagram"))
        }
    }
    if flag("--live") || flag("--saved") {
        editor(c, tmp, bin)
    }
    assert!(c
        .ok("get_drawio_reference", json!({"format":"xml"}))
        .contains("mxGraphModel"));
    assert!(c
        .ok("get_drawio_reference", json!({"format":"mermaid"}))
        .to_lowercase()
        .contains("flowchart"));
    c.bad("get_drawio_reference", json!({"format":"unknown"}));
    let restart = flag("--restart");
    if restart {
        assert_eq!(worker(c), None)
    }
    let search = |c: &mut Client| {
        assert!(c
            .ok("search_shapes", json!({"query":"rectangle"}))
            .to_lowercase()
            .contains("rectangle"))
    };
    search(c);
    let first = restart.then(|| worker(c).unwrap());
    for n in ["search_shapes", "open_drawio_csv", "open_drawio_mermaid"] {
        let r = c.send("tools/call", json!({"name":n}));
        assert!(
            r["isError"] == true
                && !r["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("Cannot read")
        )
    }
    for i in json!([-1, 0, 1.5, 51, "1", null]).as_array().unwrap() {
        assert!(c
            .bad("search_shapes", json!({"query":"aws","limit":i}))
            .contains("limit"))
    }
    assert_eq!(
        c.data("search_shapes", json!({"query":"aws","limit":1}))
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let encoded = compress(&XML.replace(
        "id=\"a\" vertex=",
        "id=\"a\" style=\"icon=aws lambda;\" vertex=",
    ));
    let content = format!("<mxfile><diagram id=\"c\">{encoded}</diagram></mxfile>");
    let create = "create_drawio_file";
    for fence in [false, true] {
        let path = tmp.join(format!("input-{fence}.drawio"));
        let mut args = json!({"path":path,"content":content});
        if fence {
            args["content"] = format!("\x60\x60\x60xml\n{content}\n\x60\x60\x60").into();
            args["postLayout"] = "elk".into()
        }
        c.ok(create, args);
        let result = c.get(&path, "c");
        assert!(result.contains("resIcon=mxgraph.aws4.lambda"));
        if fence {
            assert!(result.matches("x=\"10\"").count() < 2)
        }
    }
    let bad = tmp.join("bad.drawio");
    c.bad(
        create,
        json!({"path":bad,"content":content.replace("id=","name=\"A & B\" id=")}),
    );
    assert!(!bad.exists());
    let unread = tmp.join("unread.drawio");
    let init = format!("<mxfile><diagram>{XML}</diagram></mxfile>");
    fs::write(&unread, &init).unwrap();
    assert!(c
        .bad("set_page", json!({"path":unread,"page":"0","content":XML}))
        .contains("get_page"));
    assert_eq!(bytes(&unread), init.as_bytes());
    assert!(!tmp.join(".$unread.drawio.bkp").exists());
    let p = &tmp.join("示例.drawio");
    let b = &tmp.join(".$示例.drawio.bkp");
    let clean = |s: String| {
        assert!(
            !s.contains("NOTE:") && !s.to_lowercase().contains("failed"),
            "{s}"
        )
    };
    clean(c.ok(create, json!({"path":p,"content":XML,"postLayout":"elk"})));
    c.bad(create, json!({"path":p,"content":XML}));
    assert_eq!(
        c.data("list_pages", json!({"path":p}))
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let layout = c.get(p, "0");
    assert!(layout.contains("输入") && layout.matches("x=\"10\"").count() < 2);
    #[cfg(unix)]
    let private =
        |p: &Path| assert_eq!(fs::metadata(p).unwrap().permissions().mode() & 0o777, 0o600);
    #[cfg(unix)]
    private(p);
    let mut prev = bytes(p);
    let reject = |c: &mut Client, s: &str, expected: &[u8]| {
        c.bad("set_page", json!({"path":p,"page":"0","content":s}));
        assert_eq!(bytes(p), expected);
        assert!(!b.exists())
    };
    for s in [
        "<mxGraphModel><root>",
        "<mxGraphModelWrong/>",
        "<mxGraphModel><a></b></mxGraphModel>",
    ] {
        reject(c, s, &prev)
    }
    let file = fs::File::open(p).unwrap();
    file.lock().unwrap();
    c.bad("set_page", json!({"path":p,"page":"0","content":XML}));
    // Windows also blocks the verification read while the file is locked.
    drop(file);
    assert_eq!(bytes(p), prev);
    assert!(!b.exists());
    prev.push(b'\n');
    fs::write(p, &prev).unwrap();
    reject(c, XML, &prev);
    c.get(p, "0");
    c.set(p, "0", &XML.replace("输入", "更新"));
    assert_eq!(bytes(b), prev);
    #[cfg(unix)]
    {
        private(p);
        private(b);
    }
    assert!(c.get(p, "0").contains("更新"));
    c.bad("list_pages", json!({"path":p.with_extension("txt")}));
    clean(c.ok(
        create,
        json!({"path":tmp.join("route.drawio"),"content":layout,"routing":"libavoid"}),
    ));
    if let Some(pid) = first {
        assert_eq!(worker(c), Some(pid));
        let before = bytes(p);
        assert!(Command::new("/bin/kill")
            .arg(pid.to_string())
            .status()
            .unwrap()
            .success());
        for _ in 0..100 {
            if worker(c).is_none() {
                break;
            }
            sleep(Duration::from_millis(20))
        }
        assert!(c.get(p, "0").contains("更新"));
        assert_eq!(worker(c), None);
        search(c);
        assert_ne!(worker(c).unwrap(), pid);
        assert_eq!(bytes(p), before)
    }
    for (kind, s) in [
        ("xml", XML),
        ("mermaid", "flowchart LR\nA-->B"),
        ("csv", "name\nA\nB"),
    ] {
        let n = &format!("open_drawio_{kind}");
        c.bad(n, json!({"content":""}));
        if flag("--open") {
            let msg = c.ok(n, json!({"content":s}));
            let saved = Path::new(
                msg.lines()
                    .next()
                    .unwrap()
                    .trim_start_matches("Sent to draw.io Tauri: "),
            );
            assert!(saved.is_file() && saved.canonicalize().unwrap().starts_with(tmp));
            let svg = tmp.join(format!("{kind}.svg"));
            assert!(Command::new("timeout")
                .arg("45")
                .arg(bin.join("drawio-tauri"))
                .current_dir(tmp)
                .args(["-x", "--timeout", "20", "-o"])
                .arg(&svg)
                .arg(saved)
                .status()
                .unwrap()
                .success());
            let text = fs::read_to_string(svg).unwrap();
            let root = Document::parse_with_options(
                &text,
                roxmltree::ParsingOptions {
                    allow_dtd: true,
                    nodes_limit: 100000,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(root.root_element().tag_name().name(), "svg");
            assert!(root
                .descendants()
                .any(|e| matches!(e.tag_name().name(), "path" | "rect")));
            let labels: String = root
                .descendants()
                .filter(|e| e.is_text())
                .filter_map(|e| e.text())
                .collect();
            for label in if kind == "xml" {
                ["输入", "输出"]
            } else {
                ["A", "B"]
            } {
                assert!(labels.contains(label))
            }
        }
    }
    println!("MCP smoke passed");
}
const READS: [&str; 3] = ["get_active_document", "get_current_page", "get_selection"];
fn main() {
    let app = PathBuf::from(env::args().nth(1).expect("app path"))
        .canonicalize()
        .unwrap();
    #[cfg(unix)]
    let bin = app.join("Contents/MacOS");
    #[cfg(windows)]
    let bin = app;
    let host = bin.join(format!("drawio-mcp{}", env::consts::EXE_SUFFIX));
    if flag("--interop") {
        return interop(&host);
    }
    if flag("--pages") {
        return pages(&host);
    }
    let dir = tempfile::tempdir().unwrap();
    let tmp = dir.path().canonicalize().unwrap();
    #[cfg(windows)]
    assert!(
        !["--live", "--saved", "--symlink", "--open", "--restart"]
            .into_iter()
            .any(flag),
        "Windows supports the default checks, --pages and --no-editor"
    );
    #[cfg(unix)]
    let host = if flag("--symlink") || flag("--live") {
        let link = tmp.join("indirect-mcp");
        symlink(&host, &link).unwrap();
        link
    } else {
        host
    };
    let mut c = Client::new(&host, &tmp);
    smoke(&mut c, &tmp, &bin);
}
struct Editor(Child);
impl Drop for Editor {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn editor(c: &mut Client, tmp: &Path, bin: &Path) {
    let live = flag("--live");
    let diagram = tmp.join("live.drawio");
    fs::write(
        &diagram,
        format!("<mxfile><diagram name=\"测试页\" id=\"test\">{XML}</diagram></mxfile>"),
    )
    .unwrap();
    let disk = bytes(&diagram);
    let editor = Editor(
        Command::new(bin.join("drawio-tauri"))
            .arg(&diagram)
            .env("HOME", tmp)
            .env("CFFIXED_USER_HOME", tmp)
            .env("DRAWIO_TEST_DIR", tmp)
            .env("DRAWIO_DIAGNOSTICS", "1")
            .env("DRAWIO_SMOKE_TEST", if live { "1" } else { "0" })
            .spawn()
            .unwrap(),
    );
    let mut doc = V::Null;
    let mut last = V::Null;
    for attempt in 0..100 {
        // A release editor only reports a document after its window gains focus.
        if !live && attempt == 15 {
            let js = format!("ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier({}).activateWithOptions(3)", editor.0.id());
            assert!(Command::new("osascript")
                .args(["-l", "JavaScript", "-e", &js])
                .status()
                .unwrap()
                .success());
        }
        let r = c.send("tools/call", json!({"name":READS[0],"arguments":{}}));
        last = r.clone();
        if r["isError"] != true {
            doc = parse(r["content"][0]["text"].as_str().unwrap());
            if doc["unsavedChanges"] == live {
                break;
            }
        }
        sleep(Duration::from_millis(150))
    }
    assert_eq!(doc["unsavedChanges"], live, "{last}");
    let current = |c: &mut Client| c.data(READS[1], json!({}));
    let page = current(c);
    let selected = c.data(READS[2], json!({}));
    for d in [&doc, &page, &selected] {
        assert_eq!(d["path"], json!(diagram));
        assert_eq!(d["page"]["name"], "测试页")
    }
    let xml = |v: &V| v["xml"].as_str().unwrap().to_owned();
    if !live {
        assert!(xml(&page).contains("输入"));
        assert_eq!(selected["selection"], json!([]))
    } else {
        assert_eq!(page.get("nonFinite"), Some(&V::Null));
        for (i, n) in READS.iter().enumerate() {
            c.write(json!({"jsonrpc":"2.0","id":21+i,"method":"tools/call","params":{"name":n,"arguments":{}}}))
        }
        let rev = &page["revision"];
        let mut ids = vec![];
        for _ in READS {
            let r = c.read();
            ids.push(r["id"].as_u64().unwrap());
            assert_eq!(
                &parse(r["result"]["content"][0]["text"].as_str().unwrap())["revision"],
                rev
            )
        }
        ids.sort();
        assert_eq!(ids, [21, 22, 23]);
        assert!(xml(&page).contains("未保存的节点"));
        let cell = |id: &str| {
            selected["selection"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["id"] == id)
                .unwrap()
        };
        assert_eq!(cell("a")["label"], "未保存的节点");
        assert_eq!(cell("e")["source"], "a");
        assert_eq!(cell("e")["target"], "b");
        let insert = "insert_cells";
        let update = "update_cells";
        let connect = "connect_cells";
        for (n, mut a) in [
            (insert, json!({"cells":[{"x":10,"y":150,"label":"drag"}]})),
            (update, json!({"cells":[{"id":"a","label":"drag"}]})),
            (connect, json!({"source":"a","target":"b"})),
            ("undo", json!({})),
        ] {
            a["revision"] = rev.clone();
            assert!(c.bad(n, a).contains("busy"))
        }
        assert_eq!(&current(c)["revision"], rev);
        c.bad("undo", json!({"revision":rev}));
        for cells in [
            vec![
                json!({"x":1,"y":2,"label":"safe"}),
                json!({"x":100001,"y":0,"label":"reject"}),
            ],
            vec![json!({"x":1,"y":2,"label":"excess"}); 101],
        ] {
            c.bad(insert, json!({"revision":rev,"cells":cells}));
        }
        c.bad(
            connect,
            json!({"revision":rev,"source":"a","target":"b","label":"x".repeat(4097)}),
        );
        c.bad(update, json!({"revision":rev,"cells":[{"id":"a"}]}));
        c.bad(
            update,
            json!({"revision":rev,"cells":[{"id":"a","label":"bad"},{"id":"missing","x":1}]}),
        );
        assert_eq!(current(c)["xml"], page["xml"]);
        let created=c.data(insert,json!({"revision":rev,"cells":[{"x":10,"y":150,"label":"新节点","fill":"#557799"},{"x":250,"y":150,"label":"二"}]}));
        assert_ne!(&created["revision"], rev);
        assert_eq!(created["ids"].as_array().unwrap().len(), 2);
        c.bad("undo", json!({"revision":rev}));
        c.bad(update, json!({"revision":rev,"cells":[{"id":"a","x":123}]}));
        let undo = c.data("undo", json!({"revision":created["revision"]}));
        assert!(!xml(&current(c)).contains("新节点"));
        c.bad("undo", json!({"revision":undo["revision"]}));
        assert!(c
            .bad(
                update,
                json!({"revision":undo["revision"],"cells":[{"id":"no-geo","width":50}]})
            )
            .contains("Invalid or protected geometry"));
        let geo=c.data(update,json!({"revision":undo["revision"],"cells":[{"id":"no-geo","label":"无几何","fill":"#009988"}]}));
        assert!(xml(&current(c)).contains("无几何"));
        let special = "A & B \"中文\" <标签> '单引号'\n第二行";
        let node = c.data(
            insert,
            json!({"revision":geo["revision"],"cells":[{"x":50,"y":100,"label":"wrap"}]}),
        );
        let id = &node["ids"][0];
        let changed=c.data(update,json!({"revision":node["revision"],"cells":[{"id":id,"label":special},{"id":"html","label":special}]}));
        let text = xml(&current(c));
        let root = Document::parse(&text).unwrap();
        let value = |k: &str| {
            root.descendants()
                .find(|e| e.attribute("id") == Some(k))
                .unwrap()
                .attribute("value")
                .unwrap()
        };
        assert_eq!(value(id.as_str().unwrap()), special);
        let html = value("html");
        assert!(html.contains("<br>") && !html.contains("<标签>"));
        let decoded = format!("<t>{}</t>", html.replace("<br>", "\n"));
        assert_eq!(
            Document::parse(&decoded).unwrap().root_element().text(),
            Some(special)
        );
        let changed=c.data(update,json!({"revision":changed["revision"],"cells":[{"id":"a","x":300,"width":180,"label":"测试 \"中文\"","stroke":"#112233"}]}));
        let text = xml(&current(c));
        let root = Document::parse(&text).unwrap();
        let a = root
            .descendants()
            .find(|e| e.attribute("id") == Some("a"))
            .unwrap();
        assert_eq!(a.attribute("value"), Some("测试 \"中文\""));
        assert_eq!(a.first_element_child().unwrap().attribute("x"), Some("300"));
        let connected = c.data(
            connect,
            json!({"revision":changed["revision"],"source":"b","target":"a","label":"回路"}),
        );
        assert_eq!(connected["ids"].as_array().unwrap().len(), 1);
        assert!(xml(&current(c)).contains("回路"));
        c.ok("undo", json!({"revision":connected["revision"]}));
        let after = xml(&current(c));
        assert!(!after.contains("回路") && after.contains("测试"));
    }
    assert_eq!(bytes(&diagram), disk);
    println!("editor passed");
}
