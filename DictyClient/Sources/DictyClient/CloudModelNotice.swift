import SwiftUI
import AppKit

/// The selected cloud speech model could not run, so Dicty used a local model.
public struct CloudModelNotice: Equatable {
    /// "not_logged_in", "no_api_key" or "cloud_error".
    public let reason: String
    public let modelName: String
    /// Provider whose own key would also work ("Deepgram"), if any.
    public let providerName: String
    public let localModelName: String

    var message: String {
        let local = localModelName.isEmpty ? "the local model" : localModelName
        switch reason {
        case "not_logged_in":
            return "\(modelName) needs Dicty Cloud: sign in to use it. Using \(local) on this Mac until then."
        case "no_api_key":
            let names = ["deepgram": "Deepgram", "groq": "Groq", "elevenlabs": "ElevenLabs"]
            let provider = names[providerName.lowercased()] ?? providerName
            let key = provider.isEmpty ? "an API key" : "a \(provider) API key"
            return "\(modelName) needs \(key) or a Dicty Cloud sign-in. Using \(local) on this Mac until then."
        default:
            return "\(modelName) didn't respond, so this dictation used \(local) on this Mac."
        }
    }

    /// Whether the user can fix it in Settings (sign in or add a key).
    var needsSetup: Bool { reason == "not_logged_in" || reason == "no_api_key" }
}

@MainActor
final class CloudModelNoticeWindow {
    static let shared = CloudModelNoticeWindow()
    private var panel: NSPanel?
    private var autoDismissTask: Task<Void, Never>?

    func show(_ notice: CloudModelNotice, engineClient: EngineClient) {
        autoDismissTask?.cancel()

        if panel == nil {
            let p = NSPanel(
                contentRect: NSRect(x: 0, y: 0, width: 560, height: 60),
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

        let hosting = NSHostingView(rootView: CloudModelNoticeView(notice: notice, engineClient: engineClient))
        hosting.wantsLayer = true
        hosting.layer?.backgroundColor = NSColor.clear.cgColor
        p.contentView = hosting

        if let screen = NSScreen.main {
            let screenRect = screen.visibleFrame
            let width: CGFloat = 560
            let height: CGFloat = 64
            p.setFrame(NSRect(x: screenRect.midX - width / 2, y: screenRect.maxY - height - 16,
                              width: width, height: height), display: true)
        }
        p.orderFrontRegardless()

        // Longer than other banners: this one explains a setup problem.
        autoDismissTask = Task {
            try? await Task.sleep(nanoseconds: 20_000_000_000)
            if !Task.isCancelled {
                await MainActor.run { self.hide() }
            }
        }
    }

    func hide() {
        autoDismissTask?.cancel()
        autoDismissTask = nil
        panel?.orderOut(nil)
    }
}

struct CloudModelNoticeView: View {
    let notice: CloudModelNotice
    @ObservedObject var engineClient: EngineClient

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.icloud")
                .font(.system(size: 15))
                .foregroundColor(.orange)

            Text(notice.message)
                .font(.system(size: 11, weight: .medium))
                .foregroundColor(.white)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 4)

            HStack(spacing: 6) {
                if notice.needsSetup {
                    Button(action: { engineClient.openCloudModelSetup(tab: 16) }) {
                        pill("Sign in", primary: notice.reason == "not_logged_in")
                    }
                    .buttonStyle(.plain)
                    if notice.reason == "no_api_key" {
                        Button(action: { engineClient.openCloudModelSetup(tab: 11) }) {
                            pill("Add API key", primary: true)
                        }
                        .buttonStyle(.plain)
                    }
                }
                Button(action: { CloudModelNoticeWindow.shared.hide() }) {
                    Text("OK")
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
        .frame(height: 56)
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

    private func pill(_ title: String, primary: Bool) -> some View {
        Text(title)
            .font(.system(size: 11, weight: primary ? .semibold : .medium))
            .foregroundColor(.white.opacity(primary ? 1 : 0.85))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(Capsule().fill(primary ? Color.appAccent : Color.white.opacity(0.12)))
    }
}
