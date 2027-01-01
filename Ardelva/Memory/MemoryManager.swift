import Foundation
import Observation

/// 记忆系统的客户端：记忆、待确认、资料索引、修改记录都在服务器上（/api/memory，见 server/MEMORY_API.md），
/// 提取、检索、整理、热词也由服务器完成。这里拉取数据给记忆页显示，把页面上的操作转给服务器。
@MainActor
@Observable
final class MemoryManager {
    let store: AppStore

    // 界面展示
    private(set) var memories: [MemoryItem] = []
    private(set) var pending: [PendingOp] = []
    private(set) var documents: [DocumentSummary] = []
    private(set) var conversationChunks = 0
    /// 语音识别热词（服务器从记忆中提取的专有名词）
    private(set) var speechVocabulary: [String] = []
    /// 确认过的语音识别纠错（会议转写时直接替换）
    private(set) var speechFixes: [SpeechFix] = []
    var status: String?
    var lastError: String?

    @ObservationIgnored weak var cloud: CloudSession?
    @ObservationIgnored weak var notes: NotesStore?

    private(set) var indexedRatio = "—"
    /// 上次定期整理（服务器记录）
    private(set) var lastConsolidation: Date?
    /// 工作知识的概况、常驻字数、旧记忆迁移进度
    private(set) var knowledgeStats: CloudKnowledgeStats?
    private(set) var coreChars: Int?
    private(set) var migration: CloudMigrationStatus?

    /// 个人记忆（「关于你」）和工作知识（只读）
    var personalMemories: [MemoryItem] { memories.filter { !$0.isKnowledge } }
    var knowledgeMemories: [MemoryItem] { memories.filter(\.isKnowledge) }

    init(store: AppStore) {
        self.store = store
    }

    // MARK: 加载

    func load() async {
        await refreshFromCloud()
    }

    /// 登录、换账号或退出登录后：清掉上一个账号的数据，重新拉取
    func accountChanged() async {
        status = nil
        lastError = nil
        memories = []
        pending = []
        documents = []
        conversationChunks = 0
        speechVocabulary = []
        speechFixes = []
        indexedRatio = "—"
        lastConsolidation = nil
        knowledgeStats = nil
        coreChars = nil
        migration = nil
        await refreshFromCloud()
    }

    /// 从服务端拉取记忆页面需要的全部数据（收到 memory_changed 时也会调用）
    func refreshFromCloud() async {
        guard let api = cloud?.api else { return }
        do {
            let s = try await api.request("GET", "/memory", as: CloudMemoryState.self)
            memories = (s.memories ?? []).map(\.local)
            pending = (s.pending ?? []).map(\.local)
            documents = (s.documents ?? []).map(\.local)
            conversationChunks = s.conversationChunks ?? 0
            indexedRatio = s.indexedText
            lastConsolidation = s.lastConsolidation
            knowledgeStats = s.knowledge
            coreChars = s.coreChars
            migration = s.migration
            speechVocabulary = s.vocabulary ?? []
            speechFixes = s.speechFixes ?? []
            status = s.status
            lastError = s.lastError
        } catch {
            lastError = String(localized: "读取云端记忆失败：\(error.localizedDescription)")
        }
    }

    // MARK: 检索

    func search(_ query: String, scope: SearchScope = .all, limit: Int = 10) async -> (hits: [SearchHit], degraded: String?) {
        guard let api = cloud?.api else { return ([], String(localized: "云端未连接")) }
        let body: [String: JSONValue] = ["query": .string(query), "scope": .string(scope.rawValue), "limit": .number(Double(limit))]
        do {
            let r = try await api.request("POST", "/memory/search", body: body, as: CloudSearchResult.self)
            return (r.hits.compactMap(\.local), r.degraded)
        } catch {
            return ([], String(localized: "云端检索失败：\(error.localizedDescription)"))
        }
    }

    // MARK: 修改记忆

    func add(_ content: String, category: String = "其他", core: Bool = false, expires: Date? = nil) async -> MemoryItem? {
        guard let api = cloud?.api else { return nil }
        var body: [String: JSONValue] = ["content": .string(content), "category": .string(category), "core": .bool(core)]
        if let expires { body["expires"] = .string(Self.dayString(expires)) }
        do {
            let item = try await api.request("POST", "/memory", body: body, as: CloudMemoryItem.self)
            await refreshFromCloud()
            return item.local
        } catch {
            // 409：和已有记忆几乎一样，不重复保存
            if (error as? CloudError)?.statusCode != 409 { lastError = String(localized: "云端记忆操作失败：\(error.localizedDescription)") }
            return nil
        }
    }

    /// expires：nil = 不改；.some(nil) = 清除到期时间
    func update(_ id: String, content: String? = nil, category: String? = nil, core: Bool? = nil, expires: Date?? = nil) async -> Bool {
        var body: [String: JSONValue] = [:]
        if let content { body["content"] = .string(content) }
        if let category { body["category"] = .string(category) }
        if let core { body["core"] = .bool(core) }
        if let expires { body["expires"] = expires.map { JSONValue.string(Self.dayString($0)) } ?? JSONValue.null }
        return await cloudCall("PATCH", "/memory/" + CloudAPI.segment(id), body: body)
    }

    func delete(_ item: MemoryItem) async -> Bool {
        let updated = Int64((item.updated.timeIntervalSince1970 * 1000).rounded())
        return await cloudCall("DELETE", "/memory/" + CloudAPI.segment(item.id) + "?updated=\(updated)")
    }

    /// 撤销一批修改
    func undo(batch: String) async {
        let body: [String: String] = ["batch": batch]
        await cloudCall("POST", "/memory/undo", body: body)
    }

    func logs() async -> [MemoryLogEntry] {
        guard let api = cloud?.api else { return [] }
        do {
            return try await api.request("GET", "/memory/logs", as: CloudList<CloudMemoryLogEntry>.self).items.map(\.local)
        } catch {
            lastError = String(localized: "读取云端修改记录失败：\(error.localizedDescription)")
            return []
        }
    }

    /// 手动添加一条语音识别纠错（直接算确认过）
    @discardableResult
    func addSpeechFix(wrong: String, right: String) async -> Bool {
        await cloudCall("POST", "/memory/speech-fixes", body: SpeechFix(wrong: wrong, right: right))
    }

    func removeSpeechFix(_ f: SpeechFix) async {
        await cloudCall("DELETE", "/memory/speech-fixes/\(CloudAPI.segment(f.wrong))")
    }

    func approve(_ p: PendingOp) async {
        await cloudCall("POST", "/memory/pending/\(CloudAPI.segment(p.id))/approve")
    }

    func reject(_ p: PendingOp) async {
        await cloudCall("POST", "/memory/pending/\(CloudAPI.segment(p.id))/reject")
    }

    /// 确认前修改一条页面修改建议
    func editPending(_ p: PendingOp, text: String, action: String?) async -> Bool {
        var body: [String: JSONValue] = ["text": .string(text)]
        if let action { body["action"] = .string(action) }
        return await cloudCall("PATCH", "/memory/pending/\(CloudAPI.segment(p.id))", body: body)
    }

    /// 工作知识「重建」：清空后从知识库全部实体页重新提炼
    func rebuildKnowledge() {
        cloudAction("/memory/knowledge/rebuild", status: String(localized: "正在重建工作知识…"))
    }

    /// 一次性迁移旧记忆：客观事实变成页面修改建议
    func migrateMemories() {
        cloudAction("/memory/migrate", status: String(localized: "正在整理旧记忆…"))
    }

    /// 重新计算全部向量
    func rebuildIndex() {
        cloudAction("/memory/rebuild", status: String(localized: "正在重建索引…"))
    }

    /// 立即整理记忆（服务器每天也会自动整理）
    func consolidate() {
        cloudAction("/memory/consolidate", status: String(localized: "正在整理记忆…"))
    }

    func refreshVocabulary() {
        cloudAction("/memory/vocabulary/refresh", status: String(localized: "正在生成热词…"))
    }

    func deleteDocument(_ id: String) async {
        await cloudCall("DELETE", "/memory/documents/" + CloudAPI.segment(id))
    }

    func wipe(memories m: Bool, knowledge k: Bool) async {
        let body: [String: Bool] = ["memories": m, "knowledge": k]
        await cloudCall("POST", "/memory/wipe", body: body)
    }

    /// 服务端接受的日期格式：那一天结束时到期
    nonisolated static func dayString(_ d: Date) -> String {
        let c = Calendar.current.dateComponents([.year, .month, .day], from: d)
        return String(format: "%04d-%02d-%02d", c.year ?? 1970, c.month ?? 1, c.day ?? 1)
    }

    /// 待确认条目的说明：服务端给了说明就用服务端的
    func describe(_ p: PendingOp) -> String {
        if let d = p.detail, !d.isEmpty { return d }
        return describe(p.op)
    }

    /// 待确认条目的说明（update / delete 显示原内容）
    func describe(_ op: MemoryOp) -> String {
        let old = op.id.flatMap { id in memories.first { $0.id == id }?.content } ?? String(localized: "（已不存在）")
        switch op.op {
        case "add": return String(localized: "新增：\(op.content ?? "")")
        case "update": return String(localized: "修改：\(old)\n→ \(op.content ?? old)")
        default: return String(localized: "删除：\(old)") + (op.reason.map { String(localized: "\n原因：\($0)") } ?? "")
        }
    }

    // MARK: 语音识别热词

    /// 服务器统一处理开关、排序、排除和去重，不再拼入设备上的设置草稿。
    func speechHints(limit: Int = 100) -> [String] {
        Array((cloud?.speechHints ?? []).prefix(max(0, limit)))
    }

    /// 系统识别（不经过服务器转写）时在设备上替换用的纠错：热词接口随热词一起刷新的那份，没有时用记忆快照里的
    func recognitionFixes() -> [SpeechFix] {
        if let fixes = cloud?.speechFixes, !fixes.isEmpty { return fixes }
        return speechFixes
    }

    // MARK: 请求

    /// 调用一个记忆接口，成功后刷新；返回是否成功
    @discardableResult
    private func cloudCall(_ method: String, _ path: String, body: (any Encodable)? = nil) async -> Bool {
        guard let api = cloud?.api else {
            lastError = String(localized: "云端未连接")
            return false
        }
        do {
            try await api.perform(method, path, body: body, timeout: 120)
            await refreshFromCloud()
            return true
        } catch {
            lastError = String(localized: "云端记忆操作失败：\(error.localizedDescription)")
            return false
        }
    }

    /// 耗时的后台操作（重建索引、整理、生成热词）：先显示状态，完成后刷新
    private func cloudAction(_ path: String, status text: String) {
        status = text
        Task {
            await cloudCall("POST", path)
            if status == text { status = nil }
        }
    }
}
