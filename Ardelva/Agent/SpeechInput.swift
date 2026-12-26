import Foundation
import Observation

/// 聊天输入框语音输入（原生直连云端识别，不再依赖 Apple 本地识别或隐藏 WKWebView）：
/// - 关闭「聊天实时预览」时（默认）：仅本地录 16 kHz PCM，停止后发一次 WAV 整段识别
/// - 开启「聊天实时预览」时：直连 /api/speech/stream 边说边出灰字，不支持实时的服务（如自建 Cohere）自动降级为 WAV 整段识别
@MainActor
@Observable
final class SpeechInput {
    nonisolated static let previewKey = "ardelva.chatLivePreview"
    var isRecording = false
    var isTranscribing = false
    private(set) var preview = ""
    /// 实时音量平滑电平（0...1），用于录音波形反馈
    private(set) var level: Float = 0
    private var insert: ((String) -> Void)?
    var busy: Bool { isStarting || isRecording || isTranscribing }
    var errorMessage: String?

    private var session: CloudSpeechSession?
    private var generation = 0
    /// 确认过的识别纠错（服务端已应用，客户端再幂等兜底）
    private var fixes: [SpeechFix] = []
    /// 正在请求权限、准备录音：防重入
    private var isStarting = false
    /// 仅在自己占用麦克风时才释放，避免切换对话时误停侧栏笔记的听写
    private var ownsMic = false

    func toggle(config: ServiceConfig?, hints: [String] = [], fixes: [SpeechFix] = [], insert: @escaping (String) -> Void) {
        if isRecording { stop(); return }
        guard !busy else { return }
        self.fixes = fixes
        self.insert = insert
        errorMessage = nil

        guard CloudBridge.api != nil else {
            errorMessage = String(localized: "语音输入需要连接云端语音识别服务。")
            self.insert = nil
            return
        }
        if config?.kind == .appleSpeech {
            errorMessage = String(localized: "请在「设置 > 服务」中选择云端语音识别服务。")
            self.insert = nil
            return
        }

        isStarting = true
        generation += 1
        let gen = generation
        let livePreview = UserDefaults.standard.bool(forKey: Self.previewKey)
        let speech = CloudSpeechSession(config: .init(
            serviceID: config?.id,
            liveStream: livePreview,
            continuous: false,
            hangoverMs: 500,
            tidyOnFinish: true
        ))
        speech.onUpdate = { [weak self] committed, live in
            guard let self, self.generation == gen else { return }
            self.preview = SpeechTextJoin.join(committed, live)
        }
        speech.onLevel = { [weak self] lvl in
            guard let self, self.generation == gen else { return }
            self.level = lvl
        }
        speech.onError = { [weak self] message in
            guard let self, self.generation == gen else { return }
            self.errorMessage = message
        }
        speech.onFinished = { [weak self] text in
            guard let self, self.generation == gen else { return }
            let final = SpeechFix.apply(text, self.fixes).trimmingCharacters(in: .whitespacesAndNewlines)
            if final.isEmpty && self.errorMessage == nil {
                self.errorMessage = String(localized: "没有识别出文字")
            }
            self.finish(final)
        }
        guard speech.start() else {
            isStarting = false
            self.insert = nil
            return
        }
        session = speech
        ownsMic = true

        Task { [weak self] in
            guard let self else { return }
            do {
                try await DictationMic.shared.startRaw(
                    onPcm: { [weak self] data in
                        guard let self, self.generation == gen else { return }
                        self.session?.feedPCM16(data)
                    },
                    onEnd: { [weak self] reason in
                        guard let self, self.generation == gen else { return }
                        self.ownsMic = false
                        if let reason, !reason.isEmpty { self.errorMessage = reason }
                        if self.isRecording {
                            self.stop()
                        } else {
                            self.finish(nil)
                        }
                    }
                )
                guard self.generation == gen else {
                    self.releaseMic()
                    return
                }
                self.isStarting = false
                self.isRecording = true
            } catch is CancellationError {
                return
            } catch {
                guard self.generation == gen else { return }
                self.errorMessage = error.localizedDescription
                self.finish(nil)
            }
        }
    }

    func stop() {
        guard isRecording else { return }
        isRecording = false
        isTranscribing = true
        level = 0
        releaseMic()
        if let session {
            session.finish()
        } else {
            finish(nil)
        }
    }

    func cancel() {
        guard busy || session != nil || ownsMic else { return }
        releaseMic()
        finish(nil)
    }

    private func releaseMic() {
        guard ownsMic else { return }
        ownsMic = false
        DictationMic.shared.stop()
    }

    private func finish(_ text: String?) {
        generation += 1
        session?.cancel()
        session = nil
        releaseMic()
        isStarting = false
        isRecording = false
        isTranscribing = false
        level = 0
        preview = ""
        let commit = insert
        insert = nil
        if let text, !text.isEmpty { commit?(text) }
    }
}
