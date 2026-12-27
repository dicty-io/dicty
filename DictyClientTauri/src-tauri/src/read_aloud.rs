//! Reads the text selected in any app aloud. The hotkey takes the selection and hands
//! it to the player window, which asks the engine for the audio and plays it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize};

const NOTHING_SELECTED: &str =
    "No text is selected. Select some text first, then press the read-aloud shortcut.";

/// The player is preparing or playing something.
static IS_ACTIVE: AtomicBool = AtomicBool::new(false);
/// The hotkey is held down, for the "hold to read" style.
static IS_HELD: AtomicBool = AtomicBool::new(false);
/// Only one selection is taken at a time.
static IS_CAPTURING: AtomicBool = AtomicBool::new(false);

/// Starts reading the selection, or stops what is being read.
pub async fn toggle(app: &AppHandle) {
    if IS_ACTIVE.load(Ordering::SeqCst) {
        stop(app);
    } else {
        read_selection(app, false).await;
    }
}

/// Call this before the task that runs `hold_pressed`: the release can be handled first.
pub fn mark_held(held: bool) {
    IS_HELD.store(held, Ordering::SeqCst);
}

pub async fn hold_pressed(app: &AppHandle) {
    read_selection(app, true).await;
}

pub fn stop(app: &AppHandle) {
    let _ = app.emit("dicty:read-aloud-stop", ());
}

async fn read_selection(app: &AppHandle, only_while_held: bool) {
    if IS_CAPTURING.swap(true, Ordering::SeqCst) {
        return;
    }
    let text = crate::paste::selected_text().await;
    IS_CAPTURING.store(false, Ordering::SeqCst);
    if only_while_held && !IS_HELD.load(Ordering::SeqCst) {
        return;
    }
    match text {
        Ok(Some(text)) => {
            let _ = app.emit("dicty:read-aloud", serde_json::json!({ "text": text }));
        }
        problem => {
            let message = problem.err().unwrap_or(NOTHING_SELECTED);
            let _ = app.emit("dicty:backend-error", serde_json::json!({ "error": message }));
        }
    }
}

const PLAYER_SIZE: (f64, f64) = (460.0, 64.0);
/// Distance from the bottom of the screen, above the recording overlay.
const PLAYER_MARGIN: f64 = 160.0;

/// Where the user left the player, in physical pixels.
static PLAYER_ORIGIN: Mutex<Option<(i32, i32)>> = Mutex::new(None);

/// Tauri command: shows or hides the floating player. It never takes the focus. When
/// it closes, the answer is the place to put it the next time.
#[tauri::command]
pub async fn set_player_visible(
    app: AppHandle,
    visible: bool,
    x: Option<i32>,
    y: Option<i32>,
) -> Result<Option<(i32, i32)>, String> {
    let was_active = IS_ACTIVE.swap(visible, Ordering::SeqCst);
    let player = app
        .get_webview_window("player")
        .ok_or_else(|| "The player window is not open.".to_string())?;
    if !visible {
        if was_active {
            if let Ok(position) = player.outer_position() {
                *PLAYER_ORIGIN.lock().unwrap() = Some((position.x, position.y));
            }
        }
        player.hide().map_err(|e| e.to_string())?;
        return Ok(*PLAYER_ORIGIN.lock().unwrap());
    }
    if was_active {
        return Ok(None);
    }

    let saved = PLAYER_ORIGIN.lock().unwrap().or(x.zip(y));
    // A saved place is only used while its screen is still connected.
    let saved_screen = saved.and_then(|(x, y)| {
        player
            .monitor_from_point(f64::from(x) + 8.0, f64::from(y) + 8.0)
            .ok()
            .flatten()
    });
    let cursor = app.cursor_position().unwrap_or_default();
    let monitor = saved_screen
        .clone()
        .or(player.monitor_from_point(cursor.x, cursor.y).ok().flatten())
        .or(player.primary_monitor().ok().flatten())
        .ok_or_else(|| "No screen found.".to_string())?;
    let scale = monitor.scale_factor();
    let size = (
        (PLAYER_SIZE.0 * scale).round() as i32,
        (PLAYER_SIZE.1 * scale).round() as i32,
    );
    let origin = saved.filter(|_| saved_screen.is_some()).unwrap_or_else(|| {
        let area = monitor.work_area();
        (
            area.position.x + (area.size.width as i32 - size.0) / 2,
            area.position.y + area.size.height as i32
                - size.1
                - (PLAYER_MARGIN * scale).round() as i32,
        )
    });
    let _ = player.set_position(PhysicalPosition::new(origin.0, origin.1));
    let _ = player.set_size(PhysicalSize::new(size.0 as u32, size.1 as u32));
    player.show().map_err(|e| e.to_string())?;
    let _ = player.set_always_on_top(true);
    Ok(None)
}
