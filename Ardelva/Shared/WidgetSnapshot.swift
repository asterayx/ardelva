import Foundation

/// 主 App 写给桌面小组件看的一小份待办（小组件读不到笔记库，只读 App Group 里的这个文件）。
/// 存的是还没做完、有日期的待办；哪些算「今天」由小组件按当天的日期算（App 几天没打开也不会把昨天当成今天）
struct WidgetSnapshot: Codable, Equatable {
    struct Todo: Codable, Equatable, Identifiable {
        var id: String
        var text: String
        /// yyyy-MM-dd
        var due: String?
        var scheduled: String?
    }
    /// 这份待办是哪个账号的（服务器 + 用户）。空的就是没登录，小组件什么都不显示
    var account: String?
    var todos: [Todo] = []

    static var url: URL { AppGroup.container.appendingPathComponent("widget.json") }

    static func load() -> WidgetSnapshot {
        (try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode(WidgetSnapshot.self, from: $0) } ?? WidgetSnapshot()
    }

    /// 内容没变就不写；返回有没有写
    @discardableResult
    func save() -> Bool {
        guard self != Self.load(), let data = try? JSONEncoder().encode(self) else { return false }
        return (try? data.write(to: Self.url, options: .atomic)) != nil
    }

    /// 今天要做的：已过期的在前，再是今天的（到期日是今天，或者安排的日子到了）
    func due(on today: String) -> (overdue: [Todo], today: [Todo]) {
        var overdue: [Todo] = [], now: [Todo] = []
        for t in todos where !(account ?? "").isEmpty {
            if let d = t.due, d < today { overdue.append(t) }
            else if t.due == today || (t.scheduled.map { $0 <= today } ?? false) { now.append(t) }
        }
        return (overdue.sorted { ($0.due ?? "") < ($1.due ?? "") }, now)
    }

    static func day(_ date: Date = Date(), calendar: Calendar = .current) -> String {
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }
}
