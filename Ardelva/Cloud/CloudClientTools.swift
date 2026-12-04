import Foundation

/// 云端模式下只能在手机上执行的工具（日历、提醒、定位、剪贴板等）。
/// 定义在 WebSocket hello（之后有变化时发 device 消息）里上报给服务端，模型调用时服务端通过 client_call 转交手机执行。
@MainActor
enum CloudClientTools {
    /// 对应 BuiltinTools.catalog 里的 id
    static let builtinIDs = ["calendar", "reminders", "notify", "clipboard", "open_url", "location", "files"]

    /// 有副作用的工具（服务端在读过不可信内容后会要求确认）
    static let sideEffectNames: Set<String> = [
        "calendar_create_event", "reminders_create", "reminders_complete",
        "schedule_notification", "clipboard_write", "open_url",
    ]

    /// 当前启用的手机端工具（尊重 settings.disabledBuiltins）
    static func tools(store: AppStore, memory: MemoryManager) -> [any AgentTool] {
        // 地点搜索、地理编码只有 Apple 地图需要在手机上做；其他地图服务由服务端直接调用
        let appleMaps = (store.activeService(.maps)?.kind ?? .appleMaps) == .appleMaps
        var out: [any AgentTool] = []
        var names = Set<String>()
        for id in builtinIDs where !store.settings.disabledBuiltins.contains(id) {
            var list = BuiltinTools.make(id, store: store, memory: memory)
            if id == "location" {
                list = list.filter { t in
                    t.name == "get_current_location" || t.name == "travel_time"
                        || (appleMaps && (t.name == "search_places" || t.name == "geocode"))
                }
            }
            for t in list where !names.contains(t.name) {
                out.append(t)
                names.insert(t.name)
            }
        }
        return out
    }

    static func specs(store: AppStore, memory: MemoryManager) -> [ClientToolSpec] {
        tools(store: store, memory: memory).map { t in
            ClientToolSpec(name: t.name, description: t.description, schema: JSONValue(any: t.schema),
                           sideEffect: sideEffectNames.contains(t.name),
                           requiresApproval: t.needsApproval([:]))
        }
    }
}
