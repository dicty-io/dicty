import SwiftUI
import AppKit

/// A word fix the user made to a dictation, offered as a vocabulary entry.
public struct VocabularySuggestion: Equatable {
    public let heard: String
    public let corrected: String
}

@MainActor
final class VocabularySuggestionBannerWindow {
    static let shared = VocabularySuggestionBannerWindow()
    private var panel: NSPanel?
    private var autoDismissTask: Task<Void, Never>?
    /// The suggestion on screen, if any.
    private(set) var current: VocabularySuggestion?

    func show(suggestion: VocabularySuggestion, engineClient: EngineClient) {
        current = suggestion
        present(VocabularySuggestionBannerView(suggestion: suggestion, engineClient: engineClient))
    }

    /// One-time question whether to turn on learning from corrections.
    func showLearningOffer(engineClient: EngineClient) {
        current = nil
        present(LearnFromEditsOfferView(engineClient: engineClient))
    }

    private func present<Content: View>(_ view: Content) {
        autoDismissTask?.cancel()

        if panel == nil {
            let p = NSPanel(
                contentRect: NSRect(x: 0, y: 0, width: 520, height: 50),
                styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            p.isFloatingPanel = true
            p.level = .floating
            p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            p.backgroundColor = .clear
            p.isOpaque = false
            p.hasShadow = false
            p.isMovableByWindowBackground = true
            self.panel = p
        }

        guard let p = panel else { return }

        let hosting = NSHostingView(rootView: view)
        hosting.wantsLayer = true
        hosting.layer?.backgroundColor = NSColor.clear.cgColor
        p.contentView = hosting

        if let screen = NSScreen.main {
            let screenRect = screen.visibleFrame
            let width: CGFloat = 520
            let height: CGFloat = 52
            p.setFrame(NSRect(x: screenRect.midX - width / 2, y: screenRect.maxY - height - 16,
                              width: width, height: height), display: true)
        }

        p.orderFrontRegardless()

        // Auto-dismiss after 15 seconds if untouched
        autoDismissTask = Task {
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            if !Task.isCancelled {
                await MainActor.run { self.hide() }
            }
        }
    }

    func hide() {
        autoDismissTask?.cancel()
        autoDismissTask = nil
        current = nil
        panel?.orderOut(nil)
    }
}

struct VocabularySuggestionBannerView: View {
    let suggestion: VocabularySuggestion
    @ObservedObject var engineClient: EngineClient

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "character.book.closed")
                .font(.system(size: 14))
                .foregroundColor(.white.opacity(0.85))

            (Text("Add ").foregroundColor(.white)
             + Text(suggestion.corrected).foregroundColor(.white).bold()
             + Text(" to Words?").foregroundColor(.white)
             + Text("  heard \u{201C}\(suggestion.heard)\u{201D}").foregroundColor(.white.opacity(0.6)))
                .font(.system(size: 12, weight: .medium))
                .lineLimit(1)
                .truncationMode(.middle)

            Spacer(minLength: 4)

            HStack(spacing: 6) {
                Button(action: { engineClient.acceptVocabularySuggestion(suggestion) }) {
                    Text("Add")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(Color.appAccent))
                }
                .buttonStyle(.plain)

                Button(action: { engineClient.dismissVocabularySuggestion(suggestion, neverAgain: false) }) {
                    Text("Not now")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundColor(.white.opacity(0.85))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(Color.white.opacity(0.12)))
                }
                .buttonStyle(.plain)

                Button(action: { engineClient.dismissVocabularySuggestion(suggestion, neverAgain: true) }) {
                    Text("Never")
                        .font(.system(size: 10, weight: .regular))
                        .foregroundColor(.white.opacity(0.6))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .frame(height: 48)
        .background(
            ZStack {
                VisualEffectView(material: .hudWindow, blendingMode: .behindWindow)
                Color(red: 0.12, green: 0.14, blue: 0.18).opacity(0.85)
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(Color.white.opacity(0.14), lineWidth: 1)
            )
            .shadow(color: Color.black.opacity(0.35), radius: 10, x: 0, y: 5)
        )
        .padding(4)
    }
}

/// Asks once whether Dicty may learn from the user's corrections. Learning is
/// off until the user turns it on here or in Settings.
struct LearnFromEditsOfferView: View {
    @ObservedObject var engineClient: EngineClient

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "character.book.closed")
                .font(.system(size: 14))
                .foregroundColor(.white.opacity(0.85))

            Text("Learn misheard words when you fix them? Dicty reads only the text around what it typed.")
                .font(.system(size: 11, weight: .medium))
                .foregroundColor(.white)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 4)

            HStack(spacing: 6) {
                Button(action: { engineClient.answerLearningOffer(enable: true) }) {
                    Text("Turn on")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(Color.appAccent))
                }
                .buttonStyle(.plain)

                Button(action: { engineClient.answerLearningOffer(enable: false) }) {
                    Text("No thanks")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundColor(.white.opacity(0.85))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(Color.white.opacity(0.12)))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .frame(height: 48)
        .background(
            ZStack {
                VisualEffectView(material: .hudWindow, blendingMode: .behindWindow)
                Color(red: 0.12, green: 0.14, blue: 0.18).opacity(0.85)
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(Color.white.opacity(0.14), lineWidth: 1)
            )
            .shadow(color: Color.black.opacity(0.35), radius: 10, x: 0, y: 5)
        )
        .padding(4)
    }
}
