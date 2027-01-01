import Foundation

/// 会议录音在哪里切段：在停顿处切，不再每 30 秒硬切（规则和网页同一份，见 server/src/speech-cutter.ts，
/// 两边用同一份对照用例 server/test/fixtures/speech-cutter.json）。
/// - 这一段满 15 秒后，一句说完（连续静音 0.5 秒）或本来就没在说话，马上切；
/// - 一直没停顿：过了 27 秒遇到一小段安静（词和词之间）就切；到了 30 秒无论如何切。
/// 一句说完（ended）也给会议的实时字幕用。只用 Foundation：iPhone / iPad 的会议录音和 Mac 录音助手共用。
struct SpeechCutter {
    struct Step: Equatable {
        var started = false
        var ended = false
        var cut = false
        var speaking = false
        var voiced = false
    }

    static let speechRatio = 3.2
    static let minSpeechRMS = 160.0
    private static let startMs = 40.0
    private static let maxSpeechNoise = 800.0
    private static let flatRatio = 1.8
    private static let flatMs = 1000.0

    private let frameMs: Double
    private let startFrames: Int
    private let hangoverFrames: Int
    private let minFrames: Int
    private let softFrames: Int
    private let maxFrames: Int
    private let flatLimit: Int
    private var noise = 60.0
    private(set) var speaking = false
    private var loud = 0
    private var quiet = 0
    private var flatFrames = 0
    private var flatRef = 0.0
    private var frames = 0

    init(frameMs: Double = 20, minMs: Double = 15000, softMs: Double = 27000, maxMs: Double = 30000, hangoverMs: Double = 500) {
        self.frameMs = frameMs
        startFrames = max(1, Int((Self.startMs / frameMs).rounded(.up)))
        hangoverFrames = max(1, Int((hangoverMs / frameMs).rounded(.up)))
        minFrames = Int((minMs / frameMs).rounded())
        softFrames = Int((softMs / frameMs).rounded())
        maxFrames = Int((maxMs / frameMs).rounded())
        flatLimit = max(1, Int((Self.flatMs / frameMs).rounded(.up)))
    }

    /// 这一段已经录了多少毫秒
    var segmentMs: Double { Double(frames) * frameMs }

    /// 一帧的音量（均方根，16 位整数的刻度：0～32768）
    mutating func push(_ level: Double) -> Step {
        let voiced = level >= max(Self.minSpeechRMS, noise * Self.speechRatio)
        let upStep = pow(1.003, frameMs / 20)
        if level < noise {
            noise = noise * 0.7 + level * 0.3
        } else if !speaking {
            noise = min(level, noise * upStep)
        } else {
            if level <= Self.maxSpeechNoise && flatRef > 0 && level <= flatRef * Self.flatRatio && flatRef <= level * Self.flatRatio {
                flatFrames += 1
            } else {
                flatFrames = 0
                flatRef = level
            }
            if flatFrames >= flatLimit {
                noise = min(level, noise * upStep)
            }
        }
        var step = Step()
        if !speaking {
            loud = voiced ? loud + 1 : 0
            if loud >= startFrames {
                speaking = true
                quiet = 0
                flatFrames = 0
                flatRef = level
                step.started = true
            }
        } else {
            quiet = voiced ? 0 : quiet + 1
            if quiet >= hangoverFrames {
                speaking = false
                loud = 0
                flatFrames = 0
                flatRef = 0
                step.ended = true
            }
        }
        frames += 1
        let cut = (frames >= minFrames && !speaking) || (frames >= softFrames && !voiced) || frames >= maxFrames
        if cut { frames = 0 }
        step.cut = cut
        step.speaking = speaking
        step.voiced = voiced
        return step
    }

    /// 16 位 PCM 的均方根
    static func rms(_ samples: UnsafeBufferPointer<Int16>) -> Double {
        guard !samples.isEmpty else { return 0 }
        var sum = 0.0
        for s in samples { let v = Double(s); sum += v * v }
        return (sum / Double(samples.count)).squareRoot()
    }

    /// 录音电平（分贝，0 是最大）换成均方根（16 位整数的刻度）
    static func rms(db: Float) -> Double { 32768 * pow(10, Double(db) / 20) }
}
