use crate::{drafts, Store};
use serde::{Deserialize, Serialize};
use tauri::{Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct Frame {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    border_x: u32,
    border_y: u32,
}

#[derive(Default, Serialize, Deserialize)]
pub struct Placement {
    normal: Option<Frame>,
    maximized: bool,
    fullscreen: bool,
}

impl Frame {
    fn fit(mut self, area: &tauri::PhysicalRect<i32, u32>) -> Self {
        let fit = |_pos: i32, size: u32, border: u32, start: i32, span: u32| {
            let space = span.saturating_sub(border).max(1);
            let size = size.clamp(1, space);
            (start.saturating_add_unsigned((space - size) / 2), size)
        };
        (self.x, self.width) = fit(
            self.x,
            self.width,
            self.border_x,
            area.position.x,
            area.size.width,
        );
        (self.y, self.height) = fit(
            self.y,
            self.height,
            self.border_y,
            area.position.y,
            area.size.height,
        );
        self
    }

    fn visible(&self, area: &tauri::PhysicalRect<i32, u32>, scale: f64) -> bool {
        let axis = |p: i32, n: u32, q: i32, m: u32| {
            ((p as i64 + n as i64).min(q as i64 + m as i64) - p.max(q) as i64).max(0) as u64
        };
        axis(self.x, self.width, area.position.x, area.size.width) >= (100. * scale) as u64
            && axis(
                self.y,
                (40. * scale) as u32,
                area.position.y,
                area.size.height,
            ) >= (20. * scale) as u64
    }
}

fn path(w: &WebviewWindow) -> std::path::PathBuf {
    drafts(w.app_handle()).with_file_name("editor-window.json")
}

pub fn capture(w: &WebviewWindow) -> tauri::Result<()> {
    if w.is_minimized()? {
        return Ok(());
    }
    let fullscreen = w.is_fullscreen()?;
    let maximized = w.is_maximized()?;
    let normal = if fullscreen || maximized {
        None
    } else {
        let p = w.outer_position()?;
        let s = w.inner_size()?;
        let outer = w.outer_size()?;
        if s.width == 0 || s.height == 0 {
            return Ok(());
        }
        Some(Frame {
            x: p.x,
            y: p.y,
            width: s.width,
            height: s.height,
            border_x: outer.width.saturating_sub(s.width),
            border_y: outer.height.saturating_sub(s.height),
        })
    };
    if let Some(files) = w.state::<Store>().lock().unwrap().get_mut(w.label()) {
        let state = &mut files.placement;
        if normal.is_some() {
            state.normal = normal;
        }
        if !fullscreen {
            state.maximized = maximized;
        }
        state.fullscreen = fullscreen;
    }
    Ok(())
}

pub fn save(w: &WebviewWindow) -> std::io::Result<()> {
    let _ = capture(w);
    let data = {
        let store = w.state::<Store>();
        let map = store.lock().unwrap();
        let Some(files) = map.get(w.label()) else {
            return Ok(());
        };
        serde_json::to_vec(&files.placement)?
    };
    let file = path(w);
    let dir = file.parent().unwrap();
    std::fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    std::io::Write::write_all(&mut tmp, &data)?;
    tmp.persist(file)?;
    Ok(())
}

pub fn restore(w: &WebviewWindow, new_diagram: bool) -> tauri::Result<()> {
    let saved: Placement = std::fs::read(path(w))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    capture(w)?;
    if let Some(mut frame) = saved
        .normal
        .filter(|f| f.width > 0 && f.height > 0 && f.border_x < 512 && f.border_y < 512)
    {
        let screens = w.available_monitors()?;
        let target = screens
            .iter()
            .find(|s| frame.visible(s.work_area(), s.scale_factor()));
        let primary = w.primary_monitor()?;
        if let Some(screen) = target.or(primary.as_ref()) {
            if new_diagram {
                frame.width = (1600. * screen.scale_factor()) as u32;
            }
            let f = if target.is_some() {
                frame
            } else {
                frame.fit(screen.work_area())
            };
            w.set_position(PhysicalPosition::new(f.x, f.y))?;
            w.set_size(PhysicalSize::new(f.width, f.height))?;
            if let Some(files) = w.state::<Store>().lock().unwrap().get_mut(w.label()) {
                files.placement.normal = Some(f);
            }
        }
    }
    if saved.maximized {
        w.maximize()?;
    }
    if saved.fullscreen {
        w.set_fullscreen(true)?;
    }
    Ok(())
}

#[test]
fn detached_and_negative_displays() {
    let area = tauri::PhysicalRect {
        position: PhysicalPosition::new(-1280, 30),
        size: PhysicalSize::new(1280, 700),
    };
    let mut f = Frame {
        x: 2000,
        y: -100,
        width: 1800,
        height: 900,
        border_x: 16,
        border_y: 40,
    };
    assert!(!f.visible(&area, 1.));
    f = f.fit(&area);
    assert_eq!((f.x, f.y, f.width, f.height), (-1280, 30, 1264, 660));
    assert!(f.visible(&area, 1.));
    f.width = 600;
    f.height = 400;
    let centered = f.fit(&area);
    assert_eq!((centered.x, centered.y), (-948, 160));
    f.y = 9;
    assert!(!f.visible(&area, 1.));
}
