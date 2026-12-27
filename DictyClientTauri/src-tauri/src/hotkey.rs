use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Listener, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::read_aloud;
use crate::dictation_settings;
use crate::engine_http;

use std::collections::HashMap;
use std::sync::Mutex;

pub static PROFILES: &[(&str, &str, &str, &str)] = &[
    (
        "prof_1",
        "General Dictation",
        "dictation",
        "punctuation_fast",
    ),
    ("prof_2", "Code & Architecture", "dictation", "custom"),
    ("prof_3", "Architecture Librarian", "librarian", "note"),
    ("prof_4", "Meeting Assistant", "meeting", "note"),
    (
        "prof_focused_meeting",
        "Focused App Meeting",
        "focused_meeting",
        "note",
    ),
    ("prof_5", "Book & Prose", "dictation", "book"),
];

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ProfileSyncItem {
    pub id: String,
    pub name: String,
    pub mode_type: String,
    pub format_style: String,
    pub whisper_model: String,
    #[serde(default)]
    pub custom_prompt: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub target_apps: Vec<String>,
}

static REGISTERED_PROFILES: Mutex<Option<Vec<ProfileSyncItem>>> = Mutex::new(None);

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct RunningAppInfo {
    pub process_name: String,
    pub window_title: String,
    pub pid: u32,
}

/// Modes the user picked by hand, which go before the rules for single apps.
struct ManualPicks {
    /// For one recording only, from the overlay.
    mode: Option<String>,
    /// The active mode itself was picked by hand.
    is_manual: bool,
    /// How long that lasts. Empty until the webview has sent it.
    scope: String,
    /// Go up with each pick, to tell a new one from the one a recording used.
    mode_count: u64,
    manual_count: u64,
    /// The counts at the stop of the recording that is being processed.
    stopped_at: Option<(u64, u64)>,
}

impl ManualPicks {
    const fn new() -> Self {
        Self {
            mode: None,
            is_manual: false,
            scope: String::new(),
            mode_count: 0,
            manual_count: 0,
            stopped_at: None,
        }
    }

    fn pick_mode(&mut self, mode: Option<String>) {
        if mode.is_some() {
            self.mode_count += 1;
        }
        self.mode = mode;
    }

    fn set_manual(&mut self, active: bool) {
        if active {
            self.manual_count += 1;
        }
        self.is_manual = active;
    }

    fn start(&mut self) -> (Option<String>, bool) {
        self.stopped_at = None;
        (self.mode.clone(), self.is_manual)
    }

    /// What the recording that ends now uses. Later picks belong to the next one.
    fn stop(&mut self) -> (Option<String>, bool) {
        self.stopped_at = Some((self.mode_count, self.manual_count));
        (self.mode.clone(), self.is_manual)
    }

    /// The recording is done or cancelled. Its picks end with it, but not those
    /// made while it was processed.
    fn end(&mut self) {
        let (mode_count, manual_count) =
            self.stopped_at.take().unwrap_or((self.mode_count, self.manual_count));
        if self.mode_count == mode_count {
            self.mode = None;
        }
        let is_for_one_recording = self.scope.is_empty() || self.scope == "recording";
        if is_for_one_recording && self.manual_count == manual_count {
            self.is_manual = false;
        }
    }
}

static MANUAL_PICKS: Mutex<ManualPicks> = Mutex::new(ManualPicks::new());

fn manual_picks() -> std::sync::MutexGuard<'static, ManualPicks> {
    MANUAL_PICKS.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[tauri::command]
pub fn set_recording_mode_override(mode_id: Option<String>) -> Result<(), String> {
    manual_picks().pick_mode(mode_id);
    Ok(())
}

#[tauri::command]
pub fn set_manual_override_active(active: bool) -> Result<(), String> {
    manual_picks().set_manual(active);
    Ok(())
}

#[tauri::command]
pub fn set_override_scope(scope: String) -> Result<(), String> {
    manual_picks().scope = scope;
    Ok(())
}

static PROFILE_MODELS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

pub fn get_profile_model(profile_id: &str) -> String {
    let mut guard = PROFILE_MODELS.lock().unwrap();
    if guard.is_none() {
        let mut m = HashMap::new();
        m.insert("prof_1".to_string(), "base.en".to_string());
        m.insert("prof_2".to_string(), "base.en".to_string());
        m.insert("prof_3".to_string(), "small.en".to_string());
        m.insert("prof_4".to_string(), "large-v3-turbo".to_string());
        m.insert(
            "prof_focused_meeting".to_string(),
            "large-v3-turbo".to_string(),
        );
        m.insert("prof_5".to_string(), "small.en".to_string());
        *guard = Some(m);
    }
    guard
        .as_ref()
        .and_then(|m| m.get(profile_id).cloned())
        .unwrap_or_else(|| "base.en".to_string())
}

pub fn set_profile_model_internal(profile_id: String, model_id: String) {
    let mut guard = PROFILE_MODELS.lock().unwrap();
    if guard.is_none() {
        let mut m = HashMap::new();
        m.insert("prof_1".to_string(), "base.en".to_string());
        m.insert("prof_2".to_string(), "base.en".to_string());
        m.insert("prof_3".to_string(), "small.en".to_string());
        m.insert("prof_4".to_string(), "large-v3-turbo".to_string());
        m.insert(
            "prof_focused_meeting".to_string(),
            "large-v3-turbo".to_string(),
        );
        m.insert("prof_5".to_string(), "small.en".to_string());
        *guard = Some(m);
    }
    if let Some(ref mut m) = *guard {
        m.insert(profile_id, model_id);
    }
}

static PROFILE_FORMAT_STYLES: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

pub fn get_profile_format_style(profile_id: &str) -> String {
    let mut guard = PROFILE_FORMAT_STYLES.lock().unwrap();
    if guard.is_none() {
        let mut m = HashMap::new();
        for (id, _, _, style) in PROFILES {
            m.insert(id.to_string(), style.to_string());
        }
        *guard = Some(m);
    }
    guard
        .as_ref()
        .and_then(|m| m.get(profile_id).cloned())
        .unwrap_or_else(|| "raw".to_string())
}

pub fn set_profile_format_style_internal(profile_id: String, format_style: String) {
    let mut guard = PROFILE_FORMAT_STYLES.lock().unwrap();
    if guard.is_none() {
        let mut m = HashMap::new();
        for (id, _, _, style) in PROFILES {
            m.insert(id.to_string(), style.to_string());
        }
        *guard = Some(m);
    }
    if let Some(ref mut m) = *guard {
        m.insert(profile_id, format_style);
    }
}

static PROFILE_CUSTOM_PROMPTS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

pub fn get_profile_custom_prompt(profile_id: &str) -> String {
    let mut guard = PROFILE_CUSTOM_PROMPTS.lock().unwrap();
    if guard.is_none() {
        let mut m = HashMap::new();
        m.insert("prof_2".to_string(), "Format with clean developer syntax, preserving camelCase, snake_case, and markdown backticks.".to_string());
        *guard = Some(m);
    }
    guard
        .as_ref()
        .and_then(|m| m.get(profile_id).cloned())
        .unwrap_or_default()
}

pub fn set_profile_custom_prompt_internal(profile_id: String, prompt: String) {
    let mut guard = PROFILE_CUSTOM_PROMPTS.lock().unwrap();
    if guard.is_none() {
        let mut m = HashMap::new();
        m.insert("prof_2".to_string(), "Format with clean developer syntax, preserving camelCase, snake_case, and markdown backticks.".to_string());
        *guard = Some(m);
    }
    if let Some(ref mut m) = *guard {
        m.insert(profile_id, prompt);
    }
}

static PROFILE_TAGS: Mutex<Option<HashMap<String, Vec<String>>>> = Mutex::new(None);

pub fn get_profile_tags(profile_id: &str) -> Vec<String> {
    let mut guard = PROFILE_TAGS.lock().unwrap();
    if guard.is_none() {
        let mut m = HashMap::new();
        m.insert(
            "prof_1".to_string(),
            vec!["general".into(), "typing".into()],
        );
        m.insert(
            "prof_2".to_string(),
            vec!["dev".into(), "coding".into(), "syntax".into()],
        );
        m.insert(
            "prof_3".to_string(),
            vec!["architecture".into(), "adr".into(), "obsidian".into()],
        );
        m.insert(
            "prof_4".to_string(),
            vec!["meetings".into(), "summary".into()],
        );
        m.insert(
            "prof_focused_meeting".to_string(),
            vec!["meeting".into(), "app".into(), "focused".into()],
        );
        m.insert("prof_5".to_string(), vec!["writing".into(), "prose".into()]);
        *guard = Some(m);
    }
    guard
        .as_ref()
        .and_then(|m| m.get(profile_id).cloned())
        .unwrap_or_default()
}

pub fn set_profile_tags_internal(profile_id: String, tags: Vec<String>) {
    let mut guard = PROFILE_TAGS.lock().unwrap();
    if guard.is_none() {
        let mut m = HashMap::new();
        m.insert(
            "prof_1".to_string(),
            vec!["general".into(), "typing".into()],
        );
        m.insert(
            "prof_2".to_string(),
            vec!["dev".into(), "coding".into(), "syntax".into()],
        );
        m.insert(
            "prof_3".to_string(),
            vec!["architecture".into(), "adr".into(), "obsidian".into()],
        );
        m.insert(
            "prof_4".to_string(),
            vec!["meetings".into(), "summary".into()],
        );
        m.insert(
            "prof_focused_meeting".to_string(),
            vec!["meeting".into(), "app".into(), "focused".into()],
        );
        m.insert("prof_5".to_string(), vec!["writing".into(), "prose".into()]);
        *guard = Some(m);
    }
    if let Some(ref mut m) = *guard {
        m.insert(profile_id, tags);
    }
}

#[derive(Clone, Default)]
pub struct LlmConfig {
    pub provider: String,
    pub model: String,
    pub api_key: String,
    pub base_url: String,
}

static LLM_CONFIG: Mutex<Option<LlmConfig>> = Mutex::new(None);

pub fn get_llm_config() -> LlmConfig {
    let guard = LLM_CONFIG.lock().unwrap();
    guard.clone().unwrap_or_default()
}

pub fn set_llm_config_internal(provider: String, model: String, api_key: String, base_url: String) {
    let mut guard = LLM_CONFIG.lock().unwrap();
    *guard = Some(LlmConfig {
        provider,
        model,
        api_key,
        base_url,
    });
}

static CURRENT_PROFILE_INDEX: AtomicUsize = AtomicUsize::new(0);
static LAST_MODE_TRIGGER_MS: AtomicU64 = AtomicU64::new(0);

static IS_RECORDING_LOCAL: AtomicBool = AtomicBool::new(false);
static IS_PAUSED_LOCAL: AtomicBool = AtomicBool::new(false);
static IS_FLOW_BUSY: AtomicBool = AtomicBool::new(false);
static LAST_TRIGGER_MS: AtomicU64 = AtomicU64::new(0);
static LAST_PAUSE_TRIGGER_MS: AtomicU64 = AtomicU64::new(0);

/// Changes whenever a recording starts or is cancelled. Work that belongs to an
/// older session (a late transcript, a media pause, the Esc watcher) stops when
/// its number is no longer the current one.
static SESSION_ID: AtomicU64 = AtomicU64::new(0);
static IS_PROCESSING_LOCAL: AtomicBool = AtomicBool::new(false);

/// Push-to-talk: the hotkey is down and the recording should end with it.
static HOLD_ACTIVE: AtomicBool = AtomicBool::new(false);
/// Push-to-talk: the key was released while the recording was still starting.
static STOP_AFTER_START: AtomicBool = AtomicBool::new(false);

/// How long Esc has to be held to cancel, the same as on macOS.
const ESCAPE_HOLD_MS: u128 = 2000;
/// Shorter presses are ordinary Esc use in other apps and show nothing.
const ESCAPE_HINT_MS: u128 = 250;

pub fn is_recording() -> bool {
    IS_RECORDING_LOCAL.load(Ordering::SeqCst)
}

pub fn is_paused() -> bool {
    IS_PAUSED_LOCAL.load(Ordering::SeqCst)
}

fn is_session_recording(session: u64) -> bool {
    SESSION_ID.load(Ordering::SeqCst) == session && IS_RECORDING_LOCAL.load(Ordering::SeqCst)
}

fn is_session_active(session: u64) -> bool {
    SESSION_ID.load(Ordering::SeqCst) == session
        && (IS_RECORDING_LOCAL.load(Ordering::SeqCst) || IS_PROCESSING_LOCAL.load(Ordering::SeqCst))
}

fn hide_overlay(app: &AppHandle) {
    crate::desktop::remember_overlay_position(app);
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.hide();
    }
}

#[cfg(windows)]
fn is_escape_down() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE};
    unsafe { GetAsyncKeyState(VK_ESCAPE.0 as i32) < 0 }
}

#[cfg(not(windows))]
fn is_escape_down() -> bool {
    false
}

/// Cancels the session when the user holds Esc. The key is only watched, never
/// taken: a short press still reaches the app in front and cancels nothing here.
fn spawn_escape_watcher(app: AppHandle, session: u64) {
    tauri::async_runtime::spawn(async move {
        let mut held_since: Option<Instant> = None;
        let mut is_hint_shown = false;
        while is_session_active(session) {
            if is_escape_down() {
                let held_ms = held_since.get_or_insert_with(Instant::now).elapsed().as_millis();
                if held_ms >= ESCAPE_HOLD_MS {
                    cancel_recording_flow(&app).await;
                    break;
                }
                if held_ms >= ESCAPE_HINT_MS {
                    is_hint_shown = true;
                    let progress = held_ms as f64 / ESCAPE_HOLD_MS as f64;
                    let _ = app.emit(
                        "dicty:escape-hold",
                        serde_json::json!({ "progress": progress }),
                    );
                }
            } else {
                held_since = None;
                if is_hint_shown {
                    is_hint_shown = false;
                    let _ = app.emit("dicty:escape-hold", serde_json::json!({ "progress": 0.0 }));
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if is_hint_shown {
            let _ = app.emit("dicty:escape-hold", serde_json::json!({ "progress": 0.0 }));
        }
    });
}

/// Tells the engine how long the user waited from stop to pasted text (Insights)
fn report_latency(json: &serde_json::Value, end_to_end_ms: u128, pasted: bool) {
    let Some(metrics_id) = json.get("metrics_id").and_then(|v| v.as_str()) else {
        return;
    };
    let url = engine_http::url(&format!("/metrics/{}/latency", metrics_id));
    let body = serde_json::json!({ "end_to_end_ms": end_to_end_ms as u64, "pasted": pasted });
    tauri::async_runtime::spawn(async move {
        let client = engine_http::client(Duration::from_secs(5));
        let _ = engine_http::send(client.post(&url).json(&body)).await;
    });
}

struct BusyGuard;
impl Drop for BusyGuard {
    fn drop(&mut self) {
        IS_FLOW_BUSY.store(false, Ordering::SeqCst);
    }
}

struct ProcessingGuard;
impl Drop for ProcessingGuard {
    fn drop(&mut self) {
        IS_PROCESSING_LOCAL.store(false, Ordering::SeqCst);
    }
}

/// Executes mode switching flow: cycles through active profiles, switches engine model, and notifies the UI
pub async fn switch_mode_flow(app: &AppHandle) {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let prev_ms = LAST_MODE_TRIGGER_MS.load(Ordering::SeqCst);
    if now_ms.saturating_sub(prev_ms) < 300 {
        println!("[*] [HOTKEY] Debounced rapid mode switch trigger (<300ms)");
        return;
    }
    LAST_MODE_TRIGGER_MS.store(now_ms, Ordering::SeqCst);

    let total_len = {
        let reg_guard = REGISTERED_PROFILES.lock().unwrap();
        reg_guard
            .as_ref()
            .map(|l| l.len())
            .unwrap_or(PROFILES.len())
    };
    if total_len == 0 {
        return;
    }
    let old_idx = CURRENT_PROFILE_INDEX.load(Ordering::SeqCst);
    let new_idx = (old_idx + 1) % total_len;
    CURRENT_PROFILE_INDEX.store(new_idx, Ordering::SeqCst);
    manual_picks().set_manual(true);

    let (id, name, mode) = {
        let reg_guard = REGISTERED_PROFILES.lock().unwrap();
        if let Some(ref list) = *reg_guard {
            if let Some(p) = list.get(new_idx) {
                (p.id.clone(), p.name.clone(), p.mode_type.clone())
            } else {
                let p = &PROFILES[new_idx % PROFILES.len()];
                (p.0.to_string(), p.1.to_string(), p.2.to_string())
            }
        } else {
            let p = &PROFILES[new_idx % PROFILES.len()];
            (p.0.to_string(), p.1.to_string(), p.2.to_string())
        }
    };
    let format_style = get_profile_format_style(&id);
    let whisper_model = get_profile_model(&id);
    println!("\n╔═══════════════════════════════════════════════════════════════════════╗");
    println!(
        "║ 🔄  ACTIVE MODE SWITCHED: {:<43} ║",
        format!("{} ({})", name, id)
    );
    println!(
        "║     Mode: {:<15} Format Style: {:<25} ║",
        mode, format_style
    );
    println!("║     Assigned Model: {:<50} ║", whisper_model);
    println!("╚═══════════════════════════════════════════════════════════════════════╝\n");

    // Asynchronously switch active model on the Python engine
    let model_to_switch = whisper_model.clone();
    tauri::async_runtime::spawn(async move {
        let client = engine_http::client(Duration::from_secs(5));
        let switch_url = engine_http::url(&format!("/models/active/{}", model_to_switch));
        let _ = engine_http::send(client.post(&switch_url)).await;
    });

    // Play subtle audio cue for mode change
    crate::sound::play_mode_switch_sound();

    let payload = serde_json::json!({
        "profile_id": id,
        "profile_name": name,
        "mode": mode,
        "format_style": format_style,
        "whisper_model": whisper_model,
        "index": new_idx,
        "total": total_len,
        "manual_override_active": true
    });
    let _ = app.emit("dicty:mode-changed", payload);
}

/// Triggered when the user activates the Mode Switch shortcut (e.g. Alt + Shift + M):
/// Opens the floating Mode Switcher HUD window so user can navigate modes with Up/Down arrows or mouse.
/// If already open, advances selection to the next mode.
pub async fn trigger_mode_switch_shortcut(app: &AppHandle) {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let prev_ms = LAST_MODE_TRIGGER_MS.load(Ordering::SeqCst);
    if now_ms.saturating_sub(prev_ms) < 200 {
        println!("[*] [HOTKEY] Debounced rapid mode switch trigger (<200ms)");
        return;
    }
    LAST_MODE_TRIGGER_MS.store(now_ms, Ordering::SeqCst);

    if let Some(win) = app.get_webview_window("mode_switcher") {
        let is_vis = win.is_visible().unwrap_or(false);
        if is_vis {
            println!("[*] [HOTKEY] Mode switcher already visible: advancing selection");
            let _ = app.emit("dicty:mode-switcher-next", ());
        } else {
            println!("[*] [HOTKEY] Opening Mode switcher HUD window");
            let _ = win.center();
            let _ = win.show();
            let _ = win.set_always_on_top(true);
            let _ = win.set_focus();
            let _ = app.emit("dicty:mode-switcher-opened", ());
        }
    } else {
        println!("[*] [HOTKEY] mode_switcher window not found, falling back to direct cycle");
        switch_mode_flow(app).await;
    }
}

/// Executes the full native dictation flow:
/// 1. Toggles recording on the local FastAPI backend
/// 2. Remembers the active user foreground window (Notepad, Word, Browser, etc.)
/// 3. Pauses background music / media playback across Windows (GSMTC + Win32)
/// 4. Shows the floating HUD recording overlay window without stealing typing focus
/// 5. On stop: puts text into OS clipboard, restores target window focus, injects Ctrl+V,
///    resumes background media if Dicty paused it, and hides the overlay window
/// 6. Prints full terminal latency breakdown for debugging
pub async fn toggle_recording_flow(app: &AppHandle) {
    run_recording_flow(app, Trigger::Toggle).await;
}

#[derive(Clone, Copy, PartialEq)]
enum Trigger {
    /// Start when idle, stop when recording
    Toggle,
    /// Push-to-talk key went down
    HoldPress,
    /// Push-to-talk key came up
    HoldRelease,
}

/// Push-to-talk press: starts a recording that ends when the key is released.
/// Stops one that was started another way (tray, overlay, toggle).
async fn hold_pressed(app: &AppHandle) {
    if IS_RECORDING_LOCAL.load(Ordering::SeqCst) {
        run_recording_flow(app, Trigger::Toggle).await;
        return;
    }
    run_recording_flow(app, Trigger::HoldPress).await;
    // The key can come up before the engine has opened the microphone.
    if STOP_AFTER_START.swap(false, Ordering::SeqCst) && IS_RECORDING_LOCAL.load(Ordering::SeqCst) {
        run_recording_flow(app, Trigger::HoldRelease).await;
    }
}

async fn hold_released(app: &AppHandle) {
    if !HOLD_ACTIVE.swap(false, Ordering::SeqCst) {
        return;
    }
    // Set before looking at the busy flag, so a start that is just finishing
    // still sees it. hold_pressed() then does the stop.
    STOP_AFTER_START.store(true, Ordering::SeqCst);
    if IS_FLOW_BUSY.load(Ordering::SeqCst) {
        return;
    }
    if STOP_AFTER_START.swap(false, Ordering::SeqCst) && IS_RECORDING_LOCAL.load(Ordering::SeqCst) {
        run_recording_flow(app, Trigger::HoldRelease).await;
    }
}

async fn run_recording_flow(app: &AppHandle, trigger: Trigger) {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let prev_ms = LAST_TRIGGER_MS.load(Ordering::SeqCst);
    if trigger == Trigger::Toggle && now_ms.saturating_sub(prev_ms) < 350 {
        println!("[*] [HOTKEY] Debounced rapid duplicate trigger (<350ms)");
        return;
    }
    LAST_TRIGGER_MS.store(now_ms, Ordering::SeqCst);

    if IS_FLOW_BUSY
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        println!("[*] [HOTKEY] Trigger dropped: dictation engine operation in progress");
        return;
    }
    let _guard = BusyGuard;

    // 1. Probe current engine state using a fast client (2.5s timeout)
    let fast_client = engine_http::client(Duration::from_millis(2500));

    let status_url = engine_http::url("/recording/status");
    let is_rec = match engine_http::send(fast_client.get(&status_url)).await {
        Ok(resp) => {
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                json.get("is_recording")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
            } else {
                IS_RECORDING_LOCAL.load(Ordering::SeqCst)
            }
        }
        Err(e) => {
            if !IS_RECORDING_LOCAL.load(Ordering::SeqCst) {
                eprintln!(
                    "[!] [DICTATION TRIGGER] Cannot start recording: Backend engine offline: {}",
                    e
                );
                let _ = app.emit(
                    "dicty:backend-error",
                    serde_json::json!({
                        "error": "Dicty backend engine is offline or unreachable. Please make sure the Python engine is running."
                    }),
                );
                return;
            }
            IS_RECORDING_LOCAL.load(Ordering::SeqCst)
        }
    };

    let (profile_id, profile_name, active_mode) = {
        let reg_guard = REGISTERED_PROFILES.lock().unwrap();
        if let Some(ref list) = *reg_guard {
            if !list.is_empty() {
                let idx = CURRENT_PROFILE_INDEX.load(Ordering::SeqCst) % list.len();
                let item = &list[idx];
                (item.id.clone(), item.name.clone(), item.mode_type.clone())
            } else {
                let idx = CURRENT_PROFILE_INDEX.load(Ordering::SeqCst) % PROFILES.len();
                let (id, name, mode, _) = PROFILES[idx];
                (id.to_string(), name.to_string(), mode.to_string())
            }
        } else {
            let idx = CURRENT_PROFILE_INDEX.load(Ordering::SeqCst) % PROFILES.len();
            let (id, name, mode, _) = PROFILES[idx];
            (id.to_string(), name.to_string(), mode.to_string())
        }
    };
    match trigger {
        Trigger::HoldPress if is_rec => return,
        Trigger::HoldRelease if !is_rec => return,
        _ => {}
    }

    let settings = dictation_settings::current();
    let active_model = get_profile_model(&profile_id);
    let active_format_style = get_profile_format_style(&profile_id);
    let active_custom_prompt = get_profile_custom_prompt(&profile_id);
    let active_tags = get_profile_tags(&profile_id).join(",");

    if !is_rec {
        // --- START RECORDING ---
        // A new dictation ends the watch for corrections to the previous one.
        crate::edit_learning::finish(app);
        let target_app = crate::paste::capture_foreground_window();

        let session = SESSION_ID.fetch_add(1, Ordering::SeqCst) + 1;
        let is_system_audio_mode = active_mode == "meeting" || active_mode == "focused_meeting";

        let mut start_params = vec![("mode".to_string(), active_mode.clone())];
        start_params.extend(settings.start_params(&profile_id, &active_model));
        if let Some(ref app_info) = target_app {
            start_params.push(("app_id".to_string(), app_info.app_id.clone()));
        }
        let (override_mode, is_manual) = manual_picks().start();
        if let Some(override_mode) = override_mode {
            start_params.push(("mode_override".to_string(), override_mode));
        }
        start_params.push(("manual_override_active".to_string(), is_manual.to_string()));
        let start_url = engine_http::url("/recording/start");
        // Opening a Bluetooth microphone can take seconds. Giving up early would
        // leave the engine recording with nothing on screen.
        let start_client = engine_http::client(Duration::from_secs(10));
        let start_request = start_client.post(&start_url).query(&start_params);
        // The read-aloud player pauses, so that its voice isn't recorded.
        let _ = app.emit("dicty:recording-starting", ());
        match engine_http::send(start_request).await {
            Ok(resp) => {
                if resp.status().is_success() {
                    if SESSION_ID.load(Ordering::SeqCst) != session {
                        // Cancelled while the engine was still opening the microphone.
                        let cancel_url = engine_http::url("/recording/cancel");
                        let _ = engine_http::send(start_client.post(&cancel_url)).await;
                        return;
                    }
                    IS_RECORDING_LOCAL.store(true, Ordering::SeqCst);
                    IS_PAUSED_LOCAL.store(false, Ordering::SeqCst);
                    println!("\n[*] [DICTATION TRIGGER] >>> RECORDING STARTED (Target Window Captured, Mode: {} [{}]) <<<", profile_name, active_mode);

                    // Quiet other audio in the background so the start stays instant. System
                    // audio modes (meeting, focused_meeting) must never do this, because they
                    // record what is playing (Zoom, Google Meet, browser, etc.)!
                    if !is_system_audio_mode {
                        let behavior = settings.media_behavior.clone();
                        tauri::async_runtime::spawn(crate::media::quiet_for_recording(
                            behavior,
                            move || is_session_recording(session),
                        ));
                    }
                    let _ = set_pause_shortcut_active(app, true);
                    spawn_escape_watcher(app.clone(), session);

                    // Play native audio cue for recording start immediately
                    crate::sound::play_recording_sound(true);

                    let _ = app.emit(
                        "dicty:recording-state-changed",
                        serde_json::json!({
                            "is_recording": true,
                            "is_paused": false,
                            "mode": active_mode,
                            "profile_id": profile_id,
                            "profile_name": profile_name,
                            "app_id": target_app.as_ref().map(|a| a.app_id.clone()),
                            "app_name": target_app.as_ref().map(|a| a.app_name.clone()),
                            "manual_override_active": is_manual,
                        }),
                    );

                    // Show floating HUD recording overlay without stealing foreground typing focus
                    if let Some(overlay) = app.get_webview_window("overlay") {
                        if let Ok(url) = overlay.url() {
                            let url_str = url.as_str();
                            if url_str.contains("chromewebdata") || url_str.contains("error") {
                                if let Some(main_win) = app.get_webview_window("main") {
                                    if let Ok(main_url) = main_win.url() {
                                        let mut target = main_url.clone();
                                        target.set_query(Some("window=overlay"));
                                        let _ = overlay.navigate(target);
                                    }
                                }
                            }
                        }
                        crate::desktop::place_overlay(app);
                        let _ = overlay.show();
                        let _ = overlay.set_always_on_top(true);
                        crate::paste::restore_foreground_window();
                    }
                } else {
                    let status = resp.status();
                    let err_body = resp.text().await.unwrap_or_default();
                    let detail = serde_json::from_str::<serde_json::Value>(&err_body)
                        .ok()
                        .and_then(|v| {
                            v.get("detail")
                                .and_then(|d| d.as_str().map(|s| s.to_string()))
                        })
                        .unwrap_or_else(|| err_body);
                    eprintln!(
                        "[!] [DICTATION TRIGGER] Recording blocked (HTTP {}): {}",
                        status, detail
                    );
                    IS_RECORDING_LOCAL.store(false, Ordering::SeqCst);
                    crate::sound::play_recording_sound(false);
                    let _ = app.emit(
                        "dicty:backend-error",
                        serde_json::json!({
                            "error": detail
                        }),
                    );
                }
            }
            Err(e) => {
                eprintln!("[!] [DICTATION TRIGGER] Failed to reach backend: {:?}", e);
                IS_RECORDING_LOCAL.store(false, Ordering::SeqCst);
                let _ = app.emit(
                    "dicty:backend-error",
                    serde_json::json!({
                        "error": format!("Dicty engine connection failed: {}", e)
                    }),
                );
            }
        }
    } else {
        // --- STOP RECORDING & INFER ---
        let session = SESSION_ID.load(Ordering::SeqCst);
        HOLD_ACTIVE.store(false, Ordering::SeqCst);
        IS_PROCESSING_LOCAL.store(true, Ordering::SeqCst);
        let _processing = ProcessingGuard;
        // The text goes where the user is now, not where they were at the start.
        crate::paste::recapture_foreground_window();

        // Immediately mark local state as stopped so subsequent triggers won't race
        IS_RECORDING_LOCAL.store(false, Ordering::SeqCst);
        IS_PAUSED_LOCAL.store(false, Ordering::SeqCst);

        // Put other audio back in the background (does nothing if nothing was changed).
        // The stop cue waits for that when the output itself was lowered or muted.
        let is_output_quiet = matches!(settings.media_behavior.as_str(), "lower" | "mute");
        if !is_output_quiet {
            crate::sound::play_recording_sound(false);
        }
        let resume_media = settings.resume_media;
        tauri::async_runtime::spawn(async move {
            crate::media::restore(resume_media).await;
            if is_output_quiet {
                crate::sound::play_recording_sound(false);
            }
        });

        let _ = app.emit(
            "dicty:recording-state-changed",
            serde_json::json!({
                "is_recording": false,
                "is_paused": false,
                "status": "processing",
                "mode": active_mode,
                "profile_id": profile_id
            }),
        );

        let _ = set_pause_shortcut_active(app, false);

        println!("\n[*] [DICTATION TRIGGER] >>> RECORDING STOPPED. Processing transcription (Mode: {}, Style: {})... <<<", active_mode, active_format_style);
        let t_stop_0 = Instant::now();
        let stop_url = engine_http::url("/recording/stop");

        // Long recordings on a slow PC take minutes to transcribe. Same limit as macOS.
        let infer_client = engine_http::client(Duration::from_secs(600));

        let mut form_params = vec![
            ("mode".to_string(), active_mode.to_string()),
            (
                "dictation_format_style".to_string(),
                active_format_style.clone(),
            ),
        ];
        form_params.extend(settings.stop_params(&profile_id, &active_mode, &active_model));
        if !active_custom_prompt.is_empty() {
            form_params.push(("custom_prompt".to_string(), active_custom_prompt));
        }
        if !active_tags.is_empty() {
            form_params.push(("tags".to_string(), active_tags));
        }
        let llm_cfg = get_llm_config();
        if !llm_cfg.provider.is_empty() {
            form_params.push(("llm_provider".to_string(), llm_cfg.provider));
        }
        if !llm_cfg.model.is_empty() {
            form_params.push(("llm_model".to_string(), llm_cfg.model));
        }
        if !llm_cfg.api_key.is_empty() {
            form_params.push(("llm_api_key".to_string(), llm_cfg.api_key));
        }
        if !llm_cfg.base_url.is_empty() {
            form_params.push(("llm_base_url".to_string(), llm_cfg.base_url));
        }

        if let Some(ref app_info) = *crate::paste::CURRENT_TARGET_APP.lock().unwrap() {
            form_params.push(("app_id".to_string(), app_info.app_id.clone()));
            form_params.push(("target_app_name".to_string(), app_info.app_name.clone()));
            form_params.push(("target_app_bundle_id".to_string(), app_info.app_id.clone()));
        }
        let (override_mode, is_manual) = manual_picks().stop();
        if let Some(override_mode) = override_mode {
            form_params.push(("mode_override".to_string(), override_mode));
        }
        // Always sent, so that "Resume Auto" during the recording counts.
        form_params.push(("manual_override_active".to_string(), is_manual.to_string()));

        let res = engine_http::send(infer_client.post(&stop_url).form(&form_params)).await;
        let t_backend_ms = t_stop_0.elapsed().as_millis();

        if SESSION_ID.load(Ordering::SeqCst) != session {
            // Cancelled while transcribing. cancel_recording_flow() already updated the UI.
            println!("[*] [DICTATION TRIGGER] Transcript discarded: session was cancelled");
            return;
        }

        // A mode picked for this recording must not reach the next one, also when it failed.
        if !matches!(res, Ok(ref resp) if resp.status().is_success()) {
            manual_picks().end();
        }

        match res {
            Ok(resp) => {
                let status_code = resp.status();
                if !status_code.is_success() {
                    let err_body = resp
                        .text()
                        .await
                        .unwrap_or_else(|_| status_code.to_string());
                    eprintln!(
                        "[!] [DICTATION TRIGGER] Stop request failed with HTTP {}: {}",
                        status_code, err_body
                    );
                    let _ = app.emit(
                        "dicty:recording-state-changed",
                        serde_json::json!({
                            "is_recording": false,
                            "is_paused": false,
                            "text": "",
                            "error": format!("Backend error (HTTP {}): {}", status_code, err_body)
                        }),
                    );
                    hide_overlay(app);
                    return;
                }

                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    if json.get("status").and_then(|v| v.as_str()) == Some("error") {
                        let message = json
                            .get("message")
                            .or_else(|| json.get("error"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("Transcription failed. Saved to History.");
                        let _ = app
                            .emit("dicty:backend-error", serde_json::json!({ "error": message }));
                    }
                    // The cloud speech model could not run, so a local one was used.
                    if let Some(fallback) = json.get("cloud_fallback").filter(|v| v.is_object()) {
                        let _ = app.emit("dicty:cloud-fallback", fallback.clone());
                    }
                    // Librarian thoughts go to the review queue, not into the app in front.
                    let is_librarian =
                        json.get("mode").and_then(|v| v.as_str()) == Some("librarian");
                    let text = json
                        .get("text")
                        .and_then(|t| t.as_str())
                        .unwrap_or("")
                        .to_string();
                    if !text.is_empty() {
                        let t_paste_0 = Instant::now();
                        let should_paste = settings.auto_paste && !is_librarian;
                        let paste_res = if should_paste && settings.restore_clipboard {
                            crate::paste::copy_and_paste_restoring(text.clone()).await
                        } else if should_paste {
                            crate::paste::copy_and_paste(text.clone()).await
                        } else if is_librarian {
                            Ok(())
                        } else {
                            crate::paste::copy_to_clipboard(text.clone()).await
                        };
                        let t_paste_ms = t_paste_0.elapsed().as_millis();
                        let t_total_ms = t_stop_0.elapsed().as_millis();

                        report_latency(&json, t_total_ms, should_paste && paste_res.is_ok());
                        if should_paste && paste_res.is_ok() {
                            // The settings of this dictation count, not only the current ones.
                            if settings.may_learn_from_edits() {
                                let window = crate::paste::target_window();
                                crate::edit_learning::start(app, &text, window);
                            } else if !settings.learn_from_edits
                                && !settings.learning_offered
                                && !settings.is_incognito()
                            {
                                let _ = app.emit("dicty:learning-offer", ());
                            }
                        }
                        if let Err(ref pe) = paste_res {
                            eprintln!("[!] [DICTATION TRIGGER] Paste error: {}", pe);
                        }

                        println!("╔═══════════════════════════════════════════════════════════════════════╗");
                        println!("║ ⏱️   CLIENT PASTE LATENCY BREAKDOWN                                    ║");
                        println!("╠═══════════════════════════════════════════════════════════════════════╣");
                        println!("║  Engine STT + Network Latency:    {:>6} ms                         ║", t_backend_ms);
                        println!("║  Clipboard Write & Win32 Paste:   {:>6} ms                         ║", t_paste_ms);
                        println!("║  Total Client End-to-End Latency: {:>6} ms                         ║", t_total_ms);
                        println!("╠═══════════════════════════════════════════════════════════════════════╣");
                        let preview = if text.chars().count() > 50 {
                            format!("{}...", text.chars().take(47).collect::<String>())
                        } else {
                            text.clone()
                        };
                        println!("║  Pasted: {:<58} ║", preview);
                        println!("╚═══════════════════════════════════════════════════════════════════════╝\n");

                        let _ = app.emit(
                            "dicty:recording-state-changed",
                            serde_json::json!({
                                "is_recording": false,
                                "is_paused": false,
                                "text": text,
                                "timings": {
                                    "backend_ms": t_backend_ms,
                                    "paste_ms": t_paste_ms,
                                    "client_total_ms": t_total_ms
                                }
                            }),
                        );

                        if let Some(res_mode) = json.get("resolved_mode").and_then(|v| v.as_str()) {
                            let reason = json.get("mode_reason").and_then(|v| v.as_str()).unwrap_or("default");
                            let _ = app.emit(
                                "dicty:resolved-mode-changed",
                                serde_json::json!({
                                    "resolved_mode": res_mode,
                                    "mode_reason": reason
                                }),
                            );
                        }
                        if let Some(sug) = json.get("suggestion").filter(|v| v.is_object()) {
                            let _ = app.emit("dicty:app-rule-suggestion", sug.clone());
                        }

                        manual_picks().end();
                    } else {
                        let msg = json
                            .get("message")
                            .and_then(|m| m.as_str())
                            .unwrap_or("Empty or ignored audio");
                        println!("[*] [DICTATION TRIGGER] Finished with no text: {}", msg);
                        manual_picks().end();
                        let _ = app.emit(
                            "dicty:recording-state-changed",
                            serde_json::json!({
                                "is_recording": false,
                                "is_paused": false,
                                "text": "",
                                "message": msg
                            }),
                        );
                    }
                } else {
                    manual_picks().end();
                    eprintln!("[!] [DICTATION TRIGGER] Failed to parse JSON response from /recording/stop");
                    let _ = app.emit(
                        "dicty:recording-state-changed",
                        serde_json::json!({
                            "is_recording": false,
                            "is_paused": false,
                            "text": "",
                            "error": "Failed to parse JSON response from backend engine"
                        }),
                    );
                }

                // Hide floating HUD recording overlay once transcription & paste are done
                hide_overlay(app);
            }
            Err(e) => {
                eprintln!("[!] [DICTATION TRIGGER] Stop request failed: {:?}", e);
                let _ = app.emit(
                    "dicty:recording-state-changed",
                    serde_json::json!({
                        "is_recording": false,
                        "is_paused": false,
                        "text": "",
                        "error": e.to_string()
                    }),
                );
                hide_overlay(app);
            }
        }
    }
}

/// Executes native toggle pause/resume flow:
pub async fn toggle_pause_flow(app: &AppHandle) {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let prev_ms = LAST_PAUSE_TRIGGER_MS.load(Ordering::SeqCst);
    if now_ms.saturating_sub(prev_ms) < 300 {
        println!("[*] [PAUSE TRIGGER] Debounced rapid duplicate trigger (<300ms)");
        return;
    }
    LAST_PAUSE_TRIGGER_MS.store(now_ms, Ordering::SeqCst);

    let client = engine_http::client(Duration::from_secs(5));

    let toggle_url = engine_http::url("/recording/toggle_pause");
    match engine_http::send(client.post(&toggle_url)).await {
        Ok(resp) => {
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                let is_rec = json
                    .get("is_recording")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let is_paused = json
                    .get("is_paused")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                if !is_rec {
                    println!("[*] [PAUSE TRIGGER] Ignored - Dicty is not currently recording.");
                    return;
                }

                IS_RECORDING_LOCAL.store(true, Ordering::SeqCst);
                IS_PAUSED_LOCAL.store(is_paused, Ordering::SeqCst);

                println!(
                    "\n[*] [DICTATION TRIGGER] >>> RECORDING {} <<<",
                    if is_paused { "PAUSED" } else { "RESUMED" }
                );

                let _ = app.emit(
                    "dicty:recording-state-changed",
                    serde_json::json!({
                        "is_recording": true,
                        "is_paused": is_paused
                    }),
                );
            }
        }
        Err(e) => {
            eprintln!("[!] [PAUSE TRIGGER] Failed to reach backend: {:?}", e);
        }
    }
}

/// Executes native cancel recording flow. Works while recording and while the text
/// is still being processed: the new session number discards the late transcript.
pub async fn cancel_recording_flow(app: &AppHandle) {
    SESSION_ID.fetch_add(1, Ordering::SeqCst);
    HOLD_ACTIVE.store(false, Ordering::SeqCst);
    STOP_AFTER_START.store(false, Ordering::SeqCst);
    IS_RECORDING_LOCAL.store(false, Ordering::SeqCst);
    IS_PAUSED_LOCAL.store(false, Ordering::SeqCst);
    let _ = set_pause_shortcut_active(app, false);
    manual_picks().end();
    hide_overlay(app);

    // Put other audio back if Dicty changed it
    let resume_media = dictation_settings::current().resume_media;
    tauri::async_runtime::spawn(crate::media::restore(resume_media));

    let client = engine_http::client(Duration::from_secs(5));

    let cancel_url = engine_http::url("/recording/cancel");
    let _ = engine_http::send(client.post(&cancel_url)).await;

    println!("\n[*] [DICTATION TRIGGER] >>> RECORDING CANCELLED <<<");
    let _ = app.emit(
        "dicty:recording-state-changed",
        serde_json::json!({
            "is_recording": false,
            "is_paused": false,
            "status": "cancelled"
        }),
    );
}

/// Tauri command to trigger toggle record from frontend or scripts
#[tauri::command]
pub async fn toggle_dictation(app: AppHandle) -> Result<(), String> {
    toggle_recording_flow(&app).await;
    Ok(())
}

/// Tauri command to trigger pause/resume from frontend or scripts
#[tauri::command]
pub async fn toggle_pause(app: AppHandle) -> Result<(), String> {
    toggle_pause_flow(&app).await;
    Ok(())
}

/// Tauri command to cancel recording without pasting
#[tauri::command]
pub async fn cancel_dictation(app: AppHandle) -> Result<(), String> {
    cancel_recording_flow(&app).await;
    Ok(())
}

/// Tauri command to shift overlay window position by (dx, dy) pixels
#[tauri::command]
pub fn move_overlay_by(app: AppHandle, dx: i32, dy: i32) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        if let Ok(pos) = overlay.outer_position() {
            let _ = overlay.set_position(tauri::PhysicalPosition::new(pos.x + dx, pos.y + dy));
        }
    }
    Ok(())
}

/// Tauri command to initiate native OS window dragging on Windows
#[tauri::command]
pub fn start_drag_overlay(app: AppHandle) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.start_dragging();
    }
    Ok(())
}

static LISTENERS_INITIALIZED: AtomicBool = AtomicBool::new(false);

/// Registers default global hotkeys for dictation recording and pause
pub fn setup_global_shortcuts(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    // 1. Internal event listeners (from tray menu, frontend, etc.) - only initialize once
    if !LISTENERS_INITIALIZED.swap(true, Ordering::SeqCst) {
        let app_handle_for_rec = app.clone();
        app.listen("dicty:toggle-recording", move |_| {
            let h = app_handle_for_rec.clone();
            tauri::async_runtime::spawn(async move {
                toggle_recording_flow(&h).await;
            });
        });

        let app_handle_for_pause = app.clone();
        app.listen("dicty:toggle-pause", move |_| {
            let h = app_handle_for_pause.clone();
            tauri::async_runtime::spawn(async move {
                toggle_pause_flow(&h).await;
            });
        });

        let app_handle_for_cancel = app.clone();
        app.listen("dicty:cancel-recording", move |_| {
            let h = app_handle_for_cancel.clone();
            tauri::async_runtime::spawn(async move {
                cancel_recording_flow(&h).await;
            });
        });

        let app_handle_for_mode = app.clone();
        app.listen("dicty:switch-mode", move |_| {
            let h = app_handle_for_mode.clone();
            tauri::async_runtime::spawn(async move {
                trigger_mode_switch_shortcut(&h).await;
            });
        });
    }

    // 2. Default hotkeys until the webview sends the ones the user configured.
    // Only configured keys are ever registered: a global hotkey is taken away from
    // every other app on the PC.
    let failures = apply_shortcuts(
        app,
        ShortcutKeys {
            toggle: DEFAULT_TOGGLE_KEY.to_string(),
            pause: DEFAULT_PAUSE_KEY.to_string(),
            mode: DEFAULT_MODE_KEY.to_string(),
            speak: DEFAULT_SPEAK_KEY.to_string(),
        },
    );
    for failure in failures {
        eprintln!("[-] Default shortcut '{}' error: {}", failure.shortcut, failure.reason);
    }

    Ok(())
}

/// Tauri command to cycle to the next active mode
#[tauri::command]
pub async fn switch_mode(app: AppHandle) -> Result<serde_json::Value, String> {
    trigger_mode_switch_shortcut(&app).await;
    get_active_mode()
}

/// Tauri command to toggle the floating mode switcher HUD window
#[tauri::command]
pub fn toggle_mode_switcher(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("mode_switcher") {
        let is_vis = win.is_visible().unwrap_or(false);
        if is_vis {
            let _ = win.hide();
            let _ = app.emit("dicty:mode-switcher-closed", ());
        } else {
            let _ = win.center();
            let _ = win.show();
            let _ = win.set_always_on_top(true);
            let _ = win.set_focus();
            let _ = app.emit("dicty:mode-switcher-opened", ());
        }
        Ok(())
    } else {
        Err("mode_switcher window not found".to_string())
    }
}

/// Tauri command to show the floating mode switcher HUD window
#[tauri::command]
pub fn show_mode_switcher(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("mode_switcher") {
        let _ = win.center();
        let _ = win.show();
        let _ = win.set_always_on_top(true);
        let _ = win.set_focus();
        let _ = app.emit("dicty:mode-switcher-opened", ());
        Ok(())
    } else {
        Err("mode_switcher window not found".to_string())
    }
}

/// Tauri command to hide the floating mode switcher HUD window
#[tauri::command]
pub fn hide_mode_switcher(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("mode_switcher") {
        let _ = win.hide();
        let _ = app.emit("dicty:mode-switcher-closed", ());
        Ok(())
    } else {
        Err("mode_switcher window not found".to_string())
    }
}

/// Tauri command to sync all active profiles from frontend
#[tauri::command]
pub fn sync_profiles(profiles: Vec<ProfileSyncItem>) -> Result<(), String> {
    for p in &profiles {
        if !p.whisper_model.is_empty() {
            set_profile_model_internal(p.id.clone(), p.whisper_model.clone());
        }
        if !p.format_style.is_empty() {
            set_profile_format_style_internal(p.id.clone(), p.format_style.clone());
        }
        if let Some(ref prompt) = p.custom_prompt {
            set_profile_custom_prompt_internal(p.id.clone(), prompt.clone());
        }
        set_profile_tags_internal(p.id.clone(), p.tags.clone());
    }
    let mut guard = REGISTERED_PROFILES.lock().unwrap();
    // The active mode is kept by position, so follow it when the list changes.
    let index = CURRENT_PROFILE_INDEX.load(Ordering::SeqCst);
    let active_id = match *guard {
        Some(ref list) => list.get(index).map(|p| p.id.clone()),
        None => PROFILES.get(index).map(|p| p.0.to_string()),
    };
    let new_index = profiles
        .iter()
        .position(|p| Some(&p.id) == active_id.as_ref())
        .unwrap_or(0);
    CURRENT_PROFILE_INDEX.store(new_index, Ordering::SeqCst);
    *guard = Some(profiles);
    Ok(())
}

/// Tauri command to enumerate running applications on Windows
#[tauri::command]
pub fn get_running_applications() -> Result<Vec<RunningAppInfo>, String> {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{BOOL, HWND, LPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{
            EnumWindows, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
            IsWindowVisible,
        };

        extern "system" {
            fn OpenInputDesktop(dwflags: u32, finherit: BOOL, dwdesiredaccess: u32) -> HWND;
            fn EnumDesktopWindows(
                hdesktop: HWND,
                lpenumfunc: Option<unsafe extern "system" fn(HWND, LPARAM) -> BOOL>,
                lparam: LPARAM,
            ) -> BOOL;
            fn CloseDesktop(hdesktop: HWND) -> BOOL;
        }

        struct EnumContext {
            apps: Vec<RunningAppInfo>,
            seen_processes: std::collections::HashSet<String>,
        }

        unsafe extern "system" fn enum_window_callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let ctx = &mut *(lparam.0 as *mut EnumContext);
            if IsWindowVisible(hwnd).as_bool() {
                let length = GetWindowTextLengthW(hwnd);
                if length > 0 {
                    let mut buf = vec![0u16; (length + 1) as usize];
                    let read_len = GetWindowTextW(hwnd, &mut buf);
                    if read_len > 0 {
                        let title = String::from_utf16_lossy(&buf[..read_len as usize])
                            .trim()
                            .to_string();
                        let title_lower = title.to_lowercase();
                        let is_dicty_window = title == "Dicty"
                            || title == "Dicty Recording Overlay"
                            || title == "Dicty Mode Switcher"
                            || title_lower.contains("com.dicty.desktop");

                        if !title.is_empty()
                            && title != "Program Manager"
                            && title != "Settings"
                            && title != "Windows Input Experience"
                            && !is_dicty_window
                        {
                            let mut pid = 0u32;
                            GetWindowThreadProcessId(hwnd, Some(&mut pid));

                            let mut proc_name = String::new();
                            if pid > 0 {
                                if let Ok(hproc) = windows::Win32::System::Threading::OpenProcess(
                                    windows::Win32::System::Threading::PROCESS_QUERY_LIMITED_INFORMATION,
                                    false,
                                    pid,
                                ) {
                                    let mut pbuf = vec![0u16; 512];
                                    let mut size = 512u32;
                                    if windows::Win32::System::Threading::QueryFullProcessImageNameW(
                                        hproc,
                                        windows::Win32::System::Threading::PROCESS_NAME_FORMAT(0),
                                        windows::core::PWSTR(pbuf.as_mut_ptr()),
                                        &mut size,
                                    ).is_ok() && size > 0 {
                                        let full_path = String::from_utf16_lossy(&pbuf[..size as usize]);
                                        proc_name = std::path::Path::new(&full_path)
                                            .file_name()
                                            .and_then(|f| f.to_str())
                                            .unwrap_or("")
                                            .to_lowercase();
                                    }
                                    let _ = windows::Win32::Foundation::CloseHandle(hproc);
                                }
                            }

                            // Exclude Dicty itself and UWP wrapper host if child app is already captured
                            let is_dicty_proc = proc_name == "dicty-client-tauri.exe"
                                || proc_name == "dicty_engine.exe";
                            let is_wrapper = proc_name == "applicationframehost.exe";

                            if !proc_name.is_empty()
                                && !is_dicty_proc
                                && !is_wrapper
                                && !ctx.seen_processes.contains(&proc_name)
                            {
                                ctx.seen_processes.insert(proc_name.clone());
                                ctx.apps.push(RunningAppInfo {
                                    process_name: proc_name,
                                    window_title: title,
                                    pid,
                                });
                            }
                        }
                    }
                }
            }
            BOOL(1)
        }

        let mut ctx = EnumContext {
            apps: Vec::new(),
            seen_processes: std::collections::HashSet::new(),
        };

        unsafe {
            // DESKTOP_READOBJECTS = 0x0001
            let desk = OpenInputDesktop(0, BOOL(0), 0x0001);
            if !desk.is_invalid() {
                let _ = EnumDesktopWindows(
                    desk,
                    Some(enum_window_callback),
                    LPARAM(&mut ctx as *mut _ as isize),
                );
                let _ = CloseDesktop(desk);
            }
            if ctx.apps.is_empty() {
                let _ = EnumWindows(
                    Some(enum_window_callback),
                    LPARAM(&mut ctx as *mut _ as isize),
                );
            }
        }

        Ok(ctx.apps)
    }
    #[cfg(not(windows))]
    {
        Ok(Vec::new())
    }
}

/// Tauri command to set the active mode by profile id. `manual` says that the user
/// picked it, so it goes before the rules for single apps.
#[tauri::command]
pub fn set_active_mode(
    app: AppHandle,
    profile_id: String,
    manual: Option<bool>,
) -> Result<serde_json::Value, String> {
    let mark_pick = || {
        let mut picks = manual_picks();
        if manual == Some(true) {
            picks.set_manual(true);
        }
        picks.is_manual
    };
    // 1. Try to find in registered profiles first
    let reg_guard = REGISTERED_PROFILES.lock().unwrap();
    let reg_found = reg_guard.as_ref().and_then(|list| {
        list.iter()
            .enumerate()
            .find(|(_, p)| p.id == profile_id)
            .map(|(i, p)| (i, p.clone(), list.len()))
    });
    drop(reg_guard);

    if let Some((idx, item, total)) = reg_found {
        CURRENT_PROFILE_INDEX.store(idx, Ordering::SeqCst);
        let is_manual = mark_pick();
        let format_style = get_profile_format_style(&item.id);
        let whisper_model = get_profile_model(&item.id);

        let model_to_switch = whisper_model.clone();
        tauri::async_runtime::spawn(async move {
            let client = engine_http::client(Duration::from_secs(5));
            let switch_url = engine_http::url(&format!("/models/active/{}", model_to_switch));
            let _ = engine_http::send(client.post(&switch_url)).await;
        });

        let payload = serde_json::json!({
            "profile_id": item.id,
            "profile_name": item.name,
            "mode": item.mode_type,
            "format_style": format_style,
            "whisper_model": whisper_model,
            "index": idx,
            "total": total,
            "manual_override_active": is_manual
        });
        let _ = app.emit("dicty:mode-changed", payload.clone());
        println!("[*] [MODE SWITCHER] Active mode set via command: {} ({}) with model '{}' and style '{}'", item.name, item.id, whisper_model, format_style);
        return Ok(payload);
    }

    // 2. Fallback to static PROFILES
    if let Some(idx) = PROFILES.iter().position(|(id, ..)| *id == profile_id) {
        CURRENT_PROFILE_INDEX.store(idx, Ordering::SeqCst);
        let is_manual = mark_pick();
        let (id, name, mode, _) = PROFILES[idx];
        let format_style = get_profile_format_style(id);
        let whisper_model = get_profile_model(id);

        let model_to_switch = whisper_model.clone();
        tauri::async_runtime::spawn(async move {
            let client = engine_http::client(Duration::from_secs(5));
            let switch_url = engine_http::url(&format!("/models/active/{}", model_to_switch));
            let _ = engine_http::send(client.post(&switch_url)).await;
        });

        let payload = serde_json::json!({
            "profile_id": id,
            "profile_name": name,
            "mode": mode,
            "format_style": format_style,
            "whisper_model": whisper_model,
            "index": idx,
            "total": PROFILES.len(),
            "manual_override_active": is_manual
        });
        let _ = app.emit("dicty:mode-changed", payload.clone());
        println!("[*] [MODE SWITCHER] Active mode set via command: {} ({}) with model '{}' and style '{}'", name, id, whisper_model, format_style);
        return Ok(payload);
    }
    Err(format!("Unknown profile_id: {}", profile_id))
}

/// Tauri command to get the current active mode
#[tauri::command]
pub fn get_active_mode() -> Result<serde_json::Value, String> {
    let reg_guard = REGISTERED_PROFILES.lock().unwrap();
    if let Some(ref list) = *reg_guard {
        if !list.is_empty() {
            let idx = CURRENT_PROFILE_INDEX.load(Ordering::SeqCst) % list.len();
            let item = &list[idx];
            let format_style = get_profile_format_style(&item.id);
            let whisper_model = get_profile_model(&item.id);
            return Ok(serde_json::json!({
                "profile_id": item.id,
                "profile_name": item.name,
                "mode": item.mode_type,
                "format_style": format_style,
                "whisper_model": whisper_model,
                "index": idx,
                "total": list.len()
            }));
        }
    }
    let idx = CURRENT_PROFILE_INDEX.load(Ordering::SeqCst) % PROFILES.len();
    let (id, name, mode, _) = PROFILES[idx];
    let format_style = get_profile_format_style(id);
    let whisper_model = get_profile_model(id);
    Ok(serde_json::json!({
        "profile_id": id,
        "profile_name": name,
        "mode": mode,
        "format_style": format_style,
        "whisper_model": whisper_model,
        "index": idx,
        "total": PROFILES.len()
    }))
}

/// Tauri command to dynamically update a profile's assigned voice model
#[tauri::command]
pub fn set_profile_model(profile_id: String, model_id: String) -> Result<(), String> {
    println!(
        "[*] [MODE PROFILE] Updated profile '{}' to model '{}'",
        profile_id, model_id
    );
    set_profile_model_internal(profile_id, model_id);
    Ok(())
}

/// Tauri command to dynamically update a profile's formatting style
#[tauri::command]
pub fn set_profile_format_style(profile_id: String, format_style: String) -> Result<(), String> {
    println!(
        "[*] [MODE PROFILE] Updated profile '{}' to format style '{}'",
        profile_id, format_style
    );
    set_profile_format_style_internal(profile_id, format_style);
    Ok(())
}

/// Tauri command to dynamically update a profile's custom instruction prompt
#[tauri::command]
pub fn set_profile_custom_prompt(profile_id: String, custom_prompt: String) -> Result<(), String> {
    println!(
        "[*] [MODE PROFILE] Updated profile '{}' custom prompt",
        profile_id
    );
    set_profile_custom_prompt_internal(profile_id, custom_prompt);
    Ok(())
}

/// Tauri command to dynamically update a profile's associated tags
#[tauri::command]
pub fn set_profile_tags(profile_id: String, tags: Vec<String>) -> Result<(), String> {
    println!(
        "[*] [MODE PROFILE] Updated profile '{}' tags: {:?}",
        profile_id, tags
    );
    set_profile_tags_internal(profile_id, tags);
    Ok(())
}

/// Tauri command to dynamically update active LLM configuration
#[tauri::command]
pub fn set_llm_config(
    provider: String,
    model: String,
    api_key: String,
    base_url: String,
) -> Result<(), String> {
    println!(
        "[*] [LLM CONFIG] Updated LLM provider '{}' model '{}'",
        provider, model
    );
    set_llm_config_internal(provider, model, api_key, base_url);
    Ok(())
}

static LAST_CUSTOM_TOGGLE_PRESS_MS: AtomicU64 = AtomicU64::new(0);
static LAST_CUSTOM_PAUSE_PRESS_MS: AtomicU64 = AtomicU64::new(0);
static LAST_CUSTOM_MODE_PRESS_MS: AtomicU64 = AtomicU64::new(0);

static REQUIRE_DOUBLE_TAP_TOGGLE: AtomicBool = AtomicBool::new(false);
static REQUIRE_DOUBLE_TAP_PAUSE: AtomicBool = AtomicBool::new(false);
static REQUIRE_DOUBLE_TAP_MODE: AtomicBool = AtomicBool::new(false);

static LAST_CUSTOM_SPEAK_PRESS_MS: AtomicU64 = AtomicU64::new(0);
static REQUIRE_DOUBLE_TAP_SPEAK: AtomicBool = AtomicBool::new(false);
/// Read only while the key is held, instead of starting and stopping with a press
static HOLD_TO_SPEAK: AtomicBool = AtomicBool::new(false);

const DEFAULT_TOGGLE_KEY: &str = "ctrl+space";
const DEFAULT_PAUSE_KEY: &str = "ctrl+shift+p";
const DEFAULT_MODE_KEY: &str = "alt+shift+m";
const DEFAULT_SPEAK_KEY: &str = "alt+shift+s";

/// How close together two presses have to be to count as a double tap
const DOUBLE_TAP_MS: u64 = 450;

static REGISTERED_CUSTOM_SHORTCUTS: std::sync::Mutex<Vec<Shortcut>> =
    std::sync::Mutex::new(Vec::new());

/// The configured pause key. It is only registered while Dicty records, so the
/// combination keeps working in other apps the rest of the time.
static PAUSE_KEY: Mutex<String> = Mutex::new(String::new());
static ACTIVE_PAUSE_SHORTCUT: Mutex<Option<Shortcut>> = Mutex::new(None);

struct ShortcutKeys {
    toggle: String,
    pause: String,
    mode: String,
    speak: String,
}

/// A configured hotkey that Windows refused, usually because another app has it
#[derive(Debug, Clone, serde::Serialize)]
pub struct ShortcutFailure {
    pub action: String,
    pub shortcut: String,
    pub reason: String,
}

/// False for the first of two presses when the user asked for a double tap
fn passes_double_tap(required: &AtomicBool, last_press_ms: &AtomicU64) -> bool {
    if !required.load(Ordering::SeqCst) {
        return true;
    }
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let prev_ms = last_press_ms.swap(now_ms, Ordering::SeqCst);
    now_ms.saturating_sub(prev_ms) <= DOUBLE_TAP_MS
}

/// Replaces every registered hotkey with the given ones
fn apply_shortcuts(app: &AppHandle, keys: ShortcutKeys) -> Vec<ShortcutFailure> {
    let gs = app.global_shortcut();
    if let Ok(mut old_list) = REGISTERED_CUSTOM_SHORTCUTS.lock() {
        for s in old_list.drain(..) {
            let _ = gs.unregister(s);
        }
    }
    let _ = set_pause_shortcut_active(app, false);

    let mut failures = Vec::new();
    let mut note = |action: &str, shortcut: &str, result: Result<(), String>| {
        if let Err(reason) = result {
            failures.push(ShortcutFailure {
                action: action.to_string(),
                shortcut: shortcut.to_string(),
                reason,
            });
        }
    };

    if !keys.toggle.trim().is_empty() {
        let app_h = app.clone();
        let result = register_single_shortcut(app, &keys.toggle, move |state| {
            let h = app_h.clone();
            if state == ShortcutState::Released {
                tauri::async_runtime::spawn(async move { hold_released(&h).await });
                return;
            }
            if !passes_double_tap(&REQUIRE_DOUBLE_TAP_TOGGLE, &LAST_CUSTOM_TOGGLE_PRESS_MS) {
                return;
            }
            let is_hold = dictation_settings::current().is_hold();
            if is_hold && !IS_RECORDING_LOCAL.load(Ordering::SeqCst) {
                // Set here, not in the task: the release can be handled first.
                STOP_AFTER_START.store(false, Ordering::SeqCst);
                HOLD_ACTIVE.store(true, Ordering::SeqCst);
            }
            tauri::async_runtime::spawn(async move {
                if is_hold {
                    hold_pressed(&h).await;
                } else {
                    toggle_recording_flow(&h).await;
                }
            });
        });
        note("toggle", &keys.toggle, result);
    }

    if !keys.mode.trim().is_empty() {
        let app_h = app.clone();
        let result = register_single_shortcut(app, &keys.mode, move |state| {
            if state != ShortcutState::Pressed
                || !passes_double_tap(&REQUIRE_DOUBLE_TAP_MODE, &LAST_CUSTOM_MODE_PRESS_MS)
            {
                return;
            }
            let h = app_h.clone();
            tauri::async_runtime::spawn(async move { trigger_mode_switch_shortcut(&h).await });
        });
        note("mode", &keys.mode, result);
    }

    if !keys.speak.trim().is_empty() {
        let app_h = app.clone();
        let result = register_single_shortcut(app, &keys.speak, move |state| {
            let is_hold = HOLD_TO_SPEAK.load(Ordering::SeqCst);
            if state != ShortcutState::Pressed {
                read_aloud::mark_held(false);
                if is_hold {
                    read_aloud::stop(&app_h);
                }
                return;
            }
            if !passes_double_tap(&REQUIRE_DOUBLE_TAP_SPEAK, &LAST_CUSTOM_SPEAK_PRESS_MS) {
                return;
            }
            let press = read_aloud::mark_held(true);
            let h = app_h.clone();
            tauri::async_runtime::spawn(async move {
                if is_hold {
                    read_aloud::hold_pressed(&h, press).await;
                } else {
                    read_aloud::toggle(&h).await;
                }
            });
        });
        note("speak", &keys.speak, result);
    }

    // Registering it once tells us right away if another app already has the key.
    *PAUSE_KEY.lock().unwrap() = keys.pause.clone();
    note("pause", &keys.pause, set_pause_shortcut_active(app, true));
    if !IS_RECORDING_LOCAL.load(Ordering::SeqCst) {
        let _ = set_pause_shortcut_active(app, false);
    }

    failures
}

fn set_pause_shortcut_active(app: &AppHandle, active: bool) -> Result<(), String> {
    let gs = app.global_shortcut();
    let mut current = ACTIVE_PAUSE_SHORTCUT.lock().unwrap();
    if let Some(shortcut) = current.take() {
        let _ = gs.unregister(shortcut);
    }
    let key = PAUSE_KEY.lock().unwrap().clone();
    if !active || key.trim().is_empty() {
        return Ok(());
    }
    let shortcut = parse_shortcut(&key)?;
    let app_h = app.clone();
    gs.on_shortcut(shortcut, move |_app, _shortcut, event| {
        if event.state() != ShortcutState::Pressed
            || !passes_double_tap(&REQUIRE_DOUBLE_TAP_PAUSE, &LAST_CUSTOM_PAUSE_PRESS_MS)
        {
            return;
        }
        let h = app_h.clone();
        tauri::async_runtime::spawn(async move { toggle_pause_flow(&h).await });
    })
    .map_err(|e| format!("Failed to register '{}': {:?}", key, e))?;
    *current = Some(shortcut);
    Ok(())
}

/// Tauri command to dynamically register custom user-configured hotkeys.
/// Returns the ones that could not be registered.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn register_custom_hotkeys(
    app: AppHandle,
    toggle_key: Option<String>,
    pause_key: Option<String>,
    mode_key: Option<String>,
    speak_key: Option<String>,
    double_tap_toggle: Option<bool>,
    double_tap_pause: Option<bool>,
    double_tap_mode: Option<bool>,
    double_tap_speak: Option<bool>,
    hold_to_speak: Option<bool>,
) -> Result<Vec<ShortcutFailure>, String> {
    if let Some(dt) = double_tap_toggle {
        REQUIRE_DOUBLE_TAP_TOGGLE.store(dt, Ordering::SeqCst);
    }
    if let Some(dt) = double_tap_pause {
        REQUIRE_DOUBLE_TAP_PAUSE.store(dt, Ordering::SeqCst);
    }
    if let Some(dt) = double_tap_mode {
        REQUIRE_DOUBLE_TAP_MODE.store(dt, Ordering::SeqCst);
    }
    if let Some(dt) = double_tap_speak {
        REQUIRE_DOUBLE_TAP_SPEAK.store(dt, Ordering::SeqCst);
    }
    if let Some(hold) = hold_to_speak {
        HOLD_TO_SPEAK.store(hold, Ordering::SeqCst);
    }

    let failures = apply_shortcuts(
        &app,
        ShortcutKeys {
            toggle: toggle_key.clone().unwrap_or_default(),
            pause: pause_key.clone().unwrap_or_default(),
            mode: mode_key.clone().unwrap_or_default(),
            speak: speak_key.clone().unwrap_or_default(),
        },
    );

    let payload = serde_json::json!({
        "toggle_key": toggle_key,
        "pause_key": pause_key,
        "mode_key": mode_key,
        "speak_key": speak_key,
        "double_tap_toggle": double_tap_toggle,
        "double_tap_pause": double_tap_pause,
        "double_tap_mode": double_tap_mode,
    });
    let _ = app.emit("dicty:shortcuts-changed", payload);

    Ok(failures)
}

/// Temporarily unregisters all global shortcuts while recording in settings
#[tauri::command]
pub fn pause_global_shortcuts(app: AppHandle) -> Result<(), String> {
    let _ = app.global_shortcut().unregister_all();
    println!("[*] [HOTKEY] Global shortcuts paused for recording");
    Ok(())
}

/// Re-registers global shortcuts after recording is finished or cancelled
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn resume_global_shortcuts(
    app: AppHandle,
    toggle_key: Option<String>,
    pause_key: Option<String>,
    mode_key: Option<String>,
    speak_key: Option<String>,
    double_tap_toggle: Option<bool>,
    double_tap_pause: Option<bool>,
    double_tap_mode: Option<bool>,
    double_tap_speak: Option<bool>,
    hold_to_speak: Option<bool>,
) -> Result<Vec<ShortcutFailure>, String> {
    let failures = register_custom_hotkeys(
        app.clone(),
        toggle_key,
        pause_key,
        mode_key,
        speak_key,
        double_tap_toggle,
        double_tap_pause,
        double_tap_mode,
        double_tap_speak,
        hold_to_speak,
    )
    .await?;
    println!("[*] [HOTKEY] Global shortcuts resumed");
    Ok(failures)
}

fn parse_shortcut(shortcut_str: &str) -> Result<Shortcut, String> {
    let norm = shortcut_str
        .to_lowercase()
        .replace(' ', "")
        .replace("win+", "super+")
        .replace("meta+", "super+")
        .replace("cmd+", "super+")
        .replace("command+", "super+");
    norm.parse::<Shortcut>().map_err(|e| {
        eprintln!(
            "[-] [HOTKEY] Failed to parse shortcut '{}' (raw: '{}'): {:?}",
            norm, shortcut_str, e
        );
        format!("Failed to parse '{}': {:?}", norm, e)
    })
}

fn register_single_shortcut<F>(
    app: &AppHandle,
    shortcut_str: &str,
    handler: F,
) -> Result<(), String>
where
    F: Fn(ShortcutState) + Send + Sync + 'static,
{
    let shortcut = parse_shortcut(shortcut_str)?;

    let gs = app.global_shortcut();
    let _ = gs.unregister(shortcut);
    gs.on_shortcut(shortcut, move |_app, _shortcut, event| handler(event.state()))
        .map_err(|e| {
            eprintln!(
                "[-] [HOTKEY] Failed to register shortcut '{}': {:?}",
                shortcut_str, e
            );
            format!("Failed to register '{}': {:?}", shortcut_str, e)
        })?;
    if let Ok(mut list) = REGISTERED_CUSTOM_SHORTCUTS.lock() {
        list.push(shortcut);
    }
    println!(
        "[+] [HOTKEY] Successfully registered custom shortcut: '{}'",
        shortcut_str
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn double_tap_needs_two_quick_presses() {
        let required = AtomicBool::new(true);
        let last_press = AtomicU64::new(0);
        assert!(!passes_double_tap(&required, &last_press));
        assert!(passes_double_tap(&required, &last_press));

        let not_required = AtomicBool::new(false);
        assert!(passes_double_tap(&not_required, &AtomicU64::new(0)));
    }

    #[test]
    fn keys_shown_in_settings_can_be_registered() {
        for key in ["Ctrl + Space", "Ctrl + Shift + P", "Alt + Shift + M", "Win + Shift + M", "F8"] {
            assert!(parse_shortcut(key).is_ok(), "{key}");
        }
    }

    #[test]
    fn picks_end_with_the_recording_they_were_made_for() {
        for scope in ["", "recording"] {
            let mut picks = ManualPicks::new();
            picks.scope = scope.into();
            picks.start();
            picks.set_manual(true);
            picks.pick_mode(Some("email".into()));
            assert_eq!(picks.stop(), (Some("email".into()), true));
            picks.end();
            assert_eq!(picks.start(), (None, false));
        }
    }

    #[test]
    fn picks_made_while_processing_are_for_the_next_recording() {
        let mut picks = ManualPicks::new();
        picks.pick_mode(Some("email".into()));
        picks.stop();
        picks.set_manual(true);
        picks.end();
        // The old choice for one recording must not win over the new mode.
        assert_eq!(picks.start(), (None, true));

        picks.stop();
        picks.pick_mode(Some("code".into()));
        picks.end();
        assert_eq!(picks.start(), (Some("code".into()), false));
    }

    #[test]
    fn a_manual_mode_can_stay_until_it_is_switched_back() {
        let mut picks = ManualPicks::new();
        picks.scope = "manual".into();
        picks.set_manual(true);
        picks.pick_mode(Some("email".into()));
        picks.stop();
        picks.end();
        assert_eq!(picks.start(), (None, true));
        picks.set_manual(false);
        assert_eq!(picks.stop(), (None, false));
    }

    #[test]
    fn cancelling_drops_only_the_picks_of_that_recording() {
        let mut picks = ManualPicks::new();
        picks.start();
        picks.set_manual(true);
        picks.end();
        assert!(!picks.is_manual, "cancelled while recording");

        picks.start();
        picks.stop();
        picks.set_manual(true);
        picks.end();
        assert!(picks.is_manual, "cancelled while processing");
    }

    #[test]
    fn cancelling_ends_the_session() {
        IS_RECORDING_LOCAL.store(true, Ordering::SeqCst);
        let session = SESSION_ID.fetch_add(1, Ordering::SeqCst) + 1;
        assert!(is_session_recording(session));
        SESSION_ID.fetch_add(1, Ordering::SeqCst);
        assert!(!is_session_recording(session));
        assert!(!is_session_active(session));
        IS_RECORDING_LOCAL.store(false, Ordering::SeqCst);
    }

    #[test]
    fn test_shortcuts_parsing() {
        let shortcuts = [
            "ctrl+space",
            "f8",
            "ctrl+shift+space",
            "alt+shift+space",
            "alt+p",
            "f7",
            "ctrl+alt+p",
            "ctrl+shift+p",
            "shift+f7",
            "ctrl+f7",
            "pause",
            "alt+shift+m",
            "ctrl+shift+m",
            "ctrl+alt+m",
            "super+shift+m",
            "f1",
            "f2",
            "f3",
            "f4",
            "f5",
            "f6",
            "f9",
            "f10",
            "f11",
            "f12",
            "insert",
            "delete",
            "home",
            "end",
            "pageup",
            "pagedown",
            "scrolllock",
            "numlock",
            "capslock",
            "printscreen",
            "tab",
            "enter",
            "backspace",
            "ctrl+m",
            "alt+m",
            "shift+m",
            "super+m",
            "ctrl+alt+1",
            "ctrl+f",
            "alt+space",
            "space",
            "a",
            "m",
            "`",
            "-",
            "=",
            ",",
            ".",
            "/",
            "[",
            "]",
            "\\",
            ";",
            "'",
            "numpad0",
            "numpad1",
            "numpadadd",
            "numpadsubtract",
        ];
        for s in &shortcuts {
            match s.parse::<Shortcut>() {
                Ok(_) => println!("Parsed: {}", s),
                Err(e) => eprintln!("Failed to parse '{}': {:?}", s, e),
            }
        }
    }
}
