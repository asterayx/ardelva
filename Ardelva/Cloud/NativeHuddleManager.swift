import AVFoundation
import Foundation
import os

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
    private(set) var notice: String?
    var takeoverPrompt: NativeScreenShareTakeoverPrompt?

    /// TeamWebHost 注入的事件回传通道（Swift -> JS CustomEvent `ardelva-native-huddle`）
    @ObservationIgnored var onEvent: (([String: Any]) -> Void)?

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
    @ObservationIgnored private var noticeTask: Task<Void, Never>?
    @ObservationIgnored private var pendingClaims: [String: CheckedContinuation<ScreenShareClaimResult, Never>] = [:]
    @ObservationIgnored private var claimTimeouts: [String: Task<Void, Never>] = [:]

    private init() {}

    // MARK: - 连接与生命周期

    func connect(_ next: NativeHuddleSession) {
        if let cur = session, cur.meetingId == next.meetingId, cur.rtcToken == next.rtcToken {
            session = next
            setMinimized(false, notifyWeb: true)
            return
        }

        let prevMeetingId = session?.meetingId
        let hadScreenShare = screenShareEnabled
        sessionEpoch += 1
        let myEpoch = sessionEpoch
        activeRoomMeetingId = nil
        connectTask?.cancel()
        failAllPendingClaims(error: String(localized: "通话已切换"))

        session = next
        isMinimized = false
        connectionState = .connecting
        micEnabled = true
        cameraEnabled = next.initialVideo
        screenShareEnabled = false
        screenShareBusy = false
        participants = []
        screenShare = nil
        notice = nil
        takeoverPrompt = nil

        if hadScreenShare, let prevMeetingId, prevMeetingId != next.meetingId {
            emit(["type": "releaseScreenShare", "meetingId": prevMeetingId])
        }

        connectTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performConnect(next, epoch: myEpoch)
        }
    }

    func updateMeta(
        meetingId: String,
        status: String?,
        participantCount: Int?,
        screenSharerName: String?,
        canEndAll: Bool?
    ) {
        guard var cur = session, cur.meetingId == meetingId else { return }
        if let status, !status.isEmpty { cur.status = status }
        if let participantCount, participantCount >= 0 { cur.serverParticipantCount = participantCount }
        if let screenSharerName {
            cur.screenSharerName = screenSharerName.isEmpty ? nil : screenSharerName
        }
        if let canEndAll { cur.canEndAll = canEndAll }
        session = cur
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

        sessionEpoch += 1
        activeRoomMeetingId = nil
        connectTask?.cancel()
        connectTask = nil
        failAllPendingClaims(error: String(localized: "通话已结束"))

        session = nil
        connectionState = .idle
        isMinimized = false
        micEnabled = true
        cameraEnabled = false
        screenShareEnabled = false
        screenShareBusy = false
        participants = []
        screenShare = nil
        notice = nil
        takeoverPrompt = nil

        if notifyWeb {
            emit([
                "type": "disconnected",
                "meetingId": active.meetingId,
                "userInitiated": userInitiated,
            ])
        }

        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.teardownMedia(notifyServerScreenRelease: false, meetingId: active.meetingId)
        }
    }

    /// 退出登录、切换账号或网页进程重启时无条件释放媒体资源
    func disconnectAll(notifyWeb: Bool = false) {
        disconnect(meetingId: nil, notifyWeb: notifyWeb, userInitiated: false)
    }

    /// 群会议发起人结束全员通话
    func endCallForAll() {
        guard let active = session, active.canEndAll else { return }
        sessionEpoch += 1
        activeRoomMeetingId = nil
        connectTask?.cancel()
        connectTask = nil
        failAllPendingClaims(error: String(localized: "通话已结束"))

        session = nil
        connectionState = .idle
        isMinimized = false
        micEnabled = true
        cameraEnabled = false
        screenShareEnabled = false
        screenShareBusy = false
        participants = []
        screenShare = nil
        notice = nil
        takeoverPrompt = nil

        emit(["type": "endAll", "meetingId": active.meetingId])

        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.teardownMedia(notifyServerScreenRelease: false, meetingId: active.meetingId)
        }
    }

    /// 重试连接（出错时用户点击重试）
    func retryConnect() {
        guard let cur = session else { return }
        sessionEpoch += 1
        let myEpoch = sessionEpoch
        connectTask?.cancel()
        connectionState = .connecting
        notice = nil
        connectTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performConnect(cur, epoch: myEpoch)
        }
    }

    // MARK: - 媒体控制

    func toggleMicrophone() {
        #if canImport(LiveKit)
        guard let room, session != nil else { return }
        let target = !micEnabled
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                _ = try await room.localParticipant.setMicrophone(enabled: target)
                self.rebuildTracks()
            } catch {
                self.showNotice(error.localizedDescription)
            }
        }
        #endif
    }

    func toggleCamera() {
        #if canImport(LiveKit)
        guard let room, session != nil else { return }
        let target = !cameraEnabled
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                _ = try await room.localParticipant.setCamera(enabled: target)
                self.rebuildTracks()
            } catch {
                self.showNotice(error.localizedDescription)
            }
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
                self.showNotice(error.localizedDescription)
            }
        }
        #endif
    }

    func cycleAudioRoute() {
        #if !targetEnvironment(macCatalyst)
        let order: [CallManager.AudioRoute] = [.speaker, .earpiece, .bluetooth]
        let idx = order.firstIndex(of: audioRoute) ?? 0
        let next = order[(idx + 1) % order.count]
        applyAudioRoute(next)
        #endif
    }

    private func applyAudioRoute(_ route: CallManager.AudioRoute) {
        audioRoute = route
        #if canImport(LiveKit) && !targetEnvironment(macCatalyst)
        AudioManager.shared.isSpeakerOutputPreferred = (route == .speaker)
        #endif
        #if !targetEnvironment(macCatalyst)
        CallManager.shared.setAudioRoute(route)
        #endif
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

    private func beginMacScreenShare(force: Bool) async {
        #if targetEnvironment(macCatalyst) && canImport(ScreenCaptureKit) && canImport(LiveKit)
        guard #available(macCatalyst 18.2, *) else { return }
        guard let cur = session, room != nil else { return }
        let myEpoch = sessionEpoch
        let meetingId = cur.meetingId
        screenShareBusy = true
        defer { screenShareBusy = false }

        let claim = await claimScreenShareOnServer(meetingId: meetingId, force: force)
        guard sessionEpoch == myEpoch, session?.meetingId == meetingId else {
            if claim.ok {
                emit(["type": "releaseScreenShare", "meetingId": meetingId])
            }
            return
        }
        if claim.conflict {
            let sharer = claim.currentSharerName ?? cur.screenSharerName ?? String(localized: "其他成员")
            takeoverPrompt = NativeScreenShareTakeoverPrompt(sharerName: sharer)
            return
        }
        if !claim.ok {
            if let err = claim.error, !err.isEmpty { showNotice(err) }
            return
        }

        let controller = getOrCreateMacScreenShareController()
        controller.onFilterSelected = { [weak self] filter, width, height in
            Task { @MainActor [weak self] in
                await self?.publishMacScreenFilter(filter, width: width, height: height, epoch: myEpoch, meetingId: meetingId)
            }
        }
        controller.onCancelled = { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if !self.screenShareEnabled {
                    self.emit(["type": "releaseScreenShare", "meetingId": meetingId])
                }
            }
        }
        controller.onStreamStopped = { [weak self] errorMessage in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let wasSharing = self.screenShareEnabled
                await self.stopLocalScreenShare(notifyServer: wasSharing)
                if let errorMessage, !errorMessage.isEmpty {
                    self.showNotice(errorMessage)
                }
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
        epoch: Int,
        meetingId: String
    ) async {
        guard sessionEpoch == epoch, session?.meetingId == meetingId, let room else {
            await getOrCreateMacScreenShareController().stop()
            emit(["type": "releaseScreenShare", "meetingId": meetingId])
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
                showNotice(error.localizedDescription)
                return
            }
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
            showNotice(String(localized: "无法启动屏幕共享：\(error.localizedDescription)"))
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
        await teardownMedia(notifyServerScreenRelease: false, meetingId: next.meetingId)
        guard sessionEpoch == epoch, !Task.isCancelled else { return }

        let room = getOrCreateRoom()
        #if !targetEnvironment(macCatalyst)
        applyAudioRoute(next.initialVideo ? .speaker : .earpiece)
        #endif

        do {
            try await room.connect(url: next.rtcUrl, token: next.rtcToken)
            guard sessionEpoch == epoch, !Task.isCancelled else {
                activeRoomMeetingId = nil
                await room.disconnect()
                return
            }
            activeRoomMeetingId = next.meetingId
            connectionState = .connected
            CallManager.shared.completeAnswer(meetingId: next.meetingId, ok: true)
            emit(["type": "connected", "meetingId": next.meetingId])

            do {
                _ = try await room.localParticipant.setMicrophone(enabled: true)
            } catch {
                Self.log.error("Enable microphone failed: \(error.localizedDescription, privacy: .public)")
                showNotice(String(localized: "无法开启麦克风：\(error.localizedDescription)"))
            }

            if next.initialVideo {
                do {
                    _ = try await room.localParticipant.setCamera(enabled: true)
                } catch {
                    Self.log.error("Enable camera failed: \(error.localizedDescription, privacy: .public)")
                    showNotice(String(localized: "无法开启摄像头：\(error.localizedDescription)"))
                }
            }

            #if !targetEnvironment(macCatalyst)
            canSwitchCamera = (try? await CameraCapturer.canSwitchPosition()) ?? false
            #else
            canSwitchCamera = false
            #endif

            rebuildTracks()
        } catch {
            guard sessionEpoch == epoch else { return }
            activeRoomMeetingId = nil
            let message = error.localizedDescription
            Self.log.error("LiveKit connect failed: \(message, privacy: .public)")
            connectionState = .error(message)
            CallManager.shared.completeAnswer(meetingId: next.meetingId, ok: false)
            emit(["type": "error", "meetingId": next.meetingId, "error": message])
        }
        #else
        connectionState = .error(String(localized: "当前构建未包含原生音视频模块"))
        emit(["type": "error", "meetingId": next.meetingId, "error": String(localized: "当前构建未包含原生音视频模块")])
        #endif
    }

    private func teardownMedia(notifyServerScreenRelease: Bool, meetingId: String) async {
        activeRoomMeetingId = nil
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

        if notifyServerScreenRelease {
            emit(["type": "releaseScreenShare", "meetingId": meetingId])
        }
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

    fileprivate func handleConnectionStateChange(_ state: ConnectionState) {
        guard session != nil else { return }
        switch state {
        case .connecting:
            connectionState = .connecting
        case .connected:
            connectionState = .connected
            rebuildTracks()
        case .reconnecting:
            connectionState = .reconnecting
        case .disconnected, .disconnecting:
            break
        @unknown default:
            break
        }
    }

    fileprivate func handleUnexpectedDisconnect(error: LiveKitError?) {
        guard let active = session, activeRoomMeetingId == active.meetingId else { return }
        activeRoomMeetingId = nil
        let message = error?.localizedDescription ?? String(localized: "通话连接已断开")
        connectionState = .error(message)
        Task { @MainActor [weak self] in
            await self?.stopLocalScreenShare(notifyServer: false)
        }
        emit(["type": "error", "meetingId": active.meetingId, "error": message])
    }

    fileprivate func rebuildTracks() {
        guard let room, session != nil else { return }
        let local = room.localParticipant
        let remotes = room.remoteParticipants.values.sorted {
            ($0.identity?.stringValue ?? "") < ($1.identity?.stringValue ?? "")
        }
        let allParticipants: [Participant] = [local] + remotes

        var nextSlots: [NativeHuddleParticipantSlot] = []
        var nextScreen: NativeHuddleScreenSlot?

        for p in allParticipants {
            let isLocal = (p === local)
            let identity = p.identity?.stringValue ?? (isLocal ? (session?.rtcIdentity ?? "local") : UUID().uuidString)
            let displayName = (p.name?.isEmpty == false ? p.name : nil) ?? identity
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
        screenShare = nextScreen
        micEnabled = local.isMicrophoneEnabled()
        cameraEnabled = local.isCameraEnabled()
        screenShareEnabled = local.isScreenShareEnabled()
    }
    #endif

    func showNotice(_ message: String) {
        noticeTask?.cancel()
        notice = message
        noticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            if self?.notice == message { self?.notice = nil }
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
    var onCancelled: (() -> Void)?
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
            self.onCancelled?()
        }
    }

    func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Self.log.error("SCContentSharingPicker failed: \(error.localizedDescription, privacy: .public)")
        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.stop()
            self.onCancelled?()
            self.onStreamStopped?(error.localizedDescription)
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
