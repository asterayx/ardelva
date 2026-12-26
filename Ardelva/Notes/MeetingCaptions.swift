import Foundation

/// 会议实时字幕：直接旁听 TrackWriter 的 16 kHz 音频，在内存中直连云端实时/整段识别（CloudSpeechSession）。
/// 不再启动隐藏的 WKWebView，无 base64 往返开销，锁屏也不受 WebKit 挂起影响。
/// 录音落盘、上传和正式转写依然由 MeetingRecorder 独立完成，不依赖字幕状态。
@MainActor
final class MeetingCaptions {
    private var session: CloudSpeechSession?
    /// 定稿的黑字、还在说的灰字
    private let onText: @MainActor (_ text: String, _ live: String) -> Void
    private let onError: @MainActor (String) -> Void
    private nonisolated let buffer = CaptionBuffer()

    init(onText: @escaping @MainActor (_ text: String, _ live: String) -> Void, onError: @escaping @MainActor (String) -> Void = { _ in }) {
        self.onText = onText
        self.onError = onError
    }

    func start() {
        stop()
        buffer.reset()
        let s = CloudSpeechSession(config: .init(
            serviceID: nil,
            liveStream: true,
            continuous: true,
            maxCommittedChars: 120,
            hangoverMs: 500
        ))
        s.onUpdate = { [weak self] committed, live in
            self?.onText(committed, live)
        }
        s.onError = { [weak self] message in
            self?.onError(message)
        }
        guard s.start() else { return }
        session = s
        drain()
    }

    func stop() {
        buffer.stop()
        session?.cancel()
        session = nil
        onText("", "")
    }

    nonisolated func push(_ frame: [Float]) {
        if buffer.append(frame) {
            DispatchQueue.main.async { [weak self] in self?.drain() }
        }
    }

    private func drain() {
        guard let session else { return }
        while let data = buffer.next() {
            session.feedPCM16(data)
        }
    }
}

/// 每 100 ms 合并一次（16 kHz 单声道 PCM16 = 3200 字节），最多缓存约 2 秒，避免频繁跨线程调度。
private final class CaptionBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var pending = Data()
    private var scheduled = false
    private var stopped = false
    private let batchBytes = 3200

    func reset() {
        lock.withLock {
            stopped = false
            scheduled = false
            pending.removeAll(keepingCapacity: true)
        }
    }

    func append(_ frame: [Float]) -> Bool {
        let data = SpeechWavEncoder.pcm16Data(from: frame)
        guard !data.isEmpty else { return false }
        return lock.withLock {
            guard !stopped else { return false }
            pending.append(data)
            if pending.count > batchBytes * 20 {
                pending.removeFirst(pending.count - batchBytes * 20)
            }
            guard !scheduled, pending.count >= batchBytes else { return false }
            scheduled = true
            return true
        }
    }

    func next() -> Data? {
        lock.withLock {
            guard !stopped, !pending.isEmpty else {
                scheduled = false
                return nil
            }
            defer {
                pending.removeAll(keepingCapacity: true)
                scheduled = false
            }
            return pending
        }
    }

    func stop() {
        lock.withLock {
            stopped = true
            scheduled = false
            pending.removeAll(keepingCapacity: false)
        }
    }
}
