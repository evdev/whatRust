//! Remembers where a pop-out video was left, so the next one opens there. The
//! news reader's own window is remembered the same way, in its own file.
//!
//! One placement is shared by every account and by notification videos. Only a
//! move or resize replaces it: a window that was merely shifted to stay on
//! screen (its monitor was unplugged) leaves the remembered placement alone.
use crate::jsonfile::{self, Loaded};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};
use tauri::{AppHandle, Manager, Monitor, WebviewWindow, WebviewWindowBuilder, Wry};

/// One kind of window with a remembered placement.
pub(crate) struct Place {
    file: &'static str,
    default: (f64, f64),
    min: (f64, f64),
    /// Whether a window label is of this kind.
    mine: fn(&str) -> bool,
    memory: LazyLock<Mutex<Memory>>,
}

pub(crate) static VIDEO: Place = Place {
    file: "video-popout.json",
    default: (720.0, 480.0),
    min: (160.0, 90.0),
    mine: crate::window::is_video_popout_window,
    memory: LazyLock::new(Mutex::default),
};
pub(crate) static NEWS: Place = Place {
    file: "news-popout.json",
    default: (860.0, 760.0),
    min: (360.0, 320.0),
    mine: crate::window::is_news_popout_window,
    memory: LazyLock::new(Mutex::default),
};

/// Part of the title bar that must be on screen for the window to be dragged.
const GRIP: (f64, f64) = (80.0, 32.0);
/// Shift between videos that are open at the same time.
const CASCADE: f64 = 32.0;

/// The position is in desktop units (see [`desktop_unit`]), the size in logical
/// pixels.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Placement {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Placement {
    fn valid(&self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|value| value.is_finite() && value.abs() < 1e6)
            && self.width > 0.0
            && self.height > 0.0
    }

    fn near(&self, other: &Self) -> bool {
        [
            self.x - other.x,
            self.y - other.y,
            self.width - other.width,
            self.height - other.height,
        ]
        .iter()
        .all(|difference| difference.abs() <= 2.0)
    }
}

/// A monitor's usable area in desktop units.
#[derive(Clone, Copy, Debug)]
struct Area {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    /// Desktop units in one logical pixel.
    unit: f64,
}

impl Area {
    fn of(monitor: &Monitor) -> Self {
        let scale = monitor.scale_factor();
        let unit = desktop_unit(scale);
        let work = monitor.work_area();
        let convert = unit / scale;
        Self {
            x: f64::from(work.position.x) * convert,
            y: f64::from(work.position.y) * convert,
            width: f64::from(work.size.width) * convert,
            height: f64::from(work.size.height) * convert,
            unit,
        }
    }

    fn overlap(&self, x: f64, y: f64, width: f64, height: f64) -> (f64, f64) {
        (
            ((x + width).min(self.x + self.width) - x.max(self.x)).max(0.0),
            ((y + height).min(self.y + self.height) - y.max(self.y)).max(0.0),
        )
    }
}

/// Windows lays its monitors out in physical pixels. macOS and GTK use logical
/// ones, where a physical position is ambiguous when the monitors' scales differ.
fn desktop_unit(scale: f64) -> f64 {
    if cfg!(windows) {
        scale
    } else {
        1.0
    }
}

/// Keep the placement unless its title bar would be out of reach. `areas` starts
/// with the primary monitor. `others` windows of its kind are already open.
fn fit(saved: Placement, areas: &[Area], others: usize, min: (f64, f64)) -> Placement {
    let covered = |area: &Area| {
        let (width, height) = area.overlap(
            saved.x,
            saved.y,
            saved.width * area.unit,
            saved.height * area.unit,
        );
        width * height
    };
    let Some(&first) = areas.first() else {
        return saved;
    };
    let area = areas.iter().fold(first, |best, area| {
        if covered(area) > covered(&best) {
            *area
        } else {
            best
        }
    });

    let mut placed = Placement {
        width: saved.width.max(min.0).min(area.width / area.unit),
        height: saved.height.max(min.1).min(area.height / area.unit),
        ..saved
    };
    let (width, height) = (placed.width * area.unit, placed.height * area.unit);
    // Shift toward the middle, so a video parked in a corner stays on screen.
    let shift = CASCADE * area.unit * others as f64;
    let toward = |start: f64, length: f64, area_start: f64, area_length: f64| {
        if start + length / 2.0 > area_start + area_length / 2.0 {
            -shift
        } else {
            shift
        }
    };
    placed.x += toward(placed.x, width, area.x, area.width);
    placed.y += toward(placed.y, height, area.y, area.height);

    let grip = (GRIP.0 * area.unit, GRIP.1 * area.unit);
    let reachable = areas.iter().any(|area| {
        let (across, down) = area.overlap(placed.x, placed.y, width, grip.1);
        across >= grip.0 && down >= grip.1 / 2.0
    });
    if !reachable {
        placed.x = placed.x.min(area.x + area.width - width).max(area.x);
        placed.y = placed.y.min(area.y + area.height - height).max(area.y);
    }
    placed
}

#[derive(Default)]
struct Memory {
    loaded: bool,
    unsaved: bool,
    last: Option<Placement>,
}

/// Write the last placements to disk if they changed.
pub(crate) fn save(app: &AppHandle) {
    VIDEO.save(app);
    NEWS.save(app);
}

fn read(window: &WebviewWindow) -> Option<Placement> {
    // macOS "zoomed" is an ordinary frame. Elsewhere a maximized window reports
    // a frame that is not one the user chose.
    if window.is_fullscreen().ok()?
        || window.is_minimized().ok()?
        || (!cfg!(target_os = "macos") && window.is_maximized().ok()?)
    {
        return None;
    }
    let scale = window.scale_factor().ok()?;
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?.to_logical::<f64>(scale);
    let convert = desktop_unit(scale) / scale;
    Some(Placement {
        x: f64::from(position.x) * convert,
        y: f64::from(position.y) * convert,
        width: size.width,
        height: size.height,
    })
    .filter(Placement::valid)
}

/// The placement given to a new window, to be handed to [`track`].
pub(crate) struct Opening(Option<Placement>);

impl Place {
    fn path(&self, app: &AppHandle) -> Option<PathBuf> {
        app.path()
            .app_config_dir()
            .ok()
            .map(|dir| dir.join(self.file))
    }

    fn last(&self, app: &AppHandle) -> Option<Placement> {
        let mut memory = crate::lock::guard(&self.memory);
        if !memory.loaded {
            memory.loaded = true;
            memory.last = self
                .path(app)
                .and_then(|path| match jsonfile::read::<Placement>(&path) {
                    Loaded::Ok(placement) | Loaded::Recovered(placement) => Some(placement),
                    Loaded::Missing | Loaded::Corrupt => None,
                })
                .filter(Placement::valid);
        }
        memory.last
    }

    fn save(&self, app: &AppHandle) {
        let mut memory = crate::lock::guard(&self.memory);
        let (true, Some(placement), Some(path)) = (memory.unsaved, memory.last, self.path(app))
        else {
            return;
        };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        match jsonfile::save(&path, &placement) {
            Ok(()) => memory.unsaved = false,
            Err(_) => crate::dlog::log("video: could not save the popout placement"),
        }
    }

    /// Give a window that is still being built the last size and position.
    pub(crate) fn restore<'a>(
        &self,
        app: &'a AppHandle,
        builder: WebviewWindowBuilder<'a, Wry, AppHandle>,
    ) -> (WebviewWindowBuilder<'a, Wry, AppHandle>, Opening) {
        let Some(saved) = self.last(app) else {
            return (
                builder.inner_size(self.default.0, self.default.1),
                Opening(None),
            );
        };
        let areas: Vec<Area> = app
            .primary_monitor()
            .ok()
            .flatten()
            .iter()
            .chain(&app.available_monitors().unwrap_or_default())
            .map(Area::of)
            .collect();
        let others = app
            .webview_windows()
            .keys()
            .filter(|label| (self.mine)(label))
            .count();
        let placed = fit(saved, &areas, others, self.min);
        let builder = builder.inner_size(placed.width, placed.height);
        // The builder takes logical positions only; `track` sets the physical one.
        #[cfg(not(windows))]
        let builder = builder.position(placed.x, placed.y);
        (builder, Opening(Some(placed)))
    }

    /// Finish placing a hidden window, then remember where the user moves it.
    pub(crate) fn track(&'static self, app: &AppHandle, window: &WebviewWindow, opening: Opening) {
        #[cfg(windows)]
        if let Some(placed) = opening.0 {
            let _ = window.set_position(tauri::PhysicalPosition::new(
                placed.x.round() as i32,
                placed.y.round() as i32,
            ));
            // Again, now that the window has the scale of its monitor.
            let _ = window.set_size(tauri::LogicalSize::new(placed.width, placed.height));
        }
        let app = app.clone();
        let view = window.clone();
        let untouched = Mutex::new(opening.0);
        window.on_window_event(move |event| match event {
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                let Some(now) = read(&view) else { return };
                let mut untouched = crate::lock::guard(&untouched);
                if untouched.is_some_and(|placed| placed.near(&now)) {
                    return;
                }
                *untouched = None;
                let mut memory = crate::lock::guard(&self.memory);
                memory.last = Some(now);
                memory.unsaved = true;
            }
            tauri::WindowEvent::Destroyed => self.save(&app),
            _ => {}
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{Area, Placement, NEWS, VIDEO};

    fn fit(saved: Placement, areas: &[Area], others: usize) -> Placement {
        super::fit(saved, areas, others, VIDEO.min)
    }

    const LAPTOP: Area = Area {
        x: 0.0,
        y: 25.0,
        width: 1440.0,
        height: 875.0,
        unit: 1.0,
    };
    const EXTERNAL: Area = Area {
        x: 1440.0,
        y: 0.0,
        width: 2560.0,
        height: 1440.0,
        unit: 1.0,
    };

    fn at(x: f64, y: f64, width: f64, height: f64) -> Placement {
        Placement {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn a_placement_on_any_monitor_is_kept_exactly() {
        for saved in [
            at(1000.0, 600.0, 420.0, 280.0),
            at(3500.0, 1100.0, 480.0, 320.0),
            // Partly off the edge on purpose.
            at(1300.0, 700.0, 420.0, 280.0),
            at(-200.0, 300.0, 420.0, 280.0),
        ] {
            assert_eq!(fit(saved, &[LAPTOP, EXTERNAL], 0), saved);
        }
    }

    #[test]
    fn a_video_from_an_unplugged_monitor_moves_onto_the_primary_one() {
        let saved = at(3500.0, 1100.0, 480.0, 320.0);
        assert_eq!(
            fit(saved, &[LAPTOP], 0),
            at(1440.0 - 480.0, 900.0 - 320.0, 480.0, 320.0)
        );
        let left = at(-1500.0, -300.0, 480.0, 320.0);
        assert_eq!(fit(left, &[LAPTOP], 0), at(0.0, 25.0, 480.0, 320.0));
    }

    #[test]
    fn a_title_bar_out_of_reach_is_brought_back() {
        let below = fit(at(500.0, 890.0, 480.0, 320.0), &[LAPTOP], 0);
        assert_eq!(below, at(500.0, 580.0, 480.0, 320.0));
        let above = fit(at(500.0, -200.0, 480.0, 320.0), &[LAPTOP], 0);
        assert_eq!(above, at(500.0, 25.0, 480.0, 320.0));
    }

    #[test]
    fn the_size_fits_the_monitor_and_stays_usable() {
        let big = fit(at(0.0, 25.0, 3000.0, 2000.0), &[LAPTOP], 0);
        assert_eq!((big.width, big.height), (1440.0, 875.0));
        let tiny = fit(at(10.0, 30.0, 1.0, 1.0), &[LAPTOP], 0);
        assert_eq!((tiny.width, tiny.height), (160.0, 90.0));
    }

    #[test]
    fn a_news_window_stays_wide_enough_to_read() {
        let tiny = super::fit(at(10.0, 30.0, 1.0, 1.0), &[LAPTOP], 0, NEWS.min);
        assert_eq!((tiny.width, tiny.height), (360.0, 320.0));
    }

    #[test]
    fn a_scaled_windows_monitor_uses_physical_positions_and_logical_sizes() {
        let hidpi = Area {
            x: 0.0,
            y: 0.0,
            width: 2880.0,
            height: 1800.0,
            unit: 2.0,
        };
        let saved = at(2000.0, 1200.0, 400.0, 260.0);
        assert_eq!(fit(saved, &[hidpi], 0), saved);
        let gone = at(9000.0, 9000.0, 400.0, 260.0);
        assert_eq!(
            fit(gone, &[hidpi], 0),
            at(2880.0 - 800.0, 1800.0 - 520.0, 400.0, 260.0)
        );
    }

    #[test]
    fn a_second_video_does_not_cover_the_first() {
        let corner = at(960.0, 580.0, 480.0, 320.0);
        assert_eq!(
            fit(corner, &[LAPTOP], 1),
            at(928.0, 548.0, 480.0, 320.0),
            "a corner video shifts toward the middle"
        );
        let top_left = at(0.0, 25.0, 480.0, 320.0);
        assert_eq!(fit(top_left, &[LAPTOP], 1), at(32.0, 57.0, 480.0, 320.0));
    }

    #[test]
    fn without_monitor_information_the_placement_is_unchanged() {
        let saved = at(50.0, 60.0, 480.0, 320.0);
        assert_eq!(fit(saved, &[], 0), saved);
    }

    #[test]
    fn damaged_values_are_refused() {
        assert!(at(-1500.0, 0.0, 480.0, 320.0).valid());
        assert!(!at(f64::NAN, 0.0, 480.0, 320.0).valid());
        assert!(!at(0.0, 0.0, 0.0, 320.0).valid());
        assert!(!at(1e12, 0.0, 480.0, 320.0).valid());
    }
}
