use std::collections::{HashMap, HashSet};

pub(super) type Labels = HashMap<String, String>;

#[derive(Default, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct Entry {
    pub(super) id: String,
    pub(super) key: String,
    pub(super) label: String,
    pub(super) accelerator: String,
    pub(super) items: Option<Vec<Entry>>,
    pub(super) enabled: Option<bool>,
    pub(super) checked: bool,
    pub(super) checkable: bool,
    pub(super) separator: bool,
}

// Only editor paths can become commands. Bare IDs belong to the native host.
pub(super) fn valid_entries<'a>(
    items: &'a [Entry],
    parent: &str,
    seen: &mut HashSet<&'a str>,
) -> bool {
    items.iter().all(|item| {
        if item.separator {
            return !parent.is_empty();
        }
        let path = if parent.is_empty() {
            item.items.is_some() && item.id == item.key && !item.id.contains('/')
        } else {
            item.id
                .strip_prefix(parent)
                .is_some_and(|tail| tail.starts_with('/') && tail.len() > 1)
        };
        path && !item.id.is_empty()
            && !item.label.is_empty()
            && seen.insert(&item.id)
            && item
                .items
                .as_ref()
                .is_none_or(|children| valid_entries(children, &item.id, seen))
    })
}

#[derive(Default, PartialEq, serde::Deserialize)]
pub(super) struct Bar {
    #[serde(skip)]
    pub(super) owner: String,
    pub(super) menus: Vec<Entry>,
    pub(super) labels: Labels,
    pub(super) blocked: bool,
}

// app-menu.js normalizes shortcuts before IPC. Accept only its Command combinations.
fn accelerator(value: &str) -> Option<String> {
    let rest = value.strip_prefix("Command+")?;
    let key = rest.strip_prefix("Control+").unwrap_or(rest);
    let key = key.strip_prefix("Alt+").unwrap_or(key);
    let key = key.strip_prefix("Shift+").unwrap_or(key);
    matches!(key.as_bytes(), [b'A'..=b'Z' | b'0'..=b'9' | b',' | b'.']).then(|| {
        value
            .replace("Command+", "Cmd+")
            .replace("Control+", "Ctrl+")
    })
}

impl Bar {
    pub(super) fn label<'a>(&'a self, key: &str, fallback: &'a str) -> &'a str {
        self.labels.get(key).map(String::as_str).unwrap_or(fallback)
    }
}

pub(super) fn reserved() -> HashSet<String> {
    HashSet::from(
        [
            "Cmd+Q",
            "Cmd+W",
            "Cmd+H",
            "Cmd+Alt+H",
            "Cmd+Ctrl+F",
            "Cmd+,",
            "Cmd+M",
            "Cmd+Alt+Shift+V",
            "Cmd+X",
            "Cmd+C",
            "Cmd+V",
        ]
        .map(str::to_owned),
    )
}

impl Entry {
    pub(super) fn shortcut(&self, edit: &str, used: &mut HashSet<String>) -> Option<String> {
        let key = self.key.as_str();
        match edit {
            "undo" => Some("Cmd+Z".to_owned()),
            "redo" => Some("Cmd+Shift+Z".to_owned()),
            "selectAll" => Some("Cmd+A".to_owned()),
            _ => match key {
                "zoomIn" => Some("Cmd+Equal".to_owned()),
                "zoomOut" => Some("Cmd+Minus".to_owned()),
                _ => accelerator(&self.accelerator)
                    .filter(|s| !matches!(s.as_str(), "Cmd+Z" | "Cmd+Shift+Z" | "Cmd+A")),
            },
        }
        .filter(|s| used.insert(s.clone()))
    }
}

#[test]
fn editor_paths() {
    let mut tree:Vec<Entry>=serde_json::from_str(r#"[{"id":"file","key":"file","label":"File","items":[{"id":"file/open","label":"Open"},{"separator":true},{"id":"file/save","label":"Save"}]}]"#).unwrap();
    assert!(valid_entries(&tree, "", &mut HashSet::new()));
    for id in ["settings", "quit", "edit/open", "file/open"] {
        tree[0].items.as_mut().unwrap()[2].id = id.into();
        assert!(!valid_entries(&tree, "", &mut HashSet::new()));
    }
}

#[test]
fn editor_shortcuts() {
    assert_eq!(
        accelerator("Command+Shift+S").as_deref(),
        Some("Cmd+Shift+S")
    );
    assert_eq!(accelerator("Command+Alt+X").as_deref(), Some("Cmd+Alt+X"));
    for key in [
        "D",
        "Ctrl+A",
        "Command+Command+S",
        "Command+Delete",
        "Command+foo+A",
    ] {
        assert_eq!(accelerator(key), None)
    }
}

#[test]
fn do_not_steal_platform_or_previous_shortcuts() {
    let mut used = reserved();
    let mut item = Entry::default();
    for key in [
        "Command+Q",
        "Command+W",
        "Command+,",
        "Command+Shift+Z",
        "Command+A",
    ] {
        item.accelerator = key.into();
        assert_eq!(item.shortcut("", &mut used), None);
    }
    item.accelerator = "Command+S".into();
    assert_eq!(item.shortcut("", &mut used).as_deref(), Some("Cmd+S"));
    assert_eq!(item.shortcut("", &mut used), None);
}
