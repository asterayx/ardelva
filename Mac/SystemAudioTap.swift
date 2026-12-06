import AVFoundation
import AudioToolbox
import CoreAudio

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
        } catch {
            stop()
            throw error
        }
    }

    func stop() {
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

    /// 默认输出设备变了（插上耳机、连上 AirPods）时调用，用来重建旁路
    func onOutputChange(_ action: @escaping () -> Void) {
        removeOutputListener()
        var addr = Self.defaultOutputAddress
        let block: AudioObjectPropertyListenerBlock = { _, _ in action() }
        if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, queue, block) == noErr {
            outputListener = block
        }
    }

    func removeOutputListener() {
        guard let block = outputListener else { return }
        var addr = Self.defaultOutputAddress
        AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, queue, block)
        outputListener = nil
    }

    deinit {
        removeOutputListener()
        stop()
    }

    // MARK: 工具

    private static let defaultOutputAddress = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)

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

    private static func check(_ status: OSStatus, _ what: String) throws {
        guard status != noErr else { return }
        throw Failure(message: String(localized: "\(what)失败（错误 \(Int(status))）。需要 macOS 14.4 或更新的系统"))
    }
}
