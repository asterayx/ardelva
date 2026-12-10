import Foundation

// 待办：Obsidian Tasks 的写法。和服务器 server/src/notes/todo.ts 同一套规则，用例见 server/test/fixtures/note-todo.json。
//
//   - [ ] 交报价单 ⏫ 🔁 every week 🛫 2026-12-01 ⏳ 2026-12-08 📅 2026-12-10 ➕ 2026-11-30 ✅ 2026-12-09 ^abc
//
// 📅 到期  ⏳ 计划在哪天做  🛫 开始  ✅ 完成  ➕ 创建  ❌ 取消；优先级 🔺 最高 ⏫ 高 🔼 中 🔽 低 ⏬ 最低；🔁 重复
// 日期都是「YYYY-MM-DD」字符串，可以直接按字符串比较大小。

enum NoteTodo {
    enum DateField: String, CaseIterable { case due, scheduled, start, done, created, cancelled }
    enum Priority: String, CaseIterable { case highest, high, medium, low, lowest }

    struct Task: Equatable, Identifiable {
        /// 第几行（从 0 开始）
        var line: Int
        var raw: String
        var indent: String
        /// [ ] 里的字符：" " 未完成，x/X 完成，- 取消，/ 进行中
        var status: String
        var done: Bool
        var cancelled: Bool
        /// 去掉日期、优先级、重复、块 ID 之后的描述（保留 #标签、[[链接]]）
        var text: String
        var due: String?
        var scheduled: String?
        var start: String?
        var doneDate: String?
        var created: String?
        var cancelledDate: String?
        var priority: Priority?
        var recurrence: String?
        var blockId: String?
        var tags: [String]
        /// 汇总时填：所在笔记的路径
        var path: String = ""

        var id: String { "\(path):\(line)" }

        func date(_ f: DateField) -> String? {
            switch f {
            case .due: return due
            case .scheduled: return scheduled
            case .start: return start
            case .done: return doneDate
            case .created: return created
            case .cancelled: return cancelledDate
            }
        }
    }

    static let dateSigns: [DateField: [String]] = [
        .due: ["📅", "📆", "🗓"], .scheduled: ["⏳", "⌛"], .start: ["🛫"], .done: ["✅"], .created: ["➕"], .cancelled: ["❌"],
    ]
    /// 写回时用的符号
    static let fieldSign: [DateField: String] = [.due: "📅", .scheduled: "⏳", .start: "🛫", .done: "✅", .created: "➕", .cancelled: "❌"]
    static let prioritySigns: [(String, Priority)] = [("🔺", .highest), ("⏫", .high), ("🔼", .medium), ("🔽", .low), ("⏬", .lowest)]
    static let prioritySign: [Priority: String] = [.highest: "🔺", .high: "⏫", .medium: "🔼", .low: "🔽", .lowest: "⏬"]
    /// 排序：数字小的在前（没有优先级排在「中」和「低」之间）
    static func priorityRank(_ p: Priority?) -> Int {
        switch p {
        case .highest: return 0
        case .high: return 1
        case .medium: return 2
        case nil: return 3
        case .low: return 4
        case .lowest: return 5
        }
    }
    static let fieldName: [DateField: String] = [.due: "到期", .scheduled: "计划", .start: "开始", .done: "完成", .created: "创建", .cancelled: "取消"]
    /// 选日期弹窗的标题（界面文字）
    static func dateTitle(_ f: DateField) -> String {
        switch f {
        case .due: return String(localized: "到期日期")
        case .scheduled: return String(localized: "计划日期")
        case .start: return String(localized: "开始日期")
        case .done: return String(localized: "完成日期")
        case .created: return String(localized: "创建日期")
        case .cancelled: return String(localized: "取消日期")
        }
    }

    // MARK: 正则

    private static func re(_ p: String, _ o: NSRegularExpression.Options = []) -> NSRegularExpression { try! NSRegularExpression(pattern: p, options: o) }
    private static let order: [DateField] = [.due, .scheduled, .start, .done, .created, .cancelled]
    private static let vs = "\\x{FE0F}?"
    private static let allSigns: [String] = order.flatMap { dateSigns[$0]! } + prioritySigns.map(\.0) + ["🔁"]
    private static let signAlt = allSigns.map { NSRegularExpression.escapedPattern(for: $0) }.joined(separator: "|")

    static let taskLine = re(#"^(\s*)(?:[-*+]|\d+[.)]) \[(.)\](?: (.*))?$"#)
    private static let dateRes: [(DateField, NSRegularExpression)] = order.map { f in
        (f, re("(?:^|\\s)(?:\(dateSigns[f]!.joined(separator: "|")))\(vs)\\s*(\\d{4}-\\d{2}-\\d{2})"))
    }
    private static let priorityRe = re("(?:^|\\s)(\(prioritySigns.map(\.0).joined(separator: "|")))\(vs)(?=\\s|$)")
    private static let recurRe = re("(?:^|\\s)🔁\(vs)\\s*(.*?)(?=\\s+(?:\(signAlt))|\\s+\\^[A-Za-z0-9-]+\\s*$|\\s*$)")
    private static let blockRe = re(#"\s\^([A-Za-z0-9-]+)\s*$"#)
    private static let spaces = re(#"\s+"#)

    private struct Hit {
        let range: NSRange
        let groups: [String?]
        func g(_ i: Int) -> String? { i < groups.count ? groups[i] : nil }
    }

    private static func match(_ r: NSRegularExpression, _ s: String) -> Hit? {
        let ns = s as NSString
        guard let m = r.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        let groups: [String?] = (0..<m.numberOfRanges).map { i in
            let x = m.range(at: i)
            return x.location == NSNotFound ? nil : ns.substring(with: x)
        }
        return Hit(range: m.range, groups: groups)
    }

    private static func matches(_ pattern: String, _ s: String) -> [String?]? {
        match(re(pattern), s)?.groups
    }

    // MARK: 编辑器用：一行里日期和 🔁 规则的位置

    struct Token {
        /// 日期的字段；🔁 规则为 nil
        var field: DateField?
        var date: String?
        /// UTF-16 范围（不含前面的空白）
        var range: NSRange
    }

    private static let anyDate = re("(\(order.flatMap { dateSigns[$0]! }.joined(separator: "|")))\(vs)\\s*(\\d{4}-\\d{2}-\\d{2})")
    private static let recurToken = re("🔁\(vs)\\s*.*?(?=\\s+(?:\(signAlt))|\\s+\\^[A-Za-z0-9-]+\\s*$|\\s*$)")

    static func tokens(_ line: String) -> [Token] {
        guard match(taskLine, line) != nil else { return [] }
        let ns = line as NSString
        let all = NSRange(location: 0, length: ns.length)
        var out: [Token] = anyDate.matches(in: line, range: all).compactMap { m in
            let sign = ns.substring(with: m.range(at: 1))
            guard let f = order.first(where: { dateSigns[$0]!.contains(sign) }) else { return nil }
            return Token(field: f, date: ns.substring(with: m.range(at: 2)), range: m.range)
        }
        if let m = recurToken.firstMatch(in: line, range: all), m.range.length > 0 { out.append(Token(field: nil, date: nil, range: m.range)) }
        return out
    }

    // MARK: 解析

    /// 解析一行；不是待办返回 nil
    static func parseLine(_ raw: String, line: Int = 0) -> Task? {
        guard let m = match(taskLine, raw) else { return nil }
        var body = m.g(3) ?? ""
        let status = m.g(2) ?? " "
        var t = Task(line: line, raw: raw, indent: m.g(1) ?? "", status: status, done: status == "x" || status == "X",
                     cancelled: status == "-", text: "", tags: [])
        if let b = match(blockRe, body) {
            t.blockId = b.g(1)
            body = (body as NSString).substring(to: b.range.location)
        }
        func cut(_ r: NSRegularExpression) -> Hit? {
            guard let x = match(r, body) else { return nil }
            let ns = body as NSString
            body = ns.substring(to: x.range.location) + " " + ns.substring(from: x.range.location + x.range.length)
            return x
        }
        if let r = cut(recurRe) {
            let v = (r.g(1) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            t.recurrence = v.isEmpty ? nil : v
        }
        for (f, r) in dateRes {
            guard let x = cut(r), let v = x.g(1) else { continue }
            switch f {
            case .due: t.due = v
            case .scheduled: t.scheduled = v
            case .start: t.start = v
            case .done: t.doneDate = v
            case .created: t.created = v
            case .cancelled: t.cancelledDate = v
            }
        }
        if let p = cut(priorityRe), let s = p.g(1) {
            t.priority = prioritySigns.first { $0.0 == s }?.1
        }
        let ns = body as NSString
        t.text = spaces.stringByReplacingMatches(in: body, range: NSRange(location: 0, length: ns.length), withTemplate: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        t.tags = NotePaths.tags(t.text)
        return t
    }

    /// 笔记里的全部待办（跳过开头的属性和代码块）
    static func parse(_ md: String) -> [Task] {
        let lines = md.components(separatedBy: "\n")
        var out: [Task] = []
        var i = 0
        func trimEnd(_ s: String) -> String {
            var v = s
            while let l = v.last, l.isWhitespace { v.removeLast() }
            return v
        }
        if let first = lines.first, trimEnd(first) == "---" {
            if let end = lines.indices.first(where: { $0 > 0 && trimEnd(lines[$0]) == "---" }) { i = end + 1 }
        }
        let fenceRe = re(#"^\s*(```+|~~~+)"#)
        var fence: String?
        while i < lines.count {
            let l = lines[i]
            let f = match(fenceRe, l)?.g(1)
            if let open = fence {
                if let f, f.first == open.first, f.count >= open.count { fence = nil }
            } else if let f {
                fence = f
            } else {
                var s = l
                if s.hasSuffix("\r") { s.removeLast() }
                if let t = parseLine(s, line: i) { out.append(t) }
            }
            i += 1
        }
        return out
    }

    // MARK: 改一行

    /// 设置或去掉一个日期（value 为 nil 去掉）。新加的放在行尾（块 ID 之前）
    static func setDate(_ raw: String, _ field: DateField, _ value: String?) -> String {
        let r = re("\\s?(?:\(dateSigns[field]!.joined(separator: "|")))\(vs)\\s*\\d{4}-\\d{2}-\\d{2}")
        if let m = match(r, raw) {
            let ns = raw as NSString
            let old = ns.substring(with: m.range)
            guard let value else { return ns.replacingCharacters(in: m.range, with: "") }
            let replaced = re(#"\d{4}-\d{2}-\d{2}"#).stringByReplacingMatches(
                in: old, range: NSRange(location: 0, length: (old as NSString).length),
                withTemplate: NSRegularExpression.escapedTemplate(for: value))
            return ns.replacingCharacters(in: m.range, with: replaced)
        }
        guard let value else { return raw }
        return appendToken(raw, "\(fieldSign[field]!) \(value)")
    }

    static func setPriority(_ raw: String, _ p: Priority?) -> String {
        let r = re("\\s?(?:\(prioritySigns.map(\.0).joined(separator: "|")))\(vs)(?=\\s|$)")
        var without = raw
        if let m = match(r, raw) { without = (raw as NSString).replacingCharacters(in: m.range, with: "") }
        guard let p else { return without }
        return appendToken(without, prioritySign[p]!)
    }

    private static func appendToken(_ raw: String, _ token: String) -> String {
        let ns = raw as NSString
        var head: String, tail = ""
        if let b = match(blockRe, raw) {
            head = ns.substring(to: b.range.location)
            tail = ns.substring(from: b.range.location)
        } else {
            head = raw
            while let l = head.last, l.isWhitespace { head.removeLast() }
        }
        let emptyTask = match(re(#"\[.\]$"#), head) != nil
        let sep = emptyTask || !(head.last?.isWhitespace ?? false) ? " " : ""
        return head + sep + token + tail
    }

    private static func setStatus(_ raw: String, _ s: String) -> String {
        let r = re(#"^(\s*(?:[-*+]|\d+[.)]) \[).(\])"#)
        return r.stringByReplacingMatches(in: raw, range: NSRange(location: 0, length: (raw as NSString).length),
                                          withTemplate: "$1" + NSRegularExpression.escapedTemplate(for: s) + "$2")
    }

    /// 勾选 / 取消勾选第 line 行的待办。完成时加 ✅ 今天；有 🔁 的在上面一行生成下一次（和 Obsidian Tasks 默认一致）。
    /// 返回新全文和插入了几行（插入了下一次时为 1）；那一行不是待办返回 nil
    static func toggle(_ md: String, line: Int, today: String) -> (text: String, inserted: Int)? {
        var lines = md.components(separatedBy: "\n")
        guard line >= 0, line < lines.count else { return nil }
        let cr = lines[line].hasSuffix("\r") ? "\r" : ""
        var raw = lines[line]
        if !cr.isEmpty { raw.removeLast() }
        guard let t = parseLine(raw, line: line) else { return nil }
        if t.status == " " || t.status == "/" {
            let done = setDate(setStatus(raw, "x"), .done, today)
            var inserted = 0
            if t.recurrence != nil, let next = nextOccurrence(t, today: today) {
                lines.insert(next + cr, at: line)
                inserted = 1
            }
            lines[line + inserted] = done + cr
            return (lines.joined(separator: "\n"), inserted)
        }
        lines[line] = setDate(setDate(setStatus(raw, " "), .done, nil), .cancelled, nil) + cr
        return (lines.joined(separator: "\n"), 0)
    }

    /// 把第 line 行待办的某个日期改掉
    static func setDateInNote(_ md: String, line: Int, _ field: DateField, _ value: String?) -> String? {
        var lines = md.components(separatedBy: "\n")
        guard line >= 0, line < lines.count else { return nil }
        let cr = lines[line].hasSuffix("\r") ? "\r" : ""
        var raw = lines[line]
        if !cr.isEmpty { raw.removeLast() }
        guard parseLine(raw) != nil else { return nil }
        lines[line] = setDate(raw, field, value) + cr
        return lines.joined(separator: "\n")
    }

    // MARK: 日期（按 1970-01-01 起的天数算，不受时区影响）

    private static func daysFromCivil(_ y0: Int, _ m: Int, _ d: Int) -> Int {
        let y = m <= 2 ? y0 - 1 : y0
        let era = (y >= 0 ? y : y - 399) / 400
        let yoe = y - era * 400
        let doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146097 + doe - 719468
    }

    private static func civil(_ z0: Int) -> (Int, Int, Int) {
        let z = z0 + 719468
        let era = (z >= 0 ? z : z - 146096) / 146097
        let doe = z - era * 146097
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        let mp = (5 * doy + 2) / 153
        let d = doy - (153 * mp + 2) / 5 + 1
        let m = mp < 10 ? mp + 3 : mp - 9
        return (yoe + era * 400 + (m <= 2 ? 1 : 0), m, d)
    }

    private static func ymd(_ s: String) -> (Int, Int, Int) {
        let p = s.split(separator: "-").map { Int($0) ?? 1 }
        return (p.count > 0 ? p[0] : 1970, p.count > 1 ? p[1] : 1, p.count > 2 ? p[2] : 1)
    }

    static func pad(_ n: Int) -> String { n < 10 ? "0\(n)" : "\(n)" }
    static func toDay(_ s: String) -> Int { let (y, m, d) = ymd(s); return daysFromCivil(y, m, d) }
    static func fromDay(_ n: Int) -> String { let (y, m, d) = civil(n); return "\(y)-\(pad(m))-\(pad(d))" }
    static func addDays(_ s: String, _ n: Int) -> String { fromDay(toDay(s) + n) }
    /// 0 = 周日
    static func weekday(_ s: String) -> Int { (((toDay(s) + 4) % 7) + 7) % 7 }
    /// m 从 0 开始
    private static func daysIn(_ y: Int, _ m0: Int) -> Int {
        let ny = y + m0 / 12, nm = m0 % 12 + 1
        let next = nm == 12 ? daysFromCivil(ny + 1, 1, 1) : daysFromCivil(ny, nm + 1, 1)
        return next - daysFromCivil(ny, nm, 1)
    }

    /// 本机时区的今天
    static func today(_ date: Date = Date(), tz: TimeZone = .current) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = tz
        let c = cal.dateComponents([.year, .month, .day], from: date)
        return "\(c.year ?? 1970)-\(pad(c.month ?? 1))-\(pad(c.day ?? 1))"
    }

    /// 「YYYY-MM-DD」→ 本机时区那天 0 点的 Date
    static func localDate(_ s: String, tz: TimeZone = .current) -> Date? {
        let (y, m, d) = ymd(s)
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = tz
        return cal.date(from: DateComponents(year: y, month: m, day: d))
    }

    // MARK: 重复

    struct Recurrence: Equatable {
        enum Unit: String { case day, week, month, year }
        var unit: Unit
        var interval: Int
        /// 每周的哪几天（0 = 周日）
        var weekdays: [Int]?
        /// 每月的几号；-1 = 最后一天
        var monthDay: Int?
        var whenDone: Bool
    }

    private static let enDays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
    private static let zhDays: [Character: Int] = ["日": 0, "天": 0, "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6]
    private static let zhNum: [String: Int] = ["一": 1, "两": 2, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10]

    private static func enDay(_ d: String) -> Int {
        let p = String(d.prefix(3))
        return enDays.firstIndex { $0.hasPrefix(p) } ?? -1
    }
    private static func splitDays(_ s: String) -> [String] {
        let ns = s as NSString
        let r = re(#"\s*(?:,|and)\s*"#)
        var out: [String] = [], last = 0
        for m in r.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            out.append(ns.substring(with: NSRange(location: last, length: m.range.location - last)))
            last = m.range.location + m.range.length
        }
        out.append(ns.substring(from: last))
        return out
    }

    static func parseRecurrence(_ src: String) -> Recurrence? {
        let lower = src.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var s = spaces.stringByReplacingMatches(in: lower, range: NSRange(location: 0, length: (lower as NSString).length), withTemplate: " ")
        var whenDone = false
        if let m = match(re(#"\s*when done$"#), s) { whenDone = true; s = (s as NSString).substring(to: m.range.location) }
        if let m = match(re(#"\s*完成后$"#), s) { whenDone = true; s = (s as NSString).substring(to: m.range.location) }
        func make(_ unit: Recurrence.Unit, _ interval: Int, weekdays: [Int]? = nil, monthDay: Int? = nil) -> Recurrence {
            Recurrence(unit: unit, interval: interval, weekdays: weekdays, monthDay: monthDay, whenDone: whenDone)
        }
        // 英文
        if let m = matches(#"^every (?:(\d+) )?(day|week|month|year)s?(?: on (.+))?$"#, s) {
            let interval = max(1, Int(m[1] ?? "1") ?? 1)
            let unit = Recurrence.Unit(rawValue: m[2] ?? "day") ?? .day
            guard let on = m[3]?.trimmingCharacters(in: .whitespaces), !on.isEmpty else { return make(unit, interval) }
            if unit == .week {
                let days = splitDays(on).map(enDay).filter { $0 >= 0 }
                return days.isEmpty ? nil : make(unit, interval, weekdays: Array(Set(days)).sorted())
            }
            if unit == .month {
                if matches(#"^the last( day)?$"#, on) != nil { return make(unit, interval, monthDay: -1) }
                if let d = matches(#"^the (\d{1,2})(?:st|nd|rd|th)?$"#, on), let n = Int(d[1] ?? ""), n >= 1, n <= 31 {
                    return make(unit, interval, monthDay: n)
                }
                return nil
            }
            return nil
        }
        if s == "every weekday" { return make(.week, 1, weekdays: [1, 2, 3, 4, 5]) }
        let dayWord = "(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*"
        if let m = matches("^every (\(dayWord)(?:\\s*(?:,|and)\\s*\(dayWord))*)$", s) {
            let days = splitDays(m[1] ?? "").map(enDay)
            return make(.week, 1, weekdays: Array(Set(days)).sorted())
        }
        // 中文
        s = s.filter { !$0.isWhitespace }
        if s == "工作日" || s == "每个工作日" || s == "每工作日" { return make(.week, 1, weekdays: [1, 2, 3, 4, 5]) }
        guard let m = matches(#"^每(\d+|[一两二三四五六七八九十])?个?(天|日|周|星期|礼拜|月|年)(.*)$"#, s) else { return nil }
        let interval = m[1].map { zhNum[$0] ?? Int($0) ?? 1 } ?? 1
        let u = m[2] ?? ""
        let unit: Recurrence.Unit = u == "天" || u == "日" ? .day : u == "月" ? .month : u == "年" ? .year : .week
        let rest = m[3] ?? ""
        if rest.isEmpty { return make(unit, interval) }
        if unit == .week {
            var r = rest
            if r.hasPrefix("的") { r.removeFirst() }
            let days = r.filter { !"周星期礼拜、，,和及".contains($0) }.compactMap { zhDays[$0] }
            return days.isEmpty ? nil : make(unit, interval, weekdays: Array(Set(days)).sorted())
        }
        if unit == .month {
            if matches(#"^(的)?最后一天$"#, rest) != nil { return make(unit, interval, monthDay: -1) }
            if let d = matches(#"^(?:的)?(\d{1,2})(?:号|日)$"#, rest), let n = Int(d[1] ?? ""), n >= 1, n <= 31 {
                return make(unit, interval, monthDay: n)
            }
            return nil
        }
        return nil
    }

    /// 按规则从 from 算下一次的日期（严格晚于 from）
    static func nextDate(_ r: Recurrence, from: String) -> String {
        switch r.unit {
        case .day:
            return addDays(from, r.interval)
        case .week:
            guard let wds = r.weekdays, !wds.isEmpty else { return addDays(from, 7 * r.interval) }
            let mon = (weekday(from) + 6) % 7 // 周一 = 0
            let ordered = wds.map { ($0 + 6) % 7 }
            if let later = ordered.filter({ $0 > mon }).min() { return addDays(from, later - mon) }
            return addDays(from, 7 * r.interval - mon + (ordered.min() ?? 0))
        case .month:
            let (y, mo1, d) = ymd(from)
            let mo = mo1 - 1
            let t = mo + r.interval
            let ny = y + t / 12, nm = t % 12
            let want = r.monthDay == -1 ? daysIn(ny, nm) : (r.monthDay ?? d)
            if let md = r.monthDay, md != -1, md > d, r.interval == 1, md <= daysIn(y, mo) { return "\(y)-\(pad(mo + 1))-\(pad(md))" }
            if r.monthDay == -1, d < daysIn(y, mo), r.interval == 1 { return "\(y)-\(pad(mo + 1))-\(pad(daysIn(y, mo)))" }
            return "\(ny)-\(pad(nm + 1))-\(pad(min(want, daysIn(ny, nm))))"
        case .year:
            let (y, mo1, d) = ymd(from)
            let ny = y + r.interval
            return "\(ny)-\(pad(mo1))-\(pad(min(d, daysIn(ny, mo1 - 1))))"
        }
    }

    /// 下一次的那一行：状态清空，去掉 ✅ ❌，日期按规则顺延（各日期之间的间隔不变）；规则看不懂返回 nil
    static func nextOccurrence(_ t: Task, today: String) -> String? {
        guard let src = t.recurrence, let r = parseRecurrence(src) else { return nil }
        var line = setDate(setDate(setStatus(t.raw, " "), .done, nil), .cancelled, nil)
        if let b = match(blockRe, line) { line = (line as NSString).replacingCharacters(in: b.range, with: "") } // 块 ID 留给原来那一条
        if t.created != nil { line = setDate(line, .created, today) }
        guard let ref = t.due ?? t.scheduled ?? t.start else { return line }
        let next = nextDate(r, from: r.whenDone ? today : ref)
        let shift = toDay(next) - toDay(ref)
        for f in [DateField.due, .scheduled, .start] {
            if let v = t.date(f) { line = setDate(line, f, addDays(v, shift)) }
        }
        return line
    }

    // MARK: 汇总和分组

    enum Group: String, CaseIterable {
        case overdue, today, tomorrow, week, later, nodate
        var label: String {
            switch self {
            case .overdue: return String(localized: "已过期")
            case .today: return String(localized: "今天")
            case .tomorrow: return String(localized: "明天")
            case .week: return String(localized: "7 天内")
            case .later: return String(localized: "以后")
            case .nodate: return String(localized: "无日期")
            }
        }
    }

    /// 未完成的待办放进哪一组；还没到开始日（🛫）的返回 nil（不显示）
    static func group(_ t: Task, today: String) -> Group? {
        if t.done || t.cancelled { return nil }
        if let s = t.start, s > today, !(t.due.map { $0 <= today } ?? false) { return nil }
        if let d = t.due, d < today { return .overdue }
        if t.due == today || (t.scheduled.map { $0 <= today } ?? false) { return .today }
        guard let due = t.due else { return .nodate }
        if due == addDays(today, 1) { return .tomorrow }
        if due <= addDays(today, 7) { return .week }
        return .later
    }

    /// 排序：到期日早的在前（没有到期日的最后），再按优先级、路径、行号
    static func compare(_ a: Task, _ b: Task) -> Bool {
        if a.due != b.due {
            guard let x = a.due else { return false }
            guard let y = b.due else { return true }
            return x < y
        }
        let pa = priorityRank(a.priority), pb = priorityRank(b.priority)
        if pa != pb { return pa < pb }
        if a.path != b.path { return a.path < b.path }
        return a.line < b.line
    }

    // MARK: 查询块 ```tasks

    struct Query {
        var filters: [(Task) -> Bool] = []
        var limit: Int?
        var sort: [String] = []
        /// 看不懂的行
        var errors: [String] = []
    }

    private static func dateWord(_ w0: String, today: String) -> String? {
        let w = w0.trimmingCharacters(in: .whitespaces).lowercased()
        if w == "today" || w == "今天" { return today }
        if w == "tomorrow" || w == "明天" { return addDays(today, 1) }
        if w == "yesterday" || w == "昨天" { return addDays(today, -1) }
        return matches(#"^\d{4}-\d{2}-\d{2}$"#, w) != nil ? w : nil
    }

    private static func queryField(_ w: String) -> DateField {
        switch w {
        case "scheduled": return .scheduled
        case "starts", "start": return .start
        case "done": return .done
        default: return .due
        }
    }

    /// 解析查询（每行一个条件，全部满足）。和服务器 parseTaskQuery 一致
    static func parseQuery(_ src: String, today: String) -> Query {
        var q = Query()
        for rawLine in src.components(separatedBy: "\n") {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") { continue }
            let l = line.lowercased()
            if l == "not done" { q.filters.append { !$0.done && !$0.cancelled }; continue }
            if l == "done" { q.filters.append { $0.done }; continue }
            if let m = matches(#"^(no|has) (due|scheduled|start) date$"#, l) {
                let f = queryField(m[2] ?? "")
                let want = m[1] == "has"
                q.filters.append { ($0.date(f) != nil) == want }
                continue
            }
            if let m = matches(#"^(due|scheduled|starts|start) (this|next) week$"#, l) {
                let f = queryField(m[1] ?? "")
                let mon = addDays(today, -((weekday(today) + 6) % 7) + (m[2] == "next" ? 7 : 0))
                let sun = addDays(mon, 6)
                q.filters.append { t in guard let v = t.date(f) else { return false }; return v >= mon && v <= sun }
                continue
            }
            if let m = matches(#"^(due|scheduled|starts|start|done)(?: (on or before|on or after|before|after|on|in))? (.+)$"#, l),
               let d = dateWord(m[3] ?? "", today: today) {
                let f = queryField(m[1] ?? "")
                let op = m[2] ?? "on"
                q.filters.append { t in
                    guard let v = t.date(f) else { return false }
                    switch op {
                    case "before": return v < d
                    case "after": return v > d
                    case "on or before": return v <= d
                    case "on or after": return v >= d
                    default: return v == d
                    }
                }
                continue
            }
            if let m = matches(#"^path (includes|does not include) (.+)$"#, l) {
                let s = (m[2] ?? "").trimmingCharacters(in: .whitespaces), not = m[1] != "includes"
                q.filters.append { $0.path.lowercased().contains(s) != not }
                continue
            }
            if let m = matches(#"^(?:tag|tags) (?:includes?|include) #?(.+)$"#, l) {
                let s = (m[1] ?? "").trimmingCharacters(in: .whitespaces)
                q.filters.append { $0.tags.contains { x in x.lowercased() == s || x.lowercased().hasPrefix(s + "/") } }
                continue
            }
            if let m = matches(#"^description (includes|does not include) (.+)$"#, l) {
                let s = (m[2] ?? "").trimmingCharacters(in: .whitespaces), not = m[1] != "includes"
                q.filters.append { $0.text.lowercased().contains(s) != not }
                continue
            }
            if let m = matches(#"^priority is (above |below )?(highest|high|medium|none|low|lowest)$"#, l) {
                let want = priorityRank(Priority(rawValue: m[2] ?? ""))
                let op = m[1]?.trimmingCharacters(in: .whitespaces)
                q.filters.append { t in
                    let r = priorityRank(t.priority)
                    return op == "above" ? r < want : op == "below" ? r > want : r == want
                }
                continue
            }
            if let m = matches(#"^limit(?: to)? (\d+)(?: tasks?)?$"#, l) { q.limit = Int(m[1] ?? ""); continue }
            if let m = matches(#"^sort by (due|priority|path|scheduled|start)$"#, l) { q.sort.append(m[1] ?? "due"); continue }
            if matches(#"^(group by|hide|show|short mode|explain)\b"#, l) != nil { continue } // Obsidian 的显示选项：忽略
            q.errors.append(line)
        }
        return q
    }

    static func runQuery(_ tasks: [Task], _ src: String, today: String) -> (tasks: [Task], total: Int, errors: [String]) {
        let q = parseQuery(src, today: today)
        let keys = q.sort.isEmpty ? ["due", "priority", "path"] : q.sort
        func cmp(_ a: Task, _ b: Task) -> Int {
            for k in keys {
                var c = 0
                if k == "priority" { c = priorityRank(a.priority) - priorityRank(b.priority) }
                else if k == "path" { c = a.path < b.path ? -1 : a.path > b.path ? 1 : 0 }
                else {
                    let f: DateField = k == "start" ? .start : k == "scheduled" ? .scheduled : .due
                    let va = a.date(f), vb = b.date(f)
                    if va == vb { c = 0 }
                    else if let va, let vb { c = va < vb ? -1 : 1 }
                    else { c = va == nil ? 1 : -1 }
                }
                if c != 0 { return c }
            }
            return a.path == b.path ? a.line - b.line : a.path < b.path ? -1 : 1
        }
        let out = tasks.filter { t in q.filters.allSatisfy { $0(t) } }.sorted { cmp($0, $1) < 0 }
        let total = out.count
        return (q.limit.map { Array(out.prefix($0)) } ?? out, total, q.errors)
    }

    // MARK: 输入「@明天」时的补全

    struct Suggestion: Equatable {
        /// 列表里显示的文字，例如「明天」
        var label: String
        /// 右边的说明，例如「📅 12月6日 周日」
        var detail: String
        /// 替换「@…」的内容，例如「📅 2026-12-06」
        var insert: String
    }

    /// 显示用：按系统语言格式化（中文是「12月10日 周四」），不是今年的带上年份
    static func shortDate(_ d: String, today: String? = nil) -> String {
        guard let date = localDate(d) else { return d }
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate(today.map { d.prefix(4) != $0.prefix(4) } == true ? "yMMMdEEE" : "MMMdEEE")
        return f.string(from: date)
    }

    /// 今天 / 明天 / 昨天 / 12月10日 周四
    static func relDate(_ d: String, today: String) -> String {
        if d == today { return String(localized: "今天") }
        if d == addDays(today, 1) { return String(localized: "明天") }
        if d == addDays(today, -1) { return String(localized: "昨天") }
        return shortDate(d, today: today)
    }

    /// 「明天」「周五」「下周一」「3天后」「12-20」「2026-12-20」→ 日期；看不懂返回 nil
    /// 快速添加：一句话里写了具体的钟点（「下午 3 点」「15:30」「3pm」「十点半」）就当日程，没写的当待办。
    /// 和网页 server/src/notes/todo.ts 的 hasClockTime 同一条规则
    private static let clockPattern = try! NSRegularExpression(
        pattern: #"(^|[^\d])\d{1,2}\s*[:：]\s*\d{2}(?!\d)|\d{1,2}\s*(点|點|时|時)|[一二两三四五六七八九十]{1,3}\s*(点|點)|\d{1,2}\s*(am|pm|a\.m\.|p\.m\.)(?![a-z])|\b(noon|midnight)\b|(中午|正午)"#,
        options: [.caseInsensitive])
    static func hasClockTime(_ text: String) -> Bool {
        clockPattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    /// 句子里自然写的日期（「最晚后天给客户发邮件」「周五前交报价」「12月20号」「next friday」）→ 到期日；
    /// 只认不容易误会的写法，取第一个，不改原文。和网页 server/src/notes/todo.ts 的 dueInText 同一条规则
    private static let dueWordPattern = try! NSRegularExpression(
        pattern: #"(大后天|后天|明天|明早|今天|下个?月|(?:下)?(?:周|星期|礼拜)[一二三四五六日天末]|下周|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|\b(?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\bnext\s+(?:week|month)\b|\btomorrow\b|\btoday\b)"#,
        options: [.caseInsensitive])
    /// 规则认不出日期、但像是写了时间（「月底前」「两周内」）：云端模式下服务器会问模型。和 todo.ts 的 looksTimed 同一条规则
    private static let timeHintPattern = try! NSRegularExpression(
        pattern: #"[前内底末初旬]|月|周|星期|礼拜|节|元旦|季度|\b(by|before|within|end of|next|this|in \d|weeks?|months?|days?|eow|eom|q[1-4])\b"#,
        options: [.caseInsensitive])
    static func looksTimed(_ text: String) -> Bool {
        timeHintPattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    static func dueInText(_ text: String, today: String) -> String? {
        guard let m = dueWordPattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let r = Range(m.range(at: 1), in: text) else { return nil }
        var w = text[r].filter { !$0.isWhitespace }
        if w.hasSuffix("号") { w = String(w.dropLast()) + "日" }
        if w == "明早" { w = "明天" }
        if w.hasSuffix("末") { w = String(w.dropLast()) + "六" }
        return dateFromWord(String(w), today: today)
    }

    static func dateFromWord(_ w: String, today: String) -> String? {
        let s = w.lowercased().filter { !$0.isWhitespace }
        if s.isEmpty { return nil }
        let fixed: [String: Int] = ["今天": 0, "today": 0, "明天": 1, "tomorrow": 1, "后天": 2, "dayaftertomorrow": 2, "大后天": 3, "昨天": -1, "yesterday": -1]
        if let n = fixed[s] { return addDays(today, n) }
        let wd = weekday(today)
        // 英文：mon / monday / next mon / next monday / next week / next month / in 3 days / 2 weeks
        if let e = matches(#"^(next)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*$"#, s), let abbr = e[2],
           let target = enDays.firstIndex(where: { $0.hasPrefix(abbr) }),
           enDays[target].hasPrefix(s.hasPrefix("next") ? String(s.dropFirst(4)) : s) {
            if e[1] != nil { return addDays(addDays(today, 7 - ((wd + 6) % 7)), (target + 6) % 7) }
            return addDays(today, (target - wd + 7) % 7)
        }
        if s == "nextweek" { return addDays(today, 7 - ((wd + 6) % 7)) }
        if s == "nextmonth" { return nextDate(Recurrence(unit: .month, interval: 1, whenDone: false), from: today) }
        if let e = matches(#"^(?:in)?(\d{1,3})(days?|weeks?|months?)(?:later)?$"#, s), let n = Int(e[1] ?? ""), let unit = e[2] {
            if unit.hasPrefix("week") { return addDays(today, 7 * n) }
            if unit.hasPrefix("month") { return nextDate(Recurrence(unit: .month, interval: n, whenDone: false), from: today) }
            return addDays(today, n)
        }
        if let m = matches(#"^(下)?(?:周|星期|礼拜)([一二三四五六日天])$"#, s), let c = m[2]?.first, let target = zhDays[c] {
            if m[1] != nil {
                let mon = addDays(today, 7 - ((wd + 6) % 7)) // 下周一
                return addDays(mon, (target + 6) % 7)
            }
            return addDays(today, (target - wd + 7) % 7)
        }
        if s == "下周" { return addDays(today, 7 - ((wd + 6) % 7)) }
        if s == "下个月" || s == "下月" { return nextDate(Recurrence(unit: .month, interval: 1, whenDone: false), from: today) }
        if let m = matches(#"^(\d{1,3})(天|日|d|周|w|个月)后?$"#, s), let n = Int(m[1] ?? "") {
            if m[2] == "周" || m[2] == "w" { return addDays(today, 7 * n) }
            if m[2] == "个月" { return nextDate(Recurrence(unit: .month, interval: n, whenDone: false), from: today) }
            return addDays(today, n)
        }
        func valid(_ y: Int, _ mo: Int, _ d: Int) -> Bool { mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(y, mo - 1) }
        if let m = matches(#"^(\d{4})-(\d{1,2})-(\d{1,2})$"#, s), let y = Int(m[1] ?? ""), let mo = Int(m[2] ?? ""), let d = Int(m[3] ?? "") {
            return valid(y, mo, d) ? "\(m[1]!)-\(pad(mo))-\(pad(d))" : nil
        }
        if let m = matches(#"^(\d{1,2})(?:-|/|月)(\d{1,2})日?$"#, s), let mo = Int(m[1] ?? ""), let d = Int(m[2] ?? "") {
            var y = Int(today.prefix(4)) ?? 1970
            guard valid(y, mo, d) else { return nil }
            var out = "\(y)-\(pad(mo))-\(pad(d))"
            if out < today { // 已经过了：明年
                y += 1
                guard valid(y, mo, d) else { return nil }
                out = "\(y)-\(pad(mo))-\(pad(d))"
            }
            return out
        }
        return nil
    }

    private static let extra: [(keys: [String], label: String, insert: String)] = [
        (["高", "高优先级", "high", "优先级"], "高优先级", "⏫"),
        (["最高", "最高优先级", "紧急", "highest"], "最高优先级", "🔺"),
        (["中", "中优先级", "medium"], "中优先级", "🔼"),
        (["低", "低优先级", "low"], "低优先级", "🔽"),
        (["每天", "重复", "daily"], "每天重复", "🔁 every day"),
        (["每周", "重复", "weekly"], "每周重复", "🔁 every week"),
        (["工作日", "重复"], "工作日重复", "🔁 every weekday"),
        (["每月", "重复", "monthly"], "每月重复", "🔁 every month"),
        (["每年", "重复", "yearly"], "每年重复", "🔁 every year"),
    ]
    /// 日期关键字、补全项的显示文字（关键字本身是语法，不翻译）
    static func displayWord(_ w: String) -> String {
        switch w {
        case "今天": return String(localized: "今天")
        case "明天": return String(localized: "明天")
        case "后天": return String(localized: "后天")
        case "昨天": return String(localized: "昨天")
        case "周一": return String(localized: "周一")
        case "周二": return String(localized: "周二")
        case "周三": return String(localized: "周三")
        case "周四": return String(localized: "周四")
        case "周五": return String(localized: "周五")
        case "周六": return String(localized: "周六")
        case "周日": return String(localized: "周日")
        case "下周一": return String(localized: "下周一")
        case "下周五": return String(localized: "下周五")
        case "下周": return String(localized: "下周")
        case "下个月": return String(localized: "下个月")
        case "高优先级": return String(localized: "高优先级")
        case "最高优先级": return String(localized: "最高优先级")
        case "中优先级": return String(localized: "中优先级")
        case "低优先级": return String(localized: "低优先级")
        case "每天重复": return String(localized: "每天重复")
        case "每周重复": return String(localized: "每周重复")
        case "工作日重复": return String(localized: "工作日重复")
        case "每月重复": return String(localized: "每月重复")
        case "每年重复": return String(localized: "每年重复")
        default: return w
        }
    }
    private static let dateWords = ["今天", "明天", "后天", "周一", "周二", "周三", "周四", "周五", "周六", "周日", "下周一", "下周五", "下周", "下个月"]

    /// 英文的「@」补全（标签就是要输入的词；解析两种语言都认）。和服务器 todo.ts 的 EXTRA_EN / DATE_WORDS_EN 一致
    private static let extraEn: [(keys: [String], label: String, insert: String)] = [
        (["high", "priority"], "high priority", "⏫"),
        (["highest", "urgent"], "highest priority", "🔺"),
        (["medium"], "medium priority", "🔼"),
        (["low"], "low priority", "🔽"),
        (["daily", "every", "repeat"], "every day", "🔁 every day"),
        (["weekly", "every", "repeat"], "every week", "🔁 every week"),
        (["weekday", "every", "repeat"], "every weekday", "🔁 every weekday"),
        (["monthly", "every", "repeat"], "every month", "🔁 every month"),
        (["yearly", "every", "repeat"], "every year", "🔁 every year"),
    ]
    private static let dateWordsEn = ["today", "tomorrow", "mon", "tue", "wed", "thu", "fri", "sat", "sun", "next mon", "next fri", "next week", "next month"]
    private static let monthEn = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    private static let weekEn = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

    /// 英文的短日期：「Sat, Dec 6」，不是今年的加年份「Sat, Dec 6, 2027」
    static func shortDateEn(_ d: String, today: String? = nil) -> String {
        let y = String(d.prefix(4))
        let mo = Int(String(d.dropFirst(5).prefix(2))) ?? 1
        let day = Int(String(d.dropFirst(8).prefix(2))) ?? 1
        var out = "\(weekEn[weekday(d)]), \(monthEn[max(0, min(11, mo - 1))]) \(day)"
        if let today, String(today.prefix(4)) != y { out += ", \(y)" }
        return out
    }

    /// 「@」后面输入的内容 → 补全列表（到期日、「计划…」「开始…」、优先级、重复）。
    /// lang = en 时给英文的词（today、next mon、scheduled tomorrow、high priority、every week…）
    static func suggestions(_ query: String, today: String, lang: NoteLang = .zh) -> [Suggestion] {
        if lang == .en { return suggestionsEn(query, today: today) }
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        var out: [Suggestion] = []
        func add(_ word: String, _ field: DateField, _ d: String) {
            let w = displayWord(word)
            let label = field == .scheduled ? String(localized: "计划\(w)") : field == .start ? String(localized: "开始\(w)") : w
            let insert = "\(fieldSign[field]!) \(d)"
            if !out.contains(where: { $0.insert == insert }) {
                out.append(Suggestion(label: label, detail: "\(fieldSign[field]!) \(shortDate(d, today: today))", insert: insert))
            }
        }
        let prefix = ["计划", "开始", "到期"].first { q.hasPrefix($0) }
        let field: DateField = prefix == "计划" ? .scheduled : prefix == "开始" ? .start : .due
        let word = prefix.map { String(q.dropFirst($0.count)) } ?? q
        if let exact = dateFromWord(word, today: today) { add(word, field, exact) }
        for w in dateWords {
            if !word.isEmpty && !w.hasPrefix(word) { continue }
            if word.isEmpty && !["今天", "明天", "后天", "下周一"].contains(w) { continue }
            if let d = dateFromWord(w, today: today) { add(w, field, d) }
        }
        if prefix == nil {
            for e in extra {
                let ok = q.isEmpty ? ["高优先级", "每周重复"].contains(e.label) : e.keys.contains { $0.hasPrefix(q) }
                if ok { out.append(Suggestion(label: displayWord(e.label), detail: e.insert, insert: e.insert)) }
            }
        }
        return Array(out.prefix(12))
    }

    private static func suggestionsEn(_ query: String, today: String) -> [Suggestion] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased().replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        var out: [Suggestion] = []
        func add(_ label: String, _ field: DateField, _ d: String) {
            let insert = "\(fieldSign[field]!) \(d)"
            if !out.contains(where: { $0.insert == insert }) {
                out.append(Suggestion(label: label, detail: "\(fieldSign[field]!) \(shortDateEn(d, today: today))", insert: insert))
            }
        }
        let prefix = ["scheduled", "start", "due"].first { q.hasPrefix($0) }
        let field: DateField = prefix == "scheduled" ? .scheduled : prefix == "start" ? .start : .due
        let word = prefix.map { String(q.dropFirst($0.count)).trimmingCharacters(in: .whitespaces) } ?? q
        func label(_ w: String) -> String {
            if let p = prefix, p != "due" { return "\(p) \(w)" }
            return w
        }
        if !word.isEmpty, let exact = dateFromWord(word, today: today) { add(label(word), field, exact) }
        for w in dateWordsEn {
            if !word.isEmpty && !w.hasPrefix(word) { continue }
            if word.isEmpty && !["today", "tomorrow", "next mon"].contains(w) { continue }
            if let d = dateFromWord(w, today: today) { add(label(w), field, d) }
        }
        if prefix == nil {
            for e in extraEn {
                let ok = q.isEmpty ? ["high priority", "every week"].contains(e.label) : (e.keys.contains { $0.hasPrefix(q) } || e.label.hasPrefix(q))
                if ok { out.append(Suggestion(label: e.label, detail: e.insert, insert: e.insert)) }
            }
        }
        return Array(out.prefix(12))
    }
}
