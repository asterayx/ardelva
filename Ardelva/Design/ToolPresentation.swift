import Foundation

/// 工具调用在聊天里的显示方式：友好的名称、图标，以及从参数里取出的一句话摘要
enum ToolPresentation {
    static func title(_ name: String) -> String {
        switch name {
        case "search_web": return String(localized: "搜索")
        case "fetch_webpage": return String(localized: "阅读网页")
        case "get_current_datetime": return String(localized: "查看时间")
        case "get_current_location": return String(localized: "获取位置")
        case "calendar_create_event": return String(localized: "添加日程")
        case "calendar_list_events": return String(localized: "查看日程")
        case "reminders_create": return String(localized: "添加提醒事项")
        case "reminders_list": return String(localized: "查看提醒事项")
        case "reminders_complete": return String(localized: "完成提醒事项")
        case "schedule_notification": return String(localized: "设置通知")
        case "clipboard_read": return String(localized: "读取剪贴板")
        case "clipboard_write": return String(localized: "写入剪贴板")
        case "open_url": return String(localized: "打开链接")
        case "create_file": return String(localized: "生成文件")
        case "http_request": return String(localized: "发送请求")
        case "search_places": return String(localized: "搜索地点")
        case "geocode": return String(localized: "查找地址")
        case "travel_time": return String(localized: "估算路程")
        case "memory_search": return String(localized: "查找记忆")
        case "company_search": return String(localized: "查找企业资料")
        case "memory_save": return String(localized: "记住")
        case "memory_update": return String(localized: "更新记忆")
        case "memory_delete": return String(localized: "删除记忆")
        case "read_attachment": return String(localized: "读取附件")
        case "note_read": return String(localized: "读取笔记")
        case "run_python": return String(localized: "运行代码")
        case "schedule_task": return String(localized: "创建定时任务")
        case "list_scheduled_tasks": return String(localized: "查看定时任务")
        case "update_scheduled_task": return String(localized: "修改定时任务")
        case "delete_scheduled_task": return String(localized: "删除定时任务")
        // 以下和网页 server/web/lib/tools.ts 一致（server/test/tool-titles.test.ts 检查网页这份覆盖所有工具）
        case "folder_note_list", "note_list": return String(localized: "查看文件夹")
        case "folder_note_read": return String(localized: "读取笔记")
        case "folder_note_edit", "note_edit": return String(localized: "修改笔记")
        case "folder_note_move": return String(localized: "移动")
        case "folder_note_delete": return String(localized: "删除")
        case "folder_note_create", "note_create": return String(localized: "新建笔记")
        case "folder_note_append", "note_append": return String(localized: "追加到已有笔记")
        case "note_move": return String(localized: "重命名或移动")
        case "note_delete": return String(localized: "删除笔记")
        case "table_list": return String(localized: "查看表格")
        case "table_query": return String(localized: "查询表格")
        case "table_create": return String(localized: "新建表格")
        case "table_alter": return String(localized: "修改表格结构")
        case "table_insert": return String(localized: "写入表格")
        case "table_update": return String(localized: "修改表格")
        case "table_delete_rows": return String(localized: "删除表格行")
        case "table_export": return String(localized: "导出表格")
        case "table_import": return String(localized: "导入表格")
        case "table_chart": return String(localized: "生成图表")
        case "calendar_agenda": return String(localized: "查看日程")
        case "calendar_free_busy": return String(localized: "查看忙闲")
        case "calendar_find_slots": return String(localized: "查找空档")
        case "calendar_add_event": return String(localized: "添加日程")
        case "calendar_update_event": return String(localized: "编辑日程")
        case "calendar_delete_event": return String(localized: "删除日程")
        case "note_search": return String(localized: "搜索笔记")
        case "note_pages": return String(localized: "查看页面")
        case "note_jot": return String(localized: "记到随手记")
        case "note_daily_append": return String(localized: "写入今日手帐")
        case "note_tasks": return String(localized: "查看待办")
        case "note_task_update": return String(localized: "更新待办")
        case "mail_search": return String(localized: "搜索邮件")
        case "mail_read": return String(localized: "读取邮件")
        case "mail_campaign_stats": return String(localized: "查看邮件活动数据")
        case "mail_campaign_recipients": return String(localized: "查看收件人追踪明细")
        case "apollo_people_search": return String(localized: "搜索潜在客户")
        case "apollo_enrich_person": return String(localized: "补全客户资料")
        case "apollo_enrich_people": return String(localized: "批量补全客户资料")
        case "skill_load": return String(localized: "加载技能")
        case "explore": return String(localized: "深入探索资料")
        case "ask_user_question": return String(localized: "向你确认")
        default:
            if name.hasPrefix("mcp_") || name.contains("__") { return name.replacingOccurrences(of: "__", with: " · ") }
            return name
        }
    }

    static func icon(_ name: String) -> String {
        switch name {
        case "search_web", "company_search", "explore": return "magnifyingglass"
        case "ask_user_question": return "questionmark.circle"
        case "fetch_webpage", "open_url": return "globe"
        case "get_current_datetime": return "clock"
        case "get_current_location", "search_places", "geocode", "travel_time": return "location"
        case let n where n.hasPrefix("calendar_"): return "calendar"
        case "schedule_notification": return "bell"
        case let n where n.hasPrefix("reminders_"): return "checklist"
        case let n where n.hasPrefix("clipboard_"): return "doc.on.clipboard"
        case "create_file", "read_attachment": return "doc"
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
        for key in ["query", "q", "question", "url", "title", "filename", "name", "content", "prompt", "text", "address", "destination", "code"] {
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
