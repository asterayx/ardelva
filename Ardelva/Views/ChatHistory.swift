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
        if current.height <= current.visibleHeight {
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

    init(height: CGFloat, visibleHeight: CGFloat, bottom: CGFloat) {
        self.height = height
        self.visibleHeight = visibleHeight
        nearBottom = height - bottom <= 80
    }

    func resized(from old: Self) -> Bool {
        height != old.height || visibleHeight != old.visibleHeight
    }
}

/// 对话输入框
enum ChatInput {
    /// new 是不是只比 old 多了一个换行（在多行输入框里按了一下回车）。粘贴、听写、输入法上屏等别的改动都不算
    static func typedNewline(old: String, new: String) -> Bool {
        let a = Array(old.utf16), b = Array(new.utf16)
        guard b.count == a.count + 1 else { return false }
        var i = 0
        while i < a.count, a[i] == b[i] { i += 1 }
        return b[i] == 10 && a[i...].elementsEqual(b[(i + 1)...])
    }
}
