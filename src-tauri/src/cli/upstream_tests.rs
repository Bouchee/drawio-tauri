use super::{Args, ALL_PAGE_FORMATS, FORMATS, UPSTREAM_OPTIONS};
use clap::CommandFactory;

#[test]
fn review_changes_to_supported_export_formats() {
    assert_eq!(
        FORMATS,
        ["pdf", "svg", "png", "jpeg", "jpg", "xml", "html", "json"]
    );
    assert_eq!(ALL_PAGE_FORMATS, ["pdf", "html", "svg", "json"]);
}

#[test]
fn desktop_export_arguments_match_the_official_parser() {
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
