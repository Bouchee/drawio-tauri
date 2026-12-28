//! AppKit has a single menu bar. Keep the source tree per editor and install it only on focus.
use crate::ipc::{Message, Proxy};
use muda::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem as System, Submenu};
use serde_json::Value;
use std::{collections::HashSet, sync::Arc};

#[path = "../../src-tauri/src/platform/macos/menu_model.rs"]
mod model;
use model::{Bar, Entry};

pub fn listen(proxy: Proxy) {
    MenuEvent::set_event_handler(Some(Arc::new(move |event| {
        // Capture the owner at build time. Focus can change before Tao drains this event.
        if let Some((owner, command)) = event.id.as_ref().split_once(':') {
            if let Ok(key) = owner.parse() {
                let _ = proxy.send_event((key, Message::Menu(command.to_owned())));
            }
        }
    })));
}

#[derive(Default)]
pub struct State {
    bar: Bar,
    menu: Option<Menu>,
}

impl State {
    pub fn update(&mut self, key: usize, args: Value, focused: bool) -> Result<Value, String> {
        let mut bar: Bar = serde_json::from_value(args).map_err(|_| "Invalid editor menu")?;
        if bar.menus.is_empty() || !model::valid_entries(&bar.menus, "", &mut HashSet::new()) {
            return Err("Invalid editor menu".into());
        }
        bar.owner = key.to_string();
        if bar != self.bar {
            if focused {
                self.menu = Some(bar.install().map_err(|e| e.to_string())?);
            }
            self.bar = bar;
        }
        Ok(Value::Null)
    }

    pub fn focus(&mut self) -> muda::Result<()> {
        if !self.bar.owner.is_empty() {
            self.menu = Some(self.bar.install()?);
        }
        Ok(())
    }

    pub fn accepts(&self, command: &str) -> bool {
        !self.bar.blocked || matches!(command, "edit/undo" | "edit/redo" | "edit/selectAll")
    }
}

impl Bar {
    fn item(&self, id: &str, label: &str, key: Option<&str>) -> MenuItem {
        MenuItem::with_id(
            format!("{}:{id}", self.owner),
            label,
            !self.blocked,
            key.and_then(|k| k.parse().ok()),
        )
    }

    fn zoom(&self) -> muda::Result<Submenu> {
        Submenu::with_items(
            self.label("interfaceSize", "Interface Size"),
            !self.blocked,
            &[
                &self.item(
                    "desktopResetZoom",
                    self.label("actualSize", "Actual Size"),
                    None,
                ),
                &self.item("desktopZoomIn", self.label("zoomIn", "Zoom In"), None),
                &self.item("desktopZoomOut", self.label("zoomOut", "Zoom Out"), None),
            ],
        )
    }

    fn submenu(
        &self,
        group: &Entry,
        top: bool,
        used: &mut HashSet<String>,
    ) -> muda::Result<Submenu> {
        let menu = Submenu::new(
            group.label.replace('&', "&&"),
            top || group.enabled != Some(false),
        );
        let mut any = false;
        let mut separator = false;
        let mut close = false;
        let mut fullscreen = self.label("fullScreen", "Toggle Full Screen");
        for item in group.items.iter().flatten() {
            if item.separator {
                separator = any;
                continue;
            }
            let key = item.key.as_str();
            if matches!(key, "exit" | "simpleSettings") {
                continue;
            }
            if top && group.key == "view" && key == "fullscreen" {
                fullscreen = &item.label;
                continue;
            }
            if separator {
                menu.append(&System::separator())?;
                separator = false;
            }
            any = true;
            if item.items.is_some() {
                menu.append(&self.submenu(item, false, used)?)?;
                continue;
            }
            let label = item.label.replace('&', "&&");
            let label = match label.strip_suffix("...") {
                Some(text) if group.key != "openRecent" => format!("{text}…"),
                _ => label,
            };
            if top && group.key == "file" && key == "close" {
                menu.append(&self.item("close", &label, Some("Cmd+W")))?;
                close = true;
                continue;
            }
            let edit = if top && group.key == "edit" { key } else { "" };
            match edit {
                "cut" => menu.append(&System::cut(Some(&label)))?,
                "copy" => menu.append(&System::copy(Some(&label)))?,
                "paste" => menu.append_items(&[
                    &System::paste(Some(&label)),
                    &System::paste_and_match_style(Some(
                        self.label("pasteAndMatchStyle", "Paste and Match Style"),
                    )),
                ])?,
                _ => {
                    let id = format!("{}:{}", self.owner, item.id);
                    let shortcut = item.shortcut(edit, used).and_then(|s| s.parse().ok());
                    let enabled = matches!(edit, "undo" | "redo" | "selectAll")
                        || (!self.blocked && item.enabled != Some(false));
                    if item.checkable {
                        menu.append(&CheckMenuItem::with_id(
                            id,
                            label,
                            enabled,
                            item.checked,
                            shortcut,
                        ))?;
                    } else {
                        menu.append(&MenuItem::with_id(id, label, enabled, shortcut))?;
                    }
                }
            }
        }
        if top && group.key == "file" && !close {
            if any {
                menu.append(&System::separator())?;
            }
            menu.append(&self.item("close", self.label("close", "Close Window"), Some("Cmd+W")))?;
        }
        if top && group.key == "view" {
            if any {
                menu.append(&System::separator())?;
            }
            menu.append(&self.zoom()?)?;
            menu.append(&System::fullscreen(Some(fullscreen)))?;
        }
        Ok(menu)
    }

    fn install(&self) -> muda::Result<Menu> {
        let application = Submenu::with_items(
            "draw.io",
            true,
            &[
                &System::about(Some(self.label("about", "About draw.io")), None),
                &System::separator(),
                &self.item(
                    "settings",
                    self.label("settings", "Settings…"),
                    Some("Cmd+Comma"),
                ),
                &System::separator(),
                &System::services(Some(self.label("services", "Services"))),
                &System::separator(),
                &System::hide(Some(self.label("hide", "Hide draw.io"))),
                &System::hide_others(Some(self.label("hideOthers", "Hide Others"))),
                &System::show_all(Some(self.label("showAll", "Show All"))),
                &System::separator(),
                &self.item("quit", self.label("quit", "Quit draw.io"), Some("Cmd+Q")),
            ],
        )?;
        let window = Submenu::with_items(
            self.label("window", "Window"),
            true,
            &[
                &System::minimize(Some(self.label("minimize", "Minimize"))),
                &System::maximize(Some(self.label("zoom", "Zoom"))),
            ],
        )?;
        if !self.menus.iter().any(|m| m.key == "view") {
            window.append(&System::separator())?;
            window.append(&self.zoom()?)?;
        }
        window.append(&System::separator())?;
        window.append(&System::bring_all_to_front(Some(
            self.label("front", "Bring All to Front"),
        )))?;
        let menu = Menu::with_items(&[&application])?;
        let mut used = model::reserved();
        let mut help = None;
        for group in &self.menus {
            let submenu = self.submenu(group, true, &mut used)?;
            if group.key == "help" {
                menu.append(&window)?;
                help = Some(submenu.clone());
            }
            menu.append(&submenu)?;
        }
        if help.is_none() {
            menu.append(&window)?;
        }
        menu.init_for_nsapp();
        window.set_as_windows_menu_for_nsapp();
        if let Some(help) = help {
            help.set_as_help_menu_for_nsapp();
        }
        Ok(menu)
    }
}

#[test]
fn background_menu_updates_are_local_and_invalid_changes_preserve_the_last_tree() {
    use serde_json::json;
    let mut state = State::default();
    let mut args = json!({"owner":"5","menus":[{"id":"file","key":"file","label":"File","items":[{"id":"file/save","label":"Save"}]}],"labels":{},"blocked":true});
    state.update(3, args.clone(), false).unwrap();
    assert_eq!(state.bar.owner, "3");
    assert!(state.menu.is_none());
    assert!(state.accepts("edit/selectAll"));
    assert!(!state.accepts("file/save"));
    args["blocked"] = json!(false);
    args["menus"][0]["items"][0]["id"] = json!("quit");
    assert_eq!(
        state.update(3, args, false).unwrap_err(),
        "Invalid editor menu"
    );
    assert!(!state.accepts("quit"));
}
