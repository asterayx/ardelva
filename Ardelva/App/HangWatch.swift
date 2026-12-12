import Foundation

/// 调试用：主线程卡住超过 0.25 秒时在控制台记一行「[Ardelva 慢] 主线程卡了 … ms」，
/// 和 JSCore 的慢调用日志一起看，能知道界面卡顿是哪一步。只在 Debug 版里运行
enum HangWatch {
    private static var started = false

    @MainActor static func start() {
        #if DEBUG
        guard !started else { return }
        started = true
        let t = Thread {
            while true {
                let sent = DispatchTime.now().uptimeNanoseconds
                let done = DispatchSemaphore(value: 0)
                DispatchQueue.main.async { done.signal() }
                if done.wait(timeout: .now() + 0.25) == .timedOut {
                    done.wait()
                    let ms = (DispatchTime.now().uptimeNanoseconds - sent) / 1_000_000
                    print("[Ardelva 慢] 主线程卡了 \(ms) ms")
                }
                Thread.sleep(forTimeInterval: 0.1)
            }
        }
        t.name = "ardelva.hang-watch"
        t.qualityOfService = .utility
        t.start()
        #endif
    }
}
