import Foundation
import AVFoundation
import Speech
import Observation

/// 语音输入，两种模式：
/// - Apple 系统识别：边说边出字
/// - 云端 API（OpenAI 兼容转写 / Deepgram）：录成 m4a，停止后上传识别
@MainActor
@Observable
final class SpeechInput {
    var isRecording = false
    var isTranscribing = false
    var transcript = ""
    var errorMessage: String?

    // Apple 识别
    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?

    // 云端识别
    private var recorder: AVAudioRecorder?
    private var remoteConfig: ServiceConfig?
    private var remoteKey = ""
    /// 热词：人名、地名、术语等，用来提高识别准确率
    private var hints: [String] = []

    /// key：云端识别用的 API Key（调用方可以传入借用的服务商 Key）；不传时读这个服务自己的
    func toggle(config: ServiceConfig?, key: String? = nil, hints: [String] = []) {
        if isRecording { stop(); return }
        guard !isTranscribing else { return }
        self.hints = hints
        remoteKey = key ?? config.flatMap { Keychain.get($0.keychainKey) } ?? ""
        if let config, config.kind != .appleSpeech {
            Task { await startRecording(config) }
        } else {
            Task { await startApple(language: config?.language ?? "") }
        }
    }

    func stop() {
        if recorder != nil { stopRecording() } else { stopApple() }
    }

    // MARK: 权限

    private func micPermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    // MARK: Apple 系统识别

    private func startApple(language: String) async {
        errorMessage = nil
        let speechOK = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
        }
        guard speechOK, await micPermission() else {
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
            req.shouldReportPartialResults = true
            req.addsPunctuation = true
            if !hints.isEmpty { req.contextualStrings = Array(hints.prefix(100)) }
            request = req

            let input = engine.inputNode
            input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buffer, _ in
                req.append(buffer)
            }
            engine.prepare()
            try engine.start()

            transcript = ""
            isRecording = true
            task = recognizer.recognitionTask(with: req) { [weak self] result, error in
                let text = result?.bestTranscription.formattedString
                let done = error != nil || (result?.isFinal ?? false)
                Task { @MainActor in
                    guard let self else { return }
                    if let text { self.transcript = text }
                    if done { self.stopApple() }
                }
            }
        } catch {
            errorMessage = String(localized: "无法开始录音：\(error.localizedDescription)")
            stopApple()
        }
    }

    private func stopApple() {
        if engine.isRunning {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
        }
        request?.endAudio()
        task?.finish()
        request = nil
        task = nil
        isRecording = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: 云端识别

    private func startRecording(_ cfg: ServiceConfig) async {
        errorMessage = nil
        guard await micPermission() else {
            errorMessage = String(localized: "需要麦克风权限，请到 设置 > 隐私与安全性 > 麦克风 中允许。")
            return
        }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .default, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-\(UUID().uuidString).m4a")
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                AVSampleRateKey: 16000,
                AVNumberOfChannelsKey: 1,
                AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
            ]
            let r = try AVAudioRecorder(url: url, settings: settings)
            guard r.record() else { throw ToolError.message(String(localized: "录音启动失败")) }
            recorder = r
            remoteConfig = cfg
            transcript = ""
            isRecording = true
        } catch {
            errorMessage = String(localized: "无法开始录音：\(error.localizedDescription)")
        }
    }

    private func stopRecording() {
        guard let r = recorder, let cfg = remoteConfig else { return }
        r.stop()
        recorder = nil
        remoteConfig = nil
        isRecording = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)

        let file = r.url
        isTranscribing = true
        Task {
            defer {
                isTranscribing = false
                try? FileManager.default.removeItem(at: file)
            }
            do {
                let text = try await Transcriber.transcribe(file, cfg: cfg, key: remoteKey, hints: hints)
                transcript = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if transcript.isEmpty { errorMessage = String(localized: "没有识别到内容。") }
            } catch {
                errorMessage = String(localized: "「\(cfg.name)」识别失败：\(error.localizedDescription)")
            }
        }
    }
}
