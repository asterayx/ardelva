import Foundation

/// 分享扩展交给主 App 的内容。扩展写入 App Group 的 inbox/ 目录，主 App 回到前台时取出并新建对话。
struct InboxItem: Codable, Identifiable {
    var id = UUID()
    var prompt: String
    var attachments: [Attachment] = []
    var createdAt = Date()
    /// 分享过来的 Markdown 文件：不新建对话，存进笔记库后打开（见 ArdelvaApp.importSharedNotes）
    var notes: [InboxNote]?
    /// 分享时登录着的账号（Inbox.owner）。要存进笔记库的只存进这个账号的库：中间换了账号的不会存错地方
    var account: String?
}

struct InboxNote: Codable {
    /// 单篇笔记的上限，和 NotePaths.maxNoteBytes 是同一个数（分享扩展里没有笔记库的代码）
    static let maxBytes = 1024 * 1024
    var title: String
    var text: String
}

enum Inbox {
    /// 测试用：指向临时目录，不碰本机真实的 App Group 容器（里面是用户分享过来的内容）
    nonisolated(unsafe) static var directoryOverride: URL?
    static var dir: URL { directoryOverride ?? AppGroup.directory("inbox") }

    static func put(_ item: InboxItem) throws {
        let data = try JSONEncoder().encode(item)
        try data.write(to: dir.appendingPathComponent("\(item.id.uuidString).json"), options: .atomic)
    }

    /// 现在登录着的账号（服务器 + 用户），主 App 登录、退出时写，分享扩展读；没登录是空的
    static var owner: String {
        get { (try? String(contentsOf: dir.appendingPathComponent("owner.txt"), encoding: .utf8)) ?? "" }
        set { try? Data(newValue.utf8).write(to: dir.appendingPathComponent("owner.txt"), options: .atomic) }
    }

    /// 要存进笔记库的（不删）：存好一项再用 remove 删那一项，没存成的留着下次再试。只给出属于这个账号的
    static func pendingNotes(account: String) -> [InboxItem] {
        guard !account.isEmpty, let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return [] }
        return files.filter { $0.pathExtension == "json" }
            .compactMap { f in (try? Data(contentsOf: f)).flatMap { try? JSONDecoder().decode(InboxItem.self, from: $0) } }
            .filter { $0.notes != nil && $0.account == account }
            .sorted { $0.createdAt < $1.createdAt }
    }

    static func remove(_ item: InboxItem) {
        try? FileManager.default.removeItem(at: dir.appendingPathComponent("\(item.id.uuidString).json"))
    }

    /// 取出全部（取出即删除），按时间排序。notes：只取要存进笔记库的，还是只取要新建对话的
    static func take(notes: Bool) -> [InboxItem] {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return [] }
        var items: [InboxItem] = []
        for f in files where f.pathExtension == "json" {
            if let d = try? Data(contentsOf: f), let item = try? JSONDecoder().decode(InboxItem.self, from: d) {
                guard (item.notes != nil) == notes else { continue }
                items.append(item)
            }
            try? fm.removeItem(at: f)
        }
        return items.sorted { $0.createdAt < $1.createdAt }
    }
}
