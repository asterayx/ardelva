import Foundation

/// 工具调用在聊天里的显示方式：友好的名称、图标，以及从参数里取出的一句话摘要
enum ToolPresentation {
    static func title(_ name: String) -> String {
        switch name {
        case "search_web": return "搜索"
        case "fetch_webpage": return "阅读网页"
        case "get_current_datetime": return "查看时间"
        case "get_current_location": return "获取位置"
        case "calendar_create_event": return "添加日程"
        case "calendar_list_events": return "查看日程"
        case "reminders_create": return "添加提醒事项"
        case "reminders_list": return "查看提醒事项"
        case "reminders_complete": return "完成提醒事项"
        case "schedule_notification": return "设置通知"
        case "clipboard_read": return "读取剪贴板"
        case "clipboard_write": return "写入剪贴板"
        case "open_url": return "打开链接"
        case "create_file": return "生成文件"
        case "http_request": return "发送请求"
        case "search_places": return "搜索地点"
        case "geocode": return "查找地址"
        case "travel_time": return "估算路程"
        case "memory_search": return "查找记忆"
        case "memory_save": return "记住"
        case "memory_update": return "更新记忆"
        case "memory_delete": return "删除记忆"
        case "run_python": return "运行代码"
        case "schedule_task": return "创建定时任务"
        case "list_scheduled_tasks": return "查看定时任务"
        case "update_scheduled_task": return "修改定时任务"
        case "delete_scheduled_task": return "删除定时任务"
        default:
            if name.hasPrefix("mcp_") || name.contains("__") { return name.replacingOccurrences(of: "__", with: " · ") }
            return name
        }
    }

    static func icon(_ name: String) -> String {
        switch name {
        case "search_web": return "magnifyingglass"
        case "fetch_webpage", "open_url": return "globe"
        case "get_current_datetime": return "clock"
        case "get_current_location", "search_places", "geocode", "travel_time": return "location"
        case let n where n.hasPrefix("calendar_"): return "calendar"
        case "schedule_notification": return "bell"
        case let n where n.hasPrefix("reminders_"): return "checklist"
        case let n where n.hasPrefix("clipboard_"): return "doc.on.clipboard"
        case "create_file": return "doc"
        case "http_request": return "arrow.up.arrow.down"
        case let n where n.hasPrefix("memory_"): return "brain"
        case "run_python": return "chevron.left.forwardslash.chevron.right"
        case let n where n.contains("scheduled_task") || n == "schedule_task": return "alarm"
        default: return "puzzlepiece.extension"
        }
    }

    /// 参数里最能说明这次调用的一项（搜索词、网址、标题……），截短
    static func subject(_ arguments: String) -> String? {
        guard let data = arguments.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        for key in ["query", "q", "url", "title", "filename", "name", "content", "prompt", "text", "address", "destination", "code"] {
            if let s = obj[key] as? String {
                let one = s.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
                guard !one.isEmpty else { continue }
                if key == "url", let host = URL(string: one)?.host() { return host }
                return one.count > 42 ? String(one.prefix(42)) + "…" : one
            }
        }
        return nil
    }
}
