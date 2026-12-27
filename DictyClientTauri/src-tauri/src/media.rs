//! Keeps other audio out of the way while Dicty records: pauses players, lowers
//! or mutes the output, and puts back exactly what it changed afterwards.

use std::sync::Mutex;

/// What Dicty changed, so that only that is undone.
#[derive(Default)]
struct Changes {
    /// Media sessions (by app id) that were playing and that Dicty paused.
    paused_apps: Vec<String>,
    /// (volume before, volume Dicty set)
    lowered: Option<(f32, f32)>,
    muted: bool,
}

static CHANGES: Mutex<Option<Changes>> = Mutex::new(None);

#[cfg(target_os = "windows")]
mod win_media {
    use windows::core::Result;
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager as SessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
    };
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IMMDeviceEnumerator, MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    /// Pauses every session that is playing (Spotify, browsers, players) and
    /// returns the ids of the ones that did pause.
    pub fn pause_playing_sessions() -> Result<Vec<String>> {
        let manager = SessionManager::RequestAsync()?.get()?;
        let mut paused = Vec::new();
        for session in manager.GetSessions()? {
            let is_playing = session
                .GetPlaybackInfo()
                .and_then(|info| info.PlaybackStatus())
                .map(|status| status == PlaybackStatus::Playing)
                .unwrap_or(false);
            if !is_playing {
                continue;
            }
            let source = session.SourceAppUserModelId().unwrap_or_default().to_string();
            if session.TryPauseAsync().and_then(|op| op.get()).unwrap_or(false) {
                println!("[*] [MEDIA] Paused media playback in: {}", source);
                paused.push(source);
            }
        }
        Ok(paused)
    }

    /// Resumes only the given sessions, and only where they are still paused.
    pub fn resume_sessions(apps: &[String]) -> Result<()> {
        let manager = SessionManager::RequestAsync()?.get()?;
        for session in manager.GetSessions()? {
            let source = session.SourceAppUserModelId().unwrap_or_default().to_string();
            if !apps.contains(&source) {
                continue;
            }
            let is_paused = session
                .GetPlaybackInfo()
                .and_then(|info| info.PlaybackStatus())
                .map(|status| status == PlaybackStatus::Paused)
                .unwrap_or(false);
            if is_paused {
                println!("[*] [MEDIA] Resuming media playback in: {}", source);
                let _ = session.TryPlayAsync().and_then(|op| op.get());
            }
        }
        Ok(())
    }

    fn output_volume() -> Result<IAudioEndpointVolume> {
        unsafe {
            // Already initialised on this thread is fine, so the result is ignored.
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let devices: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            devices
                .GetDefaultAudioEndpoint(eRender, eConsole)?
                .Activate(CLSCTX_ALL, None)
        }
    }

    pub fn get_volume() -> Result<f32> {
        unsafe { output_volume()?.GetMasterVolumeLevelScalar() }
    }

    pub fn set_volume(level: f32) -> Result<()> {
        unsafe { output_volume()?.SetMasterVolumeLevelScalar(level, std::ptr::null()) }
    }

    pub fn is_muted() -> Result<bool> {
        unsafe { Ok(output_volume()?.GetMute()?.as_bool()) }
    }

    pub fn set_muted(muted: bool) -> Result<()> {
        unsafe { output_volume()?.SetMute(muted, std::ptr::null()) }
    }
}

#[cfg(target_os = "windows")]
fn apply(behavior: &str) -> Changes {
    let mut changes = Changes::default();
    let result = match behavior {
        "keep_playing" => Ok(()),
        "lower" => win_media::get_volume().and_then(|before| {
            let lowered = (before * 0.2).max(0.05).min(before);
            win_media::set_volume(lowered)?;
            changes.lowered = Some((before, lowered));
            Ok(())
        }),
        "mute" => win_media::is_muted().and_then(|already| {
            if !already {
                win_media::set_muted(true)?;
                changes.muted = true;
            }
            Ok(())
        }),
        _ => win_media::pause_playing_sessions().map(|apps| changes.paused_apps = apps),
    };
    if let Err(e) = result {
        eprintln!("[!] [MEDIA] Could not apply '{}': {:?}", behavior, e);
    }
    changes
}

#[cfg(target_os = "windows")]
fn undo(changes: Changes, resume_players: bool) {
    if let Some((before, lowered)) = changes.lowered {
        // Leave the volume alone if the user changed it while recording.
        let untouched = win_media::get_volume()
            .map(|now| (now - lowered).abs() < 0.02)
            .unwrap_or(false);
        if untouched {
            let _ = win_media::set_volume(before);
        }
    }
    if changes.muted {
        let _ = win_media::set_muted(false);
    }
    if resume_players && !changes.paused_apps.is_empty() {
        if let Err(e) = win_media::resume_sessions(&changes.paused_apps) {
            eprintln!("[!] [MEDIA] Could not resume playback: {:?}", e);
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn apply(_behavior: &str) -> Changes {
    Changes::default()
}

#[cfg(not(target_os = "windows"))]
fn undo(changes: Changes, resume_players: bool) {
    let _ = (changes.paused_apps, changes.lowered, changes.muted, resume_players);
}

/// Call when voice recording starts. `still_recording` is checked under the same
/// lock that `restore` takes, so a recording that already ended is never followed
/// by a late pause that nothing would undo.
pub async fn quiet_for_recording<F>(behavior: String, still_recording: F)
where
    F: Fn() -> bool + Send + 'static,
{
    if matches!(behavior.as_str(), "lower" | "mute") {
        // Let the start cue be heard first.
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    }
    let _ = tokio::task::spawn_blocking(move || {
        let mut guard = CHANGES.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_some() || !still_recording() {
            return;
        }
        *guard = Some(apply(&behavior));
    })
    .await;
}

fn restore_blocking(resume_players: bool) {
    let mut guard = CHANGES.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(changes) = guard.take() {
        undo(changes, resume_players);
    }
}

/// Call when voice recording stops, is cancelled or fails to start
pub async fn restore(resume_players: bool) {
    let _ = tokio::task::spawn_blocking(move || restore_blocking(resume_players)).await;
}

/// Call when the app quits, so the output never stays muted or lowered. Runs on
/// its own thread because the main thread uses a different COM apartment.
pub fn restore_on_exit() {
    let _ = std::thread::spawn(|| restore_blocking(true)).join();
}
