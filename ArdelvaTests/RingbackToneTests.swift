import XCTest
@testable import Ardelva

final class RingbackToneTests: XCTestCase {
    func testWavHeaderAndShape() {
        let wav = [UInt8](RingbackTone.wav())
        let samples = Int(RingbackTone.onSeconds * Double(RingbackTone.sampleRate))
        XCTAssertEqual(wav.count, 44 + samples * 2)
        XCTAssertEqual(String(decoding: wav[0..<4], as: UTF8.self), "RIFF")
        XCTAssertEqual(String(decoding: wav[8..<16], as: UTF8.self), "WAVEfmt ")
        XCTAssertEqual(String(decoding: wav[36..<40], as: UTF8.self), "data")

        let pcm = (0..<samples).map { Int(Int16(bitPattern: UInt16(wav[44 + $0 * 2]) | UInt16(wav[45 + $0 * 2]) << 8)) }
        // 两头从零开始，中间有声音但不爆音
        XCTAssertEqual(pcm.first, 0)
        XCTAssertEqual(pcm.last, 0)
        let peak = pcm.map(abs).max() ?? 0
        XCTAssertEqual(Double(peak) / Double(Int16.max), RingbackTone.level, accuracy: 0.01)
        // 频率：一秒里由负变正的次数
        let rises = zip(pcm, pcm.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
        XCTAssertEqual(Double(rises), RingbackTone.frequency, accuracy: 2)
    }
}
