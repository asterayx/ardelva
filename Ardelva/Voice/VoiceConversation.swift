import Foundation
import AVFoundation
import Observation

/// 实时语音对话（原生直连云端实时/整段语音识别，不再依赖 Apple 本地识别）：
/// 听（AVAudioEngine + 硬件回声消除 AEC → CloudSpeechSession 直连 /api/speech/stream 或自动降级 WAV 整段识别；
/// 配合自适应语义端点检测 VoiceEndpointing 与抗同音误差 Bigram 回声过滤）
/// → 作为消息发到当前对话 → 边生成边逐句朗读回复 → 接着听。
///
/// 打断（barge-in）：朗读时麦克风一直开着（playAndRecord + voiceChat + 语音处理 AEC），
/// 识别到至少 2 个非回声有效字就立刻停止朗读。需要确认工具调用时暂停送音，确认框由 VoiceModeView 弹出。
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
    /// 正在把一句话交给助理（上一条还在上传时要先等）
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

    // 音频与云端识别
    @ObservationIgnored private let engine = AVAudioEngine()
    @ObservationIgnored private let bridge = VoiceAudioBridge()
    @ObservationIgnored private var tapInstalled = false
    @ObservationIgnored private var session: CloudSpeechSession?
    @ObservationIgnored private var serviceID: UUID?
    @ObservationIgnored private var eouTask: Task<Void, Never>?
    @ObservationIgnored private var configTask: Task<Void, Never>?
    @ObservationIgnored private var turnGen = 0
    /// 朗读时识别到的回声（正在读的内容），后面的识别结果去掉这一段
    @ObservationIgnored private var echoPrefix = ""
    /// 确认过的识别纠错（服务端已应用，客户端再幂等兜底）
    @ObservationIgnored private var fixes: [SpeechFix] = []
    /// 已经结束（权限弹窗期间就点了「结束」时，不再开始）
    @ObservationIgnored private var closed = false

    init(convID: UUID, runner: AgentRunner, cloud: CloudSession, tts: TTSPlayer) {
        self.convID = convID
        self.runner = runner
        self.cloud = cloud
        self.tts = tts
    }

    /// 麦克风音量（0…1），给界面动画用；可以在任何时候调用
    func currentLevel() -> Float { bridge.level }

    // MARK: 开始 / 结束

    func start(serviceID: UUID? = nil, hints: [String] = [], fixes: [SpeechFix] = [], language: String = "") async {
        guard !started else { return }
        _ = hints
        _ = language
        errorMessage = nil
        self.serviceID = serviceID
        self.fixes = fixes

        guard CloudBridge.api != nil else {
            errorMessage = String(localized: "语音对话需要连接云端语音识别服务。")
            return
        }
        let micOK = await AVAudioApplication.requestRecordPermission()
        guard !closed else { return }
        guard micOK else {
            errorMessage = String(localized: "语音对话需要麦克风权限，请到 设置 > 隐私与安全性 中允许 Ardelva。")
            return
        }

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

        let s = CloudSpeechSession(config: .init(
            serviceID: serviceID,
            liveStream: true,
            continuous: true,
            hangoverMs: 500
        ))
        s.onUpdate = { [weak self] _, live in
            guard let self, self.started else { return }
            if !live.isEmpty {
                self.handleRecognizedText(live, isFinal: false)
            }
        }
        s.onUtterance = { [weak self] text in
            guard let self, self.started else { return }
            self.handleRecognizedText(text, isFinal: true)
        }
        s.onError = { [weak self] message in
            guard let self, self.started else { return }
            self.errorMessage = message
        }
        guard s.start() else {
            stopAudio()
            tts.followConversationID = nil
            tts.managesSession = true
            return
        }
        session = s
        started = true
        observeConfigurationChanges()
        refreshListening()
    }

    func stop() {
        closed = true
        guard started || tapInstalled || session != nil else { return }
        started = false
        turnGen += 1
        eouTask?.cancel()
        eouTask = nil
        configTask?.cancel()
        configTask = nil
        bridge.setForward(nil)
        session?.cancel()
        session = nil
        transcript = ""
        echoPrefix = ""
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
        clearCurrentTurn()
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
        guard format.sampleRate > 0, format.channelCount > 0,
              let converter = SpeechPcmConverter(from: format) else {
            throw ToolError.message(String(localized: "没有可用的麦克风"))
        }
        bridge.setConverter(converter)
        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.makeTap(bridge))
        tapInstalled = true
        engine.prepare()
        do {
            try engine.start()
        } catch {
            // 有的设备开了语音处理后启动失败：关掉再试一次（这时靠 Bigram 回声过滤）
            input.removeTap(onBus: 0)
            tapInstalled = false
            guard input.isVoiceProcessingEnabled else { throw error }
            try? input.setVoiceProcessingEnabled(false)
            let f2 = input.outputFormat(forBus: 0)
            guard let converter2 = SpeechPcmConverter(from: f2) else { throw error }
            bridge.setConverter(converter2)
            input.installTap(onBus: 0, bufferSize: 1024, format: f2, block: Self.makeTap(bridge))
            tapInstalled = true
            engine.prepare()
            try engine.start()
        }
    }

    private func stopAudio() {
        bridge.setForward(nil)
        bridge.setConverter(nil)
        if engine.isRunning { engine.stop() }
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        if engine.inputNode.isVoiceProcessingEnabled {
            try? engine.inputNode.setVoiceProcessingEnabled(false)
        }
    }

    /// 耳机插拔、蓝牙切换等会让引擎停下：重新打开并重建 16 kHz 重采样器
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
        bridge.setForward(nil)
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

    /// 在音频线程上调用，不能碰主线程的状态，只往 bridge 里送数据
    nonisolated private static func makeTap(_ bridge: VoiceAudioBridge) -> AVAudioNodeTapBlock {
        return { buffer, _ in bridge.append(buffer) }
    }

    // MARK: 识别、回声过滤与自适应端点

    private var listeningAllowed: Bool { started && !micMuted && !pausedForApproval }

    private func refreshListening() {
        if listeningAllowed {
            let owner = self
            bridge.setForward { [weak owner] pcm in
                DispatchQueue.main.async {
                    guard let owner, owner.listeningAllowed else { return }
                    owner.session?.feedPCM16(pcm)
                }
            }
        } else {
            bridge.setForward(nil)
            clearCurrentTurn()
        }
    }

    private func clearCurrentTurn() {
        turnGen += 1
        eouTask?.cancel()
        eouTask = nil
        transcript = ""
        echoPrefix = ""
        session?.resetCurrentUtterance()
    }

    private func recentSpokenText() -> String {
        (tts.recentSpoken + [tts.currentSentence]).joined()
    }

    private func handleRecognizedText(_ raw: String, isFinal: Bool) {
        guard listeningAllowed else { return }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        errorMessage = nil

        if tts.isSpeaking && VoiceEchoFilter.isEcho(trimmed, spoken: recentSpokenText()) {
            echoPrefix = trimmed
            return
        }

        let cleaned = VoiceEchoFilter.stripLeadingEcho(trimmed, echoPrefix: echoPrefix)
        let meaningful = VoiceEchoFilter.normalize(cleaned).count
        guard meaningful > 0 else { return }

        // 用户开口了：立刻停止朗读（barge-in）
        if tts.isSpeaking && meaningful >= 2 {
            tts.stop()
        }

        if isFinal {
            // 批量模式/句末定稿可能接着用户之前还没发出的话
            let merged: String
            if transcript.isEmpty || cleaned.hasPrefix(transcript) {
                merged = cleaned
            } else if transcript.hasSuffix(cleaned) {
                merged = transcript
            } else {
                merged = SpeechTextJoin.join(transcript, cleaned)
            }
            transcript = merged
            armEndpointTimer(for: merged, isFinal: true)
        } else {
            if cleaned != transcript {
                transcript = cleaned
                armEndpointTimer(for: cleaned, isFinal: false)
            }
        }
    }

    private func armEndpointTimer(for text: String, isFinal: Bool) {
        eouTask?.cancel()
        let delayMs = VoiceEndpointing.delayMs(for: text, isFinal: isFinal)
        let gen = turnGen
        eouTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delayMs) * 1_000_000)
            guard !Task.isCancelled, let self, gen == self.turnGen, self.listeningAllowed else { return }
            self.finalizeUtterance()
        }
    }

    /// 一句话说完：交给助理，并通知云端会话切换下一句（麦克风和连接保持不断开）
    private func finalizeUtterance() {
        let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        clearCurrentTurn()
        let n = VoiceEchoFilter.normalize(text).count
        // 朗读时只收到一个字，多半是杂音或回声
        if n >= 2 || (n >= 1 && !tts.isSpeaking) {
            errorMessage = nil
            submit(text)
        }
    }

    private func submit(_ raw: String) {
        let text = SpeechFix.apply(raw, fixes)
        lastUtterance = text
        tts.stop()
        submitting = true
        let convID = self.convID
        Task {
            defer { self.submitting = false }
            // 任务进行中照样发：服务端排队插话。上一条还在上传时稍等
            var waited = 0
            while self.cloud.isSending(convID) && waited < 50 {
                try? await Task.sleep(nanoseconds: 200_000_000)
                waited += 1
            }
            self.runner.send(text, in: convID)
        }
    }
}

/// 音频线程与主线程之间的音量 + 16 kHz PCM16 转换桥
private final class VoiceAudioBridge: @unchecked Sendable {
    private let lock = NSLock()
    private var converter: SpeechPcmConverter?
    private var forward: (@Sendable (Data) -> Void)?
    private var _level: Float = 0

    var level: Float {
        lock.withLock { _level }
    }

    func setConverter(_ c: SpeechPcmConverter?) {
        lock.withLock { converter = c }
    }

    func setForward(_ fn: (@Sendable (Data) -> Void)?) {
        lock.withLock { forward = fn }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        var lvl: Float = 0
        if let data = buffer.floatChannelData, buffer.frameLength > 0 {
            let n = Int(buffer.frameLength)
            let samples = data[0]
            var sum: Float = 0
            for i in 0..<n { sum += samples[i] * samples[i] }
            let rms = (sum / Float(n)).squareRoot()
            lvl = min(1, rms * 12)
        }
        let (conv, fn): (SpeechPcmConverter?, (@Sendable (Data) -> Void)?) = lock.withLock {
            _level = _level * 0.6 + lvl * 0.4
            return (converter, forward)
        }
        guard let conv, let fn, let pcm = conv.convert(buffer), !pcm.isEmpty else { return }
        fn(pcm)
    }
}
