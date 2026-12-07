import Foundation

// 导出 PDF 用的公司品牌：设置里的品牌（BrandSettings，「设置 → 品牌」，各设备同步）写成追加在 NotePDF 样式后面的 CSS。
// 和网页排版页 server/web/ui/PrintNote.tsx 的 brandCSS 同一套规则：标题、正文、链接、表头、引用用品牌色，
// 字体先写品牌字体、再写原来的备用字体（衬线还是无衬线跟着品牌字体）。页眉页脚由 NotePDF 的 Renderer 按设置画。
// 以前从知识库「品牌规范」页面解析品牌的做法已经去掉；旧页面可以在网页的「设置 → 品牌」里一键导入。

enum NoteBrand {
    /// 中文字体名的常见别名，一起写进 font-family
    private static let fontAliases: [String: [String]] = [
        "微软雅黑": ["Microsoft YaHei"], "宋体": ["SimSun"], "黑体": ["SimHei"], "楷体": ["KaiTi"], "仿宋": ["FangSong"],
        "苹方": ["PingFang SC"], "思源黑体": ["Source Han Sans SC"], "思源宋体": ["Source Han Serif SC"],
    ]

    private static func test(_ pattern: String, _ s: String) -> Bool {
        s.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// 字体名只留常见字符（会写进 CSS）
    private static func cssName(_ s: String) -> String {
        s.filter { !";{}<>\"'\\".contains($0) }.trimmingCharacters(in: .whitespaces)
    }

    /// 品牌字体写成 font-family 的开头部分（带引号，逗号分隔）；没有时是空串
    static func fontStack(_ f: BrandSettings.Font?) -> String {
        var names: [String] = []
        for raw in [f?.latin, f?.cjk].compactMap({ $0 }) {
            let n = cssName(raw)
            guard !n.isEmpty else { continue }
            for x in [n] + (fontAliases[n] ?? []) where !names.contains(x) { names.append(x) }
        }
        return names.map { "'\($0)'" }.joined(separator: ", ")
    }

    /// 品牌字体看起来是衬线体（宋体、Georgia…）：备用字体也选衬线的
    static func isSerif(_ f: BrandSettings.Font?) -> Bool {
        let s = "\(f?.latin ?? "") \(f?.cjk ?? "")"
        if test(#"sans|黑|雅黑|苹方|pingfang|gothic|圆"#, s) { return false }
        return test(#"serif|宋|明朝|mincho|仿宋|楷|georgia|times|garamond|baskerville|palatino|cambria|caslon|didot|bodoni|merriweather|playfair|minion"#, s)
    }

    private static func color(_ values: String?...) -> String? {
        values.lazy.compactMap { $0.flatMap(BrandSettings.hex) }.first.map { "#\($0)" }
    }

    private static func stack(_ f: BrandSettings.Font?, serif: String, sans: String) -> String? {
        let head = fontStack(f)
        return head.isEmpty ? nil : "\(head), \(isSerif(f) ? serif : sans)"
    }

    /// 追加在 NotePDF 原来的样式后面：品牌色和品牌字体（没装品牌字体时退回原来的字体）
    static func css(_ b: BrandSettings, serifFallback: String, sansFallback: String) -> String {
        let c = b.colors
        var out: [String] = []
        let text = color(c.text), head = color(c.heading, c.primary), link = color(c.link, c.primary)
        let accent = color(c.primary, c.heading), tint = color(c.tint)
        let bodyFont = stack(b.fonts.body, serif: serifFallback, sans: sansFallback)
        let headFont = stack(b.fonts.heading, serif: serifFallback, sans: sansFallback)
        var bodyRule = ""
        if let t = text { bodyRule += "color: \(t); " }
        if let f = bodyFont { bodyRule += "font-family: \(f); " }
        if !bodyRule.isEmpty { out.append("body { \(bodyRule)}") }
        if let f = bodyFont { out.append("table, .doc-meta { font-family: \(f); }") }
        var headRule = ""
        if let h = head { headRule += "color: \(h); " }
        if let f = headFont { headRule += "font-family: \(f); " }
        if !headRule.isEmpty { out.append("h1, h2, h3, h4, h5, h6 { \(headRule)}") }
        if let t = text { out.append("strong { color: \(t); }") }
        if let l = link { out.append("a { color: \(l); }") }
        if let a = accent {
            out.append(".doc-meta { border-bottom: 0.8pt solid \(a); }")
            out.append("blockquote { border-left-color: \(a); }")
            out.append("th { border-bottom: 1pt solid \(a); }")
        }
        if let t = tint { out.append("blockquote, th { background: \(t); }") }
        if let h = head { out.append("th { color: \(h); }") }
        // 高度写死、宽度 auto：保持比例
        out.append(".brand-logo { display: block; height: 37pt; width: auto; max-width: 170pt; margin: 0 0 12pt; }")
        return out.joined(separator: "\n")
    }
}
