import AVFoundation

// 听写的麦克风：App 内置的编辑器网页拿不到麦克风（ardelva-embed:// 不算安全的地址），由这里录音，
// 转成 16 kHz 单声道 PCM16 后（base64，约每 0.1 秒一块）交给网页。切句、灰字回显、识别、插入都在网页里（server/web/lib/dictationSession.ts）。
@MainActor
final class DictationMic {
    static let shared = DictationMic()

    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private var engine: AVAudioEngine?
    private var observers: [NSObjectProtocol] = []
    private var onRawPcm: ((Data) -> Void)?
    /// 被打断（来电等）或者出错停了：通知调用方
    private var onEnd: ((String?) -> Void)?
    /// 每次 start / stop 加一：start 等权限、等录音会话时用户已经停了（或又开了一次），就不再接着开
    private var generation = 0

    var running: Bool { engine != nil }

    /// onPcm 在主线程调用，参数是 base64 的 PCM16（供内置编辑器网页桥接）；onEnd：被打断停了的原因
    func start(onPcm: @escaping (String) -> Void, onEnd: @escaping (String?) -> Void) async throws {
        try await startRaw(onPcm: { data in onPcm(data.base64EncodedString()) }, onEnd: onEnd)
    }

    /// 原生直连版本：直接交付 16 kHz 单声道 PCM16 字节，免去 base64 往返编解码
    func startRaw(onPcm: @escaping (Data) -> Void, onEnd: @escaping (String?) -> Void) async throws {
        stop()
        let gen = generation
        if MeetingRecorder.shared.state == .recording || MeetingRecorder.shared.state == .interrupted {
            throw Failure(message: String(localized: "正在录会议，先结束会议录音再听写"))
        }
        guard await AVAudioApplication.requestRecordPermission() else {
            throw Failure(message: String(localized: "没有麦克风权限：请在「设置 > Ardelva」里允许使用麦克风"))
        }
        guard gen == generation else { throw CancellationError() }
        try await AudioSessionQueue.activate()
        guard gen == generation else { AudioSessionQueue.deactivate(); throw CancellationError() }

        self.onRawPcm = onPcm
        self.onEnd = onEnd
        let engine: AVAudioEngine
        do {
            engine = try await buildEngine(gen: gen, onPcm: onPcm)
        } catch {
            if gen == generation {
                self.onRawPcm = nil
                self.onEnd = nil
                AudioSessionQueue.deactivate()
            }
            if error is CancellationError { throw error }
            throw Failure(message: String(localized: "无法打开麦克风"))
        }
        installObservers(for: engine, gen: gen)
    }

    private func buildEngine(gen: Int, onPcm: @escaping (Data) -> Void) async throws -> AVAudioEngine {
        // 建录音引擎、第一次取麦克风要加载音频组件，在主线程上会卡一两秒：放到录音会话的队列上做
        let box = try await AudioSessionQueue.perform { () throws -> EngineBox in
            let engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0,
                  let converter = SpeechPcmConverter(from: format) else { throw Failure(message: "") }
            converter.tap(input, format: format) { data in
                DispatchQueue.main.async { onPcm(data) }
            }
            do {
                engine.prepare()
                try engine.start()
            } catch {
                input.removeTap(onBus: 0)
                throw error
            }
            return EngineBox(engine: engine)
        }
        let engine = box.engine
        guard gen == generation else {
            AudioSessionQueue.later { engine.inputNode.removeTap(onBus: 0); engine.stop() }
            throw CancellationError()
        }
        self.engine = engine
        return engine
    }

    private func installObservers(for engine: AVAudioEngine, gen: Int) {
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            let type = (n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init)
            guard type == .began else { return }
            Task { @MainActor in self?.end(String(localized: "听写被打断了")) }
        })
        // 听写中途插拔耳机或切换蓝牙路由时，硬件输入格式会变：重建引擎和重采样器，避免静音或停摆
        observers.append(NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            Task { @MainActor in await self?.restartAfterRouteChange(gen: gen) }
        })
    }

    private func restartAfterRouteChange(gen: Int) async {
        guard gen == generation, let onRawPcm, let old = engine else { return }
        self.engine = nil
        AudioSessionQueue.later { old.inputNode.removeTap(onBus: 0); old.stop() }
        do {
            let rebuilt = try await buildEngine(gen: gen, onPcm: onRawPcm)
            installObservers(for: rebuilt, gen: gen)
        } catch is CancellationError {
            return
        } catch {
            if gen == generation { end(String(localized: "听写被打断了")) }
        }
    }

    func stop() {
        generation += 1
        guard let engine else {
            onRawPcm = nil
            onEnd = nil
            observers.forEach { NotificationCenter.default.removeObserver($0) }
            observers = []
            return
        }
        AudioSessionQueue.later { engine.inputNode.removeTap(onBus: 0); engine.stop() }
        self.engine = nil
        onRawPcm = nil
        onEnd = nil
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        // 会议录音在用就别关
        if MeetingRecorder.shared.state == .idle || MeetingRecorder.shared.state == .helper {
            AudioSessionQueue.deactivate()
        }
    }

    private func end(_ reason: String?) {
        let cb = onEnd
        stop()
        cb?(reason)
    }
}

/// 听写的实时识别：内置网页（ardelva-embed://）连不了服务器，由这里转发 WebSocket /api/speech/stream。
/// 只开、发、收、关；协议和切句、灰字都在网页里（server/web/embed/nativeSpeech.ts 的 nativeStream、lib/dictationSession.ts）
@MainActor
final class SpeechSocketRelay {
    private final class Delegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
        weak var owner: SpeechSocketRelay?
        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
            Task { @MainActor [weak owner = self.owner] in owner?.handleOpen(webSocketTask) }
        }
        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
            Task { @MainActor [weak owner = self.owner] in owner?.handleClose(webSocketTask) }
        }
        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            guard let ws = task as? URLSessionWebSocketTask, error != nil else { return }
            Task { @MainActor [weak owner = self.owner] in owner?.handleClose(ws) }
        }
    }

    /// id → 连接（一般同时只有一个）
    private var tasks: [Int: URLSessionWebSocketTask] = [:]
    private var session: URLSession?
    private func activeSession() -> URLSession {
        if let session { return session }
        let delegate = Delegate()
        delegate.owner = self
        let created = URLSession(configuration: .default, delegate: delegate, delegateQueue: nil)
        session = created
        return created
    }
    #if DEBUG
    /// 开始连接的时间（日志里看实时识别多久答应、多久出第一批字）
    private var openedAt: [Int: Date] = [:]
    private func since(_ id: Int) -> String {
        guard let t = openedAt[id] else { return "" }
        return String(format: "%.1f 秒 ", Date().timeIntervalSince(t))
    }
    /// 上次发文字消息之后送了多少声音（字节；16 kHz 单声道 PCM16 一秒 32000 字节）
    private var audioBytes: [Int: Int] = [:]
    #endif
    /// 通知网页：(id, open / message / close, 文字)
    var onEvent: ((Int, String, String?) -> Void)?

    func open(_ id: Int, serviceID: UUID?) {
        let path = "/speech/stream" + (serviceID.map { "?serviceId=" + $0.uuidString } ?? "")
        guard let api = CloudBridge.api, let req = try? api.webSocketRequest(path) else {
            onEvent?(id, "close", nil)
            return
        }
        let task = activeSession().webSocketTask(with: req)
        tasks[id] = task
        #if DEBUG
        openedAt[id] = Date()
        #endif
        task.resume()
        receive(id, task)
    }

    private func handleOpen(_ task: URLSessionWebSocketTask) {
        guard let id = tasks.first(where: { $0.value === task })?.key else { return }
        onEvent?(id, "open", nil)
    }

    private func handleClose(_ task: URLSessionWebSocketTask) {
        guard let id = tasks.first(where: { $0.value === task })?.key else { return }
        tasks[id] = nil
        #if DEBUG
        audioBytes[id] = nil
        openedAt[id] = nil
        #endif
        onEvent?(id, "close", nil)
    }

    private func receive(_ id: Int, _ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.tasks[id] === task else { return }
                switch result {
                case .success(.string(let text)):
                    #if DEBUG
                    print("[Ardelva 实时识别] \(self.since(id))收到 \(text.prefix(120))")
                    #endif
                    self.onEvent?(id, "message", text)
                    self.receive(id, task)
                case .success:
                    self.receive(id, task)
                case .failure(let error):
                    #if DEBUG
                    // 服务器说完（done / unavailable）后会关掉连接：挂着的 receive 也是以失败结束（错误 57 Socket is not connected），
                    // 这时 closeCode 有值，是正常结束；没有 closeCode 才是真的断了
                    if task.closeCode != .invalid {
                        print("[Ardelva 实时识别] \(self.since(id))服务器关了连接（代码 \(task.closeCode.rawValue)）")
                    } else {
                        print("[Ardelva 实时识别] \(self.since(id))连接断了：\(error.localizedDescription)")
                    }
                    #endif
                    self.handleClose(task)
                }
            }
        }
    }

    func send(_ id: Int, text: String?, base64: String?) {
        guard let task = tasks[id] else { return }
        let message: URLSessionWebSocketTask.Message
        if let base64, let d = Data(base64Encoded: base64) { message = .data(d) }
        else if let text { message = .string(text) }
        else { return }
        #if DEBUG
        // 声音只记数，发 commit（一句说完）/ end 时打一行，看说话检测分句对不对
        if case .data(let d) = message {
            audioBytes[id, default: 0] += d.count
        } else if let text {
            let sec = Double(audioBytes[id] ?? 0) / 32000
            audioBytes[id] = 0
            print("[Ardelva 实时识别] \(since(id))发出 \(text.prefix(120))（之前送了 \(String(format: "%.1f", sec)) 秒声音）")
        }
        #endif
        task.send(message) { [weak self] error in
            guard let error else { return }
            Task { @MainActor [weak self] in
                guard let self, self.tasks[id] === task else { return }
                #if DEBUG
                print("[Ardelva 实时识别] \(self.since(id))发送失败：\(error.localizedDescription)")
                #endif
                task.cancel(with: .abnormalClosure, reason: nil)
                self.handleClose(task)
            }
        }
    }

    func close(_ id: Int) {
        #if DEBUG
        audioBytes[id] = nil
        openedAt[id] = nil
        #endif
        tasks.removeValue(forKey: id)?.cancel(with: .normalClosure, reason: nil)
    }

    func closeAll() {
        for t in tasks.values { t.cancel(with: .normalClosure, reason: nil) }
        tasks = [:]
        session?.invalidateAndCancel()
        session = nil
    }
}

/// 打开、关闭录音会话（AVAudioSession）会卡住线程，系统提示不要在主线程上做：放到一个队列上按顺序执行。
/// 听写和会议录音共用，先后顺序不会乱（例如刚关掉又马上打开）
enum AudioSessionQueue {
    private static let queue = DispatchQueue(label: "ardelva.audio-session", qos: .userInitiated)

    static func activate() async throws {
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            queue.async {
                do {
                    let s = AVAudioSession.sharedInstance()
                    try s.setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .allowBluetooth, .defaultToSpeaker])
                    try s.setActive(true)
                    c.resume()
                } catch {
                    c.resume(throwing: error)
                }
            }
        }
    }

    /// 在这个队列上做一件事，等它做完
    static func perform<T>(_ work: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<T, Error>) in
            queue.async {
                do { c.resume(returning: try work()) } catch { c.resume(throwing: error) }
            }
        }
    }

    /// 在这个队列上做一件事，不等
    static func later(_ work: @escaping () -> Void) {
        queue.async(execute: work)
    }

    static func deactivate() {
        queue.async {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }
}

/// 录音引擎从录音会话的队列交回主线程
private struct EngineBox: @unchecked Sendable { let engine: AVAudioEngine }

/// 麦克风的格式 → 16 kHz 单声道 PCM16（在录音线程上调用）
final class SpeechPcmConverter: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let out: AVAudioFormat

    init?(from format: AVAudioFormat) {
        guard let out = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
              let c = AVAudioConverter(from: format, to: out) else { return nil }
        converter = c
        self.out = out
    }

    /// 在这里装 tap：回调在录音线程上，不能继承调用方（主线程）的隔离
    func tap(_ input: AVAudioInputNode, format: AVAudioFormat, deliver: @escaping @Sendable (Data) -> Void) {
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { [self] buffer, _ in
            guard let data = convert(buffer), !data.isEmpty else { return }
            deliver(data)
        }
    }

    func convert(_ buffer: AVAudioPCMBuffer) -> Data? {
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * out.sampleRate / buffer.format.sampleRate) + 32
        guard let dst = AVAudioPCMBuffer(pcmFormat: out, frameCapacity: capacity) else { return nil }
        var fed = false
        var error: NSError?
        let status = converter.convert(to: dst, error: &error) { _, outStatus in
            if fed { outStatus.pointee = .noDataNow; return nil }
            fed = true
            outStatus.pointee = .haveData
            return buffer
        }
        guard status != .error, let ch = dst.int16ChannelData, dst.frameLength > 0 else { return nil }
        return Data(bytes: ch[0], count: Int(dst.frameLength) * MemoryLayout<Int16>.size)
    }
}

/// 内置网页的听写（网页切句、识别、插入，App 只开关麦克风、转发实时识别的连接）：笔记、组织文档和聊天共用
@MainActor
final class EmbedDictation {
    private let relay = SpeechSocketRelay()
    private let serviceID: UUID?
    private static weak var owner: EmbedDictation?
    private var generation = 0

    init(serviceID: UUID? = nil) { self.serviceID = serviceID }

    private func releaseMic() {
        guard Self.owner === self else { return }
        generation += 1
        Self.owner = nil
        DictationMic.shared.stop()
    }

    func forwardSpeech(_ body: [String: Any], page: EmbedPage) -> Bool {
        guard let id = body["id"] as? Int, let path = body["path"] as? String,
              path == "/speech/transcribe" || path == "/speech/tidy" else { return false }
        let query = path == "/speech/transcribe" ? (serviceID.map { "?serviceId=" + $0.uuidString } ?? "") : ""
        let text = body["body"] as? String, b64 = body["base64"] as? String, type = body["contentType"] as? String
        let speechContext = body["speechContext"] as? String
        let headers = speechContext.map { ["x-speech-context": $0] } ?? [:]
        Task { [weak page] in
            var sendB64 = b64
            var sendType = type
            // iOS 17–18 WKWebView 缺少 WebCodecs AudioEncoder，内置编辑器会送出未压缩 WAV；
            // 在原生层后台转成 32 kbps M4A（体积缩小约 8 倍），编码失败自动回退原 WAV
            if path == "/speech/transcribe",
               type?.lowercased().hasPrefix("audio/wav") == true,
               let rawB64 = b64 {
                if let transcoded = await Task.detached(priority: .userInitiated, operation: { () -> String? in
                    guard let wav = Data(base64Encoded: rawB64),
                          let parsed = SpeechWavEncoder.extractPCM16(fromWav: wav),
                          parsed.channels == 1,
                          let m4a = SpeechAudioCompressor.encodeM4A(pcm16: parsed.pcm, sampleRate: Double(parsed.sampleRate)),
                          !m4a.isEmpty,
                          m4a.count < wav.count else { return nil }
                    return m4a.base64EncodedString()
                }).value {
                    sendB64 = transcoded
                    sendType = "audio/mp4"
                }
            }
            let r = await CloudBridge.send(method: "POST", path: path + query, body: text, base64: sendB64, contentType: sendType,
                                           headers: headers,
                                           offline: String(localized: "听写要用云端的语音识别，连接云端后才能使用"))
            page?.call("apiReply", id, r.status, r.body)
        }
        return true
    }

    /// 网页发来的听写消息：mic（开 / 关麦克风，PCM 一块块交回网页）、speechOpen / speechSend / speechClose（转发 WebSocket）。
    /// 不是听写的消息返回 false
    func handle(_ type: String, _ body: [String: Any], page: EmbedPage) -> Bool {
        switch type {
        case "speechOpen":
            // 听写的实时识别：App 转发 WebSocket（网页连不了服务器）
            guard let id = body["id"] as? Int else { return true }
            relay.onEvent = { [weak page] id, type, data in page?.call("speechSocket", id, type, data.map { $0 as Any } ?? NSNull()) }
            relay.open(id, serviceID: serviceID)
        case "speechSend":
            guard let id = body["id"] as? Int else { return true }
            relay.send(id, text: body["text"] as? String, base64: body["b64"] as? String)
        case "speechClose":
            guard let id = body["id"] as? Int else { return true }
            relay.close(id)
        case "mic":
            if body["on"] as? Bool == true {
                guard Self.owner == nil else {
                    page.call("micError", String(localized: "无法打开麦克风"))
                    return true
                }
                Self.owner = self
                generation += 1
                let gen = generation
                Task { [weak self, weak page] in
                    guard let self, generation == gen else { return }
                    do {
                        try await DictationMic.shared.start(
                            onPcm: { [weak self] data in
                                if self?.generation == gen { page?.call("pcm", data) }
                            },
                            onEnd: { [weak self] reason in
                                guard let self, self.generation == gen else { return }
                                self.releaseMic()
                                page?.call("micEnded", reason.map { $0 as Any } ?? NSNull())
                            })
                        guard generation == gen else { return }
                        if page == nil { releaseMic(); return }
                        page?.call("micStarted")
                    } catch {
                        guard generation == gen else { return }
                        releaseMic()
                        page?.call("micError", error.localizedDescription)
                    }
                }
            } else {
                releaseMic()
            }
        default:
            return false
        }
        return true
    }

    /// 离开页面：关麦克风、断开转发的连接
    func stop() {
        releaseMic()
        relay.closeAll()
    }
}
