import AppKit
@preconcurrency import ApplicationServices

/// Watches the text field a dictation was just pasted into, for up to a minute,
/// so the user's word fixes (e.g. "cooper netties" -> "Kubernetes") can be
/// suggested as vocabulary.
///
/// Privacy: it only reads the field that received the paste, never a secure
/// (password) field, stops without reporting as soon as learning is switched
/// off or Incognito is switched on, and only hands the dictated span (located by
/// the text around it) to the local engine. Accessibility calls are synchronous
/// IPC into another app, so everything runs on a background queue.
///
/// All mutable state is only touched on `queue`, hence `@unchecked Sendable`.
final class EditLearningWatcher: @unchecked Sendable {
    static let shared = EditLearningWatcher()

    /// Called on the watcher's queue with (pasted, edited, appBundleId).
    typealias CorrectionHandler = @Sendable (String, String, String) -> Void

    private static let watchSeconds: TimeInterval = 60
    private static let pollInterval: DispatchTimeInterval = .seconds(2)
    private static let captureDelay: TimeInterval = 0.35
    private static let anchorLength = 40
    private static let maxFieldLength = 50_000
    /// How many words a correction may add ("kubectl" -> "kube control").
    static let extraWordAllowance = 3
    /// Up to this many words, a dictation may be replaced as a whole (matches
    /// the engine's longest correction).
    static let shortDictationWords = 3

    private struct Session {
        let element: AXUIElement
        let pid: pid_t
        let appId: String
        let pasted: String
        let prefix: String
        let suffix: String
        let prefixOffset: Int
        let startedAt: Date
        var lastValue: String
        let onCorrection: CorrectionHandler
    }

    private let queue = DispatchQueue(label: "dicty.edit-learning", qos: .utility)
    private var session: Session?
    private var timer: DispatchSourceTimer?
    private var generation = 0

    /// Learning runs only while the setting is on and Incognito is off. Read from
    /// UserDefaults so the background queue sees a change made anywhere.
    static func learningAllowed() -> Bool {
        let defaults = UserDefaults.standard
        let enabled = defaults.object(forKey: "learnFromEdits") as? Bool ?? true
        return enabled && !defaults.bool(forKey: "isIncognitoMode")
    }

    /// Start watching the field `text` was just pasted into. Any earlier session
    /// is finished (and reported) first.
    func start(pastedText text: String, targetApp: NSRunningApplication?, onCorrection: @escaping CorrectionHandler) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2, AXIsProcessTrusted(), Self.learningAllowed() else { return }
        let expectedPid = targetApp?.processIdentifier
        let appId = targetApp?.bundleIdentifier ?? ""
        queue.async {
            self.finishLocked(report: true)
            self.generation += 1
            let gen = self.generation
            // Take the field that has focus right after the paste. Only this
            // element is read later, even if focus moves to another field.
            guard let element = Self.focusedElement() else { return }
            var pid: pid_t = 0
            guard AXUIElementGetPid(element, &pid) == .success,
                  expectedPid == nil || expectedPid == pid,
                  !Self.isSecureField(element) else { return }
            // Give the app a moment to apply the paste before reading the field.
            self.queue.asyncAfter(deadline: .now() + Self.captureDelay) {
                guard gen == self.generation, Self.learningAllowed() else { return }
                self.capture(element: element, pid: pid, pasted: trimmed, appId: appId, onCorrection: onCorrection)
            }
        }
    }

    /// Stop watching now and report what the user changed so far.
    func finish() {
        queue.async {
            self.generation += 1
            self.finishLocked(report: true)
        }
    }

    /// Stop watching now without reporting anything (learning was switched off).
    func cancel() {
        queue.async {
            self.generation += 1
            self.finishLocked(report: false)
        }
    }

    // MARK: - Queue-confined work

    private func capture(element: AXUIElement, pid: pid_t, pasted: String, appId: String,
                         onCorrection: @escaping CorrectionHandler) {
        guard let value = Self.readValue(element),
              let range = Self.pastedRange(of: pasted, in: value, caretUTF16: Self.caretOffset(element)) else { return }

        let prefixStart = value.index(range.lowerBound, offsetBy: -Self.anchorLength, limitedBy: value.startIndex) ?? value.startIndex
        let suffixEnd = value.index(range.upperBound, offsetBy: Self.anchorLength, limitedBy: value.endIndex) ?? value.endIndex
        session = Session(
            element: element,
            pid: pid,
            appId: appId,
            pasted: pasted,
            prefix: String(value[prefixStart..<range.lowerBound]),
            suffix: String(value[range.upperBound..<suffixEnd]),
            prefixOffset: value.distance(from: value.startIndex, to: prefixStart),
            startedAt: Date(),
            lastValue: value,
            onCorrection: onCorrection
        )

        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + Self.pollInterval, repeating: Self.pollInterval)
        t.setEventHandler { [weak self] in self?.poll() }
        timer = t
        t.resume()
    }

    private func poll() {
        guard var current = session else { return }
        guard Self.learningAllowed() else {
            finishLocked(report: false)
            return
        }
        if Date().timeIntervalSince(current.startedAt) > Self.watchSeconds {
            finishLocked(report: true)
            return
        }
        // The user moved on to another app: whatever they fixed is final.
        if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != current.pid {
            finishLocked(report: true)
            return
        }
        if let value = Self.readValue(current.element) {
            current.lastValue = value
            session = current
        } else {
            // The field is gone (message sent, window closed): use the last read.
            finishLocked(report: true)
        }
    }

    private func finishLocked(report: Bool) {
        timer?.cancel()
        timer = nil
        guard let s = session else { return }
        session = nil
        guard report, Self.learningAllowed() else { return }
        // Read the field once more: the user may have fixed the text since the
        // last poll. Fall back to the last read when the field is gone.
        let finalValue = Self.readValue(s.element) ?? s.lastValue
        guard let edited = Self.dictatedSpan(in: finalValue, pasted: s.pasted, prefix: s.prefix,
                                             suffix: s.suffix, prefixOffset: s.prefixOffset) else { return }
        if edited != s.pasted {
            s.onCorrection(s.pasted, edited, s.appId)
        }
    }

    // MARK: - Locating the dictation

    /// The occurrence of the pasted text that was just inserted: the one ending
    /// at (or nearest to) the caret, which sits right after a paste. Without a
    /// caret, the last occurrence.
    static func pastedRange(of pasted: String, in value: String, caretUTF16: Int?) -> Range<String.Index>? {
        var occurrences: [Range<String.Index>] = []
        var searchStart = value.startIndex
        while searchStart < value.endIndex, let r = value.range(of: pasted, range: searchStart..<value.endIndex) {
            occurrences.append(r)
            searchStart = value.index(after: r.lowerBound)
        }
        guard let caret = caretUTF16 else { return occurrences.last }
        return occurrences.min { a, b in
            abs(value.utf16.distance(from: value.startIndex, to: a.upperBound) - caret)
                < abs(value.utf16.distance(from: value.startIndex, to: b.upperBound) - caret)
        }
    }

    /// The dictated text as it reads now, found between the text that was just
    /// before and just after it when it was pasted.
    static func dictatedSpan(in value: String, pasted: String, prefix: String, suffix: String,
                             prefixOffset: Int) -> String? {
        var start = value.startIndex
        if !prefix.isEmpty {
            guard let r = closestRange(of: prefix, in: value, near: prefixOffset) else { return nil }
            start = r.upperBound
        }
        var end = value.endIndex
        if !suffix.isEmpty {
            guard let r = value.range(of: suffix, range: start..<value.endIndex) else { return nil }
            end = r.lowerBound
        }
        var span = String(value[start..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
        // With no text after (or before) the dictation, the field edge moves as
        // the user keeps typing. Keep only as much as the dictation itself could
        // have become, so new paragraphs and sentences are never sent.
        if suffix.isEmpty || prefix.isEmpty {
            span = trimToDictation(span, like: pasted, openStart: prefix.isEmpty, openEnd: suffix.isEmpty)
        }
        span = span.trimmingCharacters(in: .whitespacesAndNewlines)
        // A much shorter or longer span means the anchors matched the wrong place.
        let count = span.count, pastedCount = pasted.count
        guard count * 2 >= pastedCount, count <= pastedCount * 2 + 20 else { return nil }
        // Unrelated text (no word in common with a longer dictation) is not sent.
        // A short dictation may be replaced entirely ("cooper net ease" ->
        // "Kubernetes"); the engine judges that by spelling.
        if wordCount(pasted) > shortDictationWords && sharedWords(span, pasted) == 0 { return nil }
        return span
    }

    /// Cut `span` down to the dictation: no more lines than it had, and at most a
    /// few more words. An open end means the user may have typed past it there.
    private static func trimToDictation(_ span: String, like pasted: String, openStart: Bool, openEnd: Bool) -> String {
        var text = span
        let lineCount = pasted.filter { $0 == "\n" }.count + 1
        let lines = text.components(separatedBy: "\n")
        if lines.count > lineCount {
            let windows = 0...(lines.count - lineCount)
            let pick: Int
            if openStart && openEnd {
                // Both edges open: the lines that look most like the dictation.
                pick = windows.max { a, b in
                    sharedWords(lines[a..<a + lineCount].joined(separator: " "), pasted)
                        < sharedWords(lines[b..<b + lineCount].joined(separator: " "), pasted)
                } ?? 0
            } else {
                pick = openEnd ? 0 : lines.count - lineCount
            }
            text = lines[pick..<pick + lineCount].joined(separator: "\n")
        }
        let maxWords = wordCount(pasted) + extraWordAllowance
        let words = wordRanges(in: text)
        if words.count > maxWords {
            let keepEnd = openStart && !openEnd
            text = keepEnd
                ? String(text[words[words.count - maxWords].lowerBound...])
                : String(text[..<words[maxWords - 1].upperBound])
        }
        return text
    }

    private static func wordCount(_ text: String) -> Int {
        text.split(whereSeparator: { $0.isWhitespace }).count
    }

    /// How many distinct words (ignoring case and punctuation) two texts share.
    private static func sharedWords(_ a: String, _ b: String) -> Int {
        func words(_ s: String) -> Set<String> {
            Set(s.lowercased().split(whereSeparator: { $0.isWhitespace })
                .map { $0.trimmingCharacters(in: .punctuationCharacters) }
                .filter { !$0.isEmpty })
        }
        return words(a).intersection(words(b)).count
    }

    private static func wordRanges(in text: String) -> [Range<String.Index>] {
        var ranges: [Range<String.Index>] = []
        var wordStart: String.Index?
        var i = text.startIndex
        while i < text.endIndex {
            if text[i].isWhitespace {
                if let s = wordStart { ranges.append(s..<i); wordStart = nil }
            } else if wordStart == nil {
                wordStart = i
            }
            i = text.index(after: i)
        }
        if let s = wordStart { ranges.append(s..<text.endIndex) }
        return ranges
    }

    private static func closestRange(of needle: String, in value: String, near offset: Int) -> Range<String.Index>? {
        var best: Range<String.Index>?
        var bestDistance = Int.max
        var searchStart = value.startIndex
        while searchStart < value.endIndex, let r = value.range(of: needle, range: searchStart..<value.endIndex) {
            let distance = abs(value.distance(from: value.startIndex, to: r.lowerBound) - offset)
            if distance < bestDistance {
                best = r
                bestDistance = distance
            }
            searchStart = value.index(after: r.lowerBound)
        }
        return best
    }

    // MARK: - Accessibility helpers

    private static func focusedElement() -> AXUIElement? {
        let systemWide = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(systemWide, 0.5)
        guard let element: AXUIElement = copyAttribute(systemWide, kAXFocusedUIElementAttribute) else { return nil }
        AXUIElementSetMessagingTimeout(element, 0.5)
        return element
    }

    /// UTF-16 offset of the caret (the selection's start).
    private static func caretOffset(_ element: AXUIElement) -> Int? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, &raw) == .success,
              let value = raw, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        guard AXValueGetValue(value as! AXValue, .cfRange, &range) else { return nil }
        return range.location
    }

    private static func isSecureField(_ element: AXUIElement) -> Bool {
        let role: String? = copyAttribute(element, kAXRoleAttribute)
        let subrole: String? = copyAttribute(element, kAXSubroleAttribute)
        return role == "AXSecureTextField" || subrole == (kAXSecureTextFieldSubrole as String)
    }

    private static func readValue(_ element: AXUIElement) -> String? {
        guard let value: String = copyAttribute(element, kAXValueAttribute),
              value.utf16.count <= maxFieldLength else { return nil }
        return value
    }

    private static func copyAttribute<T>(_ element: AXUIElement, _ attribute: String) -> T? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &raw) == .success,
              let value = raw else { return nil }
        if T.self == AXUIElement.self {
            guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            return (value as! T)
        }
        return value as? T
    }
}
