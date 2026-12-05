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
            f.locale = Locale(identifier: "zh_CN")
            let sameYear = Calendar.current.component(.year, from: at) == Calendar.current.component(.year, from: Date())
            f.dateFormat = sameYear ? "M月d日 HH:mm" : "yyyy年M月d日 HH:mm"
            return "一次 " + f.string(from: at)
        case .daily(let time, let weekdays):
            let days = Set(weekdays ?? [])
            if days.isEmpty || days.count == 7 { return "每天 \(time)" }
            if days == [1, 2, 3, 4, 5] { return "每个工作日 \(time)" }
            if days == [6, 7] { return "每个周末 \(time)" }
            let names = days.sorted().compactMap { TaskSchedule.weekdayName($0) }
            return "每周" + names.joined(separator: "、") + " \(time)"
        case .monthly(let day, let time):
            return "每月 \(day) 日 \(time)"
        case .interval(let minutes):
            return "每 " + TaskSchedule.durationText(minutes: minutes)
        }
    }

    static func weekdayName(_ d: Int) -> String? {
        let names = ["一", "二", "三", "四", "五", "六", "日"]
        guard (1...7).contains(d) else { return nil }
        return names[d - 1]
    }

    static func durationText(minutes: Int) -> String {
        if minutes % 1440 == 0 { return "\(minutes / 1440) 天" }
        if minutes % 60 == 0 { return "\(minutes / 60) 小时" }
        if minutes > 60 { return "\(minutes / 60) 小时 \(minutes % 60) 分钟" }
        return "\(minutes) 分钟"
    }
}

struct ScheduledTask: Decodable, Identifiable, Hashable {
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
        case "ok"?: return "成功"
        case "error"?: return "出错"
        case "skipped"?: return "已跳过（上次还没跑完）"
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
        case "running"?: return "进行中"
        case "ok"?: return "完成"
        case "error"?: return "出错"
        case "cancelled"?: return "已停止"
        case "max_steps"?: return "达到最大步数"
        case "refused"?: return "模型拒答"
        case let s?: return s
        case nil: return "未知"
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
            if ok { return "成功" }
            switch status { case 504: return "超时"; case 499: return "已取消"; case 0: return "启动失败"; default: return "出错" }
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
            return "tokens 入 \(StatFormat.count(inputTokens)) · 出 \(StatFormat.count(outputTokens))"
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
        case "llm": return "模型"
        case "embedding": return "向量"
        case "rerank": return "重排"
        case "speech": return "语音"
        case "search": return "搜索"
        case "extract": return "网页提取"
        case "maps": return "地图"
        case "mcp": return "MCP"
        case "custom": return "自定义工具"
        case "http": return "HTTP 请求"
        case "push": return "推送"
        case "auth": return "登录"
        case "sandbox": return "代码沙盒"
        default: return "其他"
        }
    }
}

// MARK: - 显示格式

enum StatFormat {
    /// 毫秒 → 「820 毫秒」「1.2 秒」「2 分 5 秒」
    static func ms(_ v: Double?) -> String {
        guard let v, v.isFinite else { return "—" }
        if v < 1000 { return "\(Int(v.rounded())) 毫秒" }
        let s = v / 1000
        if s < 60 { return String(format: "%.1f 秒", s) }
        let total = Int(s.rounded())
        if total >= 3600 { return "\(total / 3600) 小时 \((total % 3600) / 60) 分" }
        return "\(total / 60) 分 \(total % 60) 秒"
    }

    /// 12345 → 「1.2 万」，999 → 「999」
    static func count(_ v: Double?) -> String {
        guard let v, v.isFinite else { return "—" }
        if v >= 100_000_000 { return String(format: "%.1f 亿", v / 100_000_000) }
        if v >= 10_000 { return String(format: "%.1f 万", v / 10_000) }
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

    func deleteTask(_ id: String) async throws {
        try await requireAPI().perform("DELETE", "/tasks/" + CloudAPI.segment(id))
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
