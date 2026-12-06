import Foundation
import EventKit

// 笔记里的 ```calendar 查询块：显示一段时间的日程（只读）。和服务器 server/src/notes/calquery.ts 同一套规则，
// 用例见 server/test/fixtures/note-calquery.json。网页查服务器同步的日历；iPhone 查手机上的日历（EventKit）。

enum NoteCalendarQuery {
    struct Query: Equatable {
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

    /// 筛选时看的字段
    struct Fields {
        var title: String
        var location: String
        var calendar: String
        var allDay: Bool
        var selfStatus: String?
    }

    static let maxDays = 62

    private static let utc: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "UTC")!
        return c
    }()

    // MARK: 日期（按字符串算，不涉及时区）

    private static func dayNumber(_ y: Int, _ m: Int, _ d: Int) -> Int? {
        guard let t = utc.date(from: DateComponents(year: y, month: m, day: d)) else { return nil }
        return Int((t.timeIntervalSince1970 / 86400).rounded(.down))
    }

    private static func dayNumber(_ s: String) -> Int {
        let p = s.split(separator: "-").compactMap { Int($0) }
        guard p.count == 3 else { return 0 }
        return dayNumber(p[0], p[1], p[2]) ?? 0
    }

    private static func dateString(_ n: Int) -> String {
        let c = utc.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: TimeInterval(n) * 86400))
        return String(format: "%04d-%02d-%02d", c.year ?? 1970, c.month ?? 1, c.day ?? 1)
    }

    static func addDays(_ s: String, _ n: Int) -> String { dateString(dayNumber(s) + n) }

    /// 合法的日期 → 补零的写法；2 月 30 日这种返回 nil
    private static func normDate(_ s: String) -> String? {
        guard let m = match(#"^(\d{4})-(\d{1,2})-(\d{1,2})$"#, s.trimmingCharacters(in: .whitespaces)),
              let y = Int(m[1]), let mo = Int(m[2]), let d = Int(m[3]), let n = dayNumber(y, mo, d) else { return nil }
        let out = dateString(n)
        return out == String(format: "%04d-%02d-%02d", y, mo, d) ? out : nil
    }

    /// 1 = 周一 … 7 = 周日
    private static func weekday(_ s: String) -> Int {
        let w = utc.component(.weekday, from: Date(timeIntervalSince1970: TimeInterval(dayNumber(s)) * 86400))
        return w == 1 ? 7 : w - 1
    }

    private static func monthStart(_ s: String, _ add: Int) -> String {
        let p = s.split(separator: "-").compactMap { Int($0) }
        guard p.count == 3, let n = dayNumber(p[0], p[1] + add, 1) else { return s }
        return dateString(n)
    }

    /// 正则匹配，返回各分组（没匹配上的分组是空字符串）
    private static func match(_ pattern: String, _ s: String, caseInsensitive: Bool = false) -> [String]? {
        guard let re = try? NSRegularExpression(pattern: pattern, options: caseInsensitive ? [.caseInsensitive] : []) else { return nil }
        let ns = s as NSString
        guard let m = re.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return (0..<m.numberOfRanges).map { i in
            let r = m.range(at: i)
            return r.location == NSNotFound ? "" : ns.substring(with: r)
        }
    }

    // MARK: 解析

    /// 一个时间词 → [开始, 结束)
    private static func range(_ word: String, today: String) -> (String, String)? {
        let w = word.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        let single: [String: Int] = ["today": 0, "今天": 0, "tomorrow": 1, "明天": 1, "yesterday": -1, "昨天": -1, "后天": 2]
        if let n = single[w] { let d = addDays(today, n); return (d, addDays(d, 1)) }
        let monday = addDays(today, 1 - weekday(today))
        let weeks: [String: Int] = ["this week": 0, "本周": 0, "这周": 0, "next week": 1, "下周": 1, "last week": -1, "上周": -1]
        if let n = weeks[w] { let s = addDays(monday, 7 * n); return (s, addDays(s, 7)) }
        let months: [String: Int] = ["this month": 0, "本月": 0, "这个月": 0, "next month": 1, "下月": 1, "下个月": 1]
        if let n = months[w] { return (monthStart(today, n), monthStart(today, n + 1)) }
        if let m = match(#"^(?:next (\d{1,2}) days?|未来 ?(\d{1,2}) ?天)$"#, w) {
            let n = Int(m[1].isEmpty ? m[2] : m[1]) ?? 0
            return n > 0 ? (today, addDays(today, n)) : nil
        }
        if let m = match(#"^(?:on )?(\d{4}-\d{1,2}-\d{1,2})$"#, w) {
            guard let d = normDate(m[1]) else { return nil }
            return (d, addDays(d, 1))
        }
        if let m = match(#"^(?:from )?(\d{4}-\d{1,2}-\d{1,2}) ?(?:to|~|～|至|到|-|–) ?(\d{4}-\d{1,2}-\d{1,2})$"#, w) {
            guard let a = normDate(m[1]), let b = normDate(m[2]), b >= a else { return nil }
            return (a, addDays(b, 1))
        }
        return nil
    }

    static func parse(_ src: String, today: String) -> Query {
        var q = Query(from: today, to: addDays(today, 1))
        var ranged = false
        for raw in src.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty || line.hasPrefix("#") || line.hasPrefix("//") { continue }
            if let r = range(line, today: today) {
                if ranged { q.errors.append(String(localized: "时间只能写一个：\(line)")) } else { q.from = r.0; q.to = r.1; ranged = true }
                continue
            }
            if let m = match(#"^(?:calendar (?:includes|is)|日历 ?(?:包含|是)) ?[:：]? ?(.+)$"#, line, caseInsensitive: true) {
                q.calendars.append(m[1].trimmingCharacters(in: .whitespaces)); continue
            }
            if let m = match(#"^(?:title includes|标题 ?包含) ?[:：]? ?(.+)$"#, line, caseInsensitive: true) {
                q.titles.append(m[1].trimmingCharacters(in: .whitespaces)); continue
            }
            if match(#"^(hide all-?day|no all-?day|不显示全天(事件)?)$"#, line, caseInsensitive: true) != nil { q.hideAllDay = true; continue }
            if match(#"^(hide declined|不显示已?拒绝(的)?)$"#, line, caseInsensitive: true) != nil { q.hideDeclined = true; continue }
            if let m = match(#"^(?:limit|最多) ?(\d{1,3}) ?(?:条|个)?$"#, line, caseInsensitive: true) {
                q.limit = max(1, Int(m[1]) ?? 1); continue
            }
            q.errors.append(line)
        }
        if dayNumber(q.to) - dayNumber(q.from) > maxDays {
            q.to = addDays(q.from, maxDays)
            q.errors.append(String(localized: "一次最多显示 \(maxDays) 天"))
        }
        return q
    }

    static func filter<T>(_ items: [T], _ q: Query, fields: (T) -> Fields) -> [T] {
        func has(_ hay: String, _ needles: [String]) -> Bool {
            needles.contains { hay.lowercased().contains($0.lowercased()) }
        }
        let out = items.filter { item in
            let f = fields(item)
            return (q.calendars.isEmpty || has(f.calendar, q.calendars))
                && (q.titles.isEmpty || has(f.title + "\n" + f.location, q.titles))
                && !(q.hideAllDay && f.allDay)
                && !(q.hideDeclined && f.selfStatus == "DECLINED")
        }
        if let n = q.limit { return Array(out.prefix(n)) }
        return out
    }
}

// MARK: - 阅读模式里的 ```calendar 日程块（手机上的日历）

enum CalendarQueryRender {
    private static let fence = try! NSRegularExpression(pattern: #"^```calendar[ \t]*\n([\s\S]*?)\n?^```[ \t]*$"#, options: [.anchorsMatchLines])

    /// 把 ```calendar 代码块换成日程列表（Markdown 引用块）
    static func expand(_ text: String) -> String {
        let ns = text as NSString
        let ms = fence.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !ms.isEmpty else { return text }
        let today = NoteTodo.today()
        var out = "", last = 0
        for m in ms {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            out += render(ns.substring(with: m.range(at: 1)), today: today)
            last = m.range.location + m.range.length
        }
        return out + ns.substring(from: last)
    }

    private static func dayLabel(_ s: String) -> String {
        guard let d = NoteTodo.localDate(s) else { return s }
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate("MMMdEEE")
        return f.string(from: d)
    }

    /// 别人发来的邀请里自己的回复；不是邀请为 nil
    private static func selfStatus(_ e: EKEvent) -> String? {
        guard e.hasAttendees, e.organizer?.isCurrentUser == false,
              let me = e.attendees?.first(where: { $0.isCurrentUser }) else { return nil }
        switch me.participantStatus {
        case .accepted: return "ACCEPTED"
        case .declined: return "DECLINED"
        case .tentative: return "TENTATIVE"
        default: return "NEEDS-ACTION"
        }
    }

    private static func statusName(_ s: String) -> String {
        switch s {
        case "ACCEPTED": return String(localized: "已接受")
        case "DECLINED": return String(localized: "已拒绝")
        case "TENTATIVE": return String(localized: "待定")
        default: return String(localized: "未回复")
        }
    }

    static func render(_ src: String, today: String) -> String {
        let q = NoteCalendarQuery.parse(src, today: today)
        let single = NoteCalendarQuery.addDays(q.from, 1) == q.to
        let title = single ? dayLabel(q.from) : "\(dayLabel(q.from)) – \(dayLabel(NoteCalendarQuery.addDays(q.to, -1)))"
        var lines = ["> " + String(localized: "**📅 日程** · \(title)"), ">"]
        if EKEventStore.authorizationStatus(for: .event) != .fullAccess {
            lines.append("> " + String(localized: "没有日历权限：在「工具 → 日历」里允许访问后，这里会显示手机上的日程。"))
        } else if let start = NoteTodo.localDate(q.from), let end = NoteTodo.localDate(q.to) {
            let store = EventKitService.shared.store
            let all = store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: nil))
                .filter { $0.status != .canceled }
                .sorted { a, b in a.isAllDay != b.isAllDay ? a.isAllDay : a.startDate < b.startDate }
            let list = NoteCalendarQuery.filter(all, q) { e in
                .init(title: e.title ?? "", location: e.location ?? "", calendar: e.calendar.title, allDay: e.isAllDay, selfStatus: selfStatus(e))
            }
            let hm = Date.FormatStyle.dateTime.hour().minute()
            var any = false
            var day = q.from
            while day < q.to {
                guard let s = NoteTodo.localDate(day), let e = NoteTodo.localDate(NoteCalendarQuery.addDays(day, 1)) else { break }
                let items = list.filter { $0.startDate < e && $0.endDate > s }
                if !items.isEmpty {
                    if !single { lines.append(">"); lines.append("> **\(dayLabel(day))**\(day == today ? " · " + String(localized: "今天") : "")") }
                    for ev in items {
                        let when = ev.isAllDay ? String(localized: "全天") : "\(ev.startDate < s ? "…" : ev.startDate.formatted(hm))–\(ev.endDate > e ? "…" : ev.endDate.formatted(hm))"
                        let name = (ev.title?.isEmpty == false ? ev.title! : String(localized: "（无标题）"))
                            .replacingOccurrences(of: "*", with: "\\*").replacingOccurrences(of: "~", with: "\\~")
                        let st = selfStatus(ev)
                        var meta: [String] = []
                        if let loc = ev.location, !loc.isEmpty { meta.append(loc) }
                        meta.append(ev.calendar.title)
                        if let st { meta.append(String(localized: "邀请：\(statusName(st))")) }
                        let shown = st == "DECLINED" ? "~~\(name)~~" : "**\(name)**"
                        lines.append("> - \(when) \(shown) · " + meta.joined(separator: " · "))
                    }
                    any = true
                }
                day = NoteCalendarQuery.addDays(day, 1)
            }
            if !any { lines.append("> " + String(localized: "没有日程")) }
        }
        if !q.errors.isEmpty { lines += [">", "> " + String(localized: "看不懂的条件（已忽略）：") + q.errors.joined(separator: String(localized: "；"))] }
        return lines.joined(separator: "\n")
    }
}
