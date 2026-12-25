import Foundation

// 待办：Obsidian Tasks 的写法。
//
//   - [ ] 交报价单 ⏫ 🔁 every week 🛫 2026-12-01 ⏳ 2026-12-08 📅 2026-12-10 ➕ 2026-11-30 ✅ 2026-12-09 ^abc
//
// 📅 到期  ⏳ 计划在哪天做  🛫 开始  ✅ 完成  ➕ 创建  ❌ 取消；优先级 🔺 最高 ⏫ 高 🔼 中 🔽 低 ⏬ 最低；🔁 重复
// 日期都是「YYYY-MM-DD」字符串，可以直接按字符串比较大小。
//
// 规则只有一份：服务器的 server/src/notes/todo.ts。解析、勾选、重复、查询、日期词这些都由 JSCore 运行那份代码
//（方法登记在 server/core/methods.ts 的 todo.*），这里只有数据结构、和本机有关的东西（今天是哪天、界面文字），
// 以及界面刷新时对每条待办都要算的两个小函数（分组、排序：每次都过一遍 JSON 太慢，留在这里，
// 用 server/test/fixtures/note-todo.json 和服务器对照）。

enum NoteTodo {
    enum DateField: String, CaseIterable, Codable { case due, scheduled, start, done, created, cancelled }
    enum Priority: String, CaseIterable, Codable { case highest, high, medium, low, lowest }

    /// 和 todo.ts 的 NoteTask 字段一样（path 是汇总时加的）
    struct Task: Equatable, Identifiable, Codable {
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

        enum CodingKeys: String, CodingKey {
            case line, raw, indent, status, done, cancelled, text, due, scheduled, start, doneDate, created, cancelledDate, priority, recurrence, blockId, tags, path
        }

        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            line = try c.decode(Int.self, forKey: .line)
            raw = try c.decode(String.self, forKey: .raw)
            indent = try c.decode(String.self, forKey: .indent)
            status = try c.decode(String.self, forKey: .status)
            done = try c.decode(Bool.self, forKey: .done)
            cancelled = try c.decode(Bool.self, forKey: .cancelled)
            text = try c.decode(String.self, forKey: .text)
            due = try c.decodeIfPresent(String.self, forKey: .due)
            scheduled = try c.decodeIfPresent(String.self, forKey: .scheduled)
            start = try c.decodeIfPresent(String.self, forKey: .start)
            doneDate = try c.decodeIfPresent(String.self, forKey: .doneDate)
            created = try c.decodeIfPresent(String.self, forKey: .created)
            cancelledDate = try c.decodeIfPresent(String.self, forKey: .cancelledDate)
            priority = try c.decodeIfPresent(Priority.self, forKey: .priority)
            recurrence = try c.decodeIfPresent(String.self, forKey: .recurrence)
            blockId = try c.decodeIfPresent(String.self, forKey: .blockId)
            tags = try c.decodeIfPresent([String].self, forKey: .tags) ?? []
            path = try c.decodeIfPresent(String.self, forKey: .path) ?? ""
        }

        /// 没有的日期等写成 null（todo.ts 里这些字段是「string | null」，不是可省略的）
        func encode(to encoder: any Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(line, forKey: .line)
            try c.encode(raw, forKey: .raw)
            try c.encode(indent, forKey: .indent)
            try c.encode(status, forKey: .status)
            try c.encode(done, forKey: .done)
            try c.encode(cancelled, forKey: .cancelled)
            try c.encode(text, forKey: .text)
            try c.encode(due, forKey: .due)
            try c.encode(scheduled, forKey: .scheduled)
            try c.encode(start, forKey: .start)
            try c.encode(doneDate, forKey: .doneDate)
            try c.encode(created, forKey: .created)
            try c.encode(cancelledDate, forKey: .cancelledDate)
            try c.encode(priority, forKey: .priority)
            try c.encode(recurrence, forKey: .recurrence)
            try c.encode(blockId, forKey: .blockId)
            try c.encode(tags, forKey: .tags)
            try c.encode(path, forKey: .path)
        }
    }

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

    // MARK: 解析和修改（todo.ts）

    static func mailTarget(_ text: String, in path: String) -> String? {
        JSCore.call("todo.mailTarget", path, text)
    }

    /// 解析一行；不是待办返回 nil
    static func parseLine(_ raw: String, line: Int = 0) -> Task? {
        JSCore.call("todo.parseLine", raw, line)
    }

    /// 笔记里的全部待办（跳过开头的属性和代码块）
    static func parse(_ md: String) -> [Task] {
        JSCore.call("todo.parse", md) ?? []
    }

    /// 汇总页里列出的待办：只有方括号、没写内容的不算
    static func listed(_ md: String) -> [Task] {
        JSCore.call("todo.listed", md) ?? []
    }

    /// A normal checkbox edit leaves every other line intact. A recurrence
    /// inserts a new line, so rebuild the list with the shared parser instead.
    static func afterToggle(_ cached: [Task], task: Task, line: Int, change: (text: String, inserted: Int)) -> [Task]? {
        guard change.inserted == 0, line == task.line,
              let index = cached.firstIndex(where: { $0.line == line && $0.raw == task.raw }) else { return nil }
        let lines = change.text.components(separatedBy: "\n")
        guard lines.indices.contains(line) else { return nil }
        let raw = lines[line].trimmingCharacters(in: .newlines)
        guard var replacement = parseLine(raw, line: line), !replacement.text.isEmpty else { return nil }
        replacement.path = task.path
        var result = cached
        result[index] = replacement
        return result
    }

    /// 设置或去掉一个日期（value 为 nil 去掉）。新加的放在行尾（块 ID 之前）
    static func setDate(_ raw: String, _ field: DateField, _ value: String?) -> String {
        JSCore.call("todo.setDate", raw, field, value) ?? raw
    }

    static func setPriority(_ raw: String, _ p: Priority?) -> String {
        JSCore.call("todo.setPriority", raw, p) ?? raw
    }

    private struct Toggled: Decodable { var text: String; var inserted: Int }

    /// 勾选 / 取消勾选第 line 行的待办。完成时加 ✅ 今天；有 🔁 的在上面一行生成下一次（和 Obsidian Tasks 默认一致）。
    /// 返回新全文和插入了几行（插入了下一次时为 1）；那一行不是待办返回 nil
    static func toggle(_ md: String, line: Int, today: String) -> (text: String, inserted: Int)? {
        let r: Toggled? = JSCore.call("todo.toggle", md, line, today)
        return r.map { ($0.text, $0.inserted) }
    }

    /// 把第 line 行待办的某个日期改掉
    static func setDateInNote(_ md: String, line: Int, _ field: DateField, _ value: String?) -> String? {
        JSCore.call("todo.setDateInNote", md, line, field, value)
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


    // MARK: 重复（todo.ts）

    struct Recurrence: Equatable, Codable {
        enum Unit: String, Codable { case day, week, month, year }
        var unit: Unit
        var interval: Int
        /// 每周的哪几天（0 = 周日）
        var weekdays: [Int]?
        /// 每月的几号；-1 = 最后一天
        var monthDay: Int?
        var whenDone: Bool

        enum CodingKeys: String, CodingKey { case unit, interval, weekdays, monthDay, whenDone }

        func encode(to encoder: any Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(unit, forKey: .unit)
            try c.encode(interval, forKey: .interval)
            try c.encode(weekdays, forKey: .weekdays)
            try c.encode(monthDay, forKey: .monthDay)
            try c.encode(whenDone, forKey: .whenDone)
        }
    }

    static func parseRecurrence(_ src: String) -> Recurrence? {
        JSCore.call("todo.parseRecurrence", src)
    }

    /// 按规则从 from 算下一次的日期（严格晚于 from）
    static func nextDate(_ r: Recurrence, from: String) -> String {
        JSCore.call("todo.nextDate", r, from) ?? from
    }

    /// 下一次的那一行：状态清空，去掉 ✅ ❌，日期按规则顺延（各日期之间的间隔不变）；规则看不懂返回 nil
    static func nextOccurrence(_ t: Task, today: String) -> String? {
        JSCore.call("todo.nextOccurrence", t, today)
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

    private struct QueryResult: Decodable { var order: [Int]; var total: Int; var errors: [String] }

    /// 运行查询块（每行一个条件，全部满足；写法见 todo.ts 的 parseTaskQuery）
    static func runQuery(_ tasks: [Task], _ src: String, today: String) -> (tasks: [Task], total: Int, errors: [String]) {
        guard let r: QueryResult = JSCore.call("todo.runQuery", tasks, src, today) else { return ([], 0, []) }
        return (r.order.compactMap { tasks.indices.contains($0) ? tasks[$0] : nil }, r.total, r.errors)
    }

    // MARK: 输入「@明天」时的补全

    struct Suggestion: Equatable, Codable {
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

    /// 快速添加：一句话里写了具体的钟点（「下午 3 点」「15:30」「3pm」「十点半」）就当日程，没写的当待办
    static func hasClockTime(_ text: String) -> Bool {
        JSCore.call("todo.hasClockTime", text) ?? false
    }

    /// 规则认不出日期、但像是写了时间（「月底前」「两周内」）：云端模式下服务器会问模型
    static func looksTimed(_ text: String) -> Bool {
        JSCore.call("todo.looksTimed", text) ?? false
    }

    /// 句子里自然写的日期（「最晚后天给客户发邮件」「周五前交报价」「12月20号」「next friday」）→ 到期日；
    /// 只认不容易误会的写法，取第一个，不改原文
    static func dueInText(_ text: String, today: String) -> String? {
        JSCore.call("todo.dueInText", text, today)
    }

    /// 「明天」「周五」「下周一」「3天后」「12-20」「2026-12-20」→ 日期；看不懂返回 nil
    static func dateFromWord(_ w: String, today: String) -> String? {
        JSCore.call("todo.dateFromWord", w, today)
    }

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

    /// 「@」后面输入的内容 → 补全列表（到期日、「计划…」「开始…」、优先级、重复）。
    /// lang = en 时给英文的词（today、next mon、scheduled tomorrow、high priority、every week…）
    static func suggestions(_ query: String, today: String, lang: NoteLang = .zh) -> [Suggestion] {
        JSCore.call("todo.suggestions", query, today, lang.rawValue) ?? []
    }
}
