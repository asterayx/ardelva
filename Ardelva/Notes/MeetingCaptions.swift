import Foundation

/// 会议的实时字幕（iPhone / iPad 自己录音时；设置里打开才有，默认关）：录音的同时把说话的部分送给实时识别
/// （WebSocket /api/speech/stream，和听写同一个接口，见 server/PROTOCOL.md），显示最近说的一两句。
/// 只是给人看的：转写稿照旧以逐段识别为准。规则和网页一样（server/web/lib/meetingCaptions.ts）：
/// 只送说话的部分（开始说话时补上前面 0.3 秒），一句说完发 commit，识别服务按句覆盖（partial）；
/// 断了隔 3 秒重连，连续失败 5 次不再试；识别服务没有实时接口时安静地关掉。
/// 说话检测用录音切段的 SpeechCutter（TrackWriter 每 20 ms 一帧交过来，在写入队列上调用 push）。
final class MeetingCaptions: @unchecked Sendable {
    private let onText: @MainActor (String) -> Void
    private let lock = NSLock()
    // 以下在 lock 里访问
    private var task: URLSessionWebSocketTask?
    private var stopped = false
    private var commits = 0
    private var preRoll: [Data] = []

    // 以下只在主线程访问
    private var sentences: [Int: String] = [:]
    private var base = 0
    private var retries = 0

    private static let preRollFrames = 15
    private static let show = 2
    private static let maxRetries = 5

    init(onText: @escaping @MainActor (String) -> Void) {
        self.onText = onText
    }

    @MainActor func start() { connect() }

    func stop() {
        let t: URLSessionWebSocketTask? = lock.withLock {
            stopped = true
            defer { task = nil }
            return task
        }
        t?.send(.string(#"{"type":"end"}"#)) { _ in }
        t?.cancel(with: .normalClosure, reason: nil)
    }

    /// 一帧声音（16 kHz 单声道，-1…1）和说话检测的结果（写入队列上调用）
    func push(_ frame: [Float], _ step: SpeechCutter.Step) {
        var pcm = Data(count: frame.count * 2)
        pcm.withUnsafeMutableBytes { raw in
            let p = raw.bindMemory(to: Int16.self)
            for (i, v) in frame.enumerated() { p[i] = Int16(max(-1, min(1, v)) * 32767).littleEndian }
        }
        var send: [URLSessionWebSocketTask.Message] = []
        let t: URLSessionWebSocketTask? = lock.withLock {
            if step.started {
                send = preRoll.map { .data($0) }
                preRoll = []
            }
            if step.speaking || step.ended {
                send.append(.data(pcm))
                if step.ended { send.append(.string(#"{"type":"commit"}"#)); commits += 1 }
            } else {
                preRoll.append(pcm)
                if preRoll.count > Self.preRollFrames { preRoll.removeFirst() }
            }
            return task
        }
        guard let t else { return }
        for m in send { t.send(m) { _ in } }
    }

    @MainActor private func connect() {
        guard lock.withLock({ !stopped }), let api = CloudBridge.api, let req = try? api.webSocketRequest("/speech/stream") else { return }
        base = (sentences.keys.max() ?? -1) + 1
        let t = URLSession.shared.webSocketTask(with: req)
        lock.withLock { task = t; commits = 0 }
        t.resume()
        t.send(.string(#"{"type":"hello","partial":true}"#)) { _ in }
        receive(t)
    }

    private func receive(_ t: URLSessionWebSocketTask) {
        t.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.lock.withLock({ self.task === t }) else { return }
                switch result {
                case .success(.string(let text)):
                    self.handle(text)
                    self.receive(t)
                case .success:
                    self.receive(t)
                case .failure:
                    self.lock.withLock { self.task = nil }
                    self.retries += 1
                    guard self.retries <= Self.maxRetries else { return }
                    try? await Task.sleep(for: .seconds(3))
                    self.connect()
                }
            }
        }
    }

    @MainActor private func handle(_ text: String) {
        guard let d = text.data(using: .utf8), let m = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return }
        switch m["type"] as? String {
        case "ready":
            retries = 0
        case "partial":
            set(base + ((m["sentence"] as? NSNumber)?.intValue ?? 0), m["text"] as? String ?? "")
        case "delta":
            // 旧服务器只发追加的文字：接在当前这句后面
            let i = base + lock.withLock { commits }
            set(i, (sentences[i] ?? "") + (m["text"] as? String ?? ""))
        case "unavailable":
            stop()
            onText("")
        default:
            break
        }
    }

    @MainActor private func set(_ i: Int, _ text: String) {
        sentences[i] = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let keys = sentences.keys.sorted()
        for k in keys.dropLast(8) { sentences[k] = nil }
        onText(keys.suffix(Self.show).compactMap { sentences[$0] }.filter { !$0.isEmpty }.joined(separator: " "))
    }
}
