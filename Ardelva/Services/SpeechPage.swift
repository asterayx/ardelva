import Foundation

/// 无界面的内置网页，复用 Web 听写和字幕。录音和网络连接仍由 App 管理。
@MainActor
final class SpeechPage {
    enum Mode: String { case chat, captions }

    private let page = EmbedPage(page: "speech.html")
    private let bridge: EmbedDictation
    private let account = CloudBridge.api
    private var started = false
    private var closed = false
    private var deadline: Task<Void, Never>?
    var onEvent: ((String, String) -> Void)?

    init(_ mode: Mode, serviceID: UUID? = nil) {
        bridge = EmbedDictation(serviceID: serviceID)
        page.onMessage = { [weak self] type, body in
            guard let self, !closed else { return }
            switch type {
            case "ready":
                guard !started else { fail(); return }
                deadline?.cancel()
                started = true
                page.call("start", mode.rawValue, UserDefaults.standard.bool(forKey: SpeechInput.previewKey))
                if mode == .captions { onEvent?("ready", "") }
            case "api", "speechOpen":
                // 录音期间切换账号，旧录音不能交给新账号的服务。
                let current = CloudBridge.api
                guard current?.base == account?.base, current?.token == account?.token else { fail(); return }
                if type == "api" {
                    // 字幕和听写同一个引擎：定稿、没有实时识别时的灰字也要整段识别
                    _ = bridge.forwardSpeech(body, page: page)
                } else {
                    _ = bridge.handle(type, body, page: page)
                }
            case "mic" where mode == .captions:
                return
            case "mic", "speechSend", "speechClose":
                _ = bridge.handle(type, body, page: page)
            default:
                onEvent?(type, body["text"] as? String ?? body["message"] as? String ?? "")
            }
        }
        deadline = Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            if !Task.isCancelled { self?.fail() }
        }
    }

    private func fail() {
        onEvent?("error", String(localized: "听写被打断了"))
        onEvent?("result", "")
        cancel()
    }

    func stop() { page.call("stop") }

    func cancel() {
        guard !closed else { return }
        closed = true
        deadline?.cancel()
        page.onMessage = nil
        page.call("cancel")
        bridge.stop()
    }

    func feed(_ data: Data, done: @escaping () -> Void) {
        guard !closed, started else { done(); return }
        page.evaluate("pcm", data.base64EncodedString()) { _ in done() }
    }
}
