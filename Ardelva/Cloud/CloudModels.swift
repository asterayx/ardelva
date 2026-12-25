import Foundation

// 云端 Agent 的数据结构（见 server/PROTOCOL.md）。
// 时间都是毫秒时间戳，用 CloudAPI.decoder / encoder（.millisecondsSince1970）编解码。

// MARK: - 对话

/// 云端附件：原文件、提取的文字、派生图片都在 R2 里
struct CloudAttachment: Codable, Hashable {
    var id: UUID
    var kind: String
    var filename: String
    var mimeType: String
    var summary: String?
    var fileKey: String?
    var textKey: String?
    var imageKeys: [String]?

    init(_ a: Attachment) {
        id = a.id
        kind = a.kind.rawValue
        filename = a.filename
        mimeType = a.mimeType
        summary = a.summary
        fileKey = a.fileKey
        textKey = a.textKey
        imageKeys = a.imageKeys
    }

    /// 只在云端的附件：storedName 为空字符串
    var local: Attachment {
        var a = Attachment(kind: Attachment.Kind(rawValue: kind) ?? .text, filename: filename,
                           mimeType: mimeType, storedName: "")
        a.id = id
        a.summary = summary
        a.fileKey = fileKey
        a.textKey = textKey
        a.imageKeys = imageKeys
        return a
    }
}

/// 与 ChatMessage 相同，只是附件用云端结构
struct CloudMessage: Codable {
    var id: UUID
    var role: Role
    var text: String
    var reasoning: String?
    var toolCalls: [ToolCall]
    var toolCallId: String?
    var toolName: String?
    var noteKind: String?
    var noteEditFor: UUID?
    var createdTable: MessageContext.TableRef?
    var isError: Bool
    var isNote: Bool
    var anthropicContent: JSONValue?
    var sourceFormat: APIFormat?
    var createdAt: Date
    var attachments: [CloudAttachment]?
    var files: [OutputFile]?
    /// "scheduled"：定时任务自动发出的消息
    var origin: String?
    /// 用户手动指定的思考强度（low / medium / high），nil = 服务器按问题自动判断
    var effort: String?
    /// 用户指定的本轮执行模式（plan / confirm），nil = 默认
    var executionMode: String?
    var context: MessageContext?

    init(_ m: ChatMessage) {
        id = m.id
        role = m.role
        text = m.text
        reasoning = m.reasoning
        toolCalls = m.toolCalls
        toolCallId = m.toolCallId
        toolName = m.toolName
        noteKind = m.noteKind
        noteEditFor = m.noteEditFor
        createdTable = m.createdTable
        isError = m.isError
        isNote = m.isNote
        anthropicContent = m.anthropicContent
        sourceFormat = m.sourceFormat
        createdAt = m.createdAt
        attachments = m.attachments?.map { CloudAttachment($0) }
        files = m.files
        origin = m.origin
        effort = m.effort
        executionMode = m.executionMode
        context = m.context
    }

    /// 转成本机消息。existing 是本机已有的同 id 消息：如果它带着本机附件（有原文件），保留本机附件，只补上云端 key
    func toLocal(existing: ChatMessage?) -> ChatMessage {
        var m = ChatMessage(role: role)
        m.id = id
        m.text = text
        m.reasoning = reasoning
        m.toolCalls = toolCalls
        m.toolCallId = toolCallId
        m.toolName = toolName
        m.noteKind = noteKind
        m.noteEditFor = noteEditFor
        m.createdTable = createdTable
        m.isError = isError
        m.isNote = isNote
        m.anthropicContent = anthropicContent
        m.sourceFormat = sourceFormat
        m.createdAt = createdAt
        m.files = files
        m.origin = origin
        m.effort = effort
        m.executionMode = executionMode
        m.context = context
        let remote = attachments ?? []
        if let localAtts = existing?.attachments, localAtts.contains(where: \.isLocal) {
            m.attachments = localAtts.map { orig in
                var a = orig
                if let r = remote.first(where: { $0.id == a.id }) {
                    a.fileKey = a.fileKey ?? r.fileKey
                    a.textKey = a.textKey ?? r.textKey
                    a.imageKeys = a.imageKeys ?? r.imageKeys
                }
                return a
            }
        } else {
            m.attachments = remote.isEmpty ? nil : remote.map(\.local)
        }
        return m
    }
}

struct CloudConversation: Decodable {
    var id: UUID
    var title: String
    var createdAt: Date
    var updatedAt: Date
    var subject: ConversationSubject?
}

/// GET /api/conversations 的列表项
struct CloudConversationSummary: Decodable {
    var id: UUID
    var title: String
    var createdAt: Date
    var updatedAt: Date
    var subject: ConversationSubject?
    var preview: String?
    var run: CloudRunRecord?
}

/// GET /api/conversations?trashed=1：对话的回收站（笔记助理栏里多天没动过的对话自动放进来，内容都在）
struct CloudTrashedConversations: Decodable {
    /// 多少天没动过就放进来（服务器 NOTE_CHAT_RETENTION_DAYS；0 = 不自动清理）
    var days: Int
    var conversations: [CloudConversationSummary]
}

/// PATCH /api/conversations/:id
struct CloudConversationPatch: Encodable {
    var trashed: Bool
}

/// GET /api/conversations/:id
struct CloudConversationDetail: Decodable {
    var conversation: CloudConversation
    var messages: [CloudMessage]
    var run: CloudRunRecord?
}

// MARK: - 运行状态

/// 等手机处理的事项
struct PendingCall: Codable, Hashable {
    var requestId: String?
    var callId: String
    var name: String
    var arguments: String
    /// "client_tool" 或 "approval"
    var kind: String
    var confirm: Bool?
    var detail: String?
    /// 服务器指定由哪台设备执行（设备会话 id）；nil 表示任何设备都可以（旧令牌、审批）
    var deviceId: String?
    var deviceName: String?

    var isApproval: Bool { kind == "approval" }
}

/// 某个对话正在进行的任务（只解码手机需要的字段）
struct CloudRunRecord: Decodable, Hashable {
    var convId: String
    /// running / waiting_client / waiting_approval
    var state: String
    var step: Int?
    var status: String?
    var pending: [PendingCall]?
    var updatedAt: Date?
    /// 插话：排队等待插入对话的用户消息（只解码 id）
    var queued: [QueuedRef]?

    struct QueuedRef: Decodable, Hashable { var id: UUID }

    init(convId: String, state: String, status: String?) {
        self.convId = convId
        self.state = state
        self.status = status
    }

    /// 给用户看的状态
    var displayStatus: String {
        if let s = status, !s.isEmpty { return s }
        switch state {
        case "waiting_client": return String(localized: "等待手机处理…")
        case "waiting_approval": return String(localized: "等待你的确认…")
        default: return String(localized: "思考中…")
        }
    }
}

// MARK: - WebSocket 事件

struct CloudEventHeader: Decodable {
    var type: String
    var seq: Int?
}

struct CloudHelloAck: Decodable {
    var seq: Int
    var runs: [CloudRunRecord]?
    var resync: Bool?
    /// 本设备的会话 id（用旧令牌登录时没有）
    var sessionId: String?
}

struct CloudConversationEvent: Decodable { var conversation: CloudConversation }
struct CloudConversationDeletedEvent: Decodable { var convId: String }
struct CloudMessageEvent: Decodable {
    var convId: String
    var message: CloudMessage
}
struct CloudDeltaEvent: Decodable {
    var convId: String
    var messageId: UUID
    var text: String?
    var reasoning: String?
    /// 这段之前服务器已经输出的字数（UTF-16）；旧服务器没有
    var at: Int?

    /// 接到已有文字后面：重复的部分跳过，中间漏了一段（中途才连上）就先不接，等完整消息
    static func join(_ cur: String, _ piece: String, at: Int?) -> String {
        guard let at else { return cur + piece }
        let n = cur.utf16.count
        if at == n { return cur + piece }
        if at > n { return cur }
        let p = Array(piece.utf16)
        guard at + p.count > n else { return cur }
        return cur + String(decoding: p[(n - at)...], as: UTF16.self)
    }
}
struct CloudMessageDeletedEvent: Decodable {
    var convId: String
    var messageId: UUID
}
struct CloudRunEvent: Decodable {
    var convId: String
    var run: CloudRunRecord?
}
struct CloudClientCallEvent: Decodable {
    var convId: String
    var call: PendingCall
}
struct CloudErrorEvent: Decodable { var message: String? }

// MARK: - 请求体

struct CloudSendBody: Encodable { var message: CloudMessage }

/// POST /send 的响应：任务进行中发送时 queued 为 true
struct CloudSendResponse: Decodable {
    var ok: Bool?
    var queued: Bool?
}

struct CloudToolResultBody: Encodable {
    var requestId: String?
    var callId: String
    var text: String
    var isError: Bool
    var files: [OutputFile]?
}

struct CloudApprovalBody: Encodable {
    var requestId: String?
    var callId: String
    var approved: Bool
}

/// 手机端工具定义
struct ClientToolSpec: Encodable {
    var name: String
    var description: String
    var schema: JSONValue
    var sideEffect: Bool
    var requiresApproval: Bool
}

/// WebSocket 连接后的第一条消息
struct CloudHello: Encodable {
    struct Device: Encodable {
        var tools: [ClientToolSpec]
        var timeZone: String
        var capabilities: [String]? = nil
    }
    var type = "hello"
    var lastSeq: Int
    var device: Device?
}

/// 助理结构化追问（ask_user_question）的题目结构与解析，与服务端 server/src/tools/ask-user-schema.ts 一致
struct AskUserQuestionPayload: Equatable, Hashable {
    var question: String
    var options: [String]
    var multiSelect: Bool
    var allowCustom: Bool

    static let toolName = "ask_user_question"
    static let maxQuestionChars = 300
    static let maxOptionChars = 120
    static let minOptions = 2
    static let maxOptions = 5

    static func parse(arguments: String) -> AskUserQuestionPayload? {
        guard let data = arguments.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(JSONValue.self, from: data),
              case .object(let raw) = decoded else { return nil }
        guard case .string(let rawQuestion) = raw["question"] else { return nil }
        let question = rawQuestion.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty, question.count <= maxQuestionChars else { return nil }
        guard case .array(let rawOptions) = raw["options"] else { return nil }
        var seen = Set<String>()
        var options: [String] = []
        for item in rawOptions {
            guard case .string(let s) = item else { continue }
            let text = s.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
            guard !text.isEmpty, text.count <= maxOptionChars, !seen.contains(text) else { continue }
            seen.insert(text)
            options.append(text)
        }
        guard options.count >= minOptions, options.count <= maxOptions else { return nil }
        let multiSelect: Bool
        if case .bool(let b) = raw["multi_select"] { multiSelect = b } else { multiSelect = false }
        let allowCustom: Bool
        if case .bool(let b) = raw["allow_custom"] { allowCustom = b } else { allowCustom = true }
        return AskUserQuestionPayload(question: question, options: options, multiSelect: multiSelect, allowCustom: allowCustom)
    }
}

/// 用户对结构化追问的回答；dismissed 表示任务已在别处完成或取消，无需回传结果
enum AskUserQuestionAnswer: Equatable {
    case submitted(selected: [String], custom: String)
    case skipped
    case dismissed

    var toolResultPayload: (text: String, isError: Bool)? {
        switch self {
        case .submitted(let selected, let custom):
            var parts: [String] = []
            if !selected.isEmpty { parts.append("用户选择：" + selected.joined(separator: "、")) }
            let trimmed = custom.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { parts.append("补充说明：" + trimmed) }
            guard !parts.isEmpty else {
                return ("用户跳过了选择，请基于最合理的默认方案继续或直接说明。", false)
            }
            return (parts.joined(separator: "\n"), false)
        case .skipped:
            return ("用户跳过了选择，请基于最合理的默认方案继续或直接说明。", false)
        case .dismissed:
            return nil
        }
    }
}

/// GET /api/config、POST /api/config/ops 的返回：账号下的配置（不含密钥）、版本号、已保存密钥的键名
struct CloudConfigResponse: Decodable {
    var config: JSONValue?
    var rev: Int?
    var secretKeys: [String]?
}

struct CloudBlobKey: Decodable { var key: String }
/// GET /api/speech-hints：热词，和确认过的识别纠错（老服务器没有 fixes）
struct CloudSpeechHints: Decodable { var hints: [String]; var fixes: [SpeechFix]? }

// MARK: - 记忆

/// 解码 true/false，也接受 0/1
struct FlexBool: Decodable, Hashable {
    var value: Bool
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let b = try? c.decode(Bool.self) { value = b }
        else if let n = try? c.decode(Double.self) { value = n != 0 }
        else if let s = try? c.decode(String.self) { value = s == "true" || s == "1" }
        else { value = false }
    }
}

struct CloudMemoryItem: Decodable {
    var id: String
    var content: String
    var category: String?
    var core: FlexBool?
    var sourceConv: String?
    var created: Date?
    var updated: Date?
    // 工作知识（docs/memory-cache.md）：旧服务端没有这些字段
    var kind: String?
    var expires: Date?
    var source: MemorySource?
    var stale: FlexBool?
    var hits: Int?
    var lastUsed: Date?

    var local: MemoryItem {
        MemoryItem(id: id, content: content, category: category ?? "其他", core: core?.value ?? false,
                   sourceConv: sourceConv.flatMap { UUID(uuidString: $0) },
                   created: created ?? Date(), updated: updated ?? created ?? Date(),
                   kind: kind, expires: expires, source: source, stale: stale?.value, hits: hits, lastUsed: lastUsed)
    }
}

struct CloudKnowledgeChunk: Decodable {
    var id: String
    var source: String
    var sourceID: String
    var convID: String?
    var title: String
    var content: String
    var context: String?
    var ord: Int?
    var created: Date?

    var local: KnowledgeChunk {
        KnowledgeChunk(id: id, source: ChunkSource(rawValue: source) ?? .document, sourceID: sourceID,
                       convID: convID.flatMap { UUID(uuidString: $0) }, title: title, content: content,
                       context: context ?? "", ord: ord ?? 0, created: created ?? Date())
    }
}

struct CloudPendingOp: Decodable {
    var id: String
    var batch: String
    var ts: Date
    var op: MemoryOp
    var convID: String?
    var detail: String?
    var kind: String?
    var page: PageSuggestion?
    var preview: PagePreview?
    var noteId: String?

    var local: PendingOp {
        PendingOp(id: id, batch: batch, ts: ts, op: op, convID: convID.flatMap { UUID(uuidString: $0) }, detail: detail,
                  kind: kind, page: page, preview: preview, noteId: noteId)
    }
}

/// GET /api/memory 的 knowledge：工作知识的概况
struct CloudKnowledgeStats: Decodable, Hashable {
    var items: Int?
    var stale: Int?
    var max: Int?
    /// 等待重新提炼的页面数
    var queued: Int?
    /// 服务端能访问笔记库（false 时不能「重建」）
    var available: FlexBool?
}

/// GET /api/memory 的 migration：旧记忆迁移的进度
struct CloudMigrationStatus: Decodable, Hashable {
    /// none / running / done
    var state: String?
    var done: Int?
    var total: Int?
    var suggestions: Int?
    var at: Date?
}

struct CloudDocumentSummary: Decodable {
    var id: String
    var title: String
    var chunks: Int
    var created: Date

    var local: DocumentSummary { DocumentSummary(id: id, title: title, chunks: chunks, created: created) }
}

struct CloudMemoryLogEntry: Decodable {
    var seq: Int64
    var ts: Date
    var batch: String
    var action: String
    var memoryID: String
    var before: CloudMemoryItem?
    var after: CloudMemoryItem?
    var note: String?
    var undone: FlexBool?

    var local: MemoryLogEntry {
        MemoryLogEntry(seq: seq, ts: ts, batch: batch, action: action, memoryID: memoryID,
                       before: before?.local, after: after?.local, note: note ?? "", undone: undone?.value ?? false)
    }
}

/// 语音识别纠错：识别常把 right 写成 wrong，会议转写时直接替换（服务器 src/memory/model.ts SpeechFix）
struct SpeechFix: Codable, Hashable, Identifiable {
    var wrong: String
    var right: String
    var id: String { wrong }
}

extension SpeechFix {
    /// 系统识别出来的文字按确认过的纠错替换：和服务器转写同一套规则（server/src/meetings/speechFixes.ts，经 JSCore）
    static func apply(_ text: String, _ fixes: [SpeechFix]) -> String {
        guard !fixes.isEmpty, !text.isEmpty else { return text }
        return JSCore.call("speech.applyFixes", text, fixes) ?? text
    }
}

/// GET /api/memory
struct CloudMemoryState: Decodable {
    var memories: [CloudMemoryItem]?
    var pending: [CloudPendingOp]?
    var documents: [CloudDocumentSummary]?
    var conversationChunks: Int?
    var indexed: JSONValue?
    var vocabulary: [String]?
    /// 确认过的语音识别纠错（旧服务器没有）
    var speechFixes: [SpeechFix]?
    var status: String?
    var lastError: String?
    /// 服务端上次定期整理的时间
    var lastConsolidation: Date?
    var knowledge: CloudKnowledgeStats?
    /// 常驻（核心资料）的总字数
    var coreChars: Int?
    var migration: CloudMigrationStatus?

    /// 「已建立索引」显示的文字：服务端可能给字符串、数字或 {done, total}
    var indexedText: String {
        guard let indexed else { return "—" }
        switch indexed {
        case .string(let s): return s
        case .number(let n): return "\(Int(n))"
        case .bool(let b): return b ? String(localized: "已完成") : String(localized: "未完成")
        case .object(let o):
            if case .number(let d)? = o["done"], case .number(let t)? = o["total"] {
                return t == 0 ? "—" : "\(Int(d))/\(Int(t))"
            }
            if case .number(let d)? = o["indexed"], case .number(let t)? = o["total"] {
                return t == 0 ? "—" : "\(Int(d))/\(Int(t))"
            }
            return "—"
        default: return "—"
        }
    }
}

struct CloudSearchHit: Decodable {
    var id: String
    var kind: String
    var memory: CloudMemoryItem?
    var chunk: CloudKnowledgeChunk?
    var text: String
    var vector: Double?
    var keyword: Double?
    var fused: Double?
    var rerank: Double?
    var score: Double?

    var local: SearchHit? {
        let k: SearchHit.Kind
        if let m = memory { k = .memory(m.local) }
        else if let c = chunk { k = .chunk(c.local) }
        else { return nil }
        var h = SearchHit(id: id, kind: k, text: text)
        h.vector = Float(vector ?? -1)
        h.keyword = keyword ?? 0
        // score = rerank ?? fused；服务端只给 score 时放进 fused
        h.fused = fused ?? score ?? 0
        h.rerank = rerank
        return h
    }
}

struct CloudSearchResult: Decodable {
    var hits: [CloudSearchHit]
    var degraded: String?
}

/// 列表接口可能直接返回数组，也可能包在对象里，例如 {"logs": [...]}
struct CloudList<T: Decodable>: Decodable {
    var items: [T]

    private struct AnyKey: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    init(from decoder: Decoder) throws {
        if let arr = try? decoder.singleValueContainer().decode([T].self) {
            items = arr
            return
        }
        let c = try decoder.container(keyedBy: AnyKey.self)
        for key in c.allKeys {
            if let arr = try? c.decode([T].self, forKey: key) {
                items = arr
                return
            }
        }
        items = []
    }
}

// MARK: - 笔记库（/api/notes，对应 server/src/protocol.ts 的 NoteMeta 等）

struct CloudNoteMeta: Codable, Hashable, Sendable {
    var id: String
    var path: String
    /// md / file / dir
    var kind: String
    var rev: Int
    var seq: Int
    var hash: String
    var size: Int
    var mtime: Double
    var deleted: Bool
    var title: String
    var tags: [String]
    /// frontmatter 里的别名；没有时为 nil
    var aliases: [String]?
    /// 图标：笔记是 frontmatter 的 icon，文件夹是服务器上存的（emoji 或内置图标名）
    var icon: String?
}

struct CloudNoteChanges: Decodable, Sendable {
    var seq: Int
    var changes: [CloudNoteMeta]
}

struct CloudNoteSaveBody: Encodable, Sendable {
    var id: String?
    var path: String
    var baseRev: Int
    var content: String
    var mtime: Double?
}

struct CloudNoteSaveResult: Decodable, Sendable {
    var note: CloudNoteMeta
    var content: String?
    var merged: Bool?
    var conflict: CloudNoteMeta?
}

struct ConversationTaskLink: Decodable {
    let id: UUID
    let convId: UUID
    let title: String
    let enabled: Bool
    let revision: Int?

    func deletionQuery(pause: Bool) -> String {
        "?taskId=\(id.uuidString)&taskRevision=\(revision ?? 0)&taskAction=" + (pause && enabled ? "pause" : "keep")
    }
}

/// 按确认时的快照提交。离线、服务器拒绝或等待期间切换账号都不能清理本地文件。
struct ConversationDeletion {
    let id: UUID
    let linked: ConversationTaskLink?
    let pause: Bool

    @MainActor
    func perform(checkAccount: () throws -> Void, request: (String) async throws -> Void,
                 removeLocal: () -> Void) async throws {
        try checkAccount()
        try await request("/conversations/" + id.uuidString + (linked?.deletionQuery(pause: pause) ?? ""))
        try checkAccount()
        removeLocal()
    }
}

/// 中断后只有当前这一项需要回查，后面的请求尚未发出。
struct ConversationDeletionBatch {
    let ids: [UUID]
    private(set) var removed: [UUID] = []
    init(ids: [UUID]) { self.ids = ids }
    var remaining: [UUID] { Array(ids.dropFirst(removed.count)) }
    var untouched: Int { max(0, ids.count - removed.count - 1) }

    mutating func confirmed(_ id: UUID) {
        if ids.dropFirst(removed.count).first == id { removed.append(id) }
    }
}
