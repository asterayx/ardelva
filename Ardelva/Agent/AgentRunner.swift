import Foundation
import Observation

struct ApprovalRequest: Identifiable {
    let id = UUID()
    let toolName: String
    let detail: String
    let continuation: CheckedContinuation<Bool, Never>
    /// 云端模式：这个确认属于哪个对话（任务结束时自动关闭）
    var convID: UUID? = nil
    /// 服务端 pending 项标识（requestId ?? callId），用于精确匹配关闭
    var requestId: String? = nil
    /// 发起时的账号纪元，切账号时立刻失效不展示
    var accountEpoch: Int = 0
}

struct QuestionRequest: Identifiable {
    let id = UUID()
    let payload: AskUserQuestionPayload
    let continuation: CheckedContinuation<AskUserQuestionAnswer, Never>
    /// 云端模式：这个问题属于哪个对话（任务结束或在别处已回答时自动关闭）
    var convID: UUID? = nil
    /// 服务端 pending 项标识（requestId ?? callId），用于精确匹配关闭
    var requestId: String? = nil
    /// 发起时的账号纪元，切账号时立刻失效不展示
    var accountEpoch: Int = 0
}

/// 对话的发送、停止和确认框。助理在服务器上运行（见 CloudSession），这里把界面的操作转给它，
/// 状态也都取自 CloudSession；手机端工具和服务器发来的确认请求共用这里的确认框。
@MainActor
@Observable
final class AgentRunner {
    let store: AppStore
    let memory: MemoryManager
    let cloud: CloudSession
    /// 朗读助理回复（自动朗读、语音对话）
    @ObservationIgnored weak var tts: TTSPlayer?

    var pendingApproval: ApprovalRequest?
    var pendingQuestion: QuestionRequest?

    private enum QueuedPrompt {
        case approval(ApprovalRequest)
        case question(QuestionRequest)

        var convID: UUID? {
            switch self {
            case .approval(let r): return r.convID
            case .question(let r): return r.convID
            }
        }
        var requestId: String? {
            switch self {
            case .approval(let r): return r.requestId
            case .question(let r): return r.requestId
            }
        }
        var accountEpoch: Int {
            switch self {
            case .approval(let r): return r.accountEpoch
            case .question(let r): return r.accountEpoch
            }
        }
    }

    /// 排队等待展示的审批/提问项；完全在 @MainActor 上串行管理，切账号/任务结束时可立即取消，避免 sleep 循环泄漏。
    @ObservationIgnored private var promptQueue: [QueuedPrompt] = []

    /// 是否有任何对话的任务在跑
    var isRunning: Bool { cloud.isAnyRunning }
    var runningConversationID: UUID? { cloud.anyRunningConversationID }
    var status: String { runningConversationID.map { cloud.status(for: $0) } ?? "" }

    /// 正在跑任务的对话
    var busyConversationIDs: Set<UUID> { cloud.runningIDs }

    /// 这个对话是否有任务在跑
    func isBusy(in convID: UUID) -> Bool { cloud.isRunning(convID) }

    func statusText(in convID: UUID) -> String { cloud.status(for: convID) }

    /// 能否在这个对话里发送：每个对话可以各跑一个任务，任务进行中发送的消息会排队插话（只要上一条已经交给服务端）
    func canSend(in convID: UUID) -> Bool { !cloud.isSending(convID) }

    /// 这个对话有任务在跑：发送的消息会作为插话排队
    func willQueue(in convID: UUID) -> Bool { cloud.isRunning(convID) }

    init(store: AppStore, memory: MemoryManager, cloud: CloudSession) {
        self.store = store
        self.memory = memory
        self.cloud = cloud
    }

    func send(_ text: String, attachments: [Attachment] = [], effort: String? = nil, executionMode: String? = nil, context: MessageContext? = nil, in convID: UUID, messageID: UUID = UUID()) {
        // 任务进行中也可以发送（插话），服务端排队到下一步
        guard !cloud.isSending(convID) else { return }
        var m = ChatMessage(role: .user, text: text, attachments: attachments.isEmpty ? nil : attachments)
        m.id = messageID
        m.effort = effort
        m.executionMode = executionMode
        m.context = context
        store.append(m, to: convID)
        store.save()
        cloud.send(m, in: convID)
    }

    /// 先把消息显示出来，再做 prepare（首页要先记进手帐、拿到最新的手帐），做完再发出去。
    /// prepare 返回新的上下文；moveTo 不为空时把消息挪到那个对话（首页过了零点换新对话，对话由 prepare 建好）
    func send(_ text: String, attachments: [Attachment] = [], effort: String? = nil, executionMode: String? = nil, context: MessageContext? = nil, in convID: UUID,
              prepare: @escaping @MainActor () async -> (context: MessageContext?, moveTo: UUID?)) {
        guard !cloud.isSending(convID) else { return }
        var m = ChatMessage(role: .user, text: text, attachments: attachments.isEmpty ? nil : attachments)
        m.effort = effort
        m.executionMode = executionMode
        m.context = context
        store.append(m, to: convID)
        Task {
            let p = await prepare()
            if let c = p.context { m.context = c }
            var target = convID
            if let next = p.moveTo, next != convID {
                store.removeMessage(m.id, in: convID)
                store.append(m, to: next)
                target = next
            } else {
                store.update(m.id, in: convID) { $0.context = m.context }
            }
            store.save()
            cloud.send(m, in: target)
        }
    }

    /// 取出分享扩展放进来的内容，各建一个对话，全部直接开始处理
    func importInbox() {
        guard cloud.api != nil else { return }
        let items = Inbox.take(notes: false)
        guard !items.isEmpty else { return }
        var lastID: UUID?
        for item in items {
            let id = store.newConversation()
            send(item.prompt, attachments: item.attachments, in: id)
            lastID = id
        }
        store.save()
        store.selectedTab = .chats
        store.openConversationID = lastID
    }

    /// 停止指定对话的任务（默认正在运行的那个）
    func stop(_ convID: UUID? = nil) {
        if let id = convID ?? runningConversationID { cloud.cancel(id) }
    }

    private func resumePromptAsCancelled(_ prompt: QueuedPrompt) {
        switch prompt {
        case .approval(let r): r.continuation.resume(returning: false)
        case .question(let r): r.continuation.resume(returning: .dismissed)
        }
    }

    private func advancePromptQueue() {
        guard pendingApproval == nil && pendingQuestion == nil else { return }
        while !promptQueue.isEmpty {
            let next = promptQueue.removeFirst()
            if next.convID != nil && next.accountEpoch != cloud.accountEpoch {
                resumePromptAsCancelled(next)
                continue
            }
            if let cid = next.convID, let rid = next.requestId, !cloud.isPendingCallActive(convID: cid, requestId: rid) {
                resumePromptAsCancelled(next)
                continue
            }
            switch next {
            case .approval(let r):
                pendingApproval = r
                return
            case .question(let r):
                pendingQuestion = r
                return
            }
        }
    }

    /// 回答确认。id：回答的是哪一个（弹框关掉时可能已经换成了下一个请求，不能把下一个也当成拒绝）
    func answerApproval(_ ok: Bool, id: UUID? = nil) {
        guard let p = pendingApproval, id == nil || p.id == id else { return }
        pendingApproval = nil
        p.continuation.resume(returning: ok)
        advancePromptQueue()
    }

    /// 服务器的确认请求、手机端工具确认：复用同一个确认框，一次只弹一个（与提问卡片串行，避免 SwiftUI sheet 冲突）
    func askApproval(tool: String, detail: String, convID: UUID?, requestId: String? = nil, accountEpoch: Int? = nil) async -> Bool {
        let epoch = accountEpoch ?? cloud.accountEpoch
        if convID != nil && epoch != cloud.accountEpoch { return false }
        if let cid = convID, let rid = requestId, !cloud.isPendingCallActive(convID: cid, requestId: rid) { return false }
        return await withCheckedContinuation { cont in
            let req = ApprovalRequest(toolName: tool, detail: detail, continuation: cont, convID: convID, requestId: requestId, accountEpoch: epoch)
            if pendingApproval == nil && pendingQuestion == nil {
                pendingApproval = req
            } else {
                promptQueue.append(.approval(req))
            }
        }
    }

    /// 回答结构化追问卡片
    func answerQuestion(_ answer: AskUserQuestionAnswer, id: UUID? = nil) {
        guard let q = pendingQuestion, id == nil || q.id == id else { return }
        pendingQuestion = nil
        q.continuation.resume(returning: answer)
        advancePromptQueue()
    }

    /// 助理发起的结构化追问卡片：与确认框串行展示，一次只弹一个
    func askQuestion(_ payload: AskUserQuestionPayload, convID: UUID?, requestId: String? = nil, accountEpoch: Int? = nil) async -> AskUserQuestionAnswer {
        let epoch = accountEpoch ?? cloud.accountEpoch
        if convID != nil && epoch != cloud.accountEpoch { return .dismissed }
        if let cid = convID, let rid = requestId, !cloud.isPendingCallActive(convID: cid, requestId: rid) { return .dismissed }
        return await withCheckedContinuation { cont in
            let req = QuestionRequest(payload: payload, continuation: cont, convID: convID, requestId: requestId, accountEpoch: epoch)
            if pendingApproval == nil && pendingQuestion == nil {
                pendingQuestion = req
            } else {
                promptQueue.append(.question(req))
            }
        }
    }

    /// 关闭指定对话（或精确匹配 requestId）正在展示或排队中的审批框
    func dismissApproval(for convID: UUID, requestId: String? = nil) {
        var kept: [QueuedPrompt] = []
        var cancelled: [QueuedPrompt] = []
        for item in promptQueue {
            if case .approval(let r) = item, r.convID == convID, requestId == nil || r.requestId == requestId {
                cancelled.append(item)
            } else {
                kept.append(item)
            }
        }
        promptQueue = kept
        for item in cancelled { resumePromptAsCancelled(item) }
        if let p = pendingApproval, p.convID == convID, requestId == nil || p.requestId == requestId {
            answerApproval(false, id: p.id)
        }
    }

    /// 关闭指定对话（或精确匹配 requestId）正在展示或排队中的提问卡片（以 .dismissed 结束，不发送跳过结果）
    func dismissQuestion(for convID: UUID, requestId: String? = nil) {
        var kept: [QueuedPrompt] = []
        var cancelled: [QueuedPrompt] = []
        for item in promptQueue {
            if case .question(let r) = item, r.convID == convID, requestId == nil || r.requestId == requestId {
                cancelled.append(item)
            } else {
                kept.append(item)
            }
        }
        promptQueue = kept
        for item in cancelled { resumePromptAsCancelled(item) }
        if let q = pendingQuestion, q.convID == convID, requestId == nil || q.requestId == requestId {
            answerQuestion(.dismissed, id: q.id)
        }
    }

    /// 切换账号或退出登录时，一次性清空所有活跃和排队中的审批/提问，确保旧账号弹窗绝不会出现在新账号界面
    func dismissAllPromptsForAccountReset() {
        let queued = promptQueue
        promptQueue = []
        for item in queued { resumePromptAsCancelled(item) }
        if let p = pendingApproval {
            pendingApproval = nil
            p.continuation.resume(returning: false)
        }
        if let q = pendingQuestion {
            pendingQuestion = nil
            q.continuation.resume(returning: .dismissed)
        }
    }
}
