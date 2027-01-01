import AVFoundation
import Foundation
import os
import UIKit

#if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
import CallKit
import PushKit
#endif

/// iOS / iPadOS 原生来电协调器（PushKit VoIP + CallKit）：
/// 1. 向服务端 /api/devices 登记 `apns_voip` 令牌（仅用于来电响铃与多端停铃，遵循 Apple PushKit 政策）；
/// 2. 收到 `call_invite` VoIP 推送后立即向系统 CallKit 上报来电界面，锁屏/后台可响铃；
/// 3. 收到 `call_handled` VoIP 推送后立即挂断对应 CallKit 通话（多端同步停铃）；
/// 4. App 开着时收到的来电（不经过推送）也用系统来电界面；拨出、在 App 里接听的 1:1 通话同样报给系统；
/// 5. 接听后激活 AVAudioSession 并通过 CloudPush 跳转至对应团队会话加入 Huddle。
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
        /// 从 App 里拨出（或在 App 里接听）的，不是系统来电界面来的
        var outgoing: Bool = false
        var connected: Bool = false
    }

    private struct AnswerTicketResponse: Decodable {
        let ticket: String
        let expiresAt: Int64
    }

    private var activeCalls: [UUID: CallRecord] = [:]
    private var meetingToUUID: [String: UUID] = [:]
    private var handledMeetings: Set<String> = []

    #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
    private var registry: PKPushRegistry?
    private var provider: CXProvider?
    private let callController = CXCallController()
    private var pendingAnswerActions: [String: CXAnswerCallAction] = [:]
    private var pendingAnswerTasks: [String: Task<Void, Never>] = [:]
    private var pendingAnswerTickets: [String: (orgId: String, channelId: String, ticket: String)] = [:]
    #endif

    static let callAnswerCancelledNotification = Notification.Name("ArdelvaCallAnswerCancelled")

    func attach(cloud: CloudSession) {
        self.cloud = cloud
    }

    /// P1-12 / R4-P1-05：由 TeamWebView 在真实完成 Huddle join/connect（或失败）后回调；失败/超时同步服务端作废一次性票据并通知 Web 撤回入房
    func completeAnswer(meetingId: String, ok: Bool) {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        // 不是正在从系统来电界面接听的通话（App 里拨出、接听，或接听成功以后重连失败）：没有要收尾的接听，也不能当成取消
        guard pendingAnswerActions[meetingId] != nil || pendingAnswerTickets[meetingId] != nil else { return }
        pendingAnswerTasks.removeValue(forKey: meetingId)?.cancel()
        let action = pendingAnswerActions.removeValue(forKey: meetingId)
        if ok {
            pendingAnswerTickets.removeValue(forKey: meetingId)
            action?.fulfill()
            return
        }
        revokePendingTicket(meetingId: meetingId)
        action?.fail()
        if let uuid = meetingToUUID[meetingId] {
            provider?.reportCall(with: uuid, endedAt: Date(), reason: .failed)
            _ = cleanupRecord(uuid)
        }
        NotificationCenter.default.post(
            name: Self.callAnswerCancelledNotification,
            object: nil,
            userInfo: ["meetingId": meetingId]
        )
        #endif
    }

    #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
    private func revokePendingTicket(meetingId: String) {
        guard let info = pendingAnswerTickets.removeValue(forKey: meetingId),
              let api = cloud?.api,
              !info.orgId.isEmpty,
              !info.channelId.isEmpty else { return }
        let orgSeg = CloudAPI.segment(info.orgId)
        let chSeg = CloudAPI.segment(info.channelId)
        let mSeg = CloudAPI.segment(meetingId)
        let ticket = info.ticket
        Task {
            try? await api.perform(
                "POST",
                "/o/\(orgSeg)/im/channels/\(chSeg)/meetings/\(mSeg)/answer-ticket/revoke",
                body: ["ticket": ticket]
            )
        }
    }
    #endif

    /// 这个通话是在系统来电界面接听的（声音由 CallKit 激活）
    func answeredInSystem(_ meetingId: String) -> Bool {
        meetingToUUID[meetingId].flatMap { activeCalls[$0]?.answered } ?? false
    }

    /// 通话在 App 里结束了（挂断、对方结束、退出登录）：系统的通话界面一起结束
    func callEnded(meetingId: String) {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        guard let uuid = meetingToUUID[meetingId], activeCalls[uuid]?.answered == true else { return }
        provider?.reportCall(with: uuid, endedAt: Date(), reason: .remoteEnded)
        _ = cleanupRecord(uuid)
        #endif
    }

    /// 系统来电界面正在为这个来电响铃
    func isRinging(_ meetingId: String) -> Bool {
        meetingToUUID[meetingId].flatMap { activeCalls[$0].map { !$0.answered } } ?? false
    }

    /// 模拟器里没有系统电话界面：来电、拨出报上去马上被系统挂断，所以一律用 App 自己的界面
    private static var hasSystemCalls: Bool {
        #if targetEnvironment(simulator) || targetEnvironment(macCatalyst)
        false
        #else
        true
        #endif
    }

    /// App 开着时收到的来电：交给系统来电界面。shown 为 false 时系统显示不了（勿扰、没有来电界面等），由 App 自己提示
    func reportIncoming(_ call: NativeIncomingCall, done: @escaping @MainActor (_ shown: Bool) -> Void) {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        guard Self.hasSystemCalls else { done(false); return }
        if provider == nil { start() }
        // 来电推送先到了：已经在响，或者已经接听
        guard meetingToUUID[call.meetingId] == nil else { done(true); return }
        guard let provider, !handledMeetings.contains(call.meetingId) else { done(false); return }
        let uuid = UUID()
        activeCalls[uuid] = CallRecord(
            uuid: uuid, meetingId: call.meetingId, orgId: call.orgId, channelId: call.channelId,
            callerName: call.callerName, isVideo: call.isVideo,
            path: "/team/\(CloudAPI.segment(call.orgId))/c/\(CloudAPI.segment(call.channelId))"
        )
        meetingToUUID[call.meetingId] = uuid
        provider.reportNewIncomingCall(with: uuid, update: Self.callUpdate(name: call.callerName, isVideo: call.isVideo)) { error in
            if let error { Self.log.error("CallKit in-app incoming failed: \(error.localizedDescription, privacy: .public)") }
            Task { @MainActor in
                if error != nil { _ = self.cleanupRecord(uuid) }
                done(error == nil)
            }
        }
        #else
        done(false)
        #endif
    }

    /// 对方取消、超时、在别的设备上接听：停铃。已经在这里接听的不动
    func incomingEnded(meetingId: String) {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        guard isRinging(meetingId), let uuid = meetingToUUID[meetingId] else { return }
        rememberHandled(meetingId)
        provider?.reportCall(with: uuid, endedAt: Date(), reason: .remoteEnded)
        _ = cleanupRecord(uuid)
        #endif
    }

    /// 拨出、在 App 里接听的 1:1 通话报给系统。返回系统是否在管这个通话（声音由系统激活）
    func startInSystem(_ session: NativeHuddleSession) async -> Bool {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        if answeredInSystem(session.meetingId) { return true }
        guard Self.hasSystemCalls else { return false }
        if provider == nil { start() }
        let uuid = UUID()
        let isVideo = session.kind == "direct_video"
        activeCalls[uuid] = CallRecord(
            uuid: uuid, meetingId: session.meetingId, orgId: session.orgId, channelId: session.channelId,
            callerName: session.channelName, isVideo: isVideo, path: "/team", answered: true, outgoing: true
        )
        meetingToUUID[session.meetingId] = uuid
        let action = CXStartCallAction(call: uuid, handle: CXHandle(type: .generic, value: session.channelName))
        action.isVideo = isVideo
        do {
            try await callController.request(CXTransaction(action: action))
            return activeCalls[uuid] != nil
        } catch {
            Self.log.error("CallKit start call failed: \(error.localizedDescription, privacy: .public)")
            _ = cleanupRecord(uuid)
            return false
        }
        #else
        return false
        #endif
    }

    /// 对方接上了：系统界面从「正在呼叫」变成计时
    func callConnected(meetingId: String) {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        guard let uuid = meetingToUUID[meetingId], var rec = activeCalls[uuid], rec.outgoing, !rec.connected else { return }
        rec.connected = true
        activeCalls[uuid] = rec
        provider?.reportOutgoingCall(with: uuid, connectedAt: Date())
        #endif
    }

    /// App 里按了静音：系统界面上的静音按钮一起变
    func syncMuted(meetingId: String, muted: Bool) {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        guard let uuid = meetingToUUID[meetingId], activeCalls[uuid]?.answered == true else { return }
        callController.request(CXTransaction(action: CXSetMutedCallAction(call: uuid, muted: muted))) { error in
            if let error { Self.log.error("CallKit mute sync failed: \(error.localizedDescription, privacy: .public)") }
        }
        #endif
    }

    #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
    private static func callUpdate(name: String, isVideo: Bool) -> CXCallUpdate {
        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: name)
        update.localizedCallerName = name
        update.hasVideo = isVideo
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false
        return update
    }
    #endif

    /// 在 App 里接听、拒绝了：系统来电界面不用再响（服务器的停铃通知不发给处理来电的这台设备）
    func handledInApp(meetingId: String, accepted: Bool) {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        // 推送可能比 App 里的操作晚到：记下来，到了也不再响
        rememberHandled(meetingId)
        guard isRinging(meetingId), let uuid = meetingToUUID[meetingId] else { return }
        provider?.reportCall(with: uuid, endedAt: Date(), reason: accepted ? .answeredElsewhere : .declinedElsewhere)
        _ = cleanupRecord(uuid)
        #endif
    }

    /// 现在能选的音频输出：iPad 没有听筒，没连蓝牙耳机时不列蓝牙
    func availableAudioRoutes() -> [AudioRoute] {
        #if targetEnvironment(macCatalyst)
        return []
        #else
        var routes: [AudioRoute] = [.speaker]
        if UIDevice.current.userInterfaceIdiom == .phone { routes.append(.earpiece) }
        if bluetoothInput != nil { routes.append(.bluetooth) }
        return routes
        #endif
    }

    private var bluetoothInput: AVAudioSessionPortDescription? {
        AVAudioSession.sharedInstance().availableInputs?.first {
            $0.portType == .bluetoothHFP || $0.portType == .bluetoothLE
        }
    }

    /// 声音实际从哪里出
    func currentAudioRoute() -> AudioRoute {
        switch AVAudioSession.sharedInstance().currentRoute.outputs.first?.portType {
        case .builtInSpeaker: .speaker
        case .bluetoothHFP, .bluetoothLE, .bluetoothA2DP: .bluetooth
        default: .earpiece
        }
    }

    /// 登录后启动 PushKit VoIP 注册与 CallKit Provider（Mac Catalyst 自动跳过）
    func start() {
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        if provider == nil {
            let cfg = CXProviderConfiguration()
            cfg.supportsVideo = true
            cfg.maximumCallsPerCallGroup = 1
            // 通话中还能再报一个来电，系统界面给出「结束并接听」；只允许 1 个时系统直接拒绝，用户看不到
            cfg.maximumCallGroups = 2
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
                // 连着蓝牙耳机时，选本机麦克风才会切回听筒
                try session.setPreferredInput(session.availableInputs?.first { $0.portType == .builtInMic })
                try session.overrideOutputAudioPort(.none)
            case .bluetooth:
                try session.overrideOutputAudioPort(.none)
                if let bt = bluetoothInput { try session.setPreferredInput(bt) }
            }
        } catch {
            Self.log.error("Audio route switch failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func cleanupRecord(_ uuid: UUID) -> CallRecord? {
        guard let rec = activeCalls.removeValue(forKey: uuid) else { return nil }
        if meetingToUUID[rec.meetingId] == uuid {
            meetingToUUID.removeValue(forKey: rec.meetingId)
        }
        #if canImport(PushKit) && canImport(CallKit) && !targetEnvironment(macCatalyst)
        pendingAnswerTasks.removeValue(forKey: rec.meetingId)?.cancel()
        pendingAnswerActions.removeValue(forKey: rec.meetingId)?.fail()
        revokePendingTicket(meetingId: rec.meetingId)
        #endif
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

    private func acceptDeepLink(for rec: CallRecord, ticket: String) -> String {
        let base = rec.path.hasPrefix("/") ? rec.path : "/team"
        let sep = base.contains("?") ? "&" : "?"
        let encodedId = rec.meetingId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? rec.meetingId
        let encodedTicket = ticket.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ticket
        return "\(base)\(sep)acceptMeeting=\(encodedId)&answerTicket=\(encodedTicket)&video=\(rec.isVideo ? "1" : "0")"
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

    /// iOS 26.4 起系统会说明这条推送是不是必须报来电。停铃通知在不必报的时候直接收下，不会让来电界面闪一下
    @available(iOS 26.4, *)
    nonisolated func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingVoIPPushWith payload: PKPushPayload, metadata: PKVoIPPushMetadata, withCompletionHandler completion: @escaping () -> Void) {
        let dict = payload.dictionaryPayload
        if !metadata.mustReport, dict["kind"] as? String == "call_handled", let meetingId = dict["meetingId"] as? String {
            let settled = MainActor.assumeIsolated { () -> Bool in
                guard self.meetingToUUID[meetingId] == nil else { return false }
                self.rememberHandled(meetingId)
                return true
            }
            if settled { completion(); return }
        }
        pushRegistry(registry, didReceiveIncomingPushWith: payload, for: .voIP, completion: completion)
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
            if let uuid = meetingToUUID[meetingId], let rec = activeCalls[uuid] {
                // P1-12：本机已接听该通话时，收到 accepted 停铃广播绝不能误挂断本机通话
                if rec.answered && reason == "accepted" {
                    completion()
                    return
                }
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

        let update = Self.callUpdate(name: callerName, isVideo: isVideo)
        provider.reportNewIncomingCall(with: uuid, update: update) { error in
            if alreadyHandled {
                provider.reportCall(with: uuid, endedAt: Date(), reason: .remoteEnded)
            } else if let error {
                Self.log.error("CallKit reportNewIncomingCall failed: \(error.localizedDescription, privacy: .public)")
                Task { @MainActor in _ = self.cleanupRecord(uuid) }
            } else {
                Task { @MainActor in NativeHuddleManager.shared.clearIncoming(meetingId: meetingId) }
            }
            completion()
        }
    }
}

extension CallManager: CXProviderDelegate {
    nonisolated func providerDidReset(_ provider: CXProvider) {
        MainActor.assumeIsolated {
            for task in self.pendingAnswerTasks.values { task.cancel() }
            for action in self.pendingAnswerActions.values { action.fail() }
            for mid in Array(self.pendingAnswerTickets.keys) { self.revokePendingTicket(meetingId: mid) }
            self.pendingAnswerTasks.removeAll()
            self.pendingAnswerActions.removeAll()
            self.pendingAnswerTickets.removeAll()
            self.activeCalls.removeAll()
            self.meetingToUUID.removeAll()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        MainActor.assumeIsolated {
            guard var rec = self.activeCalls[action.callUUID],
                  let api = self.cloud?.api,
                  !rec.orgId.isEmpty,
                  !rec.channelId.isEmpty,
                  !rec.meetingId.isEmpty else {
                action.fail()
                return
            }
            rec.answered = true
            self.activeCalls[action.callUUID] = rec
            self.pendingAnswerActions[rec.meetingId] = action
            let orgSeg = CloudAPI.segment(rec.orgId)
            let chSeg = CloudAPI.segment(rec.channelId)
            let mSeg = CloudAPI.segment(rec.meetingId)
            let meetingId = rec.meetingId
            // NEW-P0-02 / P1-12 / R4-P1-05：先申请一次性绑定票据，再打开 TeamWebView，等待 Web 真实完成 join/connect 后才 fulfill；超时/取消主动服务端作废票据
            self.pendingAnswerTasks[meetingId]?.cancel()
            self.pendingAnswerTasks[meetingId] = Task { @MainActor [weak self] in
                guard let self else { return }
                do {
                    let ticketRes = try await api.request(
                        "POST",
                        "/o/\(orgSeg)/im/channels/\(chSeg)/meetings/\(mSeg)/answer-ticket",
                        body: [String: String](),
                        as: AnswerTicketResponse.self,
                        timeout: 10
                    )
                    guard !Task.isCancelled, let latest = self.activeCalls[action.callUUID] else {
                        self.pendingAnswerTickets[meetingId] = (orgId: rec.orgId, channelId: rec.channelId, ticket: ticketRes.ticket)
                        self.revokePendingTicket(meetingId: meetingId)
                        return
                    }
                    self.pendingAnswerTickets[meetingId] = (orgId: latest.orgId, channelId: latest.channelId, ticket: ticketRes.ticket)
                    // 只设置，不激活：激活由 CallKit 在接听完成后做（didActivate）
                    try? CallAudio.configure()
                    CloudPush.shared.openTeam(self.acceptDeepLink(for: latest, ticket: ticketRes.ticket))
                    try? await Task.sleep(nanoseconds: 12_000_000_000)
                    guard !Task.isCancelled else { return }
                    if self.pendingAnswerActions[meetingId] != nil {
                        Self.log.error("CallKit answer handoff timed out for meeting \(meetingId, privacy: .public)")
                        self.completeAnswer(meetingId: meetingId, ok: false)
                    }
                } catch {
                    Self.log.error("Failed to obtain answer ticket: \(error.localizedDescription, privacy: .public)")
                    self.completeAnswer(meetingId: meetingId, ok: false)
                }
            }
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        MainActor.assumeIsolated {
            // 还没报上就挂断了
            guard let rec = self.activeCalls[action.callUUID] else { action.fail(); return }
            try? CallAudio.configure()
            action.fulfill()
            provider.reportCall(with: rec.uuid, updated: Self.callUpdate(name: rec.callerName, isVideo: rec.isVideo))
            provider.reportOutgoingCall(with: rec.uuid, startedConnectingAt: Date())
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        MainActor.assumeIsolated {
            if let rec = self.activeCalls[action.callUUID] {
                NativeHuddleManager.shared.systemSetMuted(action.isMuted, meetingId: rec.meetingId)
            }
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        MainActor.assumeIsolated {
            if let rec = self.cleanupRecord(action.callUUID) {
                self.notifyEndOnServer(rec)
                NotificationCenter.default.post(
                    name: Self.callAnswerCancelledNotification,
                    object: nil,
                    userInfo: ["meetingId": rec.meetingId]
                )
            }
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated { CallAudio.shared.systemDidActivate() }
    }

    nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated { CallAudio.shared.systemDidDeactivate() }
    }
}
#endif
