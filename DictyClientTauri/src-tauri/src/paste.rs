use arboard::Clipboard;

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct TargetAppInfo {
    pub app_id: String,
    pub app_name: String,
    pub exe_path: String,
}

pub static CURRENT_TARGET_APP: std::sync::Mutex<Option<TargetAppInfo>> = std::sync::Mutex::new(None);

#[cfg(target_os = "windows")]
pub static TARGET_HWND: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

pub fn capture_foreground_window() -> Option<TargetAppInfo> {
    #[cfg(target_os = "windows")]
    unsafe {
        let hwnd = windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow();
        TARGET_HWND.store(hwnd.0 as isize, std::sync::atomic::Ordering::SeqCst);

        let mut app_info: Option<TargetAppInfo> = None;
        let mut pid = 0u32;
        windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId(hwnd, Some(&mut pid));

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
                )
                .is_ok()
                    && size > 0
                {
                    let full_path = String::from_utf16_lossy(&pbuf[..size as usize]);
                    let raw_exe = std::path::Path::new(&full_path)
                        .file_name()
                        .and_then(|f| f.to_str())
                        .unwrap_or("")
                        .to_string();
                    let app_id = raw_exe.to_lowercase();

                    let mut display_name = std::path::Path::new(&raw_exe)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or(&raw_exe)
                        .to_string();
                    if let Some(c) = display_name.chars().next() {
                        display_name = format!("{}{}", c.to_uppercase(), &display_name[c.len_utf8()..]);
                    }

                    let len = windows::Win32::UI::WindowsAndMessaging::GetWindowTextLengthW(hwnd);
                    if len > 0 {
                        let mut wbuf = vec![0u16; (len + 1) as usize];
                        let rlen = windows::Win32::UI::WindowsAndMessaging::GetWindowTextW(hwnd, &mut wbuf);
                        if rlen > 0 {
                            let title = String::from_utf16_lossy(&wbuf[..rlen as usize]).trim().to_string();
                            if !title.is_empty() && title.contains(" - ") {
                                if let Some(suffix) = title.split(" - ").last() {
                                    let s = suffix.trim();
                                    if !s.is_empty() && s.len() < 30 {
                                        display_name = s.to_string();
                                    }
                                }
                            }
                        }
                    }

                    if !app_id.is_empty() && app_id != "dicty-client-tauri.exe" && app_id != "dicty_engine.exe" {
                        app_info = Some(TargetAppInfo {
                            app_id,
                            app_name: display_name,
                            exe_path: full_path,
                        });
                    }
                }
                let _ = windows::Win32::Foundation::CloseHandle(hproc);
            }
        }

        let mut guard = CURRENT_TARGET_APP.lock().unwrap();
        *guard = app_info.clone();
        app_info
    }
    #[cfg(not(target_os = "windows"))]
    {
        let guard = CURRENT_TARGET_APP.lock().unwrap();
        guard.clone()
    }
}

/// Follows the user to another app they switched to while recording. Dicty's own
/// windows (the overlay, the mode switcher) never replace the target.
pub fn recapture_foreground_window() {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId,
        };
        let hwnd = GetForegroundWindow();
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let previous = TARGET_HWND.load(std::sync::atomic::Ordering::SeqCst);
        if pid != 0 && pid != std::process::id() && hwnd.0 as isize != previous {
            capture_foreground_window();
        }
    }
}

/// The window the last dictation was pasted into, or 0.
pub fn target_window() -> isize {
    #[cfg(target_os = "windows")]
    return TARGET_HWND.load(std::sync::atomic::Ordering::SeqCst);
    #[cfg(not(target_os = "windows"))]
    0
}

/// The app the last dictation went to, or an empty string.
pub fn target_app_id() -> String {
    let guard = CURRENT_TARGET_APP.lock().unwrap();
    guard.as_ref().map(|app| app.app_id.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn get_foreground_app() -> Result<Option<TargetAppInfo>, String> {
    let guard = CURRENT_TARGET_APP.lock().unwrap();
    Ok(guard.clone())
}

#[tauri::command]
pub fn set_foreground_app_override(app_id: String, app_name: String) -> Result<(), String> {
    let mut guard = CURRENT_TARGET_APP.lock().unwrap();
    *guard = Some(TargetAppInfo {
        app_id: app_id.to_lowercase(),
        app_name,
        exe_path: String::new(),
    });
    Ok(())
}

/// Brings the target window to the front. Returns whether another window was there.
pub fn restore_foreground_window() -> bool {
    #[cfg(target_os = "windows")]
    {
        let raw = TARGET_HWND.load(std::sync::atomic::Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                let hwnd = windows::Win32::Foundation::HWND(raw as *mut std::ffi::c_void);
                if windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() != hwnd {
                    let _ = windows::Win32::UI::WindowsAndMessaging::SetForegroundWindow(hwnd);
                    return true;
                }
            }
        }
    }
    false
}

/// Copies the given text to the OS clipboard with retries in case clipboard is locked by another process
#[tauri::command]
pub async fn copy_to_clipboard(text: String) -> Result<(), String> {
    for attempt in 0..5 {
        match Clipboard::new().and_then(|mut cb| cb.set_text(text.clone())) {
            Ok(_) => return Ok(()),
            Err(e) => {
                if attempt == 4 {
                    eprintln!("[!] [CLIPBOARD] Failed to write to clipboard after 5 attempts: {:?}", e);
                    return Err(format!("Failed to write to clipboard: {}", e));
                }
                tokio::time::sleep(tokio::time::Duration::from_millis(25)).await;
            }
        }
    }
    Ok(())
}

/// Copies the text to the OS clipboard and then simulates Ctrl+V paste into the active application
#[tauri::command]
pub async fn copy_and_paste(text: String) -> Result<(), String> {
    // 1. Put text into clipboard with retries
    copy_to_clipboard(text).await?;

    // 2. Perform synthetic keystroke paste into active window
    simulate_paste().await
}

/// What the user had on the clipboard before Dicty used it to paste
enum ClipboardBackup {
    Files(Vec<std::path::PathBuf>),
    Image(arboard::ImageData<'static>),
    Text { text: String, html: Option<String> },
}

impl ClipboardBackup {
    fn snapshot() -> Option<Self> {
        let mut clipboard = Clipboard::new().ok()?;
        if let Ok(files) = clipboard.get().file_list() {
            if !files.is_empty() {
                return Some(Self::Files(files));
            }
        }
        if let Ok(text) = clipboard.get_text() {
            let html = clipboard.get().html().ok();
            return Some(Self::Text { text, html });
        }
        clipboard.get_image().ok().map(Self::Image)
    }

    fn restore(self) -> Result<(), arboard::Error> {
        let mut clipboard = Clipboard::new()?;
        match self {
            Self::Files(files) => clipboard.set().file_list(&files),
            Self::Image(image) => clipboard.set_image(image),
            Self::Text {
                text,
                html: Some(html),
            } => clipboard.set_html(html, Some(text)),
            Self::Text { text, html: None } => clipboard.set_text(text),
        }
    }
}

/// How long the target app gets to read the clipboard before it is put back
const CLIPBOARD_RESTORE_DELAY_MS: u64 = 500;

/// Pastes the text, then puts back what was on the clipboard before
pub async fn copy_and_paste_restoring(text: String) -> Result<(), String> {
    let backup = tokio::task::spawn_blocking(ClipboardBackup::snapshot)
        .await
        .ok()
        .flatten();
    copy_and_paste(text.clone()).await?;

    if let Some(backup) = backup {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(tokio::time::Duration::from_millis(
                CLIPBOARD_RESTORE_DELAY_MS,
            ))
            .await;
            let _ = tokio::task::spawn_blocking(move || {
                // The user may have copied something else in the meantime.
                let is_ours = Clipboard::new()
                    .and_then(|mut cb| cb.get_text())
                    .map(|now| now == text)
                    .unwrap_or(false);
                if is_ours {
                    if let Err(e) = backup.restore() {
                        eprintln!("[!] [CLIPBOARD] Could not restore the clipboard: {:?}", e);
                    }
                }
            })
            .await;
        });
    }
    Ok(())
}

/// Waits until the user lets go of the hotkey's modifiers. Ctrl+V sent while Shift
/// or Alt is still down reaches the app as a different shortcut.
#[cfg(target_os = "windows")]
async fn wait_for_modifiers_released() {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
    };
    for _ in 0..40 {
        let is_held = [VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN]
            .iter()
            .any(|key| unsafe { GetAsyncKeyState(key.0 as i32) } < 0);
        if !is_held {
            return;
        }
        tokio::time::sleep(tokio::time::Duration::from_millis(25)).await;
    }
}

/// The text selected in the app in front. Accessibility is asked first because that
/// leaves the clipboard alone. Apps that don't support it get a copy command.
///
/// An error is a message for the user.
pub async fn selected_text() -> Result<Option<String>, &'static str> {
    let window = foreground_window();
    let text = match tokio::task::spawn_blocking(crate::edit_learning::selected_text)
        .await
        .unwrap_or(Selection::Unknown)
    {
        Selection::Text(text) => Some(text),
        Selection::Private => None,
        Selection::Unknown => copy_selection(window).await?,
    };
    Ok(text.map(|text| text.trim().to_string()).filter(|text| !text.is_empty()))
}

fn foreground_window() -> isize {
    #[cfg(target_os = "windows")]
    return unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }.0 as isize;
    #[cfg(not(target_os = "windows"))]
    0
}

#[cfg(target_os = "windows")]
const CLIPBOARD_IN_THE_WAY: &str = "Dicty can't read this selection without losing what is on your clipboard. Copy some text first, then press the read-aloud shortcut again.";

/// What accessibility says about the selection in the app in front
pub enum Selection {
    Text(String),
    /// A password field, which Dicty never reads
    Private,
    Unknown,
}

/// Copies the selection, reads it and puts back what was on the clipboard before.
/// Only `window` was checked for a password field, so no other window gets the copy.
#[cfg(target_os = "windows")]
async fn copy_selection(window: isize) -> Result<Option<String>, &'static str> {
    use windows::Win32::System::DataExchange::{CountClipboardFormats, GetClipboardSequenceNumber};

    wait_for_modifiers_released().await;
    let backup = tokio::task::spawn_blocking(ClipboardBackup::snapshot)
        .await
        .ok()
        .flatten();
    if backup.is_none() && unsafe { CountClipboardFormats() } != 0 {
        return Err(CLIPBOARD_IN_THE_WAY);
    }
    if foreground_window() != window {
        return Ok(None);
    }
    let before = unsafe { GetClipboardSequenceNumber() };
    send_copy_keys();

    // Nothing arrives when nothing is selected.
    let mut has_copied = false;
    for _ in 0..16 {
        tokio::time::sleep(tokio::time::Duration::from_millis(25)).await;
        if unsafe { GetClipboardSequenceNumber() } != before {
            has_copied = true;
            break;
        }
    }
    if !has_copied {
        return Ok(None);
    }
    // The app may still be adding other formats.
    tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;
    let text = tokio::task::spawn_blocking(move || {
        let copied = unsafe { GetClipboardSequenceNumber() };
        let text = Clipboard::new().and_then(|mut cb| cb.get_text()).ok();
        // The user may have copied something else in the meantime.
        if unsafe { GetClipboardSequenceNumber() } == copied {
            let restored = match backup {
                Some(backup) => backup.restore(),
                None => Clipboard::new().and_then(|mut cb| cb.clear()),
            };
            if let Err(e) = restored {
                eprintln!("[!] [CLIPBOARD] Could not restore the clipboard: {:?}", e);
            }
        }
        text
    });
    Ok(text.await.ok().flatten())
}

#[cfg(not(target_os = "windows"))]
async fn copy_selection(_window: isize) -> Result<Option<String>, &'static str> {
    Ok(None)
}

/// Sends Ctrl+Insert. It copies like Ctrl+C, but doesn't stop the running program
/// when a terminal is in front.
#[cfg(target_os = "windows")]
fn send_copy_keys() {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
        KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_CONTROL, VK_INSERT,
    };
    let key = |key: VIRTUAL_KEY, flags: KEYBD_EVENT_FLAGS| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                dwFlags: flags,
                ..Default::default()
            },
        },
    };
    // Without the extended flag this is the 0 key of the number pad.
    let inputs = [
        key(VK_CONTROL, KEYBD_EVENT_FLAGS(0)),
        key(VK_INSERT, KEYEVENTF_EXTENDEDKEY),
        key(VK_INSERT, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP),
        key(VK_CONTROL, KEYEVENTF_KEYUP),
    ];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

/// Simulates synthetic keystrokes to paste text into the active target application.
/// On Windows, this translates to Win32 SendInput (Ctrl + V).
#[tauri::command]
pub async fn simulate_paste() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
            VIRTUAL_KEY, VK_CONTROL,
        };

        wait_for_modifiers_released().await;
        // The app needs a moment to take the key focus back. Usually it never lost it.
        if restore_foreground_window() {
            tokio::time::sleep(tokio::time::Duration::from_millis(150)).await;
        }

        unsafe {
            let vk_v = VIRTUAL_KEY(0x56); // 'V' key

            let inputs = [
                // 1. Ctrl down
                INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VK_CONTROL,
                            wScan: 0,
                            dwFlags: windows::Win32::UI::Input::KeyboardAndMouse::KEYBD_EVENT_FLAGS(0),
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                },
                // 2. V down
                INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: vk_v,
                            wScan: 0,
                            dwFlags: windows::Win32::UI::Input::KeyboardAndMouse::KEYBD_EVENT_FLAGS(0),
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                },
                // 3. V up
                INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: vk_v,
                            wScan: 0,
                            dwFlags: KEYEVENTF_KEYUP,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                },
                // 4. Ctrl up
                INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VK_CONTROL,
                            wScan: 0,
                            dwFlags: KEYEVENTF_KEYUP,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                },
            ];

            let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            if sent != 4 {
                return Err("Failed to post all keystrokes to target window".into());
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_clipboard_operations() {
        let test_str = "Dicty Clipboard Test String";
        let res = copy_to_clipboard(test_str.to_string()).await;
        println!("copy_to_clipboard result: {:?}", res);
        assert!(res.is_ok(), "Clipboard failed: {:?}", res);
    }
}
