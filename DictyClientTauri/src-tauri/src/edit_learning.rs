//! Watches the text field a dictation was just pasted into, for up to a minute,
//! so the user's word fixes (e.g. "cooper netties" -> "Kubernetes") can be
//! suggested as vocabulary.
//!
//! Privacy: learning is opt-in. It only reads the field that received the paste,
//! never a password field, and only a few hundred characters around the dictation
//! (never the whole document). It stops without reporting as soon as learning is
//! switched off or Incognito is switched on, and only hands the dictated words to
//! the local engine. Same rules as EditLearningWatcher.swift.

/// Characters kept on each side to find the dictation again.
const ANCHOR_LENGTH: usize = 40;
/// How many words a correction may add ("kubectl" -> "kube control").
const EXTRA_WORD_ALLOWANCE: usize = 3;
/// Up to this many words, a dictation may be replaced as a whole.
const SHORT_DICTATION_WORDS: usize = 3;

/// Text read from around the dictation, and whether it reached the first and last
/// character of the field.
#[derive(Debug, Clone, PartialEq)]
struct WindowRead {
    text: String,
    reaches_start: bool,
    reaches_end: bool,
}

/// The dictation and the text around it, as they were right after the paste.
#[derive(Debug, Clone, PartialEq)]
struct Anchors {
    pasted: String,
    prefix: String,
    suffix: String,
    /// Where the prefix began, in bytes.
    prefix_offset: usize,
}

/// Apps report line ends and spaces in their own way.
fn normalize(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace(['\r', '\u{2028}', '\u{b}'], "\n")
        .replace('\u{a0}', " ")
        // Placeholder for an embedded object, such as an image.
        .replace('\u{fffc}', "")
}

fn occurrences<'a>(needle: &'a str, text: &'a str) -> impl Iterator<Item = usize> + 'a {
    let mut from = 0;
    std::iter::from_fn(move || {
        let found = from + text.get(from..)?.find(needle)?;
        from = found + text[found..].chars().next().map_or(1, char::len_utf8);
        Some(found)
    })
}

/// Finds the pasted text that was just inserted: the one ending nearest to the
/// caret, which sits right after a paste.
fn locate_paste(text: &str, pasted: &str, caret: usize) -> Option<Anchors> {
    let start = occurrences(pasted, text).min_by_key(|start| (start + pasted.len()).abs_diff(caret))?;
    let end = start + pasted.len();
    let prefix_offset = text[..start]
        .char_indices()
        .rev()
        .nth(ANCHOR_LENGTH - 1)
        .map_or(0, |(index, _)| index);
    let suffix_end = text[end..]
        .char_indices()
        .nth(ANCHOR_LENGTH)
        .map_or(text.len(), |(index, _)| end + index);
    Some(Anchors {
        pasted: pasted.to_string(),
        prefix: text[prefix_offset..start].to_string(),
        suffix: text[end..suffix_end].to_string(),
        prefix_offset,
    })
}

/// The dictated text as it reads now, found between the text that was just before
/// and just after it when it was pasted.
///
/// An empty prefix or suffix means the dictation sat at the field's edge. That edge
/// is only trusted when the read actually reached it, otherwise a window cut short
/// by text typed elsewhere would look like an edit.
fn dictated_span(read: &WindowRead, anchors: &Anchors) -> Option<String> {
    let Anchors { pasted, prefix, suffix, prefix_offset } = anchors;
    let open_start = prefix.is_empty();
    let open_end = suffix.is_empty();
    if (open_start && !read.reaches_start) || (open_end && !read.reaches_end) {
        return None;
    }
    let text = read.text.as_str();
    let start = if open_start {
        0
    } else {
        occurrences(prefix, text).min_by_key(|found| found.abs_diff(*prefix_offset))? + prefix.len()
    };
    let end = if open_end {
        text.len()
    } else {
        start + text[start..].find(suffix.as_str())?
    };
    let mut span = text[start..end].trim().to_string();
    // With no text after (or before) the dictation, the field edge moves as the
    // user keeps typing. Keep only as much as the dictation itself could have
    // become, so new paragraphs and sentences are never sent.
    if open_start || open_end {
        span = trim_to_dictation(&span, pasted, open_start, open_end).trim().to_string();
    }
    // A much shorter or longer span means the anchors matched the wrong place.
    let count = span.chars().count();
    let pasted_count = pasted.chars().count();
    if count * 2 < pasted_count || count > pasted_count * 2 + 20 {
        return None;
    }
    // Unrelated text (no word in common with a longer dictation) is not sent. A
    // short dictation may be replaced entirely; the engine judges that by spelling.
    if pasted.split_whitespace().count() > SHORT_DICTATION_WORDS && shared_words(&span, pasted) == 0 {
        return None;
    }
    Some(span)
}

/// Cuts `span` down to the dictation: no more lines than it had, and at most a few
/// more words. An open end means the user may have typed past it there.
fn trim_to_dictation(span: &str, pasted: &str, open_start: bool, open_end: bool) -> String {
    let mut text = span.to_string();
    let line_count = pasted.matches('\n').count() + 1;
    let lines: Vec<&str> = span.split('\n').collect();
    if lines.len() > line_count {
        let last = lines.len() - line_count;
        let pick = if open_start && open_end {
            // Both edges open: the lines that look most like the dictation.
            (0..=last)
                .rev()
                .max_by_key(|&first| shared_words(&lines[first..first + line_count].join(" "), pasted))
                .unwrap_or(0)
        } else if open_end {
            0
        } else {
            last
        };
        text = lines[pick..pick + line_count].join("\n");
    }

    let max_words = pasted.split_whitespace().count() + EXTRA_WORD_ALLOWANCE;
    let words: Vec<(usize, usize)> = text
        .split_whitespace()
        .map(|word| {
            let start = word.as_ptr() as usize - text.as_ptr() as usize;
            (start, start + word.len())
        })
        .collect();
    if words.len() <= max_words {
        text
    } else if open_start && !open_end {
        text[words[words.len() - max_words].0..].to_string()
    } else {
        text[..words[max_words - 1].1].to_string()
    }
}

/// How many distinct words (ignoring case and punctuation) two texts share.
fn shared_words(a: &str, b: &str) -> usize {
    let words = |text: &str| -> std::collections::HashSet<String> {
        text.to_lowercase()
            .split_whitespace()
            .map(|word| word.trim_matches(|c: char| !c.is_alphanumeric()).to_string())
            .filter(|word| !word.is_empty())
            .collect()
    };
    words(a).intersection(&words(b)).count()
}

/// Starts watching the field that `text` was just pasted into. `window` is where the
/// paste went. Any earlier watch is finished (and reported) first.
pub fn start(app: &tauri::AppHandle, text: &str, window: isize) {
    let text = normalize(text.trim());
    if text.chars().count() < 2 {
        return;
    }
    if let Some(period) = crate::dictation_settings::learning_period() {
        watcher::send(app, watcher::Command::Start { text, period, window });
    }
}

/// Stops watching and reports what the user changed so far.
pub fn finish(app: &tauri::AppHandle) {
    watcher::send(app, watcher::Command::Finish);
}

/// Reads the selected text of the app in front. Slow, so not for the main thread.
pub fn selected_text() -> crate::paste::Selection {
    watcher::selected_text()
}

#[cfg(windows)]
mod watcher {
    use super::*;
    use crate::paste::Selection;
    use crate::dictation_settings::learning_period;
    use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};
    use tauri::AppHandle;
    use windows::core::Result;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation8, IUIAutomation2, IUIAutomationTextPattern, IUIAutomationTextRange,
        TextPatternRangeEndpoint_End, TextPatternRangeEndpoint_Start, TextUnit_Character,
        UIA_TextPatternId,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    const WATCH_TIME: Duration = Duration::from_secs(60);
    const POLL_INTERVAL: Duration = Duration::from_secs(2);
    /// Gives the app a moment to apply the paste before the field is read.
    const CAPTURE_DELAY: Duration = Duration::from_millis(350);
    /// Characters read on each side of the dictation.
    const WINDOW_MARGIN: i32 = 200;
    /// An app that hangs must not hold the watcher.
    const APP_TIMEOUT_MS: u32 = 500;

    pub enum Command {
        Start { text: String, period: u64, window: isize },
        Finish,
    }

    static SENDER: OnceLock<Sender<Command>> = OnceLock::new();

    /// Reading another app is slow, so all of it happens on one thread of its own.
    pub fn send(app: &AppHandle, command: Command) {
        let sender = SENDER.get_or_init(|| {
            let (sender, receiver) = channel();
            let app = app.clone();
            std::thread::spawn(move || run(app, receiver));
            sender
        });
        let _ = sender.send(command);
    }

    struct Session {
        window: HWND,
        range: IUIAutomationTextRange,
        max_length: i32,
        anchors: Anchors,
        app_id: String,
        /// Learning may have been off since then, even if it is on again.
        period: u64,
        started: Instant,
        last_read: WindowRead,
    }

    fn run(app: AppHandle, commands: Receiver<Command>) {
        let automation = match connect() {
            Ok(automation) => automation,
            Err(e) => {
                eprintln!("[!] [LEARNING] UI Automation is not available: {:?}", e);
                return;
            }
        };
        let mut session: Option<Session> = None;
        loop {
            let command = if session.is_some() {
                commands.recv_timeout(POLL_INTERVAL)
            } else {
                commands.recv().map_err(|_| RecvTimeoutError::Disconnected)
            };
            match command {
                Ok(Command::Start { text, period, window }) => {
                    finish(&app, session.take());
                    // Apps without readable text fields are skipped.
                    session = capture(&automation, &text, period, window).ok().flatten();
                }
                Ok(Command::Finish) => finish(&app, session.take()),
                Err(RecvTimeoutError::Timeout) => {
                    if !session.as_mut().is_some_and(keep_watching) {
                        finish(&app, session.take());
                    }
                }
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }

    fn connect() -> Result<IUIAutomation2> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: IUIAutomation2 =
                CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
            automation.SetConnectionTimeout(APP_TIMEOUT_MS)?;
            automation.SetTransactionTimeout(APP_TIMEOUT_MS)?;
            Ok(automation)
        }
    }

    pub fn selected_text() -> Selection {
        match connect().and_then(|automation| read_selection(&automation)) {
            Ok(selection) => selection,
            Err(_) => Selection::Unknown,
        }
    }

    fn read_selection(automation: &IUIAutomation2) -> Result<Selection> {
        unsafe {
            let element = automation.GetFocusedElement()?;
            if element.CurrentIsPassword()?.as_bool() {
                return Ok(Selection::Private);
            }
            if element.CurrentProcessId()? as u32 == std::process::id() {
                return Ok(Selection::Unknown);
            }
            let pattern: IUIAutomationTextPattern =
                element.GetCurrentPatternAs(UIA_TextPatternId)?;
            let ranges = pattern.GetSelection()?;
            let mut text = String::new();
            for index in 0..ranges.Length()? {
                text.push_str(&ranges.GetElement(index)?.GetText(-1)?.to_string());
            }
            // Some apps report an empty selection where they mean "not supported".
            Ok(if text.trim().is_empty() {
                Selection::Unknown
            } else {
                Selection::Text(text)
            })
        }
    }

    fn capture(
        automation: &IUIAutomation2,
        pasted: &str,
        period: u64,
        target: isize,
    ) -> Result<Option<Session>> {
        unsafe {
            // Take the field that has focus right after the paste. Only this field
            // is read later, even if the focus moves on. If the user is already in
            // another window, that field did not get the text and is left alone.
            let window = HWND(target as *mut std::ffi::c_void);
            if target == 0 || GetForegroundWindow() != window {
                return Ok(None);
            }
            let element = automation.GetFocusedElement()?;
            if GetForegroundWindow() != window {
                return Ok(None);
            }
            if element.CurrentIsPassword()?.as_bool()
                || element.CurrentProcessId()? as u32 == std::process::id()
            {
                return Ok(None);
            }
            std::thread::sleep(CAPTURE_DELAY);
            if learning_period() != Some(period) {
                return Ok(None);
            }

            let pattern: IUIAutomationTextPattern =
                element.GetCurrentPatternAs(UIA_TextPatternId)?;
            let selection = pattern.GetSelection()?;
            if selection.Length()? == 0 {
                return Ok(None);
            }
            let caret = selection.GetElement(0)?;

            // Only a window around the caret, which sits right after the paste.
            let length = pasted.encode_utf16().count() as i32;
            let range = caret.Clone()?;
            range.MoveEndpointByUnit(
                TextPatternRangeEndpoint_Start,
                TextUnit_Character,
                -(length + WINDOW_MARGIN),
            )?;
            let before_caret = range.Clone()?;
            before_caret.MoveEndpointByRange(
                TextPatternRangeEndpoint_End,
                &caret,
                TextPatternRangeEndpoint_Start,
            )?;
            range.MoveEndpointByUnit(
                TextPatternRangeEndpoint_End,
                TextUnit_Character,
                WINDOW_MARGIN,
            )?;

            // Room for the dictation to grow while it is fixed.
            let max_length = length + 3 * WINDOW_MARGIN;
            let read = read_window(&range, max_length)?;
            let caret_offset = normalize(&before_caret.GetText(max_length)?.to_string()).len();
            Ok(locate_paste(&read.text, pasted, caret_offset).map(|anchors| Session {
                window,
                range,
                max_length,
                anchors,
                app_id: crate::paste::target_app_id(),
                period,
                started: Instant::now(),
                last_read: read,
            }))
        }
    }

    fn read_window(range: &IUIAutomationTextRange, max_length: i32) -> Result<WindowRead> {
        unsafe {
            let raw = range.GetText(max_length)?;
            // Nothing left to move over means the range touches the edge of the field.
            let start = range.Clone()?;
            let moved_back =
                start.MoveEndpointByUnit(TextPatternRangeEndpoint_Start, TextUnit_Character, -1)?;
            let end = range.Clone()?;
            let moved_on =
                end.MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, 1)?;
            Ok(WindowRead {
                reaches_start: moved_back == 0,
                reaches_end: moved_on == 0 && (raw.len() as i32) < max_length,
                text: normalize(&raw.to_string()),
            })
        }
    }

    /// Reads the field again. False when the watch is over.
    fn keep_watching(session: &mut Session) -> bool {
        // Once the user is in another app, whatever they fixed is final.
        if session.started.elapsed() > WATCH_TIME
            || unsafe { GetForegroundWindow() } != session.window
            || learning_period() != Some(session.period)
        {
            return false;
        }
        match read_window(&session.range, session.max_length) {
            Ok(read) => {
                session.last_read = read;
                true
            }
            // The field is gone (message sent, window closed): use the last read.
            Err(_) => false,
        }
    }

    fn finish(app: &AppHandle, session: Option<Session>) {
        let Some(session) = session else { return };
        if learning_period() != Some(session.period) {
            return;
        }
        // The user may have fixed the text since the last poll. A field that was
        // sent or cleared says nothing about the words.
        let now = read_window(&session.range, session.max_length).ok();
        let edited = now
            .and_then(|read| dictated_span(&read, &session.anchors))
            .or_else(|| dictated_span(&session.last_read, &session.anchors));
        if let Some(edited) = edited.filter(|edited| *edited != session.anchors.pasted) {
            report(app.clone(), session.anchors.pasted, edited, session.app_id, session.period);
        }
    }

    fn report(app: AppHandle, pasted: String, edited: String, app_id: String, period: u64) {
        use tauri::Emitter;
        tauri::async_runtime::spawn(async move {
            if learning_period() != Some(period) {
                return;
            }
            let client = crate::engine_http::client(Duration::from_secs(10));
            let request = client
                .post(crate::engine_http::url("/vocabulary/learn"))
                .json(&serde_json::json!({ "pasted": pasted, "edited": edited, "app_id": app_id }));
            let Ok(response) = crate::engine_http::send(request).await else {
                return;
            };
            let Ok(json) = response.json::<serde_json::Value>().await else {
                return;
            };
            // The user may have switched learning off while the engine was working.
            if learning_period() != Some(period) {
                return;
            }
            if let Some(suggestion) = json.get("suggestion").filter(|value| value.is_object()) {
                let _ = app.emit("dicty:vocabulary-suggestion", suggestion.clone());
            }
        });
    }
}

#[cfg(not(windows))]
mod watcher {
    pub fn selected_text() -> crate::paste::Selection {
        crate::paste::Selection::Unknown
    }

    pub enum Command {
        Start { text: String, period: u64, window: isize },
        Finish,
    }

    pub fn send(_app: &tauri::AppHandle, command: Command) {
        if let Command::Start { text, period, window } = command {
            drop((text, period, window));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(text: &str) -> WindowRead {
        WindowRead { text: text.to_string(), reaches_start: true, reaches_end: true }
    }

    fn span(text: &str, pasted: &str, prefix: &str, suffix: &str, prefix_offset: usize) -> Option<String> {
        let anchors = Anchors {
            pasted: pasted.to_string(),
            prefix: prefix.to_string(),
            suffix: suffix.to_string(),
            prefix_offset,
        };
        dictated_span(&read(text), &anchors)
    }

    #[test]
    fn finds_the_edited_words_between_the_anchors() {
        assert_eq!(
            span(
                "Hi team, we deploy it to Kubernetes tomorrow. Thanks!",
                "we deploy it to cooper netties tomorrow.",
                "Hi team, ",
                " Thanks!",
                0
            )
            .as_deref(),
            Some("we deploy it to Kubernetes tomorrow.")
        );
        assert_eq!(span("open Grafana", "open grafanna", "", "", 0).as_deref(), Some("open Grafana"));
    }

    #[test]
    fn picks_the_prefix_nearest_to_where_it_was() {
        let text = "Note: first line\nNote: check the Grafana dashboard";
        assert_eq!(
            span(text, "check the grafanna dashboard", "Note: ", "", text.rfind("Note: ").unwrap()).as_deref(),
            Some("check the Grafana dashboard")
        );
    }

    #[test]
    fn gives_up_when_the_place_is_gone() {
        assert_eq!(span("completely new text", "open grafanna", "Hello ", "", 0), None);
        let long = format!("Hi {}", "lots of new text ".repeat(20));
        assert_eq!(span(&long, "open grafanna", "Hi ", " Bye", 0), None);
        assert_eq!(span(&long, "please open the grafanna board", "Hi ", "", 0), None);
    }

    #[test]
    fn leaves_out_text_typed_around_the_dictation() {
        for text in ["open Grafana\n\nprivate note", "private note\n\nopen Grafana"] {
            assert_eq!(span(text, "open grafanna", "", "", 0).as_deref(), Some("open Grafana"));
        }
        assert_eq!(
            span("Hi open Grafana\n\nprivate note", "open grafanna", "Hi ", "", 0).as_deref(),
            Some("open Grafana")
        );
        // Same line: at most a few extra words beyond the dictation.
        assert_eq!(
            span("open Grafana and then my private words", "open grafanna", "", "", 0).as_deref(),
            Some("open Grafana and then my")
        );
    }

    #[test]
    fn ignores_an_edge_that_the_read_did_not_reach() {
        let anchors = Anchors {
            pasted: "open Next.js".into(),
            prefix: "P ".into(),
            suffix: String::new(),
            prefix_offset: 0,
        };
        let cut = WindowRead { text: "P open Next.j".into(), reaches_start: false, reaches_end: false };
        assert_eq!(dictated_span(&cut, &anchors), None);
    }

    #[test]
    fn a_short_dictation_may_be_replaced_entirely() {
        assert_eq!(span("Kubernetes", "cooper net ease", "", "", 0).as_deref(), Some("Kubernetes"));
    }

    #[test]
    fn locates_the_paste_at_the_caret() {
        let text = "fix grafanna\nfix grafanna";
        let first = locate_paste(text, "fix grafanna", 12).unwrap();
        assert_eq!((first.prefix.as_str(), first.suffix.as_str()), ("", "\nfix grafanna"));
        let second = locate_paste(text, "fix grafanna", text.len()).unwrap();
        assert_eq!((second.prefix.as_str(), second.suffix.as_str()), ("fix grafanna\n", ""));
        assert_eq!(locate_paste(text, "missing", 0), None);
    }

    #[test]
    fn anchors_are_cut_between_characters() {
        let text = format!("{}ой dictated {}", "ж".repeat(50), "é".repeat(50));
        let anchors = locate_paste(&text, "dictated", text.len() / 2).unwrap();
        assert_eq!(anchors.prefix.chars().count(), ANCHOR_LENGTH);
        assert_eq!(anchors.suffix.chars().count(), ANCHOR_LENGTH);
        assert_eq!(dictated_span(&read(&text), &anchors).as_deref(), Some("dictated"));
    }

    #[test]
    fn line_ends_are_the_same_in_every_app() {
        assert_eq!(normalize("a\r\nb\rc\u{a0}d"), "a\nb\nc d");
    }
}
