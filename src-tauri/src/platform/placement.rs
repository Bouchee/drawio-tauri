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

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
pub struct Placement {
    normal: Option<Frame>,
    maximized: bool,
    fullscreen: bool,
}

include!("../../gen/window-bounds.rs");

type Rect = tauri::PhysicalRect<i32, u32>;

// Follow window-bounds.js in outer coordinates. Only the persisted sizes are client sizes.
fn place(
    saved: Option<Frame>,
    new_diagram: bool,
    areas: impl Iterator<Item = (Rect, f64)>,
    primary: (Rect, f64),
) -> Rect {
    let bounds = |scale: f64| {
        let px = |n: u32| (n as f64 * scale).round() as u32;
        let (position, width, height) = match saved {
            Some(f) => (
                PhysicalPosition::new(f.x, f.y),
                f.width.saturating_add(f.border_x),
                f.height.saturating_add(f.border_y),
            ),
            None => (
                PhysicalPosition::new(
                    (DEFAULT_X as f64 * scale).round() as i32,
                    (DEFAULT_Y as f64 * scale).round() as i32,
                ),
                px(DEFAULT_WIDTH),
                px(DEFAULT_HEIGHT),
            ),
        };
        let width = if new_diagram {
            px(NEW_WIDTH)
        } else {
            width.max(px(MIN_SIZE))
        };
        Rect {
            position,
            size: PhysicalSize::new(width, height.max(px(MIN_SIZE))),
        }
    };
    let overlap = |p: i32, n: u32, q: i32, m: u32| {
        (p as i64 + n as i64).min(q as i64 + m as i64) - p.max(q) as i64
    };
    for (area, scale) in areas {
        let r = bounds(scale);
        let px = |n: u32| (n as f64 * scale).round() as u32;
        if overlap(r.position.x, r.size.width, area.position.x, area.size.width)
            >= px(VISIBLE_WIDTH) as i64
            && overlap(
                r.position.y,
                px(TITLE_BAR_HEIGHT),
                area.position.y,
                area.size.height,
            ) >= px(VISIBLE_HEIGHT) as i64
        {
            return r;
        }
    }
    let (area, scale) = primary;
    let mut r = bounds(scale);
    let center = |start: i32, span: u32, size: &mut u32| {
        *size = (*size).min(span);
        // Center in integer logical coordinates, then scale the complete position once.
        let logical = |v: f64| (v / scale).round();
        let offset = ((logical(span as f64) - logical(*size as f64)) / 2.).floor();
        let position = ((logical(start as f64) + offset) * scale).round() as i32;
        position.clamp(start, start.saturating_add_unsigned(span - *size))
    };
    r.position.x = center(area.position.x, area.size.width, &mut r.size.width);
    r.position.y = center(area.position.y, area.size.height, &mut r.size.height);
    r
}

fn path(w: &WebviewWindow) -> std::path::PathBuf {
    drafts(w.app_handle()).with_file_name("editor-window.json")
}

fn measure(w: &WebviewWindow, position: PhysicalPosition<i32>) -> tauri::Result<Frame> {
    let client = w.inner_size()?;
    let outer = w.outer_size()?;
    Ok(Frame {
        x: position.x,
        y: position.y,
        width: client.width,
        height: client.height,
        border_x: outer.width.saturating_sub(client.width),
        border_y: outer.height.saturating_sub(client.height),
    })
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
        let frame = measure(w, w.outer_position()?)?;
        if frame.width == 0 || frame.height == 0 {
            return Ok(());
        }
        Some(frame)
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
        files.placement
    };
    crate::save_json(&path(w), &data, false)
}

pub fn restore(w: &WebviewWindow, new_diagram: bool) -> tauri::Result<()> {
    let saved: Placement = std::fs::read(path(w))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let screens = w.available_monitors()?;
    let primary = w.primary_monitor()?;
    if let Some(screen) = primary.as_ref().or(screens.first()) {
        let normal = saved
            .normal
            .filter(|f| f.width > 0 && f.height > 0 && f.border_x < 512 && f.border_y < 512);
        let outer = place(
            normal,
            new_diagram,
            screens.iter().map(|s| (*s.work_area(), s.scale_factor())),
            (*screen.work_area(), screen.scale_factor()),
        );
        w.set_position(outer.position)?;
        // Measure decorations on the destination display before showing the window.
        let mut frame = measure(w, outer.position)?;
        frame.width = outer.size.width.saturating_sub(frame.border_x).max(1);
        frame.height = outer.size.height.saturating_sub(frame.border_y).max(1);
        w.set_size(PhysicalSize::new(frame.width, frame.height))?;
        // A frame that fills the work area can already report maximized and skip capture.
        if let Some(files) = w.state::<Store>().lock().unwrap().get_mut(w.label()) {
            files.placement.normal = Some(frame);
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

#[cfg(test)]
mod tests {
    use super::*;

    fn area(x: i32, y: i32, width: u32, height: u32) -> Rect {
        Rect {
            position: PhysicalPosition::new(x, y),
            size: PhysicalSize::new(width, height),
        }
    }

    #[test]
    fn title_strip_and_primary_centering() {
        let primary = (area(0, 30, 1921, 1181), 1.);
        let second = (area(-1280, 30, 1280, 700), 1.);
        let restore = |f| place(f, false, [primary, second].into_iter(), primary);
        let fresh = restore(None);
        assert_eq!(
            fresh.position,
            PhysicalPosition::new(
                (primary.0.size.width - DEFAULT_WIDTH) as i32 / 2,
                primary.0.position.y + (primary.0.size.height - DEFAULT_HEIGHT) as i32 / 2
            )
        );
        assert_eq!(fresh.size, PhysicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
        let mut f = Frame {
            x: -2100,
            y: 10,
            width: 904,
            height: 605,
            border_x: 16,
            border_y: 40,
        };
        // Exactly 100 by 20 pixels of the outer title strip are visible.
        assert_eq!(restore(Some(f)).position, PhysicalPosition::new(-2100, 10));
        f.x -= 1;
        assert_eq!(restore(Some(f)).position, PhysicalPosition::new(500, 298));
        f.x = -1100;
        f.y -= 1;
        assert_eq!(restore(Some(f)).position, PhysicalPosition::new(500, 298));
        f.width = u32::MAX;
        f.height = u32::MAX;
        let fit = restore(Some(f));
        assert_eq!(fit.position, primary.0.position);
        assert_eq!(fit.size, primary.0.size);
    }

    #[test]
    fn matches_upstream_display_changes() {
        type Bounds = (i32, i32, u32, u32);
        let cases: Vec<(Vec<Bounds>, Bounds, Bounds)> =
            serde_json::from_str(include_str!("../../gen/window-placement.json")).unwrap();
        for (screens, saved, expected) in cases {
            for scale in [1.0, 1.5, 2.0] {
                let physical = |(x, y, w, h): Bounds| {
                    let px = |n: i32| (f64::from(n) * scale).round() as i32;
                    area(px(x), px(y), px(w as i32) as u32, px(h as i32) as u32)
                };
                let r = physical(saved);
                let frame = Frame {
                    x: r.position.x,
                    y: r.position.y,
                    width: r.size.width - 16,
                    height: r.size.height - 40,
                    border_x: 16,
                    border_y: 40,
                };
                let areas = screens.iter().map(|&s| (physical(s), scale));
                let result = place(Some(frame), false, areas, (physical(screens[0]), scale));
                let target = physical(expected);
                assert_eq!(result.position, target.position, "{saved:?} at {scale}");
                assert_eq!(result.size, target.size, "{saved:?} at {scale}");
            }
        }
    }

    #[test]
    fn fractional_scale_only_rounds_recentered_positions() {
        let mut f = Frame {
            x: -1000,
            y: 100,
            width: 1200,
            height: 1200,
            border_x: 0,
            border_y: 0,
        };
        let restore = |f, rect| {
            let primary = (rect, 1.5);
            place(Some(f), false, [primary].into_iter(), primary)
        };
        let work = area(-1501, 32, 2100, 1325);
        assert_eq!(restore(f, work).position, PhysicalPosition::new(f.x, f.y));
        f.y = -5000;
        assert_eq!(restore(f, work).position, PhysicalPosition::new(-1052, 93));

        // Neither origin round-trips through integer logical coordinates.
        let small = area(-1000, 100, 900, 800);
        let fit = restore(f, small);
        assert_eq!(fit.position, small.position);
        assert_eq!(fit.size, small.size);
    }

    #[test]
    fn scaled_outer_size_and_saved_client_dimensions() {
        let primary = (area(0, 0, 3840, 2160), 2.);
        let restore = |f, new| place(f, new, [primary].into_iter(), primary);
        assert_eq!(restore(None, false).position, PhysicalPosition::new(0, 0));
        assert_eq!(
            restore(None, false).size,
            PhysicalSize::new(DEFAULT_WIDTH * 2, DEFAULT_HEIGHT * 2)
        );
        let mut f = Frame {
            x: 146,
            y: 174,
            width: 1982,
            height: 1313,
            border_x: 26,
            border_y: 71,
        };
        assert_eq!(restore(Some(f), false).size, PhysicalSize::new(2008, 1384));
        assert_eq!(
            restore(Some(f), true).size,
            PhysicalSize::new(NEW_WIDTH * 2, 1384)
        );
        f.width = 422;
        f.height = 376;
        assert_eq!(
            restore(Some(f), false).size,
            PhysicalSize::new(MIN_SIZE * 2, MIN_SIZE * 2)
        );
    }
}
