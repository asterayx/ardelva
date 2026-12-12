import SwiftUI
import UIKit

// MARK: - 颜色
//
// 工作区以中性色为底，蓝绿色突出主操作和选中项。三种快捷图标颜色只区分入口。
// 不用红绿橙表达普通状态；出错时才用系统红色。

enum Theme {
    /// 根据深浅模式取色
    static func dynamic(light: UInt32, dark: UInt32) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
    }

    /// 与 Web 工作区的底色、纸面和三个快捷操作的配色一致。
    static let canvas = dynamic(light: 0xFCFBF8, dark: 0x121B21)
    static let surface = dynamic(light: 0xFFFFFF, dark: 0x1E2B33)
    static let action = dynamic(light: 0x14657A, dark: 0x81D5DA)
    static let actionBackground = dynamic(light: 0xE2F1F2, dark: 0x19393F)
    static let lake = dynamic(light: 0x216780, dark: 0x8BCDE7)
    static let leaf = dynamic(light: 0x227962, dark: 0x7ED6B4)
    static let clay = dynamic(light: 0xA55C35, dark: 0xF2B28B)

    /// 用户消息气泡
    static let userBubble = dynamic(light: 0xE4EFEF, dark: 0x20404A)
    /// 代码块、表格表头等的底色
    static let codeBackground = dynamic(light: 0xF6F5F2, dark: 0x1D1D20)
    /// 行内代码底色
    static let inlineCodeBackground = dynamic(light: 0xEDECE8, dark: 0x2C2C30)
    /// 细线（表格边框、代码块描边、引用竖线）
    static let hairline = dynamic(light: 0xDFE5E3, dark: 0x374952)
    /// 卡片（文件、附件）底色
    static let card = dynamic(light: 0xF6F5F2, dark: 0x1F1F22)
    /// 输入框底色
    static let composer = dynamic(light: 0xF4F3F0, dark: 0x1F1F22)
    /// 正文颜色：不用纯黑，减少刺眼
    static let ink = dynamic(light: 0x1A2D34, dark: 0xEDF2EF)
    /// 次要文字
    static let secondaryInk = dynamic(light: 0x52666E, dark: 0xB2C2C7)
    /// 再次要的文字（时间、提示）
    static let tertiaryInk = dynamic(light: 0x9A9893, dark: 0x6E6C68)

    // 代码高亮：低饱和，只区分大类
    static let codeKeyword = dynamic(light: 0x8A3B8F, dark: 0xC792EA)
    static let codeString = dynamic(light: 0x2F6F3E, dark: 0x9CCB8A)
    static let codeComment = dynamic(light: 0x8D8B85, dark: 0x7A7873)
    static let codeNumber = dynamic(light: 0x9A5B13, dark: 0xE0A66B)
    static let codeType = dynamic(light: 0x1B688E, dark: 0x7FC4D6)

    static let cornerRadius: CGFloat = 12
}

extension UIColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255,
                  green: CGFloat((hex >> 8) & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255,
                  alpha: alpha)
    }
}

// MARK: - 小组件

/// 细描边的圆角卡片背景
struct CardBackground: ViewModifier {
    var radius: CGFloat = Theme.cornerRadius
    func body(content: Content) -> some View {
        content
            .background(Theme.card, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
    }
}

extension View {
    /// 首页和知识库的快捷操作。
    func shortcutTile() -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return background(Theme.surface, in: shape)
            .overlay(shape.strokeBorder(Theme.hairline, lineWidth: 1))
            .shadow(color: .black.opacity(0.04), radius: 4, y: 2)
            .contentShape(shape)
    }

    func shortcutIcon(_ tone: Color) -> some View {
        foregroundStyle(tone)
            .frame(width: 32, height: 32)
            .background(tone.opacity(0.1), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    func cardBackground(radius: CGFloat = Theme.cornerRadius) -> some View {
        modifier(CardBackground(radius: radius))
    }
}
