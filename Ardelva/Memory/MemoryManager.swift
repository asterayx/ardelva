import Foundation
import Observation

/// 一次检索的结果，放进系统提示词
struct Recall {
    var core: [MemoryItem] = []
    var memories: [(item: MemoryItem, score: Double)] = []
    var chunks: [(chunk: KnowledgeChunk, score: Double)] = []
    /// 本来会召回、但在本机核对不上的工作知识：换成一行「用 note_read 读 [[页面#小节]]」（账号用户的本机模式）
    var pointers: [(title: String, link: String)] = []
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
/// - 有账号的本机模式（isMirror）：记忆用服务端的镜像（mirror_memories 表），本机的修改排队发给服务端；见 MemoryMirror.swift
/// - 没有账号：只用本机记忆库（memories 表）
@MainActor
@Observable
final class MemoryManager {
    let store: AppStore
    private let db = MemoryDB.shared

    // 界面展示
    private(set) var memories: [MemoryItem] = []
    private(set) var pending: [PendingOp] = []
    /// 有账号的本机模式：本机提取、还没发给服务器的页面修改建议（页面上显示为「待同步」）
    private(set) var queuedPages: [QueuedPageEdit] = []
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
    /// 本机笔记：核对工作知识的来源小节（账号用户的本机模式）
    @ObservationIgnored weak var notes: NotesStore?
    /// 已加载的是哪张表（没有账号 / 账号镜像），模式或账号变了时重新加载
    @ObservationIgnored private var loadedTable: MemoryTable?
    // 记忆镜像的同步
    @ObservationIgnored private var mirrorTask: Task<Void, Never>?
    @ObservationIgnored private var mirrorTimer: Task<Void, Never>?
    @ObservationIgnored private var mirrorSyncing = false
    @ObservationIgnored private var mirrorAgain = false
    /// 小节哈希的缓存：路径|小节 → (文件大小和修改时间, 哈希)
    @ObservationIgnored private var sectionHashCache: [String: (stamp: String, hash: String?)] = [:]
    /// 上次成功拉到镜像的时间、最近一次同步的错误（不打扰用户，记忆页显示）
    private(set) var mirrorSyncedAt: Date?
    private(set) var mirrorError: String?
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
    /// 有账号、但 Agent 在手机上运行（本机模式，可能离线）：记忆用服务端的镜像
    var isMirror: Bool { !isCloud && cloud?.api != nil }
    /// 记忆页的「工作知识」页签、到期时间：服务端的数据才有
    var hasServerMemory: Bool { isCloud || isMirror }
    /// 有账号（服务器地址和令牌）：云端模式下也顺带同步镜像，发出本机模式时排队的修改，切回本机模式时镜像是新的
    var hasAccount: Bool { cloud?.api != nil }
    private var table: MemoryTable { isMirror ? .mirror : .local }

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
        guard !loaded || loadedTable != table else { return }
        loaded = true
        loadedTable = table
        await migrateLegacy()
        if isMirror { await checkMirrorAccount(); await refreshQueuedPages() }
        await reloadFromDB()
        await loadVocabulary()
        enqueue { await self.ensureEmbeddings() }
        consolidateIfDue()
        startMirrorTimer()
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
        let rows = await db.allMemories(table)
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
                    await db.setMemoryVector(m.id, v, sig: sig, table: table)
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
    /// includeUnverified：账号镜像里在本机核对不上的工作知识也参与（只有 recall 用，它会换成指引行）
    func search(_ query: String, scope: SearchScope = .all, limit: Int = 10, excludeConv: UUID? = nil,
                includeCore: Bool = true, useRerank: Bool = true, includeUnverified: Bool = false) async -> (hits: [SearchHit], degraded: String?) {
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
            let now = Date()
            for m in memories where includeCore || !m.core {
                // 到期的近期状态不再使用；工作知识要在本机核对过
                if let e = m.expires, e <= now { continue }
                if m.isKnowledge && !includeUnverified && !knowledgeUsable(m) { continue }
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
        if !loaded || loadedTable != table { await load() }
        let now = Date()
        var r = Recall(core: memories.filter { $0.core && !$0.isKnowledge && ($0.expires.map { $0 > now } ?? true) })
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, memories.count > r.core.count || !chunks.isEmpty else { return r }
        let wanted = store.settings.recallMemories + store.settings.recallChunks
        let (hits, degraded) = await search(q, limit: wanted * 2, excludeConv: convID, includeCore: false, includeUnverified: true)
        r.degraded = degraded
        let reranked = hits.contains { $0.rerank != nil }
        for h in hits {
            switch h.kind {
            case .memory(let m):
                // 重排分数是相关概率；没有重排时用融合分数，只取前几名
                if r.memories.count < store.settings.recallMemories && (!reranked || (h.rerank ?? 0) >= 0.1) {
                    // 工作知识：来源在本机核对不上（改过、还没同步、文件不在）时不交给模型，换成一行指引
                    if m.isKnowledge && !knowledgeUsable(m) {
                        if let p = m.knowledgePointer, !r.pointers.contains(where: { $0.link == p.link }) { r.pointers.append(p) }
                        continue
                    }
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
        if !r.pointers.isEmpty {
            s += (r.memories.isEmpty ? "\n\n" : "\n") + r.pointers.map { p in
                en ? "- Memory about \"\(p.title)\" is being updated; if needed, read [[\(p.link)]] with note_read."
                   : "- 关于「\(p.title)」的记忆正在更新，需要时用 note_read 读 [[\(p.link)]]。"
            }.joined(separator: "\n")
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
        // 账号镜像：只改个人记忆，改动排队发给服务端（先排队再写，同步时不会被服务端的全量覆盖掉）
        let t = table
        var coreCount = personalMemories.filter(\.core).count
        for op in ops {
            switch op.op {
            case "add":
                guard let content = op.content, !content.isEmpty else { continue }
                let v = try? await e?.embedOne(content)
                // 和已有记忆几乎一样的不重复添加
                let mine = personalMemories
                if let v, mine.contains(where: { memoryVectors[$0.id].map { VectorMath.dot($0, v) > 0.95 } ?? false }) { continue }
                if mine.contains(where: { $0.content == content }) { continue }
                var m = MemoryItem(content: content, category: op.category ?? "其他", sourceConv: conv)
                if op.core == true && coreCount < 20 { m.core = true; coreCount += 1 }
                if t == .mirror {
                    m.kind = "personal"
                    m.expires = op.expires
                    await queueOp("add", m)
                }
                await db.upsert(m, vector: v, sig: sig, table: t)
                await db.log(batch: batch, action: "add", memoryID: m.id, before: nil, after: m, note: note)
                memories.insert(m, at: 0)
                if let v { memoryVectors[m.id] = v }
                summary.append(String(localized: "新增「\(content)」"))
            case "update":
                guard let id = op.id, let i = memories.firstIndex(where: { $0.id == id }), !memories[i].isKnowledge else { continue }
                let before = memories[i]
                var m = before
                if let c = op.content, !c.isEmpty { m.content = c }
                if let c = op.category { m.category = c }
                if t == .mirror {
                    if op.clearExpires == true { m.expires = nil } else if let x = op.expires { m.expires = x }
                }
                // 核心资料最多 20 条
                if let core = op.core, core != m.core, !core || coreCount < 20 {
                    m.core = core
                    coreCount += core ? 1 : -1
                }
                guard m != before else { continue }
                m.updated = Date()
                var v = memoryVectors[id]
                if m.content != before.content { v = try? await e?.embedOne(m.content) }
                if t == .mirror { await queueOp("update", m, sendExpires: m.expires != before.expires) }
                await db.upsert(m, vector: v, sig: v == nil ? nil : sig, table: t)
                await db.log(batch: batch, action: "update", memoryID: id, before: before, after: m, note: note)
                memories[i] = m
                memoryVectors[id] = v
                summary.append(m.content != before.content ? String(localized: "修改「\(before.content)」→「\(m.content)」")
                                                           : String(localized: "调整「\(m.content)」"))
            case "delete":
                guard let id = op.id, let i = memories.firstIndex(where: { $0.id == id }), !memories[i].isKnowledge else { continue }
                let before = memories[i]
                if t == .mirror { await queueOp("delete", before) }
                await db.deleteMemory(id, table: t)
                await db.log(batch: batch, action: "delete", memoryID: id, before: before, after: nil,
                             note: note + (op.reason.map { "：\($0)" } ?? ""))
                memories.remove(at: i)
                memoryVectors[id] = nil
                summary.append(String(localized: "删除「\(before.content)」"))
            default:
                continue
            }
        }
        if t == .mirror && !summary.isEmpty { scheduleMirrorSync(after: 2) }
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
        await apply([MemoryOp(op: "add", content: content, category: category, core: core, expires: expires)], conv: conv, note: note)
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
        var op = MemoryOp(op: "update", id: id, content: content, category: category, core: core)
        if let expires { op.expires = expires; op.clearExpires = expires == nil }
        return !(await apply([op], conv: nil, note: note)).isEmpty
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
        if isMirror { await undoMirrored(entries, batch: batch); return }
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
        var existing: [MemoryItem] = personalMemories.filter(\.core)
        for h in related { if case .memory(let m) = h.kind, !m.isKnowledge, !existing.contains(m) { existing.append(m) } }

        var input = "当前时间：\(DateParse.display(Date()))\n\n## 已有的相关记忆\n"
        input += existing.isEmpty ? "（无）" : existing.map(MemoryPrompts.line).joined(separator: "\n")
        // 有账号的本机模式：和服务器一样把相关的实体页列给模型，提取页面修改建议
        if isMirror { input += "\n\n## 知识库里的相关页面\n" + (relatedLocalPages(u + "\n" + reply) ?? "（没有找到相关页面）") }
        if !prior.isEmpty { input += "\n\n## 之前的对话（仅作上下文）\n\(prior)" }
        input += "\n\n## 最近一轮对话\n用户：\(u)"
        if let atts = user.attachments, !atts.isEmpty { input += "\n（附件：\(atts.map(\.filename).joined(separator: "、"))）" }
        input += "\n助理：\(String(reply.prefix(3000)))"

        do {
            let system = isMirror ? MemoryPrompts.extractWithPagesSystem : MemoryPrompts.extractSystem
            let out = try await complete(system: system, input)
            // 页面修改建议：排队上传，由服务器变成待确认的建议（打开页面时就地显示）；不在对话里提示
            if isMirror {
                let pages = MemoryPrompts.parsePages(out)
                if !pages.isEmpty {
                    for p in pages { await queuePageOp(p, from: conv.title, untrusted: readExternal(conv)) }
                    await refreshQueuedPages()
                    scheduleMirrorSync(after: 2)
                }
            }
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
        guard !isMirror else { return }  // 有账号：服务端每天整理（本机再整理会和它打架）
        guard store.settings.dailyConsolidate, memories.count >= 10 else { return }
        if let last = store.settings.memoryLastConsolidation, Date().timeIntervalSince(last) < 20 * 3600 { return }
        consolidate()
    }

    func consolidate() {
        // 有账号：记忆的正本在服务端，由服务端整理（本机模式完成后拉镜像）
        if isCloud || isMirror { cloudAction("/memory/consolidate", status: String(localized: "正在整理记忆…")); return }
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
        if isMirror && m {
            // 记忆的正本在服务端：清服务端，镜像跟着清
            guard let api = cloud?.api else { return }
            do {
                let body: [String: Bool] = ["memories": true, "knowledge": false]
                try await api.perform("POST", "/memory/wipe", body: body, timeout: 120)
                await db.clearMirror()
                queuedPages = []
            } catch {
                lastError = String(localized: "云端记忆操作失败：\(error.localizedDescription)")
                return
            }
        }
        await db.wipe(memories: m && !isMirror, knowledge: k)
        if m { await saveVocabulary([]) }
        await reloadFromDB()
        if isMirror && m { await syncMirror() }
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
            mirrorTimer?.cancel()
            mirrorTask?.cancel()
            memories = []
            pending = []
            documents = []
            conversationChunks = 0
            speechVocabulary = []
            await refreshFromCloud()
        } else {
            loaded = false
            sectionHashCache = [:]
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
            scheduleMirrorSync(after: 5)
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
            if isMirror { await syncMirror() } else { await refreshFromCloud() }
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

// MARK: - 账号用户的本机镜像（见 MemoryMirror.swift）

extension MemoryManager {
    /// 镜像属于哪个服务器和账号（和 NotesStore 的同步状态一样的写法）
    private func mirrorAccount() -> String? {
        guard let cloud, let api = cloud.api else { return nil }
        return api.base + "|" + (cloud.token.split(separator: "~").first.map(String.init) ?? "")
    }

    /// 换了服务器或账号：清空镜像和排队的修改（属于上一个账号）
    private func checkMirrorAccount() async {
        guard let account = mirrorAccount() else { return }
        if await db.meta("mirror.account") != account {
            await db.clearMirror()
            await db.setMeta("mirror.account", account)
            sectionHashCache = [:]
            queuedPages = []
        }
    }

    /// 稍后同步一次（连续的修改合并成一次）
    func scheduleMirrorSync(after seconds: Double = 0) {
        guard hasAccount else { return }
        mirrorTask?.cancel()
        mirrorTask = Task { [weak self] in
            if seconds > 0 { try? await Task.sleep(for: .seconds(seconds)) }
            guard !Task.isCancelled else { return }
            await self?.syncMirror()
        }
    }

    /// 本机模式下每 10 分钟同步一次（App 在前台时）
    private func startMirrorTimer() {
        mirrorTimer?.cancel()
        guard isMirror else { return }
        mirrorTimer = Task { [weak self] in
            await self?.syncMirror()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(600))
                guard let self, !Task.isCancelled, self.isMirror else { return }
                await self.syncMirror()
            }
        }
    }

    /// 记忆镜像连续同步失败的次数，和排着的重试
    private var mirrorFailStreak = 0
    private var mirrorRetry: Task<Void, Never>?

    /// 发出排队的修改，再拉镜像（增量；第一次或游标失效时全量）。失败时留着下次再试
    func syncMirror() async {
        guard let api = cloud?.api, let account = mirrorAccount() else { return }
        if mirrorSyncing { mirrorAgain = true; return }
        mirrorSyncing = true
        defer { mirrorSyncing = false }
        await checkMirrorAccount()
        repeat {
            mirrorAgain = false
            do {
                try await syncMirrorOnce(api, account: account)
                mirrorError = nil
                mirrorFailStreak = 0
            } catch {
                // 网络同步失败：不在界面上提示，记进统计，过一会儿自动再试（排队的修改留着）
                if error is CancellationError { return }
                SyncFailures.shared.record(.memory, error)
                mirrorFailStreak += 1
                let wait = SyncFailures.backoff(mirrorFailStreak)
                mirrorRetry?.cancel()
                mirrorRetry = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(wait))
                    guard !Task.isCancelled else { return }
                    await self?.syncMirror()
                }
                return
            }
        } while mirrorAgain
    }

    private func syncMirrorOnce(_ api: CloudAPI, account: String) async throws {
        let cursor = await db.meta("mirror.cursor")
        let queued = await db.queuedOps()
        let mirror: CloudMemoryMirror
        if queued.isEmpty {
            var path = "/memory/mirror"
            if let cursor { path += "?since=" + CloudAPI.segment(cursor) }
            mirror = try await api.request("GET", path, as: CloudMemoryMirror.self, timeout: 60)
        } else {
            let ops = queued.compactMap { try? JSONDecoder().decode(JSONValue.self, from: Data($0.body.utf8)) }
            let r = try await api.request("POST", "/memory/ops", body: CloudMemoryOpsBody(since: cursor, ops: ops),
                                          as: CloudMemoryOpsResponse.self, timeout: 120)
            // 服务端没保存的新增（和已有的重复、被拒绝）：删掉本机那条
            var addTargets: [String: String] = [:]
            for q in queued {
                guard let target = q.target, let v = try? JSONDecoder().decode(JSONValue.self, from: Data(q.body.utf8)),
                      case .object(let d) = v, d["op"] == .string("add") else { continue }
                addTargets[q.clientOpID] = target
            }
            for res in r.results ?? [] where res.status == "duplicate" || res.status == "rejected" {
                if let target = addTargets[res.clientOpId], !(r.mirror?.upserts ?? []).contains(where: { $0.id == target }) {
                    await db.deleteMemory(target, table: .mirror)
                }
            }
            await db.removeOps(queued.map(\.clientOpID))
            await refreshQueuedPages()
            // 页面修改建议变成了服务器上的待确认建议：页面上的建议重新拉
            if queued.contains(where: { $0.target == nil }) { NoteSuggestionStore.shared.changed(noteIds: [], counts: nil) }
            guard let m = r.mirror else { await db.setMeta("mirror.cursor", nil); return }
            mirror = m
        }
        // 请求期间退出登录、换了账号：结果不要了
        guard mirrorAccount() == account else { return }
        let pending = await db.queuedOps()
        let protected = Set(pending.compactMap(\.target))
        await db.applyMirror(upserts: (mirror.upserts ?? []).map(\.local), deletes: mirror.deletes ?? [],
                             full: mirror.full ?? false, protected: protected)
        await db.setMeta("mirror.cursor", mirror.cursor)
        mirrorSyncedAt = Date()
        if isMirror && loadedTable == .mirror {
            await reloadFromDB()
            enqueue { await self.ensureEmbeddings() }
        }
    }

    /// 排队一条本机修改（POST /api/memory/ops 的一项）。sendExpires = false 时不带 expires（服务端保持不变）
    private func queueOp(_ op: String, _ m: MemoryItem, sendExpires: Bool = true) async {
        let clientOpID = UUID().uuidString
        var b: [String: JSONValue] = [
            "clientOpId": .string(clientOpID), "op": .string(op), "id": .string(m.id),
            "ts": .number((Date().timeIntervalSince1970 * 1000).rounded()),
        ]
        if op != "delete" {
            b["content"] = .string(m.content)
            b["category"] = .string(m.category)
            b["core"] = .bool(m.core)
            if sendExpires { b["expires"] = m.expires.map { JSONValue.number(($0.timeIntervalSince1970 * 1000).rounded()) } ?? JSONValue.null }
        }
        guard let d = try? JSONEncoder().encode(b), let s = String(data: d, encoding: .utf8) else { return }
        await db.enqueueOp(clientOpID: clientOpID, target: m.id, body: s)
    }

    /// 排队一条本机提取的页面修改建议（POST /api/memory/ops 的 op = "page"），联网后服务器变成待确认的建议
    private func queuePageOp(_ p: MemoryPrompts.PageEdit, from: String, untrusted: Bool) async {
        let clientOpID = UUID().uuidString
        var b: [String: JSONValue] = [
            "clientOpId": .string(clientOpID), "op": .string("page"), "page": .string(p.page), "anchor": .string(p.anchor),
            "action": .string(p.action), "text": .string(p.text), "from": .string(from), "untrusted": .bool(untrusted),
            "ts": .number((Date().timeIntervalSince1970 * 1000).rounded()),
        ]
        if let t = p.newPageTitle { b["newPage"] = .object(["type": .string(p.newPageType ?? ""), "title": .string(t)]) }
        if let r = p.reason, !r.isEmpty { b["reason"] = .string(r) }
        guard let d = try? JSONEncoder().encode(b), let s = String(data: d, encoding: .utf8) else { return }
        await db.enqueueOp(clientOpID: clientOpID, target: nil, body: s)
    }

    /// 还没发给服务器的页面修改建议（离线时在页面上显示为「待同步」）
    func refreshQueuedPages() async {
        let ops = await db.queuedOps()
        queuedPages = ops.compactMap { q -> QueuedPageEdit? in
            guard let v = try? JSONDecoder().decode(JSONValue.self, from: Data(q.body.utf8)), case .object(let d) = v,
                  d["op"] == .string("page"), case .string(let page)? = d["page"], case .string(let text)? = d["text"] else { return nil }
            func str(_ k: String) -> String? { if case .string(let x)? = d[k] { return x }; return nil }
            var title: String?
            if case .object(let np)? = d["newPage"], case .string(let t)? = np["title"] { title = t }
            return QueuedPageEdit(id: q.clientOpID, page: page, anchor: str("anchor") ?? "", action: str("action") ?? "append",
                                  text: text, from: str("from"), newPageTitle: title)
        }
    }

    /// 丢弃一条还没发出去的页面修改建议
    func discardQueuedPage(_ id: String) async {
        await db.removeOps([id])
        await refreshQueuedPages()
    }

    /// 排队的建议指向哪篇本机笔记：按路径、页面名、别名找（和服务器的 resolve 一样的顺序）；要新建的页面再按标题找
    func localPath(forPageRef ref: String, newPageTitle: String? = nil) -> String? {
        guard let notes else { return nil }
        let paths = notes.markdownPaths
        func find(_ raw: String) -> String? {
            let name = raw.trimmingCharacters(in: .whitespaces)
            guard !name.isEmpty else { return nil }
            if let p = paths.first(where: { NotePaths.key($0) == NotePaths.key(name) || NotePaths.key($0) == NotePaths.key(name + ".md") }) { return p }
            let k = (name.lowercased().hasSuffix(".md") ? String(name.dropLast(3)) : name).lowercased()
            return paths.first(where: { NotePaths.baseName($0).lowercased() == k })
                ?? paths.first(where: { notes.aliases($0).contains { $0.lowercased() == k } })
        }
        return find(ref) ?? newPageTitle.flatMap(find)
    }

    /// 这一轮读过网页、搜索结果、MCP 等外部内容（和服务器一样：这时的页面修改建议总是先确认，不直接写）
    private func readExternal(_ conv: Conversation) -> Bool {
        guard let ui = conv.messages.lastIndex(where: { $0.role == .user }) else { return false }
        return conv.messages[(ui + 1)...].contains { m in
            m.toolCalls.contains { ["fetch_webpage", "search_web", "http_request"].contains($0.name) || $0.name.contains("__") }
        }
    }

    /// 提取时给模型看的本机实体页：标题出现在这一轮对话里的（最多 30 篇，带二级标题），和服务器的 relatedPages 一样
    private func relatedLocalPages(_ text: String) -> String? {
        guard let notes else { return nil }
        let s = NoteTemplates.settings(store.settings)
        let entityTypes = Set(notes.pageTypes(s).filter { $0.category == "实体" }.map(\.type))
        let t = text.lowercased()
        var out: [String] = []
        for e in notes.pageIndex(s) where entityTypes.contains(e.type) {
            let n = NotePaths.baseName(e.path).lowercased()
            guard (n.count >= 2 && t.contains(n)) || (e.title.count >= 2 && t.contains(e.title.lowercased())) else { continue }
            let hs = NoteStructure.parse(notes.read(e.path)).headings.filter { $0.level == 2 }.map(\.text)
            out.append("- \(e.path)（类型：\(e.type)\(hs.isEmpty ? "" : "；小节：" + hs.joined(separator: "、"))）")
            if out.count >= 30 { break }
        }
        return out.isEmpty ? nil : out.joined(separator: "\n")
    }

    /// 撤销本机的一批修改：反向的修改同样排队发给服务端
    private func undoMirrored(_ entries: [MemoryLogEntry], batch: String) async {
        var ops: [MemoryOp] = []
        for e in entries {   // 已按时间倒序
            switch e.action {
            case "add":
                ops.append(MemoryOp(op: "delete", id: e.memoryID))
            case "update":
                if let b = e.before {
                    ops.append(MemoryOp(op: "update", id: b.id, content: b.content, category: b.category, core: b.core,
                                        expires: b.expires, clearExpires: b.expires == nil))
                }
            case "delete":
                if let b = e.before {
                    ops.append(MemoryOp(op: "add", content: b.content, category: b.category, core: b.core, expires: b.expires))
                }
            default: break
            }
        }
        await apply(ops, conv: nil, note: String(localized: "撤销"))
        await db.markUndone(batch: batch)
    }

    /// 退出登录前：尽量把排队的修改发出去，然后删掉镜像
    func forgetAccount() async {
        mirrorTimer?.cancel()
        mirrorTask?.cancel()
        if hasAccount { await syncMirror() }
        await db.clearMirror()
        sectionHashCache = [:]
        queuedPages = []
        if loadedTable == .mirror { memories = []; memoryVectors = [:] }
    }

    // MARK: 工作知识在本机核对

    /// 这条工作知识能不能交给本机 Agent：服务端没标过期、来源笔记在本机、那一节的哈希和提炼时一致
    func knowledgeUsable(_ m: MemoryItem) -> Bool {
        guard m.isKnowledge, m.stale != true, let src = m.source, let want = src.hash, !want.isEmpty,
              let path = localSourcePath(src) else { return false }
        return sectionHash(path: path, anchor: src.anchor ?? "") == want
    }

    /// 来源笔记的本机路径：先按服务器 id（改过名也能找到），再按提炼时的路径
    private func localSourcePath(_ src: MemorySource) -> String? {
        guard let notes else { return nil }
        if let id = src.noteId, let p = notes.localPath(serverId: id) { return p }
        if let p = src.path, !p.isEmpty, notes.exists(p) { return p }
        return nil
    }

    /// 本机文件某一节的哈希（按文件大小和修改时间缓存）
    private func sectionHash(path: String, anchor: String) -> String? {
        guard let notes else { return nil }
        let attrs = try? FileManager.default.attributesOfItem(atPath: notes.url(path).path)
        let stamp = "\((attrs?[.size] as? NSNumber)?.int64Value ?? -1)|\((attrs?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? -1)"
        let key = path + "|" + anchor
        if let c = sectionHashCache[key], c.stamp == stamp { return c.hash }
        let h = attrs == nil ? nil : SectionHash.hash(notes.read(path), anchor: anchor)
        sectionHashCache[key] = (stamp, h)
        return h
    }

    /// 本机 Agent 的 note_read：读本机笔记的一篇或一节（[[页面#小节]]、路径或页面名）
    func readLocalNote(_ ref: String) -> String? {
        guard let notes else { return nil }
        var raw = ref.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.hasPrefix("[["), raw.hasSuffix("]]") { raw = String(raw.dropFirst(2).dropLast(2)) }
        raw = String(raw.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        let parts = raw.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let name = (parts.first ?? "").trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return nil }
        let k = name.lowercased().hasSuffix(".md") ? String(name.dropLast(3)).lowercased() : name.lowercased()
        let paths = notes.markdownPaths
        guard let path = paths.first(where: { $0 == name || $0 == name + ".md" })
                ?? paths.first(where: { NotePaths.baseName($0).lowercased() == k })
                ?? paths.first(where: { notes.aliases($0).contains { $0.lowercased() == k } }) else { return nil }
        let md = notes.read(path)
        guard parts.count > 1, !parts[1].trimmingCharacters(in: .whitespaces).isEmpty else { return "\(path)\n\n\(md)" }
        return NoteStructure.extract(md, sub: parts[1]).map { "\(path)#\(parts[1])\n\n\($0)" }
    }
}
