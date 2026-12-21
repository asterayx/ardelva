import SwiftUI
import UIKit

// MARK: - 字体
//
// 西文用 Noto Sans / Noto Serif；无衬线的中文回落到系统的苹方，衬线的中文回落到 Noto Serif SC。
// 做法是给西文字体加 cascade list：西文字形取自 Noto Sans，汉字、全角标点取自苹方。
// 无衬线中文不用 Noto Sans SC：Text("…") 按本地化键取字时带「简体中文排版」，会在「、」「。」后面补半个字，
// 苹方的标点和它配得上，Noto Sans SC 的标点本来就全宽，补完像多打了一个空格（「对话、 笔记」）。
// Noto Sans SC 的字体文件仍然打包着：App 内置网页（笔记、对话）用它，和网页版一致。
// 字体文件在 Resources/Fonts，Info.plist 的 UIAppFonts 里注册。
// 打包的中文字体（Noto Serif SC 等）只保留了常用字（基本区汉字 + 标点 + 假名），生僻字由系统字体补上。

enum FontFamily: Sendable {
    /// 界面、用户消息
    case sans
    /// 助理回复正文（可在设置里换成无衬线）、大标题
    case serif
    /// 代码：系统等宽字体，中文回落到 Noto Sans SC
    case mono
}

enum FontWeight: Sendable {
    case regular, medium, semibold
}

/// 正文衬线体里的西文字体（设置 → 外观）。中文照旧是 Noto Serif SC；Noto Serif 的西文 x 高度大，
/// 和中文放在一起显得大一号、偏黑，可以换成字面小一些的系统字体
enum LatinSerif: String, CaseIterable, Identifiable, Sendable {
    case noto, charter, georgia, iowan, palatino, baskerville, times
    var id: String { rawValue }
    static let storageKey = "ardelva.latinSerif"

    var label: String {
        switch self {
        case .noto: return String(localized: "Noto Serif（默认）")
        case .charter: return "Charter"
        case .georgia: return "Georgia"
        case .iowan: return "Iowan Old Style"
        case .palatino: return "Palatino"
        case .baskerville: return "Baskerville"
        case .times: return "Times New Roman"
        }
    }

    /// 系统字体的家族名；Noto 用自带的字体文件
    var family: String? {
        switch self {
        case .noto: return nil
        case .charter: return "Charter"
        case .georgia: return "Georgia"
        case .iowan: return "Iowan Old Style"
        case .palatino: return "Palatino"
        case .baskerville: return "Baskerville"
        case .times: return "Times New Roman"
        }
    }

    static var current: LatinSerif {
        LatinSerif(rawValue: UserDefaults.standard.string(forKey: storageKey) ?? "") ?? .noto
    }
}

enum Typography {
    // MARK: 字号

    /// 默认字号档位下的字号：和苹果系统的标准字号一样（正文 17）。
    /// 以前整体小一号，理由是 Noto 西文的 x 高度比 SF 大；量下来只大约 3%（0.536 对约 0.52），
    /// 而中文（Noto Sans / Serif SC）和苹方一样撑满字框，小一号就是实打实比别的 App 小
    static func baseSize(_ style: Font.TextStyle) -> CGFloat {
        #if targetEnvironment(macCatalyst)
        // Mac 版按 Mac 原生 1:1 绘制，看得也比手机远：界面文字对齐网页电脑版（正文 14，小字 12～13），
        // 不用手机的 17（Mac 上大一圈）。笔记正文等内置网页另用 embedSize（16，同网页）
        switch style {
        case .largeTitle: return 26
        case .title: return 22
        case .title2: return 18
        case .title3: return 16
        case .headline: return 14
        case .body: return 14
        case .callout: return 13.5
        case .subheadline: return 13
        case .footnote: return 12
        case .caption: return 11.5
        case .caption2: return 10.5
        @unknown default: return 14
        }
        #else
        switch style {
        case .largeTitle: return 34
        case .title: return 28
        case .title2: return 22
        case .title3: return 20
        case .headline: return 17
        case .body: return 17
        case .callout: return 16
        case .subheadline: return 15
        case .footnote: return 13
        case .caption: return 12
        case .caption2: return 11
        @unknown default: return 17
        }
        #endif
    }

    /// 内置网页（笔记编辑器、阅读、回复、待办等页面）的正文字号：手机、iPad 同 App 正文（17）；
    /// Mac 同网页电脑版的笔记正文（16）。都跟随「动态字体」
    static func embedSize(_ dynamicType: DynamicTypeSize) -> CGFloat {
        #if targetEnvironment(macCatalyst)
        let traits = UITraitCollection(preferredContentSizeCategory: contentSizeCategory(dynamicType))
        return UIFontMetrics(forTextStyle: .body).scaledValue(for: 16, compatibleWith: traits)
        #else
        return scaledSize(.body, dynamicType)
        #endif
    }

    /// 各档默认字重：headline 用半粗，其余常规
    static func defaultWeight(_ style: Font.TextStyle) -> FontWeight {
        style == .headline ? .semibold : .regular
    }

    static func uiTextStyle(_ style: Font.TextStyle) -> UIFont.TextStyle {
        switch style {
        case .largeTitle: return .largeTitle
        case .title: return .title1
        case .title2: return .title2
        case .title3: return .title3
        case .headline: return .headline
        case .body: return .body
        case .callout: return .callout
        case .subheadline: return .subheadline
        case .footnote: return .footnote
        case .caption: return .caption1
        case .caption2: return .caption2
        @unknown default: return .body
        }
    }

    static func contentSizeCategory(_ size: DynamicTypeSize) -> UIContentSizeCategory {
        switch size {
        case .xSmall: return .extraSmall
        case .small: return .small
        case .medium: return .medium
        case .large: return .large
        case .xLarge: return .extraLarge
        case .xxLarge: return .extraExtraLarge
        case .xxxLarge: return .extraExtraExtraLarge
        case .accessibility1: return .accessibilityMedium
        case .accessibility2: return .accessibilityLarge
        case .accessibility3: return .accessibilityExtraLarge
        case .accessibility4: return .accessibilityExtraExtraLarge
        case .accessibility5: return .accessibilityExtraExtraExtraLarge
        @unknown default: return .large
        }
    }

    /// 按「动态字体」设置缩放后的字号
    static func scaledSize(_ style: Font.TextStyle, _ dynamicType: DynamicTypeSize, scale: CGFloat = 1) -> CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: contentSizeCategory(dynamicType))
        return UIFontMetrics(forTextStyle: uiTextStyle(style))
            .scaledValue(for: baseSize(style) * scale, compatibleWith: traits)
    }

    // MARK: 字体文件名（PostScript 名）

    private static func latinName(_ family: FontFamily, _ weight: FontWeight, italic: Bool) -> String {
        switch family {
        case .sans:
            switch (weight, italic) {
            case (.regular, false): return "NotoSans-Regular"
            case (.regular, true): return "NotoSans-Italic"
            case (.medium, false): return "NotoSans-Medium"
            case (.medium, true): return "NotoSans-Italic"
            case (.semibold, false): return "NotoSans-SemiBold"
            case (.semibold, true): return "NotoSans-SemiBoldItalic"
            }
        case .serif, .mono:
            // 衬线体只带了常规和半粗两档：中等字重用半粗
            switch (weight, italic) {
            case (.regular, false): return "NotoSerif-Regular"
            case (.regular, true): return "NotoSerif-Italic"
            case (_, false): return "NotoSerif-SemiBold"
            case (_, true): return "NotoSerif-SemiBoldItalic"
            }
        }
    }

    /// 中文没有斜体，斜体时用同字重的正体
    private static func cjkName(_ family: FontFamily, _ weight: FontWeight) -> String {
        switch family {
        case .sans, .mono:
            // 系统自带的苹方（见文件开头：为什么不用 Noto Sans SC）
            switch weight {
            case .regular: return "PingFangSC-Regular"
            case .medium: return "PingFangSC-Medium"
            case .semibold: return "PingFangSC-Semibold"
            }
        case .serif:
            return weight == .regular ? "NotoSerifSC-Regular" : "NotoSerifSC-SemiBold"
        }
    }

    // MARK: 生成字体（带缓存）

    private static let lock = NSLock()
    private static var cache: [String: UIFont] = [:]

    /// 字体文件是否已注册（没注册时退回系统字体，不至于显示成 Helvetica）
    static let isAvailable: Bool = UIFont(name: "NotoSans-Regular", size: 12) != nil
        && UIFont(name: "NotoSansSC-Regular", size: 12) != nil

    static func uiFont(_ family: FontFamily, _ weight: FontWeight = .regular, italic: Bool = false, size: CGFloat) -> UIFont {
        let size = (size * 2).rounded() / 2
        let latin = family == .serif ? LatinSerif.current : .noto
        let key = "\(family)-\(weight)-\(italic)-\(size)-\(latin.rawValue)"
        lock.lock()
        defer { lock.unlock() }
        if let f = cache[key] { return f }
        let font = makeFont(family, weight, italic: italic, size: size, latin: latin)
        cache[key] = font
        return font
    }

    private static func makeFont(_ family: FontFamily, _ weight: FontWeight, italic: Bool, size: CGFloat, latin: LatinSerif) -> UIFont {
        let systemWeight: UIFont.Weight = weight == .regular ? .regular : weight == .medium ? .medium : .semibold
        // chws：两个全角标点挨着时（「：「」「。」」）把中间的空白收掉一半；字体里没有这个特性时不起作用
        let cjk = UIFontDescriptor(fontAttributes: [
            .name: cjkName(family, weight),
            .featureSettings: [[
                UIFontDescriptor.FeatureKey(rawValue: kCTFontOpenTypeFeatureTag as String): "chws",
                UIFontDescriptor.FeatureKey(rawValue: kCTFontOpenTypeFeatureValue as String): 1,
            ]],
        ])

        if family == .mono {
            // 代码用 JetBrains Mono；没打包进来时退回系统等宽字体（SF Mono）
            let name = weight == .regular ? "JetBrainsMonoNL-Regular" : weight == .medium ? "JetBrainsMonoNL-Medium" : "JetBrainsMonoNL-SemiBold"
            let base = UIFont(name: name, size: size) ?? UIFont.monospacedSystemFont(ofSize: size, weight: systemWeight)
            guard isAvailable else { return base }
            return UIFont(descriptor: base.fontDescriptor.addingAttributes([.cascadeList: [cjk]]), size: size)
        }
        guard isAvailable else {
            var f = UIFont.systemFont(ofSize: size, weight: systemWeight)
            if family == .serif, let d = f.fontDescriptor.withDesign(.serif) { f = UIFont(descriptor: d, size: size) }
            if italic, let d = f.fontDescriptor.withSymbolicTraits(.traitItalic) { f = UIFont(descriptor: d, size: size) }
            return f
        }
        // 衬线体换了西文字体：按家族名取系统字体，加粗 / 斜体用字体特征，汉字照旧回落到 Noto Serif SC
        if let name = latin.family {
            var d = UIFontDescriptor(fontAttributes: [.family: name])
            var traits: UIFontDescriptor.SymbolicTraits = []
            if weight != .regular { traits.insert(.traitBold) }
            if italic { traits.insert(.traitItalic) }
            if !traits.isEmpty, let t = d.withSymbolicTraits(traits) { d = t }
            return UIFont(descriptor: d.addingAttributes([.cascadeList: [cjk]]), size: size)
        }
        let latinDesc = UIFontDescriptor(fontAttributes: [
            .name: latinName(family, weight, italic: italic),
            .cascadeList: [cjk],
        ])
        return UIFont(descriptor: latinDesc, size: size)
    }

    /// SwiftUI 字体。dynamicType 传当前环境的 \.dynamicTypeSize
    static func font(_ style: Font.TextStyle = .body, _ family: FontFamily = .sans, weight: FontWeight? = nil,
                     italic: Bool = false, dynamicType: DynamicTypeSize = .large, scale: CGFloat = 1) -> Font {
        let size = scaledSize(style, dynamicType, scale: scale)
        return Font(uiFont(family, weight ?? defaultWeight(style), italic: italic, size: size) as CTFont)
    }

    // MARK: UIKit 部分（导航栏、标签栏、分段控件）

    @MainActor
    static func applyAppearance() {
        // UIKit 的控件（系统的日期选择、提示框、分享面板）跟窗口的 tintColor 走
        UIWindow.appearance().tintColor = UIColor(Theme.action)
        let metrics = UIFontMetrics.default
        // 和系统一样：导航栏标题 17、大标题 34、按钮 17
        // （Mac 版按 baseSize 小一号）
        let title = metrics.scaledFont(for: uiFont(.sans, .semibold, size: baseSize(.headline)))
        let large = UIFontMetrics(forTextStyle: .largeTitle).scaledFont(for: uiFont(.serif, .semibold, size: baseSize(.largeTitle)))
        let barButton = metrics.scaledFont(for: uiFont(.sans, .regular, size: baseSize(.body)))
        let barDone = metrics.scaledFont(for: uiFont(.sans, .semibold, size: baseSize(.body)))

        func navAppearance(_ configure: (UINavigationBarAppearance) -> Void) -> UINavigationBarAppearance {
            let a = UINavigationBarAppearance()
            configure(a)
            a.titleTextAttributes = [.font: title]
            a.largeTitleTextAttributes = [.font: large]
            let plain = UIBarButtonItemAppearance(style: .plain)
            plain.normal.titleTextAttributes = [.font: barButton]
            a.buttonAppearance = plain
            a.backButtonAppearance = plain
            let done = UIBarButtonItemAppearance(style: .done)
            done.normal.titleTextAttributes = [.font: barDone]
            a.doneButtonAppearance = done
            return a
        }
        let standard = navAppearance { $0.configureWithDefaultBackground() }
        let edge = navAppearance { $0.configureWithTransparentBackground() }
        let nav = UINavigationBar.appearance()
        nav.standardAppearance = standard
        nav.compactAppearance = standard
        nav.scrollEdgeAppearance = edge
        nav.compactScrollEdgeAppearance = edge

        let tabFont = uiFont(.sans, .medium, size: 10)
        let tab = UITabBarAppearance()
        tab.configureWithDefaultBackground()
        for layout in [tab.stackedLayoutAppearance, tab.inlineLayoutAppearance, tab.compactInlineLayoutAppearance] {
            layout.normal.titleTextAttributes = [.font: tabFont]
            layout.selected.titleTextAttributes = [.font: tabFont]
        }
        UITabBar.appearance().standardAppearance = tab
        UITabBar.appearance().scrollEdgeAppearance = tab

        let seg = metrics.scaledFont(for: uiFont(.sans, .medium, size: 13))
        UISegmentedControl.appearance().setTitleTextAttributes([.font: seg], for: .normal)
    }
}

// MARK: - SwiftUI 用法

private struct AppFontModifier: ViewModifier {
    @Environment(\.dynamicTypeSize) private var dynamicType
    let style: Font.TextStyle
    let family: FontFamily
    let weight: FontWeight?
    let italic: Bool

    func body(content: Content) -> some View {
        content.font(Typography.font(style, family, weight: weight, italic: italic, dynamicType: dynamicType))
    }
}

extension View {
    /// 用 Noto 字体，字号跟随「动态字体」。例：.appFont(.caption)、.appFont(.title3, .serif, weight: .semibold)
    func appFont(_ style: Font.TextStyle = .body, _ family: FontFamily = .sans,
                 weight: FontWeight? = nil, italic: Bool = false) -> some View {
        modifier(AppFontModifier(style: style, family: family, weight: weight, italic: italic))
    }
}
