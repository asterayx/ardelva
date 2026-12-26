import AudioToolbox
import AVFoundation
import Foundation

// 原生 Swift 云端语音识别引擎（直连 /api/speech/stream WebSocket 与 /api/speech/transcribe HTTP）：
// - 统一替代 VoiceConversation 的 Apple SFSpeechRecognizer，以及 MeetingCaptions / SpeechInput 的隐藏 WKWebView 桥接
// - 音频帧在内存中直接以 16 kHz 单声道 PCM16 / 32 kbps Opus 二进制送出，零 base64 往返、锁屏不挂起
// - 支持 Qwen3-ASR / ElevenLabs 实时流式识别；遇到自建 Cohere Transcribe 2 等仅支持整段转写的服务时自动无感降级为 32 kbps M4A（失败回退 WAV）整段识别（携带 x-speech-context 跨段续接）

@MainActor
final class CloudSpeechSession {
    struct Configuration: Sendable {
        var serviceID: UUID? = nil
        /// 是否启用实时 WebSocket（false 时仅在 finish() 发一次整段识别，适合关闭实时预览的聊天听写）
        var liveStream: Bool = true
        /// true = 持续多句模式（会议字幕、实时语音对话）；false = 单次听写模式（聊天输入）
        var continuous: Bool = false
        /// 仅保留最近 N 字已定稿文本（会议字幕传 120，其余传 nil）
        var maxCommittedChars: Int? = nil
        /// VAD 句尾静默判定（毫秒）
        var hangoverMs: Double = 500
        /// 单次模式结束后是否在短预算内调用 /speech/tidy 轻整理（配 SpeechRevisionGuard 保真守卫）
        var tidyOnFinish: Bool = false
        /// 停录后轻整理的等待上限（毫秒，超时直接采用原始转写）
        var tidyBudgetMs: Int = 1500
    }

    private enum PendingWsItem {
        case audio(Data)
        case commit
    }

    /// (committed 黑字, live 灰字)
    var onUpdate: ((String, String) -> Void)?
    /// 持续模式下，单句定稿或整段补转写完成时回调
    var onUtterance: ((String) -> Void)?
    /// 去重后的错误提示
    var onError: ((String) -> Void)?
    /// 单次模式下 finish() 完成时回调最终文本
    var onFinished: ((String) -> Void)?
    /// 实时音量平滑电平（0...1），用于 UI 静音/拾音反馈
    var onLevel: ((Float) -> Void)?

    private let config: Configuration
    private var api: CloudAPI?
    private var transcript: SpeechStreamTranscriptState
    private var cutter: SpeechCutter
    private var preRoll = SpeechPreRollBuffer()
    private var levelMeter = SpeechLevelMeter()
    /// 把不定长的外部 PCM 切片凑成精确的 20 ms（640 字节）帧喂给 SpeechCutter
    private var frameRemainder = Data()

    // 音频缓存：单次模式攒整段；流式模式留当前句副本以便 unavailable/断线时无缝补转写
    private var singleShotBuffer = Data()
    private var utteranceAudio = Data()
    private var pendingCommitAudio = Data()

    // WebSocket 状态
    private var wsSession: URLSession?
    private var wsTask: URLSessionWebSocketTask?
    private var wsOpen = false
    private var wsReady = false
    private var wsSentAudioInSentence = false
    private var wsCommitCount = 0
    private var wsPendingItems: [PendingWsItem] = []
    private var wsPendingBytes = 0
    private var opusEncoder: SpeechOpusRealtimeEncoder?
    private var disableOpus = false
    private var batchOnly = false
    private var reconnectTask: Task<Void, Never>?
    private var reconnectAttempts = 0
    private var finishTimeoutTask: Task<Void, Never>?

    // HTTP 整段补转写队列（串行执行以保证 x-speech-context 上文顺序）
    private var batchQueue: [Data] = []
    private var batchWorker: Task<Void, Never>?

    // 生命周期与去重
    private var active = false
    private var isFinishing = false
    private var isCancelled = false
    private var generation = 0
    private var lastReportedError: String?

    private static let frameBytes = 640                    // 20 ms @ 16 kHz mono PCM16
    private static let maxSingleShotBytes = 16000 * 2 * 600 // 10 分钟（约 19.2 MB < 25 MB 上限）
    private static let maxUtteranceBytes = 16000 * 2 * 60   // 单句备份上限 60 秒
    private static let maxPendingWsBytes = 16000 * 2 * 30   // 握手队列上限 30 秒
    private static let minBatchBytes = 16000 * 2 * 200 / 1000 // 最短 200 ms 才送整段识别

    private final class SocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
        weak var owner: CloudSpeechSession?
        let gen: Int
        init(owner: CloudSpeechSession, gen: Int) {
            self.owner = owner
            self.gen = gen
        }
        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
            Task { @MainActor [weak owner = self.owner, gen = self.gen] in owner?.handleSocketOpen(webSocketTask, gen: gen) }
        }
        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
            Task { @MainActor [weak owner = self.owner, gen = self.gen] in owner?.handleSocketClosed(webSocketTask, gen: gen) }
        }
        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            guard let ws = task as? URLSessionWebSocketTask, error != nil else { return }
            Task { @MainActor [weak owner = self.owner, gen = self.gen] in owner?.handleSocketClosed(ws, gen: gen) }
        }
    }

    init(config: Configuration) {
        self.config = config
        self.transcript = SpeechStreamTranscriptState(maxCommittedChars: config.maxCommittedChars)
        self.cutter = SpeechCutter(frameMs: 20, hangoverMs: config.hangoverMs)
    }

    var committedText: String { transcript.committed }
    var liveText: String { transcript.live }
    var fullText: String { transcript.fullText }

    /// 启动识别会话；未连接云端时通过 onError 提示并返回 false
    @discardableResult
    func start() -> Bool {
        guard !active else { return true }
        guard let current = CloudBridge.api else {
            reportError(String(localized: "语音识别需要连接云端服务器后才能使用"))
            return false
        }
        api = current
        active = true
        isFinishing = false
        isCancelled = false
        batchOnly = !config.liveStream
        disableOpus = false
        reconnectAttempts = 0
        lastReportedError = nil
        generation += 1
        transcript.reset()
        cutter = SpeechCutter(frameMs: 20, hangoverMs: config.hangoverMs)
        preRoll.clear()
        levelMeter.reset()
        onLevel?(0)
        frameRemainder = Data()
        singleShotBuffer = Data()
        utteranceAudio = Data()
        pendingCommitAudio = Data()
        batchQueue.removeAll(keepingCapacity: true)

        if config.liveStream {
            openWebSocket(gen: generation)
        }
        return true
    }

    /// 喂入 16 kHz 单声道归一化浮点帧（供 MeetingCaptions 等使用）
    func feedFloats(_ samples: [Float]) {
        guard active, !isFinishing, !isCancelled, !samples.isEmpty else { return }
        feedPCM16(SpeechWavEncoder.pcm16Data(from: samples))
    }

    /// 喂入 16 kHz 单声道小端 PCM16 字节（供 DictationMic / VoiceConversation 使用）
    func feedPCM16(_ pcm: Data) {
        guard active, !isFinishing, !isCancelled, !pcm.isEmpty else { return }
        guard isSameAccount() else {
            reportError(String(localized: "账号已切换，语音识别已停止"))
            cancel()
            return
        }

        // 单次非实时听写：直接缓存整段 PCM，停止时一次压缩转写
        if !config.liveStream && !config.continuous {
            let level = Float(levelMeter.update(pcm16: pcm))
            onLevel?(level)
            if singleShotBuffer.count < Self.maxSingleShotBytes {
                let take = min(pcm.count, Self.maxSingleShotBytes - singleShotBuffer.count)
                singleShotBuffer.append(pcm.prefix(take))
            }
            return
        }

        frameRemainder.append(pcm)
        var offset = 0
        while frameRemainder.count - offset >= Self.frameBytes {
            let start = frameRemainder.index(frameRemainder.startIndex, offsetBy: offset)
            let end = frameRemainder.index(start, offsetBy: Self.frameBytes)
            let frame = Data(frameRemainder[start..<end])
            offset += Self.frameBytes
            processFrame(frame)
        }
        if offset > 0 {
            frameRemainder = offset < frameRemainder.count ? Data(frameRemainder.dropFirst(offset)) : Data()
        }
    }

    /// 语音对话提交一句或被打断后：清空当前句状态并通知服务端换句，保持连接不断开
    func resetCurrentUtterance() {
        guard active, !isCancelled else { return }
        if wsSentAudioInSentence, let ws = wsTask {
            if wsReady {
                sendCommitFrame(on: ws, gen: generation)
            } else if wsOpen {
                wsSentAudioInSentence = false
                wsCommitCount += 1
                wsPendingItems.append(.commit)
            }
        }
        transcript.advanceSentence(to: wsCommitCount)
        utteranceAudio = Data()
        pendingCommitAudio = Data()
        preRoll.clear()
        cutter = SpeechCutter(frameMs: 20, hangoverMs: config.hangoverMs)
    }

    /// 单次听写停止录音：收尾并返回最终文本（通过 onFinished 回调）
    func finish() {
        guard active, !isFinishing, !isCancelled else { return }
        isFinishing = true
        levelMeter.reset()
        onLevel?(0)
        reconnectTask?.cancel()
        reconnectTask = nil
        let gen = generation

        // 把不足 20 ms 的尾音并入
        if !frameRemainder.isEmpty {
            if !config.liveStream && !config.continuous {
                singleShotBuffer.append(frameRemainder)
            } else if cutter.speaking {
                appendUtteranceBackup(frameRemainder)
                sendAudioIfStreaming(frameRemainder)
            }
            frameRemainder = Data()
        }

        // 1. 纯整段单次模式（聊天听写关闭实时预览）
        if !config.liveStream && !config.continuous {
            let pcm = singleShotBuffer
            singleShotBuffer = Data()
            Task { [weak self] in
                await self?.finishWithSingleBatch(pcm, gen: gen)
            }
            return
        }

        // 2. 实时连接可用：等待 ready 后刷完尾音再发 {"type":"end"}
        if let ws = wsTask, !batchOnly {
            if wsReady {
                flushPendingWsItems(on: ws, gen: gen)
                flushOpusTail(on: ws, gen: gen)
                sendText(SpeechStreamClientMessage.end, on: ws, gen: gen)
            }
            finishTimeoutTask?.cancel()
            finishTimeoutTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(12))
                guard let self, self.generation == gen, self.isFinishing, !self.isCancelled else { return }
                await self.finishFallbackBatchOrCurrent(gen: gen)
            }
            return
        }

        // 3. 已降级为整段模式：把当前句未提交的音频补转写完再收尾
        Task { [weak self] in
            await self?.finishFallbackBatchOrCurrent(gen: gen)
        }
    }

    /// 立即取消并释放全部网络与定时资源，不再触发 onFinished
    func cancel() {
        guard !isCancelled else { return }
        isCancelled = true
        active = false
        isFinishing = false
        levelMeter.reset()
        onLevel?(0)
        generation += 1
        reconnectTask?.cancel()
        reconnectTask = nil
        finishTimeoutTask?.cancel()
        finishTimeoutTask = nil
        batchWorker?.cancel()
        batchWorker = nil
        batchQueue.removeAll(keepingCapacity: false)
        closeWebSocket()
        singleShotBuffer = Data()
        utteranceAudio = Data()
        pendingCommitAudio = Data()
        preRoll.clear()
        frameRemainder = Data()
    }

    // MARK: - 20 ms 帧处理与 VAD 切句

    private func processFrame(_ frame: Data) {
        let rms = SpeechWavEncoder.pcm16RMS(frame)
        let level = Float(levelMeter.update(rms: rms))
        onLevel?(level)
        let step = cutter.push(rms)

        if step.started {
            let lead = preRoll.drain()
            if !lead.isEmpty {
                appendUtteranceBackup(lead)
                sendAudioIfStreaming(lead)
            }
            appendUtteranceBackup(frame)
            sendAudioIfStreaming(frame)
            if !batchOnly && wsTask == nil && reconnectTask == nil {
                openWebSocket(gen: generation)
            }
            return
        }

        if step.speaking {
            appendUtteranceBackup(frame)
            sendAudioIfStreaming(frame)
            if batchOnly && step.cut && utteranceAudio.count >= Self.minBatchBytes {
                let chunk = utteranceAudio
                utteranceAudio = Data()
                enqueueBatchTranscribe(chunk, gen: generation)
            }
            return
        }

        if step.ended {
            appendUtteranceBackup(frame)
            sendAudioIfStreaming(frame)
            let finishedAudio = utteranceAudio
            utteranceAudio = Data()

            if !batchOnly && wsTask != nil {
                pendingCommitAudio = finishedAudio
                if wsReady && wsSentAudioInSentence, let ws = wsTask {
                    sendCommitFrame(on: ws, gen: generation)
                } else if !wsReady && wsSentAudioInSentence {
                    wsSentAudioInSentence = false
                    wsCommitCount += 1
                    wsPendingItems.append(.commit)
                }
            } else if finishedAudio.count >= Self.minBatchBytes {
                enqueueBatchTranscribe(finishedAudio, gen: generation)
            }
            return
        }

        // 静音期间仅保留最近 300 ms 作为下一句起音预留
        preRoll.append(frame)
    }

    private func appendUtteranceBackup(_ data: Data) {
        guard utteranceAudio.count < Self.maxUtteranceBytes else { return }
        let take = min(data.count, Self.maxUtteranceBytes - utteranceAudio.count)
        utteranceAudio.append(data.prefix(take))
    }

    // MARK: - WebSocket 直连 /api/speech/stream

    private func openWebSocket(gen: Int) {
        guard gen == generation, active, !isCancelled, !batchOnly else { return }
        guard isSameAccount(), let api else { return }
        closeWebSocket()
        transcript.resetSentenceCounter()

        let path = "/speech/stream" + (config.serviceID.map { "?serviceId=" + $0.uuidString } ?? "")
        guard let req = try? api.webSocketRequest(path) else {
            batchOnly = true
            return
        }
        let delegate = SocketDelegate(owner: self, gen: gen)
        let session = URLSession(configuration: .default, delegate: delegate, delegateQueue: nil)
        let task = session.webSocketTask(with: req)
        wsSession = session
        wsTask = task
        wsOpen = false
        wsReady = false
        wsSentAudioInSentence = false
        wsCommitCount = 0
        task.resume()
        receiveLoop(task, gen: gen)
    }

    private func closeWebSocket() {
        wsTask?.cancel(with: .normalClosure, reason: nil)
        wsTask = nil
        wsSession?.invalidateAndCancel()
        wsSession = nil
        wsOpen = false
        wsReady = false
        wsSentAudioInSentence = false
        wsCommitCount = 0
        opusEncoder = nil
        wsPendingItems.removeAll(keepingCapacity: false)
        wsPendingBytes = 0
    }

    private func handleSocketOpen(_ task: URLSessionWebSocketTask, gen: Int) {
        guard gen == generation, wsTask === task, !isCancelled else { return }
        wsOpen = true
        // 先只发 hello，等服务端 ready 告知是否支持 Opus 后再协商并回放音频队列
        sendText(SpeechStreamClientMessage.hello, on: task, gen: gen)
    }

    private func handleSocketClosed(_ task: URLSessionWebSocketTask, gen: Int) {
        guard gen == generation, wsTask === task else { return }
        closeWebSocket()
        guard !isCancelled else { return }

        if isFinishing {
            Task { [weak self] in
                await self?.finishFallbackBatchOrCurrent(gen: gen)
            }
            return
        }

        // 若刚发过 commit 还没收到结果就断线，用备份音频走整段补转写，避免丢句
        if pendingCommitAudio.count >= Self.minBatchBytes {
            let rescue = pendingCommitAudio
            pendingCommitAudio = Data()
            enqueueBatchTranscribe(rescue, gen: gen)
        }

        if config.continuous && !batchOnly {
            scheduleReconnect(gen: gen)
        }
    }

    private func receiveLoop(_ task: URLSessionWebSocketTask, gen: Int) {
        task.receive { [weak self] result in
            Task { @MainActor [weak self] in
                guard let self, self.generation == gen, self.wsTask === task, !self.isCancelled else { return }
                switch result {
                case .success(.string(let text)):
                    self.handleServerText(text, gen: gen)
                    if self.wsTask === task { self.receiveLoop(task, gen: gen) }
                case .success:
                    if self.wsTask === task { self.receiveLoop(task, gen: gen) }
                case .failure:
                    self.handleSocketClosed(task, gen: gen)
                }
            }
        }
    }

    private func handleServerText(_ jsonText: String, gen: Int) {
        guard gen == generation, !isCancelled, let event = SpeechStreamServerEvent.parse(jsonText) else { return }
        switch event {
        case .ready(_, _, let supportsOpus):
            wsReady = true
            reconnectAttempts = 0
            lastReportedError = nil
            if let ws = wsTask {
                if supportsOpus && !disableOpus, let encoder = SpeechOpusRealtimeEncoder() {
                    opusEncoder = encoder
                    sendText(SpeechStreamClientMessage.opus(skip: encoder.initialSkip), on: ws, gen: gen)
                }
                flushPendingWsItems(on: ws, gen: gen)
                if isFinishing {
                    flushOpusTail(on: ws, gen: gen)
                    sendText(SpeechStreamClientMessage.end, on: ws, gen: gen)
                }
            }

        case .partial(let sentence, let text, _):
            lastReportedError = nil
            pendingCommitAudio = Data()
            let promoted = transcript.applyPartial(sentence: sentence, text: text)
            onUpdate?(transcript.committed, transcript.live)
            if let promoted { onUtterance?(promoted) }

        case .delta(let text):
            lastReportedError = nil
            pendingCommitAudio = Data()
            transcript.applyDelta(text)
            onUpdate?(transcript.committed, transcript.live)

        case .done(let text):
            lastReportedError = nil
            pendingCommitAudio = Data()
            let final = transcript.applyDone(text)
            onUpdate?(transcript.committed, transcript.live)
            if isFinishing {
                completeSingleShot(final, gen: gen)
            } else if !final.isEmpty {
                onUtterance?(final)
            }

        case .unavailable(let reason, let transient, let disabled):
            closeWebSocket()
            if !transient || disabled {
                batchOnly = true
            }
            // 无缝抢救刚结束但尚未转写的句子（即便用户已开始说下一句也不丢上一句）
            let committedRescue = pendingCommitAudio
            pendingCommitAudio = Data()
            if isFinishing {
                if committedRescue.count >= Self.minBatchBytes {
                    enqueueBatchTranscribe(committedRescue, gen: gen)
                }
                Task { [weak self] in await self?.finishFallbackBatchOrCurrent(gen: gen) }
                return
            }
            if committedRescue.count >= Self.minBatchBytes {
                enqueueBatchTranscribe(committedRescue, gen: gen)
            } else if !cutter.speaking && utteranceAudio.count >= Self.minBatchBytes {
                let tail = utteranceAudio
                utteranceAudio = Data()
                enqueueBatchTranscribe(tail, gen: gen)
            }
            if transient && config.continuous && !batchOnly {
                scheduleReconnect(gen: gen)
            } else if !reason.isEmpty && !config.continuous && !batchOnly {
                reportError(reason)
            }

        case .error(let message):
            let isOpusError = message == "opus"
            if isOpusError {
                disableOpus = true
                opusEncoder = nil
            } else if !message.isEmpty {
                reportError(message)
            }
            closeWebSocket()
            if isFinishing {
                Task { [weak self] in await self?.finishFallbackBatchOrCurrent(gen: gen) }
                return
            }
            if pendingCommitAudio.count >= Self.minBatchBytes {
                let rescue = pendingCommitAudio
                pendingCommitAudio = Data()
                enqueueBatchTranscribe(rescue, gen: gen)
            }
            if (config.continuous || isOpusError) && !batchOnly {
                scheduleReconnect(gen: gen)
            }
        }
    }

    private func sendAudioIfStreaming(_ pcm: Data) {
        guard !batchOnly, !pcm.isEmpty, let ws = wsTask else { return }
        if wsReady {
            wsSentAudioInSentence = true
            sendEncodedAudio(pcm, on: ws, gen: generation)
        } else if wsPendingBytes + pcm.count <= Self.maxPendingWsBytes {
            wsSentAudioInSentence = true
            wsPendingItems.append(.audio(pcm))
            wsPendingBytes += pcm.count
        }
    }

    private func sendEncodedAudio(_ pcm: Data, on task: URLSessionWebSocketTask, gen: Int) {
        if let encoder = opusEncoder {
            guard let frames = encoder.encode(pcm16: pcm) else {
                // 编码异常：标记禁用 Opus，关连重连回退 PCM16
                disableOpus = true
                opusEncoder = nil
                handleSocketClosed(task, gen: gen)
                return
            }
            for frame in frames {
                sendBinary(frame, on: task, gen: gen)
            }
            return
        }
        sendBinary(pcm, on: task, gen: gen)
    }

    private func flushOpusTail(on task: URLSessionWebSocketTask, gen: Int) {
        guard let encoder = opusEncoder else { return }
        guard let frames = encoder.flushSentence() else {
            disableOpus = true
            opusEncoder = nil
            return
        }
        for frame in frames {
            sendBinary(frame, on: task, gen: gen)
        }
    }

    private func sendCommitFrame(on task: URLSessionWebSocketTask, gen: Int) {
        wsSentAudioInSentence = false
        wsCommitCount += 1
        flushOpusTail(on: task, gen: gen)
        sendText(SpeechStreamClientMessage.commit, on: task, gen: gen)
    }

    private func flushPendingWsItems(on task: URLSessionWebSocketTask, gen: Int) {
        guard !wsPendingItems.isEmpty else { return }
        let items = wsPendingItems
        wsPendingItems.removeAll(keepingCapacity: false)
        wsPendingBytes = 0
        for item in items {
            switch item {
            case .audio(let pcm):
                wsSentAudioInSentence = true
                sendEncodedAudio(pcm, on: task, gen: gen)
            case .commit:
                flushOpusTail(on: task, gen: gen)
                sendText(SpeechStreamClientMessage.commit, on: task, gen: gen)
            }
        }
    }

    private func sendText(_ text: String, on task: URLSessionWebSocketTask, gen: Int) {
        task.send(.string(text)) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor [weak self] in self?.handleSocketClosed(task, gen: gen) }
        }
    }

    private func sendBinary(_ data: Data, on task: URLSessionWebSocketTask, gen: Int) {
        task.send(.data(data)) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor [weak self] in self?.handleSocketClosed(task, gen: gen) }
        }
    }

    private func scheduleReconnect(gen: Int) {
        reconnectTask?.cancel()
        reconnectAttempts += 1
        let delay = min(10.0, 0.8 * pow(1.8, Double(min(reconnectAttempts - 1, 5))))
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled, let self, self.generation == gen, self.active, !self.isCancelled, !self.batchOnly else { return }
            self.openWebSocket(gen: gen)
        }
    }

    // MARK: - HTTP 整段转写与兜底收尾

    private func enqueueBatchTranscribe(_ pcm: Data, gen: Int) {
        guard gen == generation, active, !isCancelled, pcm.count >= Self.minBatchBytes else { return }
        if config.continuous && batchQueue.count >= 4 {
            batchQueue.removeFirst()
        }
        batchQueue.append(pcm)
        guard batchWorker == nil else { return }
        batchWorker = Task { [weak self] in
            await self?.drainBatchQueue(gen: gen)
        }
    }

    private func drainBatchQueue(gen: Int) async {
        defer { if generation == gen { batchWorker = nil } }
        while !Task.isCancelled, generation == gen, !isCancelled, !batchQueue.isEmpty {
            let pcm = batchQueue.removeFirst()
            do {
                let text = try await requestTranscribe(pcm: pcm, context: transcript.contextTail)
                guard generation == gen, !isCancelled else { return }
                lastReportedError = nil
                if !text.isEmpty, let committed = transcript.commitSegment(text) {
                    onUpdate?(transcript.committed, transcript.live)
                    onUtterance?(committed)
                }
            } catch is CancellationError {
                return
            } catch {
                guard generation == gen, !isCancelled else { return }
                reportError(error.localizedDescription)
            }
        }
    }

    private func finishWithSingleBatch(_ pcm: Data, gen: Int) async {
        guard pcm.count >= Self.minBatchBytes else {
            completeSingleShot("", gen: gen)
            return
        }
        do {
            let text = try await requestTranscribe(pcm: pcm, context: nil)
            guard generation == gen, !isCancelled else { return }
            completeSingleShot(text, gen: gen)
        } catch is CancellationError {
            return
        } catch {
            guard generation == gen, !isCancelled else { return }
            reportError(error.localizedDescription)
            completeSingleShot("", gen: gen)
        }
    }

    private func finishFallbackBatchOrCurrent(gen: Int) async {
        guard generation == gen, !isCancelled else { return }
        finishTimeoutTask?.cancel()
        finishTimeoutTask = nil
        closeWebSocket()

        // 等正在跑的批量转写收尾
        if let worker = batchWorker { await worker.value }
        guard generation == gen, !isCancelled else { return }

        let unconfirmed = !pendingCommitAudio.isEmpty ? pendingCommitAudio : utteranceAudio
        pendingCommitAudio.removeAll(keepingCapacity: false)
        utteranceAudio.removeAll(keepingCapacity: false)

        if transcript.live.isEmpty && unconfirmed.count >= Self.minBatchBytes {
            do {
                let text = try await requestTranscribe(pcm: unconfirmed, context: transcript.contextTail)
                guard generation == gen, !isCancelled else { return }
                if !text.isEmpty { _ = transcript.commitSegment(text) }
            } catch {
                guard generation == gen, !isCancelled else { return }
                if transcript.fullText.isEmpty { reportError(error.localizedDescription) }
            }
        }
        let final = transcript.applyDone("")
        completeSingleShot(final, gen: gen)
    }

    private func completeSingleShot(_ text: String, gen: Int) {
        guard generation == gen, !isCancelled else { return }
        active = false
        isFinishing = false
        finishTimeoutTask?.cancel()
        finishTimeoutTask = nil
        closeWebSocket()
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard config.tidyOnFinish, !raw.isEmpty, VoiceEchoFilter.normalize(raw).count >= 6 else {
            onFinished?(raw)
            return
        }
        Task { [weak self] in
            guard let self else { return }
            let final = await self.tidyWithinBudget(raw, gen: gen)
            guard self.generation == gen, !self.isCancelled else { return }
            self.onFinished?(final)
        }
    }

    private func tidyWithinBudget(_ raw: String, gen: Int) async -> String {
        guard isSameAccount(), let api else { return raw }
        let budgetMs = max(300, config.tidyBudgetMs)
        let reqTask = Task<String?, Never> {
            do {
                let payload = try JSONSerialization.data(withJSONObject: ["text": raw])
                let data = try await api.raw("POST", "/speech/tidy", body: payload, contentType: "application/json", timeout: 8)
                return (try? JSONDecoder().decode(CloudTranscribeReply.self, from: data))?.text
            } catch {
                return nil
            }
        }
        let outcome: String? = await withTaskGroup(of: String?.self) { group in
            group.addTask { await reqTask.value }
            group.addTask {
                try? await Task.sleep(nanoseconds: UInt64(budgetMs) * 1_000_000)
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            reqTask.cancel()
            return first
        }
        guard generation == gen, !isCancelled, let tidied = outcome, !tidied.isEmpty else { return raw }
        return SpeechRevisionGuard.faithfulRevision(raw: raw, revised: tidied)
    }

    private func requestTranscribe(pcm: Data, context: String?) async throws -> String {
        guard isSameAccount(), let api else { throw CancellationError() }
        // 优先在后台编成 32 kbps M4A（比 WAV 小约 8 倍）；编码失败则无感回退 WAV
        let compressed = await Task.detached(priority: .userInitiated) {
            SpeechAudioCompressor.encodeM4A(pcm16: pcm)
        }.value
        guard isSameAccount(), !isCancelled else { throw CancellationError() }
        let body: Data
        let contentType: String
        if let m4a = compressed, !m4a.isEmpty, m4a.count < pcm.count + 44 {
            body = m4a
            contentType = "audio/mp4"
        } else {
            body = SpeechWavEncoder.encodePCM16(pcm)
            contentType = "audio/wav"
        }
        let path = "/speech/transcribe" + (config.serviceID.map { "?serviceId=" + $0.uuidString } ?? "")
        var headers: [String: String] = [:]
        if let context, let encoded = SpeechTextJoin.encodedContextHeader(context) {
            headers["x-speech-context"] = encoded
        }
        let data: Data
        do {
            data = try await api.raw("POST", path, body: body, contentType: contentType, headers: headers, timeout: 120)
        } catch let e as URLError where e.code == .networkConnectionLost {
            guard isSameAccount() else { throw CancellationError() }
            data = try await api.raw("POST", path, body: body, contentType: contentType, headers: headers, timeout: 120)
        }
        return ((try? JSONDecoder().decode(CloudTranscribeReply.self, from: data))?.text ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func isSameAccount() -> Bool {
        guard let api, let current = CloudBridge.api else { return false }
        return current.base == api.base && current.token == api.token
    }

    private func reportError(_ message: String) {
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != lastReportedError else { return }
        lastReportedError = trimmed
        onError?(trimmed)
    }
}

private struct CloudTranscribeReply: Decodable {
    var text: String?
}

/// 16 kHz 单声道 PCM16 → 32 kbps AAC（.m4a），与会议录音 TrackWriter 同款系统硬编参数，失败返回 nil 自动回退 WAV
enum SpeechAudioCompressor {
    static func encodeM4A(pcm16: Data, sampleRate: Double = 16_000) -> Data? {
        let totalSamples = pcm16.count / 2
        guard totalSamples > 0,
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false) else {
            return nil
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("ardelva-speech-\(UUID().uuidString).m4a")
        defer { try? FileManager.default.removeItem(at: url) }
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 32_000,
        ]
        do {
            // 在独立作用域里释放 AVAudioFile，确保 moov 容器尾完整落盘后再读取
            do {
                let file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
                let chunkFrames = 16_000
                guard let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(chunkFrames)),
                      let ch = buf.floatChannelData else { return nil }
                try pcm16.withUnsafeBytes { raw in
                    let bytes = raw.bindMemory(to: UInt8.self)
                    var offset = 0
                    while offset < totalSamples {
                        let count = min(chunkFrames, totalSamples - offset)
                        buf.frameLength = AVAudioFrameCount(count)
                        let dst = ch[0]
                        for i in 0..<count {
                            let idx = (offset + i) * 2
                            let sample = Int16(bitPattern: UInt16(bytes[idx]) | (UInt16(bytes[idx + 1]) << 8))
                            dst[i] = Float(sample) / 32768.0
                        }
                        try file.write(from: buf)
                        offset += count
                    }
                }
            }
            return try Data(contentsOf: url)
        } catch {
            return nil
        }
    }
}

private let opusNoMoreDataStatus: OSStatus = 1001

private struct OpusInputSlice {
    var ptr: UnsafeRawPointer?
    var byteCount: UInt32
    var consumed: Bool
}

private let opusConverterInputProc: AudioConverterComplexInputDataProc = { _, ioNumberDataPackets, ioData, _, inUserData in
    guard let inUserData else {
        ioNumberDataPackets.pointee = 0
        return opusNoMoreDataStatus
    }
    let state = inUserData.assumingMemoryBound(to: OpusInputSlice.self)
    if state.pointee.consumed || state.pointee.byteCount < 2 {
        ioNumberDataPackets.pointee = 0
        return opusNoMoreDataStatus
    }
    state.pointee.consumed = true
    ioNumberDataPackets.pointee = state.pointee.byteCount / 2
    ioData.pointee.mNumberBuffers = 1
    ioData.pointee.mBuffers.mNumberChannels = 1
    ioData.pointee.mBuffers.mDataByteSize = state.pointee.byteCount
    ioData.pointee.mBuffers.mData = UnsafeMutableRawPointer(mutating: state.pointee.ptr)
    return noErr
}

/// 16 kHz 单声道 PCM16 → 实时 32 kbps Opus 分组帧（每包 20 ms / 320 样本，最多 5 包一组，与 server/src/opus.ts 对齐）
/// 初始化或编码失败时返回 nil，由 CloudSpeechSession 自动回退原样 PCM16，不影响可用性。
@MainActor
final class SpeechOpusRealtimeEncoder {
    private static let blockBytes = SpeechOpusPacketFramer.samplesPerPacket * 2 // 640 bytes = 20 ms

    let initialSkip: Int
    private let converter: AudioConverterRef
    private let maxPacketSize: Int
    private var framer: SpeechOpusPacketFramer
    private var pcmRemainder = Data()
    private var outScratch: [UInt8]

    init?() {
        var inDesc = AudioStreamBasicDescription(
            mSampleRate: 16_000,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: 2,
            mFramesPerPacket: 1,
            mBytesPerFrame: 2,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 16,
            mReserved: 0
        )
        var outDesc = AudioStreamBasicDescription(
            mSampleRate: 16_000,
            mFormatID: kAudioFormatOpus,
            mFormatFlags: 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: UInt32(SpeechOpusPacketFramer.samplesPerPacket),
            mBytesPerFrame: 0,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 0,
            mReserved: 0
        )
        var conv: AudioConverterRef?
        guard AudioConverterNew(&inDesc, &outDesc, &conv) == noErr, let conv else {
            return nil
        }

        // 目标码率 32 kbps（与 Web streamOpus 一致，带宽降约 8 倍）
        var bitrate: UInt32 = 32_000
        _ = AudioConverterSetProperty(conv, kAudioConverterEncodeBitRate, UInt32(MemoryLayout<UInt32>.size), &bitrate)

        var maxSize: UInt32 = 1275
        var maxSizeLen = UInt32(MemoryLayout<UInt32>.size)
        if AudioConverterGetProperty(conv, kAudioConverterPropertyMaximumOutputPacketSize, &maxSizeLen, &maxSize) != noErr || maxSize == 0 {
            maxSize = 1275
        }

        var prime = AudioConverterPrimeInfo(leadingFrames: 0, trailingFrames: 0)
        var primeLen = UInt32(MemoryLayout<AudioConverterPrimeInfo>.size)
        guard AudioConverterGetProperty(conv, kAudioConverterPrimeInfo, &primeLen, &prime) == noErr,
              prime.leadingFrames <= UInt32(SpeechOpusPacketFramer.samplesPerPacket) else {
            AudioConverterDispose(conv)
            return nil
        }

        self.converter = conv
        self.initialSkip = Int(prime.leadingFrames)
        self.maxPacketSize = max(1275, Int(maxSize))
        self.framer = SpeechOpusPacketFramer(initialSkip: Int(prime.leadingFrames))
        self.outScratch = [UInt8](repeating: 0, count: self.maxPacketSize)
    }

    deinit {
        AudioConverterDispose(converter)
    }

    func encode(pcm16: Data) -> [Data]? {
        let usableBytes = pcm16.count - (pcm16.count % 2)
        guard usableBytes > 0 else { return [] }
        framer.addInputSamples(usableBytes / 2)
        pcmRemainder.append(pcm16.prefix(usableBytes))

        var outFrames: [Data] = []
        while pcmRemainder.count >= Self.blockBytes {
            let block = Data(pcmRemainder.prefix(Self.blockBytes))
            pcmRemainder = pcmRemainder.count > Self.blockBytes ? Data(pcmRemainder.dropFirst(Self.blockBytes)) : Data()
            guard let packet = encodeOneBlock(block) else { return nil }
            if !packet.isEmpty, let frame = framer.appendPacket(packet) {
                outFrames.append(frame)
            }
        }
        return outFrames
    }

    func flushSentence() -> [Data]? {
        var outFrames: [Data] = []

        if !pcmRemainder.isEmpty {
            var padded = pcmRemainder
            padded.append(Data(count: Self.blockBytes - pcmRemainder.count))
            pcmRemainder = Data()
            guard let packet = encodeOneBlock(padded) else { return nil }
            if !packet.isEmpty, let frame = framer.appendPacket(packet) {
                outFrames.append(frame)
            }
        }

        // 补静音块把编码器内部预读样本刷出来（至多 4 块 = 80 ms）
        let silentBlock = Data(count: Self.blockBytes)
        var guardLoops = 0
        while framer.sentSamples < framer.inputSamples && guardLoops < 4 {
            guardLoops += 1
            guard let packet = encodeOneBlock(silentBlock) else { return nil }
            if !packet.isEmpty, let frame = framer.appendPacket(packet) {
                outFrames.append(frame)
            }
            if let flushed = framer.flush() {
                outFrames.append(flushed)
            }
        }
        if let flushed = framer.flush() {
            outFrames.append(flushed)
        }

        _ = AudioConverterReset(converter)
        framer.reset()
        pcmRemainder = Data()
        return outFrames
    }

    private func encodeOneBlock(_ block: Data) -> Data? {
        return block.withUnsafeBytes { inRaw -> Data? in
            var inputState = OpusInputSlice(
                ptr: inRaw.baseAddress,
                byteCount: UInt32(block.count),
                consumed: false
            )
            var outPacketCount: UInt32 = 1
            var packetDesc = AudioStreamPacketDescription()
            let status: OSStatus = outScratch.withUnsafeMutableBytes { outRaw in
                var outBufList = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(
                        mNumberChannels: 1,
                        mDataByteSize: UInt32(outRaw.count),
                        mData: outRaw.baseAddress
                    )
                )
                return AudioConverterFillComplexBuffer(
                    converter,
                    opusConverterInputProc,
                    &inputState,
                    &outPacketCount,
                    &outBufList,
                    &packetDesc
                )
            }
            guard status == noErr || status == opusNoMoreDataStatus else { return nil }
            guard outPacketCount == 1, packetDesc.mDataByteSize > 0 else { return Data() }
            let start = Int(packetDesc.mStartOffset)
            let len = Int(packetDesc.mDataByteSize)
            guard start >= 0, start + len <= outScratch.count else { return nil }
            return Data(outScratch[start..<(start + len)])
        }
    }
}

