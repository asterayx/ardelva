import Foundation
import AVFoundation
import Speech
import Observation

/// 实时语音对话：
/// 听（Apple 语音识别，优先在设备上识别；约 1.2 秒没有新的识别结果就算说完）
/// → 作为消息发到当前对话（云端或本机）→ 边生成边逐句朗读回复 → 接着听。
///
/// 打断（barge-in）：朗读时麦克风一直开着（playAndRecord + voiceChat，打开输入节点的语音处理来消除回声），
/// 识别到至少 2 个字就立刻停止朗读。助理还在工作时说的话：云端作为插话排队，本机先停止任务再发送。
/// 需要确认工具调用时暂停听写，确认框由 VoiceModeView 弹出。
@MainActor
@Observable
final class VoiceConversation {
    enum Phase: Equatable {
        case idle, listening, thinking, speaking
    }

    let convID: UUID
    @ObservationIgnored private let runner: AgentRunner
    @ObservationIgnored private let cloud: CloudSession
    @ObservationIgnored private let tts: TTSPlayer

    /// 正在识别的这句话
    private(set) var transcript = ""
    /// 上一句发出去的话
    private(set) var lastUtterance = ""
    private(set) var errorMessage: String?
    private(set) var started = false
    private(set) var micMuted = false
    /// 正在把一句话交给助理（本机模式要先等上一个任务停下）
    private(set) var submitting = false
    /// 有工具调用等待确认：暂停听写
    private(set) var pausedForApproval = false

    func setPausedForApproval(_ on: Bool) {
        guard on != pausedForApproval else { return }
        pausedForApproval = on
        refreshListening()
    }

    var phase: Phase {
        guard started else { return .idle }
        if tts.isSpeaking { return .speaking }
        if submitting || runner.isBusy(in: convID) { return .thinking }
        return .listening
    }

    // 音频与识别
    @ObservationIgnored private let engine = AVAudioEngine()
    @ObservationIgnored private let box = RecognitionBox()
    @ObservationIgnored private var tapInstalled = false
    @ObservationIgnored private var recognizer: SFSpeechRecognizer?
    @ObservationIgnored private var request: SFSpeechAudioBufferRecognitionRequest?
    @ObservationIgnored private var task: SFSpeechRecognitionTask?
    /// 每次开始 / 结束识别加一，旧任务的回调据此忽略
    @ObservationIgnored private var recogGen = 0
    @ObservationIgnored private var silenceTask: Task<Void, Never>?
    @ObservationIgnored private var restartTask: Task<Void, Never>?
    @ObservationIgnored private var configTask: Task<Void, Never>?
    @ObservationIgnored private var consecutiveErrors = 0
    /// 朗读时识别到的回声（正在读的内容），后面的识别结果去掉这一段
    @ObservationIgnored private var echoPrefix = ""
    @ObservationIgnored private var hints: [String] = []
    /// 已经结束（权限弹窗期间就点了「结束」时，不再开始）
    @ObservationIgnored private var closed = false

    /// 说完一句话后等多久没有新结果就发送
    static let silenceInterval: UInt64 = 1_200_000_000

    init(convID: UUID, runner: AgentRunner, cloud: CloudSession, tts: TTSPlayer) {
        self.convID = convID
        self.runner = runner
        self.cloud = cloud
        self.tts = tts
    }

    /// 麦克风音量（0…1），给界面动画用；可以在任何时候调用
    func currentLevel() -> Float { box.level }

    // MARK: 开始 / 结束

    func start(hints: [String], language: String) async {
        guard !started else { return }
        errorMessage = nil
        self.hints = hints
        let speechOK = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
        }
        let micOK = await AVAudioApplication.requestRecordPermission()
        guard !closed else { return }
        guard speechOK, micOK else {
            errorMessage = String(localized: "语音对话需要麦克风和语音识别权限，请到 设置 > 隐私与安全性 中允许 Ardelva。")
            return
        }
        let lang = language.trimmingCharacters(in: .whitespaces)
        let locale = lang.isEmpty ? Locale.current : Locale(identifier: lang)
        guard let r = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")),
              r.isAvailable else {
            errorMessage = String(localized: "语音识别暂时不可用，请检查网络或在系统设置中下载听写语言。")
            return
        }
        recognizer = r
        tts.stop()
        tts.managesSession = false
        tts.followConversationID = convID
        do {
            try startAudio()
        } catch {
            errorMessage = String(localized: "无法打开麦克风：\(error.localizedDescription)")
            stopAudio()
            tts.followConversationID = nil
            tts.managesSession = true
            return
        }
        started = true
        observeConfigurationChanges()
        refreshListening()
    }

    func stop() {
        closed = true
        guard started || tapInstalled else { return }
        started = false
        configTask?.cancel()
        configTask = nil
        stopRecognition()
        stopAudio()
        tts.stop()
        tts.followConversationID = nil
        tts.managesSession = true
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    func toggleMute() {
        micMuted.toggle()
        refreshListening()
    }

    /// 打断：停止朗读；助理还在工作就停止任务
    func interrupt() {
        tts.stop()
        if runner.isBusy(in: convID) { runner.stop(convID) }
        transcript = ""
    }

    // MARK: 音频

    private func startAudio() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
        try session.setActive(true)

        let input = engine.inputNode
        // 回声消除：朗读的声音不会被当成用户说话
        try? input.setVoiceProcessingEnabled(true)
        // 访问一次 mainMixerNode，让引擎有输出节点（开了语音处理时没有输出可能启动失败）
        _ = engine.mainMixerNode
        try installTapAndStart(input)
    }

    private func installTapAndStart(_ input: AVAudioInputNode) throws {
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw ToolError.message(String(localized: "没有可用的麦克风")) }
        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.makeTap(box))
        tapInstalled = true
        engine.prepare()
        do {
            try engine.start()
        } catch {
            // 有的设备开了语音处理后启动失败：关掉再试一次（这时靠回声过滤）
            input.removeTap(onBus: 0)
            tapInstalled = false
            guard input.isVoiceProcessingEnabled else { throw error }
            try? input.setVoiceProcessingEnabled(false)
            let f2 = input.outputFormat(forBus: 0)
            input.installTap(onBus: 0, bufferSize: 1024, format: f2, block: Self.makeTap(box))
            tapInstalled = true
            engine.prepare()
            try engine.start()
        }
    }

    private func stopAudio() {
        if engine.isRunning { engine.stop() }
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        if engine.inputNode.isVoiceProcessingEnabled {
            try? engine.inputNode.setVoiceProcessingEnabled(false)
        }
        box.set(nil)
    }

    /// 耳机插拔、蓝牙切换等会让引擎停下：重新打开
    private func observeConfigurationChanges() {
        configTask?.cancel()
        let engineRef = engine
        configTask = Task { [weak self] in
            for await _ in NotificationCenter.default.notifications(named: .AVAudioEngineConfigurationChange, object: engineRef) {
                guard let self, self.started else { return }
                self.restartAudio()
            }
        }
    }

    private func restartAudio() {
        stopRecognition()
        if engine.isRunning { engine.stop() }
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        do {
            try installTapAndStart(engine.inputNode)
            refreshListening()
        } catch {
            errorMessage = String(localized: "麦克风中断：\(error.localizedDescription)")
        }
    }

    /// 在音频线程上调用，不能碰主线程的状态，只往 box 里送数据
    nonisolated private static func makeTap(_ box: RecognitionBox) -> AVAudioNodeTapBlock {
        return { buffer, _ in box.append(buffer) }
    }

    // MARK: 识别

    private var listeningAllowed: Bool { started && !micMuted && !pausedForApproval }

    private func refreshListening() {
        if listeningAllowed {
            if request == nil { startRecognition() }
        } else {
            stopRecognition()
        }
    }

    private func startRecognition() {
        guard listeningAllowed, let recognizer else { return }
        stopRecognition()
        recogGen += 1
        let gen = recogGen
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        req.addsPunctuation = true
        req.taskHint = .dictation
        if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        if !hints.isEmpty { req.contextualStrings = Array(hints.prefix(100)) }
        request = req
        transcript = ""
        echoPrefix = ""
        box.set(req)
        task = recognizer.recognitionTask(with: req, resultHandler: Self.makeResultHandler(self, gen: gen))
    }

    private func stopRecognition() {
        recogGen += 1
        silenceTask?.cancel()
        silenceTask = nil
        restartTask?.cancel()
        restartTask = nil
        box.set(nil)
        task?.cancel()
        task = nil
        request?.endAudio()
        request = nil
        transcript = ""
    }

    nonisolated private static func makeResultHandler(_ owner: VoiceConversation, gen: Int)
        -> @Sendable (SFSpeechRecognitionResult?, Error?) -> Void {
        return { [weak owner] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let failed = error != nil
            let target = owner
            Task { @MainActor in
                target?.handleResult(gen: gen, text: text, isFinal: isFinal, failed: failed)
            }
        }
    }

    private func handleResult(gen: Int, text: String?, isFinal: Bool, failed: Bool) {
        guard gen == recogGen, started else { return }
        if let raw = text, !raw.isEmpty {
            consecutiveErrors = 0
            if tts.isSpeaking && isEcho(raw) {
                // 朗读时识别出来的正好是正在读的内容：回声，记下来以后从结果开头去掉
                echoPrefix = raw
            } else {
                var t = raw
                if !echoPrefix.isEmpty && t.hasPrefix(echoPrefix) { t = String(t.dropFirst(echoPrefix.count)) }
                t = t.trimmingCharacters(in: .whitespacesAndNewlines)
                let meaningful = SpeechText.normalized(t).count
                if t != transcript {
                    transcript = t
                    if meaningful > 0 { armSilenceTimer() }
                }
                // 用户开口了：立刻停止朗读
                if tts.isSpeaking && meaningful >= 2 { tts.stop() }
            }
        }
        if isFinal || failed {
            // 识别任务结束（出错、到了时长上限）：有内容就发出去，然后重新开始听
            if SpeechText.normalized(transcript).count > 0 {
                finalizeUtterance()
            } else {
                if failed { consecutiveErrors += 1 }
                scheduleRestart()
            }
        }
    }

    private func isEcho(_ text: String) -> Bool {
        let n = SpeechText.normalized(text)
        guard !n.isEmpty else { return true }
        let spoken = SpeechText.normalized((tts.recentSpoken + [tts.currentSentence]).joined())
        return spoken.contains(n)
    }

    private func armSilenceTimer() {
        silenceTask?.cancel()
        let gen = recogGen
        silenceTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: VoiceConversation.silenceInterval)
            guard !Task.isCancelled, let self, gen == self.recogGen else { return }
            self.finalizeUtterance()
        }
    }

    private func scheduleRestart() {
        restartTask?.cancel()
        // 连续出错时逐渐放慢重试（例如长时间没人说话、识别服务暂时不可用）
        let delay = min(5.0, 0.3 * Double(max(1, consecutiveErrors)))
        if consecutiveErrors >= 8 { errorMessage = String(localized: "语音识别连续出错，正在重试…") }
        let gen = recogGen
        restartTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled, let self, gen == self.recogGen, self.listeningAllowed else { return }
            self.startRecognition()
        }
    }

    /// 一句话说完：交给助理，然后重新开始听（麦克风一直开着，方便打断）
    private func finalizeUtterance() {
        let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        stopRecognition()
        let n = SpeechText.normalized(text).count
        // 朗读时只收到一个字，多半是杂音或回声
        if n >= 2 || (n >= 1 && !tts.isSpeaking) {
            errorMessage = nil
            submit(text)
        }
        startRecognition()
    }

    private func submit(_ text: String) {
        lastUtterance = text
        tts.stop()
        submitting = true
        let convID = self.convID
        Task {
            defer { self.submitting = false }
            if self.cloud.isActive {
                // 任务进行中照样发：服务端排队插话。上一条还在上传时稍等
                var waited = 0
                while self.cloud.isSending(convID) && waited < 50 {
                    try? await Task.sleep(nanoseconds: 200_000_000)
                    waited += 1
                }
                self.runner.send(text, in: convID)
            } else {
                // 本机一次只跑一个任务：先停下正在进行的
                if self.runner.isRunning {
                    self.runner.stop()
                    var waited = 0
                    while self.runner.isRunning && waited < 50 {
                        try? await Task.sleep(nanoseconds: 100_000_000)
                        waited += 1
                    }
                }
                guard !self.runner.isRunning else {
                    self.errorMessage = String(localized: "上一个任务还没停下来，请稍后再说一次。")
                    return
                }
                self.runner.send(text, in: convID)
            }
        }
    }
}

/// 音频线程和主线程之间传递识别请求、音量
final class RecognitionBox: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var _level: Float = 0

    var level: Float {
        lock.lock()
        defer { lock.unlock() }
        return _level
    }

    func set(_ r: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock()
        request = r
        lock.unlock()
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        var lvl: Float = 0
        if let data = buffer.floatChannelData, buffer.frameLength > 0 {
            let n = Int(buffer.frameLength)
            let samples = data[0]
            var sum: Float = 0
            for i in 0..<n { sum += samples[i] * samples[i] }
            let rms = (sum / Float(n)).squareRoot()
            // 大致映射到 0…1
            lvl = min(1, rms * 12)
        }
        lock.lock()
        let r = request
        _level = _level * 0.6 + lvl * 0.4
        lock.unlock()
        r?.append(buffer)
    }
}
