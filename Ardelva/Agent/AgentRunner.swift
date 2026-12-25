import Foundation
import Observation

struct ApprovalRequest: Identifiable {
    let id = UUID()
    let toolName: String
    let detail: String
    let continuation: CheckedContinuation<Bool, Never>
    /// 云端模式：这个确认属于哪个对话（任务结束时自动关闭）
    var convID: UUID? = nil
}

struct QuestionRequest: Identifiable {
    let id = UUID()
    let payload: AskUserQuestionPayload
    let continuation: CheckedContinuation<AskUserQuestionAnswer, Never>
    /// 云端模式：这个问题属于哪个对话（任务结束或在别处已回答时自动关闭）
    var convID: UUID? = nil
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

    /// 回答确认。id：回答的是哪一个（弹框关掉时可能已经换成了下一个请求，不能把下一个也当成拒绝）
    func answerApproval(_ ok: Bool, id: UUID? = nil) {
        guard let p = pendingApproval, id == nil || p.id == id else { return }
        pendingApproval = nil
        p.continuation.resume(returning: ok)
    }

    /// 服务器的确认请求、手机端工具确认：复用同一个确认框，一次只弹一个（与提问卡片串行，避免 SwiftUI sheet 冲突）
    func askApproval(tool: String, detail: String, convID: UUID?) async -> Bool {
        while pendingApproval != nil || pendingQuestion != nil {
            try? await Task.sleep(nanoseconds: 300_000_000)
        }
        return await withCheckedContinuation { cont in
            pendingApproval = ApprovalRequest(toolName: tool, detail: detail, continuation: cont, convID: convID)
        }
    }

    /// 回答结构化追问卡片
    func answerQuestion(_ answer: AskUserQuestionAnswer, id: UUID? = nil) {
        guard let q = pendingQuestion, id == nil || q.id == id else { return }
        pendingQuestion = nil
        q.continuation.resume(returning: answer)
    }

    /// 助理发起的结构化追问卡片：与确认框串行展示，一次只弹一个
    func askQuestion(_ payload: AskUserQuestionPayload, convID: UUID?) async -> AskUserQuestionAnswer {
        while pendingApproval != nil || pendingQuestion != nil {
            try? await Task.sleep(nanoseconds: 300_000_000)
        }
        return await withCheckedContinuation { cont in
            pendingQuestion = QuestionRequest(payload: payload, continuation: cont, convID: convID)
        }
    }
}
