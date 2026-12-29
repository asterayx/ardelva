import AVFoundation
import Foundation
import os
import UIKit

#if canImport(LiveKit)
import LiveKit
#endif

#if targetEnvironment(macCatalyst) && canImport(ScreenCaptureKit)
import CoreMedia
import ScreenCaptureKit
#endif

/// Web 传入的原生 Huddle 会话参数（权限、房间与锁仍以服务端 SSOT 为准，原生只负责媒体建连、渲染与桌面采集）
struct NativeHuddleSession: Equatable {
    let meetingId: String
    let orgId: String
    let channelId: String
    let channelName: String
    let kind: String
    var status: String
    let initialVideo: Bool
    let canScreenShare: Bool
    var canEndAll: Bool
    let rtcUrl: String
    let rtcToken: String
    let rtcIdentity: String
    let startedAt: Date
    var serverParticipantCount: Int
    var screenSharerName: String?
    /// 有人在记录纪要时的提示（网页给的文字），没有时为空；是别人在记录时自己不能再开一份
    var notesNotice = ""
    var notesByOther = false
    /// 参会人的名字（actorId → 名字）：断线后 LiveKit 里没有名字，界面上不能显示内部编号
    var names: [String: String] = [:]

    /// 1:1 通话：交给系统的电话界面管理，语音通话用仿电话的界面
    var isDirect: Bool { kind.hasPrefix("direct_") }
}

/// 一条提示：各自计时消失，后来的不盖掉前面的
struct NativeHuddleNotice: Identifiable, Equatable {
    let id = UUID()
    let text: String
}

/// 打进来的电话
struct NativeIncomingCall: Equatable {
    let meetingId: String
    let orgId: String
    let channelId: String
    let callerName: String
    let isVideo: Bool
}

/// 单个参会者视频/音频槽位
struct NativeHuddleParticipantSlot: Identifiable {
    let id: String
    let identity: String
    let name: String
    let isLocal: Bool
    let isSpeaking: Bool
    let micMuted: Bool
    #if canImport(LiveKit)
    let videoTrack: VideoTrack?
    #endif
}

/// 当前正在展示的屏幕共享流
struct NativeHuddleScreenSlot: Identifiable {
    let id: String
    let identity: String
    let name: String
    let isLocal: Bool
    #if canImport(LiveKit)
    let videoTrack: VideoTrack
    #endif
}

/// 屏幕共享被他人占用时的接管确认提示
struct NativeScreenShareTakeoverPrompt: Identifiable, Equatable {
    let id = UUID()
    let sharerName: String
}

/// 原生 LiveKit Huddle 媒体管理器（iOS + Mac Catalyst 共用）。
/// - 解决 Mac Catalyst WKWebView 不支持 WebRTC 与桌面采集的问题；
/// - 复用单个 LiveKit Room 实例，避免反复创建释放 libwebrtc 造成内存滞留；
/// - 所有鉴权、心跳续租、屏幕共享单人锁、CallKit 与结束会议语义均与 Web/服务端 SSOT 同步。
@MainActor @Observable final class NativeHuddleManager {
    static let shared = NativeHuddleManager()

    enum ConnectionStatus: Equatable {
        case idle
        case connecting
        case connected
        case reconnecting
        case error(String)
    }

    struct ScreenShareClaimResult {
        let ok: Bool
        let conflict: Bool
        let currentSharerName: String?
        let error: String?
    }

    private static let log = Logger(subsystem: "com.ardelva.app", category: "NativeHuddle")

    /// 当前活跃会话（非 nil 时 App 顶层渲染 NativeHuddleOverlay 或悬浮小窗）
    private(set) var session: NativeHuddleSession?
    private(set) var connectionState: ConnectionStatus = .idle
    private(set) var isMinimized = false
    private(set) var micEnabled = true
    private(set) var cameraEnabled = false
    private(set) var screenShareEnabled = false
    private(set) var screenShareBusy = false
    private(set) var audioRoute: CallManager.AudioRoute = .speaker
    private(set) var canSwitchCamera = false
    private(set) var participants: [NativeHuddleParticipantSlot] = []
    private(set) var screenShare: NativeHuddleScreenSlot?
    private(set) var notices: [NativeHuddleNotice] = []
    /// 正在切换麦克风、摄像头：期间不接受第二次点击
    private(set) var micBusy = false
    private(set) var cameraBusy = false
    /// 来电：系统来电界面用不了时由 App 自己画（没在通话时全屏，通话中在顶上提示）
    private(set) var incoming: NativeIncomingCall?
    /// 点了接听，网页正在加入
    private(set) var answering = false
    /// 现在能选的音频输出（不足两种时不显示切换按钮）
    private(set) var audioRoutes: [CallManager.AudioRoute] = []
    /// 通话纪要：正在录、正在开始或发送
    private(set) var notesRecording = false
    private(set) var notesBusy = false
    /// 小窗被拖到了哪里（相对默认位置）
    var miniBarOffset: CGSize = .zero
    var takeoverPrompt: NativeScreenShareTakeoverPrompt?

    /// TeamWebHost 注入的事件回传通道（Swift -> JS CustomEvent `ardelva-native-huddle`）
    @ObservationIgnored var onEvent: (([String: Any]) -> Void)?

    /// 这个构建里有没有原生音视频模块：没有时网页不能把通话交给原生
    static var isAvailable: Bool {
        #if canImport(LiveKit)
        true
        #else
        false
        #endif
    }

    /// 当前设备是否允许发起纯画面屏幕共享（D4/D13：仅 Mac Catalyst 18.2+，iOS/iPadOS 永不发起）
    static var platformSupportsScreenShare: Bool {
        #if targetEnvironment(macCatalyst) && canImport(ScreenCaptureKit)
        if #available(macCatalyst 18.2, *) {
            return true
        }
        return false
        #else
        return false
        #endif
    }

    /// 向 Web 端上报的 RTC 平台标识（Mac Catalyst 视为 desktop，iOS/iPadOS 视为 mobile）
    static var rtcPlatform: String {
        #if targetEnvironment(macCatalyst)
        return "desktop"
        #else
        return "mobile"
        #endif
    }

    /// iPhone、iPad 的来电都由原生提示；Mac 上没在通话时仍是网页的来电卡片
    static var ownsIncomingUI: Bool {
        #if targetEnvironment(macCatalyst)
        false
        #else
        isAvailable
        #endif
    }

    var canStartScreenShareNow: Bool {
        Self.platformSupportsScreenShare && (session?.canScreenShare == true) && connectionState == .connected
    }

    var participantCount: Int {
        max(participants.count, session?.serverParticipantCount ?? 0)
    }

    #if canImport(LiveKit)
    @ObservationIgnored private var room: Room?
    @ObservationIgnored private var delegateBridge: NativeHuddleRoomBridge?
    @ObservationIgnored private var screenSharePublication: LocalTrackPublication?
    #endif

    #if targetEnvironment(macCatalyst) && canImport(ScreenCaptureKit)
    @ObservationIgnored private var macScreenShareBox: AnyObject?
    #endif

    @ObservationIgnored private var sessionEpoch = 0
    @ObservationIgnored private var activeRoomMeetingId: String?
    @ObservationIgnored private var connectTask: Task<Void, Never>?
    /// 系统的麦克风权限框开着，等用户选
    private(set) var askingMicrophone = false

    /// 连接、断开按顺序一个接一个做：共用一个 Room，前一个没收尾就开始下一个会互相打断
    @ObservationIgnored private var mediaTail: Task<Void, Never>?
    @ObservationIgnored private var retryTimeout: Task<Void, Never>?
    @ObservationIgnored private var notesTimeout: Task<Void, Never>?
    @ObservationIgnored private var incomingTone: Task<Void, Never>?
    @ObservationIgnored private var answerTimeout: Task<Void, Never>?
    /// 正在问系统能不能显示这个来电
    @ObservationIgnored private var reportingIncoming: String?
    /// 用户想要的麦克风、摄像头状态：重连后恢复成这样，而不是一律打开麦克风
    @ObservationIgnored private var micWanted = true
    @ObservationIgnored private var cameraWanted = false
    @ObservationIgnored private var notesRecorder: CallNotesRecorder?
    @ObservationIgnored private var routeObserver: NSObjectProtocol?
    @ObservationIgnored private var pendingClaims: [String: CheckedContinuation<ScreenShareClaimResult, Never>] = [:]
    @ObservationIgnored private var claimTimeouts: [String: Task<Void, Never>] = [:]

    private init() {
        #if !targetEnvironment(macCatalyst)
        routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.refreshAudioRoutes() }
        }
        #endif
    }

    // MARK: - 连接与生命周期

    /// 排到前一个连接、断开之后再做
    @discardableResult
    private func enqueueMedia(_ work: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let previous = mediaTail
        let task = Task { @MainActor in
            await previous?.value
            await work()
        }
        mediaTail = task
        return task
    }

    func connect(_ next: NativeHuddleSession) {
        if let cur = session, cur.meetingId == next.meetingId, cur.rtcToken == next.rtcToken {
            session = next
            setMinimized(false, notifyWeb: true)
            return
        }

        CallManager.shared.handledInApp(meetingId: next.meetingId, accepted: true)
        clearIncoming(meetingId: next.meetingId)
        let prevMeetingId = session?.meetingId
        // 同一个通话换了新凭证（重试）：保留麦克风、摄像头、小窗的状态
        let rejoining = prevMeetingId == next.meetingId
        let hadScreenShare = screenShareEnabled
        if let prevMeetingId, !rejoining {
            finishNotes()
            CallManager.shared.callEnded(meetingId: prevMeetingId)
            if hadScreenShare { emit(["type": "releaseScreenShare", "meetingId": prevMeetingId]) }
        }
        let myEpoch = beginEpoch(error: String(localized: "通话已切换"))

        session = next
        connectionState = .connecting
        resetSharing()
        if !rejoining {
            isMinimized = false
            miniBarOffset = .zero
            micWanted = true
            cameraWanted = next.initialVideo
            audioRoute = next.initialVideo ? .speaker : .earpiece
            participants = []
            notices = []
        }
        micEnabled = micWanted
        cameraEnabled = cameraWanted
        // 还在连接时就能看到、切换免提
        audioRoutes = CallManager.shared.availableAudioRoutes()

        connectTask = enqueueMedia { [weak self] in
            await self?.performConnect(next, epoch: myEpoch)
        }
    }

    /// 之前还没做完的连接、共享申请全部作废，返回新的一轮
    private func beginEpoch(error: String) -> Int {
        sessionEpoch += 1
        CallAudio.shared.setRingback(false)
        activeRoomMeetingId = nil
        connectTask?.cancel()
        connectTask = nil
        retryTimeout?.cancel()
        retryTimeout = nil
        failAllPendingClaims(error: error)
        return sessionEpoch
    }

    private func resetSharing() {
        screenShareEnabled = false
        screenShareBusy = false
        screenShare = nil
        takeoverPrompt = nil
        micBusy = false
        cameraBusy = false
    }

    func updateMeta(
        meetingId: String,
        status: String?,
        participantCount: Int?,
        screenSharerName: String?,
        canEndAll: Bool?,
        names: [String: String]? = nil,
        notesNotice: String? = nil,
        notesByOther: Bool = false
    ) {
        guard var cur = session, cur.meetingId == meetingId else { return }
        if let status, !status.isEmpty { cur.status = status }
        if let participantCount, participantCount >= 0 { cur.serverParticipantCount = participantCount }
        if cur.status == "active", participantCount ?? 0 > 1 { CallManager.shared.callConnected(meetingId: meetingId) }
        if let screenSharerName {
            cur.screenSharerName = screenSharerName.isEmpty ? nil : screenSharerName
            // 对方已经停止共享或离开：不用再问要不要接管
            if screenSharerName.isEmpty { takeoverPrompt = nil }
        }
        if let names, !names.isEmpty { cur.names.merge(names) { $1 } }
        if let canEndAll { cur.canEndAll = canEndAll }
        if let notesNotice {
            cur.notesNotice = notesNotice
            cur.notesByOther = notesByOther
        }
        session = cur
        // 只在这里停：开始要等声音设好（performConnect）
        if cur.status != "ringing" { CallAudio.shared.setRingback(false) }
    }

    func setMinimized(_ minimized: Bool, meetingId: String? = nil, notifyWeb: Bool = true) {
        guard let cur = session else { return }
        if let meetingId, !meetingId.isEmpty, cur.meetingId != meetingId { return }
        if isMinimized == minimized { return }
        isMinimized = minimized
        if notifyWeb {
            emit(["type": "minimized", "meetingId": cur.meetingId, "minimized": minimized])
        }
    }

    /// 挂断当前通话（或响应 Web / CallKit 触发的断开）
    func disconnect(meetingId: String? = nil, notifyWeb: Bool, userInitiated: Bool = false) {
        if let meetingId, !meetingId.isEmpty, session?.meetingId != meetingId { return }
        guard let active = session else { return }
        endSession(active)
        if notifyWeb {
            emit([
                "type": "disconnected",
                "meetingId": active.meetingId,
                "userInitiated": userInitiated,
            ])
        }
    }

    /// 收起界面，再按顺序释放媒体
    private func endSession(_ active: NativeHuddleSession) {
        finishNotes()
        _ = beginEpoch(error: String(localized: "通话已结束"))
        session = nil
        connectionState = .idle
        isMinimized = false
        micEnabled = true
        cameraEnabled = false
        resetSharing()
        clearIncoming()
        participants = []
        notices = []
        notesBusy = false
        CallManager.shared.callEnded(meetingId: active.meetingId)
        enqueueMedia { [weak self] in
            await self?.teardownMedia()
            // 后面已经排了新的通话时，声音留给它
            if self?.session == nil { await CallAudio.shared.end() }
        }
    }

    /// 退出登录、切换账号或网页进程重启：网页已经不能告诉服务器，这里直接通知服务器离开，
    /// 不然要等 75 秒没有心跳，对方才看到这边走了
    func disconnectAll(leaving api: CloudAPI?) {
        guard let active = session else { return }
        endSession(active)
        guard let api else { return }
        let path = "/o/\(CloudAPI.segment(active.orgId))/im/channels/\(CloudAPI.segment(active.channelId))/meetings/\(CloudAPI.segment(active.meetingId))/leave"
        Task { try? await api.perform("POST", path, body: ["rtcIdentity": active.rtcIdentity]) }
    }

    /// 群会议发起人结束全员通话
    func endCallForAll() {
        guard let active = session, active.canEndAll else { return }
        endSession(active)
        emit(["type": "endAll", "meetingId": active.meetingId])
    }

    /// 重试：断开时服务器已经把这边标成离开，旧凭证也可能过期，所以由网页重新加入（新的凭证），再走一遍 connect
    func retryConnect() {
        guard let cur = session, case .error = connectionState else { return }
        connectionState = .connecting
        emit(["type": "retry", "meetingId": cur.meetingId])
        retryTimeout?.cancel()
        retryTimeout = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(20))
            guard !Task.isCancelled else { return }
            self?.retryFailed(meetingId: cur.meetingId, error: String(localized: "连不上通话服务，请检查网络后重试"))
        }
    }

    /// 网页重新加入失败
    func retryFailed(meetingId: String, error: String) {
        // 已经开始新的连接（retryTimeout 清掉了）时不理会
        guard session?.meetingId == meetingId, retryTimeout != nil else { return }
        retryTimeout?.cancel()
        retryTimeout = nil
        connectionState = .error(error)
    }

    // MARK: - 媒体控制

    func toggleMicrophone() {
        guard let session, connectionState == .connected, !micBusy else { return }
        setMicrophone(!micEnabled)
        // 锁屏、灵动岛上的静音按钮跟着变
        CallManager.shared.syncMuted(meetingId: session.meetingId, muted: !micWanted)
    }

    /// 系统界面、耳机上按了静音
    func systemSetMuted(_ muted: Bool, meetingId: String) {
        guard session?.meetingId == meetingId, micWanted == muted else { return }
        // 还没连上：记下来，连上后按这个来
        guard connectionState == .connected else { micWanted = !muted; micEnabled = !muted; return }
        setMicrophone(!muted)
    }

    private func setMicrophone(_ target: Bool) {
        #if canImport(LiveKit)
        guard let room else { return }
        let epoch = sessionEpoch
        micBusy = true
        micWanted = target
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                _ = try await room.localParticipant.setMicrophone(enabled: target)
            } catch {
                Self.log.error("Toggle microphone failed: \(error.localizedDescription, privacy: .public)")
                if self.sessionEpoch == epoch { self.showNotice(HuddleErrorText.microphone(error)) }
            }
            guard self.sessionEpoch == epoch else { return }
            self.micBusy = false
            self.rebuildTracks()
        }
        #endif
    }

    func toggleCamera() {
        #if canImport(LiveKit)
        guard let room, session != nil, connectionState == .connected, !cameraBusy else { return }
        let target = !cameraEnabled
        let epoch = sessionEpoch
        cameraBusy = true
        cameraWanted = target
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                _ = try await room.localParticipant.setCamera(enabled: target)
            } catch {
                Self.log.error("Toggle camera failed: \(error.localizedDescription, privacy: .public)")
                if self.sessionEpoch == epoch {
                    self.cameraWanted = false
                    self.showNotice(HuddleErrorText.camera(error))
                }
            }
            guard self.sessionEpoch == epoch else { return }
            self.cameraBusy = false
            self.rebuildTracks()
        }
        #endif
    }

    func switchCameraPosition() {
        #if canImport(LiveKit) && !targetEnvironment(macCatalyst)
        guard let room,
              let track = room.localParticipant.firstCameraPublication?.track as? LocalVideoTrack,
              let capturer = track.capturer as? CameraCapturer else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                _ = try await capturer.switchCameraPosition()
            } catch {
                self.showNotice(HuddleErrorText.camera(error))
            }
        }
        #endif
    }

    /// 免提开关：关掉时回到蓝牙耳机（连着的话）或听筒
    func toggleSpeaker() {
        let routes = CallManager.shared.availableAudioRoutes()
        guard routes.count > 1 else { return }
        selectAudioRoute(audioRoute != .speaker ? .speaker : routes.contains(.bluetooth) ? .bluetooth : .earpiece)
    }

    func selectAudioRoute(_ route: CallManager.AudioRoute) {
        guard session != nil else { return }
        applyAudioRoute(route)
    }

    // MARK: - 来电

    /// 网页收到来电：先交给系统的来电界面，系统显示不了时才自己画
    func showIncoming(_ call: NativeIncomingCall) {
        guard session?.meetingId != call.meetingId, incoming?.meetingId != call.meetingId,
              reportingIncoming != call.meetingId else { return }
        reportingIncoming = call.meetingId
        CallManager.shared.reportIncoming(call) { [weak self] shown in
            guard let self, self.reportingIncoming == call.meetingId else { return }
            self.reportingIncoming = nil
            if !shown { self.presentIncoming(call) }
        }
    }

    private func presentIncoming(_ call: NativeIncomingCall) {
        clearIncoming()
        incoming = call
        incomingTone = Task { @MainActor in
            while !Task.isCancelled {
                CallAudio.playWaitingTone()
                try? await Task.sleep(for: .seconds(4))
            }
        }
    }

    /// 网页说这个来电不用再响了：对方取消、超时、在别处接听，或者正在这里接听
    func incomingEnded(meetingId: String) {
        if reportingIncoming == meetingId { reportingIncoming = nil }
        CallManager.shared.incomingEnded(meetingId: meetingId)
        if !answering { clearIncoming(meetingId: meetingId) }
    }

    /// 接听没成功（通话已经结束、断网）
    func answerFailed(meetingId: String, message: String) {
        clearIncoming(meetingId: meetingId)
        if session == nil { CallManager.shared.cloud?.report(message) } else { showNotice(message) }
    }

    /// 接听、拒绝、对方取消、超时，或系统来电界面接手
    func clearIncoming(meetingId: String? = nil) {
        if let meetingId, incoming?.meetingId != meetingId { return }
        incomingTone?.cancel()
        incomingTone = nil
        answerTimeout?.cancel()
        answerTimeout = nil
        answering = false
        incoming = nil
    }

    /// 接听由网页做：先加入新通话，成功了才离开现在这个
    func answerIncoming(accept: Bool) {
        guard let call = incoming, !answering else { return }
        if accept {
            // 界面留到新通话接上，不会先闪回原来的页面
            incomingTone?.cancel()
            incomingTone = nil
            answering = true
            answerTimeout = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(20))
                guard !Task.isCancelled else { return }
                self?.answerFailed(meetingId: call.meetingId, message: String(localized: "连不上通话服务，请检查网络后重试"))
            }
        } else {
            clearIncoming()
            CallManager.shared.handledInApp(meetingId: call.meetingId, accepted: false)
        }
        emit(["type": accept ? "acceptIncoming" : "declineIncoming", "meetingId": call.meetingId])
    }

    private func applyAudioRoute(_ route: CallManager.AudioRoute) {
        #if !targetEnvironment(macCatalyst)
        CallManager.shared.setAudioRoute(route)
        audioRoute = route
        audioRoutes = CallManager.shared.availableAudioRoutes()
        #endif
    }

    /// 声音引擎开始工作、CallKit 激活声音以后，系统会按默认的来，再设一次
    func reapplyAudioRoute() {
        guard session != nil else { return }
        applyAudioRoute(audioRoute)
    }

    /// 插拔、连断耳机：按钮显示实际的输出
    private func refreshAudioRoutes() {
        guard session != nil, connectionState == .connected else { return }
        audioRoutes = CallManager.shared.availableAudioRoutes()
        audioRoute = CallManager.shared.currentAudioRoute()
    }

    // MARK: - 通话纪要

    var notesLabel: String {
        if notesRecording { return String(localized: "停止并整理纪要") }
        return session?.notesByOther == true ? String(localized: "正在记录纪要") : String(localized: "记录纪要")
    }

    /// 接通以后才能记录；已经有人在记录时等着看分享就行
    var canToggleNotes: Bool {
        guard let cur = session, !notesBusy else { return false }
        return notesRecording || (connectionState == .connected && cur.status == "active" && !cur.notesByOther)
    }

    /// 谁在记录由服务器定，停止后的整理和分享也在服务器上做；这里只录双方的声音
    func toggleNotes() {
        guard let cur = session, !notesBusy, notesRecording || (connectionState == .connected && !cur.notesByOther) else { return }
        if !notesRecording, MeetingRecorder.shared.state != .idle {
            showNotice(String(localized: "正在录另一场会议，先停止那边的录音"))
            return
        }
        notesBusy = true
        let stopping = notesRecording
        // 先收尾再通知网页：最后一段已经进了上传队列
        if stopping { finishNotes() }
        emit(["type": stopping ? "notesStop" : "notesStart", "meetingId": cur.meetingId])
        notesTimeout?.cancel()
        notesTimeout = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(30))
            guard !Task.isCancelled else { return }
            self?.notesBusy = false
        }
    }

    /// 网页建好了会议笔记：开始录。返回是否真的开始了
    func startNotes(meetingId: String, noteMeetingId: String, message: String?) {
        guard session?.meetingId == meetingId, connectionState == .connected, !noteMeetingId.isEmpty else {
            notesResult(meetingId: meetingId, message: nil)
            return
        }
        guard notesRecorder == nil, let recorder = CallNotesRecorder(noteMeetingId: noteMeetingId) else {
            notesResult(meetingId: meetingId, message: String(localized: "无法开始录音（麦克风可能正被其他 App 占用）"))
            // 没录成：让出来，别人可以记录
            if notesRecorder == nil { emit(["type": "notesStop", "meetingId": meetingId, "silent": true]) }
            return
        }
        notesRecorder = recorder
        notesRecording = true
        notesResult(meetingId: meetingId, message: message)
    }

    /// 网页那边做完了（成功或出错）
    func notesResult(meetingId: String, message: String?) {
        guard session?.meetingId == meetingId else { return }
        notesTimeout?.cancel()
        notesTimeout = nil
        notesBusy = false
        if let message, !message.isEmpty { showNotice(message) }
    }

    private func finishNotes() {
        notesTimeout?.cancel()
        notesTimeout = nil
        notesRecorder?.finish()
        notesRecorder = nil
        notesRecording = false
    }

    // MARK: - 屏幕共享（仅 Mac Catalyst 18.2+，纯画面无音频）

    func toggleScreenShare() {
        guard let cur = session else { return }
        guard Self.platformSupportsScreenShare, cur.canScreenShare else { return }
        guard !screenShareBusy else { return }
        if screenShareEnabled {
            Task { @MainActor [weak self] in
                await self?.stopLocalScreenShare(notifyServer: true)
            }
        } else {
            Task { @MainActor [weak self] in
                await self?.beginMacScreenShare(force: false)
            }
        }
    }

    func confirmScreenShareTakeover() {
        takeoverPrompt = nil
        Task { @MainActor [weak self] in
            await self?.beginMacScreenShare(force: true)
        }
    }

    func dismissScreenShareTakeover() {
        takeoverPrompt = nil
    }

    /// 服务端通知本地屏幕共享被他人接管：立即停止采集并取消推流
    func handleScreenShareRevoked(meetingId: String, by: String) {
        guard session?.meetingId == meetingId else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.stopLocalScreenShare(notifyServer: false)
            let name = by.isEmpty ? String(localized: "其他成员") : by
            self.showNotice(String(localized: "\(name) 已接管屏幕共享"))
        }
    }

    /// Web 返回 screen-share/claim 鉴权与锁占用结果
    func resolveScreenShareClaim(
        requestId: String,
        ok: Bool,
        conflict: Bool,
        currentSharerName: String?,
        error: String?
    ) {
        claimTimeouts.removeValue(forKey: requestId)?.cancel()
        guard let cont = pendingClaims.removeValue(forKey: requestId) else { return }
        cont.resume(returning: ScreenShareClaimResult(
            ok: ok,
            conflict: conflict,
            currentSharerName: currentSharerName,
            error: error
        ))
    }

    private func claimScreenShareOnServer(meetingId: String, force: Bool) async -> ScreenShareClaimResult {
        let requestId = UUID().uuidString
        return await withCheckedContinuation { cont in
            pendingClaims[requestId] = cont
            claimTimeouts[requestId] = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(10))
                guard let self, let pending = self.pendingClaims.removeValue(forKey: requestId) else { return }
                self.claimTimeouts.removeValue(forKey: requestId)
                pending.resume(returning: ScreenShareClaimResult(
                    ok: false,
                    conflict: false,
                    currentSharerName: nil,
                    error: String(localized: "申请屏幕共享超时，请重试")
                ))
            }
            emit([
                "type": "claimScreenShare",
                "meetingId": meetingId,
                "requestId": requestId,
                "force": force,
            ])
        }
    }

    private func failAllPendingClaims(error: String) {
        for task in claimTimeouts.values { task.cancel() }
        claimTimeouts.removeAll()
        let pending = pendingClaims
        pendingClaims.removeAll()
        for cont in pending.values {
            cont.resume(returning: ScreenShareClaimResult(ok: false, conflict: false, currentSharerName: nil, error: error))
        }
    }

    /// 先让用户选窗口，选好了才向服务器申请共享：不然还没选，别人那边已经显示「正在共享」
    private func beginMacScreenShare(force: Bool) async {
        #if targetEnvironment(macCatalyst) && canImport(ScreenCaptureKit) && canImport(LiveKit)
        guard #available(macCatalyst 18.2, *) else { return }
        guard let cur = session, room != nil, connectionState == .connected else { return }
        if !force, let sharer = cur.screenSharerName, !sharer.isEmpty {
            takeoverPrompt = NativeScreenShareTakeoverPrompt(sharerName: sharer)
            return
        }
        let myEpoch = sessionEpoch
        let meetingId = cur.meetingId

        let controller = getOrCreateMacScreenShareController()
        controller.onFilterSelected = { [weak self] filter, width, height in
            Task { @MainActor [weak self] in
                await self?.publishMacScreenFilter(filter, width: width, height: height, force: force, epoch: myEpoch, meetingId: meetingId)
            }
        }
        controller.onStreamStopped = { [weak self] errorMessage in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let wasSharing = self.screenShareEnabled
                await self.stopLocalScreenShare(notifyServer: wasSharing)
                if let errorMessage, !errorMessage.isEmpty { self.showNotice(errorMessage) }
            }
        }
        controller.presentPicker()
        #endif
    }

    #if targetEnvironment(macCatalyst) && canImport(ScreenCaptureKit) && canImport(LiveKit)
    @available(macCatalyst 18.2, *)
    private func getOrCreateMacScreenShareController() -> MacScreenShareController {
        if let existing = macScreenShareBox as? MacScreenShareController {
            return existing
        }
        let created = MacScreenShareController()
        macScreenShareBox = created
        return created
    }

    @available(macCatalyst 18.2, *)
    private func publishMacScreenFilter(
        _ filter: SCContentFilter,
        width: Int,
        height: Int,
        force: Bool,
        epoch: Int,
        meetingId: String
    ) async {
        guard sessionEpoch == epoch, session?.meetingId == meetingId, let room else {
            await getOrCreateMacScreenShareController().stop()
            return
        }
        let controller = getOrCreateMacScreenShareController()
        // 已在共享中且用户在系统菜单栏切换了共享窗口/屏幕：直接更新 filter
        if screenShareEnabled, controller.isStreaming {
            do {
                try await controller.updateFilter(filter, width: width, height: height)
                return
            } catch {
                Self.log.error("Failed to update screen share filter: \(error.localizedDescription, privacy: .public)")
                await stopLocalScreenShare(notifyServer: true)
                showNotice(String(localized: "无法启动屏幕共享，请重试"))
                return
            }
        }

        guard !screenShareBusy else { return }
        screenShareBusy = true
        defer { if sessionEpoch == epoch { screenShareBusy = false } }
        let claim = await claimScreenShareOnServer(meetingId: meetingId, force: force)
        guard sessionEpoch == epoch, session?.meetingId == meetingId else {
            await controller.stop()
            if claim.ok { emit(["type": "releaseScreenShare", "meetingId": meetingId]) }
            return
        }
        guard claim.ok else {
            await controller.stop()
            if claim.conflict {
                // 选窗口的时候别人先开始了
                takeoverPrompt = NativeScreenShareTakeoverPrompt(
                    sharerName: claim.currentSharerName ?? session?.screenSharerName ?? String(localized: "其他成员"))
            } else if let err = claim.error, !err.isEmpty {
                showNotice(err)
            }
            return
        }

        do {
            let options = BufferCaptureOptions(
                dimensions: Dimensions(width: Int32(width), height: Int32(height)),
                fps: 24
            )
            let track = await LocalVideoTrack.createBufferTrack(
                name: Track.screenShareVideoName,
                source: .screenShareVideo,
                options: options
            )
            guard sessionEpoch == epoch, session?.meetingId == meetingId,
                  let capturer = track.capturer as? BufferCapturer else {
                await controller.stop()
                emit(["type": "releaseScreenShare", "meetingId": meetingId])
                return
            }
            try await controller.startStream(filter: filter, width: width, height: height, capturer: capturer)
            let publishOptions = VideoPublishOptions(
                simulcast: false,
                degradationPreference: .maintainResolution
            )
            let publication = try await room.localParticipant.publish(videoTrack: track, options: publishOptions)
            guard sessionEpoch == epoch, session?.meetingId == meetingId else {
                try? await room.localParticipant.unpublish(publication: publication)
                await controller.stop()
                emit(["type": "releaseScreenShare", "meetingId": meetingId])
                return
            }
            screenSharePublication = publication
            screenShareEnabled = true
            rebuildTracks()
        } catch {
            Self.log.error("Failed to start Mac screen share: \(error.localizedDescription, privacy: .public)")
            await controller.stop()
            emit(["type": "releaseScreenShare", "meetingId": meetingId])
            showNotice(String(localized: "无法启动屏幕共享，请重试"))
        }
    }
    #endif

    private func stopLocalScreenShare(notifyServer: Bool) async {
        let activeMeetingId = session?.meetingId
        let wasSharing = screenShareEnabled
        screenShareEnabled = false

        #if targetEnvironment(macCatalyst) && canImport(ScreenCaptureKit)
        if #available(macCatalyst 18.2, *), let controller = macScreenShareBox as? MacScreenShareController {
            await controller.stop()
        }
        #endif

        #if canImport(LiveKit)
        if let room {
            if let pub = screenSharePublication {
                screenSharePublication = nil
                try? await room.localParticipant.unpublish(publication: pub)
            } else if let pub = room.localParticipant.firstScreenSharePublication as? LocalTrackPublication {
                try? await room.localParticipant.unpublish(publication: pub)
            }
            rebuildTracks()
        }
        #endif

        if notifyServer && wasSharing, let activeMeetingId {
            emit(["type": "releaseScreenShare", "meetingId": activeMeetingId])
        }
    }

    // MARK: - 内部 LiveKit 连接与轨道同步

    private func performConnect(_ next: NativeHuddleSession, epoch: Int) async {
        #if canImport(LiveKit)
        guard sessionEpoch == epoch else { return }
        await teardownMedia()
        // 先问麦克风再连接：权限框开着时 WebRTC 的声音线程停在那里，约 15 秒后服务器会当作连接失败断开。
        // 不允许也照样连接（只听），提示由后面打开麦克风时给出
        if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
            askingMicrophone = true
            _ = await AVCaptureDevice.requestAccess(for: .audio)
            askingMicrophone = false
        }
        guard sessionEpoch == epoch, !Task.isCancelled else { return }

        let room = getOrCreateRoom()
        // 1:1 通话报给系统：锁屏、灵动岛上能看到和挂断，手机电话打进来时由系统协调
        let managed = next.isDirect ? await CallManager.shared.startInSystem(next) : CallManager.shared.answeredInSystem(next.meetingId)
        guard sessionEpoch == epoch, !Task.isCancelled else { return }
        await CallAudio.shared.begin(managed: managed)
        guard sessionEpoch == epoch, !Task.isCancelled else { return }
        applyAudioRoute(audioRoute)
        // 对方那边已经在响了，不等媒体连上
        if next.isDirect, session?.status == "ringing" { CallAudio.shared.setRingback(true) }

        do {
            try await room.connect(url: next.rtcUrl, token: next.rtcToken)
            // 期间挂断或换了通话：后面排着的断开、连接会收尾，这里先离开这个房间
            guard sessionEpoch == epoch, !Task.isCancelled else {
                await room.disconnect()
                return
            }
            activeRoomMeetingId = next.meetingId
            connectionState = .connected
            CallManager.shared.completeAnswer(meetingId: next.meetingId, ok: true)
            CallAudio.shared.expectActivation()
            emit(["type": "connected", "meetingId": next.meetingId])
        } catch {
            guard sessionEpoch == epoch else { return }
            activeRoomMeetingId = nil
            Self.log.error("LiveKit connect failed: \(error.localizedDescription, privacy: .public)")
            fail(next, HuddleErrorText.connection(error))
            CallManager.shared.completeAnswer(meetingId: next.meetingId, ok: false)
            return
        }
        // 不占着排队：第一次用麦克风会弹权限框，这时挂断也要马上断开
        Task { @MainActor [weak self] in await self?.openDevices(room, epoch: epoch) }
        #else
        fail(next, String(localized: "当前构建未包含原生音视频模块"))
        #endif
    }

    #if canImport(LiveKit)
    private func openDevices(_ room: Room, epoch: Int) async {
        if micWanted {
            do {
                _ = try await room.localParticipant.setMicrophone(enabled: true)
            } catch {
                Self.log.error("Enable microphone failed: \(error.localizedDescription, privacy: .public)")
                if sessionEpoch == epoch { showNotice(HuddleErrorText.microphone(error)) }
            }
        }
        guard sessionEpoch == epoch else { return }
        applyAudioRoute(audioRoute)

        if cameraWanted {
            do {
                _ = try await room.localParticipant.setCamera(enabled: true)
            } catch {
                Self.log.error("Enable camera failed: \(error.localizedDescription, privacy: .public)")
                if sessionEpoch == epoch {
                    cameraWanted = false
                    showNotice(HuddleErrorText.camera(error))
                }
            }
        }
        guard sessionEpoch == epoch else { return }

        #if !targetEnvironment(macCatalyst)
        canSwitchCamera = (try? await CameraCapturer.canSwitchPosition()) ?? false
        #else
        canSwitchCamera = false
        #endif
        guard sessionEpoch == epoch else { return }
        rebuildTracks()
    }
    #endif

    private func fail(_ active: NativeHuddleSession, _ message: String) {
        finishNotes()
        resetSharing()
        CallAudio.shared.setRingback(false)
        connectionState = .error(message)
        emit(["type": "error", "meetingId": active.meetingId, "error": message])
    }

    private func teardownMedia() async {
        #if targetEnvironment(macCatalyst) && canImport(ScreenCaptureKit)
        if #available(macCatalyst 18.2, *), let controller = macScreenShareBox as? MacScreenShareController {
            await controller.stop()
        }
        #endif

        #if canImport(LiveKit)
        screenSharePublication = nil
        if let room, room.connectionState != .disconnected {
            await room.disconnect()
        }
        #endif
    }

    #if canImport(LiveKit)
    private func getOrCreateRoom() -> Room {
        if let room { return room }
        let bridge = NativeHuddleRoomBridge(owner: self)
        let options = RoomOptions(adaptiveStream: true, dynacast: true)
        let created = Room(delegate: bridge, roomOptions: options)
        delegateBridge = bridge
        room = created
        return created
    }

    /// Room 是共用的：只认当前通话连上以后的状态，连接过程由 performConnect 负责
    fileprivate func handleConnectionStateChange(_ state: ConnectionState) {
        guard let session, activeRoomMeetingId == session.meetingId else { return }
        switch state {
        case .connected:
            connectionState = .connected
            rebuildTracks()
        case .reconnecting:
            connectionState = .reconnecting
        default:
            break
        }
    }

    fileprivate func handleUnexpectedDisconnect(error: LiveKitError?) {
        guard let active = session, activeRoomMeetingId == active.meetingId else { return }
        activeRoomMeetingId = nil
        Self.log.error("LiveKit disconnected: \(error?.localizedDescription ?? "-", privacy: .public)")
        // 正在共享时把共享让出来，不然别人要等心跳过期才能共享
        let wasSharing = screenShareEnabled
        fail(active, HuddleErrorText.connection(error))
        if wasSharing { emit(["type": "releaseScreenShare", "meetingId": active.meetingId]) }
        enqueueMedia { [weak self] in await self?.teardownMedia() }
    }

    fileprivate func rebuildTracks() {
        guard let room, let session, activeRoomMeetingId == session.meetingId else { return }
        let local = room.localParticipant
        let remotes = room.remoteParticipants.values.sorted {
            ($0.identity?.stringValue ?? "") < ($1.identity?.stringValue ?? "")
        }
        let allParticipants: [Participant] = [local] + remotes

        var nextSlots: [NativeHuddleParticipantSlot] = []
        var nextScreen: NativeHuddleScreenSlot?

        for p in allParticipants {
            let isLocal = (p === local)
            let identity = p.identity?.stringValue ?? (isLocal ? session.rtcIdentity : UUID().uuidString)
            let actor = String(identity.split(separator: "#").first ?? "")
            let displayName = (p.name?.isEmpty == false ? p.name : nil) ?? session.names[actor] ?? String(localized: "其他成员")
            let camTrack = p.firstCameraVideoTrack
            let micMuted = !p.isMicrophoneEnabled()

            if let screenTrack = p.firstScreenShareVideoTrack {
                nextScreen = NativeHuddleScreenSlot(
                    id: "\(identity)-screen",
                    identity: identity,
                    name: displayName,
                    isLocal: isLocal,
                    videoTrack: screenTrack
                )
            }

            nextSlots.append(NativeHuddleParticipantSlot(
                id: identity,
                identity: identity,
                name: displayName,
                isLocal: isLocal,
                isSpeaking: p.isSpeaking,
                micMuted: micMuted,
                videoTrack: camTrack
            ))
        }

        participants = nextSlots
        if nextSlots.count > 1 {
            CallAudio.shared.setRingback(false)
            CallManager.shared.callConnected(meetingId: session.meetingId)
        }
        screenShare = nextScreen
        if !micBusy { micEnabled = local.isMicrophoneEnabled() }
        if !cameraBusy { cameraEnabled = local.isCameraEnabled() }
        screenShareEnabled = local.isScreenShareEnabled()
    }
    #endif

    func showNotice(_ message: String) {
        guard !message.isEmpty, !notices.contains(where: { $0.text == message }) else { return }
        let item = NativeHuddleNotice(text: message)
        notices = Array(notices.suffix(2)) + [item]
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(6))
            self?.notices.removeAll { $0.id == item.id }
        }
    }

    private func emit(_ payload: [String: Any]) {
        onEvent?(payload)
    }
}

// MARK: - LiveKit RoomDelegate 桥（隔离 Sendable 回调回切主线程）

#if canImport(LiveKit)
private final class NativeHuddleRoomBridge: RoomDelegate, @unchecked Sendable {
    private weak var owner: NativeHuddleManager?

    init(owner: NativeHuddleManager) {
        self.owner = owner
    }

    func room(_ room: Room, didUpdateConnectionState connectionState: ConnectionState, from oldConnectionState: ConnectionState) {
        Task { @MainActor [weak self] in
            self?.owner?.handleConnectionStateChange(connectionState)
        }
    }

    func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        Task { @MainActor [weak self] in
            self?.owner?.handleUnexpectedDisconnect(error: error)
        }
    }

    func room(_ room: Room, participantDidConnect participant: RemoteParticipant) {
        refresh()
    }

    func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) {
        refresh()
    }

    func room(_ room: Room, didUpdateSpeakingParticipants participants: [Participant]) {
        refresh()
    }

    func room(_ room: Room, participant: Participant, didUpdateName name: String) {
        refresh()
    }

    func room(_ room: Room, participant: LocalParticipant, didPublishTrack publication: LocalTrackPublication) {
        refresh()
    }

    func room(_ room: Room, participant: LocalParticipant, didUnpublishTrack publication: LocalTrackPublication) {
        refresh()
    }

    func room(_ room: Room, participant: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        refresh()
    }

    func room(_ room: Room, participant: RemoteParticipant, didUnsubscribeTrack publication: RemoteTrackPublication) {
        refresh()
    }

    func room(_ room: Room, participant: Participant, trackPublication: TrackPublication, didUpdateIsMuted isMuted: Bool) {
        refresh()
    }

    private func refresh() {
        Task { @MainActor [weak self] in
            self?.owner?.rebuildTracks()
        }
    }
}
#endif

// MARK: - Mac Catalyst ScreenCaptureKit 屏幕/窗口纯画面采集（D13：capturesAudio = false）

#if targetEnvironment(macCatalyst) && canImport(ScreenCaptureKit) && canImport(LiveKit)
@available(macCatalyst 18.2, *)
private final class MacScreenShareController: NSObject, SCContentSharingPickerObserver, SCStreamDelegate, SCStreamOutput, @unchecked Sendable {
    private static let log = Logger(subsystem: "com.ardelva.app", category: "MacScreenShare")
    private let captureQueue = DispatchQueue(label: "com.ardelva.huddle.screencapture", qos: .userInteractive)
    private let capturerLock = OSAllocatedUnfairLock<BufferCapturer?>(initialState: nil)

    private var stream: SCStream?
    private var pickerActive = false

    var onFilterSelected: ((SCContentFilter, Int, Int) -> Void)?
    private var terminateObserver: NSObjectProtocol?
    var onStreamStopped: ((String?) -> Void)?

    var isStreaming: Bool { stream != nil }

    @MainActor
    func presentPicker() {
        let picker = SCContentSharingPicker.shared
        var config = SCContentSharingPickerConfiguration()
        config.allowedPickerModes = [.singleWindow, .singleDisplay, .singleApplication]
        config.allowsChangingSelectedContent = true
        picker.defaultConfiguration = config
        if !pickerActive {
            picker.add(self)
            pickerActive = true
            // 选窗口的面板是系统的进程画的：App 退出时不收起，它会一直留在屏幕上
            terminateObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.willTerminateNotification, object: nil, queue: .main
            ) { _ in SCContentSharingPicker.shared.isActive = false }
        }
        picker.isActive = true
        picker.present()
    }

    @MainActor
    func startStream(filter: SCContentFilter, width: Int, height: Int, capturer: BufferCapturer) async throws {
        await stopStreamOnly()
        capturerLock.withLock { $0 = capturer }

        let config = makeStreamConfiguration(width: width, height: height)
        let newStream = SCStream(filter: filter, configuration: config, delegate: self)
        try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: captureQueue)
        do {
            try await newStream.startCapture()
            stream = newStream
        } catch {
            capturerLock.withLock { $0 = nil }
            try? newStream.removeStreamOutput(self, type: .screen)
            throw error
        }
    }

    @MainActor
    func updateFilter(_ filter: SCContentFilter, width: Int, height: Int) async throws {
        guard let stream else { return }
        try await stream.updateContentFilter(filter)
        try await stream.updateConfiguration(makeStreamConfiguration(width: width, height: height))
    }

    @MainActor
    func stop() async {
        await stopStreamOnly()
        if pickerActive {
            let picker = SCContentSharingPicker.shared
            picker.remove(self)
            picker.isActive = false
            pickerActive = false
            if let terminateObserver { NotificationCenter.default.removeObserver(terminateObserver) }
            terminateObserver = nil
        }
    }

    @MainActor
    private func stopStreamOnly() async {
        capturerLock.withLock { $0 = nil }
        guard let active = stream else { return }
        stream = nil
        try? await active.stopCapture()
        try? active.removeStreamOutput(self, type: .screen)
    }

    private func makeStreamConfiguration(width: Int, height: Int) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.scalesToFit = true
        config.showsCursor = true
        // D13：仅共享桌面/窗口画面，不共享系统音频
        config.capturesAudio = false
        config.minimumFrameInterval = CMTime(value: 1, timescale: 24)
        config.queueDepth = 5
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        return config
    }

    private static func targetDimensions(for filter: SCContentFilter) -> (Int, Int) {
        let rect = filter.contentRect
        let scale = max(1.0, CGFloat(filter.pointPixelScale))
        var rawW = rect.width * scale
        var rawH = rect.height * scale
        if rawW < 64 || rawH < 64 {
            rawW = 1920
            rawH = 1080
        }
        let maxW: CGFloat = 1920
        let maxH: CGFloat = 1080
        let ratio = min(1.0, min(maxW / rawW, maxH / rawH))
        let w = max(320, Int((rawW * ratio).rounded(.down)) & ~1)
        let h = max(180, Int((rawH * ratio).rounded(.down)) & ~1)
        return (w, h)
    }

    // MARK: - SCContentSharingPickerObserver

    func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        let (width, height) = Self.targetDimensions(for: filter)
        Task { @MainActor [weak self] in
            self?.onFilterSelected?(filter, width, height)
        }
    }

    func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            if !self.isStreaming {
                await self.stop()
            }
        }
    }

    func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Self.log.error("SCContentSharingPicker failed: \(error.localizedDescription, privacy: .public)")
        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.stop()
            self.onStreamStopped?(String(localized: "无法启动屏幕共享，请重试"))
        }
    }

    // MARK: - SCStreamDelegate

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        Self.log.info("SCStream stopped: \(error.localizedDescription, privacy: .public)")
        Task { @MainActor [weak self] in
            guard let self, self.stream === stream else { return }
            await self.stop()
            self.onStreamStopped?(nil)
        }
    }

    // MARK: - SCStreamOutput

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid else { return }
        guard let attachmentsArray = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let attachments = attachmentsArray.first,
              let statusRaw = attachments[SCStreamFrameInfo.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw),
              status == .complete else { return }
        guard let capturer = capturerLock.withLock({ $0 }) else { return }
        capturer.capture(sampleBuffer)
    }
}
#endif
