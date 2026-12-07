import Foundation

// 导出 PDF 用的公司品牌：知识库里的「品牌规范」页面（品牌技能的模板）解析成颜色、字体、Logo、页脚文字。
// 和服务器 server/src/notes/brand.ts 同一套规则（用例见 server/test/note-brand.test.ts）：
// 页面还是模板（开头有「这是模板」那一行）或者什么都没填时为 nil，导出时不加品牌。

struct NoteBrand {
    struct Font {
        var latin: String?
        var cjk: String?
        var isEmpty: Bool { latin == nil && cjk == nil }
    }

    static let slots = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]
    /// 品牌规范页面的名字（中文、英文模板），按文件名找，在哪个文件夹都行
    static let pageNames = ["品牌规范", "Brand Guidelines"]

    /// 槽位 → 6 位十六进制（大写，不带 #）
    var colors: [String: String] = [:]
    var heading = Font()
    var body = Font()
    /// Logo 候选的附件路径，按优先顺序（完整 Logo、独立图标、名字写明深色背景用的）。
    /// 只看名字分不清 Light / Dark 的意思，导出时再按图片颜色挑能在白纸上看清的（NotePDF.pickLogo）
    var logos: [String] = []
    /// logos 各自的类别：0 完整 Logo、1 独立图标、2 名字写明深色背景用的
    var logoRanks: [Int] = []
    var logo: String? { logos.first }
    var footer: String?
    var company: String?

    // MARK: 找页面、解析

    static func findPage(in markdownPaths: [String]) -> String? {
        for n in pageNames {
            if let p = NotePaths.resolve(n, in: markdownPaths) { return p }
        }
        return nil
    }

    /// 从笔记库里读品牌规范页面；没有、还是模板时为 nil
    @MainActor
    static func load(_ notes: NotesStore) -> NoteBrand? {
        guard let page = findPage(in: notes.markdownPaths) else { return nil }
        let files = notes.items.filter { !$0.isDir && !$0.isMarkdown }.map(\.path)
        return parse(notes.read(page), files: files, from: page)
    }

    private static func re(_ p: String, _ o: NSRegularExpression.Options = []) -> NSRegularExpression {
        try! NSRegularExpression(pattern: p, options: o)
    }
    private static let templateLine = re(#"^\s*>\s*(这是模板|this is a template)"#, [.anchorsMatchLines, .caseInsensitive])
    private static let headingLine = re(#"^#{1,6}\s+(.+?)\s*#*\s*$"#)
    private static let divider = re(#"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$"#)
    private static let imageLink = re(#"!?\[\[([^\]|#\n]+)[^\]\n]*\]\]|!?\[[^\]\n]*\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)"#)
    private static let imageExt = re(#"\.(png|jpe?g|gif|webp|svg|bmp|avif|heic)$"#, .caseInsensitive)
    private static let darkBgLogo = re(#"white|反白|白色|reverse|negative|inverse|on[-_ ]?dark|dark[-_ ]?(bg|background)"#, .caseInsensitive)
    private static let iconLogo = re(#"icon|图标|symbol|mark(?!et)|favicon"#, .caseInsensitive)
    /// 括号里的模板提示（（把 Logo 拖到这里）、（填写）、（例如…））
    private static let hint = re(#"拖到|拖进|填写|例如|比如|可以不填|没有可不填|e\.g\.|drag|fill in|optional|if any|leave blank"#, .caseInsensitive)
    private static let logoName = re(#"logo|标志|标识|徽标"#, .caseInsensitive)
    private static let settingLine = re(#"^\s*(?:[-*+]\s+)?(?:\*\*)?([^:：]{1,24}?)(?:\*\*)?\s*[:：]\s*(?:\*\*)?(.*)$"#)

    private static func has(_ r: NSRegularExpression, _ s: String) -> Bool {
        r.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) != nil
    }
    private static func groups(_ r: NSRegularExpression, _ s: String) -> [String?]? {
        let ns = s as NSString
        guard let m = r.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return (0..<m.numberOfRanges).map { i in m.range(at: i).location == NSNotFound ? nil : ns.substring(with: m.range(at: i)) }
    }
    private static func test(_ pattern: String, _ s: String) -> Bool {
        s.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func cells(_ line: String) -> [String] {
        var t = line.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("|") { t.removeFirst() }
        if t.hasSuffix("|") { t.removeLast() }
        return t.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static func isTableRow(_ line: String) -> Bool {
        line.trimmingCharacters(in: .whitespaces).hasPrefix("|") && !has(divider, line)
    }

    /// 「#1e3a5f」「1E3A5F」「#abc」→ 1E3A5F；不是颜色为 nil
    static func hex(_ raw: String) -> String? {
        var s = raw.filter { !"`* \t".contains($0) }
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return nil }
        if s.count == 6 { return s.uppercased() }
        if s.count == 3 { return s.map { "\($0)\($0)" }.joined().uppercased() }
        return nil
    }

    /// 还没填的占位（（填写）、(e.g. …)、例如…）和空值为 nil；去掉外面的引号
    private static func filled(_ raw: String?) -> String? {
        var s = (raw ?? "").filter { !"*_`".contains($0) }.trimmingCharacters(in: .whitespaces)
        if s.isEmpty || test(#"^[-—–/]+$"#, s) { return nil }
        // 整个值套在括号里：模板提示算没填；真正的内容（保留了模板的括号）去掉括号照用
        if test(#"^[（(].*[）)]$"#, s) {
            let inner = String(s.dropFirst().dropLast()).trimmingCharacters(in: .whitespaces)
            if has(hint, inner) { return nil }
            s = inner
        }
        if test(#"^(例如|比如|如：|填写|e\.g\.|eg\b|for example|fill in|optional|可选)"#, s) { return nil }
        let quotes: [(Character, Character)] = [("「", "」"), ("“", "”"), ("\"", "\""), ("'", "'"), ("『", "』")]
        if s.count >= 2, let f = s.first, let l = s.last, quotes.contains(where: { $0.0 == f && $0.1 == l }) {
            s = String(s.dropFirst().dropLast()).trimmingCharacters(in: .whitespaces)
        }
        return s.isEmpty ? nil : s
    }

    /// 字体名只留常见字符（会写进 CSS）
    private static func fontName(_ raw: String?) -> String? {
        guard let f = filled(raw) else { return nil }
        let s = f.filter { !";{}<>\"'\\".contains($0) }.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return s.isEmpty ? nil : String(s.prefix(60))
    }

    /// 一段文字里的图片附件链接（![[x.png]]、[[x.png]]、![](x.png)），按出现的顺序
    private static func imageTargets(_ text: String) -> [String] {
        let ns = text as NSString
        var out: [String] = []
        for m in imageLink.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let r = m.range(at: 1).location != NSNotFound ? m.range(at: 1) : m.range(at: 2)
            guard r.location != NSNotFound else { continue }
            var t = ns.substring(with: r).trimmingCharacters(in: .whitespaces)
            if t.isEmpty || test(#"^[a-z][a-z0-9+.-]*:"#, t) { continue } // 外部网址不用
            t = t.removingPercentEncoding ?? t
            if t.hasPrefix("./") { t.removeFirst(2) }
            if has(imageExt, t), !out.contains(t) { out.append(t) }
        }
        return out
    }

    /// 「页脚文字：…」「Footer text: …」这类一行一项的设置
    private static func setting(_ lines: [String], _ keys: String) -> String? {
        for line in lines {
            guard let g = groups(settingLine, line), let k = g[1] else { continue }
            if test(keys, k.trimmingCharacters(in: .whitespaces)) {
                var v = g[2] ?? ""
                if v.hasSuffix("**") { v.removeLast(2) }
                return filled(v)
            }
        }
        return nil
    }

    private struct Section {
        var title: String
        var lines: [String] = []
    }

    /// 按标题切成小节
    private static func sections(_ body: String) -> [Section] {
        var out = [Section(title: "")]
        var fence = false
        for line in body.components(separatedBy: "\n") {
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("```") || t.hasPrefix("~~~") { fence.toggle() }
            if !fence, let g = groups(headingLine, line), let title = g[1] {
                out.append(Section(title: title))
            } else {
                out[out.count - 1].lines.append(line)
            }
        }
        return out
    }

    /// files：全部附件的路径（Logo 解析成附件路径用）；from：页面自己的路径
    static func parse(_ md: String, files: [String], from: String?) -> NoteBrand? {
        var text = md
        if let fm = NoteProperties.split(md) { text = (md as NSString).substring(from: fm.end) }
        if has(templateLine, text) { return nil }
        let secs = sections(text)
        let all = secs.flatMap(\.lines)
        func sec(_ pattern: String) -> [String] { secs.filter { test(pattern, $0.title) }.flatMap(\.lines) }
        var b = NoteBrand()

        // 颜色：表格里第一格是槽位名的行，取这一行最后一个像颜色的格子
        for line in all where isTableRow(line) {
            let c = cells(line)
            let key = c[0].filter { !"`*".contains($0) }.trimmingCharacters(in: .whitespaces).lowercased()
            guard let slot = slots.first(where: { $0.lowercased() == key }), b.colors[slot] == nil else { continue }
            if let h = c.dropFirst().compactMap(hex).last { b.colors[slot] = h }
        }

        // 字体：「字体」一节里第一格是 标题 / 正文 的行；列按表头的 西文 / 中文 找，没有表头按顺序
        let fontLines = sec(#"字体|fonts?|typograph"#)
        var latinCol = 1, cjkCol = 2
        for line in (fontLines.isEmpty ? all : fontLines) where isTableRow(line) {
            let c = cells(line)
            let lat = c.indices.first { $0 > 0 && test(#"西文|英文|latin|western|english"#, c[$0]) }
            let han = c.indices.first { $0 > 0 && test(#"中文|cjk|chinese|东亚|east asian"#, c[$0]) }
            if lat != nil || han != nil {
                if let l = lat { latinCol = l }
                if let h = han { cjkCol = h }
                continue
            }
            let k = c[0].filter { !"`*".contains($0) }.trimmingCharacters(in: .whitespaces)
            var f = Font()
            f.latin = latinCol < c.count ? fontName(c[latinCol]) : nil
            f.cjk = cjkCol < c.count ? fontName(c[cjkCol]) : nil
            if f.isEmpty { continue }
            if test(#"^(标题|headings?|titles?|display)$"#, k), b.heading.isEmpty { b.heading = f }
            else if test(#"^(正文|body|text|body text)$"#, k), b.body.isEmpty { b.body = f }
        }

        // Logo：「Logo」一节里的图片；没有时看全文里名字带 logo 的图片。优先浅色背景用的（名字里没有 white、反白…）
        var imgs = imageTargets(sec(#"logo|标志|标识|徽标"#).joined(separator: "\n"))
        if imgs.isEmpty { imgs = imageTargets(all.joined(separator: "\n")).filter { has(logoName, NotePaths.fileName($0)) } }
        let images = files.filter { has(imageExt, $0) }
        let resolved: [String] = imgs.compactMap { t in
            if let p = NotePaths.resolve(t, in: images, from: from) { return p }
            let tail = "/" + t
            return images.first(where: { $0 == t || $0.hasSuffix(tail) })
        }
        var seen = Set<String>()
        let unique = resolved.filter { seen.insert($0).inserted }
        func rank(_ p: String) -> Int {
            let n = NotePaths.fileName(p)
            return has(darkBgLogo, n) ? 2 : has(iconLogo, n) ? 1 : 0
        }
        let ordered = unique.enumerated().sorted { a, b in
            let ra = rank(a.element), rb = rank(b.element)
            return ra != rb ? ra < rb : a.offset < b.offset
        }
        b.logos = ordered.map { $0.element }
        b.logoRanks = ordered.map { rank($0.element) }

        let other = sec(#"其他|其它|other|misc"#)
        let lines = other.isEmpty ? all : other
        b.footer = setting(lines, #"^(页脚文字|页脚|footer( text)?)$"#)
        b.company = setting(lines, #"^(公司全称|公司名称|公司|company( name)?|legal name)$"#)

        if b.colors.isEmpty && b.heading.isEmpty && b.body.isEmpty && b.logo == nil && b.footer == nil { return nil }
        return b
    }

    // MARK: 排版用

    /// 中文字体名的常见别名，一起写进 font-family
    private static let fontAliases: [String: [String]] = [
        "微软雅黑": ["Microsoft YaHei"], "宋体": ["SimSun"], "黑体": ["SimHei"], "楷体": ["KaiTi"], "仿宋": ["FangSong"],
        "苹方": ["PingFang SC"], "思源黑体": ["Source Han Sans SC"], "思源宋体": ["Source Han Serif SC"],
    ]

    /// 品牌字体写成 font-family 的开头部分（带引号，逗号分隔）；没有时是空串
    static func fontStack(_ f: Font) -> String {
        var names: [String] = []
        for n in [f.latin, f.cjk].compactMap({ $0 }) {
            for x in [n] + (fontAliases[n] ?? []) where !names.contains(x) { names.append(x) }
        }
        return names.map { "'\($0)'" }.joined(separator: ", ")
    }

    /// 品牌字体看起来是衬线体（宋体、Georgia…）：备用字体也选衬线的
    static func isSerif(_ f: Font) -> Bool {
        let s = "\(f.latin ?? "") \(f.cjk ?? "")"
        if test(#"sans|黑|雅黑|苹方|pingfang|gothic|圆"#, s) { return false }
        return test(#"serif|宋|明朝|mincho|仿宋|楷|georgia|times|garamond|baskerville|palatino|cambria|caslon|didot|bodoni|merriweather|playfair|minion"#, s)
    }

    private func color(_ slots: String...) -> String? {
        slots.lazy.compactMap { self.colors[$0] }.first.map { "#\($0)" }
    }

    /// 追加在 NotePDF 原来的样式后面：品牌色和品牌字体（没装品牌字体时退回原来的字体）
    func css(serifFallback: String, sansFallback: String) -> String {
        var out: [String] = []
        func stack(_ f: Font) -> String? {
            let head = NoteBrand.fontStack(f)
            return head.isEmpty ? nil : "\(head), \(NoteBrand.isSerif(f) ? serifFallback : sansFallback)"
        }
        let text = color("dk1"), head = color("dk2", "accent1"), link = color("hlink", "accent1")
        let accent = color("accent1", "dk2"), tint = color("lt2")
        let bodyFont = stack(body), headFont = stack(heading)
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
        out.append(".brand-logo { display: block; max-height: 37pt; max-width: 170pt; margin: 0 0 12pt; }")
        return out.joined(separator: "\n")
    }
}
