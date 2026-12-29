import AVFoundation
import Foundation
import os

#if canImport(LiveKit)
import LiveKit
#endif

/// 通话的声音（iOS / iPadOS）：AVAudioSession 只在这里设置，LiveKit 不再自己改。
/// 对方已经在说话时才加入（接听来电），LiveKit 会先按「只播放」开声音引擎，再切到「播放加录音」时开麦克风会失败，
/// 所以连接之前就按通话设好。
/// 系统来电（CallKit）接听的通话由系统激活声音：激活之前不让引擎启动，`didActivate` 之后再开。
/// Mac 上没有听筒、CallKit，继续由 LiveKit 自己设置。
@MainActor
final class CallAudio {
    static let shared = CallAudio()
    private static let log = Logger(subsystem: "com.ardelva.app", category: "CallAudio")

    /// CallKit 已经激活了声音
    private var systemActive = false
    /// 正在进行的通话是不是 CallKit 接听的
    private var managed = false
    private var inCall = false

    private init() {}

    /// 连接之前调用。managed：这个通话是在系统来电界面接听的
    func begin(managed: Bool) async {
        #if canImport(LiveKit) && !targetEnvironment(macCatalyst)
        inCall = true
        self.managed = managed
        AudioManager.shared.audioSession.isAutomaticConfigurationEnabled = false
        let ready = !managed || systemActive
        do {
            try await AudioSessionQueue.perform {
                try Self.configure()
                if !managed { try AVAudioSession.sharedInstance().setActive(true) }
                try AudioManager.shared.setEngineAvailability(ready ? .default : .none)
            }
        } catch {
            Self.log.error("Call audio setup failed: \(error.localizedDescription, privacy: .public)")
        }
        #endif
    }

    /// 媒体断开以后调用
    func end() async {
        #if canImport(LiveKit) && !targetEnvironment(macCatalyst)
        guard inCall else { return }
        inCall = false
        // 会议录音还在用同一个录音会话时不关；CallKit 的通话由系统关
        if !managed, MeetingRecorder.shared.state != .recording { AudioSessionQueue.deactivate() }
        managed = false
        #endif
    }

    /// 按通话设置，不激活（接听系统来电时，激活由 CallKit 做）
    nonisolated static func configure() throws {
        #if !targetEnvironment(macCatalyst)
        // 不用 .videoChat 和 .defaultToSpeaker：它们会一直把声音推到扬声器，切不到听筒。扬声器由 CallManager.setAudioRoute 切换
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth, .allowBluetoothA2DP])
        #endif
    }

    func systemDidActivate() {
        systemActive = true
        setEngine(true)
        NativeHuddleManager.shared.reapplyAudioRoute()
    }

    func systemDidDeactivate() {
        systemActive = false
        // 只停 CallKit 的那个通话；App 里接着打的另一个通话不受影响
        if managed || !inCall { setEngine(false) }
    }

    private func setEngine(_ on: Bool) {
        #if canImport(LiveKit) && !targetEnvironment(macCatalyst)
        AudioSessionQueue.later {
            do { try AudioManager.shared.setEngineAvailability(on ? .default : .none) } catch {
                Self.log.error("Audio engine availability failed: \(error.localizedDescription, privacy: .public)")
            }
        }
        #endif
    }
}
