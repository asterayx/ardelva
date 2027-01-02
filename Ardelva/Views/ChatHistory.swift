import Foundation

/// 只限制 SwiftUI 需要比较的消息行。查找、导出和模型上下文仍使用完整对话。
struct ChatHistory {
    static let pageSize = 160
    private var anchor: (index: Int, id: UUID)?
    private(set) var following = true

    func start<M: Identifiable>(in messages: [M]) -> Int where M.ID == UUID {
        if let anchor {
            // 通常只是末尾追加或更新文字；仅在云端同步改变顺序时才重新定位。
            if messages.indices.contains(anchor.index), messages[anchor.index].id == anchor.id { return anchor.index }
            if let index = messages.firstIndex(where: { $0.id == anchor.id }) { return index }
        }
        return max(0, messages.count - Self.pageSize)
    }

    /// 返回翻页前的第一条，供界面在插入历史消息后恢复阅读位置。
    mutating func earlier<M: Identifiable>(in messages: [M]) -> UUID? where M.ID == UUID {
        let first = start(in: messages)
        guard first > 0 else { return nil }
        let next = max(0, first - Self.pageSize)
        anchor = (next, messages[next].id)
        following = false
        return messages[first].id
    }

    /// 只有用户离开底部才暂停跟随。键盘、窗口和 Markdown 排版也会改变底部距离。
    /// 返回 true 时需要对齐底部；手动滑回底部时保留已加载的历史，避免删行造成跳动。
    mutating func update<M: Identifiable>(_ current: ChatViewport, from old: ChatViewport?,
                                         messages: [M]) -> Bool where M.ID == UUID {
        guard !messages.isEmpty else { return false }
        if !current.overflows {
            following = true
            return false
        }
        guard let old, !current.resized(from: old) else { return following }
        if current.nearBottom {
            following = true
        } else if following {
            pause(in: messages)
        }
        return false
    }

    /// 只有内容已经超出一屏且正在跟随底部时才需要主动滚到底部；
    /// 新对话或折叠思考步骤不足一屏时调用 scrollTo(.bottom) 会触发 iOS ScrollView 顶栏安全区偏移跳动。
    func shouldScrollToBottom(in viewport: ChatViewport?) -> Bool {
        following && viewport?.overflows == true
    }

    mutating func pause<M: Identifiable>(in messages: [M]) where M.ID == UUID {
        guard !messages.isEmpty else { return }
        let first = start(in: messages)
        anchor = (first, messages[first].id)
        following = false
    }

    mutating func latest() {
        anchor = nil
        following = true
    }
}

/// 只观察实际排版变化和离开/进入底部区域，不按每个字或每个滚动像素刷新。
struct ChatViewport: Equatable {
    let height: CGFloat
    let visibleHeight: CGFloat
    let nearBottom: Bool

    var overflows: Bool { height > visibleHeight }

    init(height: CGFloat, visibleHeight: CGFloat, bottom: CGFloat) {
        self.height = height
        self.visibleHeight = visibleHeight
        nearBottom = height - bottom <= 80
    }

    func resized(from old: Self) -> Bool {
        height != old.height || visibleHeight != old.visibleHeight
    }
}

/// Mac 对话输入框里按下回车键（明确的按键事件；粘贴进来的换行不是按键，不经过这里）该做什么（#9）
enum ChatReturnKey: Equatable {
    /// 发送
    case send
    /// 插入换行
    case newline
    /// 交给系统（输入法正在选词时由它上屏；Command / Control + 回车留给菜单快捷键）
    case system

    static func action(shift: Bool, option: Bool, command: Bool, control: Bool, composing: Bool) -> ChatReturnKey {
        if composing { return .system }
        if command || control { return .system }
        if shift || option { return .newline }
        return .send
    }
}
