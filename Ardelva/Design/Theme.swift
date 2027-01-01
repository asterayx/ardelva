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
    static let inlineCodeBackground = dynamic(light: 0xEFEDE8, dark: 0x2A2A2E)
    /// 细线（表格边框、代码块描边、引用竖线）
    static let hairline = dynamic(light: 0xDFE5E3, dark: 0x2D3E46)
    /// 卡片（文件、附件）底色
    static let card = dynamic(light: 0xF6F5F2, dark: 0x1A262E)
    /// 输入框底色
    static let composer = dynamic(light: 0xF4F3F0, dark: 0x1C2931)
    /// 正文颜色：不用纯黑，减少刺眼
    static let ink = dynamic(light: 0x1A2D34, dark: 0xEDF2EF)
    /// 次要文字
    static let secondaryInk = dynamic(light: 0x465960, dark: 0xC4D0D4)
    /// 再次要的文字（时间、提示）
    static let tertiaryInk = dynamic(light: 0x627176, dark: 0xA6B7BD)

    // 状态色，和网页的 --danger / --ok / --warn / --link 一样。出错、完成、提醒都用这几个，
    // 不直接写系统的 .red / .green / .orange / .blue（ArdelvaTests/DesignTokenTests 检查）
    static let danger = dynamic(light: 0xC2382F, dark: 0xE86E63)
    static let ok = dynamic(light: 0x2F7D4F, dark: 0x5FBF85)
    static let warn = dynamic(light: 0x96580C, dark: 0xD9A04E)
    static let link = dynamic(light: 0x1078C3, dark: 0x5FB4E8)
    /// 公式的颜色（传给 SwiftMath，要 UIColor）
    static func mathInk(dark: Bool) -> UIColor { UIColor(hex: dark ? 0xE8E6E1 : 0x1F1F1E) }
    /// ==高亮== 的底色，同网页的 mark
    static let highlight = Color(red: 1, green: 214.0 / 255, blue: 0).opacity(0.38)

    // 代码高亮：低饱和，只区分大类
    static let codeKeyword = dynamic(light: 0x8A3B8F, dark: 0xC792EA)
    static let codeString = dynamic(light: 0x2F6F3E, dark: 0x9CCB8A)
    static let codeComment = dynamic(light: 0x8D8B85, dark: 0x7A7873)
    static let codeNumber = dynamic(light: 0x9A5B13, dark: 0xE0A66B)
    static let codeType = dynamic(light: 0x1B688E, dark: 0x7FC4D6)

    /// 卡片、输入框默认的圆角（= Radius.xl，同网页的 --radius）
    static let cornerRadius: CGFloat = Radius.xl

    /// 圆角的刻度，和网页 styles.css 的 --r-xs … --r-3xl 一一对应。界面里的圆角从这里取，不直接写数字
    ///（3 以下的小细条、胶囊形、跟着动画变的除外）。ArdelvaTests/DesignTokenTests 检查
    enum Radius {
        static let xs: CGFloat = 4
        static let sm: CGFloat = 6
        static let md: CGFloat = 8
        static let lg: CGFloat = 10
        static let xl: CGFloat = 12
        static let xxl: CGFloat = 16
        static let xxxl: CGFloat = 20
    }

    /// 间距的刻度（2 的倍数）。新写的界面从这里取；小标签上下 5（配左右 10）是现有的固定搭配。
    /// 排列用的 spacing 只写 0–4、6、8、10、12、14、16、20、24 或更大的版面留白，DesignTokenTests 检查
    enum Space {
        static let xxs: CGFloat = 2
        static let xs: CGFloat = 4
        static let sm: CGFloat = 6
        static let md: CGFloat = 8
        static let lg: CGFloat = 12
        static let xl: CGFloat = 16
        static let xxl: CGFloat = 20
        static let xxxl: CGFloat = 24
        static let chipVertical: CGFloat = 5
        static let chipHorizontal: CGFloat = 10
    }
}

/// 图标（SF 符号）和个别不走正文字号的小字的大小。文字用 .appFont(.caption) 这样的样式，不用这个
enum IconSize: CGFloat {
    case xxs = 9, xs = 11, sm = 13, md = 15, lg = 17, xl = 19, xxl = 22, hero = 40
}

/// 固定刻度的图标字号，跟随「动态字体」放大（最多放大到 1.35 倍：图标多半放在固定大小的框里，再大会撑出去）
struct IconFontModifier: ViewModifier {
    let size: IconSize
    var weight: Font.Weight = .regular
    var design: Font.Design = .default
    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1

    func body(content: Content) -> some View {
        content.font(.system(size: (size.rawValue * min(scale, 1.35)).rounded(), weight: weight, design: design))
    }
}

extension View {
    /// 图标字号从刻度里取：.iconFont(.lg, weight: .medium)
    func iconFont(_ size: IconSize, weight: Font.Weight = .regular, design: Font.Design = .default) -> some View {
        modifier(IconFontModifier(size: size, weight: weight, design: design))
    }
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
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous)
        return background(Theme.surface, in: shape)
            .overlay(shape.strokeBorder(Theme.hairline, lineWidth: 1))
            .shadow(color: .black.opacity(0.04), radius: 4, y: 2)
            .contentShape(shape)
    }

    func shortcutIcon(_ tone: Color) -> some View {
        foregroundStyle(tone)
            .frame(width: 32, height: 32)
            .background(tone.opacity(0.1), in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
    }

    /// 列表、表单的底：去掉系统的白 / 分组灰，换成页面底色。每个 List、Form 后面都加（DesignTokenTests 检查）
    func canvasBackground() -> some View {
        scrollContentBackground(.hidden).background(Theme.canvas)
    }

    func cardBackground(radius: CGFloat = Theme.cornerRadius) -> some View {
        modifier(CardBackground(radius: radius))
    }
}
