import AVFoundation
import Foundation
import os

#if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
import CallKit
import PushKit
#endif

/// iOS / iPadOS 原生来电协调器（PushKit VoIP + CallKit）：
/// 1. 向服务端 /api/devices 登记 `apns_voip` 令牌（仅用于来电响铃与多端停铃，遵循 Apple PushKit 政策）；
/// 2. 收到 `call_invite` VoIP 推送后立即向系统 CallKit 上报来电界面，锁屏/后台可响铃；
/// 3. 收到 `call_handled` VoIP 推送后立即挂断对应 CallKit 通话（多端同步停铃）；
/// 4. 接听后激活 AVAudioSession 并通过 CloudPush 跳转至对应团队会话加入 Huddle。
@MainActor
final class CallManager: NSObject {
    static let shared = CallManager()

    enum AudioRoute: String {
        case speaker
        case earpiece
        case bluetooth
    }

    private static let log = Logger(subsystem: "com.ardelva.app", category: "CallManager")

    weak var cloud: CloudSession?
    private(set) var voipToken: String?

    private struct CallRecord {
        let uuid: UUID
        let meetingId: String
        let orgId: String
        let channelId: String
        let callerName: String
        let isVideo: Bool
        let path: String
        var answered: Bool = false
    }

    private var activeCalls: [UUID: CallRecord] = [:]
    private var meetingToUUID: [String: UUID] = [:]
    private var handledMeetings: Set<String> = []

    #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
    private var registry: PKPushRegistry?
    private var provider: CXProvider?
    private let callController = CXCallController()
    #endif

    func attach(cloud: CloudSession) {
        self.cloud = cloud
    }

    /// 登录后启动 PushKit VoIP 注册与 CallKit Provider（Mac Catalyst 自动跳过）
    func start() {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        if provider == nil {
            let cfg = CXProviderConfiguration()
            cfg.supportsVideo = true
            cfg.maximumCallsPerCallGroup = 1
            cfg.maximumCallGroups = 1
            cfg.supportedHandleTypes = [.generic]
            cfg.includesCallsInRecents = false
            let p = CXProvider(configuration: cfg)
            p.setDelegate(self, queue: .main)
            provider = p
        }
        if registry == nil {
            let reg = PKPushRegistry(queue: .main)
            reg.delegate = self
            reg.desiredPushTypes = [.voIP]
            registry = reg
        }
        #endif
    }

    /// 切换音频输出（扬声器 / 听筒 / 蓝牙）
    func setAudioRoute(_ route: AudioRoute) {
        let session = AVAudioSession.sharedInstance()
        do {
            switch route {
            case .speaker:
                try session.overrideOutputAudioPort(.speaker)
            case .earpiece:
                try session.overrideOutputAudioPort(.none)
            case .bluetooth:
                try session.overrideOutputAudioPort(.none)
                if let bt = session.availableInputs?.first(where: {
                    $0.portType == .bluetoothHFP || $0.portType == .bluetoothLE || $0.portType == .bluetoothA2DP
                }) {
                    try session.setPreferredInput(bt)
                }
            }
        } catch {
            Self.log.error("Audio route switch failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func configureAudioSession(isVideo: Bool) {
        let session = AVAudioSession.sharedInstance()
        do {
            var opts: AVAudioSession.CategoryOptions = [.allowBluetooth, .allowBluetoothA2DP]
            if isVideo { opts.insert(.defaultToSpeaker) }
            try session.setCategory(.playAndRecord, mode: isVideo ? .videoChat : .voiceChat, options: opts)
            try session.setActive(true)
        } catch {
            Self.log.error("Audio session setup failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func cleanupRecord(_ uuid: UUID) -> CallRecord? {
        guard let rec = activeCalls.removeValue(forKey: uuid) else { return nil }
        if meetingToUUID[rec.meetingId] == uuid {
            meetingToUUID.removeValue(forKey: rec.meetingId)
        }
        return rec
    }

    private func rememberHandled(_ meetingId: String) {
        if handledMeetings.count > 128 { handledMeetings.removeAll() }
        handledMeetings.insert(meetingId)
    }

    private func notifyEndOnServer(_ rec: CallRecord) {
        guard let api = cloud?.api, !rec.orgId.isEmpty, !rec.channelId.isEmpty, !rec.meetingId.isEmpty else { return }
        let orgSeg = CloudAPI.segment(rec.orgId)
        let chSeg = CloudAPI.segment(rec.channelId)
        let mSeg = CloudAPI.segment(rec.meetingId)
        // P1-12：已接听后挂断调用 /leave，响铃期拒接调用 /decline
        let endpoint = rec.answered ? "leave" : "decline"
        Task {
            try? await api.perform("POST", "/o/\(orgSeg)/im/channels/\(chSeg)/meetings/\(mSeg)/\(endpoint)", body: [String: String]())
        }
    }

    private func acceptDeepLink(for rec: CallRecord) -> String {
        let base = rec.path.hasPrefix("/") ? rec.path : "/team"
        let sep = base.contains("?") ? "&" : "?"
        let encodedId = rec.meetingId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? rec.meetingId
        return "\(base)\(sep)acceptMeeting=\(encodedId)&video=\(rec.isVideo ? "1" : "0")"
    }
}

#if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
extension CallManager: PKPushRegistryDelegate {
    nonisolated func pushRegistry(_ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType) {
        guard type == .voIP else { return }
        let hex = pushCredentials.token.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in
            guard !hex.isEmpty, hex != self.voipToken else { return }
            self.voipToken = hex
            await self.cloud?.registerVoipDevice(token: hex)
        }
    }

    nonisolated func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        guard type == .voIP else { return }
        Task { @MainActor in
            let old = self.voipToken
            self.voipToken = nil
            if let old { await self.cloud?.unregisterDevice(token: old) }
        }
    }

    nonisolated func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload, for type: PKPushType, completion: @escaping () -> Void) {
        guard type == .voIP else { completion(); return }
        let dict = payload.dictionaryPayload
        let kind = (dict["kind"] as? String) ?? "call_invite"
        let meetingId = (dict["meetingId"] as? String) ?? UUID().uuidString
        let orgId = (dict["orgId"] as? String) ?? ""
        let channelId = (dict["channelId"] as? String) ?? ""
        let callerName = (dict["callerName"] as? String) ?? (dict["title"] as? String) ?? "Ardelva"
        let callKind = (dict["callKind"] as? String) ?? "direct_audio"
        let reason = (dict["reason"] as? String) ?? "ended"
        let path = (dict["path"] as? String) ?? (orgId.isEmpty || channelId.isEmpty ? "/team" : "/team/\(orgId)/c/\(channelId)")

        // P1-12：PKPushRegistry(queue: .main) 已在主队列同步回调，禁止再异步切 Task 延迟上报 CallKit
        MainActor.assumeIsolated {
            self.handleVoipPayload(
                kind: kind,
                meetingId: meetingId,
                orgId: orgId,
                channelId: channelId,
                callerName: callerName,
                isVideo: callKind == "direct_video",
                reason: reason,
                path: path,
                completion: completion
            )
        }
    }

    private func handleVoipPayload(
        kind: String,
        meetingId: String,
        orgId: String,
        channelId: String,
        callerName: String,
        isVideo: Bool,
        reason: String,
        path: String,
        completion: @escaping () -> Void
    ) {
        if provider == nil { start() }
        guard let provider else { completion(); return }

        let cxReason: CXCallEndedReason = (reason == "accepted") ? .answeredElsewhere : (reason == "declined" ? .declinedElsewhere : .remoteEnded)

        if kind == "call_handled" {
            rememberHandled(meetingId)
            if let uuid = meetingToUUID[meetingId] {
                provider.reportCall(with: uuid, endedAt: Date(), reason: cxReason)
                _ = cleanupRecord(uuid)
                completion()
                return
            }
            // iOS 13+ PushKit 要求每次 VoIP 推送必须关联 CallKit 上报；无活跃记录时同步上报并立即结束，避免系统吊销 VoIP 权限
            let placeholder = UUID()
            let update = CXCallUpdate()
            update.remoteHandle = CXHandle(type: .generic, value: callerName)
            update.localizedCallerName = callerName
            update.hasVideo = false
            provider.reportNewIncomingCall(with: placeholder, update: update) { _ in
                provider.reportCall(with: placeholder, endedAt: Date(), reason: cxReason)
                completion()
            }
            return
        }

        // 重复的 call_invite：已有活跃通话则刷新 CallKit 信息后立即完成
        if let existingUUID = meetingToUUID[meetingId], activeCalls[existingUUID] != nil {
            let update = CXCallUpdate()
            update.remoteHandle = CXHandle(type: .generic, value: callerName)
            update.localizedCallerName = callerName
            update.hasVideo = isVideo
            provider.reportCall(with: existingUUID, updated: update)
            completion()
            return
        }

        let uuid = UUID()
        let alreadyHandled = handledMeetings.contains(meetingId)
        let rec = CallRecord(
            uuid: uuid,
            meetingId: meetingId,
            orgId: orgId,
            channelId: channelId,
            callerName: callerName,
            isVideo: isVideo,
            path: path
        )
        if !alreadyHandled {
            activeCalls[uuid] = rec
            meetingToUUID[meetingId] = uuid
        }

        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: callerName)
        update.localizedCallerName = callerName
        update.hasVideo = isVideo
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false

        provider.reportNewIncomingCall(with: uuid, update: update) { error in
            if alreadyHandled {
                provider.reportCall(with: uuid, endedAt: Date(), reason: .remoteEnded)
            } else if let error {
                Self.log.error("CallKit reportNewIncomingCall failed: \(error.localizedDescription, privacy: .public)")
                Task { @MainActor in _ = self.cleanupRecord(uuid) }
            }
            completion()
        }
    }
}

extension CallManager: CXProviderDelegate {
    nonisolated func providerDidReset(_ provider: CXProvider) {
        MainActor.assumeIsolated {
            self.activeCalls.removeAll()
            self.meetingToUUID.removeAll()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        MainActor.assumeIsolated {
            guard var rec = self.activeCalls[action.callUUID] else {
                action.fail()
                return
            }
            rec.answered = true
            self.activeCalls[action.callUUID] = rec
            self.configureAudioSession(isVideo: rec.isVideo)
            CloudPush.shared.openTeam(self.acceptDeepLink(for: rec))
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        MainActor.assumeIsolated {
            if let rec = self.cleanupRecord(action.callUUID) {
                self.notifyEndOnServer(rec)
            }
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        Self.log.debug("CallKit audio session activated")
    }

    nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        Self.log.debug("CallKit audio session deactivated")
    }
}
#endif
