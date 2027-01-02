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
    assert_eq!(batch.begin(), 0..2);
    assert!(!batch.use_viewer("cli-0"));
    assert!(batch
        .complete("cli-0", 1, Ok("wrong".into()), None)
        .is_none());
    assert_eq!(
        batch
            .complete("cli-1", 1, Err("timeout".into()), None)
            .unwrap()
            .0,
        Advance::Restart(2)
    );
    assert!(batch.current("cli-0", 0));
    assert!(batch.current("cli-2", 2));
    assert!(!batch.current("cli-1", 1));

    let mut batch = plan("svg");
    batch.args.check = true;
    assert_eq!(batch.begin(), 0..1);
    assert!(!batch.current_pdf("cli-0", Some(0)));
    assert_eq!(
        batch
            .complete("cli-0", 0, Ok("first".into()), None)
            .unwrap()
            .0,
        Advance::Reuse(1)
    );
    assert!(batch
        .complete("cli-0", 0, Ok("duplicate".into()), None)
        .is_none());
    assert!(batch
        .complete("cli-0", 0, Err("late timeout".into()), None)
        .is_none());
    assert!(!batch.failed);
    assert_eq!(batch.queue.len(), 1);
    assert_eq!(
        batch
            .complete("cli-0", 1, Err("timeout".into()), None)
            .unwrap()
            .0,
        Advance::Restart(2)
    );
    assert!(batch.failed);
    assert!(batch
        .complete("cli-0", 2, Ok("old window".into()), None)
        .is_none());
    assert_eq!(
        batch
            .complete("cli-2", 2, Ok("third".into()), None)
            .unwrap()
            .0,
        Advance::Exit(1)
    );
    assert!(batch
        .complete("cli-3", 3, Ok("after exit".into()), None)
        .is_none());
    assert_eq!(fs::read(output.join("a.svg")).unwrap(), b"first");
    assert!(!output.join("b.svg").exists());
    assert_eq!(fs::read(output.join("c.svg")).unwrap(), b"third");

    // PDF requires an explicit handoff. A file with custom fonts must end the session.
    let mut batch = plan("pdf");
    batch.assign(None);
    let pdf = || Ok(STANDARD.encode(b"%PDF-1.7"));
    assert!(!batch.current_pdf("cli-0", None));
    assert!(batch.current_pdf("cli-0", Some(0)));
    assert!(!batch.current_pdf("cli-1", Some(0)));
    assert_eq!(
        batch.complete("cli-0", 0, pdf(), Some(true)).unwrap().0,
        Advance::Reuse(1)
    );
    assert!(!batch.current_pdf("cli-0", None));
    assert!(!batch.current_pdf("cli-0", Some(0)));
    assert!(batch.current_pdf("cli-0", Some(1)));
    assert_eq!(
        batch.complete("cli-0", 1, pdf(), Some(false)).unwrap().0,
        Advance::Restart(2)
    );
    assert!(!batch.failed);

    // Concurrent writers outside the lock must finish before the process exits.
    let mut batch = plan("svg");
    batch.begin();
    let first = batch.take_job("cli-0", 0, Ok("a".into())).unwrap();
    let second = batch.take_job("cli-1", 1, Ok("b".into())).unwrap();
    assert_eq!(
        batch.finalize("cli-1", &second.0, Ok(output.join("b.svg")), Some(false)).0,
        Advance::Restart(2)
    );
    let third = batch.take_job("cli-2", 2, Ok("c".into())).unwrap();
    assert_eq!(
        batch.finalize("cli-2", &third.0, Ok(output.join("c.svg")), Some(false)).0,
        Advance::Retire
    );
    assert_eq!(
        batch.finalize("cli-0", &first.0, Ok(output.join("a.svg")), Some(false)).0,
        Advance::Exit(0)
    );
}

#[cfg(target_os = "macos")]
#[test]
fn viewer_fallback_keeps_the_first_input_until_the_job_ends() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("input.drawio");
    for format in ["pdf", "svg"] {
        fs::write(&path, "planned").unwrap();
        let args =
            Args::try_parse_from(["app", "-x", "-f", format, path.to_str().unwrap()]).unwrap();
        let mut batch = Batch::plan(args).unwrap();
        batch.begin();
        fs::write(&path, "Alpha").unwrap();
        let first = job_payload(&mut batch, "cli-0", 0).unwrap();
        assert_eq!(first["data"], STANDARD.encode("Alpha"));
        fs::write(&path, "Beta").unwrap();
        assert_eq!(job_payload(&mut batch, "cli-0", 0).unwrap(), first);
        fs::remove_file(&path).unwrap();
        assert_eq!(job_payload(&mut batch, "cli-0", 0).unwrap(), first);
        batch
            .complete("cli-0", 0, Err("timeout".into()), None)
            .unwrap();
        assert_eq!(
            job_payload(&mut batch, "cli-0", 0).unwrap_err(),
            "Expired job"
        );
    }
}

#[test]
fn parallel_pdf_jobs_keep_window_ownership_and_wait_for_the_last_result() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("in");
    let output = dir.path().join("out");
    fs::create_dir(&input).unwrap();
    for name in ["a", "b", "c", "d", "e"] {
        fs::write(input.join(format!("{name}.drawio")), name).unwrap();
    }
    fs::write(input.join("f.csv"), "f").unwrap();
    let args = Args::try_parse_from([
        "app",
        "-x",
        "-o",
        output.to_str().unwrap(),
        input.to_str().unwrap(),
    ])
    .unwrap();
    let mut batch = Batch::plan(args).unwrap();
    assert_eq!(batch.begin(), 0..3);
    assert!(batch.use_viewer("cli-1"));
    batch.args.options.embed = true;
    assert!(!batch.use_viewer("cli-1"));
    batch.args.options.embed = false;
    assert_eq!(batch.queue.len(), 3);
    let pdf = |name| Ok(STANDARD.encode(name));
    assert!(!batch.current_pdf("cli-0", Some(1)));
    assert!(job_payload(&mut batch, "cli-0", 1).is_err());
    assert_eq!(
        job_payload(&mut batch, "cli-1", 1).unwrap()["data"],
        STANDARD.encode("b")
    );
    assert!(batch.complete("cli-0", 1, pdf("wrong"), None).is_none());
    assert_eq!(
        batch.complete("cli-1", 1, pdf("b"), Some(true)).unwrap().0,
        Advance::Reuse(3)
    );
    assert!(!batch.current_pdf("cli-1", None));
    assert!(batch.current_pdf("cli-1", Some(3)));
    assert!(!batch.use_viewer("cli-1"));
    assert!(job_payload(&mut batch, "cli-1", 1).is_err());
    assert_eq!(
        job_payload(&mut batch, "cli-1", 3).unwrap()["data"],
        STANDARD.encode("d")
    );
    assert!(batch
        .complete("cli-1", 1, Err("stale timer".into()), None)
        .is_none());
    assert!(!batch.failed);
    assert_eq!(
        batch
            .complete("cli-2", 2, Err("timeout".into()), None)
            .unwrap()
            .0,
        Advance::Restart(4)
    );
    assert_eq!(batch.active.len(), 3);
    assert!(batch.complete("cli-2", 2, pdf("late"), None).is_none());
    assert_eq!(
        batch.complete("cli-1", 3, pdf("d"), Some(true)).unwrap().0,
        Advance::Restart(5) // CSV imports need a fresh window.
    );
    assert!(!batch.use_viewer("cli-5"));
    fs::write(output.join("f.pdf"), "external").unwrap();
    assert_eq!(
        batch.complete("cli-5", 5, pdf("f"), None).unwrap().0,
        Advance::Retire
    );
    assert_eq!(fs::read(output.join("f.pdf")).unwrap(), b"external");
    assert_eq!(
        batch.complete("cli-4", 4, pdf("e"), None).unwrap().0,
        Advance::Retire
    );
    assert_eq!(
        batch.complete("cli-0", 0, pdf("a"), None).unwrap().0,
        Advance::Exit(1)
    );
    for name in ["a", "b", "d", "e"] {
        assert_eq!(
            fs::read_to_string(output.join(format!("{name}.pdf"))).unwrap(),
            name
        );
    }
    assert!(!output.join("c.pdf").exists());
}

#[test]
fn numbered_pdf_outputs_are_assigned_in_input_order() {
    let dir = tempfile::tempdir().unwrap();
    let first = dir.path().join("first.drawio");
    let second = dir.path().join("second.drawio");
    let target = dir.path().join("shared.pdf");
    for path in [&first, &second, &target] {
        fs::write(path, b"original").unwrap();
    }
    let args = Args::try_parse_from([
        "app",
        "-xk",
        "-o",
        target.to_str().unwrap(),
        first.to_str().unwrap(),
        second.to_str().unwrap(),
    ])
    .unwrap();
    let mut batch = Batch::plan(args).unwrap();
    assert_eq!(batch.begin(), 0..1);
    for (i, data) in ["first", "second"].into_iter().enumerate() {
        let (next, _) = batch
            .complete("cli-0", i, Ok(STANDARD.encode(data)), Some(true))
            .unwrap();
        assert_eq!(
            next,
            if i == 0 {
                Advance::Reuse(1)
            } else {
                Advance::Exit(0)
            }
        );
        assert_eq!(
            fs::read_to_string(dir.path().join(format!("shared-{}.pdf", i + 1))).unwrap(),
            data
        );
    }
    assert_eq!(fs::read(target).unwrap(), b"original");
}

#[test]
fn scan_follows_desktop_export_list_without_changing_open_permissions() {
    let dir = tempfile::tempdir().unwrap();
    let matrix = [
        ("drawio", Some(Format::Drawio), true),
        ("DIO", Some(Format::Dio), true),
        ("xml", Some(Format::Xml), true),
        ("png", Some(Format::Embedded), true),
        ("SVG", Some(Format::Embedded), true),
        ("pdf", Some(Format::Embedded), true),
        ("vsdx", Some(Format::Import), true),
        ("VsTx", Some(Format::Import), false),
        ("vssx", Some(Format::Import), false),
        ("vsd", Some(Format::Import), false),
        ("vst", Some(Format::Import), false),
        ("vss", Some(Format::Import), false),
        ("mmd", Some(Format::Import), true),
        ("mermaid", Some(Format::Import), true),
        ("csv", None, true),
        ("vdx", None, false),
        ("vsx", None, false),
        ("txt", None, false),
    ];
    let mut expected = Vec::new();
    for (ext, kind, scan) in matrix {
        let path = dir.path().join(format!("sample.{ext}"));
        assert_eq!(classify(&path), kind);
        fs::write(&path, b"").unwrap();
        if scan {
            expected.push(path);
        }
    }
    let mut found = vec![];
    inputs(dir.path(), true, Path::new(""), &mut found).unwrap();
    found.sort();
    expected.sort();
    assert_eq!(found, expected);
    assert_eq!(found.len(), SCAN_EXTENSIONS.len());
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

#[test]
fn viewer_requires_native_input_and_default_rendering() {
    let dir = tempfile::tempdir().unwrap();
    let eligible = |name: &str, format: &[&str], flags: &[&str]| {
        let path = dir.path().join(name);
        fs::write(&path, "input").unwrap();
        let args = Args::try_parse_from(
            ["app", "-x"]
                .into_iter()
                .chain(format.iter().copied())
                .chain(flags.iter().copied())
                .chain([path.to_str().unwrap()]),
        )
        .unwrap();
        let mut batch = Batch::plan(args).unwrap();
        batch.begin();
        batch.use_viewer("cli-0")
    };
    let svg = &["-f", "svg"];
    for format in [&[][..], svg] {
        assert!(eligible("a.drawio", format, &[]));
        assert!(eligible("a.xml", format, &[]));
        assert!(!eligible("a.csv", format, &[]));
        assert!(!eligible("a.drawio", format, &["-k"]));
        assert!(!eligible("a.drawio", format, &["--embed-diagram"]));
        assert!(!eligible("a.drawio", format, &["-p", "1"]));
    }
    for flags in [
        &["--embed-svg-images"][..],
        &["--embed-svg-fonts", "false"],
        &["--embed-svg-metadata"],
        &["--optimize-svg"],
        &["--svg-links-target", "new-win"],
        &["--theme", "dark"],
        &["--layout", "circle"],
        &["--all-pages"],
    ] {
        assert!(!eligible("a.drawio", svg, flags), "{flags:?}");
    }
}

#[test]
fn effective_output_format_controls_export_policy() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("input.drawio");
    fs::write(&input, "test").unwrap();
    let plan = |extra: &[&str], ext: &str| {
        let out = dir.path().join(format!("target.{ext}"));
        Batch::plan(
            Args::try_parse_from(
                ["app", "-x"]
                    .into_iter()
                    .chain(extra.iter().copied())
                    .chain(["-o", out.to_str().unwrap(), input.to_str().unwrap()]),
            )
            .unwrap(),
        )
    };
    for flags in [
        &["--normalize"][..],
        &["--layout", "verticalFlow"],
        &["--layers", "1"],
        &["--all-layers-bounds"],
    ] {
        assert!(plan(flags, "html").is_err());
    }
    let png = plan(&["-a", "--optimize-svg", "--crop"], "png").unwrap();
    let o = png.args.options;
    assert!(!o.all_pages && !o.optimize_svg && !o.crop);
    let svg = plan(&["-a", "--optimize-svg", "-f", "html"], "svg").unwrap();
    assert!(svg.args.options.all_pages && svg.args.options.optimize_svg);
}

#[test]
fn startup_accepts_the_interface_zoom_range() {
    for arg in ["0.25", "0.5", "1.125", "3", "5"] {
        let args = Args::try_parse_from(["app", "--zoom", arg]).unwrap();
        assert_eq!(args.zoom, arg.parse().ok());
    }
    for arg in ["0.249", "5.01", "NaN", "inf", "0"] {
        assert!(Args::try_parse_from(["app", "--zoom", arg]).is_err());
    }
}
