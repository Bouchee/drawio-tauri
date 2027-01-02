use super::{Args, Batch, ALL_PAGE_FORMATS, FORMATS, UPSTREAM_OPTIONS};
use clap::{CommandFactory, Parser};

#[test]
fn review_changes_to_supported_export_formats() {
    assert_eq!(
        FORMATS,
        ["pdf", "svg", "png", "jpeg", "jpg", "xml", "html", "json"]
    );
    assert_eq!(ALL_PAGE_FORMATS, ["pdf", "html", "svg", "json"]);
}

#[test]
fn desktop_export_argument_metadata_matches_upstream() {
    let command = Args::command();
    let mut flags: std::collections::BTreeMap<_, _> = command
        .get_arguments()
        .filter_map(|arg| arg.get_long().map(|name| (name, arg)))
        .collect();
    for &(name, short, takes_value, default) in UPSTREAM_OPTIONS {
        let arg = flags
            .remove(name)
            .unwrap_or_else(|| panic!("missing --{name}"));
        assert_eq!(arg.get_short(), short.chars().next(), "--{name}");
        assert_eq!(arg.get_action().takes_values(), takes_value, "--{name}");
        if takes_value {
            // The alias stays unset until --theme precedence is resolved. Tauri applies renderer defaults early.
            let expected = match (name, default) {
                ("svg-theme", "auto") => "",
                ("quality", "") => "90",
                ("border", "") => "0",
                ("mermaid-image", "") => "false",
                _ => default,
            };
            let actual = arg
                .get_default_values()
                .first()
                .map_or("", |s| s.to_str().unwrap());
            assert_eq!(actual, expected, "--{name}");
        }
    }
    assert!(flags.is_empty(), "Unexpected flags: {:?}", flags.keys());
}

#[test]
fn cli_options_match_documented_precedence_and_validation() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("input.drawio");
    std::fs::write(&input, "test").unwrap();
    let path = input.to_str().unwrap();
    let parse = |extra: &[&str]| {
        Args::try_parse_from(
            ["app", "-x"]
                .into_iter()
                .chain(extra.iter().copied())
                .chain([path]),
        )
    };
    let legacy = Batch::plan(parse(&["--svg-theme", "dark"]).unwrap()).unwrap();
    assert_eq!(legacy.args.options.theme.as_deref(), Some("dark"));
    let explicit =
        Batch::plan(parse(&["--svg-theme", "dark", "--theme", "light"]).unwrap()).unwrap();
    assert_eq!(explicit.args.options.theme.as_deref(), Some("light"));
    let jpeg = Batch::plan(parse(&["-f", "jpeg", "-a", "--crop"]).unwrap()).unwrap();
    assert!(!jpeg.args.options.all_pages && !jpeg.args.options.crop);
    assert!(parse(&["-a", "-p", "1"]).is_err());
    assert!(parse(&["-a", "-g", "1..2"]).is_err());
    assert!(parse(&["-p", "1", "-g", "1..2"]).is_err());
    assert!(Batch::plan(parse(&["-g", "3..1"]).unwrap()).is_err());
    assert!(Batch::plan(parse(&["--scale", "0"]).unwrap()).is_err());
    assert!(Batch::plan(parse(&["--scale", "NaN"]).unwrap()).is_err());
    assert!(Batch::plan(parse(&["--layers", "0,x"]).unwrap()).is_err());
}
