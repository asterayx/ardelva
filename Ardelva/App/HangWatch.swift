import Foundation
#if DEBUG
import Darwin
#endif

/// 调试用：主线程卡住超过 0.25 秒时在控制台记一行「[Ardelva 慢] 主线程卡了 … ms」，
/// 并附上卡住时主线程在执行什么（调用栈：卡住 0.25 秒时取一次，超过 2 秒再取一次）。只在 Debug 版里运行
enum HangWatch {
    private static var started = false

    @MainActor static func start() {
        #if DEBUG
        guard !started else { return }
        started = true
        let main = pthread_mach_thread_np(pthread_self())
        let sampler = HangSampler()
        let t = Thread {
            while true {
                let sent = DispatchTime.now().uptimeNanoseconds
                let done = DispatchSemaphore(value: 0)
                DispatchQueue.main.async { done.signal() }
                if done.wait(timeout: .now() + 0.25) == .timedOut {
                    var stacks = [sampler.sample(main)]
                    if done.wait(timeout: .now() + 1.75) == .timedOut {
                        stacks.append(sampler.sample(main))
                        done.wait()
                    }
                    let ms = (DispatchTime.now().uptimeNanoseconds - sent) / 1_000_000
                    var text = "[Ardelva 慢] 主线程卡了 \(ms) ms"
                    for (i, s) in stacks.enumerated() {
                        text += "\n  卡住 \(i == 0 ? "0.25" : "2") 秒时主线程在执行：\n" + s.map { "    " + $0 }.joined(separator: "\n")
                    }
                    print(text)
                    PerfMarks.note(text)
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

#if DEBUG
/// 取主线程的调用栈：先让它暂停，读出寄存器，顺着栈帧链记下返回地址（暂停期间不分配内存：
/// 主线程可能正拿着内存分配的锁），让它继续以后再把地址换成函数名
private final class HangSampler: @unchecked Sendable {
    private let capacity = 64
    private let addrs: UnsafeMutablePointer<UInt>

    init() { addrs = .allocate(capacity: capacity) }

    func sample(_ thread: thread_t) -> [String] {
        #if arch(arm64)
        var n = 0
        guard thread_suspend(thread) == KERN_SUCCESS else { return ["（取不到调用栈）"] }
        var state = arm_thread_state64_t()
        var count = mach_msg_type_number_t(MemoryLayout<arm_thread_state64_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &state) {
            $0.withMemoryRebound(to: natural_t.self, capacity: Int(count)) { thread_get_state(thread, thread_state_flavor_t(ARM_THREAD_STATE64), $0, &count) }
        }
        if kr == KERN_SUCCESS {
            // 系统库里的返回地址可能带着指针签名，去掉高位
            let mask: UInt = 0x0000_000F_FFFF_FFFF
            addrs[0] = UInt(state.__pc) & mask
            addrs[1] = UInt(state.__lr) & mask
            n = 2
            var fp = UInt(state.__fp)
            while fp != 0, fp % 8 == 0, n < capacity, let frame = UnsafePointer<UInt>(bitPattern: fp) {
                let next = frame[0], ret = frame[1] & mask
                if ret != 0 { addrs[n] = ret; n += 1 }
                if next <= fp { break }
                fp = next
            }
        }
        thread_resume(thread)
        guard n > 0 else { return ["（取不到调用栈）"] }
        return (0..<n).map { Self.symbol(addrs[$0]) }
        #else
        return ["（这种设备上取不到调用栈）"]
        #endif
    }

    private static func symbol(_ addr: UInt) -> String {
        var info = Dl_info()
        guard let p = UnsafeRawPointer(bitPattern: addr), dladdr(p, &info) != 0 else { return String(format: "0x%lx", addr) }
        let image = info.dli_fname.map { (String(cString: $0) as NSString).lastPathComponent } ?? "?"
        guard let s = info.dli_sname else { return "\(image)  0x\(String(addr, radix: 16))" }
        let offset = addr - UInt(bitPattern: info.dli_saddr)
        return "\(image)  \(demangled(String(cString: s))) + \(offset)"
    }

    private typealias DemangleFn = @convention(c) (UnsafePointer<CChar>?, Int, UnsafeMutablePointer<CChar>?, UnsafeMutablePointer<Int>?, UInt32) -> UnsafeMutablePointer<CChar>?
    private static let demangle: DemangleFn? = {
        guard let p = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "swift_demangle") else { return nil }   // RTLD_DEFAULT
        return unsafeBitCast(p, to: DemangleFn.self)
    }()

    private static func demangled(_ name: String) -> String {
        guard let demangle, name.hasPrefix("$s") || name.hasPrefix("_$s") else { return name }
        guard let r = name.withCString({ demangle($0, strlen($0), nil, nil, 0) }) else { return name }
        defer { free(r) }
        return String(cString: r)
    }
}
#endif
