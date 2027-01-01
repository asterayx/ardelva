import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// 分享 / 翻译扩展、桌面小组件、Mac 录音助手用的颜色：强调色和出错、完成、提醒三个状态色。
/// 这几个目标里没有 Theme.swift（它带着整套界面的东西），数值和 Theme 的同名颜色一样，
/// ArdelvaTests/DesignTokenTests 检查两边没有改岔。文字在这几处跟系统字体走（扩展有内存上限，不带 Noto 字体）。
enum StatusColor {
    static let action = shared(light: 0x14657A, dark: 0x81D5DA)
    static let danger = shared(light: 0xC2382F, dark: 0xE86E63)
    static let ok = shared(light: 0x2F7D4F, dark: 0x5FBF85)
    static let warn = shared(light: 0x96580C, dark: 0xD9A04E)

    private static func parts(_ hex: UInt32) -> (CGFloat, CGFloat, CGFloat) {
        (CGFloat((hex >> 16) & 0xFF) / 255, CGFloat((hex >> 8) & 0xFF) / 255, CGFloat(hex & 0xFF) / 255)
    }

    static func shared(light: UInt32, dark: UInt32) -> Color {
        #if canImport(UIKit)
        return Color(UIColor { t in
            let (r, g, b) = parts(t.userInterfaceStyle == .dark ? dark : light)
            return UIColor(red: r, green: g, blue: b, alpha: 1)
        })
        #elseif canImport(AppKit)
        return Color(NSColor(name: nil) { a in
            let (r, g, b) = parts(a.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light)
            return NSColor(srgbRed: r, green: g, blue: b, alpha: 1)
        })
        #else
        let (r, g, b) = parts(light)
        return Color(red: r, green: g, blue: b)
        #endif
    }
}
