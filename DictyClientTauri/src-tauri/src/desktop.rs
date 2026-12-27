//! How Dicty sits on the desktop: the main window and its taskbar button, the
//! start with Windows, the place of the recording overlay and its voice level.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

/// Passed by the Windows startup entry, so Dicty opens in the tray only.
pub const AUTOSTART_ARG: &str = "--autostart";

static SHOW_IN_TASKBAR: AtomicBool = AtomicBool::new(true);

pub fn is_autostart(args: impl IntoIterator<Item = String>) -> bool {
    args.into_iter().any(|arg| arg == AUTOSTART_ARG)
}

/// Brings the main window to the front, from the tray or from a minimized state.
pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        // Windows adds the taskbar button again each time a window is shown.
        let _ = window.set_skip_taskbar(!SHOW_IN_TASKBAR.load(Ordering::SeqCst));
        let _ = window.set_focus();
    }
}

/// A minimized window without a taskbar button could not be reached, so it goes
/// to the tray instead.
pub fn hide_if_minimized_without_taskbar(window: &WebviewWindow) {
    if !SHOW_IN_TASKBAR.load(Ordering::SeqCst) && window.is_minimized().unwrap_or(false) {
        let _ = window.hide();
    }
}

#[tauri::command]
pub fn set_show_in_taskbar(app: AppHandle, show: bool) -> Result<(), String> {
    SHOW_IN_TASKBAR.store(show, Ordering::SeqCst);
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "The main window is not open.".to_string())?;
    window.set_skip_taskbar(!show).map_err(|e| e.to_string())
}

/// Colours the title bar. No theme follows the Windows setting.
#[tauri::command]
pub fn set_app_theme(app: AppHandle, theme: String) {
    app.set_theme(match theme.as_str() {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    });
}

#[tauri::command]
pub fn get_launch_on_startup() -> bool {
    autostart::is_enabled()
}

#[tauri::command]
pub fn set_launch_on_startup(enabled: bool) -> Result<bool, String> {
    autostart::set(enabled)?;
    Ok(autostart::is_enabled())
}

#[cfg(windows)]
mod autostart {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, WIN32_ERROR};
    use windows::Win32::System::Registry::{
        RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ,
        RRF_RT_REG_BINARY, RRF_RT_REG_SZ,
    };

    const RUN_KEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
    /// Where Windows keeps what was switched off in Task Manager.
    const APPROVED_KEY: PCWSTR =
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run");
    const VALUE: PCWSTR = w!("Dicty");

    pub fn is_enabled() -> bool {
        let has_entry = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, RUN_KEY, VALUE, RRF_RT_REG_SZ, None, None, None)
        } == ERROR_SUCCESS;

        let mut state = [0u8; 12];
        let mut size = state.len() as u32;
        let has_state = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                APPROVED_KEY,
                VALUE,
                RRF_RT_REG_BINARY,
                None,
                Some(state.as_mut_ptr().cast()),
                Some(&mut size),
            )
        } == ERROR_SUCCESS;

        has_entry && !(has_state && super::is_switched_off(&state))
    }

    pub fn set(enabled: bool) -> Result<(), String> {
        if !enabled {
            return check(unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN_KEY, VALUE) });
        }
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let command = HSTRING::from(super::startup_command(&exe.to_string_lossy()));
        // The size counts bytes and includes the closing zero.
        let size = (command.len() + 1) * std::mem::size_of::<u16>();
        check(unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                RUN_KEY,
                VALUE,
                REG_SZ.0,
                Some(command.as_ptr().cast()),
                size as u32,
            )
        })?;
        check(unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, APPROVED_KEY, VALUE) })
    }

    fn check(result: WIN32_ERROR) -> Result<(), String> {
        if result == ERROR_SUCCESS || result == ERROR_FILE_NOT_FOUND {
            Ok(())
        } else {
            Err(format!(
                "Windows did not save the startup setting (error {}).",
                result.0
            ))
        }
    }
}

#[cfg(not(windows))]
mod autostart {
    pub fn is_enabled() -> bool {
        false
    }

    pub fn set(_enabled: bool) -> Result<(), String> {
        Err("Starting with the system is only available on Windows.".to_string())
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn startup_command(exe: &str) -> String {
    format!("\"{}\" {}", exe, AUTOSTART_ARG)
}

/// The first byte is odd when the entry was switched off.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_switched_off(state: &[u8]) -> bool {
    state.first().is_some_and(|flag| flag & 1 == 1)
}

const EXPANDED_SIZE: (f64, f64) = (430.0, 136.0);
const MINI_SIZE: (f64, f64) = (180.0, 48.0);
/// Distance from the edge of the screen, in logical pixels.
const EDGE_MARGIN: f64 = 16.0;
/// A shorter move is a click on the overlay, not a drag.
const DRAG_THRESHOLD: i32 = 8;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Dock {
    Top,
    Bottom,
    Freeform,
}

struct OverlayPlacement {
    dock: Dock,
    /// Where the user left the overlay, in physical pixels.
    freeform: Option<(i32, i32)>,
    /// Where Dicty put it last, to tell whether the user moved it.
    placed: Option<(i32, i32)>,
    mini: bool,
}

static PLACEMENT: Mutex<OverlayPlacement> = Mutex::new(OverlayPlacement {
    dock: Dock::Bottom,
    freeform: None,
    placed: None,
    mini: false,
});

#[derive(Debug, Clone, Copy, PartialEq)]
struct Area {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

impl Area {
    fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }
}

/// The nearest place where the whole overlay is on the screen.
fn keep_inside(area: Area, origin: (i32, i32), size: (i32, i32)) -> (i32, i32) {
    let fit = |start: i32, length: i32, at: i32, size: i32| at.min(start + length - size).max(start);
    (
        fit(area.x, area.width, origin.0, size.0),
        fit(area.y, area.height, origin.1, size.1),
    )
}

fn docked_origin(dock: Dock, area: Area, size: (i32, i32), margin: i32) -> (i32, i32) {
    let x = area.x + (area.width - size.0) / 2;
    let y = match dock {
        Dock::Top => area.y + margin,
        _ => area.y + area.height - size.1 - margin,
    };
    (x, y)
}

#[tauri::command]
pub fn set_overlay_placement(dock: String, x: Option<i32>, y: Option<i32>) {
    let mut placement = PLACEMENT.lock().unwrap();
    placement.dock = match dock.as_str() {
        "top" => Dock::Top,
        "freeform" => Dock::Freeform,
        _ => Dock::Bottom,
    };
    placement.freeform = x.zip(y);
    // The overlay moves when it is placed next. Until then its old place is not a drag.
    placement.placed = None;
}

/// Puts the overlay where the user wants it, on the screen with the mouse.
pub fn place_overlay(app: &AppHandle) {
    let Some(overlay) = app.get_webview_window("overlay") else {
        return;
    };
    let Ok(monitors) = overlay.available_monitors() else {
        return;
    };
    // The usable part of each screen, its scale, and the whole screen with the taskbar.
    let areas: Vec<(Area, f64, Area)> = monitors
        .iter()
        .map(|monitor| {
            let area = monitor.work_area();
            (
                Area {
                    x: area.position.x,
                    y: area.position.y,
                    width: area.size.width as i32,
                    height: area.size.height as i32,
                },
                monitor.scale_factor(),
                Area {
                    x: monitor.position().x,
                    y: monitor.position().y,
                    width: monitor.size().width as i32,
                    height: monitor.size().height as i32,
                },
            )
        })
        .collect();

    // This waits for the main thread, which may itself be waiting for the lock.
    let cursor = app
        .cursor_position()
        .map(|position| (position.x as i32, position.y as i32))
        .unwrap_or_default();

    let mut placement = PLACEMENT.lock().unwrap();
    // A saved place is only used while its screen is still connected.
    let freeform = placement
        .freeform
        .filter(|_| placement.dock == Dock::Freeform)
        .and_then(|(x, y)| {
            areas
                .iter()
                .find(|(area, ..)| area.contains(x + DRAG_THRESHOLD, y + DRAG_THRESHOLD))
                .map(|(area, scale, _)| (*area, *scale, (x, y)))
        });
    let (area, scale) = match freeform {
        Some((area, scale, _)) => (area, scale),
        None => {
            let under_mouse = areas.iter().find(|(.., screen)| screen.contains(cursor.0, cursor.1));
            match under_mouse.or(areas.first()) {
                Some((area, scale, _)) => (*area, *scale),
                None => return,
            }
        }
    };

    let logical = if placement.mini { MINI_SIZE } else { EXPANDED_SIZE };
    let size = (
        (logical.0 * scale).round() as i32,
        (logical.1 * scale).round() as i32,
    );
    let margin = (EDGE_MARGIN * scale).round() as i32;
    let origin = match freeform {
        Some((_, _, origin)) => keep_inside(area, origin, size),
        None => docked_origin(placement.dock, area, size, margin),
    };

    // Moving first, because a screen with another scale resizes the window.
    let _ = overlay.set_position(PhysicalPosition::new(origin.0, origin.1));
    let _ = overlay.set_size(PhysicalSize::new(size.0 as u32, size.1 as u32));
    placement.placed = Some(origin);
}

/// Remembers a place the user dragged the overlay to.
pub fn remember_overlay_position(app: &AppHandle) {
    let Some(position) = app
        .get_webview_window("overlay")
        .and_then(|overlay| overlay.outer_position().ok())
    else {
        return;
    };
    let mut placement = PLACEMENT.lock().unwrap();
    let Some(placed) = placement.placed else {
        return;
    };
    if !was_dragged(placed, (position.x, position.y)) {
        return;
    }
    placement.dock = Dock::Freeform;
    placement.freeform = Some((position.x, position.y));
    placement.placed = placement.freeform;
    drop(placement);
    let _ = app.emit(
        "dicty:overlay-moved",
        serde_json::json!({ "x": position.x, "y": position.y }),
    );
}

fn was_dragged(placed: (i32, i32), current: (i32, i32)) -> bool {
    (current.0 - placed.0).abs() > DRAG_THRESHOLD || (current.1 - placed.1).abs() > DRAG_THRESHOLD
}

/// Tauri command to resize the overlay window between mini pill and expanded modes
#[tauri::command]
pub async fn set_overlay_mode(app: AppHandle, mini: bool) -> Result<(), String> {
    remember_overlay_position(&app);
    PLACEMENT.lock().unwrap().mini = mini;
    place_overlay(&app);
    Ok(())
}

const NOTICE_WIDTH: f64 = 560.0;

/// Tauri command: shows the notice window at the top of the screen with the mouse,
/// or hides it. It never takes the focus from the app the user is typing in.
#[tauri::command]
pub async fn set_notice_visible(app: AppHandle, visible: bool, height: f64) -> Result<(), String> {
    let notice = app
        .get_webview_window("notice")
        .ok_or_else(|| "The notice window is not open.".to_string())?;
    if !visible {
        return notice.hide().map_err(|e| e.to_string());
    }
    let cursor = app.cursor_position().unwrap_or_default();
    let monitor = notice
        .monitor_from_point(cursor.x, cursor.y)
        .ok()
        .flatten()
        .or(notice.primary_monitor().ok().flatten())
        .ok_or_else(|| "No screen found.".to_string())?;
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let width = (NOTICE_WIDTH * scale).round() as i32;
    let mut top = area.position.y + (EDGE_MARGIN * scale).round() as i32;
    if PLACEMENT.lock().unwrap().dock == Dock::Top {
        // Below the recording overlay, which may still be there.
        top += ((EXPANDED_SIZE.1 + EDGE_MARGIN) * scale).round() as i32;
    }
    let left = area.position.x + (area.size.width as i32 - width) / 2;
    let _ = notice.set_position(PhysicalPosition::new(left, top));
    let _ = notice.set_size(PhysicalSize::new(
        width as u32,
        (height.clamp(40.0, 300.0) * scale).round() as u32,
    ));
    notice.show().map_err(|e| e.to_string())?;
    let _ = notice.set_always_on_top(true);
    Ok(())
}

/// Tauri command: opens a page of the main window from one of the small windows
#[tauri::command]
pub fn open_main_page(app: AppHandle, page: String) {
    show_main_window(&app);
    crate::tray::send_action(&app, "open", &page);
}

/// The engine sends the microphone level here as text, 20 times a second.
const VOLUME_ADDRESS: (std::net::Ipv4Addr, u16) = (std::net::Ipv4Addr::LOCALHOST, 55555);

/// Passes the voice level on to the overlay while Dicty records.
pub fn start_volume_listener(app: AppHandle) {
    std::thread::spawn(move || {
        let socket = match std::net::UdpSocket::bind(VOLUME_ADDRESS) {
            Ok(socket) => socket,
            Err(e) => {
                eprintln!("[!] No voice level for the overlay: {}", e);
                return;
            }
        };
        let mut buffer = [0u8; 64];
        loop {
            match socket.recv(&mut buffer) {
                Ok(length) => {
                    if !crate::hotkey::is_recording() {
                        continue;
                    }
                    if let Some(volume) = parse_volume(&buffer[..length]) {
                        let _ = app.emit_to("overlay", "dicty:volume", volume);
                    }
                }
                // Windows reports a packet that is too long as an error. Skip it.
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(50)),
            }
        }
    });
}

fn parse_volume(packet: &[u8]) -> Option<f32> {
    std::str::from_utf8(packet)
        .ok()?
        .trim()
        .parse::<f32>()
        .ok()
        .filter(|volume| volume.is_finite() && *volume >= 0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Area = Area {
        x: -1920,
        y: 0,
        width: 1920,
        height: 1040,
    };

    #[test]
    fn overlay_is_centered_on_the_docked_edge() {
        let size = (430, 136);
        assert_eq!(docked_origin(Dock::Bottom, SCREEN, size, 16), (-1175, 888));
        assert_eq!(docked_origin(Dock::Top, SCREEN, size, 16), (-1175, 16));
    }

    #[test]
    fn a_saved_place_is_moved_back_onto_the_screen() {
        let size = (430, 136);
        assert_eq!(keep_inside(SCREEN, (-1000, 500), size), (-1000, 500));
        assert_eq!(keep_inside(SCREEN, (-100, 1000), size), (-430, 904));
        assert_eq!(keep_inside(SCREEN, (-2000, -5), size), (-1920, 0));
    }

    #[test]
    fn screens_do_not_share_their_edge() {
        assert!(SCREEN.contains(-1920, 0));
        assert!(SCREEN.contains(-1, 1039));
        assert!(!SCREEN.contains(0, 0));
        assert!(!SCREEN.contains(-1, 1040));
    }

    #[test]
    fn a_click_is_not_a_drag() {
        assert!(!was_dragged((100, 100), (104, 92)));
        assert!(was_dragged((100, 100), (100, 120)));
    }

    #[test]
    fn volume_packets_are_checked() {
        assert_eq!(parse_volume(b"0.25"), Some(0.25));
        assert_eq!(parse_volume(b"nan"), None);
        assert_eq!(parse_volume(b"-1"), None);
        assert_eq!(parse_volume(b"\xff"), None);
    }

    #[test]
    fn startup_entry_opens_in_the_tray() {
        let command = startup_command("C:\\Program Files\\Dicty\\dicty.exe");
        assert_eq!(command, "\"C:\\Program Files\\Dicty\\dicty.exe\" --autostart");
        assert!(is_autostart(["dicty.exe".into(), "--autostart".into()]));
        assert!(!is_autostart(["dicty.exe".into()]));
    }

    #[test]
    fn task_manager_can_switch_the_startup_entry_off() {
        assert!(is_switched_off(&[3, 0, 0]));
        assert!(!is_switched_off(&[2, 0, 0]));
        assert!(!is_switched_off(&[]));
    }
}
