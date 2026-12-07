import Foundation
import Observation

/// 一次检索的结果，放进系统提示词
struct Recall {
    var core: [MemoryItem] = []
    var memories: [(item: MemoryItem, score: Double)] = []
    var chunks: [(chunk: KnowledgeChunk, score: Double)] = []
    /// 检索服务出问题时的说明（例如退回了关键词检索）
    var degraded: String?
}

struct SearchHit: Identifiable {
    enum Kind { case memory(MemoryItem), chunk(KnowledgeChunk) }
    let id: String
    let kind: Kind
    let text: String
    var vector: Float = -1
    var keyword: Double = 0
    var fused: Double = 0
    var rerank: Double?

    var score: Double { rerank ?? fused }
}

enum SearchScope: String, CaseIterable {
    case all, memories, conversations, documents
}

/// 记忆系统：
/// - 记忆库与知识库存在本地 SQLite，向量常驻内存，检索在手机上算
/// - 向量化（Qwen3-Embedding）和重排（Qwen3-Reranker）调用自建服务器
/// - 提取、整理、文档上下文增强调用模型服务商（默认跟随当前服务商）
/// - 云端模式：公开接口全部转发给服务端（/api/memory），提取和检索都由服务端完成
@MainActor
@Observable
final class MemoryManager {
    let store: AppStore
    private let db = MemoryDB.shared

    // 界面展示
    private(set) var memories: [MemoryItem] = []
    private(set) var pending: [PendingOp] = []
    private(set) var documents: [DocumentSummary] = []
    private(set) var conversationChunks = 0
    /// 语音识别热词（从记忆中提取的专有名词）
    private(set) var speechVocabulary: [String] = []
    var status: String?
    var lastError: String?

    // 检索用的内存索引
    private var memoryVectors: [String: [Float]] = [:]
    private var chunks: [KnowledgeChunk] = []
    private var chunkVectors: [String: [Float]] = [:]
    private var loaded = false

    /// 后台任务串行执行，避免同时改记忆库
    private var queue: Task<Void, Never>?

    // 云端模式
    @ObservationIgnored weak var cloud: CloudSession?
    private var cloudIndexed = "—"
    private var cloudLastConsolidation: Date?
    /// 云端：工作知识的概况、常驻字数、旧记忆迁移进度（本机模式为 nil）
    private(set) var knowledgeStats: CloudKnowledgeStats?
    private(set) var coreChars: Int?
    private(set) var migration: CloudMigrationStatus?

    /// 个人记忆（「关于你」）和工作知识（只读，云端才有）
    var personalMemories: [MemoryItem] { memories.filter { !$0.isKnowledge } }
    var knowledgeMemories: [MemoryItem] { memories.filter(\.isKnowledge) }

    /// 上次定期整理：云端以服务端记录为准
    var lastConsolidation: Date? { isCloud ? cloudLastConsolidation : store.settings.memoryLastConsolidation }
    var isCloud: Bool { cloud?.isActive ?? false }

    init(store: AppStore) {
        self.store = store
        store.onDeleteConversation = { [weak self] id in self?.forgetConversation(id) }
    }

    // MARK: 服务

    private var embedder: EmbeddingClient? {
        guard let cfg = store.activeService(.embedding), !cfg.model.isEmpty else { return nil }
        return EmbeddingClient(cfg: cfg, key: RetrievalHTTP.key(for: cfg, store: store))
    }

    private var reranker: RerankClient? {
        guard let cfg = store.activeService(.rerank), !cfg.model.isEmpty else { return nil }
        return RerankClient(cfg: cfg, key: RetrievalHTTP.key(for: cfg, store: store))
    }

    /// 记忆整理用的模型：可以单独指定，默认跟随当前服务商
    var provider: Provider? {
        store.providers.first { $0.id == store.settings.memoryProviderID } ?? store.currentProvider
    }

    private func complete(system: String, _ user: String) async throws -> String {
        guard let p = provider, !p.model.isEmpty else { throw ToolError.message(String(localized: "没有可用的模型服务")) }
        let client = LLMFactory.client(for: p, apiKey: Keychain.get(p.keychainKey) ?? "")
        let r = try await client.complete(system: system, messages: [ChatMessage(role: .user, text: user)], tools: []) { _ in }
        return r.text
    }

    private func enqueue(_ work: @escaping @MainActor () async -> Void) {
        let prev = queue
        queue = Task { @MainActor in
            await prev?.value
            await work()
        }
    }

    // MARK: 加载

    func load() async {
        if isCloud { await refreshFromCloud(); return }
        guard !loaded else { return }
        loaded = true
        await migrateLegacy()
        await reloadFromDB()
        await loadVocabulary()
        enqueue { await self.ensureEmbeddings() }
        consolidateIfDue()
    }

    /// 旧版「长期记忆」列表搬进记忆库，作为核心资料（旧版本里它们本来就每次都带上）
    private func migrateLegacy() async {
        guard await db.meta("legacy.migrated") == nil else { return }
        for m in store.memories {
            await db.upsert(MemoryItem(id: m.id, content: m.content, core: true, created: m.createdAt, updated: m.createdAt),
                            vector: nil, sig: nil)
        }
        await db.setMeta("legacy.migrated", "1")
        if !store.memories.isEmpty {
            store.memories = []
            store.save()
        }
    }

    private func reloadFromDB() async {
        let rows = await db.allMemories()
        memories = rows.map(\.item)
        let sig = embedder?.signature
        memoryVectors = [:]
        for r in rows where r.vector != nil && r.sig == sig { memoryVectors[r.item.id] = r.vector }
        let crows = await db.allChunks()
        chunks = crows.map(\.chunk)
        chunkVectors = [:]
        for r in crows where r.vector != nil && r.sig == sig { chunkVectors[r.chunk.id] = r.vector }
        await refreshLists()
    }

    private func refreshLists() async {
        pending = await db.pending()
        documents = await db.documents()
        conversationChunks = chunks.filter { $0.source == .conversation }.count
    }

    /// 给还没有向量（或向量模型已更换）的记忆和片段补算向量
    func ensureEmbeddings() async {
        if isCloud { await refreshFromCloud(); return }
        guard let e = embedder else { return }
        let sig = e.signature
        let missingMem = memories.filter { memoryVectors[$0.id] == nil }
        let missingChunks = chunks.filter { chunkVectors[$0.id] == nil }
        let total = missingMem.count + missingChunks.count
        guard total > 0 else { return }
        var done = 0
        do {
            for batch in stride(from: 0, to: missingMem.count, by: 64).map({ Array(missingMem[$0..<min($0 + 64, missingMem.count)]) }) {
                status = String(localized: "正在建立索引 \(done)/\(total)")
                let vs = try await e.embed(batch.map(\.content))
                for (m, v) in zip(batch, vs) {
                    memoryVectors[m.id] = v
                    await db.setMemoryVector(m.id, v, sig: sig)
                }
                done += batch.count
            }
            for batch in stride(from: 0, to: missingChunks.count, by: 32).map({ Array(missingChunks[$0..<min($0 + 32, missingChunks.count)]) }) {
                status = String(localized: "正在建立索引 \(done)/\(total)")
                let vs = try await e.embed(batch.map(\.embedText))
                for (c, v) in zip(batch, vs) {
                    chunkVectors[c.id] = v
                    await db.setChunkVector(c.id, v, sig: sig)
                }
                done += batch.count
            }
            lastError = nil
        } catch {
            lastError = String(localized: "建立索引失败：\(error.localizedDescription)")
        }
        status = nil
    }

    /// 更换向量模型或维度后：清空内存里的向量，全部重算
    func rebuildIndex() {
        if isCloud { cloudAction("/memory/rebuild", status: String(localized: "正在重建索引…")); return }
        memoryVectors = [:]
        chunkVectors = [:]
        enqueue { await self.ensureEmbeddings() }
    }

    // MARK: 检索

    /// 混合检索：向量 + 关键词，按排名融合，再交给重排模型精排
    func search(_ query: String, scope: SearchScope = .all, limit: Int = 10, excludeConv: UUID? = nil,
                includeCore: Bool = true, useRerank: Bool = true) async -> (hits: [SearchHit], degraded: String?) {
        if isCloud { return await cloudSearch(query, scope: scope, limit: limit) }
        var degraded: String?
        var qvec: [Float]?
        if let e = embedder {
            do { qvec = try await e.embedOne(query, query: true) }
            catch { degraded = String(localized: "向量服务不可用，已退回关键词检索（\(error.localizedDescription)）") }
        } else {
            degraded = String(localized: "未配置向量服务，只用关键词检索")
        }

        var cands: [SearchHit] = []
        if scope == .all || scope == .memories {
            for m in memories where includeCore || !m.core {
                var h = SearchHit(id: "m:\(m.id)", kind: .memory(m), text: m.content)
                if let q = qvec, let v = memoryVectors[m.id] { h.vector = VectorMath.dot(q, v) }
                cands.append(h)
            }
        }
        if scope != .memories {
            var cs = chunks.filter { c in
                if let ex = excludeConv, c.convID == ex, c.source == .conversation { return false }
                switch scope {
                case .conversations: return c.source == .conversation
                case .documents: return c.source == .document
                default: return true
                }
            }.map { c -> SearchHit in
                var h = SearchHit(id: "c:\(c.id)", kind: .chunk(c), text: c.embedText)
                if let q = qvec, let v = chunkVectors[c.id] { h.vector = VectorMath.dot(q, v) }
                return h
            }
            // 片段可能很多：有向量时只对向量前 300 名再算关键词
            if qvec != nil && cs.count > 300 {
                cs = Array(cs.sorted { $0.vector > $1.vector }.prefix(300))
            }
            cands += cs
        }
        guard !cands.isEmpty else { return ([], degraded) }

        let kw = KeywordScorer.scores(query: query, texts: cands.map(\.text))
        for i in cands.indices { cands[i].keyword = kw[i] }

        // 排名融合（RRF）
        let byVec = cands.indices.sorted { cands[$0].vector > cands[$1].vector }
        let byKw = cands.indices.sorted { cands[$0].keyword > cands[$1].keyword }
        var fused = [Double](repeating: 0, count: cands.count)
        if qvec != nil { for (r, i) in byVec.enumerated() where cands[i].vector > 0.2 { fused[i] += 1 / Double(60 + r) } }
        for (r, i) in byKw.enumerated() where cands[i].keyword > 0 { fused[i] += 1 / Double(60 + r) }
        for i in cands.indices { cands[i].fused = fused[i] }
        var top = cands.filter { $0.fused > 0 }.sorted { $0.fused > $1.fused }.prefix(max(limit * 4, 40)).map { $0 }

        if useRerank, let r = reranker, !top.isEmpty {
            do {
                let ranked = try await r.rerank(query: query, documents: top.map(\.text))
                for (idx, s) in ranked where idx < top.count { top[idx].rerank = s }
                top.sort { ($0.rerank ?? 0) > ($1.rerank ?? 0) }
            } catch {
                degraded = (degraded.map { $0 + String(localized: "；") } ?? "") + String(localized: "重排服务不可用（\(error.localizedDescription)）")
            }
        }
        return (Array(top.prefix(limit)), degraded)
    }

    /// 每轮对话开始前调用：核心资料 + 相关记忆 + 相关资料
    func recall(convID: UUID, query: String) async -> Recall {
        if !loaded { await load() }
        var r = Recall(core: memories.filter(\.core))
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, memories.count > r.core.count || !chunks.isEmpty else { return r }
        let wanted = store.settings.recallMemories + store.settings.recallChunks
        let (hits, degraded) = await search(q, limit: wanted * 2, excludeConv: convID, includeCore: false)
        r.degraded = degraded
        let reranked = hits.contains { $0.rerank != nil }
        for h in hits {
            switch h.kind {
            case .memory(let m):
                // 重排分数是相关概率；没有重排时用融合分数，只取前几名
                if r.memories.count < store.settings.recallMemories && (!reranked || (h.rerank ?? 0) >= 0.1) {
                    r.memories.append((m, h.score))
                }
            case .chunk(let c):
                if r.chunks.count < store.settings.recallChunks && (!reranked || (h.rerank ?? 0) >= 0.2) {
                    r.chunks.append((c, h.score))
                }
            }
        }
        return r
    }

    /// en：英文账号用英文标题和说明（记忆内容本身按写下时的语言；和服务器 memory/service.ts 一致）
    static func promptSection(_ r: Recall, en: Bool = false) -> String {
        var s = ""
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        if !r.core.isEmpty {
            s += (en ? "\n\n## Core facts about the user\n" : "\n\n## 关于用户的核心资料\n") + r.core.map { "- [\($0.id)] \($0.content)" }.joined(separator: "\n")
        }
        if !r.memories.isEmpty {
            s += (en ? "\n\n## Possibly relevant memories (most relevant first)\n" : "\n\n## 可能相关的记忆（按相关度排序）\n") + r.memories.map { "- " + MemoryPrompts.line($0.item) }.joined(separator: "\n")
        }
        if !r.chunks.isEmpty {
            s += en ? "\n\n## Possibly relevant material (from earlier chats and the user's documents; for reference only)"
                : "\n\n## 可能相关的资料（来自以前的对话和用户的文档，仅供参考）"
            for (i, c) in r.chunks.enumerated() {
                if en {
                    let src = c.chunk.source == .document ? "document \"\(c.chunk.title)\"" : c.chunk.title
                    s += "\n[\(i + 1)] Source: \(src), \(f.string(from: c.chunk.created))\n\(c.chunk.content)"
                } else {
                    let src = c.chunk.source == .document ? "文档「\(c.chunk.title)」" : c.chunk.title
                    s += "\n[\(i + 1)] 来源：\(src)，\(f.string(from: c.chunk.created))\n\(c.chunk.content)"
                }
            }
        }
        if !s.isEmpty {
            s += en ? "\n\nWork memories into your answer naturally; don't recite them one by one. If a memory conflicts with what the user just said, go with the user. Use memory_search when you need more."
                : "\n\n使用记忆时自然地融入回答，不要逐条复述；记忆和用户刚说的话冲突时以用户为准。需要更多信息时可以用 memory_search。"
        }
        return s
    }

    // MARK: 修改记忆

    /// 执行一批修改并记录，返回给用户看的摘要
    @discardableResult
    func apply(_ ops: [MemoryOp], batch: String = UUID().uuidString, conv: UUID?, note: String) async -> [String] {
        var summary: [String] = []
        let e = embedder
        let sig = e?.signature
        var coreCount = memories.filter(\.core).count
        for op in ops {
            switch op.op {
            case "add":
                guard let content = op.content, !content.isEmpty else { continue }
                let v = try? await e?.embedOne(content)
                // 和已有记忆几乎一样的不重复添加
                if let v, memoryVectors.values.contains(where: { VectorMath.dot($0, v) > 0.95 }) { continue }
                if memories.contains(where: { $0.content == content }) { continue }
                var m = MemoryItem(content: content, category: op.category ?? "其他", sourceConv: conv)
                if op.core == true && coreCount < 20 { m.core = true; coreCount += 1 }
                await db.upsert(m, vector: v, sig: sig)
                await db.log(batch: batch, action: "add", memoryID: m.id, before: nil, after: m, note: note)
                memories.insert(m, at: 0)
                if let v { memoryVectors[m.id] = v }
                summary.append(String(localized: "新增「\(content)」"))
            case "update":
                guard let id = op.id, let i = memories.firstIndex(where: { $0.id == id }) else { continue }
                let before = memories[i]
                var m = before
                if let c = op.content, !c.isEmpty { m.content = c }
                if let c = op.category { m.category = c }
                // 核心资料最多 20 条
                if let core = op.core, core != m.core, !core || coreCount < 20 {
                    m.core = core
                    coreCount += core ? 1 : -1
                }
                guard m != before else { continue }
                m.updated = Date()
                var v = memoryVectors[id]
                if m.content != before.content { v = try? await e?.embedOne(m.content) }
                await db.upsert(m, vector: v, sig: v == nil ? nil : sig)
                await db.log(batch: batch, action: "update", memoryID: id, before: before, after: m, note: note)
                memories[i] = m
                memoryVectors[id] = v
                summary.append(m.content != before.content ? String(localized: "修改「\(before.content)」→「\(m.content)」")
                                                           : String(localized: "调整「\(m.content)」"))
            case "delete":
                guard let id = op.id, let i = memories.firstIndex(where: { $0.id == id }) else { continue }
                let before = memories[i]
                await db.deleteMemory(id)
                await db.log(batch: batch, action: "delete", memoryID: id, before: before, after: nil,
                             note: note + (op.reason.map { "：\($0)" } ?? ""))
                memories.remove(at: i)
                memoryVectors[id] = nil
                summary.append(String(localized: "删除「\(before.content)」"))
            default:
                continue
            }
        }
        return summary
    }

    func add(_ content: String, category: String = "其他", core: Bool = false, expires: Date? = nil, conv: UUID? = nil, note: String = String(localized: "手动添加")) async -> MemoryItem? {
        if isCloud {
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
        await apply([MemoryOp(op: "add", content: content, category: category, core: core)], conv: conv, note: note)
        return memories.first { $0.content == content }
    }

    /// expires：nil = 不改；.some(nil) = 清除到期时间（只有云端支持）
    func update(_ id: String, content: String? = nil, category: String? = nil, core: Bool? = nil, expires: Date?? = nil,
                note: String = String(localized: "手动修改")) async -> Bool {
        if isCloud {
            var body: [String: JSONValue] = [:]
            if let content { body["content"] = .string(content) }
            if let category { body["category"] = .string(category) }
            if let core { body["core"] = .bool(core) }
            if let expires { body["expires"] = expires.map { JSONValue.string(Self.dayString($0)) } ?? JSONValue.null }
            return await cloudCall("PATCH", "/memory/" + CloudAPI.segment(id), body: body)
        }
        return !(await apply([MemoryOp(op: "update", id: id, content: content, category: category, core: core)], conv: nil, note: note)).isEmpty
    }

    func delete(_ id: String, note: String = String(localized: "手动删除")) async -> Bool {
        if isCloud { return await cloudCall("DELETE", "/memory/" + CloudAPI.segment(id)) }
        return !(await apply([MemoryOp(op: "delete", id: id)], conv: nil, note: note)).isEmpty
    }

    /// 撤销一批修改（反向执行，按相反顺序）
    func undo(batch: String) async {
        if isCloud {
            let body: [String: String] = ["batch": batch]
            await cloudCall("POST", "/memory/undo", body: body)
            return
        }
        let entries = await db.logs(limit: 1000).filter { $0.batch == batch && !$0.undone }
        let sig = embedder?.signature
        for e in entries {   // logs 已按时间倒序
            switch e.action {
            case "add":
                await db.deleteMemory(e.memoryID)
            case "update", "delete":
                if let b = e.before {
                    let v = try? await embedder?.embedOne(b.content)
                    await db.upsert(b, vector: v, sig: v == nil ? nil : sig)
                }
            default: break
            }
        }
        await db.markUndone(batch: batch)
        await reloadFromDB()
    }

    func logs() async -> [MemoryLogEntry] {
        if isCloud {
            guard let api = cloud?.api else { return [] }
            do {
                return try await api.request("GET", "/memory/logs", as: CloudList<CloudMemoryLogEntry>.self).items.map(\.local)
            } catch {
                lastError = String(localized: "读取云端修改记录失败：\(error.localizedDescription)")
                return []
            }
        }
        return await db.logs()
    }

    func approve(_ p: PendingOp) async {
        if isCloud { _ = await cloudCall("POST", "/memory/pending/\(CloudAPI.segment(p.id))/approve"); return }
        await apply([p.op], batch: p.batch, conv: p.convID, note: String(localized: "确认后保存"))
        await db.removePending(p.id)
        await refreshLists()
    }

    /// 确认前修改一条页面修改建议（云端）
    func editPending(_ p: PendingOp, text: String, action: String?) async -> Bool {
        guard isCloud else { return false }
        var body: [String: JSONValue] = ["text": .string(text)]
        if let action { body["action"] = .string(action) }
        return await cloudCall("PATCH", "/memory/pending/\(CloudAPI.segment(p.id))", body: body)
    }

    /// 工作知识「重建」：清空后从知识库全部实体页重新提炼（云端）
    func rebuildKnowledge() {
        guard isCloud else { return }
        cloudAction("/memory/knowledge/rebuild", status: String(localized: "正在重建工作知识…"))
    }

    /// 一次性迁移旧记忆：客观事实变成页面修改建议（云端）
    func migrateMemories() {
        guard isCloud else { return }
        cloudAction("/memory/migrate", status: String(localized: "正在整理旧记忆…"))
    }

    /// 服务端接受的日期格式：那一天结束时到期
    nonisolated static func dayString(_ d: Date) -> String {
        let c = Calendar.current.dateComponents([.year, .month, .day], from: d)
        return String(format: "%04d-%02d-%02d", c.year ?? 1970, c.month ?? 1, c.day ?? 1)
    }

    func reject(_ p: PendingOp) async {
        if isCloud { _ = await cloudCall("POST", "/memory/pending/\(CloudAPI.segment(p.id))/reject"); return }
        await db.removePending(p.id)
        await refreshLists()
    }

    /// 待确认条目的说明：云端给了说明就用云端的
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

    // MARK: 每轮对话后

    /// 对话一轮结束后在后台：提取记忆、把这一轮存进对话知识库、把新文档存进文档知识库
    func afterTurn(_ convID: UUID) {
        guard !isCloud else { return }
        enqueue {
            guard let conv = self.store.conversation(convID) else { return }
            if self.store.settings.autoMemory { await self.extract(conv) }
            if self.store.settings.indexConversations { await self.indexLastExchange(conv) }
            await self.indexNewDocuments(conv)
            await self.refreshLists()
        }
    }

    private func lastExchange(_ conv: Conversation) -> (user: ChatMessage, reply: String)? {
        guard let ui = conv.messages.lastIndex(where: { $0.role == .user }) else { return nil }
        let reply = conv.messages[(ui + 1)...].filter { $0.role == .assistant && !$0.isNote }
            .map(\.text).filter { !$0.isEmpty }.joined(separator: "\n")
        return (conv.messages[ui], reply)
    }

    private func extract(_ conv: Conversation) async {
        guard let ex = lastExchange(conv) else { return }
        let user = ex.user, reply = ex.reply
        let u = user.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard u.count >= 2 else { return }

        // 前两轮作为上下文
        let prior = conv.messages.filter { ($0.role == .user || $0.role == .assistant) && !$0.isNote && !$0.text.isEmpty }
            .dropLast(2).suffix(4)
            .map { "\($0.role == .user ? "用户" : "助理")：\(String($0.text.prefix(600)))" }.joined(separator: "\n")
        let related = await search(u + "\n" + String(reply.prefix(500)), scope: .memories, limit: 30,
                                   includeCore: true, useRerank: false).hits
        var existing: [MemoryItem] = memories.filter(\.core)
        for h in related { if case .memory(let m) = h.kind, !existing.contains(m) { existing.append(m) } }

        var input = "当前时间：\(DateParse.display(Date()))\n\n## 已有的相关记忆\n"
        input += existing.isEmpty ? "（无）" : existing.map(MemoryPrompts.line).joined(separator: "\n")
        if !prior.isEmpty { input += "\n\n## 之前的对话（仅作上下文）\n\(prior)" }
        input += "\n\n## 最近一轮对话\n用户：\(u)"
        if let atts = user.attachments, !atts.isEmpty { input += "\n（附件：\(atts.map(\.filename).joined(separator: "、"))）" }
        input += "\n助理：\(String(reply.prefix(3000)))"

        do {
            let out = try await complete(system: MemoryPrompts.extractSystem, input)
            guard let ops = MemoryPrompts.parseOps(out), !ops.isEmpty else { return }
            let batch = UUID().uuidString
            if store.settings.confirmMemory {
                await db.addPending(ops, batch: batch, conv: conv.id)
                if store.settings.notifyMemoryInChat {
                    note(String(localized: "有 \(ops.count) 条记忆等待确认，到 设置 > 记忆 中查看。"), conv.id)
                }
            } else {
                let summary = await apply(ops, batch: batch, conv: conv.id, note: String(localized: "从对话「\(conv.title)」中提取"))
                if !summary.isEmpty && store.settings.notifyMemoryInChat {
                    note(String(localized: "已更新记忆：\(summary.joined(separator: String(localized: "；")))（可在 设置 > 记忆 > 修改记录 中撤销）"), conv.id)
                }
            }
            lastError = nil
        } catch {
            lastError = String(localized: "提取记忆失败：\(error.localizedDescription)")
        }
    }

    private func note(_ text: String, _ convID: UUID) {
        store.append(ChatMessage(role: .assistant, text: text, isNote: true), to: convID)
        store.save()
    }

    // MARK: 对话知识库

    private func exchangeChunk(_ conv: Conversation, user: ChatMessage, reply: String) -> KnowledgeChunk? {
        let u = user.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !u.isEmpty || !reply.isEmpty else { return nil }
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        var content = "用户：\(String(u.prefix(800)))"
        if let atts = user.attachments, !atts.isEmpty { content += "（附件：\(atts.map(\.filename).joined(separator: "、"))）" }
        content += "\n助理：\(String(reply.prefix(1600)))"
        return KnowledgeChunk(id: user.id.uuidString, source: .conversation, sourceID: conv.id.uuidString, convID: conv.id,
                              title: "对话「\(conv.title)」", content: content, created: user.createdAt)
    }

    private func indexLastExchange(_ conv: Conversation) async {
        guard let ex = lastExchange(conv), let c = exchangeChunk(conv, user: ex.user, reply: ex.reply) else { return }
        await insert([c])
    }

    /// 把所有历史对话存进知识库（第一次启用时，或手动重建）
    func indexAllConversations() {
        guard !isCloud else { return }   // 云端的对话由服务端自动入库
        enqueue {
            var all: [KnowledgeChunk] = []
            for conv in self.store.conversations {
                let msgs = conv.messages
                for (i, m) in msgs.enumerated() where m.role == .user {
                    let end = msgs[(i + 1)...].firstIndex { $0.role == .user } ?? msgs.endIndex
                    let reply = msgs[(i + 1)..<end].filter { $0.role == .assistant && !$0.isNote }.map(\.text)
                        .filter { !$0.isEmpty }.joined(separator: "\n")
                    if let c = self.exchangeChunk(conv, user: m, reply: reply) { all.append(c) }
                }
            }
            self.status = String(localized: "正在整理历史对话（\(all.count) 段）")
            for batch in stride(from: 0, to: all.count, by: 64).map({ Array(all[$0..<min($0 + 64, all.count)]) }) {
                await self.insert(batch)
            }
            await self.db.setMeta("conversations.indexed", "1")
            self.status = nil
            await self.refreshLists()
        }
    }

    private func insert(_ cs: [KnowledgeChunk]) async {
        guard !cs.isEmpty else { return }
        var vectors: [[Float]?] = Array(repeating: nil, count: cs.count)
        if let e = embedder {
            do { vectors = try await e.embed(cs.map(\.embedText)).map { Optional($0) } }
            catch { lastError = String(localized: "向量化失败，稍后会自动补上：\(error.localizedDescription)") }
        }
        await db.insertChunks(cs, vectors: vectors, sig: embedder?.signature)
        let ids = Set(cs.map(\.id))
        chunks.removeAll { ids.contains($0.id) }
        chunks += cs
        for (c, v) in zip(cs, vectors) { chunkVectors[c.id] = v }
    }

    // MARK: 文档知识库

    private func indexNewDocuments(_ conv: Conversation) async {
        guard let user = conv.messages.last(where: { $0.role == .user }) else { return }
        for a in user.attachments ?? [] where a.kind != .image {
            if await db.hasChunks(sourceID: a.id.uuidString) { continue }
            await indexDocument(a, conv: conv.id)
        }
    }

    func indexDocument(_ a: Attachment, conv: UUID?) async {
        guard let text = AttachmentStore.text(a), text.count >= 50 else { return }
        let pieces = MemoryPrompts.chunk(text)
        status = String(localized: "正在把「\(a.filename)」加入知识库")
        var cs = pieces.enumerated().map { i, p in
            KnowledgeChunk(source: .document, sourceID: a.id.uuidString, convID: conv, title: a.filename, content: p, ord: i)
        }
        // 上下文增强：先概括全文，再给每一段写一句说明（并发 4 个）
        if store.settings.contextualDocs && cs.count > 1 {
            let summary = (try? await complete(system: MemoryPrompts.docSummarySystem,
                                               "文档：\(a.filename)\n\n\(String(text.prefix(30000)))")) ?? ""
            var contexts = Array(repeating: "", count: cs.count)
            let snapshot = cs
            for start in stride(from: 0, to: snapshot.count, by: 4) {
                status = String(localized: "正在分析「\(a.filename)」\(start)/\(snapshot.count)")
                await withTaskGroup(of: (Int, String).self) { group in
                    for i in start..<min(start + 4, snapshot.count) {
                        let prev = i > 0 ? String(snapshot[i - 1].content.suffix(300)) : ""
                        let input = "文档：\(a.filename)\n文档概要：\(summary)\n\n上一段结尾：\(prev)\n\n本段：\n\(snapshot[i].content)"
                        group.addTask { @MainActor in
                            (i, (try? await self.complete(system: MemoryPrompts.chunkContextSystem, input)) ?? "")
                        }
                    }
                    for await (i, c) in group { contexts[i] = c.trimmingCharacters(in: .whitespacesAndNewlines) }
                }
            }
            for i in cs.indices { cs[i].context = String(contexts[i].prefix(400)) }
        }
        for batch in stride(from: 0, to: cs.count, by: 32).map({ Array(cs[$0..<min($0 + 32, cs.count)]) }) {
            await insert(batch)
        }
        status = nil
    }

    func deleteDocument(_ id: String) async {
        if isCloud { _ = await cloudCall("DELETE", "/memory/documents/" + CloudAPI.segment(id)); return }
        await db.deleteChunks(sourceID: id)
        chunks.removeAll { $0.sourceID == id }
        await refreshLists()
    }

    private func forgetConversation(_ id: UUID) {
        guard !isCloud else { return }   // 服务端删除对话时会一并清理
        enqueue {
            await self.db.deleteConversationChunks(id)
            self.chunks.removeAll { $0.convID == id && $0.source == .conversation }
            await self.refreshLists()
        }
    }

    // MARK: 定期整理

    func consolidateIfDue() {
        guard !isCloud else { return }   // 云端每天自动整理
        refreshVocabularyIfNeeded()
        guard store.settings.dailyConsolidate, memories.count >= 10 else { return }
        if let last = store.settings.memoryLastConsolidation, Date().timeIntervalSince(last) < 20 * 3600 { return }
        consolidate()
    }

    func consolidate() {
        if isCloud { cloudAction("/memory/consolidate", status: String(localized: "正在整理记忆…")); return }
        enqueue {
            guard !self.memories.isEmpty else { return }
            self.status = String(localized: "正在整理记忆…")
            let batch = UUID().uuidString
            // 按类别分组，每组最多 150 条，避免单次输入过长
            let groups = Dictionary(grouping: self.memories, by: \.category).values
                .flatMap { g in stride(from: 0, to: g.count, by: 150).map { Array(g[$0..<min($0 + 150, g.count)]) } }
            let coreList = self.memories.filter(\.core).map(MemoryPrompts.line).joined(separator: "\n")
            var all: [String] = []
            for g in groups {
                let input = "当前时间：\(DateParse.display(Date()))\n\n## 当前的核心资料（供参考）\n\(coreList)\n\n## 待整理的记忆\n"
                    + g.map(MemoryPrompts.line).joined(separator: "\n")
                do {
                    let out = try await self.complete(system: MemoryPrompts.consolidateSystem, input)
                    guard let ops = MemoryPrompts.parseOps(out), !ops.isEmpty else { continue }
                    if self.store.settings.confirmMemory {
                        await self.db.addPending(ops, batch: batch, conv: nil)
                    } else {
                        all += await self.apply(ops, batch: batch, conv: nil, note: String(localized: "定期整理"))
                    }
                } catch {
                    self.lastError = String(localized: "整理记忆失败：\(error.localizedDescription)")
                }
            }
            self.store.settings.memoryLastConsolidation = Date()
            self.store.save()
            let doneText: String? = all.isEmpty ? nil : String(localized: "整理完成：\(all.count) 处修改")
            self.status = doneText
            await self.refreshLists()
            try? await Task.sleep(for: .seconds(4))
            if let doneText, self.status == doneText { self.status = nil }
        }
    }

    // MARK: 语音识别热词

    private func loadVocabulary() async {
        guard let s = await db.meta("speech.vocab"),
              let arr = try? JSONDecoder().decode([String].self, from: Data(s.utf8)) else { return }
        speechVocabulary = arr
    }

    private func saveVocabulary(_ terms: [String]) async {
        speechVocabulary = terms
        if let d = try? JSONEncoder().encode(terms) { await db.setMeta("speech.vocab", String(decoding: d, as: UTF8.self)) }
        await db.setMeta("speech.vocab.at", String(Date().timeIntervalSince1970))
    }

    /// 识别时用的提示词：自定义热词在前，记忆热词在后，去重
    func speechHints(limit: Int = 100) -> [String] {
        guard store.settings.speechUseMemory else { return [] }
        var seen = Set<String>()
        var out: [String] = []
        // 云端：服务端合并好的热词（自定义 + 记忆），本机刚改的自定义热词排在前面
        let memoryTerms = isCloud ? (cloud?.speechHints ?? []) : speechVocabulary
        for w in store.settings.speechCustomTerms + memoryTerms where seen.insert(w.lowercased()).inserted {
            out.append(w)
            if out.count >= limit { break }
        }
        return out
    }

    /// 没有词表，或者记忆有了明显变化时重新生成（启动和回到前台时检查）
    func refreshVocabularyIfNeeded() {
        guard !isCloud else { return }
        guard store.settings.speechUseMemory, memories.count >= 3 else { return }
        Task {
            guard let s = await db.meta("speech.vocab.at"), let t = Double(s) else { refreshVocabulary(); return }
            let at = Date(timeIntervalSince1970: t)
            let changed = memories.filter { $0.updated > at }.count
            if changed >= 5 || (changed > 0 && Date().timeIntervalSince(at) > 12 * 3600) { refreshVocabulary() }
        }
    }

    func refreshVocabulary() {
        if isCloud { cloudAction("/memory/vocabulary/refresh", status: String(localized: "正在生成热词…")); return }
        enqueue {
            guard !self.memories.isEmpty else { await self.saveVocabulary([]); return }
            // 核心资料优先，其余按更新时间，最多 400 条
            let input = self.memories
                .sorted { ($0.core ? 1 : 0, $0.updated) > ($1.core ? 1 : 0, $1.updated) }
                .prefix(400).map(\.content).joined(separator: "\n")
            do {
                let out = try await self.complete(system: MemoryPrompts.vocabSystem, input)
                guard let terms = MemoryPrompts.parseTerms(out) else {
                    self.lastError = String(localized: "生成语音热词失败：模型输出无法解析")
                    return
                }
                await self.saveVocabulary(terms)
            } catch {
                self.lastError = String(localized: "生成语音热词失败：\(error.localizedDescription)")
            }
        }
    }

    // MARK: 统计 / 清空

    var indexedRatio: String {
        if isCloud { return cloudIndexed }
        let total = memories.count + chunks.count
        let done = memories.filter { memoryVectors[$0.id] != nil }.count + chunks.filter { chunkVectors[$0.id] != nil }.count
        return total == 0 ? "—" : "\(done)/\(total)"
    }

    func wipe(memories m: Bool, knowledge k: Bool) async {
        if isCloud {
            let body: [String: Bool] = ["memories": m, "knowledge": k]
            await cloudCall("POST", "/memory/wipe", body: body)
            return
        }
        await db.wipe(memories: m, knowledge: k)
        if m { await saveVocabulary([]) }
        await reloadFromDB()
    }

    func needsConversationBackfill() async -> Bool {
        if isCloud { return false }
        return await db.meta("conversations.indexed") == nil && !store.conversations.isEmpty
    }

    // MARK: 云端

    /// 切换本地 / 云端模式后重新加载
    func modeChanged() async {
        status = nil
        lastError = nil
        if isCloud {
            memories = []
            pending = []
            documents = []
            conversationChunks = 0
            speechVocabulary = []
            await refreshFromCloud()
        } else {
            loaded = false
            cloudIndexed = "—"
            knowledgeStats = nil
            coreChars = nil
            migration = nil
            await load()
        }
    }

    /// 从服务端拉取记忆页面需要的全部数据（收到 memory_changed 时也会调用）
    func refreshFromCloud() async {
        guard isCloud, let api = cloud?.api else { return }
        do {
            let s = try await api.request("GET", "/memory", as: CloudMemoryState.self)
            guard isCloud else { return }
            memories = (s.memories ?? []).map(\.local)
            pending = (s.pending ?? []).map(\.local)
            documents = (s.documents ?? []).map(\.local)
            conversationChunks = s.conversationChunks ?? 0
            cloudIndexed = s.indexedText
            cloudLastConsolidation = s.lastConsolidation
            knowledgeStats = s.knowledge
            coreChars = s.coreChars
            migration = s.migration
            speechVocabulary = s.vocabulary ?? []
            status = s.status
            lastError = s.lastError
        } catch {
            lastError = String(localized: "读取云端记忆失败：\(error.localizedDescription)")
        }
    }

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

    private func cloudSearch(_ query: String, scope: SearchScope, limit: Int) async -> (hits: [SearchHit], degraded: String?) {
        guard let api = cloud?.api else { return ([], String(localized: "云端未连接")) }
        let body: [String: JSONValue] = ["query": .string(query), "scope": .string(scope.rawValue), "limit": .number(Double(limit))]
        do {
            let r = try await api.request("POST", "/memory/search", body: body, as: CloudSearchResult.self)
            return (r.hits.compactMap(\.local), r.degraded)
        } catch {
            return ([], String(localized: "云端检索失败：\(error.localizedDescription)"))
        }
    }
}
