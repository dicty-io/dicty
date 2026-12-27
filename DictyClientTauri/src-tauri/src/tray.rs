use std::sync::Mutex;
use tauri::{
    menu::{CheckMenuItemBuilder, IsMenuItem, Menu, MenuItemBuilder, PredefinedMenuItem, Submenu},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Listener, Manager, Wry,
};

const TRAY_ID: &str = "dicty";

#[derive(Debug, Clone, serde::Deserialize)]
pub struct TrayChoice {
    pub id: String,
    pub label: String,
}

/// What the menu offers. The choices live in the webview, which sends them here.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default)]
pub struct TrayState {
    pub modes: Vec<TrayChoice>,
    pub active_mode: String,
    /// Empty when the active mode has no text style, such as a meeting.
    pub styles: Vec<TrayChoice>,
    pub active_style: String,
    pub devices: Vec<TrayChoice>,
    /// Empty for the Windows default microphone.
    pub active_device: String,
    pub incognito: bool,
}

static STATE: Mutex<Option<TrayState>> = Mutex::new(None);

type Items = Vec<Box<dyn IsMenuItem<Wry>>>;

fn item(app: &AppHandle, id: &str, label: &str, enabled: bool) -> tauri::Result<Box<dyn IsMenuItem<Wry>>> {
    Ok(Box::new(
        MenuItemBuilder::with_id(id, label).enabled(enabled).build(app)?,
    ))
}

fn separator(app: &AppHandle) -> tauri::Result<Box<dyn IsMenuItem<Wry>>> {
    Ok(Box::new(PredefinedMenuItem::separator(app)?))
}

/// Windows underlines the letter after a single '&' in a menu.
fn menu_label(label: &str) -> String {
    label.replace('&', "&&")
}

fn active_label<'a>(choices: &'a [TrayChoice], active: &str) -> Option<&'a str> {
    choices
        .iter()
        .find(|choice| choice.id == active)
        .map(|choice| choice.label.as_str())
}

fn choice_menu(
    app: &AppHandle,
    title: &str,
    kind: &str,
    choices: &[TrayChoice],
    active: &str,
) -> tauri::Result<Box<dyn IsMenuItem<Wry>>> {
    let title = match active_label(choices, active) {
        Some(label) => format!("{}: {}", title, menu_label(label)),
        None => title.to_string(),
    };
    let submenu = Submenu::new(app, title, true)?;
    for choice in choices {
        let entry = CheckMenuItemBuilder::with_id(
            format!("{}:{}", kind, choice.id),
            menu_label(&choice.label),
        )
        .checked(choice.id == active)
        .build(app)?;
        submenu.append(&entry)?;
    }
    Ok(Box::new(submenu))
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let state = STATE.lock().unwrap().clone().unwrap_or_default();
    let is_recording = crate::hotkey::is_recording();

    let mut items: Items = vec![item(
        app,
        "toggle_record",
        if is_recording { "Stop Dictation" } else { "Start Dictation" },
        true,
    )?];
    if is_recording {
        let pause = if crate::hotkey::is_paused() { "Resume Recording" } else { "Pause Recording" };
        items.push(item(app, "toggle_pause", pause, true)?);
        items.push(item(app, "cancel_record", "Cancel Recording", true)?);
    }
    items.push(separator(app)?);

    if !state.modes.is_empty() {
        items.push(choice_menu(app, "Mode", "mode", &state.modes, &state.active_mode)?);
        if !state.styles.is_empty() {
            items.push(choice_menu(app, "Style", "style", &state.styles, &state.active_style)?);
        }
        items.push(choice_menu(app, "Microphone", "device", &state.devices, &state.active_device)?);
        items.push(Box::new(
            CheckMenuItemBuilder::with_id("incognito", "Incognito Mode")
                .checked(state.incognito)
                .build(app)?,
        ));
        items.push(separator(app)?);
    }

    items.push(item(app, "open_main", "Open Dicty Studio...", true)?);
    items.push(item(app, "open_preferences", "Preferences...", true)?);
    items.push(item(app, "open_tutorial", "Replay Welcome Tutorial...", true)?);
    items.push(separator(app)?);
    items.push(item(app, "quit", "Quit Dicty", true)?);

    let refs: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(|item| item.as_ref()).collect();
    Menu::with_items(app, &refs)
}

fn refresh(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    match build_menu(app) {
        Ok(menu) => {
            let _ = tray.set_menu(Some(menu));
        }
        Err(e) => eprintln!("[!] Failed to update the tray menu: {}", e),
    }
}

/// Tauri command to show the user's modes, styles and microphones in the tray menu
#[tauri::command]
pub async fn update_tray_menu(app: AppHandle, state: TrayState) {
    *STATE.lock().unwrap() = Some(state);
    refresh(&app);
}

/// Splits the id of a choice, such as "mode:prof_1", into its kind and value.
fn parse_choice(id: &str) -> Option<(&str, &str)> {
    id.split_once(':')
        .filter(|(kind, _)| matches!(*kind, "mode" | "style" | "device"))
}

pub fn send_action(app: &AppHandle, kind: &str, value: &str) {
    let _ = app.emit_to(
        "main",
        "dicty:tray-action",
        serde_json::json!({ "kind": kind, "value": value }),
    );
}

fn on_menu_event(app: &AppHandle, id: &str) {
    if let Some((kind, value)) = parse_choice(id) {
        send_action(app, kind, value);
        // Windows flips the check mark by itself, also on the active choice.
        refresh(app);
        return;
    }
    match id {
        "toggle_record" => {
            let _ = app.emit("dicty:toggle-recording", ());
        }
        "toggle_pause" => {
            let _ = app.emit("dicty:toggle-pause", ());
        }
        "cancel_record" => {
            let _ = app.emit("dicty:cancel-recording", ());
        }
        "incognito" => {
            send_action(app, "incognito", "");
            refresh(app);
        }
        "open_main" => crate::desktop::show_main_window(app),
        "open_preferences" => {
            crate::desktop::show_main_window(app);
            send_action(app, "open", "preferences");
        }
        "open_tutorial" => {
            crate::desktop::show_main_window(app);
            send_action(app, "open", "tutorial");
        }
        "quit" => {
            crate::media::restore_on_exit();
            let state = app.state::<crate::engine::EngineState>();
            crate::engine::stop_engine(&state);
            std::process::exit(0);
        }
        _ => {}
    }
}

pub fn setup_tray(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let menu = build_menu(app)?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .tooltip("Dicty AI Voice Assistant");

    // High-resolution anti-aliased 64x64 RGBA icon buffer for high-DPI Windows tray
    const TRAY_RGBA_64: &[u8] = include_bytes!("../icons/tray-icon-64.rgba");
    let tray_image = tauri::image::Image::new(TRAY_RGBA_64, 64, 64);
    builder = builder.icon(tray_image);

    let tray = builder
        .on_menu_event(|app, event| on_menu_event(app, event.id.as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = event
            {
                crate::desktop::show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    // Keep the tray icon alive so it is never dropped
    app.manage(tray);

    // The recording entries depend on what Dicty is doing.
    let handle = app.clone();
    app.listen("dicty:recording-state-changed", move |_| refresh(&handle));

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn choice_ids_keep_their_whole_value() {
        assert_eq!(parse_choice("mode:prof_1"), Some(("mode", "prof_1")));
        assert_eq!(
            parse_choice("device:Mic (USB: 2)"),
            Some(("device", "Mic (USB: 2)"))
        );
        assert_eq!(parse_choice("device:"), Some(("device", "")));
        assert_eq!(parse_choice("quit"), None);
    }

    #[test]
    fn ampersands_stay_visible() {
        assert_eq!(menu_label("Code & Architecture"), "Code && Architecture");
    }
}
