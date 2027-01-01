import AVFoundation
import Foundation

// 一路声音（Mac 录音助手：「我」= 麦克风，「对方」= 系统声音；iPhone / iPad 的会议录音也用它，一路「现场」）：转成 16 kHz 单声道，在停顿处切段（15～30 秒，见 SpeechCutter），
// 每段写成一个 m4a（AAC 32 kbps），写完一段交给上传队列。声音从音频线程送进来，在这里马上拷成单声道样本，编码放到自己的串行队列里做。

final class TrackWriter: @unchecked Sendable {
    struct Segment {
        var url: URL
        var seq: Int
        /// 这一段第一个样本到达的时间
        var at: Date
        var duration: TimeInterval
        /// 这一段的最大音量（0–1）
        var peak: Float
    }

    let track: String
    static let sampleRate: Double = 16_000
    /// 切段时看音量的一帧（20 ms）
    private static let frameSamples = 320

    private let queue: DispatchQueue
    private let directory: URL
    private let onSegment: (Segment) -> Void
    /// 每 20 ms 一帧（16 kHz 单声道）和这一帧的说话检测结果（在写入队列上调用）：会议的实时字幕用
    private let onFrame: (([Float], SpeechCutter.Step) -> Void)?
    private let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: TrackWriter.sampleRate, channels: 1, interleaved: false)!

    // 只在 queue 上访问
    private var converter: AVAudioConverter?
    private var sourceRate: Double = 0
    private var file: AVAudioFile?
    private var fileURL: URL?
    private var segmentAt = Date()
    private var segmentFrames: AVAudioFrameCount = 0
    private var segmentPeak: Float = 0
    private var seq = 0
    private var finished = false
    private var cutter = SpeechCutter()
    /// 还没凑满一帧的样本（凑满了才判断要不要切、写进文件）和第一个样本到达的时间
    private var pending: [Float] = []
    private var pendingAt = Date()

    // 音量（给界面用）和有没有收到过非零的声音（系统声音权限检查）
    private let lock = NSLock()
    private var _level: Float = 0
    private var _heardAnything = false
    var level: Float { lock.withLock { _level } }
    var heardAnything: Bool { lock.withLock { _heardAnything } }

    init(track: String, directory: URL, onFrame: (([Float], SpeechCutter.Step) -> Void)? = nil, onSegment: @escaping (Segment) -> Void) {
        self.track = track
        self.directory = directory
        self.onFrame = onFrame
        self.onSegment = onSegment
        queue = DispatchQueue(label: "ardelva.recorder.writer.\(track)", qos: .userInitiated)
    }

    /// 送进一块声音（任何线程）。`firstChannelOnly`：麦克风开了回声消除时只用第一个声道（处理过的人声）
    func append(_ buffer: AVAudioPCMBuffer, firstChannelOnly: Bool = false) {
        guard let mono = Self.downmix(buffer, firstChannelOnly: firstChannelOnly) else { return }
        let rate = buffer.format.sampleRate
        var sum: Float = 0, peak: Float = 0, nonZero = false
        for v in mono {
            sum += v * v
            let a = abs(v)
            if a > peak { peak = a }
            if v != 0 { nonZero = true }
        }
        let rms = mono.isEmpty ? 0 : (sum / Float(mono.count)).squareRoot()
        lock.withLock {
            _level = min(1, rms * 6)
            if nonZero { _heardAnything = true }
        }
        let arrived = Date().addingTimeInterval(-Double(mono.count) / max(rate, 1))
        queue.async { [weak self] in self?.write(mono, rate: rate, peak: peak, arrived: arrived) }
    }

    /// 停止：把当前这一段收尾（同步等编码写完）
    func finish() {
        queue.sync {
            finished = true
            if !pending.isEmpty { writeFrame(pending) }
            pending = []
            closeSegment()
        }
        lock.withLock { _level = 0 }
    }

    // MARK: 内部（queue 上）

    private func write(_ mono: [Float], rate: Double, peak: Float, arrived: Date) {
        guard !finished, !mono.isEmpty else { return }
        if converter == nil || rate != sourceRate {
            guard let src = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
                  let c = AVAudioConverter(from: src, to: target) else { return }
            converter = c
            sourceRate = rate
        }
        guard let converter, let input = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: AVAudioFrameCount(mono.count)) else { return }
        input.frameLength = AVAudioFrameCount(mono.count)
        mono.withUnsafeBufferPointer { src in input.floatChannelData![0].update(from: src.baseAddress!, count: mono.count) }
        let capacity = AVAudioFrameCount(Double(mono.count) * Self.sampleRate / rate) + 64
        guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
        var given = false
        var error: NSError?
        _ = converter.convert(to: output, error: &error) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true
            status.pointee = .haveData
            return input
        }
        guard error == nil, output.frameLength > 0, let ch = output.floatChannelData else { return }

        if pending.isEmpty { pendingAt = arrived }
        pending.append(contentsOf: UnsafeBufferPointer(start: ch[0], count: Int(output.frameLength)))
        // 一帧一帧：看音量决定切不切，写进当前这一段
        var used = 0
        while pending.count - used >= Self.frameSamples {
            let frame = Array(pending[used..<(used + Self.frameSamples)])
            used += Self.frameSamples
            var sum: Float = 0
            for v in frame { sum += v * v }
            let step = cutter.push(Double((sum / Float(frame.count)).squareRoot()) * 32768)
            writeFrame(frame)
            onFrame?(frame, step)
            pendingAt = pendingAt.addingTimeInterval(Double(Self.frameSamples) / Self.sampleRate)
            if step.cut { closeSegment() }
        }
        pending.removeFirst(used)
    }

    private func writeFrame(_ frame: [Float]) {
        if file == nil { openSegment(at: pendingAt) }
        guard let file, let buf = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(frame.count)) else { return }
        buf.frameLength = AVAudioFrameCount(frame.count)
        frame.withUnsafeBufferPointer { buf.floatChannelData![0].update(from: $0.baseAddress!, count: frame.count) }
        do { try file.write(from: buf) } catch { closeSegment(); return }
        segmentFrames += buf.frameLength
        var peak: Float = 0
        for v in frame { peak = max(peak, abs(v)) }
        segmentPeak = max(segmentPeak, peak)
    }

    private func openSegment(at: Date) {
        let url = directory.appendingPathComponent("\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: Self.sampleRate, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32_000,
        ]
        file = try? AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        fileURL = file == nil ? nil : url
        segmentAt = at
        segmentFrames = 0
        segmentPeak = 0
    }

    private func closeSegment() {
        guard let url = fileURL else { return }
        // 释放 AVAudioFile 时写完文件头
        file = nil
        fileURL = nil
        let seg = Segment(url: url, seq: seq, at: segmentAt, duration: Double(segmentFrames) / Self.sampleRate, peak: segmentPeak)
        seq += 1
        onSegment(seg)
    }

    /// 拷成单声道 Float 样本（兼容 Float32 以及部分 USB / 虚拟声卡 / 蓝牙 HFP 的 Int16 / Int32 格式）
    private static func downmix(_ b: AVAudioPCMBuffer, firstChannelOnly: Bool) -> [Float]? {
        let n = Int(b.frameLength)
        let channels = Int(b.format.channelCount)
        guard n > 0, channels > 0 else { return nil }
        let use = firstChannelOnly ? 1 : min(channels, 2)
        var out = [Float](repeating: 0, count: n)
        if let data = b.floatChannelData {
            if b.format.isInterleaved {
                let p = data[0]
                for i in 0..<n {
                    var s: Float = 0
                    for c in 0..<use { s += p[i * channels + c] }
                    out[i] = s / Float(use)
                }
            } else {
                for c in 0..<use {
                    let p = data[c]
                    for i in 0..<n { out[i] += p[i] }
                }
                if use > 1 { for i in 0..<n { out[i] /= Float(use) } }
            }
            return out
        }
        if let data = b.int16ChannelData {
            let scale: Float = 1.0 / 32768.0
            if b.format.isInterleaved {
                let p = data[0]
                for i in 0..<n {
                    var s: Float = 0
                    for c in 0..<use { s += Float(p[i * channels + c]) * scale }
                    out[i] = s / Float(use)
                }
            } else {
                for c in 0..<use {
                    let p = data[c]
                    for i in 0..<n { out[i] += Float(p[i]) * scale }
                }
                if use > 1 { for i in 0..<n { out[i] /= Float(use) } }
            }
            return out
        }
        if let data = b.int32ChannelData {
            let scale: Float = 1.0 / 2147483648.0
            if b.format.isInterleaved {
                let p = data[0]
                for i in 0..<n {
                    var s: Float = 0
                    for c in 0..<use { s += Float(p[i * channels + c]) * scale }
                    out[i] = s / Float(use)
                }
            } else {
                for c in 0..<use {
                    let p = data[c]
                    for i in 0..<n { out[i] += Float(p[i]) * scale }
                }
                if use > 1 { for i in 0..<n { out[i] /= Float(use) } }
            }
            return out
        }
        return nil
    }
}
