//! Dictation preferences the user picks in Settings, mirrored from the webview
//! so the native record, stop and paste flow can read them without a webview
//! round trip.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

pub const ACTIVATION_HOLD: &str = "hold";

/// Settings that `/recording/start` also needs, as (stop form field, start query
/// parameter). The two endpoints use different names for some of them.
const START_PARAMS: &[(&str, &str)] = &[
    ("device_id", "device_id"),
    ("language", "language"),
    ("mute_microphone", "is_muted"),
    ("use_vad_streaming", "use_vad_streaming"),
    ("cloud_streaming", "cloud_streaming"),
    ("speech_route", "cloud_route"),
    ("translate_to_english", "translate_to_english"),
];

/// Fields that only `/recording/start` understands.
const START_ONLY: &[&str] = &["device_id", "cloud_streaming"];

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(default)]
pub struct DictationSettings {
    /// "toggle" (press to start, press to stop) or "hold" (push-to-talk).
    pub activation_style: String,
    pub auto_paste: bool,
    pub restore_clipboard: bool,
    /// "pause", "keep_playing", "lower" or "mute".
    pub media_behavior: String,
    pub resume_media: bool,
    /// Offer misheard words that the user corrects as vocabulary.
    pub learn_from_edits: bool,
    /// The user was already asked whether to turn that on.
    pub learning_offered: bool,
    /// Engine request fields that apply to every mode.
    pub request_params: HashMap<String, String>,
    /// Engine request fields that belong to one mode, by profile id.
    pub profile_params: HashMap<String, HashMap<String, String>>,
    /// Workspace connections, only sent for the Librarian mode.
    pub librarian_params: HashMap<String, String>,
}

impl Default for DictationSettings {
    fn default() -> Self {
        Self {
            activation_style: "toggle".to_string(),
            auto_paste: true,
            restore_clipboard: false,
            media_behavior: "pause".to_string(),
            resume_media: true,
            learn_from_edits: false,
            learning_offered: false,
            request_params: HashMap::new(),
            profile_params: HashMap::new(),
            librarian_params: HashMap::new(),
        }
    }
}

impl DictationSettings {
    pub fn is_hold(&self) -> bool {
        self.activation_style == ACTIVATION_HOLD
    }

    pub fn is_incognito(&self) -> bool {
        self.request_params
            .get("incognito_mode")
            .is_some_and(|value| value == "true")
    }

    pub fn may_learn_from_edits(&self) -> bool {
        self.learn_from_edits && !self.is_incognito()
    }

    fn merged(&self, profile_id: &str, model: &str) -> HashMap<String, String> {
        let mut merged = self.request_params.clone();
        if let Some(params) = self.profile_params.get(profile_id) {
            merged.extend(params.clone());
        }
        // English-only models can't be asked for another language.
        if model.ends_with(".en") {
            merged.insert("language".to_string(), "en".to_string());
        }
        merged.retain(|_, value| !value.is_empty());
        merged
    }

    /// Query parameters for `/recording/start`.
    pub fn start_params(&self, profile_id: &str, model: &str) -> Vec<(String, String)> {
        let merged = self.merged(profile_id, model);
        START_PARAMS
            .iter()
            .filter_map(|(field, param)| {
                merged
                    .get(*field)
                    .map(|value| (param.to_string(), value.clone()))
            })
            .collect()
    }

    /// Form fields for `/recording/stop`.
    pub fn stop_params(
        &self,
        profile_id: &str,
        mode: &str,
        model: &str,
    ) -> Vec<(String, String)> {
        let mut merged = self.merged(profile_id, model);
        if mode == "librarian" {
            for (key, value) in &self.librarian_params {
                if !value.is_empty() {
                    merged.insert(key.clone(), value.clone());
                }
            }
        }
        for key in START_ONLY {
            merged.remove(*key);
        }
        merged.into_iter().collect()
    }
}

static SETTINGS: Mutex<Option<DictationSettings>> = Mutex::new(None);

pub fn current() -> DictationSettings {
    SETTINGS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
        .unwrap_or_default()
}

/// Tauri command: the webview pushes the whole set at startup and on each change
#[tauri::command]
pub fn sync_dictation_settings(settings: DictationSettings) {
    let mut current = SETTINGS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let could_learn = current.as_ref().is_some_and(|old| old.may_learn_from_edits());
    if could_learn && !settings.may_learn_from_edits() {
        LEARNING_PERIOD.fetch_add(1, Ordering::SeqCst);
    }
    *current = Some(settings);
}

/// Goes up each time learning is switched off, also when that is only for a moment.
static LEARNING_PERIOD: AtomicU64 = AtomicU64::new(0);

/// The period in which Dicty may learn now. None while learning is off. What was
/// started in an earlier period must be dropped.
pub fn learning_period() -> Option<u64> {
    let current = SETTINGS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    current
        .as_ref()
        .is_some_and(|settings| settings.may_learn_from_edits())
        .then(|| LEARNING_PERIOD.load(Ordering::SeqCst))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn value(params: &[(String, String)], key: &str) -> Option<String> {
        params.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone())
    }

    fn sample() -> DictationSettings {
        DictationSettings {
            request_params: map(&[
                ("language", "de"),
                ("device_id", "3"),
                ("author_name", ""),
                ("enable_self_correction", "false"),
            ]),
            profile_params: HashMap::from([(
                "prof_4".to_string(),
                map(&[("mute_microphone", "true"), ("enable_self_correction", "true")]),
            )]),
            librarian_params: map(&[("github_token", "secret")]),
            ..Default::default()
        }
    }

    #[test]
    fn mode_values_win_over_global_ones() {
        let params = sample().stop_params("prof_4", "meeting", "base");
        assert_eq!(value(&params, "enable_self_correction").as_deref(), Some("true"));
        let other = sample().stop_params("prof_1", "dictation", "base");
        assert_eq!(value(&other, "enable_self_correction").as_deref(), Some("false"));
    }

    #[test]
    fn start_uses_the_start_endpoint_names() {
        let params = sample().start_params("prof_4", "base");
        assert_eq!(value(&params, "is_muted").as_deref(), Some("true"));
        assert_eq!(value(&params, "device_id").as_deref(), Some("3"));
        assert_eq!(value(&params, "mute_microphone"), None);
    }

    #[test]
    fn workspace_tokens_only_go_to_the_librarian() {
        let settings = sample();
        let dictation = settings.stop_params("prof_1", "dictation", "base");
        assert_eq!(value(&dictation, "github_token"), None);
        let librarian = settings.stop_params("prof_3", "librarian", "base");
        assert_eq!(value(&librarian, "github_token").as_deref(), Some("secret"));
    }

    #[test]
    fn empty_and_start_only_values_are_left_out_of_stop() {
        let params = sample().stop_params("prof_1", "dictation", "base");
        assert_eq!(value(&params, "author_name"), None);
        assert_eq!(value(&params, "device_id"), None);
    }

    #[test]
    fn learning_that_was_switched_off_starts_anew() {
        let learning = DictationSettings { learn_from_edits: true, ..Default::default() };
        sync_dictation_settings(learning.clone());
        let first = learning_period();
        assert!(first.is_some());
        sync_dictation_settings(learning.clone());
        assert_eq!(learning_period(), first);

        let mut incognito = learning.clone();
        incognito.request_params = map(&[("incognito_mode", "true")]);
        for off in [DictationSettings::default(), incognito] {
            let before = learning_period();
            sync_dictation_settings(off);
            assert_eq!(learning_period(), None);
            sync_dictation_settings(learning.clone());
            assert!(learning_period().is_some());
            assert_ne!(learning_period(), before);
        }
    }

    #[test]
    fn incognito_switches_learning_off() {
        let mut settings = DictationSettings {
            learn_from_edits: true,
            ..Default::default()
        };
        assert!(settings.may_learn_from_edits());
        settings
            .request_params
            .insert("incognito_mode".to_string(), "true".to_string());
        assert!(!settings.may_learn_from_edits());
        assert!(!DictationSettings::default().may_learn_from_edits());
    }

    #[test]
    fn english_only_models_force_english() {
        let settings = sample();
        let english = settings.start_params("prof_1", "base.en");
        assert_eq!(value(&english, "language").as_deref(), Some("en"));
        let multilingual = settings.start_params("prof_1", "base");
        assert_eq!(value(&multilingual, "language").as_deref(), Some("de"));
    }
}
