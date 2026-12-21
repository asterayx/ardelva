import Foundation
import AVFoundation
import Speech
import Observation

/// 语音输入，两种模式：
/// - Apple 系统识别：按聊天灰字设置请求中间结果
/// - 服务器识别（OpenAI 兼容转写 / Deepgram 等，服务器上配置）：与笔记复用听写引擎，实时灰字默认关闭
@MainActor
@Observable
final class SpeechInput {
    nonisolated static let previewKey = "ardelva.chatLivePreview"
    var isRecording = false
    var isTranscribing = false
    private(set) var preview = ""
    private var insert: ((String) -> Void)?
    var busy: Bool { isStarting || isRecording || isTranscribing }
    var errorMessage: String?

    // Apple 识别
    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?

    // 云端识别
    private var cloud: SpeechPage?
    private var generation = 0
    /// 热词：人名、地名、术语等，用来提高识别准确率
    private var hints: [String] = []
    /// 确认过的识别纠错：系统识别的结果按它替换（云端识别由服务器替换）
    private var fixes: [SpeechFix] = []
    /// 正在请求权限、准备录音（还没开始）：这时再点一下不能再开一次（同一个输入装两次监听会崩溃）
    private var isStarting = false

    func toggle(config: ServiceConfig?, hints: [String] = [], fixes: [SpeechFix] = [], insert: @escaping (String) -> Void) {
        if isRecording { stop(); return }
        guard !busy else { return }
        self.hints = hints
        self.fixes = fixes
        self.insert = insert
        errorMessage = nil
        isStarting = true
        generation += 1
        let gen = generation
        if let config, config.kind != .appleSpeech {
            let page = SpeechPage(.chat, serviceID: config.id)
            cloud = page
            page.onEvent = { [weak self] type, text in
                guard let self, gen == generation else { return }
                switch type {
                case "recording": isStarting = false; isRecording = true
                case "preview": preview = text
                case "stopping": isStarting = false; isRecording = false; isTranscribing = true
                case "error": errorMessage = text
                case "result": finish(text)
                default: break
                }
            }
        } else {
            Task {
                await startApple(language: config?.language ?? "", generation: gen)
                if gen == generation {
                    isStarting = false
                    if !isRecording { finish(nil) }
                }
            }
        }
    }

    func stop() {
        guard isRecording else { return }
        if let cloud {
            isRecording = false
            isTranscribing = true
            cloud.stop()
        } else if request?.shouldReportPartialResults == true {
            stopApple()
            finish(SpeechFix.apply(preview, fixes))
        } else {
            // 只请求最终结果时，先交出尾音，再等待系统识别回调。
            isRecording = false
            isTranscribing = true
            endAppleAudio()
            let gen = generation
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(10))
                guard let self, self.generation == gen else { return }
                self.completeApple(nil)
            }
        }
    }

    func cancel() {
        if request != nil { stopApple() }
        finish(nil)
    }

    private func finish(_ text: String?) {
        generation += 1
        cloud?.cancel()
        cloud = nil
        isStarting = false
        isRecording = false
        isTranscribing = false
        preview = ""
        let commit = insert
        insert = nil
        if let text, !text.isEmpty { commit?(text) }
    }

    // MARK: 权限

    private func micPermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    // MARK: Apple 系统识别

    private func startApple(language: String, generation gen: Int) async {
        errorMessage = nil
        let speechOK = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
        }
        guard gen == generation else { return }
        let allowed = speechOK ? await micPermission() : false
        guard gen == generation else { return }
        guard allowed else {
            errorMessage = String(localized: "需要麦克风和语音识别权限，请到 设置 > 隐私与安全性 中允许。")
            return
        }
        let locale = language.isEmpty ? Locale.current : Locale(identifier: language)
        guard let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")),
              recognizer.isAvailable else {
            errorMessage = String(localized: "语音识别暂时不可用。")
            return
        }

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)

            let req = SFSpeechAudioBufferRecognitionRequest()
            req.shouldReportPartialResults = UserDefaults.standard.bool(forKey: Self.previewKey)
            req.addsPunctuation = true
            if !hints.isEmpty { req.contextualStrings = Array(hints.prefix(100)) }
            request = req

            let input = engine.inputNode
            input.removeTap(onBus: 0)
            input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buffer, _ in
                req.append(buffer)
            }
            engine.prepare()
            try engine.start()

            isRecording = true
            task = recognizer.recognitionTask(with: req) { [weak self] result, error in
                let text = result?.bestTranscription.formattedString
                let done = error != nil || (result?.isFinal ?? false)
                Task { @MainActor in
                    guard let self, self.generation == gen else { return }
                    if done { self.completeApple(text); return }
                    if self.request?.shouldReportPartialResults == true, let text { self.preview = text }
                }
            }
        } catch {
            errorMessage = String(localized: "无法开始录音：\(error.localizedDescription)")
            stopApple()
        }
    }

    private func completeApple(_ text: String?) {
        let result = text ?? preview
        if result.isEmpty { errorMessage = String(localized: "没有识别到内容。") }
        stopApple()
        finish(SpeechFix.apply(result, fixes))
    }

    private func endAppleAudio() {
        if engine.isRunning {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
        }
        request?.endAudio()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func stopApple() {
        if !isTranscribing { endAppleAudio() }
        task?.cancel()
        request = nil
        task = nil
        isRecording = false
    }
}
