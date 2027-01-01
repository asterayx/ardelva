import Foundation

/// 回铃音：打给对方、对方还没接时自己听到的「嘟——嘟——」。
/// 国内电话的节奏：450 Hz，响 1 秒、停 4 秒；网页在 server/web/lib/ringback.ts 里用同样的数值
enum RingbackTone {
    static let frequency = 450.0
    static let onSeconds = 1.0
    static let cycleSeconds = 5.0
    static let level = 0.2
    static let sampleRate = 16_000

    /// 响一声的 WAV（16 位单声道）。两头各 20 毫秒渐变，不然会有「啪」的一声
    static func wav() -> Data {
        let count = Int(onSeconds * Double(sampleRate))
        let fade = Double(sampleRate) * 0.02
        var pcm = Data(capacity: count * 2)
        for i in 0..<count {
            let edge = min(1, Double(min(i, count - 1 - i)) / fade)
            let value = sin(2 * .pi * frequency * Double(i) / Double(sampleRate)) * level * edge
            append(Int16(value * Double(Int16.max)), to: &pcm)
        }
        var out = Data("RIFF".utf8)
        append(UInt32(36 + pcm.count), to: &out)
        out.append(Data("WAVEfmt ".utf8))
        append(UInt32(16), to: &out)
        append(UInt16(1), to: &out)
        append(UInt16(1), to: &out)
        append(UInt32(sampleRate), to: &out)
        append(UInt32(sampleRate * 2), to: &out)
        append(UInt16(2), to: &out)
        append(UInt16(16), to: &out)
        out.append(Data("data".utf8))
        append(UInt32(pcm.count), to: &out)
        out.append(pcm)
        return out
    }

    private static func append<T: FixedWidthInteger>(_ value: T, to data: inout Data) {
        withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
    }
}
