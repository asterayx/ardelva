import CryptoKit
import Foundation
import Observation
import SwiftUI

/// Agent 在服务器（云端版或私有化部署）上运行，App 作为客户端。
/// - WebSocket 接收事件（消息、流式文字、任务状态、需要手机执行的工具），断线自动重连
/// - 服务端的对话镜像到 AppStore.conversations，现有界面不用改
/// - 配置按账号同步：本机的改动发给服务端，其他设备的改动收到后套用（见 SyncedConfig）
/// - 执行手机端工具（日历、提醒、定位…），弹出确认框
@MainActor
@Observable
final class CloudSession {
    enum Connection: Equatable {
        case off, connecting, connected
        case failed(String)

        var label: String {
            switch self {
            case .off: return String(localized: "未连接")
            case .connecting: return String(localized: "连接中…")
            case .connected: return String(localized: "已连接")
            case .failed(let e): return String(localized: "连接失败：\(e)")
            }
        }
    }

    @ObservationIgnored private(set) var accountEpoch = 0

    let store: AppStore
    @ObservationIgnored weak var runner: AgentRunner?
    @ObservationIgnored weak var memory: MemoryManager?
    /// 笔记库：收到 notes_changed、连上服务器时同步
    @ObservationIgnored weak var notes: NotesStore?
    /// 朗读助理回复（自动朗读、语音对话）
    @ObservationIgnored weak var tts: TTSPlayer?

    private(set) var connection: Connection = .off
    /// 各对话正在进行的任务
    private(set) var runs: [UUID: CloudRunRecord] = [:]
    /// 正在上传 / 发送的对话 → 状态文字
    private(set) var sending: [UUID: String] = [:]
    var lastError: String?
    /// 用户刚做的动作失败了（加载、停止、删除、导入……）：顶部横幅提示一下（CloudFailureBanner）。
    /// lastError 只在设置页看得到，这些失败以前在对话页没有任何反馈
    struct Failure: Identifiable, Equatable { let id: UUID; let message: String }
    private(set) var failure: Failure?
    func report(_ message: String) {
        lastError = message
        failure = Failure(id: UUID(), message: message)
    }
    func dismissFailure() { failure = nil }
    /// 本设备在服务器上的会话 id（hello_ack 告知）
    private(set) var sessionID: String?
    private(set) var lastConfigSync: Date?
    /// 语音识别热词（GET /api/speech-hints）
    private(set) var speechHints: [String] = []
    /// 确认过的识别纠错（同一个接口）：系统识别的结果在设备上按它替换
    private(set) var speechFixes: [SpeechFix] = []
    /// 插话：任务进行中发出、还没被插入对话的用户消息 → 显示在消息下面的提示
    private(set) var queuedHints: [UUID: QueuedHint] = [:]
    /// 定时任务列表有变化（WebSocket tasks_changed）时加一，页面据此刷新
    private(set) var tasksVersion = 0

    struct QueuedHint: Hashable {
        var convID: UUID
        var text: String
    }

    // WebSocket
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var pingTask: Task<Void, Never>?
    @ObservationIgnored private var reconnectTask: Task<Void, Never>?
    @ObservationIgnored private var backoff: Double = 1
    @ObservationIgnored private var isForeground = true

    // 配置同步
    @ObservationIgnored private var configTask: Task<Void, Never>?
    @ObservationIgnored private var configSyncing = false
    @ObservationIgnored private var configAgain = false
    /// 上次发给服务端的设备工具（有变化时重新上报）
    @ObservationIgnored private var lastDeviceTools: Data?
    /// 登录已失效（令牌被撤销或过期）：停止重连，等用户重新登录
    private(set) var signedOut = false

    // 手机端工具调用
    @ObservationIgnored private var inFlight: Set<String> = []
    /// 已执行但还没成功回传的结果（断线时重连后再发）
    @ObservationIgnored private var unsent: [String: (convID: UUID, body: CallResult)] = [:]
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var cachedToken: String?
    @ObservationIgnored private var cachedServer: String?
    /// 正在发送的消息 id；发送期间服务端已经推送过的（已插入对话）记在 echoed 里
    @ObservationIgnored private var inflightSends: Set<UUID> = []
    @ObservationIgnored private var echoed: Set<UUID> = []
    /// 最近从服务端收到过的消息 id（已经在对话里，不是排队中的插话）
    @ObservationIgnored private var serverSeen: Set<UUID> = []

    enum CallResult {
        case tool(CloudToolResultBody)
        case approval(CloudApprovalBody)
    }

    init(store: AppStore) {
        self.store = store
        store.didSave = { [weak self] in self?.scheduleConfigSync() }
    }

    // MARK: 状态

    /// 已登录（有服务器地址和令牌，且令牌没有失效）。没登录时 App 显示登录页
    var isSignedIn: Bool { api != nil && !signedOut }

    var token: String {
        let server = CloudAccount.endpoint(store.settings.cloudURL ?? "")
        if let t = cachedToken { return cachedServer == server ? t : "" }
        let t = Keychain.token(for: server) ?? ""
        cachedServer = server
        cachedToken = t
        return t
    }

    var api: CloudAPI? {
        let url = store.settings.cloudURL ?? ""
        let t = token
        guard !url.trimmingCharacters(in: .whitespaces).isEmpty, !t.isEmpty else { return nil }
        return CloudAPI(base: url, token: t)
    }

    /// Even a failed response belongs only to the server and session that issued it.
    func isCurrent(_ request: CloudAPI) -> Bool {
        guard !signedOut, let active = api else { return false }
        return request.base == active.base && request.token == active.token
    }

    func isRunning(_ convID: UUID) -> Bool { sending[convID] != nil || runs[convID] != nil }
    /// 第一条消息还在上传 / 交给服务端（这时不能再发，避免顺序错乱）
    func isSending(_ convID: UUID) -> Bool { sending[convID] != nil }
    /// 插话消息下面显示的提示，例如「已排队，下一步会看到」
    func hint(for messageID: UUID) -> String? { queuedHints[messageID]?.text }
    var isAnyRunning: Bool { !sending.isEmpty || !runs.isEmpty }
    /// 正在运行（或正在发送）的对话
    var runningIDs: Set<UUID> { Set(sending.keys).union(runs.keys) }

    /// 优先返回正在显示的对话
    var anyRunningConversationID: UUID? {
        if let v = store.visibleConversationID, isRunning(v) { return v }
        return sending.keys.first ?? runs.keys.first
    }

    func status(for convID: UUID) -> String {
        if let s = sending[convID] { return s }
        return runs[convID]?.displayStatus ?? ""
    }

    // MARK: 设置

    /// 先向目标服务器验证身份、读取配置，再绑定登录。旧账号的配置不提交给新账号。
    func signIn(server: String, token newToken: String) async throws {
        let endpoint = CloudAPI(base: server, token: newToken)
        guard !isSignedIn, !endpoint.token.isEmpty else { throw CloudError.notConfigured }
        let epoch = accountEpoch
        let me = try await endpoint.request("GET", "/me", as: CloudMe.self, timeout: 15)
        let state = try await endpoint.request("GET", "/config", as: CloudConfigResponse.self)
        // Wait for the old local file operation to finish before switching its directory.
        while notes?.isSyncing == true && epoch == accountEpoch {
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        try Task.checkCancellation()
        guard epoch == accountEpoch, !isSignedIn, !me.userId.isEmpty, state.config != nil else { throw CancellationError() }
        let identity = CloudAccount(server: endpoint.base, userID: me.userId, token: endpoint.token)
        try Keychain.bind(identity)
        do {
            try notes?.prepareSignIn(endpoint, userID: me.userId)
        } catch {
            Keychain.clearSession()
            throw error
        }
        resetAccountTasks()
        store.clearCloudConversations()
        store.settings.cloudURL = identity.server
        cachedToken = identity.token
        cachedServer = identity.server
        lastSeq = 0
        configBase = nil
        sentSecretHashes = [:]
        store.configSecrets = ConfigSecretState()
        applyServerConfig(state, unlessChangedFrom: SyncedConfig.local(store), switching: true)
        // Already-saved API keys on this device predate the new session. Only future edits are uploaded.
        recordSent(changedSecrets())
        Self.setExplicitlySignedOut(false, from: identity.server)
        lastConfigSync = Date()
        signedOut = false
        store.save(wait: true)
        CloudPush.shared.requestAuthorizationAndRegister()
        reconnectNow()
        let m = memory
        Task { await m?.accountChanged() }
    }

    private func resetAccountTasks() {
        accountEpoch += 1
        MeetingStore.shared.resetForAccountChange()
        disconnect()
        configTask?.cancel()
        convRetry?.cancel()
        convFailStreak = 0
        sessionID = nil
        deltaFlush?.cancel()
        deltaFlush = nil
        deltaBuffer.removeAll()
        saveTask?.cancel()
        inflightSends.removeAll()
        serverSeen.removeAll()
        echoed.removeAll()
        configAgain = false
        lastDeviceTools = nil
        unsent.removeAll()
        inFlight.removeAll()
        askingApproval.removeAll()
        askingQuestion.removeAll()
        runner?.dismissAllPromptsForAccountReset()
        runs = [:]
        sending = [:]
        queuedHints = [:]
        speechHints = []
        speechFixes = []
        lastError = nil
    }

    /// App 启动时调用
    func start() {
        guard api != nil else { return }
        CloudPush.shared.registerIfAuthorized()
        if connection == .off { reconnectNow() }
    }

    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .active:
            isForeground = true
            guard api != nil else { return }
            if connection != .connected && connection != .connecting { reconnectNow() }
        case .background:
            // 主动断开，服务端才知道要用推送通知
            isForeground = false
            disconnect()
        default:
            break
        }
    }

    // MARK: WebSocket

    private var lastSeqKey: String { "cloud.lastSeq." + syncKey }
    private var lastSeq: Int {
        get { UserDefaults.standard.integer(forKey: lastSeqKey) }
        set { UserDefaults.standard.set(newValue, forKey: lastSeqKey) }
    }

    func reconnectNow() {
        backoff = 1
        connect()
    }

    private func connect() {
        reconnectTask?.cancel()
        reconnectTask = nil
        closeSocket()
        guard isForeground else { return }
        guard !signedOut else { connection = .failed(String(localized: "登录已失效，请重新登录")); return }
        guard let api = self.api else {
            connection = .failed(String(localized: "请先登录"))
            return
        }
        let req: URLRequest
        do { req = try api.webSocketRequest() } catch {
            connection = .failed(error.localizedDescription)
            return
        }
        generation += 1
        let gen = generation
        connection = .connecting
        let task = URLSession.shared.webSocketTask(with: req)
        socket = task
        task.resume()
        // hello 里顺带上报这台设备能执行的工具和时区
        let device = deviceInfo()
        lastDeviceTools = device?.toolsData
        let hello = CloudHello(lastSeq: lastSeq, device: device?.info)
        let text = (try? String(data: JSONEncoder().encode(hello), encoding: .utf8)) ?? "{\"type\":\"hello\",\"lastSeq\":\(lastSeq)}"
        Task { [weak self] in
            do { try await task.send(.string(text)) } catch { self?.socketFailed(gen, error) }
        }
        receive(task, gen: gen)
        startPing(task, gen: gen)
    }

    private func receive(_ task: URLSessionWebSocketTask, gen: Int) {
        Task { [weak self] in
            while true {
                let msg: URLSessionWebSocketTask.Message
                do {
                    msg = try await task.receive()
                } catch {
                    // 4001：这台设备在别处被退出登录
                    // 握手被拒（401）：令牌已失效
                    if task.closeCode.rawValue == 4001 || (task.response as? HTTPURLResponse)?.statusCode == 401 {
                        if gen == self?.generation { self?.sessionExpired() }
                        return
                    }
                    self?.socketFailed(gen, error)
                    return
                }
                guard let self, gen == self.generation else { return }
                let data: Data
                switch msg {
                case .string(let s): data = Data(s.utf8)
                case .data(let d): data = d
                @unknown default: continue
                }
                await self.handle(data)
            }
        }
    }

    private func startPing(_ task: URLSessionWebSocketTask, gen: Int) {
        pingTask?.cancel()
        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                guard !Task.isCancelled, let self, gen == self.generation else { return }
                do { try await task.send(.string("{\"type\":\"ping\"}")) } catch { return }
            }
        }
    }

    private func socketFailed(_ gen: Int, _ error: Error) {
        guard gen == generation else { return }
        closeSocket()
        guard api != nil, isForeground else { connection = .off; return }
        connection = .failed(error.localizedDescription)
        scheduleReconnect()
    }

    private func scheduleReconnect() {
        let delay = backoff
        backoff = min(backoff * 2, 60)
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled, let self else { return }
            self.connect()
        }
    }

    private func closeSocket() {
        generation += 1
        pingTask?.cancel()
        pingTask = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
    }

    func disconnect() {
        reconnectTask?.cancel()
        reconnectTask = nil
        closeSocket()
        if connection != .off { connection = .off }
    }

    // MARK: 事件

    private func convUUID(_ s: String) -> UUID? { UUID(uuidString: s) }

    @ObservationIgnored private var deltaBuffer: [CloudDeltaEvent] = []
    @ObservationIgnored private var deltaFlush: Task<Void, Never>?

    private func flushDeltas() {
        deltaFlush?.cancel()
        deltaFlush = nil
        let list = deltaBuffer
        deltaBuffer = []
        // 同一条消息连续的几段一次写进去
        var i = 0
        while i < list.count {
            let first = list[i]
            var j = i
            while j + 1 < list.count, list[j + 1].convId == first.convId, list[j + 1].messageId == first.messageId { j += 1 }
            if let id = convUUID(first.convId) {
                let group = list[i...j]
                // 写进 liveReplies，不动 conversations（见 AppStore.liveReplies）
                store.streamReply(first.messageId, in: id) { m in
                    for e in group {
                        if let t = e.text { m.text = CloudDeltaEvent.join(m.text, t, at: e.at) }
                        if let r = e.reasoning { m.reasoning = CloudDeltaEvent.join(m.reasoning ?? "", r, at: e.at) }
                    }
                }
            }
            i = j + 1
        }
    }

    private func handle(_ data: Data) async {
        let dec = CloudAPI.decoder()
        guard let header = try? dec.decode(CloudEventHeader.self, from: data) else { return }
        if header.type == "hello_ack" {
            guard let ack = try? dec.decode(CloudHelloAck.self, from: data) else { return }
            await helloAcknowledged(ack)
            return
        }
        // 其他事件按顺序：先把攒着的流式输出写进去
        if header.type != "delta", !deltaBuffer.isEmpty { flushDeltas() }
        // 持久化事件按 seq 去重
        if let seq = header.seq {
            if seq <= lastSeq { return }
        }
        do {
            switch header.type {
            case "conversation":
                let e = try dec.decode(CloudConversationEvent.self, from: data)
                upsertConversation(e.conversation)
            case "conversation_deleted":
                let e = try dec.decode(CloudConversationDeletedEvent.self, from: data)
                if let id = convUUID(e.convId) {
                    store.removeConversationLocally(id)
                    runs[id] = nil
                    reconcilePrompts(for: id, liveRun: nil)
                    scheduleStoreSave()
                }
            case "message":
                let e = try dec.decode(CloudMessageEvent.self, from: data)
                if let id = convUUID(e.convId) {
                    upsertMessage(e.message, in: id)
                    scheduleStoreSave()
                    let m = e.message
                    if m.role == .assistant && !m.isNote && !m.text.isEmpty {
                        tts?.replyFinished(convID: id, messageID: m.id, fullText: m.text, createdAt: m.createdAt)
                    }
                }
            case "message_deleted":
                // 被中断、没有输出任何文字的占位消息
                let e = try dec.decode(CloudMessageDeletedEvent.self, from: data)
                if let id = convUUID(e.convId) { store.removeMessage(e.messageId, in: id) }
            case "delta":
                // 流式输出一秒几十段：攒 50 毫秒一起写进对话（每段都改一次会让整个对话列表跟着重绘）
                let e = try dec.decode(CloudDeltaEvent.self, from: data)
                if let id = convUUID(e.convId) {
                    deltaBuffer.append(e)
                    if deltaFlush == nil {
                        deltaFlush = Task { [weak self] in
                            try? await Task.sleep(nanoseconds: 50_000_000)
                            self?.flushDeltas()
                        }
                    }
                    if let t = e.text { tts?.replyDelta(convID: id, messageID: e.messageId, text: t) }
                }
            case "run":
                let e = try dec.decode(CloudRunEvent.self, from: data)
                if let id = convUUID(e.convId) { applyRun(e.run, for: id) }
            case "client_call":
                let e = try dec.decode(CloudClientCallEvent.self, from: data)
                if let id = convUUID(e.convId) { handleCall(e.call, convID: id) }
            case "config_changed":
                Task { await self.refreshSpeechHints() }
                Task { await self.syncConfig(force: true) }
                NotificationCenter.default.post(name: .serverChanged, object: "config")
            case "tasks_changed":
                tasksVersion += 1
                NotificationCenter.default.post(name: .serverChanged, object: "tasks")
            case "calendar_changed":
                NotificationCenter.default.post(name: .serverChanged, object: "calendar")
            case "mail_changed":
                NotificationCenter.default.post(name: .serverChanged, object: "mail")
            case "notes_changed":
                notes?.scheduleSync(after: 0.5)
                NotificationCenter.default.post(name: .serverChanged, object: "notes")
            case "note_suggestions_changed":
                // 页面修改建议变了：笔记列表的小圆点、打开着的页面上的建议
                let e = try? dec.decode(CloudNoteSuggestionsEvent.self, from: data)
                NoteSuggestionStore.shared.changed(noteIds: e?.noteIds ?? [], counts: e?.counts)
            case "recent_changed":
                let e = try dec.decode(NotesStore.RecentChangedEvent.self, from: data)
                notes?.applyRecent(e.items)
            case "pins_changed":
                let e = try dec.decode(NotesStore.RecentChangedEvent.self, from: data)
                notes?.applyPins(e.items)
            case "pdf_export":
                // 后台导出 PDF 的进度（笔记菜单里的「正在生成」「分享 PDF」）
                struct PdfExportEvent: Decodable { var job: PdfExport }
                if let e = try? dec.decode(PdfExportEvent.self, from: data) { PdfExportStore.shared.apply(e.job) }
            case "meeting_changed":
                MeetingStore.shared.changed()
                NotificationCenter.default.post(name: .serverChanged, object: "meeting")
            case "tables_changed":
                // 表格页、笔记里嵌入的表格重新取（见 TablesBridge）
                struct TablesChangedEvent: Decodable { var tableId: String? }
                let e = try? dec.decode(TablesChangedEvent.self, from: data)
                DeviceLibrary.scheduleTables()
                NotificationCenter.default.post(name: .tablesChanged, object: e?.tableId)
            case "memory_changed":
                NotificationCenter.default.post(name: .serverChanged, object: "memory")
                let m = memory
                Task { await m?.refreshFromCloud() }
                Task { await self.refreshSpeechHints() }
            case "error":
                let e = try? dec.decode(CloudErrorEvent.self, from: data)
                report(e?.message ?? String(localized: "服务端错误"))
            default:
                break   // pong 等
            }
        } catch {
            lastError = String(localized: "无法解析服务端事件（\(header.type)）：\(error.localizedDescription)")
        }
        if let seq = header.seq, seq > lastSeq { lastSeq = seq }
    }

    private func helloAcknowledged(_ ack: CloudHelloAck) async {
        sessionID = ack.sessionId
        notes?.scheduleSync(after: 1)
        DeviceLibrary.scheduleTables()
        connection = .connected
        backoff = 1
        lastError = nil
        // 服务端给出的运行中任务是权威状态
        var newRuns: [UUID: CloudRunRecord] = [:]
        for r in ack.runs ?? [] { if let id = convUUID(r.convId) { newRuns[id] = r } }
        let previousIDs = Set(runs.keys).union(askingApproval.keys).union(askingQuestion.keys)
        runs = newRuns
        for id in previousIDs { reconcilePrompts(for: id, liveRun: newRuns[id]) }
        if ack.resync == true { lastSeq = ack.seq }
        // 重连后：同步对话列表、配置、设备令牌、记忆、热词；补发没送达的工具结果；处理等待中的调用
        Task {
            await self.syncConversations()
            await self.syncConfig(force: true)
            await self.registerDevice()
            await self.refreshSpeechHints()
            await self.memory?.refreshFromCloud()
            await self.notes?.refreshRecent()
            await self.notes?.refreshPins()
        }
        restorePersistedQuestionAnswers(against: newRuns)
        for (callID, _) in unsent where !inFlight.contains(callID) {
            inFlight.insert(callID)
            Task { await self.deliver(callID) }
        }
        for (id, r) in newRuns {
            for call in r.pending ?? [] { handleCall(call, convID: id) }
        }
    }

    private func applyRun(_ run: CloudRunRecord?, for id: UUID) {
        sending[id] = nil
        runs[id] = run
        reconcilePrompts(for: id, liveRun: run)
        if let run {
            for call in run.pending ?? [] { handleCall(call, convID: id) }
            // 重连、重启后恢复插话提示：服务端还在排队的消息
            for q in run.queued ?? []
            where queuedHints[q.id] == nil && !inflightSends.contains(q.id) && !serverSeen.contains(q.id) {
                if store.messages(id).contains(where: { $0.id == q.id }) {
                    queuedHints[q.id] = QueuedHint(convID: id, text: Self.queuedText)
                }
            }
        } else {
            scheduleStoreSave()
            tts?.runEnded(convID: id)
        }
    }

    static let queuedText = String(localized: "已排队，下一步会看到")

    /// 供 AgentRunner 在真正弹出排队中的 Sheet 前再次核对服务端权威 pending 状态
    func isPendingCallActive(convID: UUID, requestId: String) -> Bool {
        runs[convID]?.pending?.contains(where: { ($0.requestId ?? $0.callId) == requestId }) == true
    }

    /// 统一清理入口：对照服务端权威运行状态关闭已消失或已在其他端结算的审批/提问（含排队项）
    private func reconcilePrompts(for id: UUID, liveRun: CloudRunRecord?) {
        guard let liveRun else {
            dismissApproval(for: id)
            dismissQuestion(for: id)
            return
        }
        let activeIDs = Set((liveRun.pending ?? []).map { $0.requestId ?? $0.callId })
        for rid in askingApproval[id] ?? [] where !activeIDs.contains(rid) {
            dismissApproval(for: id, requestId: rid)
        }
        if let p = runner?.pendingApproval, p.convID == id, let rid = p.requestId, !activeIDs.contains(rid) {
            dismissApproval(for: id, requestId: rid)
        }
        for rid in askingQuestion[id] ?? [] where !activeIDs.contains(rid) {
            dismissQuestion(for: id, requestId: rid)
        }
        if let q = runner?.pendingQuestion, q.convID == id, let rid = q.requestId, !activeIDs.contains(rid) {
            dismissQuestion(for: id, requestId: rid)
        }
    }

    /// 任务结束、取消或在别处结算时，关掉这个对话（或指定 requestId）还在等待的确认框
    private func dismissApproval(for id: UUID, requestId: String? = nil) {
        runner?.dismissApproval(for: id, requestId: requestId)
    }

    /// 任务结束、取消或在别处结算时，关掉这个对话（或指定 requestId）还在等待的提问卡片（不回传结果）
    private func dismissQuestion(for id: UUID, requestId: String? = nil) {
        runner?.dismissQuestion(for: id, requestId: requestId)
    }

    // MARK: 对话镜像

    private func upsertConversation(_ c: CloudConversation) {
        if let i = store.conversations.firstIndex(where: { $0.id == c.id }) {
            store.conversations[i].title = c.title
            store.conversations[i].createdAt = c.createdAt
            store.conversations[i].updatedAt = c.updatedAt
            if let s = c.subject { store.conversations[i].subject = s }
        } else {
            var conv = Conversation()
            conv.id = c.id
            conv.title = c.title
            conv.createdAt = c.createdAt
            conv.updatedAt = c.updatedAt
            conv.subject = c.subject
            store.conversations.append(conv)
        }
        scheduleStoreSave()
    }

    private func upsertMessage(_ m: CloudMessage, in convID: UUID) {
        // 插话的消息已经插入对话
        if queuedHints[m.id] != nil { queuedHints[m.id] = nil }
        if inflightSends.contains(m.id) { echoed.insert(m.id) }
        if serverSeen.count > 1000 { serverSeen.removeAll() }
        serverSeen.insert(m.id)
        if store.conversation(convID) == nil {
            var conv = Conversation()
            conv.id = convID
            store.conversations.append(conv)
        }
        guard let i = store.conversations.firstIndex(where: { $0.id == convID }) else { return }
        store.endLiveReplies([m.id])
        if let j = store.conversations[i].messages.firstIndex(where: { $0.id == m.id }) {
            store.conversations[i].messages[j] = m.toLocal(existing: store.conversations[i].messages[j])
        } else {
            store.conversations[i].messages.append(m.toLocal(existing: nil))
        }
        if m.createdAt > store.conversations[i].updatedAt { store.conversations[i].updatedAt = m.createdAt }
    }

    /// 拉取对话列表：更新标题和时间，删掉服务端已经没有的对话（刚新建、还没发送的除外）
    func syncConversations() async {
        guard let api = self.api else { return }
        do {
            let epoch = accountEpoch
            let list = try await api.request("GET", "/conversations", as: [CloudConversationSummary].self)
            guard epoch == accountEpoch else { return }
            let ids = Set(list.map(\.id))
            let recent = Date().addingTimeInterval(-60)
            store.conversations.removeAll { c in
                !ids.contains(c.id) && !c.messages.isEmpty && sending[c.id] == nil && c.updatedAt < recent
            }
            // 对话文件还在后台读（文件大的时候）：读完合进来时，服务器上已经没有的不再放回来
            store.serverListApplied()
            for item in list {
                upsertConversation(CloudConversation(id: item.id, title: item.title,
                                                     createdAt: item.createdAt, updatedAt: item.updatedAt, subject: item.subject))
                if let r = item.run {
                    if runs[item.id] == nil { applyRun(r, for: item.id) }
                }
            }
            if let open = store.visibleConversationID { await loadConversation(open) }
            guard epoch == accountEpoch else { return }
            convFailStreak = 0
        } catch {
            guard isCurrent(api) else { return }
            // 网络同步失败：不在界面上提示，记进统计，过一会儿自动再试
            if error is CancellationError { return }
            SyncFailures.shared.record(.conversations, error)
            convFailStreak += 1
            let wait = SyncFailures.backoff(convFailStreak)
            convRetry?.cancel()
            convRetry = Task { [weak self] in
                try? await Task.sleep(for: .seconds(wait))
                guard !Task.isCancelled else { return }
                await self?.syncConversations()
            }
        }
    }
    /// 拉对话列表连续失败的次数，和排着的重试
    private var convFailStreak = 0
    private var convRetry: Task<Void, Never>?

    /// 聊天页打开时调用：从服务端加载完整消息
    func openConversation(_ id: UUID) async {
        touchRecentConversation(id)
        await loadConversation(id)
    }

    /// 记进按账号同步的「最近打开」（网页侧栏里能看到）。还没传到服务器的新对话会 404，忽略
    private func touchRecentConversation(_ id: UUID) {
        guard let api else { return }
        Task {
            struct B: Encodable { var kind = "conv"; var id: String }
            try? await api.perform("POST", "/recent", body: B(id: id.uuidString))
        }
    }

    func loadConversation(_ id: UUID) async {
        guard let api = self.api else { return }
        do {
            let epoch = accountEpoch
            let d = try await api.request("GET", "/conversations/" + id.uuidString, as: CloudConversationDetail.self)
            guard epoch == accountEpoch else { return }
            if store.conversation(id) == nil {
                var conv = Conversation()
                conv.id = id
                store.conversations.append(conv)
            }
            guard let i = store.conversations.firstIndex(where: { $0.id == id }) else { return }
            let old = store.conversations[i].messages
            // 按 id 保留本机附件，避免长对话的每条消息都从头扫描旧记录。
            let indices = Dictionary(old.indices.map { (old[$0].id, $0) }, uniquingKeysWith: { first, _ in first })
            var merged = d.messages.map { m in m.toLocal(existing: indices[m.id].map { old[$0] }) }
            // 拉取期间通过 WebSocket 收到的更新的消息（或者还没发出去的用户消息）保留下来
            let serverIDs = Set(merged.map(\.id))
            for (mid, h) in queuedHints where h.convID == id && serverIDs.contains(mid) { queuedHints[mid] = nil }
            if serverSeen.count > 1000 { serverSeen.removeAll() }
            serverSeen.formUnion(serverIDs)
            let latest = merged.last?.createdAt ?? .distantPast
            merged += old.filter { !serverIDs.contains($0.id) && $0.createdAt > latest }
            store.conversations[i].messages = merged
            store.endLiveReplies(serverIDs)
            store.conversations[i].title = d.conversation.title
            if let s = d.conversation.subject { store.conversations[i].subject = s }
            store.conversations[i].createdAt = d.conversation.createdAt
            store.conversations[i].updatedAt = max(d.conversation.updatedAt, store.conversations[i].updatedAt)
            if sending[id] == nil {
                if let r = d.run { applyRun(r, for: id) } else if runs[id] != nil, connection != .connected {
                    // 没连上 WebSocket 时以 REST 结果为准
                    applyRun(nil, for: id)
                }
            }
            scheduleStoreSave()
        } catch CloudError.http(404, _) {
            // 刚新建、还没发过消息的对话服务端还没有
        } catch {
            // 页面切走时加载会被取消，这不是出错
            guard isCurrent(api), !NotesStore.isCancelled(error) else { return }
            report(String(localized: "加载对话失败：\(error.localizedDescription)"))
        }
    }

    /// Confirm on the server before removing local messages or attachments.
    func deleteConfirmed(_ id: UUID, using api: CloudAPI, linked: ConversationTaskLink?, pause: Bool) async throws {
        let deletion = ConversationDeletion(id: id, linked: linked, pause: pause)
        try await deletion.perform {
            guard isCurrent(api) else { throw CloudError.notConfigured }
        } request: { path in
            try await api.perform("DELETE", path)
        } removeLocal: {
            removeConfirmedConversation(id)
        }
    }

    /// DELETE 的响应可能丢失。只读核对，不用重发删除来探测结果。
    func verifyConversationRemoved(_ id: UUID, using api: CloudAPI) async throws -> Bool {
        guard isCurrent(api) else { throw CloudError.notConfigured }
        do {
            try await api.perform("GET", "/conversations/" + id.uuidString + "?limit=1")
            guard isCurrent(api) else { throw CloudError.notConfigured }
            return false
        } catch CloudError.http(404, _) {
            guard isCurrent(api) else { throw CloudError.notConfigured }
            removeConfirmedConversation(id)
            return true
        }
    }

    private func removeConfirmedConversation(_ id: UUID) {
        runs[id] = nil
        reconcilePrompts(for: id, liveRun: nil)
        store.removeConversationLocally(id)
        store.save()
    }

    private func scheduleStoreSave() {
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled else { return }
            self?.store.save()
        }
    }

    // MARK: 发送 / 停止

    /// 用户消息已经追加到本机对话里；这里上传附件，然后交给服务端。
    /// 任务进行中发送（插话）：服务端返回 queued，消息下面显示「已排队」，等服务端把它插入对话（message 事件）
    private struct DeliveryUnconfirmed: Error {}

    /// 只用服务端的回显和对话记录确认收件，本地乐观显示的消息不算回执。
    private func postMessage(_ body: Data, id: UUID, in convID: UUID, api: CloudAPI) async throws -> CloudSendResponse {
        let path = "/conversations/" + convID.uuidString
        let epoch = accountEpoch
        func receipt() -> CloudSendResponse? {
            if echoed.contains(id) || serverSeen.contains(id) { return CloudSendResponse(ok: true, queued: false) }
            if runs[convID]?.queued?.contains(where: { $0.id == id }) == true { return CloudSendResponse(ok: true, queued: true) }
            return nil
        }
        for delay in [800, 2500, 0] {
            guard accountEpoch == epoch else { throw CancellationError() }
            try Task.checkCancellation()
            if let confirmed = receipt() { return confirmed }
            do {
                let data = try await api.raw("POST", path + "/send", body: body, timeout: 20)
                if let response = try? CloudAPI.decoder().decode(CloudSendResponse.self, from: data), response.ok == true {
                    return response
                }
            } catch {
                let status = (error as? CloudError)?.statusCode ?? -1
                let transient = [0, 408, 500, 502, 503, 504, 520, 521, 522, 523, 524].contains(status)
                guard transient || (error is URLError && (error as? URLError)?.code != .cancelled) else { throw error }
            }
            if let confirmed = receipt() { return confirmed }
            if delay > 0 { try await Task.sleep(for: .milliseconds(delay)) }
            guard accountEpoch == epoch else { throw CancellationError() }
            if let confirmed = receipt() { return confirmed }
            do {
                let detail = try await api.request("GET", path, as: CloudConversationDetail.self, timeout: 5)
                guard accountEpoch == epoch else { throw CancellationError() }
                if let confirmed = receipt() { return confirmed }
                if let start = detail.messages.firstIndex(where: { $0.id == id && $0.role == .user }) {
                    for message in detail.messages[start...] where !serverSeen.contains(message.id) || message.noteEditFor == id {
                        upsertMessage(message, in: convID)
                    }
                    if let run = detail.run, runs[convID] == nil { applyRun(run, for: convID) }
                    return CloudSendResponse(ok: true, queued: false)
                }
                if detail.run?.queued?.contains(where: { $0.id == id }) == true {
                    return CloudSendResponse(ok: true, queued: true)
                }
            } catch let error as CloudError where error.statusCode == 401 || error.statusCode == 403 {
                throw error
            } catch {
                try Task.checkCancellation()
            }
        }
        if let confirmed = receipt() { return confirmed }
        throw DeliveryUnconfirmed()
    }

    func send(_ message: ChatMessage, in convID: UUID) {
        let hasAttachments = !(message.attachments ?? []).isEmpty
        let steering = runs[convID] != nil
        let msgID = message.id
        let epoch = accountEpoch
        inflightSends.insert(msgID)
        if steering {
            queuedHints[msgID] = QueuedHint(convID: convID, text: hasAttachments ? String(localized: "上传附件…") : String(localized: "发送中…"))
        } else {
            sending[convID] = hasAttachments ? String(localized: "上传附件…") : String(localized: "发送中…")
        }
        Task {
            guard self.accountEpoch == epoch else { return }
            // 锁屏、切到别的 App 时接着发：附件由系统在后台传（BackgroundUpload），这里再要一段后台时间把不带附件的消息也发完
            let bg = BackgroundTime("cloud.send")
            defer { bg.end() }
            do {
                guard let api = self.api else { throw CloudError.notConfigured }
                var atts = message.attachments ?? []
                if atts.count > 1 {
                    let total = atts.count
                    atts = try await CloudUploader.uploadAll(atts, api: api) { done in
                        guard self.accountEpoch == epoch else { return }
                        let text = String(localized: "上传附件 \(done)/\(total)…")
                        if steering {
                            if self.queuedHints[msgID] != nil { self.queuedHints[msgID]?.text = text }
                        } else {
                            self.sending[convID] = text
                        }
                    }
                } else if !atts.isEmpty {
                    atts[0] = try await CloudUploader.upload(atts[0], api: api)
                }
                guard self.accountEpoch == epoch else { return }
                // 附件在后台传完、App 被系统唤醒时，上面那段后台时间早就到了：再要一段，把消息发出去
                let bgPost = BackgroundTime("cloud.send.post")
                defer { bgPost.end() }
                var m = message
                if hasAttachments {
                    m.attachments = atts
                    self.store.update(msgID, in: convID) { $0.attachments = atts }
                    self.store.save()
                    if steering {
                        if self.queuedHints[msgID] != nil { self.queuedHints[msgID]?.text = String(localized: "发送中…") }
                    } else {
                        self.sending[convID] = String(localized: "发送中…")
                    }
                }
                let body = try CloudAPI.encoder().encode(CloudSendBody(message: CloudMessage(m)))
                let resp = try await self.postMessage(body, id: msgID, in: convID, api: api)
                guard self.accountEpoch == epoch else { return }
                if resp.queued == true {
                    // 已经插入对话（收到过 message 事件）就不再显示
                    if !self.echoed.contains(msgID) {
                        self.queuedHints[msgID] = QueuedHint(convID: convID, text: Self.queuedText)
                    }
                } else {
                    self.queuedHints[msgID] = nil
                    // WebSocket 没连上、收不到 run 事件时先显示「思考中」，重连后以服务端为准
                    if self.connection != .connected && self.runs[convID] == nil && !self.echoed.contains(msgID) {
                        self.runs[convID] = CloudRunRecord(convId: convID.uuidString, state: "running", status: String(localized: "思考中…"))
                    }
                }
            } catch {
                guard self.accountEpoch == epoch else { return }
                self.queuedHints[msgID] = nil
                let text: String
                if error is DeliveryUnconfirmed {
                    text = String(localized: "网络中断，暂时无法确认是否已发送。请先查看对话记录，避免重复提交。")
                } else if (error as? CloudError)?.statusCode == 409 {
                    text = String(localized: "这个对话已有任务在云端进行，请等它完成或先停止。")
                } else {
                    text = String(localized: "发送到云端失败：\(error.localizedDescription)")
                }
                self.store.append(ChatMessage(role: .assistant, text: text, isNote: true), to: convID)
                self.store.save()
            }
            self.inflightSends.remove(msgID)
            self.echoed.remove(msgID)
            if !steering { self.sending[convID] = nil }
        }
    }

    /// 上一轮因为模型请求失败停了：让服务器原样再跑一次（POST /conversations/:id/retry）
    func retry(_ convID: UUID) {
        guard let api = self.api else { return }
        Task {
            do {
                try await api.perform("POST", "/conversations/\(convID.uuidString)/retry")
            } catch {
                self.report(String(localized: "重试失败：\(error.localizedDescription)"))
            }
        }
    }

    func cancel(_ convID: UUID) {
        reconcilePrompts(for: convID, liveRun: nil)
        for (mid, h) in queuedHints where h.convID == convID { queuedHints[mid] = nil }
        guard let api = self.api else {
            runs[convID] = nil
            return
        }
        Task {
            do {
                try await api.perform("POST", "/conversations/\(convID.uuidString)/cancel")
            } catch {
                self.report(String(localized: "停止失败：\(error.localizedDescription)"))
            }
            // 服务端会推送 run: null；没连上时直接清掉
            if self.connection != .connected {
                self.runs[convID] = nil
                self.reconcilePrompts(for: convID, liveRun: nil)
            }
        }
    }

    // MARK: 手机端工具 / 确认

    private static let handledKey = "cloud.handledCalls"
    private static let pendingQuestionsKey = "cloud.pendingQuestionAnswers"
    /// 每个对话正在弹框或排队请用户确认的调用（按 requestId ?? callId 集合追踪，避免同一步并行调用互相覆盖）
    @ObservationIgnored private var askingApproval: [UUID: Set<String>] = [:]
    /// 每个对话正在弹出或排队中的提问卡片调用
    @ObservationIgnored private var askingQuestion: [UUID: Set<String>] = [:]

    private struct PersistedQuestionAnswer: Codable {
        let convID: UUID
        let requestId: String?
        let callId: String
        let text: String
        let isError: Bool
        let savedAt: TimeInterval
    }

    private func loadPersistedQuestionAnswers() -> [String: PersistedQuestionAnswer] {
        guard let data = UserDefaults.standard.data(forKey: Self.pendingQuestionsKey),
              var map = try? JSONDecoder().decode([String: PersistedQuestionAnswer].self, from: data) else {
            return [:]
        }
        let now = Date().timeIntervalSince1970
        map = map.filter { now - $0.value.savedAt < 3 * 86400 }
        return map
    }

    private func savePersistedQuestionAnswers(_ map: [String: PersistedQuestionAnswer]) {
        if map.isEmpty {
            UserDefaults.standard.removeObject(forKey: Self.pendingQuestionsKey)
        } else if let data = try? JSONEncoder().encode(map) {
            UserDefaults.standard.set(data, forKey: Self.pendingQuestionsKey)
        }
    }

    private func persistQuestionAnswer(_ key: String, convID: UUID, body: CloudToolResultBody) {
        var map = loadPersistedQuestionAnswers()
        map[key] = PersistedQuestionAnswer(convID: convID, requestId: body.requestId, callId: body.callId,
                                           text: body.text, isError: body.isError, savedAt: Date().timeIntervalSince1970)
        savePersistedQuestionAnswers(map)
    }

    private func clearPersistedQuestionAnswer(_ key: String) {
        var map = loadPersistedQuestionAnswers()
        guard map.removeValue(forKey: key) != nil else { return }
        savePersistedQuestionAnswers(map)
    }

    /// 重连/冷启动后对照服务端权威 pending 列表：仍在等待的提问答案补发，已结算或消失的清除
    private func restorePersistedQuestionAnswers(against activeRuns: [UUID: CloudRunRecord]) {
        let prefix = "\(syncKey)/"
        var map = loadPersistedQuestionAnswers()
        var dirty = false
        for (key, item) in map where key.hasPrefix(prefix) {
            let stillPending = activeRuns[item.convID]?.pending?.contains(where: {
                $0.callId == item.callId && ($0.requestId == nil || item.requestId == nil || $0.requestId == item.requestId)
            }) == true
            if stillPending {
                if unsent[key] == nil {
                    let body = CloudToolResultBody(requestId: item.requestId, callId: item.callId,
                                                   text: item.text, isError: item.isError, files: nil)
                    unsent[key] = (item.convID, .tool(body))
                }
            } else {
                map.removeValue(forKey: key)
                dirty = true
            }
        }
        if dirty { savePersistedQuestionAnswers(map) }
    }

    private func isHandled(_ callID: String) -> Bool {
        let d = UserDefaults.standard.dictionary(forKey: Self.handledKey) as? [String: Double] ?? [:]
        return d[callID] != nil
    }

    private func markHandled(_ callID: String) {
        var d = UserDefaults.standard.dictionary(forKey: Self.handledKey) as? [String: Double] ?? [:]
        let now = Date().timeIntervalSince1970
        d = d.filter { now - $0.value < 3 * 86400 }   // 只记最近三天
        d[callID] = now
        UserDefaults.standard.set(d, forKey: Self.handledKey)
    }

    func handleCall(_ call: PendingCall, convID: UUID) {
        // 服务器把设备工具交给某一台设备（见 PROTOCOL.md「设备工具」）：不是给自己的就不执行。
        // 还没收到 hello_ack 时不知道自己是谁，先不处理，hello_ack 带回的运行状态里会再给一次
        // 确认也一样：服务器交给了发出这轮消息的设备时，别的设备不弹框（那台断开后服务器会改成不指定，再发一次）
        // 新版客户端支持 ask_user_question 时，与 Web 一致允许跨端接续作答（服务端仍保留 deviceId 保护旧版 App），
        // 避免在网页发起提问后关闭标签页导致手机/Mac 对话永久卡死；多端并发提交由服务端 409 already_answered 仲裁。
        let isQuestion = !call.isApproval && call.name == AskUserQuestionPayload.toolName
        if !isQuestion, let target = call.deviceId, target != sessionID { return }
        let reqID = call.requestId ?? call.callId
        let key = "\(syncKey)/\(convID.uuidString)/\(call.kind)/\(reqID)"
        guard !inFlight.contains(key) else { return }
        if unsent[key] != nil {
            // 执行过但没送达：只补发结果，不重复执行
            inFlight.insert(key)
            Task { await self.deliver(key) }
            return
        }
        if isQuestion, let saved = loadPersistedQuestionAnswers()[key] {
            // 上次提交答案前 App 被杀/断网：恢复并直接补发，无需重复打扰用户
            let body = CloudToolResultBody(requestId: saved.requestId, callId: saved.callId,
                                           text: saved.text, isError: saved.isError, files: nil)
            unsent[key] = (convID, .tool(body))
            inFlight.insert(key)
            Task { await self.deliver(key) }
            return
        }
        guard isQuestion || !isHandled(key) else { return }
        inFlight.insert(key)
        let epoch = accountEpoch
        Task {
            guard self.accountEpoch == epoch else { self.inFlight.remove(key); return }
            let result: CallResult
            if call.isApproval {
                self.askingApproval[convID, default: []].insert(reqID)
                defer {
                    self.askingApproval[convID]?.remove(reqID)
                    if self.askingApproval[convID]?.isEmpty == true { self.askingApproval[convID] = nil }
                }
                self.bringToFront(convID)
                let ok = await self.runner?.askApproval(tool: call.name,
                                                        detail: call.detail ?? JSONText.pretty(call.arguments),
                                                        convID: convID,
                                                        requestId: reqID,
                                                        accountEpoch: epoch) ?? false
                guard self.accountEpoch == epoch, self.isPendingCallActive(convID: convID, requestId: reqID) else {
                    self.inFlight.remove(key)
                    return
                }
                result = .approval(CloudApprovalBody(requestId: call.requestId, callId: call.callId, approved: ok))
            } else if isQuestion {
                guard let payload = AskUserQuestionPayload.parse(arguments: call.arguments) else {
                    let body = CloudToolResultBody(requestId: call.requestId, callId: call.callId,
                                                   text: "问题参数格式无效，请改为直接文字询问。", isError: true, files: nil)
                    guard self.accountEpoch == epoch else { self.inFlight.remove(key); return }
                    self.persistQuestionAnswer(key, convID: convID, body: body)
                    self.unsent[key] = (convID, .tool(body))
                    await self.deliver(key)
                    return
                }
                self.askingQuestion[convID, default: []].insert(reqID)
                defer {
                    self.askingQuestion[convID]?.remove(reqID)
                    if self.askingQuestion[convID]?.isEmpty == true { self.askingQuestion[convID] = nil }
                }
                self.bringToFront(convID)
                let answer = await self.runner?.askQuestion(payload, convID: convID, requestId: reqID, accountEpoch: epoch) ?? .dismissed
                guard self.accountEpoch == epoch, let out = answer.toolResultPayload else {
                    self.inFlight.remove(key)
                    return
                }
                let body = CloudToolResultBody(requestId: call.requestId, callId: call.callId,
                                               text: out.text, isError: out.isError, files: nil)
                // 提问卡片禁止在服务端确认前写入 handledKey；改为持久化待发送答案，断网杀进程后重启自动补发
                self.persistQuestionAnswer(key, convID: convID, body: body)
                self.unsent[key] = (convID, .tool(body))
                await self.deliver(key)
                return
            } else {
                result = .tool(await self.execute(call, convID: convID))
            }
            guard self.accountEpoch == epoch else { self.inFlight.remove(key); return }
            self.markHandled(key)
            self.unsent[key] = (convID, result)
            await self.deliver(key)
        }
    }

    /// 回传结果；网络问题、408/429 保留并在重连后重试；409 冲突时刷新服务端权威状态
    private func deliver(_ callID: String) async {
        defer { inFlight.remove(callID) }
        guard let entry = unsent[callID], let api = self.api else { return }
        let path = "/conversations/\(entry.convID.uuidString)/"
        do {
            switch entry.body {
            case .tool(let b): try await api.perform("POST", path + "tool-results", body: b)
            case .approval(let b): try await api.perform("POST", path + "approvals", body: b)
            }
            unsent[callID] = nil
            clearPersistedQuestionAnswer(callID)
        } catch let CloudError.http(code, msg) where (400..<500).contains(code) && code != 408 && code != 429 {
            // 调用已经不在等待（任务取消、超时、其他端已回答等），不再重发
            unsent[callID] = nil
            clearPersistedQuestionAnswer(callID)
            if code == 409 {
                let cid = entry.convID
                Task { await self.loadConversation(cid) }
            }
            if code != 404 && code != 409 { lastError = String(localized: "回传工具结果失败：\(msg)") }
        } catch {
            lastError = String(localized: "回传工具结果失败，重连后重试：\(error.localizedDescription)")
        }
    }

    private func execute(_ call: PendingCall, convID: UUID) async -> CloudToolResultBody {
        func fail(_ text: String) -> CloudToolResultBody {
            CloudToolResultBody(requestId: call.requestId, callId: call.callId, text: text, isError: true, files: nil)
        }
        let tools = CloudClientTools.tools(store: store)
        guard let tool = tools.first(where: { $0.name == call.name }) else {
            return fail("未知工具：\(call.name)（可能已在手机上关闭）")
        }
        guard let args = JSONText.object(call.arguments) else {
            return fail("INVALID_JSON：工具参数不是合法的 JSON，请重新生成完整参数。收到：\(call.arguments.prefix(500))")
        }
        if call.confirm == true || store.settings.confirmAllTools || tool.needsApproval(args) {
            bringToFront(convID)
            let ok = await runner?.askApproval(tool: call.name, detail: call.detail ?? JSONText.pretty(call.arguments),
                                               convID: convID) ?? false
            if !ok { return fail("用户拒绝了这次操作。") }
        }
        do {
            let out = try await tool.runDetailed(args)
            return CloudToolResultBody(requestId: call.requestId, callId: call.callId, text: TextUtil.truncate(out.text), isError: false,
                                       files: out.files.isEmpty ? nil : out.files)
        } catch {
            return fail("执行出错：\(error.localizedDescription)")
        }
    }

    /// 需要确认时：没有打开任何对话就跳到这个对话，确认框显示在聊天页上
    private func bringToFront(_ convID: UUID) {
        guard store.visibleConversationID == nil else { return }
        store.selectedTab = .chats
        store.openConversationID = convID
    }

    // MARK: 配置同步

    /// AppStore.save 之后调用：防抖 1 秒，内容没变就不发
    func scheduleConfigSync() {
        configTask?.cancel()
        configTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard !Task.isCancelled, let self else { return }
            await self.syncConfig(force: false)
        }
    }

    // 新登录按服务器和账号保存；已登录的升级用户沿用原缓存，直到下次登录。
    private var syncKey: String { Keychain.account?.scope ?? store.settings.cloudURL ?? "" }

    private var configBase: SyncedConfig? {
        get {
            guard let d = UserDefaults.standard.data(forKey: "cloud.configBase." + syncKey) else { return nil }
            return try? JSONDecoder().decode(SyncedConfig.self, from: d)
        }
        set {
            let k = "cloud.configBase." + syncKey
            if let v = newValue, let d = try? JSONEncoder().encode(v) { UserDefaults.standard.set(d, forKey: k) }
            else { UserDefaults.standard.removeObject(forKey: k) }
        }
    }

    private var sentSecretHashes: [String: String] {
        get { UserDefaults.standard.dictionary(forKey: "cloud.secretHashes." + syncKey) as? [String: String] ?? [:] }
        set { UserDefaults.standard.set(newValue, forKey: "cloud.secretHashes." + syncKey) }
    }

    private static func hash(_ s: String) -> String {
        Data(SHA256.hash(data: Data(s.utf8))).base64URL
    }

    /// 本机钥匙串里变过的密钥（新填、改过或清空的）。服务端不回传密钥，所以网页上填的密钥这里看不到也不会覆盖
    private func changedSecrets() -> [String: String] {
        let sent = sentSecretHashes
        var out: [String: String] = [:]
        for k in CloudSecrets.keys(store) {
            let v = Keychain.get(k) ?? ""
            if let present = store.configSecrets.pending[k] {
                // 允许清除仅在服务器保存的密钥，也允许重新填入曾被其他设备清除的相同值。
                if !present { out[k] = "" }
                else if !v.isEmpty { out[k] = v }
            } else if !v.isEmpty && sent[k] != Self.hash(v) {
                // 兼容旧版本还没同步的本机密钥。钥匙串暂时读不到不代表用户执行了清除。
                out[k] = v
            }
        }
        return out
    }

    private func recordSent(_ secrets: [String: String]) {
        var sent = sentSecretHashes
        for (k, v) in secrets { sent[k] = v.isEmpty ? nil : Self.hash(v) }
        sentSecretHashes = sent
    }

    /// 同步配置。force：先从服务端拉取（连接时、其他设备改了配置时）；否则只提交本机的改动
    func syncConfig(force: Bool) async {
        guard !signedOut, let api = self.api else { return }
        // 正在同步时又有改动：这一轮结束后再来一轮
        if configSyncing { configAgain = true; return }
        let epoch = accountEpoch
        configSyncing = true
        defer {
            configSyncing = false
            if configAgain {
                configAgain = false
                Task { await self.syncConfig(force: true) }
            }
        }
        do {
            let local = SyncedConfig.local(store)
            var state: CloudConfigResponse?
            let ops: [JSONValue]
            if let base = configBase {
                ops = local.ops(since: base)
                if force && ops.isEmpty { state = try await api.request("GET", "/config", as: CloudConfigResponse.self) }
            } else if Self.explicitlySignedOut(from: api.base) {
                // 退出后重新登录（可能是另一个账号）：直接采用服务端的配置，不上传本机的配置和密钥
                let s = try await api.request("GET", "/config", as: CloudConfigResponse.self)
                guard epoch == accountEpoch else { return }
                applyServerConfig(s, unlessChangedFrom: local)
                Self.setExplicitlySignedOut(false, from: api.base)
                lastConfigSync = Date()
                sendDeviceIfChanged()
                return
            } else {
                // 第一次和这个账号同步
                let s = try await api.request("GET", "/config", as: CloudConfigResponse.self)
                let server = SyncedConfig.decodeServer(s.config).canonical
                ops = server.isEmpty ? local.ops(since: SyncedConfig()) : local.mergeOps(into: server)
                state = s
            }
            guard epoch == accountEpoch else { return }
            let secrets = changedSecrets()
            if !ops.isEmpty || !secrets.isEmpty {
                struct Body: Encodable { var ops: [JSONValue]; var secrets: [String: String] }
                state = try await api.request("POST", "/config/ops", body: Body(ops: ops, secrets: secrets), as: CloudConfigResponse.self)
                guard epoch == accountEpoch else { return }
                recordSent(secrets)
            }
            if let state { applyServerConfig(state, unlessChangedFrom: local, sent: secrets) }
            lastConfigSync = Date()
            // 品牌 Logo 换了：下载到本机（离线导出 PDF 用）
            let brand = store.settings.brand
            Task { await BrandLogos.sync(brand, api: api) }
        } catch {
            guard epoch == accountEpoch else { return }
            let code = (error as? CloudError)?.statusCode
            if code == 401 { sessionExpired(); return }
            // 改动被服务端拒绝（比如条目格式不对）：下次重新和服务端对齐，不再反复提交同一批
            if code == 400 { configBase = nil }
            lastError = String(localized: "同步配置失败：\(error.localizedDescription)")
        }
        sendDeviceIfChanged()
    }

    /// 套用服务端的配置（只替换可同步的部分，设备自己的设置保留）。
    /// 等待服务端期间本机又改了配置时不覆盖，只更新 base：下一轮会把新的改动提交上去
    private func applyServerConfig(_ state: CloudConfigResponse, unlessChangedFrom before: SyncedConfig, switching: Bool = false,
                                   sent: [String: String] = [:]) {
        // 别的设备只改密钥时，配置正文可能完全没变。
        let previousSecrets = store.configSecrets
        store.configSecrets.receive(state.secretKeys, sent: sent)
        let d = SyncedConfig.decodeServer(state.config)
        let server = d.canonical
        configBase = server
        let now = SyncedConfig.local(store)
        guard now != server, now == before else {
            if store.configSecrets != previousSecrets { store.save() }
            return
        }
        // 别的设备删掉的条目：本机钥匙串里的密钥也删掉
        let before = Set(switching ? [] : CloudSecrets.keys(store))
        store.providers = d.providers
        store.selectedProviderID = d.selectedProviderID
        store.services = d.services
        store.activeServiceIDs = d.activeServiceIDs
        store.customTools = d.customTools
        store.mcpServers = d.mcpServers
        if var s = d.settings ?? (switching ? AppSettings() : nil) {
            let mine = store.settings
            s.cloudURL = mine.cloudURL
            s.timeZone = mine.timeZone
            s.ttsAutoRead = mine.ttsAutoRead
            s.memoryLastConsolidation = switching ? nil : mine.memoryLastConsolidation
            store.settings = s
        }
        let gone = before.subtracting(CloudSecrets.keys(store))
        for k in gone { store.forgetSecret(k) }
        if !gone.isEmpty { recordSent(Dictionary(uniqueKeysWithValues: gone.map { ($0, "") })) }
        store.save()
    }

    // MARK: 设备信息

    private static let supportedCapabilities = [AskUserQuestionPayload.toolName]

    private func deviceInfo() -> (info: CloudHello.Device, toolsData: Data?)? {
        let tools = CloudClientTools.specs(store: store)
        return (
            CloudHello.Device(tools: tools, timeZone: TimeZone.current.identifier, capabilities: Self.supportedCapabilities),
            try? CloudAPI.encoder(sorted: true).encode(tools)
        )
    }

    /// 关掉 / 打开了某个内置工具等：把新的工具列表告诉服务端
    private func sendDeviceIfChanged() {
        guard connection == .connected, let socket, let device = deviceInfo(), device.toolsData != lastDeviceTools else { return }
        lastDeviceTools = device.toolsData
        struct Msg: Encodable { var type = "device"; var tools: [ClientToolSpec]; var timeZone: String; var capabilities: [String]? }
        guard let d = try? JSONEncoder().encode(Msg(tools: device.info.tools, timeZone: device.info.timeZone, capabilities: device.info.capabilities)),
              let text = String(data: d, encoding: .utf8) else { return }
        Task { try? await socket.send(.string(text)) }
    }

    // MARK: 登录状态

    /// 令牌失效：断开并提示重新登录
    func sessionExpired() {
        signedOut = true
        resetAccountTasks()
        connection = .failed(String(localized: "登录已失效，请重新登录"))
    }

    /// 退出登录：服务端作废这台设备的令牌；本机删除令牌、云端对话缓存和下载的云端文件。
    /// 下次登录时让 IdP 重新询问账号（不沿用浏览器里的登录状态），并直接采用那个账号的配置，
    /// 不把本机现有的配置和密钥合并上传（否则换账号登录时，上一个账号的配置和密钥会被传到新账号）
    func signOut() async {
        let old = api
        resetAccountTasks()
        configBase = nil
        sentSecretHashes = [:]
        store.configSecrets = ConfigSecretState()
        Self.setExplicitlySignedOut(true, from: store.settings.cloudURL)
        Keychain.clearSession()
        cachedToken = ""
        lastConfigSync = nil
        signedOut = false
        store.clearCloudConversations()
        try? FileManager.default.removeItem(at: ExportStore.dir.appendingPathComponent("云端", isDirectory: true))
        connection = .off
        let m = memory
        Task { await m?.accountChanged() }
        await old?.logout()
    }

    /// 用户在这台服务器上主动退出过：再登录这台服务器时要求重新输入账号，第一次同步配置时以服务端为准。
    /// 重新登录时始终采用已验证账号的配置。
    static func explicitlySignedOut(from server: String?) -> Bool {
        UserDefaults.standard.bool(forKey: "cloud.explicitlySignedOut." + normalizedServer(server))
    }

    static func setExplicitlySignedOut(_ on: Bool, from server: String?) {
        UserDefaults.standard.set(on, forKey: "cloud.explicitlySignedOut." + normalizedServer(server))
    }

    private static func normalizedServer(_ s: String?) -> String {
        var t = (s ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        while t.hasSuffix("/") { t.removeLast() }
        return t
    }

    // MARK: 推送 / 热词 / 文件

    func registerDevice() async {
        guard let api = self.api else { return }
        #if DEBUG
        let env = "sandbox"
        #else
        let env = "production"
        #endif
        if let token = CloudPush.shared.deviceToken {
            do {
                let body: [String: String] = ["token": token, "environment": env, "channel": "apns", "platform": "ios"]
                try await api.perform("POST", "/devices", body: body)
            } catch {
                lastError = String(localized: "注册推送失败：\(error.localizedDescription)")
            }
        }
        if let voip = CallManager.shared.voipToken {
            await registerVoipDevice(token: voip)
        }
    }

    func registerVoipDevice(token: String) async {
        guard let api = self.api, !token.isEmpty else { return }
        #if DEBUG
        let env = "sandbox"
        #else
        let env = "production"
        #endif
        let body: [String: String] = ["token": token, "environment": env, "channel": "apns_voip", "platform": "ios"]
        try? await api.perform("POST", "/devices", body: body)
    }

    func unregisterDevice(token: String) async {
        guard let api = self.api, !token.isEmpty else { return }
        try? await api.perform("DELETE", "/devices", body: ["token": token])
    }

    private var hintsRequest = 0
    func refreshSpeechHints() async {
        hintsRequest += 1
        let request = hintsRequest
        guard let api = self.api else { return }
        if let h = try? await api.request("GET", "/speech-hints", as: CloudSpeechHints.self) {
            guard isCurrent(api), request == hintsRequest else { return }
            speechHints = h.hints
            speechFixes = h.fixes ?? []
        }
    }

    /// 只在云端的对话附件（别的设备上传的）：下载到缓存目录给系统预览用，同一个文件只下载一次
    func download(_ attachment: Attachment) async throws -> URL {
        guard let key = attachment.fileKey else { throw CloudError.notConfigured }
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("attachment-preview", isDirectory: true)
            .appendingPathComponent(attachment.id.uuidString, isDirectory: true)
        let name = (attachment.filename as NSString).lastPathComponent
        let url = dir.appendingPathComponent(name.isEmpty ? "file" : name)
        if FileManager.default.fileExists(atPath: url.path) { return url }
        guard let api = self.api else { throw CloudError.notConfigured }
        let data = try await api.downloadBlob(key)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try data.write(to: url, options: .atomic)
        return url
    }

    /// 下载服务端生成的文件到「导出/云端/<id>/」
    func download(_ file: OutputFile) async throws -> URL {
        guard let key = file.remoteKey else { return file.url }
        guard let api = self.api else { throw CloudError.notConfigured }
        let data = try await api.downloadBlob(key)
        let url = file.url
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url, options: .atomic)
        return url
    }
}

// MARK: - 附件上传

enum CloudUploader {
    /// 上传附件：把原文件交给服务器解析（POST /attachments），用服务器给出的文字、派生图片和说明。
    /// 服务器版本较旧（没有这个接口）时退回到旧做法：本机解析，再分别上传原文件、文字和派生图片。
    static func upload(_ a: Attachment, api: CloudAPI) async throws -> Attachment {
        guard a.isLocal, a.fileKey == nil, FileManager.default.fileExists(atPath: AttachmentStore.url(a).path) else { return try await legacyUpload(a, api: api) }
        do {
            let r = try await api.attachFile(AttachmentStore.url(a), filename: a.filename, mimeType: a.mimeType)
            var out = a
            // 保留本机的 id 和文件（预览用），其余以服务器为准
            out.kind = Attachment.Kind(rawValue: r.kind) ?? a.kind
            out.filename = r.filename
            out.mimeType = r.mimeType
            out.summary = r.summary
            out.fileKey = r.fileKey
            out.textKey = r.textKey
            out.imageKeys = r.imageKeys
            return out
        } catch CloudError.http(404, _) {
            return try await legacyUpload(await parsedIfNeeded(a), api: api)
        }
    }

    /// 一条消息的全部附件：最多三个同时传（十几张照片一张一张传太慢），结果按原来的顺序；每传完一个报一次进度
    @MainActor
    static func uploadAll(_ atts: [Attachment], api: CloudAPI, progress: @MainActor (Int) -> Void) async throws -> [Attachment] {
        var out = atts
        var next = 0, done = 0
        try await withThrowingTaskGroup(of: (Int, Attachment).self) { group in
            while next < min(3, atts.count) {
                let i = next, a = atts[i]
                next += 1
                group.addTask { (i, try await CloudUploader.upload(a, api: api)) }
            }
            while let r = try await group.next() {
                out[r.0] = r.1
                done += 1
                progress(done)
                if next < atts.count {
                    let i = next, a = atts[i]
                    next += 1
                    group.addTask { (i, try await CloudUploader.upload(a, api: api)) }
                }
            }
        }
        return out
    }

    /// 旧服务器需要本机解析好的文字：云端模式导入时没解析过的，这里补上
    private static func parsedIfNeeded(_ a: Attachment) async -> Attachment {
        guard a.textStoredName == nil, a.kind != .image else { return a }
        guard let parsed = try? await AttachmentStore.importFile(AttachmentStore.url(a), parse: true) else { return a }
        var out = parsed
        out.id = a.id
        out.filename = a.filename
        return out
    }

    private static func legacyUpload(_ a: Attachment, api: CloudAPI) async throws -> Attachment {
        var out = a
        guard a.isLocal else { return out }
        let base = (a.filename as NSString).deletingPathExtension.isEmpty ? "file" : (a.filename as NSString).deletingPathExtension
        if out.fileKey == nil, let d = AttachmentStore.data(a) {
            // 文本附件在本机按 UTF-8 保存
            let mime = a.kind == .text && !a.mimeType.contains("charset") ? a.mimeType + "; charset=utf-8" : a.mimeType
            out.fileKey = try await api.uploadBlob(d, filename: a.filename, mimeType: mime)
        }
        if out.textKey == nil, let t = AttachmentStore.text(a), !t.isEmpty {
            let md = a.kind == .office
            out.textKey = try await api.uploadBlob(Data(t.utf8), filename: base + (md ? ".md" : ".txt"),
                                                   mimeType: md ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8")
        }
        if out.imageKeys == nil {
            let images = AttachmentStore.derivedImages(a)
            if !images.isEmpty {
                var keys: [String] = []
                for (i, d) in images.enumerated() {
                    keys.append(try await api.uploadBlob(d, filename: "\(base)-\(i + 1).jpg", mimeType: "image/jpeg"))
                }
                out.imageKeys = keys
            }
        }
        return out
    }
}
