import XCTest
@testable import Ardelva

/// 会议录音切段：和服务器（server/src/speech-cutter.ts）同一份对照用例
final class SpeechCutterFixtureTests: XCTestCase {
    func testCuts() throws {
        let fx = try fixture("speech-cutter")
        let cases = list(fx["cases"])
        XCTAssertGreaterThanOrEqual(cases.count, 10)
        for c in cases {
            let name = c["name"] as! String
            var k = SpeechCutter(frameMs: Double(int(c["frameMs"]) ?? 20))
            var starts: [Int] = [], ends: [Int] = [], cuts: [Int] = []
            var i = 0
            for run in (c["runs"] as? [[NSNumber]] ?? []) {
                let level = run[0].doubleValue
                for _ in 0..<run[1].intValue {
                    let s = k.push(level)
                    if s.started { starts.append(i) }
                    if s.ended { ends.append(i) }
                    if s.cut { cuts.append(i) }
                    i += 1
                }
            }
            XCTAssertEqual(starts, ints(c["starts"]), name)
            XCTAssertEqual(ends, ints(c["ends"]), name)
            XCTAssertEqual(cuts, ints(c["cuts"]), name)
        }
    }
}
