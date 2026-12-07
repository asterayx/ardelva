import Foundation
import SQLite3

// MARK: - 数据类型

struct MemoryItem: Codable, Identifiable, Hashable {
    var id: String = String(UUID().uuidString.prefix(8)).lowercased()
    var content: String
    var category: String = "其他"
    /// 核心资料：每次对话都带上
    var core: Bool = false
    var sourceConv: UUID?
    var created = Date()
    var updated = Date()
    // 以下由服务端给出（云端模式、账号用户的本机镜像，见 server/MEMORY_API.md）；没有账号的本机记忆库不存
    /// personal（个人记忆，nil 也按 personal）/ knowledge（工作知识：知识库的热缓存，只读）
    var kind: String? = nil
    /// 近期状态的到期时间
    var expires: Date? = nil
    /// 工作知识的来源小节
    var source: MemorySource? = nil
    /// 工作知识：来源变了，正在重新提炼
    var stale: Bool? = nil
    var hits: Int? = nil
    var lastUsed: Date? = nil

    var isKnowledge: Bool { kind == "knowledge" }

    static let categories = ["个人信息", "偏好", "对助理的要求", "工作", "人际关系", "计划日程", "近期状态", "健康", "习惯", "其他"]
    /// 可以设置到期时间的类别
    static let expiringCategory = "近期状态"
}

/// 工作知识的出处：笔记 id、提炼时的路径和小节
struct MemorySource: Codable, Hashable {
    var noteId: String?
    var path: String?
    /// 小节标题或 ^块ID；空 = 整篇
    var anchor: String?
    var hash: String?
    var rev: Int?

    /// 页面名（路径最后一段，去掉 .md）
    var pageName: String { Self.pageName(path ?? "") }

    static func pageName(_ path: String) -> String {
        let last = path.split(separator: "/").last.map(String.init) ?? ""
        return last.lowercased().hasSuffix(".md") ? String(last.dropLast(3)) : last
    }

    /// 显示用的链接：[[页面#小节]]
    var link: String {
        let a = anchor ?? ""
        return a.isEmpty ? "[[\(pageName)]]" : "[[\(pageName)#\(a)]]"
    }
}

enum ChunkSource: String, Codable {
    case conversation, document
}

struct KnowledgeChunk: Identifiable, Hashable {
    var id: String = UUID().uuidString
    var source: ChunkSource
    /// 对话为对话 id + 轮次；文档为附件 id
    var sourceID: String
    var convID: UUID?
    var title: String
    var content: String
    /// 入库时由模型写的「这一段在全文里讲什么」，参与向量化
    var context: String = ""
    var ord: Int = 0
    var created = Date()

    var embedText: String { context.isEmpty ? "\(title)\n\(content)" : "\(title)\n\(context)\n\(content)" }
}

/// 模型提出的记忆修改
struct MemoryOp: Codable, Hashable {
    var op: String              // add / update / delete
    var id: String?
    var content: String?
    var category: String?
    var core: Bool?
    var reason: String?
    /// 近期状态的到期时间（账号用户的本机模式才用；没有账号时忽略）
    var expires: Date? = nil
    /// update：清除到期时间
    var clearExpires: Bool? = nil
}

struct PendingOp: Identifiable, Hashable {
    var id: String
    var batch: String
    var ts: Date
    var op: MemoryOp
    var convID: UUID?
    /// 云端模式：服务端给的说明（update / delete 显示原内容）
    var detail: String? = nil
    /// 云端模式：memory（nil 也按 memory）/ page（页面修改建议）
    var kind: String? = nil
    var page: PageSuggestion? = nil
    var preview: PagePreview? = nil
    /// 页面修改建议的目标笔记（服务器 id；创建时解析，改名、移动不受影响）。找不到页面（包括要新建的）为 nil
    var noteId: String? = nil

    var isPage: Bool { kind == "page" }
}

/// 页面修改建议（云端）：把关于人、组织、项目的事实写进知识库页面
struct PageSuggestion: Codable, Hashable {
    struct NewPage: Codable, Hashable {
        var type: String?
        var title: String?
    }
    /// 目标页面：路径或名字
    var page: String?
    /// 小节标题或 ^块ID；"" = 页面末尾
    var anchor: String?
    /// append / replace
    var action: String?
    var text: String?
    var newPage: NewPage?
    var reason: String?
    var from: String?
    var sourceIds: [String]?
}

/// 页面修改建议的差异预览（按页面当前内容现算）
struct PagePreview: Codable, Hashable {
    var path: String?
    var noteId: String?
    var anchor: String?
    var before: String?
    var after: String?
    var newPage: Bool?
    /// 不能应用的原因
    var error: String?
    /// 页面在、但要改的小节已经不在了：接受后在页面末尾新建这一节（页面上显示在最上面，并说明）
    var anchorMissing: Bool?
    /// 预览按页面的哪个版本算的
    var rev: Int?
}

struct MemoryLogEntry: Identifiable, Hashable {
    var seq: Int64
    var ts: Date
    var batch: String
    var action: String
    var memoryID: String
    var before: MemoryItem?
    var after: MemoryItem?
    var note: String
    var undone: Bool
    var id: Int64 { seq }
}

struct DocumentSummary: Identifiable, Hashable {
    var id: String          // sourceID
    var title: String
    var chunks: Int
    var created: Date
}

// MARK: - SQLite

/// 本地记忆库：App Group 共享容器里的 memory.sqlite
actor MemoryDB {
    static let shared = MemoryDB()

    private var db: OpaquePointer?
    private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    init(url: URL = AppGroup.container.appendingPathComponent("memory.sqlite")) {
        if sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) != SQLITE_OK {
            db = nil
            return
        }
        for sql in [
            "PRAGMA journal_mode=WAL",
            "PRAGMA busy_timeout=3000",
            """
            CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, content TEXT NOT NULL, category TEXT, core INTEGER,
              source_conv TEXT, created REAL, updated REAL, embedding BLOB, embed_sig TEXT)
            """,
            """
            CREATE TABLE IF NOT EXISTS memory_log(seq INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, batch TEXT, action TEXT,
              memory_id TEXT, before TEXT, after TEXT, note TEXT, undone INTEGER DEFAULT 0)
            """,
            "CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY, batch TEXT, ts REAL, op TEXT, conv TEXT)",
            """
            CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY, source TEXT, source_id TEXT, conv_id TEXT, title TEXT,
              content TEXT, context TEXT, ord INTEGER, created REAL, embedding BLOB, embed_sig TEXT)
            """,
            "CREATE INDEX IF NOT EXISTS chunks_source ON chunks(source_id)",
            "CREATE INDEX IF NOT EXISTS chunks_conv ON chunks(conv_id)",
            "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)",
            // 账号用户的本机镜像（服务端是正本，见 docs/memory-cache.md「手机上的镜像」）。
            // 和没有账号时的 memories 表分开：本机原有的记忆不动，退出登录后照常可用
            """
            CREATE TABLE IF NOT EXISTS mirror_memories(id TEXT PRIMARY KEY, content TEXT NOT NULL, category TEXT, core INTEGER,
              source_conv TEXT, created REAL, updated REAL, embedding BLOB, embed_sig TEXT, kind TEXT, expires REAL,
              source_note TEXT, source_path TEXT, source_anchor TEXT, source_hash TEXT, source_rev INTEGER, stale INTEGER DEFAULT 0)
            """,
            // 本机改了、还没发给服务端的个人记忆修改（POST /api/memory/ops 的一项，JSON）
            "CREATE TABLE IF NOT EXISTS mirror_ops(seq INTEGER PRIMARY KEY AUTOINCREMENT, client_op_id TEXT UNIQUE, target TEXT, body TEXT)",
        ] {
            sqlite3_exec(db, sql, nil, nil, nil)
        }
    }

    // 小工具：准备语句、绑定参数、逐行读取

    private enum Value {
        case text(String?), real(Double), int(Int64), blob(Data?)
    }

    @discardableResult
    private func run(_ sql: String, _ params: [Value] = [], row: ((OpaquePointer) -> Void)? = nil) -> Bool {
        guard let db else { return false }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return false }
        defer { sqlite3_finalize(stmt) }
        for (i, p) in params.enumerated() {
            let idx = Int32(i + 1)
            switch p {
            case .text(let s):
                if let s { sqlite3_bind_text(stmt, idx, s, -1, transient) } else { sqlite3_bind_null(stmt, idx) }
            case .real(let d): sqlite3_bind_double(stmt, idx, d)
            case .int(let n): sqlite3_bind_int64(stmt, idx, n)
            case .blob(let d):
                if let d {
                    _ = d.withUnsafeBytes { sqlite3_bind_blob(stmt, idx, $0.baseAddress, Int32(d.count), transient) }
                } else {
                    sqlite3_bind_null(stmt, idx)
                }
            }
        }
        while true {
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW { row?(stmt); continue }
            return rc == SQLITE_DONE
        }
    }

    private func text(_ s: OpaquePointer, _ i: Int32) -> String? {
        sqlite3_column_text(s, i).map { String(cString: $0) }
    }

    private func blob(_ s: OpaquePointer, _ i: Int32) -> Data? {
        guard let p = sqlite3_column_blob(s, i) else { return nil }
        return Data(bytes: p, count: Int(sqlite3_column_bytes(s, i)))
    }

    private func date(_ s: OpaquePointer, _ i: Int32) -> Date {
        Date(timeIntervalSince1970: sqlite3_column_double(s, i))
    }

    func transaction(_ body: () -> Void) {
        sqlite3_exec(db, "BEGIN", nil, nil, nil)
        body()
        sqlite3_exec(db, "COMMIT", nil, nil, nil)
    }

    // MARK: 记忆

    func allMemories(_ table: MemoryTable = .local) -> [(item: MemoryItem, vector: [Float]?, sig: String?)] {
        if table == .mirror { return mirrorMemories() }
        var out: [(MemoryItem, [Float]?, String?)] = []
        run("SELECT id, content, category, core, source_conv, created, updated, embedding, embed_sig FROM memories ORDER BY updated DESC") { s in
            let item = MemoryItem(id: self.text(s, 0) ?? "", content: self.text(s, 1) ?? "",
                                  category: self.text(s, 2) ?? "其他", core: sqlite3_column_int(s, 3) != 0,
                                  sourceConv: self.text(s, 4).flatMap(UUID.init(uuidString:)),
                                  created: self.date(s, 5), updated: self.date(s, 6))
            out.append((item, self.blob(s, 7).map(VectorMath.vector), self.text(s, 8)))
        }
        return out.map { (item: $0.0, vector: $0.1, sig: $0.2) }
    }

    func upsert(_ m: MemoryItem, vector: [Float]?, sig: String?, table: MemoryTable = .local) {
        if table == .mirror { upsertMirror(m, vector: vector, sig: sig); return }
        run("""
            INSERT INTO memories(id, content, category, core, source_conv, created, updated, embedding, embed_sig)
            VALUES(?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET content=excluded.content, category=excluded.category, core=excluded.core,
              updated=excluded.updated, embedding=excluded.embedding, embed_sig=excluded.embed_sig
            """, [.text(m.id), .text(m.content), .text(m.category), .int(m.core ? 1 : 0),
                  .text(m.sourceConv?.uuidString), .real(m.created.timeIntervalSince1970),
                  .real(m.updated.timeIntervalSince1970), .blob(vector.map(VectorMath.data)), .text(sig)])
    }

    func deleteMemory(_ id: String, table: MemoryTable = .local) { run("DELETE FROM \(table.name) WHERE id=?", [.text(id)]) }

    func setMemoryVector(_ id: String, _ v: [Float], sig: String, table: MemoryTable = .local) {
        run("UPDATE \(table.name) SET embedding=?, embed_sig=? WHERE id=?", [.blob(VectorMath.data(v)), .text(sig), .text(id)])
    }

    // MARK: 修改记录

    func log(batch: String, action: String, memoryID: String, before: MemoryItem?, after: MemoryItem?, note: String) {
        let enc = JSONEncoder()
        func json(_ m: MemoryItem?) -> String? { m.flatMap { try? enc.encode($0) }.flatMap { String(data: $0, encoding: .utf8) } }
        run("INSERT INTO memory_log(ts, batch, action, memory_id, before, after, note) VALUES(?,?,?,?,?,?,?)",
            [.real(Date().timeIntervalSince1970), .text(batch), .text(action), .text(memoryID),
             .text(json(before)), .text(json(after)), .text(note)])
    }

    func logs(limit: Int = 300) -> [MemoryLogEntry] {
        let dec = JSONDecoder()
        func item(_ s: String?) -> MemoryItem? { s.flatMap { try? dec.decode(MemoryItem.self, from: Data($0.utf8)) } }
        var out: [MemoryLogEntry] = []
        run("SELECT seq, ts, batch, action, memory_id, before, after, note, undone FROM memory_log ORDER BY seq DESC LIMIT ?",
            [.int(Int64(limit))]) { s in
            out.append(MemoryLogEntry(seq: sqlite3_column_int64(s, 0), ts: self.date(s, 1), batch: self.text(s, 2) ?? "",
                                      action: self.text(s, 3) ?? "", memoryID: self.text(s, 4) ?? "",
                                      before: item(self.text(s, 5)), after: item(self.text(s, 6)),
                                      note: self.text(s, 7) ?? "", undone: sqlite3_column_int(s, 8) != 0))
        }
        return out
    }

    func markUndone(batch: String) { run("UPDATE memory_log SET undone=1 WHERE batch=?", [.text(batch)]) }

    // MARK: 待确认

    func addPending(_ ops: [MemoryOp], batch: String, conv: UUID?) {
        let enc = JSONEncoder()
        transaction {
            for op in ops {
                guard let d = try? enc.encode(op), let s = String(data: d, encoding: .utf8) else { continue }
                run("INSERT INTO pending(id, batch, ts, op, conv) VALUES(?,?,?,?,?)",
                    [.text(UUID().uuidString), .text(batch), .real(Date().timeIntervalSince1970), .text(s), .text(conv?.uuidString)])
            }
        }
    }

    func pending() -> [PendingOp] {
        var out: [PendingOp] = []
        run("SELECT id, batch, ts, op, conv FROM pending ORDER BY ts") { s in
            guard let json = self.text(s, 3), let op = try? JSONDecoder().decode(MemoryOp.self, from: Data(json.utf8)) else { return }
            out.append(PendingOp(id: self.text(s, 0) ?? "", batch: self.text(s, 1) ?? "", ts: self.date(s, 2), op: op,
                                 convID: self.text(s, 4).flatMap(UUID.init(uuidString:))))
        }
        return out
    }

    func removePending(_ id: String) { run("DELETE FROM pending WHERE id=?", [.text(id)]) }

    // MARK: 知识库片段

    func insertChunks(_ chunks: [KnowledgeChunk], vectors: [[Float]?], sig: String?) {
        transaction {
            for (c, v) in zip(chunks, vectors) {
                run("""
                    INSERT OR REPLACE INTO chunks(id, source, source_id, conv_id, title, content, context, ord, created, embedding, embed_sig)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?)
                    """, [.text(c.id), .text(c.source.rawValue), .text(c.sourceID), .text(c.convID?.uuidString),
                          .text(c.title), .text(c.content), .text(c.context), .int(Int64(c.ord)),
                          .real(c.created.timeIntervalSince1970), .blob(v.map(VectorMath.data)), .text(v == nil ? nil : sig)])
            }
        }
    }

    func allChunks() -> [(chunk: KnowledgeChunk, vector: [Float]?, sig: String?)] {
        var out: [(KnowledgeChunk, [Float]?, String?)] = []
        run("SELECT id, source, source_id, conv_id, title, content, context, ord, created, embedding, embed_sig FROM chunks") { s in
            let c = KnowledgeChunk(id: self.text(s, 0) ?? "", source: ChunkSource(rawValue: self.text(s, 1) ?? "") ?? .document,
                                   sourceID: self.text(s, 2) ?? "", convID: self.text(s, 3).flatMap(UUID.init(uuidString:)),
                                   title: self.text(s, 4) ?? "", content: self.text(s, 5) ?? "", context: self.text(s, 6) ?? "",
                                   ord: Int(sqlite3_column_int(s, 7)), created: self.date(s, 8))
            out.append((c, self.blob(s, 9).map(VectorMath.vector), self.text(s, 10)))
        }
        return out.map { (chunk: $0.0, vector: $0.1, sig: $0.2) }
    }

    func setChunkVector(_ id: String, _ v: [Float], sig: String) {
        run("UPDATE chunks SET embedding=?, embed_sig=? WHERE id=?", [.blob(VectorMath.data(v)), .text(sig), .text(id)])
    }

    func hasChunks(sourceID: String) -> Bool {
        var n = 0
        run("SELECT COUNT(*) FROM chunks WHERE source_id=?", [.text(sourceID)]) { s in n = Int(sqlite3_column_int(s, 0)) }
        return n > 0
    }

    func deleteChunks(sourceID: String) { run("DELETE FROM chunks WHERE source_id=?", [.text(sourceID)]) }

    func deleteConversationChunks(_ conv: UUID) {
        run("DELETE FROM chunks WHERE conv_id=? AND source=?", [.text(conv.uuidString), .text(ChunkSource.conversation.rawValue)])
    }

    func documents() -> [DocumentSummary] {
        var out: [DocumentSummary] = []
        run("SELECT source_id, MIN(title), COUNT(*), MIN(created) FROM chunks WHERE source=? GROUP BY source_id ORDER BY MIN(created) DESC",
            [.text(ChunkSource.document.rawValue)]) { s in
            out.append(DocumentSummary(id: self.text(s, 0) ?? "", title: self.text(s, 1) ?? "",
                                       chunks: Int(sqlite3_column_int(s, 2)), created: self.date(s, 3)))
        }
        return out
    }

    func chunkCount(_ source: ChunkSource) -> Int {
        var n = 0
        run("SELECT COUNT(*) FROM chunks WHERE source=?", [.text(source.rawValue)]) { s in n = Int(sqlite3_column_int(s, 0)) }
        return n
    }

    // MARK: 杂项

    func meta(_ key: String) -> String? {
        var v: String?
        run("SELECT value FROM meta WHERE key=?", [.text(key)]) { s in v = self.text(s, 0) }
        return v
    }

    func setMeta(_ key: String, _ value: String?) {
        run("INSERT OR REPLACE INTO meta(key, value) VALUES(?,?)", [.text(key), .text(value)])
    }

    func wipe(memories: Bool, knowledge: Bool) {
        if memories { run("DELETE FROM memories"); run("DELETE FROM memory_log"); run("DELETE FROM pending") }
        if knowledge { run("DELETE FROM chunks") }
    }

    // MARK: 账号用户的本机镜像

    private func mirrorMemories() -> [(item: MemoryItem, vector: [Float]?, sig: String?)] {
        var out: [(item: MemoryItem, vector: [Float]?, sig: String?)] = []
        run("""
            SELECT id, content, category, core, source_conv, created, updated, embedding, embed_sig, kind, expires,
              source_note, source_path, source_anchor, source_hash, source_rev, stale FROM mirror_memories ORDER BY updated DESC
            """) { s in
            var m = MemoryItem(id: self.text(s, 0) ?? "", content: self.text(s, 1) ?? "",
                               category: self.text(s, 2) ?? "其他", core: sqlite3_column_int(s, 3) != 0,
                               sourceConv: self.text(s, 4).flatMap(UUID.init(uuidString:)),
                               created: self.date(s, 5), updated: self.date(s, 6))
            m.kind = self.text(s, 9)
            if sqlite3_column_type(s, 10) != SQLITE_NULL { m.expires = self.date(s, 10) }
            if m.isKnowledge {
                m.source = MemorySource(noteId: self.text(s, 11), path: self.text(s, 12), anchor: self.text(s, 13) ?? "",
                                        hash: self.text(s, 14), rev: Int(sqlite3_column_int(s, 15)))
                m.stale = sqlite3_column_int(s, 16) != 0
            }
            out.append((item: m, vector: self.blob(s, 7).map(VectorMath.vector), sig: self.text(s, 8)))
        }
        return out
    }

    /// 写一条镜像。vector 为 nil 且 keepVector 时：内容没变就保留原来的向量（从服务端拉下来的条目没有向量）
    private func upsertMirror(_ m: MemoryItem, vector: [Float]?, sig: String?, keepVector: Bool = false) {
        let s = m.source
        let expires: Value = m.expires.map { Value.real($0.timeIntervalSince1970) } ?? Value.text(nil)
        let rev: Value = s?.rev.map { Value.int(Int64($0)) } ?? Value.text(nil)
        let vec = keepVector
            ? "embedding=CASE WHEN mirror_memories.content=excluded.content THEN mirror_memories.embedding ELSE NULL END, embed_sig=CASE WHEN mirror_memories.content=excluded.content THEN mirror_memories.embed_sig ELSE NULL END"
            : "embedding=excluded.embedding, embed_sig=excluded.embed_sig"
        run("""
            INSERT INTO mirror_memories(id, content, category, core, source_conv, created, updated, embedding, embed_sig, kind, expires,
              source_note, source_path, source_anchor, source_hash, source_rev, stale)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET content=excluded.content, category=excluded.category, core=excluded.core,
              source_conv=excluded.source_conv, created=excluded.created, updated=excluded.updated, kind=excluded.kind,
              expires=excluded.expires, source_note=excluded.source_note, source_path=excluded.source_path,
              source_anchor=excluded.source_anchor, source_hash=excluded.source_hash, source_rev=excluded.source_rev,
              stale=excluded.stale, \(vec)
            """, [.text(m.id), .text(m.content), .text(m.category), .int(m.core ? 1 : 0), .text(m.sourceConv?.uuidString),
                  .real(m.created.timeIntervalSince1970), .real(m.updated.timeIntervalSince1970),
                  .blob(vector.map(VectorMath.data)), .text(vector == nil ? nil : sig), .text(m.kind ?? "personal"),
                  expires, .text(s?.noteId), .text(s?.path), .text(s?.anchor), .text(s?.hash), rev,
                  .int(m.stale == true ? 1 : 0)])
    }

    /// 套用服务端的镜像：full 时先删掉不在 upserts 里的。protected（还没发出去的本机修改涉及的 id）不动
    func applyMirror(upserts: [MemoryItem], deletes: [String], full: Bool, protected: Set<String>) {
        transaction {
            if full {
                let keep = Set(upserts.map(\.id)).union(protected)
                var ids: [String] = []
                run("SELECT id FROM mirror_memories") { s in ids.append(self.text(s, 0) ?? "") }
                for id in ids where !keep.contains(id) { run("DELETE FROM mirror_memories WHERE id=?", [.text(id)]) }
            }
            for id in deletes where !protected.contains(id) { run("DELETE FROM mirror_memories WHERE id=?", [.text(id)]) }
            for m in upserts where !protected.contains(m.id) { upsertMirror(m, vector: nil, sig: nil, keepVector: true) }
        }
    }

    /// 排队一条本机修改（body 是 POST /api/memory/ops 的一项）
    func enqueueOp(clientOpID: String, target: String?, body: String) {
        run("INSERT OR REPLACE INTO mirror_ops(client_op_id, target, body) VALUES(?,?,?)", [.text(clientOpID), .text(target), .text(body)])
    }

    func queuedOps() -> [(clientOpID: String, target: String?, body: String)] {
        var out: [(clientOpID: String, target: String?, body: String)] = []
        run("SELECT client_op_id, target, body FROM mirror_ops ORDER BY seq") { s in
            out.append((clientOpID: self.text(s, 0) ?? "", target: self.text(s, 1), body: self.text(s, 2) ?? "{}"))
        }
        return out
    }

    func removeOps(_ ids: [String]) {
        transaction { for id in ids { run("DELETE FROM mirror_ops WHERE client_op_id=?", [.text(id)]) } }
    }

    /// 换了账号或退出登录：清空镜像和排队的修改
    func clearMirror() {
        run("DELETE FROM mirror_memories")
        run("DELETE FROM mirror_ops")
        for k in ["mirror.cursor", "mirror.account", "mirror.synced"] { run("DELETE FROM meta WHERE key=?", [.text(k)]) }
    }
}

/// 记忆存在哪张表：没有账号时的本机记忆库，或账号用户的本机镜像
enum MemoryTable {
    case local, mirror

    var name: String { self == .mirror ? "mirror_memories" : "memories" }
}
