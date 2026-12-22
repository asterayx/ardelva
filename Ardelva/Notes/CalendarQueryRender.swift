import Foundation
import EventKit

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
            #if targetEnvironment(macCatalyst)
            lines.append("> " + String(localized: "没有日历权限：在「系统设置 → 隐私与安全性 → 日历」里允许 Ardelva「完全访问」后，这里会显示这台 Mac 上的日程。"))
            #else
            lines.append("> " + String(localized: "没有日历权限：在「设置 > Ardelva > 日历」里允许「完全访问」后，这里会显示手机上的日程。"))
            #endif
        }
        if let start = NoteTodo.localDate(q.from), let end = NoteTodo.localDate(q.to) {
            let store = EventKitService.shared.store
            var all = LibraryOccurrence.read(from: start, to: end)
            if EKEventStore.authorizationStatus(for: .event) == .fullAccess {
                all += store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: nil))
                    .filter { $0.status != .canceled }.map(AgendaItem.system)
            }
            all.sort { a, b in a.isAllDay != b.isAllDay ? a.isAllDay : a.startDate < b.startDate }
            let list = NoteCalendarQuery.filter(all, q) { e in
                .init(title: e.title ?? "", location: e.location ?? "", calendar: e.calendar?.title ?? "Ardelva", allDay: e.isAllDay, selfStatus: e.systemEvent.flatMap(selfStatus))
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
                        let st = ev.systemEvent.flatMap(selfStatus)
                        var meta: [String] = []
                        if let loc = ev.location, !loc.isEmpty { meta.append(loc) }
                        meta.append(ev.calendar?.title ?? "Ardelva")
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
