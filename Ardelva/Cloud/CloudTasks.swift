import Foundation

// 云端第二版：定时任务、运行记录与统计的数据结构和接口（见 server/PROTOCOL.md「第二版新增」）。
// 服务端可能省略或给 null 的字段都用可选类型；数字统一按 Double 解码（平均值可能带小数）。

// MARK: - 定时任务

enum TaskSchedule: Codable, Hashable {
    /// 只运行一次
    case once(at: Date)
    /// 每天（weekdays 为 nil）或每周几（1=周一 … 7=周日）的某个时间，time 形如 "08:00"
    case daily(time: String, weekdays: [Int]?)
    /// 每月几号（当月没有这一天时用最后一天）
    case monthly(day: Int, time: String)
    /// 每隔多少分钟（最少 30）
    case interval(minutes: Int)

    private enum CodingKeys: String, CodingKey { case type, at, time, weekdays, day, minutes }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "once":
            let ms = try c.decode(Double.self, forKey: .at)
            self = .once(at: Date(timeIntervalSince1970: ms / 1000))
        case "monthly":
            let day = try c.decodeIfPresent(Double.self, forKey: .day) ?? 1
            self = .monthly(day: Int(day), time: try c.decodeIfPresent(String.self, forKey: .time) ?? "09:00")
        case "interval":
            let m = try c.decodeIfPresent(Double.self, forKey: .minutes) ?? 60
            self = .interval(minutes: Int(m))
        default:
            let w = try c.decodeIfPresent([Double].self, forKey: .weekdays)
            self = .daily(time: try c.decodeIfPresent(String.self, forKey: .time) ?? "08:00",
                          weekdays: w.map { $0.map { Int($0) } })
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .once(let at):
            try c.encode("once", forKey: .type)
            try c.encode(Int64((at.timeIntervalSince1970 * 1000).rounded()), forKey: .at)
        case .daily(let time, let weekdays):
            try c.encode("daily", forKey: .type)
            try c.encode(time, forKey: .time)
            if let weekdays { try c.encode(weekdays, forKey: .weekdays) } else { try c.encodeNil(forKey: .weekdays) }
        case .monthly(let day, let time):
            try c.encode("monthly", forKey: .type)
            try c.encode(day, forKey: .day)
            try c.encode(time, forKey: .time)
        case .interval(let minutes):
            try c.encode("interval", forKey: .type)
            try c.encode(minutes, forKey: .minutes)
        }
    }

    /// 例如「每个工作日 08:00」「每月 1 日 09:30」「每 2 小时」「一次 12月5日 10:00」
    var description: String {
        switch self {
        case .once(let at):
            let f = DateFormatter()
            let sameYear = Calendar.current.component(.year, from: at) == Calendar.current.component(.year, from: Date())
            f.setLocalizedDateFormatFromTemplate(sameYear ? "MMMdHHmm" : "yyyyMMMdHHmm")
            let when = f.string(from: at)
            return String(localized: "一次 \(when)")
        case .daily(let time, let weekdays):
            let days = Set(weekdays ?? [])
            if days.isEmpty || days.count == 7 { return String(localized: "每天 \(time)") }
            if days == [1, 2, 3, 4, 5] { return String(localized: "每个工作日 \(time)") }
            if days == [6, 7] { return String(localized: "每个周末 \(time)") }
            let names = days.sorted().compactMap { TaskSchedule.weekdayName($0) }
            let list = names.joined(separator: String(localized: "、"))
            return String(localized: "每周\(list) \(time)")
        case .monthly(let day, let time):
            return String(localized: "每月 \(day) 日 \(time)")
        case .interval(let minutes):
            return TaskSchedule.everyText(minutes: minutes)
        }
    }

    /// 界面语言的日历（周几的名字跟着 App 的语言，而不是系统地区）
    private static var uiCalendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.locale = Locale(identifier: Bundle.main.preferredLocalizations.first ?? "zh-Hans")
        return c
    }

    /// 1=周一 … 7=周日 →「周一」/ "Mon"
    static func weekdayName(_ d: Int) -> String? {
        guard (1...7).contains(d) else { return nil }
        let symbols = uiCalendar.shortStandaloneWeekdaySymbols   // 从周日开始
        guard symbols.count == 7 else { return nil }
        return symbols[d % 7]
    }

    /// 1=周一 … 7=周日 →「一」/ "M"（选择按钮上用）
    static func weekdayInitial(_ d: Int) -> String? {
        guard (1...7).contains(d) else { return nil }
        let symbols = uiCalendar.veryShortStandaloneWeekdaySymbols
        guard symbols.count == 7 else { return nil }
        return symbols[d % 7]
    }

    /// 「每 2 小时」「每 1 天」「每 1 小时 30 分钟」
    static func everyText(minutes: Int) -> String {
        if minutes % 1440 == 0 {
            let n = minutes / 1440
            return n == 1 ? String(localized: "每 1 天") : String(localized: "每 \(n) 天")
        }
        if minutes % 60 == 0 {
            let n = minutes / 60
            return n == 1 ? String(localized: "每 1 小时") : String(localized: "每 \(n) 小时")
        }
        if minutes > 60 {
            let h = minutes / 60, m = minutes % 60
            return String(localized: "每 \(h) 小时 \(m) 分钟")
        }
        return String(localized: "每 \(minutes) 分钟")
    }
}

struct ScheduledTask: Decodable, Identifiable, Hashable {
    var revision: Int?
    var id: String
    var title: String
    var prompt: String
    var schedule: TaskSchedule
    var enabled: Bool?
    var notify: Bool?
    var convId: String?
    var createdAt: Date?
    var nextRunAt: Date?
    var lastRunAt: Date?
    /// ok / error / skipped
    var lastStatus: String?

    var isEnabled: Bool { enabled ?? true }
    var conversationID: UUID? { convId.flatMap { UUID(uuidString: $0) } }

    var lastStatusText: String? {
        switch lastStatus {
        case "ok"?: return String(localized: "成功")
        case "error"?: return String(localized: "出错")
        case "skipped"?: return String(localized: "已跳过（上次还没跑完）")
        case let s?: return s
        case nil: return nil
        }
    }
}

/// POST /api/tasks、PATCH /api/tasks/:id 的请求体（PATCH 时没给的字段不改）
struct ScheduledTaskBody: Encodable {
    var title: String?
    var prompt: String?
    var schedule: TaskSchedule?
    var notify: Bool?
    var enabled: Bool?
}

// MARK: - 运行记录

struct RunToolUse: Decodable, Hashable {
    var name: String
    /// 在哪里执行：server / client（JSON 字段名 where）
    var location: String?
    var durationMs: Double?
    var isError: FlexBool?

    private enum CodingKeys: String, CodingKey {
        case name, location = "where", durationMs, isError
    }
}

struct RunStepDetail: Decodable, Hashable {
    var index: Double?
    var startedAt: Date?
    var firstTokenMs: Double?
    var durationMs: Double?
    var inputTokens: Double?
    var outputTokens: Double?
    var cacheReadTokens: Double?
    var stopReason: String?
    var tools: [RunToolUse]?
}

struct RunLog: Decodable, Identifiable, Hashable {
    var id: String
    var convId: String?
    /// user / scheduled
    var trigger: String?
    var model: String?
    var startedAt: Date?
    var endedAt: Date?
    /// running / ok / error / cancelled / max_steps / refused
    var status: String?
    var steps: Double?
    var inputTokens: Double?
    var outputTokens: Double?
    var cacheReadTokens: Double?
    var firstTokenMs: Double?
    var llmMs: Double?
    var toolMs: Double?
    var error: String?
    var stepDetails: [RunStepDetail]?

    var conversationID: UUID? { convId.flatMap { UUID(uuidString: $0) } }

    var durationMs: Double? {
        guard let s = startedAt, let e = endedAt else { return nil }
        return e.timeIntervalSince(s) * 1000
    }

    var statusText: String {
        switch status {
        case "running"?: return String(localized: "进行中")
        case "ok"?: return String(localized: "完成")
        case "error"?: return String(localized: "出错")
        case "cancelled"?: return String(localized: "已停止")
        case "max_steps"?: return String(localized: "达到最大步数")
        case "refused"?: return String(localized: "模型拒答")
        case let s?: return s
        case nil: return String(localized: "未知")
        }
    }

    var statusIcon: String {
        switch status {
        case "running"?: return "hourglass"
        case "ok"?: return "checkmark.circle"
        case "cancelled"?: return "stop.circle"
        case "max_steps"?: return "exclamationmark.circle"
        default: return "xmark.octagon"
        }
    }
}

// MARK: - 统计

struct CloudDayStats: Decodable, Hashable, Identifiable {
    var date: String
    var runs: Double?
    var ok: Double?
    var errors: Double?
    var inputTokens: Double?
    var outputTokens: Double?
    var cacheReadTokens: Double?
    var avgFirstTokenMs: Double?
    var avgDurationMs: Double?

    var id: String { date }
    /// "2026-12-04" → "12/4"
    var shortLabel: String {
        let parts = date.split(separator: "-")
        guard parts.count == 3, let m = Int(parts[1]), let d = Int(parts[2]) else { return date }
        return "\(m)/\(d)"
    }
}

struct CloudTotals: Decodable, Hashable {
    var runs: Double?
    var ok: Double?
    var errors: Double?
    var inputTokens: Double?
    var outputTokens: Double?
    var cacheReadTokens: Double?
    var cacheHitRate: Double?
    var cacheReported: Bool?
    var avgFirstTokenMs: Double?
    var avgDurationMs: Double?
    var toolCalls: Double?
    var toolErrors: Double?
}

struct CloudToolStats: Decodable, Hashable, Identifiable {
    var name: String
    var count: Double?
    var errors: Double?
    var avgMs: Double?
    var id: String { name }
}

struct CloudStats: Decodable {
    var days: [CloudDayStats]?
    var totals: CloudTotals?
    var topTools: [CloudToolStats]?
}

/// 代码沙盒（run_python）的次数和时长（GET /sandbox-stats）
struct CloudSandboxStats: Decodable {
    struct Day: Decodable, Identifiable { var date: String; var runs: Double; var totalMs: Double; var id: String { date } }
    struct Run: Decodable, Identifiable {
        var ts: Double; var durationMs: Double; var prepMs: Double; var cold: Bool?; var ok: Bool; var status: Int; var error: String?
        /// run_python 或 attachment（附件处理）；旧服务器没有
        var purpose: String?
        var id: Double { ts }
        var date: Date { Date(timeIntervalSince1970: ts / 1000) }
        var resultText: String {
            if ok { return String(localized: "成功") }
            switch status {
            case 504: return String(localized: "超时")
            case 499: return String(localized: "已取消")
            case 0: return String(localized: "启动失败")
            default: return String(localized: "出错")
            }
        }
    }
    var runs: Double
    var errors: Double
    var coldStarts: Double
    var totalMs: Double
    var avgMs: Double
    var maxMs: Double
    var avgColdStartMs: Double
    var days: [Day]
    var recent: [Run]
}

/// 外部 API 调用按服务汇总（GET /api-calls/summary）
struct CloudApiServiceStats: Decodable, Hashable, Identifiable {
    var kind: String
    var service: String
    var model: String?
    var note: String?
    var calls: Double?
    var errors: Double?
    var avgMs: Double?
    var p95Ms: Double?
    var avgTtfbMs: Double?
    var bytesIn: Double?
    var bytesOut: Double?
    var inputTokens: Double?
    var outputTokens: Double?
    var cacheReadTokens: Double?
    var lastAt: Double?
    var id: String { [kind, service, model ?? "", note ?? ""].joined(separator: "|") }

    var kindLabel: String { CloudApiCall.kindLabel(kind) }
    var usage: String {
        if (inputTokens ?? 0) > 0 || (outputTokens ?? 0) > 0 {
            let inText = StatFormat.count(inputTokens), outText = StatFormat.count(outputTokens)
            return String(localized: "tokens 入 \(inText) · 出 \(outText)")
        }
        return StatFormat.bytes(bytesIn)
    }
}

/// 一次外部 API 调用（GET /api-calls）
struct CloudApiCall: Decodable, Hashable, Identifiable {
    var ts: Double
    var kind: String
    var service: String
    var model: String?
    var method: String
    var host: String
    var path: String
    var status: Int
    var ok: Bool
    var ttfbMs: Double?
    var durationMs: Double?
    var bytesIn: Double?
    var bytesOut: Double?
    var error: String?
    var inputTokens: Double?
    var outputTokens: Double?
    var cacheReadTokens: Double?
    var note: String?
    var id: String { "\(ts)|\(host)|\(path)|\(method)" }
    var date: Date { Date(timeIntervalSince1970: ts / 1000) }

    static func kindLabel(_ k: String) -> String {
        switch k {
        case "llm": return String(localized: "模型")
        case "embedding": return String(localized: "向量")
        case "rerank": return String(localized: "重排")
        case "speech": return String(localized: "语音")
        case "search": return String(localized: "搜索")
        case "extract": return String(localized: "网页提取")
        case "maps": return String(localized: "地图")
        case "mcp": return "MCP"
        case "custom": return String(localized: "自定义工具")
        case "http": return String(localized: "HTTP 请求")
        case "push": return String(localized: "推送")
        case "auth": return String(localized: "登录")
        case "sandbox": return String(localized: "代码沙盒")
        default: return String(localized: "其他")
        }
    }
}

// MARK: - 显示格式

enum StatFormat {
    /// 毫秒 → 「820 毫秒」「1.2 秒」「2 分 5 秒」
    static func ms(_ v: Double?) -> String {
        guard let v, v.isFinite else { return "—" }
        if v < 1000 {
            let n = Int(v.rounded())
            return String(localized: "\(n) 毫秒")
        }
        let s = v / 1000
        if s < 60 {
            let secText = String(format: "%.1f", s)
            return String(localized: "\(secText) 秒")
        }
        let total = Int(s.rounded())
        if total >= 3600 {
            let h = total / 3600, m = (total % 3600) / 60
            return String(localized: "\(h) 小时 \(m) 分")
        }
        let m = total / 60, sec = total % 60
        return String(localized: "\(m) 分 \(sec) 秒")
    }

    /// 12345 → 「1.2 万」，999 → 「999」
    static func count(_ v: Double?) -> String {
        guard let v, v.isFinite else { return "—" }
        // 中文「1.2万」「3.4亿」，英文 "12K" "340M"（跟着界面语言）
        if v >= 10_000 {
            let locale = Locale(identifier: Bundle.main.preferredLocalizations.first ?? "zh-Hans")
            return v.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)).locale(locale))
        }
        return "\(Int(v.rounded()))"
    }

    /// 0.4567 → 「45.7%」
    static func percent(_ v: Double?) -> String {
        guard let v, v.isFinite else { return "—" }
        return String(format: "%.1f%%", v * 100)
    }

    /// 字节 → 「512 B」「3.4 KB」「1.2 MB」
    static func bytes(_ v: Double?) -> String {
        guard let v, v.isFinite else { return "—" }
        if v < 1024 { return "\(Int(v)) B" }
        if v < 1024 * 1024 { return String(format: "%.1f KB", v / 1024) }
        return String(format: "%.1f MB", v / 1024 / 1024)
    }

    static func ratio(_ part: Double?, _ total: Double?) -> String {
        guard let part, let total, total > 0 else { return "—" }
        return percent(part / total)
    }
}

// MARK: - 接口

extension CloudSession {
    private func requireAPI() throws -> CloudAPI {
        guard let api = self.api else { throw CloudError.notConfigured }
        return api
    }

    func fetchTasks() async throws -> [ScheduledTask] {
        try await requireAPI().request("GET", "/tasks", as: [ScheduledTask].self)
    }

    func createTask(_ body: ScheduledTaskBody) async throws -> ScheduledTask {
        try await requireAPI().request("POST", "/tasks", body: body, as: ScheduledTask.self)
    }

    func updateTask(_ id: String, _ body: ScheduledTaskBody) async throws -> ScheduledTask {
        try await requireAPI().request("PATCH", "/tasks/" + CloudAPI.segment(id), body: body, as: ScheduledTask.self)
    }

    func deleteTask(_ task: ScheduledTask) async throws {
        try await requireAPI().perform("DELETE", "/tasks/" + CloudAPI.segment(task.id) + "?revision=\(task.revision ?? 0)")
    }

    func runTaskNow(_ id: String) async throws {
        try await requireAPI().perform("POST", "/tasks/" + CloudAPI.segment(id) + "/run")
    }

    func fetchStats(days: Int) async throws -> CloudStats {
        try await requireAPI().request("GET", "/stats?days=\(days)", as: CloudStats.self)
    }

    func fetchSandboxStats(days: Int) async throws -> CloudSandboxStats {
        try await requireAPI().request("GET", "/sandbox-stats?days=\(days)", as: CloudSandboxStats.self)
    }

    func fetchApiSummary(days: Int) async throws -> [CloudApiServiceStats] {
        try await requireAPI().request("GET", "/api-calls/summary?days=\(days)", as: [CloudApiServiceStats].self)
    }

    /// 最近的外部 API 调用；service 为空时列全部，errorsOnly 只列出错的
    func fetchApiCalls(kind: String? = nil, service: String? = nil, errorsOnly: Bool = false, limit: Int = 100) async throws -> [CloudApiCall] {
        var q = ["limit=\(limit)"]
        if let kind { q.append("kind=" + CloudAPI.segment(kind)) }
        if let service { q.append("service=" + CloudAPI.segment(service)) }
        if errorsOnly { q.append("errors=1") }
        return try await requireAPI().request("GET", "/api-calls?" + q.joined(separator: "&"), as: [CloudApiCall].self)
    }

    func fetchRuns(limit: Int = 50, convID: UUID? = nil) async throws -> [RunLog] {
        var path = "/runs?limit=\(limit)"
        if let convID { path += "&convId=" + convID.uuidString }
        return try await requireAPI().request("GET", path, as: [RunLog].self)
    }

    func fetchRun(_ id: String) async throws -> RunLog {
        try await requireAPI().request("GET", "/runs/" + CloudAPI.segment(id), as: RunLog.self)
    }

    /// 跳到对话页打开某个对话（定时任务、运行记录）
    func showConversation(_ id: UUID) {
        store.selectedTab = .chats
        store.openConversationID = id
    }
}
