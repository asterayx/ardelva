import Foundation

// 笔记里的 ```calendar 查询块：显示一段时间的日程（只读）。网页查服务器同步的日历；iPhone 查手机上的日历（CalendarQueryRender.swift）。
// 规则只有一份：服务器的 server/src/notes/calquery.ts，由 JSCore 运行（方法登记在 server/core/methods.ts 的 calquery.*）；
// 用例见 server/test/fixtures/note-calquery.json。

enum NoteCalendarQuery {
    struct Query: Equatable, Codable {
        /// 开始日期（含）、结束日期（不含）
        var from: String
        var to: String
        var calendars: [String] = []
        var titles: [String] = []
        var hideAllDay = false
        var hideDeclined = false
        var limit: Int?
        var errors: [String] = []
    }

    /// 筛选时看的字段（calquery.ts 的 CalQueryEvent）
    struct Fields: Codable {
        var title: String
        var location: String
        var calendar: String
        var allDay: Bool
        var selfStatus: String?
    }

    static let maxDays = 62

    static func addDays(_ s: String, _ n: Int) -> String { NoteTodo.addDays(s, n) }

    static func parse(_ src: String, today: String) -> Query {
        guard var q: Query = JSCore.call("calquery.parse", src, today) else { return Query(from: today, to: addDays(today, 1)) }
        // 规则给的两句提示是中文原文：按界面语言显示
        q.errors = q.errors.map { e in
            if e.hasPrefix("时间只能写一个：") { return String(localized: "时间只能写一个：\(String(e.dropFirst("时间只能写一个：".count)))") }
            if e == "一次最多显示 \(maxDays) 天" { return String(localized: "一次最多显示 \(maxDays) 天") }
            return e
        }
        return q
    }

    static func filter<T>(_ items: [T], _ q: Query, fields: (T) -> Fields) -> [T] {
        guard let keep: [Int] = JSCore.call("calquery.filter", items.map(fields), q) else { return [] }
        return keep.compactMap { items.indices.contains($0) ? items[$0] : nil }
    }
}
