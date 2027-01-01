import AudioToolbox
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
    /// 手机电话正占着声音
    private var paused = false
    private var ringbackTask: Task<Void, Never>?
    private var ringbackPlayer: AVAudioPlayer?
    private var interruptionObserver: NSObjectProtocol?

    private init() {
        #if !targetEnvironment(macCatalyst)
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { note in
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            guard let type = raw.flatMap(AVAudioSession.InterruptionType.init(rawValue:)) else { return }
            Task { @MainActor in CallAudio.shared.interrupted(type == .began) }
        }
        #endif
    }

    /// 手机电话、其他 App 的通话占用了声音：告诉用户，结束后自己恢复，不用挂断重打。
    /// CallKit 接听的通话由系统停用、激活声音
    private func interrupted(_ began: Bool) {
        #if !targetEnvironment(macCatalyst)
        guard inCall, !managed else { return }
        paused = began
        if began {
            ringbackPlayer?.stop()
            NativeHuddleManager.shared.showNotice(String(localized: "声音被其他电话占用，结束后自动恢复"))
            setEngine(false)
            return
        }
        resume()
        #endif
    }

    /// 通话中又有来电：短促提示音加震动
    static func playWaitingTone() {
        AudioServicesPlayAlertSound(1007)
    }

    /// 对方还没接时的回铃音。每一声重新播一次：声音引擎启动、换听筒和扬声器打断了，下一声就恢复
    func setRingback(_ on: Bool) {
        guard on != (ringbackTask != nil) else { return }
        guard on else {
            ringbackTask?.cancel()
            ringbackTask = nil
            ringbackPlayer?.stop()
            ringbackPlayer = nil
            return
        }
        do {
            ringbackPlayer = try AVAudioPlayer(data: RingbackTone.wav())
        } catch {
            Self.log.error("Ringback failed: \(error.localizedDescription, privacy: .public)")
            return
        }
        ringbackTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                // 系统电话界面里的通话，等系统激活声音以后才能播
                guard let self, self.canPlay else {
                    try? await Task.sleep(for: .milliseconds(200))
                    continue
                }
                self.ringbackPlayer?.currentTime = 0
                let played = self.ringbackPlayer?.play() ?? false
                Self.log.notice("Ringback played: \(played, privacy: .public)")
                try? await Task.sleep(for: .seconds(played ? RingbackTone.cycleSeconds : 1))
            }
        }
    }

    private var canPlay: Bool {
        #if targetEnvironment(macCatalyst)
        true
        #else
        inCall && (managed ? systemActive : !paused)
        #endif
    }

    /// 连接之前调用。managed：这个通话是在系统来电界面接听的
    func begin(managed: Bool) async {
        #if canImport(LiveKit) && !targetEnvironment(macCatalyst)
        inCall = true
        paused = false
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

    /// 通话已经接上：系统一般马上激活声音。几秒了还没有（系统来电服务出错）就自己激活，不能一直没声音
    func expectActivation() {
        #if !targetEnvironment(macCatalyst)
        guard managed, !systemActive else { return }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(4))
            guard inCall, managed, !systemActive else { return }
            Self.log.error("CallKit did not activate audio; activating directly")
            managed = false
            resume()
        }
        #endif
    }

    private func resume() {
        AudioSessionQueue.later {
            do {
                try Self.configure()
                try AVAudioSession.sharedInstance().setActive(true)
            } catch {
                Self.log.error("Call audio resume failed: \(error.localizedDescription, privacy: .public)")
            }
        }
        setEngine(true)
        NativeHuddleManager.shared.reapplyAudioRoute()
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
        // 开着麦克风时系统默认不响提示音、不震动，通话中的来电就听不到
        try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(true)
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
