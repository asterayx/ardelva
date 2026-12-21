import Foundation

/// 字幕只旁听 TrackWriter 的 16 kHz 音频。录音落盘、上传和正式转写不等待网页或网络。
/// 识别和灵感听写是同一份网页代码（web/lib/meetingCaptions.ts → dictationSession.ts）：有实时识别用它，没有就整段识别出灰字。
@MainActor
final class MeetingCaptions {
    private var page: SpeechPage?
    /// 定稿的黑字、还在说的灰字
    private let onText: @MainActor (_ text: String, _ live: String) -> Void
    private let onError: @MainActor (String) -> Void
    private var text = ""
    private var live = ""
    private nonisolated let buffer = CaptionBuffer()

    init(onText: @escaping @MainActor (_ text: String, _ live: String) -> Void, onError: @escaping @MainActor (String) -> Void = { _ in }) {
        self.onText = onText
        self.onError = onError
    }

    func start() {
        let page = SpeechPage(.captions)
        self.page = page
        page.onEvent = { [weak self] type, text in
            if type == "ready" { self?.drain() }
            guard let self else { return }
            switch type {
            case "caption": self.text = text; self.onText(self.text, self.live)
            case "captionLive": self.live = text; self.onText(self.text, self.live)
            // 识别出错（同一个错一次只报一次），字幕接着试
            case "captionError": self.onError(text)
            case "error": self.stop(); self.onText("", ""); self.onError(text)
            default: break
            }
        }
    }

    func stop() {
        buffer.stop()
        page?.cancel()
        page = nil
    }

    nonisolated func push(_ frame: [Float]) {
        if buffer.append(frame) {
            DispatchQueue.main.async { [weak self] in self?.drain() }
        }
    }

    private func drain() {
        guard let page, let data = buffer.next() else { return }
        page.feed(data) { [weak self] in self?.drain() }
    }
}

/// 每 100 ms 合并一次。锁屏或 WebKit 挂起时最多缓存两秒字幕音频，只允许一次在途调用。
private final class CaptionBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var pending = Data()
    // 内置页面启动期间也积攒开头的声音，由 ready 触发第一次发送。
    private var busy = true
    private var stopped = false
    private let batchBytes = 3200

    func append(_ frame: [Float]) -> Bool {
        let pcm = frame.map { Int16(max(-1, min(1, $0)) * 32767).littleEndian }
        return lock.withLock {
            guard !stopped else { return false }
            pcm.withUnsafeBytes { pending.append(contentsOf: $0) }
            if pending.count > batchBytes * 20 { pending.removeFirst(pending.count - batchBytes * 20) }
            guard !busy, pending.count >= batchBytes else { return false }
            busy = true
            return true
        }
    }

    func next() -> Data? {
        lock.withLock {
            guard !stopped, pending.count >= batchBytes else { busy = false; return nil }
            defer { pending = Data() }
            return pending
        }
    }

    func stop() {
        lock.withLock {
            stopped = true
            pending = Data()
        }
    }
}
