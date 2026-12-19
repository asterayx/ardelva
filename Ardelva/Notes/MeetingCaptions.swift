import Foundation

/// 字幕只旁听 TrackWriter 的 16 kHz 音频。录音落盘、上传和正式转写不等待网页或网络。
@MainActor
final class MeetingCaptions {
    private var page: SpeechPage?
    private let onText: @MainActor (String) -> Void
    private nonisolated let buffer = CaptionBuffer()

    init(onText: @escaping @MainActor (String) -> Void) { self.onText = onText }

    func start() {
        let page = SpeechPage(.captions)
        self.page = page
        page.onEvent = { [weak self] type, text in
            if type == "ready" { self?.drain() }
            if type == "caption" { self?.onText(text) }
            if type == "error" { self?.stop() }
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
