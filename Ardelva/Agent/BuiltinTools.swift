import Foundation
import EventKit
import UIKit
import UserNotifications
import CoreLocation
import MapKit

struct BuiltinToolInfo: Identifiable {
    let id: String
    let title: String
    let detail: String
}

enum BuiltinTools {
    static let catalog: [BuiltinToolInfo] = [
        .init(id: "time", title: String(localized: "日期时间"), detail: String(localized: "获取当前日期、时间和时区")),
        .init(id: "search", title: String(localized: "网页搜索"), detail: String(localized: "用你在设置中配置的搜索 API 查找实时信息")),
        .init(id: "web", title: String(localized: "读取网页"), detail: String(localized: "用你配置的网页提取服务读取正文")),
        .init(id: "files", title: String(localized: "生成文件"), detail: String(localized: "生成 Word、Excel、PPT、PDF 等文件")),
        .init(id: "location", title: String(localized: "位置与地图"), detail: String(localized: "当前位置、附近地点、地址查询、路程时间")),
        .init(id: "http", title: String(localized: "HTTP 请求"), detail: String(localized: "调用任意 HTTP API（非 GET 请求需确认）")),
        .init(id: "calendar", title: String(localized: "日历"), detail: String(localized: "查询和创建日历事件")),
        .init(id: "reminders", title: String(localized: "提醒事项"), detail: String(localized: "查询、创建、完成提醒事项")),
        .init(id: "notify", title: String(localized: "本地通知"), detail: String(localized: "定时推送一条通知")),
        .init(id: "clipboard", title: String(localized: "剪贴板"), detail: String(localized: "读取和写入剪贴板")),
        .init(id: "open_url", title: String(localized: "打开链接/App"), detail: String(localized: "打开网页、地图、电话等（需确认）")),
        .init(id: "memory", title: String(localized: "记忆"), detail: String(localized: "搜索和管理记忆，检索以前的对话和文档")),
    ]

    /// 只在手机上执行的工具（服务器通过 client_call 交给手机，见 CloudClientTools）；其余内置工具由服务器执行
    @MainActor
    static func make(_ id: String, store: AppStore) -> [any AgentTool] {
        switch id {
        case "files": return [createFileTool]
        case "location": return locationTools(store)
        case "calendar": return calendarTools
        case "reminders": return reminderTools
        case "notify": return [notifyTool]
        case "clipboard": return clipboardTools
        case "open_url": return [openURLTool]
        default: return []
        }
    }

    // MARK: 生成文件

    static let createFileTool = FileTool(
        name: "create_file",
        description: """
        生成文件给用户：Word (docx)、Excel (xlsx)、PowerPoint (pptx)、PDF、Markdown、HTML、CSV、TXT、JSON。\
        文件会显示在对话中，用户可以预览、分享或保存。
        - docx / pdf / html / md：content 写完整的 Markdown（标题、列表、表格、粗体、链接都会转换）。
        - xlsx：用 sheets 给出每个工作表的行（第一行是表头；以 = 开头的文本是公式，如 =SUM(B2:B10)）；也可以在 content 里写 Markdown 表格。
        - pptx：用 slides 给出每页的标题和要点（第一页只有标题和副标题时作为封面）；也可以在 content 里用 ## 分页。
        - csv / txt / json：content 原样写入（csv 也可以用 sheets）。
        """,
        schema: Schema.object([
            "filename": Schema.string("文件名，不含扩展名，例如「2026 年度计划」"),
            "format": Schema.enumString(ExportFormat.allCases.map(\.rawValue), "文件格式"),
            "title": Schema.string("文档标题（写入文件属性），默认同文件名"),
            "content": Schema.string("正文，通常是 Markdown"),
            "sheets": Schema.array([
                "type": "object",
                "properties": [
                    "name": Schema.string("工作表名"),
                    "rows": Schema.array(Schema.array(["type": "string"], "一行的各个单元格"), "所有行，第一行为表头；数字可直接写"),
                ],
                "required": ["name", "rows"],
            ], "仅 xlsx/csv：工作表"),
            "slides": Schema.array([
                "type": "object",
                "properties": [
                    "title": Schema.string("这一页的标题"),
                    "subtitle": Schema.string("副标题（封面用）"),
                    "bullets": Schema.array(["type": "string"], "要点，行首两个空格表示下一级，可用 **粗体**"),
                ],
                "required": ["title"],
            ], "仅 pptx：每一页"),
        ], required: ["filename", "format"]),
        handler: { args in
            guard let fmtRaw = args.string("format")?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ". ")),
                  let format = ExportFormat(rawValue: fmtRaw == "markdown" ? "md" : fmtRaw) else {
                throw ToolError.message("format 无效，可选：\(ExportFormat.allCases.map(\.rawValue).joined(separator: ", "))")
            }
            var name = args.string("filename") ?? "文件"
            if (name as NSString).pathExtension.lowercased() == format.rawValue { name = (name as NSString).deletingPathExtension }
            let title = args.string("title") ?? name
            let content = args.string("content") ?? ""
            let sheets = (args["sheets"] as? [[String: Any]])?.map { d in
                XlsxWriter.Sheet(name: d.string("name") ?? "Sheet", rows: (d["rows"] as? [[Any]]) ?? [])
            }
            let slides = (args["slides"] as? [[String: Any]])?.map { d in
                PptxWriter.Slide(title: d.string("title") ?? "", subtitle: d.string("subtitle"),
                                 bullets: (d["bullets"] as? [Any])?.map { TextUtil.stringify($0) } ?? [])
            }
            if content.isEmpty && (sheets ?? []).isEmpty && (slides ?? []).isEmpty {
                throw ToolError.message("没有内容：请提供 content，或者 sheets / slides。")
            }
            let data = try await MainActor.run {
                try Exporter.make(format, title: title, content: content, sheets: sheets, slides: slides)
            }
            let file = try ExportStore.save(data, filename: "\(name).\(format.rawValue)")
            let size = ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file)
            return ToolOutput(
                text: "已生成「\(file.filename)」（\(size)）。文件卡片已显示在对话中，用户可以预览和分享；也保存在「文件」App > 我的 iPhone > Ardelva > 导出。",
                files: [file])
        })

    // MARK: 位置与地图

    @MainActor
    static func locationTools(_ store: AppStore) -> [any AgentTool] {
        @MainActor func mapsConfig(_ engine: String?) -> ServiceConfig? {
            store.servicesOf(.maps).first { $0.name == engine } ?? store.activeService(.maps)
        }
        let engines = store.servicesOf(.maps).map(\.name)
        func withEngine(_ props: [String: [String: Any]]) -> [String: [String: Any]] {
            var p = props
            if engines.count > 1 { p["engine"] = Schema.enumString(engines, "使用哪个地图服务，默认用当前选中的") }
            return p
        }
        /// near 为空或「我的位置」时用当前定位，否则当作地址做地理编码
        func resolveNear(_ near: String?, cfg: ServiceConfig?) async throws -> (CLLocation?, String) {
            let n = near?.trimmingCharacters(in: .whitespaces) ?? ""
            if n.isEmpty || ["我的位置", "当前位置", "附近", "current", "here"].contains(n.lowercased()) {
                let loc = try await LocationService.shared.current()
                return (loc, "当前位置")
            }
            if n.lowercased() == "none" || n == "不限" { return (nil, "不限范围") }
            // 地址统一用 Apple 地理编码得到 WGS84，避免不同服务坐标系混用
            guard let p = try await MapsClient.geocode(n, cfg: nil, key: "").first else {
                throw ToolError.message("找不到地点：\(n)")
            }
            return (CLLocation(latitude: p.latitude, longitude: p.longitude), n)
        }

        return [
            FunctionTool(
                name: "get_current_location",
                description: "获取用户当前的位置（经纬度和中文地址）。第一次使用会请求定位权限。",
                schema: Schema.object([:]),
                handler: { _ in
                    let loc = try await LocationService.shared.current()
                    let addr = await LocationService.address(of: loc) ?? "（无法解析地址）"
                    return String(format: "地址：%@\n坐标（WGS84）：%.6f, %.6f\n精度：约 %.0f 米\n定位时间：%@",
                                  addr, loc.coordinate.latitude, loc.coordinate.longitude,
                                  loc.horizontalAccuracy, DateParse.display(loc.timestamp))
                }),
            FunctionTool(
                name: "search_places",
                description: "搜索地点、商户、POI，例如“附近的咖啡店”“国贸附近的停车场”“上海迪士尼”。返回名称、地址、距离、电话等。",
                schema: Schema.object(withEngine([
                    "query": Schema.string("搜索什么，例如 咖啡、加油站、某家店名"),
                    "near": Schema.string("在哪里附近：留空或“我的位置”表示当前定位；也可以是地址或地名；“不限”表示不限范围"),
                    "radius_m": Schema.number("搜索半径（米），默认 3000"),
                    "count": Schema.number("返回数量，默认 8，最多 20"),
                ]), required: ["query"]),
                handler: { args in
                    guard let q = args.string("query"), !q.isEmpty else { throw ToolError.message("query 为空") }
                    let cfg = await MainActor.run { mapsConfig(args.string("engine")) }
                    let (near, label) = try await resolveNear(args.string("near"), cfg: cfg)
                    let key = cfg.flatMap { Keychain.get($0.keychainKey) } ?? ""
                    let count = min(max(Int(args.number("count") ?? 8), 1), 20)
                    let places = try await MapsClient.search(q, near: near, radius: args.number("radius_m") ?? 3000,
                                                             count: count, cfg: cfg, key: key)
                    if places.isEmpty { return "在\(label)附近没有找到「\(q)」。" }
                    return "[\(cfg?.name ?? "Apple 地图")] 在\(label)附近找到 \(places.count) 个结果（\(MapsClient.coordinateNote(cfg))）：\n\n"
                        + places.enumerated().map { $1.line($0 + 1) }.joined(separator: "\n")
                }),
            FunctionTool(
                name: "geocode",
                description: "把地址或地名转换成坐标和标准地址。",
                schema: Schema.object(withEngine(["address": Schema.string("地址或地名")]), required: ["address"]),
                handler: { args in
                    guard let a = args.string("address"), !a.isEmpty else { throw ToolError.message("address 为空") }
                    let cfg = await MainActor.run { mapsConfig(args.string("engine")) }
                    let key = cfg.flatMap { Keychain.get($0.keychainKey) } ?? ""
                    let places = try await MapsClient.geocode(a, cfg: cfg, key: key)
                    if places.isEmpty { return "找不到「\(a)」。" }
                    return "（\(MapsClient.coordinateNote(cfg))）\n" + places.prefix(5).enumerated().map { $1.line($0 + 1) }.joined(separator: "\n")
                }),
            FunctionTool(
                name: "travel_time",
                description: "用 Apple 地图估算路程时间和距离（考虑实时路况），并给出打开导航的链接。适合“到公司要多久”“几点出发”。",
                schema: Schema.object([
                    "destination": Schema.string("目的地：地址或地名"),
                    "origin": Schema.string("出发地，留空为当前位置"),
                    "mode": Schema.enumString(["driving", "walking", "transit"], "出行方式，默认 driving"),
                    "depart_at": Schema.string("出发时间（本地时间，yyyy-MM-dd HH:mm），留空为现在"),
                ], required: ["destination"]),
                handler: { args in
                    guard let dest = args.string("destination"), !dest.isEmpty else { throw ToolError.message("destination 为空") }
                    let origin = args.string("origin").flatMap { $0.isEmpty ? nil : $0 }
                    // 需要定位权限才能以当前位置出发
                    let here = try? await LocationService.shared.current()
                    if origin == nil && here == nil {
                        throw ToolError.message("无法获取当前位置，请提供 origin 出发地。")
                    }
                    let modeName = args.string("mode") ?? "driving"
                    let mode: MKDirectionsTransportType = modeName == "walking" ? .walking : modeName == "transit" ? .transit : .automobile
                    let depart = DateParse.parse(args.string("depart_at"))
                    let eta = try await MapsClient.eta(to: dest, from: origin, mode: mode, depart: depart, near: here)
                    let minutes = Int((eta.travelTime / 60).rounded())
                    let flag = mode == .walking ? "w" : mode == .transit ? "r" : "d"
                    var link = URLComponents(string: "https://maps.apple.com/")!
                    link.queryItems = [URLQueryItem(name: "daddr", value: dest), URLQueryItem(name: "dirflg", value: flag)]
                    if let origin { link.queryItems?.append(URLQueryItem(name: "saddr", value: origin)) }
                    let modeLabel = ["driving": "驾车", "walking": "步行", "transit": "公共交通"][modeName] ?? "驾车"
                    return """
                    \(modeLabel)从\(origin ?? "当前位置")到「\(eta.destinationName)」：
                    预计用时：\(minutes / 60 > 0 ? "\(minutes / 60) 小时 " : "")\(minutes % 60) 分钟
                    距离：\(String(format: "%.1f", eta.distance / 1000)) 公里
                    预计到达：\(DateParse.display(eta.arrival))
                    导航链接：\(link.url?.absoluteString ?? "")
                    """
                }),
        ]
    }

    // MARK: 日历

    static var calendarTools: [any AgentTool] {
        [
            FunctionTool(
                name: "calendar_list_events",
                description: "列出时间范围内的日历事件。默认从现在起 7 天。",
                schema: Schema.object([
                    "start": Schema.string("开始时间，ISO8601 或 yyyy-MM-dd HH:mm（本地时间）"),
                    "end": Schema.string("结束时间，格式同上"),
                ]),
                handler: { args in
                    let store = try await EventKitService.shared.events()
                    let start = DateParse.parse(args.string("start")) ?? Date()
                    let end = DateParse.parse(args.string("end")) ?? start.addingTimeInterval(7 * 86400)
                    let pred = store.predicateForEvents(withStart: start, end: end, calendars: nil)
                    let events = store.events(matching: pred).sorted { $0.startDate < $1.startDate }
                    if events.isEmpty { return "该时间段没有事件。" }
                    return events.prefix(60).map { e in
                        var line = "- \(e.title ?? "(无标题)") | \(DateParse.display(e.startDate)) → \(DateParse.display(e.endDate))"
                        if e.isAllDay { line += " | 全天" }
                        if let loc = e.location, !loc.isEmpty { line += " | 地点：\(loc)" }
                        line += " | 日历：\(e.calendar.title) | id: \(e.eventIdentifier ?? "")"
                        return line
                    }.joined(separator: "\n")
                }),
            FunctionTool(
                name: "calendar_create_event",
                description: "在默认日历中创建事件。",
                schema: Schema.object([
                    "title": Schema.string("标题"),
                    "start": Schema.string("开始时间（本地时间）"),
                    "end": Schema.string("结束时间，默认开始后 1 小时"),
                    "location": Schema.string("地点"),
                    "notes": Schema.string("备注"),
                    "all_day": Schema.boolean("是否全天"),
                    "alert_minutes_before": Schema.number("提前多少分钟提醒"),
                ], required: ["title", "start"]),
                handler: { args in
                    let store = try await EventKitService.shared.events()
                    guard let start = DateParse.parse(args.string("start")) else { throw ToolError.message("无法解析 start") }
                    let e = EKEvent(eventStore: store)
                    e.title = args.string("title") ?? String(localized: "新事件")
                    e.startDate = start
                    e.endDate = DateParse.parse(args.string("end")) ?? start.addingTimeInterval(3600)
                    e.isAllDay = args.bool("all_day") ?? false
                    e.location = args.string("location")
                    e.notes = args.string("notes")
                    if let m = args.number("alert_minutes_before") { e.addAlarm(EKAlarm(relativeOffset: -m * 60)) }
                    guard let cal = store.defaultCalendarForNewEvents else { throw ToolError.message("没有可用的默认日历") }
                    e.calendar = cal
                    try store.save(e, span: .thisEvent)
                    return "已创建事件「\(e.title ?? "")」\(DateParse.display(e.startDate))，id: \(e.eventIdentifier ?? "")"
                }),
        ]
    }

    // MARK: 提醒事项

    static var reminderTools: [any AgentTool] {
        [
            FunctionTool(
                name: "reminders_list",
                description: "列出未完成的提醒事项。",
                schema: Schema.object([:]),
                handler: { _ in
                    let store = try await EventKitService.shared.reminders()
                    let pred = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil)
                    let lines: [String] = await withCheckedContinuation { cont in
                        store.fetchReminders(matching: pred) { rems in
                            let ls = (rems ?? []).prefix(100).map { r -> String in
                                var line = "- \(r.title ?? "(无标题)")"
                                if let c = r.dueDateComponents, let d = Calendar.current.date(from: c) {
                                    line += " | 到期：\(DateParse.display(d))"
                                }
                                line += " | 列表：\(r.calendar.title) | id: \(r.calendarItemIdentifier)"
                                return line
                            }
                            cont.resume(returning: Array(ls))
                        }
                    }
                    return lines.isEmpty ? "没有未完成的提醒事项。" : lines.joined(separator: "\n")
                }),
            FunctionTool(
                name: "reminders_create",
                description: "创建提醒事项，可设置到期时间（会在到期时提醒）。",
                schema: Schema.object([
                    "title": Schema.string("标题"),
                    "due": Schema.string("到期时间（本地时间），可选"),
                    "notes": Schema.string("备注"),
                ], required: ["title"]),
                handler: { args in
                    let store = try await EventKitService.shared.reminders()
                    let r = EKReminder(eventStore: store)
                    r.title = args.string("title") ?? String(localized: "提醒")
                    r.notes = args.string("notes")
                    if let due = DateParse.parse(args.string("due")) {
                        r.dueDateComponents = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: due)
                        r.addAlarm(EKAlarm(absoluteDate: due))
                    }
                    guard let cal = store.defaultCalendarForNewReminders() else { throw ToolError.message("没有可用的提醒列表") }
                    r.calendar = cal
                    try store.save(r, commit: true)
                    return "已创建提醒「\(r.title ?? "")」，id: \(r.calendarItemIdentifier)"
                }),
            FunctionTool(
                name: "reminders_complete",
                description: "把指定 id 的提醒事项标记为完成。",
                schema: Schema.object(["id": Schema.string("reminders_list 返回的 id")], required: ["id"]),
                handler: { args in
                    let store = try await EventKitService.shared.reminders()
                    guard let id = args.string("id"),
                          let r = store.calendarItem(withIdentifier: id) as? EKReminder else {
                        throw ToolError.message("找不到该提醒")
                    }
                    r.isCompleted = true
                    try store.save(r, commit: true)
                    return "已完成「\(r.title ?? "")」"
                }),
        ]
    }

    // MARK: 通知

    static let notifyTool = FunctionTool(
        name: "schedule_notification",
        description: "安排一条本地通知。提供 delay_seconds（多少秒后）或 fire_at（具体时间）其一。",
        schema: Schema.object([
            "title": Schema.string("通知标题"),
            "body": Schema.string("通知内容"),
            "delay_seconds": Schema.number("多少秒后触发"),
            "fire_at": Schema.string("触发时间（本地时间）"),
        ], required: ["title"]),
        handler: { args in
            let center = UNUserNotificationCenter.current()
            let granted = try await center.requestAuthorization(options: [.alert, .sound, .badge])
            guard granted else { throw ToolError.message("用户未允许通知") }
            let content = UNMutableNotificationContent()
            content.title = args.string("title") ?? String(localized: "提醒")
            content.body = args.string("body") ?? ""
            content.sound = .default
            let trigger: UNNotificationTrigger
            if let d = args.number("delay_seconds") {
                trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(1, d), repeats: false)
            } else if let date = DateParse.parse(args.string("fire_at")) {
                let comps = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
                trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
            } else {
                throw ToolError.message("需要 delay_seconds 或 fire_at")
            }
            try await center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: trigger))
            return "通知已安排。"
        })

    // MARK: 剪贴板

    static var clipboardTools: [any AgentTool] {
        [
            FunctionTool(
                name: "clipboard_read",
                description: "读取剪贴板中的文本。",
                schema: Schema.object([:]),
                handler: { _ in
                    let s = await MainActor.run { UIPasteboard.general.string ?? "" }
                    return s.isEmpty ? "剪贴板为空。" : TextUtil.truncate(s)
                }),
            FunctionTool(
                name: "clipboard_write",
                description: "把文本写入剪贴板。",
                schema: Schema.object(["text": Schema.string("要复制的文本")], required: ["text"]),
                handler: { args in
                    let t = args.string("text") ?? ""
                    await MainActor.run { UIPasteboard.general.string = t }
                    return "已复制 \(t.count) 个字符。"
                }),
        ]
    }

    // MARK: 打开链接

    static let openURLTool = FunctionTool(
        name: "open_url",
        description: "在 iPhone 上打开链接：网页 https://、电话 tel:、短信 sms:、邮件 mailto:、苹果地图 maps://?q=… 等。",
        schema: Schema.object(["url": Schema.string("要打开的 URL")], required: ["url"]),
        approval: { _ in true },
        handler: { args in
            guard let s = args.string("url"), let url = URL(string: s) else { throw ToolError.message("url 无效") }
            let ok = await openOnMain(url)
            return ok ? "已打开 \(s)" : "无法打开 \(s)"
        })

    @MainActor
    private static func openOnMain(_ url: URL) async -> Bool {
        await UIApplication.shared.open(url, options: [:])
    }
}

/// EventKit 权限与实例
final class EventKitService {
    static let shared = EventKitService()
    let store = EKEventStore()

    func events() async throws -> EKEventStore {
        guard try await store.requestFullAccessToEvents() else {
            throw ToolError.message("没有日历权限，请到 设置 > 隐私与安全性 > 日历 中允许")
        }
        return store
    }

    func reminders() async throws -> EKEventStore {
        guard try await store.requestFullAccessToReminders() else {
            throw ToolError.message("没有提醒事项权限，请到 设置 > 隐私与安全性 > 提醒事项 中允许")
        }
        return store
    }
}
