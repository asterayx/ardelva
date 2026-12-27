import AVFoundation
import AudioToolbox
import CoreAudio
import Darwin

// 系统音频旁路（macOS 14.4+ 的 Core Audio process tap）：录电脑正在播放的声音（会议里对方说话），不影响正常播放。
// 做法：建一个全局的立体声 tap → 把它放进一个私有的聚合设备 → 在聚合设备的 IOProc 里拿到声音。
// 第一次开始时系统会询问「录制系统音频」权限（Info.plist 的 NSAudioCaptureUsageDescription）；
// 没有权限时系统不报错，只给全是 0 的声音，所以由 Recorder 检查一直没声音时提示用户去系统设置里打开。

final class SystemAudioTap: @unchecked Sendable {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private let queue = DispatchQueue(label: "ardelva.recorder.tap", qos: .userInitiated)
    private var outputListener: AudioObjectPropertyListenerBlock?
    private var watchedDeviceID = AudioObjectID(kAudioObjectUnknown)
    private var sampleRateListener: AudioObjectPropertyListenerBlock?
    private var watchedTapID = AudioObjectID(kAudioObjectUnknown)
    private var tapFormatListener: AudioObjectPropertyListenerBlock?
    private var routeChangeAction: (() -> Void)?

    var isRunning: Bool { procID != nil }

    /// 开始旁路；`handler` 在旁路自己的队列上调用，buffer 只在调用期间有效
    func start(_ handler: @escaping (AVAudioPCMBuffer) -> Void) throws {
        stop()
        let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        desc.uuid = UUID()
        desc.name = "Ardelva 录音助手"
        desc.isPrivate = true
        desc.muteBehavior = .unmuted
        var tap = AudioObjectID(kAudioObjectUnknown)
        try Self.check(AudioHardwareCreateProcessTap(desc, &tap), String(localized: "创建系统音频旁路"))
        tapID = tap

        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var addr = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyFormat, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        do {
            try Self.check(AudioObjectGetPropertyData(tap, &addr, 0, nil, &size, &asbd), String(localized: "读取系统声音的格式"))
            guard let format = AVAudioFormat(streamDescription: &asbd) else { throw Failure(message: String(localized: "系统声音的格式不支持")) }

            let outputUID = try Self.defaultOutputUID()
            let description: [String: Any] = [
                kAudioAggregateDeviceNameKey: "Ardelva 录音助手",
                kAudioAggregateDeviceUIDKey: UUID().uuidString,
                kAudioAggregateDeviceMainSubDeviceKey: outputUID,
                kAudioAggregateDeviceIsPrivateKey: true,
                kAudioAggregateDeviceIsStackedKey: false,
                kAudioAggregateDeviceTapAutoStartKey: true,
                kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
                kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: desc.uuid.uuidString]],
            ]
            var agg = AudioObjectID(kAudioObjectUnknown)
            try Self.check(AudioHardwareCreateAggregateDevice(description as CFDictionary, &agg), String(localized: "创建录音用的聚合设备"))
            aggregateID = agg

            var proc: AudioDeviceIOProcID?
            try Self.check(AudioDeviceCreateIOProcIDWithBlock(&proc, agg, queue) { _, input, _, _, _ in
                guard let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: input, deallocator: nil) else { return }
                handler(buffer)
            }, String(localized: "接收系统声音"))
            procID = proc
            try Self.check(AudioDeviceStart(agg, proc), String(localized: "开始录系统声音"))
            if let action = routeChangeAction {
                installFormatListeners(action)
            }
        } catch {
            stop()
            throw error
        }
    }

    func stop() {
        removeFormatListeners()
        if let procID, aggregateID != kAudioObjectUnknown {
            AudioDeviceStop(aggregateID, procID)
            AudioDeviceDestroyIOProcID(aggregateID, procID)
        }
        procID = nil
        if aggregateID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggregateID) }
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID) }
        tapID = AudioObjectID(kAudioObjectUnknown)
    }

    /// 默认输出设备变更、或同一设备的采样率/旁路格式变化（如蓝牙耳机 A2DP ↔ HFP 切换）时调用，用来重建旁路
    func onOutputChange(_ action: @escaping () -> Void) {
        removeOutputListener()
        routeChangeAction = action
        var addr = Self.defaultOutputAddress
        let block: AudioObjectPropertyListenerBlock = { _, _ in action() }
        if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, queue, block) == noErr {
            outputListener = block
        }
        installFormatListeners(action)
    }

    func removeOutputListener() {
        removeFormatListeners()
        routeChangeAction = nil
        guard let block = outputListener else { return }
        var addr = Self.defaultOutputAddress
        AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, queue, block)
        outputListener = nil
    }

    private func installFormatListeners(_ action: @escaping () -> Void) {
        removeFormatListeners()
        let outDev = Self.defaultDevice(input: false)
        if outDev != kAudioObjectUnknown {
            var srAddr = Self.sampleRateAddress
            let srBlock: AudioObjectPropertyListenerBlock = { _, _ in action() }
            if AudioObjectAddPropertyListenerBlock(outDev, &srAddr, queue, srBlock) == noErr {
                watchedDeviceID = outDev
                sampleRateListener = srBlock
            }
        }
        if tapID != kAudioObjectUnknown {
            var fmtAddr = Self.tapFormatAddress
            let fmtBlock: AudioObjectPropertyListenerBlock = { _, _ in action() }
            if AudioObjectAddPropertyListenerBlock(tapID, &fmtAddr, queue, fmtBlock) == noErr {
                watchedTapID = tapID
                tapFormatListener = fmtBlock
            }
        }
    }

    private func removeFormatListeners() {
        if let srBlock = sampleRateListener, watchedDeviceID != kAudioObjectUnknown {
            var srAddr = Self.sampleRateAddress
            AudioObjectRemovePropertyListenerBlock(watchedDeviceID, &srAddr, queue, srBlock)
        }
        sampleRateListener = nil
        watchedDeviceID = AudioObjectID(kAudioObjectUnknown)

        if let fmtBlock = tapFormatListener, watchedTapID != kAudioObjectUnknown {
            var fmtAddr = Self.tapFormatAddress
            AudioObjectRemovePropertyListenerBlock(watchedTapID, &fmtAddr, queue, fmtBlock)
        }
        tapFormatListener = nil
        watchedTapID = AudioObjectID(kAudioObjectUnknown)
    }

    deinit {
        removeOutputListener()
        stop()
    }

    // MARK: 工具

    private static let defaultOutputAddress = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    private static let sampleRateAddress = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyNominalSampleRate, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    private static let tapFormatAddress = AudioObjectPropertyAddress(
        mSelector: kAudioTapPropertyFormat, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)

    static func defaultOutputUID() throws -> String {
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var addr = defaultOutputAddress
        try check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &device), String(localized: "找默认的声音输出设备"))
        var uid: Unmanaged<CFString>?
        size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var uidAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        try check(AudioObjectGetPropertyData(device, &uidAddr, 0, nil, &size, &uid), String(localized: "读取输出设备"))
        guard let s = uid?.takeRetainedValue() else { throw Failure(message: String(localized: "找不到声音输出设备")) }
        return s as String
    }

    /// 默认麦克风是否正被某个 App 使用（检测是不是在开会）
    static func microphoneInUse() -> Bool {
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &device) == noErr,
              device != kAudioObjectUnknown else { return false }
        var running: UInt32 = 0
        size = UInt32(MemoryLayout<UInt32>.size)
        var runAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere, mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(device, &runAddr, 0, nil, &size, &running) == noErr else { return false }
        return running != 0
    }

    /// 正在占用 Core Audio 输入的进程信息（保留 PID 和可执行文件路径，便于从 helper / 子进程反查所属主 .app）
    struct AudioClientProcess: Sendable {
        let pid: pid_t
        let bundleID: String
        let executablePath: String
    }

    /// 正在用麦克风（录音输入）的进程列表（macOS 14.2+ Core Audio 进程对象）
    static func processesUsingMicrophone() -> [AudioClientProcess] {
        processObjects().compactMap { p in
            guard processBool(p, selector: kAudioProcessPropertyIsRunningInput) else { return nil }
            let pid = processPID(p)
            let bundleID = processBundleID(p)
            return AudioClientProcess(pid: pid, bundleID: bundleID, executablePath: executablePath(for: pid))
        }
    }

    /// 正在用麦克风（录音输入）的进程的 bundle id（macOS 14.2+ 的 Core Audio 进程对象；浏览器、Electron 多半是它们的 helper 进程）
    static func appsUsingMicrophone() -> [String] {
        processesUsingMicrophone().compactMap { $0.bundleID.isEmpty ? nil : $0.bundleID }
    }

    /// 是否有除当前进程外的其他 App 正在播放音频输出（避免被录音助手自己的系统音频旁路/回声消除误判）
    static func otherAppOutputInUse() -> Bool {
        let selfPID = ProcessInfo.processInfo.processIdentifier
        return processObjects().contains { p in
            guard processBool(p, selector: kAudioProcessPropertyIsRunningOutput) else { return false }
            let pid = processPID(p)
            return pid != selfPID
        }
    }

    private static func processObjects() -> [AudioObjectID] {
        var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        let system = AudioObjectID(kAudioObjectSystemObject)
        guard AudioObjectGetPropertyDataSize(system, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &addr, 0, nil, &size, &ids) == noErr else { return [] }
        return ids
    }

    private static func processBool(_ object: AudioObjectID, selector: AudioObjectPropertySelector) -> Bool {
        var value: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        var addr = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        return AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &value) == noErr && value != 0
    }

    private static func processPID(_ object: AudioObjectID) -> pid_t {
        var pid: pid_t = 0
        var size = UInt32(MemoryLayout<pid_t>.size)
        var addr = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyPID, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        return AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &pid) == noErr ? pid : 0
    }

    private static func processBundleID(_ object: AudioObjectID) -> String {
        var bid: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var addr = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyBundleID, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &bid) == noErr,
              let id = bid?.takeRetainedValue() else { return "" }
        return id as String
    }

    private static func executablePath(for pid: pid_t) -> String {
        guard pid > 0 else { return "" }
        var buf = [CChar](repeating: 0, count: 4096)
        let len = proc_pidpath(pid, &buf, UInt32(buf.count))
        guard len > 0 else { return "" }
        let count = min(Int(len), buf.count - 1)
        buf[count] = 0
        return String(cString: buf)
    }

    // MARK: 诊断

    /// 当前的麦克风和声音输出设备：名字、采样率、声道、连接方式。回声消除或麦克风起不来时显示出来，方便定位
    static func deviceSummary() -> String {
        String(localized: "麦克风：\(describe(defaultDevice(input: true), input: true))；输出：\(describe(defaultDevice(input: false), input: false))")
    }

    private static func defaultDevice(input: Bool) -> AudioObjectID {
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var addr = AudioObjectPropertyAddress(mSelector: input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice,
                                              mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &device)
        return device
    }

    private static func describe(_ device: AudioObjectID, input: Bool) -> String {
        guard device != kAudioObjectUnknown else { return "—" }
        func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
            AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
        }
        var name: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var addr = address(kAudioObjectPropertyName)
        let label = AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &name) == noErr ? (name?.takeRetainedValue() as String? ?? "?") : "?"

        var rate: Float64 = 0
        size = UInt32(MemoryLayout<Float64>.size)
        addr = address(kAudioDevicePropertyNominalSampleRate)
        _ = AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &rate)

        // 声道数：把这一侧所有 buffer 的声道加起来
        var channels = 0
        addr = address(kAudioDevicePropertyStreamConfiguration, input ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput)
        if AudioObjectGetPropertyDataSize(device, &addr, 0, nil, &size) == noErr, size > 0 {
            let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
            defer { raw.deallocate() }
            if AudioObjectGetPropertyData(device, &addr, 0, nil, &size, raw) == noErr {
                let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
                channels = list.reduce(0) { $0 + Int($1.mNumberChannels) }
            }
        }

        var transport: UInt32 = 0
        size = UInt32(MemoryLayout<UInt32>.size)
        addr = address(kAudioDevicePropertyTransportType)
        _ = AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &transport)
        let kind: String = switch transport {
        case kAudioDeviceTransportTypeBuiltIn: "Built-in"
        case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: "Bluetooth"
        case kAudioDeviceTransportTypeUSB: "USB"
        case kAudioDeviceTransportTypeAggregate: "Aggregate"
        case kAudioDeviceTransportTypeVirtual: "Virtual"
        case kAudioDeviceTransportTypeAirPlay: "AirPlay"
        case kAudioDeviceTransportTypeHDMI: "HDMI"
        case kAudioDeviceTransportTypeDisplayPort: "DisplayPort"
        case kAudioDeviceTransportTypeThunderbolt: "Thunderbolt"
        case kAudioDeviceTransportTypeContinuityCaptureWired, kAudioDeviceTransportTypeContinuityCaptureWireless: "Continuity"
        default: transport == 0 ? "?" : String(transport, radix: 16)
        }

        var running: UInt32 = 0
        size = UInt32(MemoryLayout<UInt32>.size)
        addr = address(kAudioDevicePropertyDeviceIsRunningSomewhere)
        _ = AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &running)

        return "\(label) (\(Int(rate)) Hz, \(channels) ch, \(kind)\(running != 0 ? ", in use" : ""))"
    }

    private static func check(_ status: OSStatus, _ what: String) throws {
        guard status != noErr else { return }
        throw Failure(message: String(localized: "\(what)失败（错误 \(Int(status))）。需要 macOS 14.4 或更新的系统"))
    }
}
