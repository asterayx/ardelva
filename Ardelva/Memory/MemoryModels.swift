import Foundation

// 记忆页面用的数据类型（服务器 /api/memory 的接口转成这些，见 server/MEMORY_API.md）

struct MemoryItem: Codable, Identifiable, Hashable {
    var id: String = String(UUID().uuidString.prefix(8)).lowercased()
    var content: String
    var category: String = "其他"
    /// 核心资料：每次对话都带上
    var core: Bool = false
    var sourceConv: UUID?
    var created = Date()
    var updated = Date()
    // 以下由服务端给出（见 server/MEMORY_API.md）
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
    /// 近期状态的到期时间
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
    /// 服务端给的说明（update / delete 显示原内容）
    var detail: String? = nil
    /// memory（nil 也按 memory）/ page（页面修改建议）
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
