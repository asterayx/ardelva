/// 每个文件夹分别翻页。当前笔记与其祖先即使在下一页也要可见。
struct SidebarPages {
    static let batch = 150
    private var limits: [String: Int] = [:]

    mutating func more(in folder: String) {
        limits[folder, default: Self.batch] += Self.batch
    }

    func page<Item>(_ items: [Item], in folder: String, reveal: (Item) -> Bool) -> (items: [Item], remaining: Int) {
        let limit = limits[folder] ?? Self.batch
        guard items.count > limit else { return (items, 0) }
        var page = Array(items.prefix(limit))
        if let active = items.dropFirst(limit).first(where: reveal) { page.append(active) }
        return (page, items.count - page.count)
    }
}
