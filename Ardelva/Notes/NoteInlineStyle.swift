import UIKit

/// 笔记里的 <span style="…">文字</span>：编辑器按样式显示（和网页 web/lib/inlineStyle.ts 同样只认排版和颜色）
enum NoteInlineStyle {
    static let span = try! NSRegularExpression(pattern: #"<span\s+style\s*=\s*(["'])([^"'<>]*)\1\s*>([^<]*)</span>"#, options: [.caseInsensitive])

    struct Style {
        var color: UIColor?
        var background: UIColor?
        var border: UIColor?
        var bold = false
        var italic = false
        var underline = false
        var strike = false
        /// 宽高（CSS px，空 span 画成色块时用）
        var width: CGFloat?
        var height: CGFloat?
        var radius: CGFloat = 0

        var isEmpty: Bool { color == nil && background == nil && border == nil && !bold && !italic && !underline && !strike }
    }

    static func parse(_ css: String) -> Style {
        var s = Style()
        for decl in css.split(separator: ";") {
            guard let i = decl.firstIndex(of: ":") else { continue }
            let prop = decl[..<i].trimmingCharacters(in: .whitespaces).lowercased()
            let value = decl[decl.index(after: i)...].trimmingCharacters(in: .whitespaces)
            let lower = value.lowercased()
            if lower.contains("url(") || lower.contains("expression(") || value.count > 200 { continue }
            switch prop {
            case "color": s.color = color(value)
            case "background", "background-color": s.background = color(value) ?? firstColor(in: value)
            case "border", "border-color": s.border = color(value) ?? firstColor(in: value)
            case "font-weight": s.bold = lower == "bold" || lower == "bolder" || (Int(lower) ?? 0) >= 600
            case "font-style": s.italic = lower == "italic" || lower == "oblique"
            case "text-decoration": s.underline = lower.contains("underline"); s.strike = lower.contains("line-through")
            case "width": s.width = px(lower)
            case "height": s.height = px(lower)
            case "border-radius": s.radius = px(lower) ?? (lower.hasSuffix("%") ? 999 : 0)
            default: break
            }
        }
        return s
    }

    private static func px(_ v: String) -> CGFloat? {
        guard v.hasSuffix("px") || Double(v) != nil else { return nil }
        let n = Double(v.replacingOccurrences(of: "px", with: "").trimmingCharacters(in: .whitespaces))
        return n.map { CGFloat(min(max($0, 1), 64)) }
    }

    private static let hexRe = try! NSRegularExpression(pattern: #"#[0-9A-Fa-f]{3,8}\b|rgba?\([^)]*\)"#)
    private static func firstColor(in v: String) -> UIColor? {
        guard let m = hexRe.firstMatch(in: v, range: NSRange(v.startIndex..., in: v)), let r = Range(m.range, in: v) else { return nil }
        return color(String(v[r]))
    }

    private static let named: [String: UInt32] = [
        "black": 0x000000, "white": 0xFFFFFF, "red": 0xFF0000, "green": 0x008000, "blue": 0x0000FF, "yellow": 0xFFFF00,
        "orange": 0xFFA500, "purple": 0x800080, "gray": 0x808080, "grey": 0x808080, "pink": 0xFFC0CB, "brown": 0xA52A2A,
        "navy": 0x000080, "teal": 0x008080, "silver": 0xC0C0C0, "maroon": 0x800000, "olive": 0x808000, "lime": 0x00FF00,
        "aqua": 0x00FFFF, "cyan": 0x00FFFF, "magenta": 0xFF00FF, "fuchsia": 0xFF00FF, "gold": 0xFFD700, "skyblue": 0x87CEEB,
    ]

    static func color(_ raw: String) -> UIColor? {
        let v = raw.trimmingCharacters(in: .whitespaces).lowercased().replacingOccurrences(of: "!important", with: "").trimmingCharacters(in: .whitespaces)
        if let n = named[v] { return rgb(n, alpha: 1) }
        if v.hasPrefix("#") {
            var hex = String(v.dropFirst())
            if hex.count == 3 || hex.count == 4 { hex = hex.map { "\($0)\($0)" }.joined() }
            guard hex.count == 6 || hex.count == 8, let n = UInt64(hex, radix: 16) else { return nil }
            if hex.count == 8 { return rgb(UInt32(n >> 8), alpha: CGFloat(n & 0xFF) / 255) }
            return rgb(UInt32(n), alpha: 1)
        }
        if v.hasPrefix("rgb") {
            let inner = v.drop(while: { $0 != "(" }).dropFirst().prefix(while: { $0 != ")" })
            let parts = inner.split(whereSeparator: { $0 == "," || $0 == " " || $0 == "/" }).compactMap { Double($0.replacingOccurrences(of: "%", with: "")) }
            guard parts.count >= 3 else { return nil }
            let a = parts.count > 3 ? (parts[3] > 1 ? parts[3] / 100 : parts[3]) : 1
            return UIColor(red: parts[0] / 255, green: parts[1] / 255, blue: parts[2] / 255, alpha: a)
        }
        return nil
    }

    private static func rgb(_ n: UInt32, alpha: CGFloat) -> UIColor {
        UIColor(red: CGFloat((n >> 16) & 0xFF) / 255, green: CGFloat((n >> 8) & 0xFF) / 255, blue: CGFloat(n & 0xFF) / 255, alpha: alpha)
    }

    /// 空 span（色块）画成小图；没有颜色时返回 nil
    static func swatch(_ s: Style, fontSize: CGFloat) -> UIImage? {
        guard s.background != nil || s.border != nil else { return nil }
        let w = s.width ?? fontSize * 0.75, h = s.height ?? fontSize * 0.75
        let size = CGSize(width: w + 2, height: h)
        return UIGraphicsImageRenderer(size: size).image { _ in
            let rect = CGRect(x: 1, y: 0.5, width: w, height: h - 1)
            let path = UIBezierPath(roundedRect: rect, cornerRadius: min(s.radius, min(w, h) / 2))
            if let bg = s.background { bg.setFill(); path.fill() }
            if let b = s.border { b.setStroke(); path.lineWidth = 1; path.stroke() }
        }
    }
}
