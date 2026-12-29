use super::*;
#[test]
fn callbacks_cannot_complete_another_job_in_a_reused_window() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("input");
    fs::create_dir(&input).unwrap();
    for name in ["a.drawio", "b.drawio", "c.drawio"] {
        fs::write(input.join(name), name).unwrap();
    }
    let output = dir.path().join("out");
    let plan = |format| {
        let args = Args::try_parse_from([
            "app",
            "-x",
            "-f",
            format,
            "-o",
            output.to_str().unwrap(),
            input.to_str().unwrap(),
        ])
        .unwrap();
        Batch::plan(args).unwrap()
    };
    let mut batch = plan("svg");
    assert!(!batch.current_pdf("cli-0", Some(0)));
    assert_eq!(
        batch.complete("cli-0", 0, Ok("first".into()), None),
        Advance::Reuse(1)
    );
    assert_eq!(
        batch.complete("cli-0", 0, Ok("duplicate".into()), None),
        Advance::Ignore
    );
    assert_eq!(
        batch.complete("cli-0", 0, Err("late timeout".into()), None),
        Advance::Ignore
    );
    assert!(!batch.failed);
    assert_eq!(batch.queue.len(), 2);
    assert_eq!(
        batch.complete("cli-0", 1, Err("timeout".into()), None),
        Advance::Restart
    );
    assert!(batch.failed);
    assert_eq!(
        batch.complete("cli-0", 2, Ok("old window".into()), None),
        Advance::Ignore
    );
    assert_eq!(
        batch.complete("cli-2", 2, Ok("third".into()), None),
        Advance::Restart
    );
    assert_eq!(
        batch.complete("cli-3", 3, Ok("after exit".into()), None),
        Advance::Ignore
    );
    assert_eq!(fs::read(output.join("a.svg")).unwrap(), b"first");
    assert!(!output.join("b.svg").exists());
    assert_eq!(fs::read(output.join("c.svg")).unwrap(), b"third");

    // PDF requires an explicit handoff. A file with custom fonts must end the session.
    let mut batch = plan("pdf");
    let pdf = || Ok(STANDARD.encode(b"%PDF-1.7"));
    assert!(batch.current_pdf("cli-0", None));
    assert!(!batch.current_pdf("cli-1", Some(0)));
    assert_eq!(
        batch.complete("cli-0", 0, pdf(), Some(true)),
        Advance::Reuse(1)
    );
    assert!(!batch.current_pdf("cli-0", None));
    assert!(!batch.current_pdf("cli-0", Some(0)));
    assert!(batch.current_pdf("cli-0", Some(1)));
    assert_eq!(
        batch.complete("cli-0", 1, pdf(), Some(false)),
        Advance::Restart
    );
    assert!(!batch.failed);
}

#[test]
fn recursive_import_matches_desktop_formats_and_cli_csv() {
    let dir = tempfile::tempdir().unwrap();
    let formats = [
        "drawio", "DIO", "xml", "png", "svg", "pdf", "vsdx", "VsTx", "vssx", "vsd", "vst", "vss",
        "mmd", "mermaid",
    ];
    for ext in formats {
        let path = dir.path().join(format!("sample.{ext}"));
        assert!(crate::diagram_path(&path));
        fs::write(path, b"").unwrap();
    }
    for ext in ["csv", "vdx", "vsx", "txt"] {
        let path = dir.path().join(format!("sample.{ext}"));
        assert!(!crate::diagram_path(&path));
        fs::write(path, b"").unwrap();
    }
    let mut found = vec![];
    inputs(dir.path(), true, Path::new(""), &mut found).unwrap();
    assert_eq!(found.len(), formats.len() + 1);
    assert!(found
        .iter()
        .all(|p| crate::diagram_path(p) || extension(p) == "csv"));
}
#[test]
#[cfg(unix)]
fn recursive_plan_skips_hidden_files_and_refuses_redirected_subfolders() {
    let d = tempfile::tempdir().unwrap();
    let input = d.path().join("input");
    let output = d.path().join("out");
    fs::create_dir_all(input.join("nested")).unwrap();
    fs::write(input.join(".hidden.drawio"), b"hidden").unwrap();
    fs::write(input.join("nested/a.drawio"), b"a").unwrap();
    let args = || {
        Args::try_parse_from([
            "app",
            "-xr",
            "-o",
            output.to_str().unwrap(),
            input.to_str().unwrap(),
        ])
        .unwrap()
    };
    let batch = Batch::plan(args()).unwrap();
    assert_eq!(batch.queue.len(), 1);
    fs::remove_dir(output.join("nested")).unwrap();
    std::os::unix::fs::symlink(d.path(), output.join("nested")).unwrap();
    assert!(Batch::plan(args()).is_err());
    assert!(write(&batch.queue[0], STANDARD.encode(b"data"), &batch.args).is_err());
    assert!(!d.path().join("a.pdf").exists());
}
#[test]
fn source_alias_is_not_an_export_target() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("original.drawio");
    let alias = dir.path().join("alias.xml");
    fs::write(&input, b"before").unwrap();
    fs::hard_link(&input, &alias).unwrap();
    let args = Args::try_parse_from([
        "app",
        "-x",
        "-o",
        alias.to_str().unwrap(),
        input.to_str().unwrap(),
    ])
    .unwrap();
    assert!(Batch::plan(args).is_err());
    assert_eq!(fs::read(&input).unwrap(), b"before");
}
#[test]
fn ranges_and_output_safety() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("input.xml");
    fs::write(&path, "test").unwrap();
    let parse = |range: &str, out: &str| {
        Args::try_parse_from(["app", "-x", "-g", range, "-o", out, path.to_str().unwrap()]).unwrap()
    };
    assert!(Batch::plan(parse("0..1", "bad.pdf")).is_err());
    assert!(Batch::plan(parse("1..3", path.to_str().unwrap())).is_err());
    let b = Batch::plan(parse("1..3", "ok.png")).unwrap();
    assert_eq!(b.args.options.format, "png");
    assert_eq!(b.args.options.to, Some(3));
}
