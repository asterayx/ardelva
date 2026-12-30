import UIKit

#if DEBUG
/// 调试用：量「点下去到画面跟上」和掉帧。只在环境变量 ARDELVA_PERF=1 时运行（界面走查 WalkthroughTests 会传进来）。
/// 每次手指抬起后看 2 秒，记一行：
///   touch 响应 … ms（手指抬起到主线程空下来画出下一帧）、最长一帧 … ms、卡顿合计 … ms（超出正常帧长的部分）
/// 不在点按后的掉帧（滚动、打字、后台工作挡住主线程）单独记「frame」。
/// 记录写到 ARDELVA_PERF_LOG 指定的文件，和 PerfMarks 的时间点在一起。
@MainActor final class PerfProbe: NSObject {
    private static var shared: PerfProbe?
    static func start() {
        guard shared == nil, ProcessInfo.processInfo.environment["ARDELVA_PERF"] == "1" else { return }
        shared = PerfProbe()
    }

    private var link: CADisplayLink?
    private var last: CFTimeInterval = 0
    private var touch: (at: CFTimeInterval, first: Double?, worst: Double, late: Double, frames: Int)?
    private var recognized = NSHashTable<UIWindow>.weakObjects()

    override init() {
        super.init()
        let l = CADisplayLink(target: self, selector: #selector(tick))
        l.add(to: .main, forMode: .common)
        link = l
        PerfMarks.note("probe 每帧 \(Int((1000 / Double(max(1, UIScreen.main.maximumFramesPerSecond))).rounded())) ms")
    }

    @objc private func tick(_ l: CADisplayLink) {
        for case let s as UIWindowScene in UIApplication.shared.connectedScenes {
            for w in s.windows where !recognized.contains(w) {
                recognized.add(w)
                let g = TouchEnd()
                g.onEnd = { [weak self] in self?.touched() }
                g.cancelsTouchesInView = false
                g.delaysTouchesEnded = false
                w.addGestureRecognizer(g)
            }
        }
        let now = CACurrentMediaTime()
        defer { last = now }
        guard last > 0 else { return }
        let gap = (now - last) * 1000, normal = max(1000.0 / 60, l.duration * 1000)
        let late = gap > normal * 2 ? gap - normal : 0
        if var t = touch {
            if t.first == nil { t.first = (now - t.at) * 1000 }
            t.worst = max(t.worst, gap)
            t.late += late
            t.frames += 1
            touch = t
            if now - t.at > 2 { finish() }
        } else if late > 0 {
            PerfMarks.mark("frame 卡了 \(Int(gap)) ms，此刻")
        }
    }

    private func touched() {
        finish()
        touch = (CACurrentMediaTime(), nil, 0, 0, 0)
        PerfMarks.mark("touch")
    }

    private func finish() {
        guard let t = touch else { return }
        touch = nil
        PerfMarks.note("touch 响应 \(Int(t.first ?? -1)) ms，最长一帧 \(Int(t.worst)) ms，卡顿合计 \(Int(t.late)) ms，共 \(t.frames) 帧")
    }

    /// 只听手指抬起，不影响任何手势
    private final class TouchEnd: UIGestureRecognizer, UIGestureRecognizerDelegate {
        var onEnd: (() -> Void)?
        init() { super.init(target: nil, action: nil); delegate = self }
        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { onEnd?(); state = .failed }
        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed }
        override func canPrevent(_ g: UIGestureRecognizer) -> Bool { false }
        override func canBePrevented(by g: UIGestureRecognizer) -> Bool { false }
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }
}
#endif
