import Foundation

/// 分享扩展交给主 App 的内容。扩展写入 App Group 的 inbox/ 目录，主 App 回到前台时取出并新建对话。
struct InboxItem: Codable, Identifiable {
    var id = UUID()
    var prompt: String
    var attachments: [Attachment] = []
    var createdAt = Date()
}

enum Inbox {
    static var dir: URL { AppGroup.directory("inbox") }

    static func put(_ item: InboxItem) throws {
        let data = try JSONEncoder().encode(item)
        try data.write(to: dir.appendingPathComponent("\(item.id.uuidString).json"), options: .atomic)
    }

    /// 取出全部（取出即删除），按时间排序
    static func takeAll() -> [InboxItem] {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return [] }
        var items: [InboxItem] = []
        for f in files where f.pathExtension == "json" {
            if let d = try? Data(contentsOf: f), let item = try? JSONDecoder().decode(InboxItem.self, from: d) {
                items.append(item)
            }
            try? fm.removeItem(at: f)
        }
        return items.sorted { $0.createdAt < $1.createdAt }
    }
}
