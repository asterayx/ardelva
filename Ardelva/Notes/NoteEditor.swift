import SwiftUI
import UIKit
import ImageIO

// 笔记编辑器：UITextView（TextKit 1）+ 实时预览排版。
// 光标不在的那几行隐藏 Markdown 标记（# ** ` [[ ]] 等，用 NSLayoutManager 把这些字形设为 null），
// 显示成排好版的样子；光标进入哪一行，那一行就露出原文。点 [[双链]] 打开笔记，点 [ ] 勾选待办。
// 单独一行的图片（![[图.png]]、![](地址)）和表格画成嵌入块：那一行第一个字符变成占位字形（大小 = 图片），
// 由 EmbedLayoutManager 画出来，其余字符隐藏；光标移进去露出原文。表格先画成一张图（MDTableRenderer）。
// 键盘上方有工具条：标题、加粗、列表、编号、待办、双链、标签、缩进、收起键盘；输入 [[ 时显示笔记名补全。
// 列表：多行一起切换、缩进 / 退回（Tab / Shift+Tab）、有序列表自动重新编号、按层级显示 ● ○ ■ 和 1.2.1，规则见 NoteLists.swift。

extension NSAttributedString.Key {
    /// 隐藏的 Markdown 标记
    static let mdHidden = NSAttributedString.Key("ardelva.mdHidden")
    /// [[双链]] 的目标
    static let mdLink = NSAttributedString.Key("ardelva.mdLink")
    /// 网址
    static let mdURL = NSAttributedString.Key("ardelva.mdURL")
    /// 待办勾选框「[ ]」的位置
    static let mdTask = NSAttributedString.Key("ardelva.mdTask")
    /// 嵌入的图片 / 表格（放在那一行的第一个字符上，值是 MDEmbed）
    static let mdEmbed = NSAttributedString.Key("ardelva.mdEmbed")
    /// 提示框（> [!note]）的整行底色：值是 UIColor
    static let mdCallout = NSAttributedString.Key("ardelva.mdCallout")
    /// 脚注引用 [^1]：值是脚注名
    static let mdFootnote = NSAttributedString.Key("ardelva.mdFootnote")
    /// #标签：值是标签名
    static let mdTag = NSAttributedString.Key("ardelva.mdTag")
    /// 待办里的日期（📅 2026-12-10）：值是字段名（due / scheduled / start …）
    static let mdTaskDate = NSAttributedString.Key("ardelva.mdTaskDate")
    /// 网页 / SVG 预览（截图）：值是 WebEmbedRef，点了全屏打开
    static let mdWeb = NSAttributedString.Key("ardelva.mdWeb")
    /// 画成图的表格（放在表格第一行的第一个字符上），点了打开表格编辑器
    static let mdTable = NSAttributedString.Key("ardelva.mdTable")
    /// 代码块第一行画成的「语言 ⌄ … 复制」
    static let mdCodeHead = NSAttributedString.Key("ardelva.mdCodeHead")
    /// 行内代码：底色只画在字上（跨行时不铺到行首缩进和行尾）
    static let mdInlineCode = NSAttributedString.Key("ardelva.mdInlineCode")
    /// 列表标记换成的显示（● ○ ■ / 1.2）：放在标记的第一个字符上，值是 MDListMark；原来的标记透明、加宽到显示的宽度
    static let mdListMark = NSAttributedString.Key("ardelva.mdListMark")
}

/// 列表标记在实时预览里显示的文字（按层级的圆点、层级编号），由 EmbedLayoutManager 画在原标记的位置
final class MDListMark: NSObject {
    let text: NSAttributedString
    /// 文字的基线比正文基线高多少（小号的圆点往上挪到正文中间）
    let raise: CGFloat
    init(text: NSAttributedString, raise: CGFloat) { self.text = text; self.raise = raise }
}

/// 编辑器里一块网页预览：要打开的网页和标题
final class WebEmbedRef: NSObject {
    let html: String
    let title: String
    init(html: String, title: String) { self.html = html; self.title = title }
}

/// 嵌入块：画在第一个字符的位置上，那一行其余文字隐藏
final class MDEmbed: NSObject {
    let image: UIImage
    let size: CGSize
    let rounded: Bool
    /// 行内公式：图片底边在基线下面多少
    let descent: CGFloat
    init(image: UIImage, size: CGSize, rounded: Bool, descent: CGFloat = 0) {
        self.image = image; self.size = size; self.rounded = rounded; self.descent = descent
    }

    /// 占位的宽度：不超过一行除去缩进后实际能放的宽度（排版、绘制、点按判断用同一个算法）
    func fittedWidth(lineWidth: CGFloat, style p: NSParagraphStyle?) -> CGFloat {
        let indent = max(p?.headIndent ?? 0, p?.firstLineHeadIndent ?? 0, 0)
        let tail = (p?.tailIndent ?? 0) < 0 ? -(p?.tailIndent ?? 0) : 0
        return min(size.width, max(lineWidth - indent - tail - 2, 1))
    }
}

/// 按 Markdown 给文字上样式
struct MarkdownStyler {
    var baseSize: CGFloat
    var family: FontFamily
    /// 可用的排版宽度（嵌入块按它缩放）
    var width: CGFloat = 320
    /// 深色 / 浅色（表格画成图片时用）
    var traits: UITraitCollection = .current

    private static func re(_ p: String, _ o: NSRegularExpression.Options = []) -> NSRegularExpression { try! NSRegularExpression(pattern: p, options: o) }
    static let heading = re(#"^(#{1,6})[ \t]+"#)
    static let quote = re(#"^(\s*>[ \t]?)"#)
    static let list = re(#"^(\s*)([-*+]|\d+[.)])[ \t]+(\[[ xX]\](?:[ \t]+|$))?"#)
    static let hr = re(#"^\s*([-*_])(\s*\1){2,}\s*$"#)
    static let bold = re(#"(\*\*|__)(?=\S)(.+?)(?<=\S)\1"#)
    static let italic = re(#"(?<![*\w])([*_])(?=\S)([^*_\n]+?)(?<=\S)\1(?![*\w])"#)
    static let strike = re(#"(~~)(?=\S)(.+?)(?<=\S)~~"#)
    static let code = re(#"(`)([^`\n]+)(`)"#)
    static let link = re(#"(!?\[)([^\]\n]*)(\]\(([^)\s]+)\))"#)
    static let wiki = re(#"(!?\[\[)([^\[\]\n]+?)(\]\])"#)
    static let tag = re(#"(?:^|(?<=[\s(（，,。]))#(?!(?=[0-9A-Fa-f]{0,7}\d)(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})(?![\p{L}\p{N}_\-/]))[\p{L}\p{N}_][\p{L}\p{N}_\-/]*"#)
    static let bareURL = re(#"https?://[^\s<>()（）]+[^\s<>()（）.,;:!?，。；：！？]"#)
    /// 单独一行的图片：![[图.png]] / ![[图.png|300]] / ![说明](地址)
    static let imageLine = re(#"^\s*(?:!\[\[([^\[\]\n|]+?)(?:\|(\d+)(?:x\d+)?)?\]\]|!\[[^\]\n]*\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\))\s*$"#)
    static let tableDelimiter = re(#"^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$"#)
    static let callout = re(#"^(\s*>[ \t]?)(\[!([A-Za-z-]+)\]([+-]?)[ \t]*)(.*)$"#)
    static let highlight = re(#"(==)(?=\S)(.+?)(?<=\S)=="#)
    static let inlineMath = re(#"(?<![\\$])\$(?=[^\s$])([^$\n]+?)(?<=\S)\$(?![\d$])"#)
    static let footnoteRef = re(#"\[\^([^\]\s]+)\](?!:)"#)
    static let footnoteDef = re(#"^(\[\^([^\]\s]+)\]:)[ \t]*"#)
    static let comment = re(#"%%(.+?)%%"#)
    static let noteEmbedLine = re(#"^\s*!\[\[([^\[\]\n|]+?)(?:\|[^\[\]\n]*)?\]\]\s*$"#)

    /// 提示框类型 → 颜色（和网页一致）
    static func calloutColor(_ type: String) -> UIColor {
        switch type.lowercased() {
        case "tip", "hint", "important": return .systemTeal
        case "success", "check", "done": return .systemGreen
        case "question", "help", "faq": return .systemYellow
        case "warning", "caution", "attention": return .systemOrange
        case "failure", "fail", "missing", "danger", "error", "bug": return .systemRed
        case "example": return .systemPurple
        case "quote", "cite": return .systemGray
        case "abstract", "summary", "tldr": return .systemCyan
        default: return .systemBlue
        }
    }

    func font(_ weight: FontWeight = .regular, italic: Bool = false, scale: CGFloat = 1, family f: FontFamily? = nil) -> UIFont {
        Typography.uiFont(f ?? family, weight, italic: italic, size: baseSize * scale)
    }

    /// 给整篇文字上样式。active：光标所在的行（这些行显示原文）
    /// image：图片地址 → 图片；embed：![[笔记#标题]] → （标题栏文字, 要显示的 Markdown），不是笔记返回 nil
    /// web：![[页面.html]] / ![[图.svg]] → （要显示的网页, 标题），不是网页附件返回 nil
    func apply(to ts: NSTextStorage, active: NSRange, exists: (String) -> Bool, image: (String) -> UIImage? = { _ in nil },
               embed noteEmbed: (String) -> (title: String, markdown: String)? = { _ in nil },
               web: (String) -> (html: String, title: String)? = { _ in nil },
               query: (String, String) -> String? = { _, _ in nil }) {
        let text = ts.string as NSString
        let full = NSRange(location: 0, length: text.length)
        let ink = UIColor(Theme.ink), dim = UIColor(Theme.tertiaryInk), second = UIColor(Theme.secondaryInk)
        let accent = UIColor.tintColor
        let para = NSMutableParagraphStyle()
        // 和对话里的 Markdown（MDStyle）一样：行距 0.26 倍字号，段落之间的距离由空行（下面压矮成约 0.55 倍字号）给出
        para.lineSpacing = baseSize * 0.26
        let today = NoteTodo.today()
        ts.beginEditing()
        ts.setAttributes([.font: font(), .foregroundColor: ink, .paragraphStyle: para], range: full)

        func isActive(_ r: NSRange) -> Bool {
            NSIntersectionRange(text.paragraphRange(for: r), active).length > 0 || NSLocationInRange(active.location, text.paragraphRange(for: r))
        }
        func hide(_ r: NSRange, in line: NSRange) {
            guard r.length > 0 else { return }
            if isActive(line) { ts.addAttribute(.foregroundColor, value: dim, range: r) }
            else { ts.addAttribute(.mdHidden, value: true, range: r) }
        }
        /// 整行换成嵌入块：第一个字符画图，其余隐藏
        func embed(_ e: MDEmbed, line: NSRange) {
            guard line.length > 0 else { return }
            let p = NSMutableParagraphStyle()
            p.paragraphSpacingBefore = baseSize * 0.3
            p.paragraphSpacing = baseSize * 0.5
            // 行高至少是嵌入块的高度：只靠占位字形的大小时，有的行（比如开头的属性卡片）行高还是一行字，卡片往上画出界被裁掉
            let k = min(e.size.width, width) / max(e.size.width, 1)
            p.minimumLineHeight = e.size.height * k + baseSize * 0.3
            ts.addAttributes([.mdEmbed: e, .paragraphStyle: p], range: NSRange(location: line.location, length: 1))
            ts.addAttribute(.paragraphStyle, value: p, range: line)
            if line.length > 1 { ts.addAttribute(.mdHidden, value: true, range: NSRange(location: line.location + 1, length: line.length - 1)) }
        }
        /// 整行换成网页预览的截图（还没截好就排队，截好后重排）；返回是否已经换上
        func webEmbed(_ page: String, title: String, line: NSRange) -> Bool {
            let w = min(width, 640)
            let isDark = traits.userInterfaceStyle == .dark
            guard let img = MainActor.assumeIsolated({ WebSnapshotRenderer.shared.cached(page, width: w, dark: isDark) }) else {
                MainActor.assumeIsolated { WebSnapshotRenderer.shared.request(page, title: title, width: w, dark: isDark) }
                return false
            }
            embed(MDEmbed(image: img, size: img.size, rounded: false), line: line)
            ts.addAttribute(.mdWeb, value: WebEmbedRef(html: page, title: title), range: NSRange(location: line.location, length: 1))
            return true
        }
        /// 把一行压成几乎零高度并隐藏（表格除第一行外的行）
        func collapse(_ r: NSRange) {
            let p = NSMutableParagraphStyle()
            p.minimumLineHeight = 0
            p.maximumLineHeight = 0.01
            ts.addAttributes([.mdHidden: true, .paragraphStyle: p, .font: font(scale: 0.05)], range: r)
        }

        var lines: [(range: NSRange, enclosing: NSRange)] = []
        text.enumerateSubstrings(in: full, options: [.byParagraphs, .substringNotRequired]) { _, r, e, _ in lines.append((r, e)) }
        // 列表标记按层级显示成 ● ○ ■ / 1.2.1（见 NoteLists.marks）
        let listMarks = NoteLists.marks(lines.map { text.substring(with: $0.range) })

        var inFrontmatter = false
        var tableEnd = -1          // 正在处理的表格（已整体排好）到第几行为止
        var tableRaw = false       // 这张表格显示原文
        var skipTo = -1            // 多行块（代码、公式、注释）已整体排好，跳到这一行之后
        var callout: (end: Int, color: UIColor, folded: Bool)?
        let dark = traits.userInterfaceStyle == .dark
        let resolvedInk = ink.resolvedColor(with: traits)
        /// 从 start 往后找第一行满足 cond 的行号
        func findLine(after start: Int, _ cond: (String) -> Bool) -> Int? {
            var i = start + 1
            while i < lines.count { if cond(text.substring(with: lines[i].range)) { return i }; i += 1 }
            return nil
        }
        for lineNo in lines.indices {
            let (lineRange, enclosing) = lines[lineNo]
            let line = text.substring(with: lineRange)
            let lr = NSRange(location: 0, length: (line as NSString).length)
            let off = lineRange.location
            func R(_ r: NSRange) -> NSRange { NSRange(location: r.location + off, length: r.length) }

            // 开头的 YAML 属性
            if lineNo == 0 && line == "---", let close = findLine(after: 0, { $0.trimmingCharacters(in: .whitespaces) == "---" }) {
                let block = NSUnionRange(lineRange, lines[close].range)
                let fm = close > 1 ? text.substring(with: NSUnionRange(lines[1].range, lines[close - 1].range)) : ""
                // 光标不在里面、写法支持时整块收起不显示（属性从右上角「⋯ → 属性」查看和编辑）
                if !isActive(block), NoteProperties.parse(fm) != nil {
                    for i in 0...close { collapse(lines[i].enclosing) }
                    skipTo = close
                    continue
                }
            }
            if lineNo == 0 && line == "---" { inFrontmatter = true }
            if inFrontmatter {
                ts.addAttributes([.font: font(scale: 0.8, family: .mono), .foregroundColor: dim], range: enclosing)
                if lineNo > 0 && line == "---" { inFrontmatter = false }
                continue
            }
            if lineNo <= skipTo { continue }
            // 空行（段落之间）：压矮，加上上一行的行距约等于对话里的段距；光标所在的空行保持正常高度，方便输入
            if line.trimmingCharacters(in: .whitespaces).isEmpty && !isActive(lineRange) {
                let p = NSMutableParagraphStyle()
                p.minimumLineHeight = baseSize * 0.55
                p.maximumLineHeight = baseSize * 0.55
                ts.addAttributes([.paragraphStyle: p, .font: font(scale: 0.5)], range: enclosing)
                continue
            }
            // 代码块（整块一起处理）：Mermaid 画成图，其他语言上色
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                let mark = String(trimmed.prefix(3))
                let lang = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces).split(separator: " ").first.map { String($0).lowercased() }
                let close = findLine(after: lineNo) { $0.trimmingCharacters(in: .whitespaces).hasPrefix(mark) } ?? (lines.count - 1)
                skipTo = close
                let block = NSUnionRange(enclosing, lines[close].enclosing)
                let bodyRange = close > lineNo + 1 ? NSUnionRange(lines[lineNo + 1].range, lines[close - 1].range) : NSRange(location: lines[lineNo].enclosing.upperBound, length: 0)
                let body = text.substring(with: bodyRange)
                // ```html / ```svg：不在编辑时显示网页预览的截图，点了全屏打开
                if let lang, ["html", "htm", "svg"].contains(lang), close > lineNo + 1, !isActive(block),
                   !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    let svg = lang == "svg"
                    if webEmbed(svg ? WebPreview.svgPage(body) : body, title: svg ? String(localized: "SVG 预览") : String(localized: "网页预览"), line: lineRange) {
                        for i in (lineNo + 1)...close { collapse(lines[i].enclosing) }
                        continue
                    }
                }
                // ```tasks / ```calendar / ```pages 查询块：不在编辑时显示查询结果（和阅读模式、网页一样），点进去才露出查询语句
                if let lang, ["tasks", "calendar", "pages"].contains(lang), !isActive(block), let md = query(lang, body) {
                    let title = lang == "tasks" ? String(localized: "待办") : lang == "calendar" ? String(localized: "日程") : String(localized: "页面")
                    let shown = md.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let img = MDSnippetRenderer.image(title: title, markdown: shown.isEmpty ? String(localized: "（没有）") : shown,
                                                         width: width, styler: self, traits: traits, image: { _ in nil }) {
                        embed(MDEmbed(image: img, size: img.size, rounded: false), line: lineRange)
                        if close > lineNo { for i in (lineNo + 1)...close { collapse(lines[i].enclosing) } }
                        continue
                    }
                }
                if lang == "mermaid", close > lineNo, !isActive(block), !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    // 排版总在主线程（文本视图里）
                    if let img = MainActor.assumeIsolated({ MermaidRenderer.shared.cached(body, dark: dark) }) {
                        var size = img.size
                        if size.width > width { size = CGSize(width: width, height: size.height * width / size.width) }
                        embed(MDEmbed(image: img, size: size, rounded: false), line: lineRange)
                        for i in (lineNo + 1)...close { collapse(lines[i].enclosing) }
                        continue
                    } else if !MainActor.assumeIsolated({ MermaidRenderer.shared.hasFailed(body, dark: dark) }) {
                        MainActor.assumeIsolated { MermaidRenderer.shared.request(body, dark: dark) }
                    }
                }
                ts.addAttributes([.font: font(scale: 0.85, family: .mono), .backgroundColor: UIColor(Theme.codeBackground)], range: block)
                ts.addAttribute(.foregroundColor, value: dim, range: lines[lineNo].range)
                if close > lineNo { ts.addAttribute(.foregroundColor, value: dim, range: lines[close].range) }
                // 光标不在代码块里：第一行显示成「语言 ⌄ … 复制」，结尾的 ``` 隐藏
                if !isActive(block), lineRange.length > 0 {
                    let langRaw = trimmed.dropFirst(3).drop(while: { $0 == "`" || $0 == "~" }).trimmingCharacters(in: .whitespaces).split(separator: " ").first.map(String.init) ?? ""
                    let head = MDCodeHeadRenderer.image(lang: langRaw, width: width, base: baseSize, traits: traits)
                    embed(MDEmbed(image: head, size: head.size, rounded: false), line: lineRange)
                    let hp = NSMutableParagraphStyle()
                    hp.paragraphSpacingBefore = baseSize * 0.3
                    ts.addAttribute(.paragraphStyle, value: hp, range: lineRange)
                    ts.addAttribute(.mdCodeHead, value: true, range: NSRange(location: lineRange.location, length: 1))
                    if close > lineNo, text.substring(with: lines[close].range).trimmingCharacters(in: .whitespaces).hasPrefix(mark) {
                        collapse(lines[close].enclosing)
                    }
                }
                if bodyRange.length > 0, lang != "mermaid" {
                    let colored = CodeHighlighter.highlight(body, language: lang)
                    for run in colored.runs {
                        guard let c = run[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self] else { continue }
                        let r = NSRange(run.range, in: colored)
                        guard r.location != NSNotFound, r.upperBound <= bodyRange.length else { continue }
                        ts.addAttribute(.foregroundColor, value: UIColor(c), range: NSRange(location: bodyRange.location + r.location, length: r.length))
                    }
                }
                continue
            }
            // 公式块 $$ … $$：不在编辑时画成公式
            if trimmed.hasPrefix("$$") {
                let oneLine = trimmed.count > 4 && trimmed.hasSuffix("$$")
                let close = oneLine ? lineNo : findLine(after: lineNo) { $0.trimmingCharacters(in: .whitespaces).hasSuffix("$$") }
                if let close {
                    skipTo = close
                    let block = NSUnionRange(lineRange, lines[close].range)
                    var tex = text.substring(with: block).trimmingCharacters(in: .whitespacesAndNewlines)
                    tex = String(tex.dropFirst(2).dropLast(2))
                    if !isActive(block), let m = MathRenderer.render(tex, fontSize: baseSize * 1.05, color: resolvedInk, display: true, serif: true) {
                        var size = m.image.size
                        if size.width > width { size = CGSize(width: width, height: size.height * width / size.width) }
                        embed(MDEmbed(image: m.image, size: size, rounded: false), line: lineRange)
                        if close > lineNo { for i in (lineNo + 1)...close { collapse(lines[i].enclosing) } }
                    } else {
                        ts.addAttributes([.font: font(scale: 0.88, family: .mono), .foregroundColor: second], range: block)
                    }
                    continue
                }
            }
            // 多行注释 %% … %%：不在编辑时只留一行淡淡的「%%」
            if trimmed.hasPrefix("%%"), !(trimmed.count > 4 && trimmed.dropFirst(2).contains("%%")),
               let close = findLine(after: lineNo, { $0.contains("%%") }) {
                skipTo = close
                let block = NSUnionRange(enclosing, lines[close].enclosing)
                ts.addAttributes([.foregroundColor: dim, .font: font(scale: 0.85)], range: block)
                if !isActive(block) {
                    for i in (lineNo + 1)...close { collapse(lines[i].enclosing) }
                    if lineRange.length > 2 { ts.addAttribute(.mdHidden, value: true, range: NSRange(location: lineRange.location + 2, length: lineRange.length - 2)) }
                }
                continue
            }
            // 表格：光标不在表格里时整张画成一张图
            if lineNo <= tableEnd {
                if tableRaw { ts.addAttribute(.font, value: font(scale: 0.88, family: .mono), range: lineRange) }
                else { collapse(enclosing) }
                continue
            }
            if line.contains("|"), lineNo + 1 < lines.count {
                let next = text.substring(with: lines[lineNo + 1].range)
                if next.contains("-"), Self.tableDelimiter.firstMatch(in: next, range: NSRange(location: 0, length: (next as NSString).length)) != nil,
                   MDTableRenderer.cells(next).count == MDTableRenderer.cells(line).count {
                    var end = lineNo + 1
                    while end + 1 < lines.count {
                        let l = text.substring(with: lines[end + 1].range)
                        guard l.contains("|"), !l.trimmingCharacters(in: .whitespaces).isEmpty else { break }
                        end += 1
                    }
                    tableEnd = end
                    let block = NSUnionRange(lineRange, lines[end].range)
                    let rows = (lineNo...end).map { text.substring(with: lines[$0].range) }
                    if !isActive(block), let img = MDTableRenderer.image(rows: rows, width: width, base: baseSize, family: family, traits: traits) {
                        tableRaw = false
                        embed(MDEmbed(image: img, size: img.size, rounded: false), line: lineRange)
                        ts.addAttribute(.mdTable, value: true, range: NSRange(location: lineRange.location, length: 1))
                    } else {
                        tableRaw = true
                        ts.addAttribute(.font, value: font(scale: 0.88, family: .mono), range: lineRange)
                    }
                    continue
                }
            }
            // 单独一行的图片
            if line.contains("!["), let m = Self.imageLine.firstMatch(in: line, range: lr), !isActive(lineRange) {
                let ns = line as NSString
                let src = m.range(at: 1).location != NSNotFound ? ns.substring(with: m.range(at: 1)) : ns.substring(with: m.range(at: 3))
                // 单独一行的 SVG 照旧当网页预览（可以点开、可能有动画）；句子中间的才画成图
                if !src.lowercased().hasSuffix(".svg"), let img = image(src.trimmingCharacters(in: .whitespaces)) {
                    var w = min(width, img.size.width)
                    if m.range(at: 2).location != NSNotFound, let want = Double(ns.substring(with: m.range(at: 2))) { w = min(width, CGFloat(want)) }
                    var h = img.size.height * w / max(img.size.width, 1)
                    if h > 420 { w *= 420 / h; h = 420 }
                    embed(MDEmbed(image: img, size: CGSize(width: floor(w), height: floor(h)), rounded: true), line: lineRange)
                    continue
                }
            }
            // 单独一行的嵌入笔记 ![[笔记#标题]]
            if line.contains("![["), let m = Self.noteEmbedLine.firstMatch(in: line, range: lr), !isActive(lineRange) {
                let target = (line as NSString).substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespaces)
                if WebPreview.isWebFile(target), let page = web(target) {
                    if webEmbed(page.html, title: page.title, line: lineRange) { continue }
                }
                if let c = noteEmbed(target),
                   let img = MDSnippetRenderer.image(title: c.title, markdown: c.markdown, width: width, styler: self, traits: traits, image: { _ in nil }) {
                    embed(MDEmbed(image: img, size: img.size, rounded: false), line: lineRange)
                    ts.addAttribute(.mdLink, value: target, range: NSRange(location: lineRange.location, length: 1))
                    continue
                }
            }
            if let m = Self.heading.firstMatch(in: line, range: lr) {
                let level = m.range(at: 1).length
                // 标题大小、字重、字体和对话里一样（MarkdownView.headingScale，不强制衬线）
                let scale: CGFloat = [1.32, 1.18, 1.07, 1.0, 1.0, 1.0][level - 1]
                let p = NSMutableParagraphStyle()
                p.lineSpacing = baseSize * 0.2
                p.paragraphSpacingBefore = baseSize * (level <= 2 ? 0.5 : 0.2)
                ts.addAttributes([.font: font(.semibold, scale: scale), .paragraphStyle: p], range: lineRange)
                if level >= 5 { ts.addAttribute(.foregroundColor, value: second, range: lineRange) }
                hide(R(m.range), in: lineRange)
            } else if Self.hr.firstMatch(in: line, range: lr) != nil {
                ts.addAttributes([.foregroundColor: dim, .strikethroughStyle: NSUnderlineStyle.single.rawValue, .strikethroughColor: UIColor(Theme.hairline)], range: lineRange)
                continue
            } else if let m = Self.quote.firstMatch(in: line, range: lr) {
                // 提示框 > [!note] 标题：第一行定下颜色，后面连着的引用行都算
                if let c = Self.callout.firstMatch(in: line, range: lr) {
                    let type = (line as NSString).substring(with: c.range(at: 3))
                    let end = (findLine(after: lineNo) { Self.quote.firstMatch(in: $0, range: NSRange(location: 0, length: ($0 as NSString).length)) == nil } ?? lines.count) - 1
                    let block = NSUnionRange(lineRange, lines[end].range)
                    let folded = (line as NSString).substring(with: c.range(at: 4)) == "-" && !isActive(block)
                    callout = (end, Self.calloutColor(type), folded)
                    let color = Self.calloutColor(type)
                    ts.addAttributes([.foregroundColor: color, .font: font(.semibold)], range: lineRange)
                    ts.addAttribute(.mdCallout, value: color, range: enclosing)
                    let p = NSMutableParagraphStyle()
                    p.firstLineHeadIndent = baseSize * 0.6
                    p.headIndent = baseSize * 0.6
                    p.paragraphSpacingBefore = baseSize * 0.3
                    ts.addAttribute(.paragraphStyle, value: p, range: lineRange)
                    hide(R(c.range(at: 1)), in: lineRange)
                    if c.range(at: 5).length > 0 { hide(R(c.range(at: 2)), in: lineRange) }
                    else {
                        // 没写标题：显示类型名（藏掉 [! 和 ]）
                        hide(R(NSRange(location: c.range(at: 2).location, length: 2)), in: lineRange)
                        hide(R(NSRange(location: c.range(at: 3).upperBound, length: c.range(at: 2).upperBound - c.range(at: 3).upperBound)), in: lineRange)
                    }
                    if folded { ts.addAttribute(.foregroundColor, value: color, range: lineRange) }
                } else if let co = callout, lineNo <= co.end {
                    if co.folded { collapse(enclosing); continue }
                    ts.addAttribute(.mdCallout, value: co.color, range: enclosing)
                    let p = NSMutableParagraphStyle()
                    p.lineSpacing = para.lineSpacing
                    p.firstLineHeadIndent = baseSize * 0.6
                    p.headIndent = baseSize * 0.6
                    ts.addAttribute(.paragraphStyle, value: p, range: lineRange)
                    hide(R(m.range(at: 1)), in: lineRange)
                } else {
                ts.addAttribute(.foregroundColor, value: second, range: lineRange)
                let p = NSMutableParagraphStyle()
                p.lineSpacing = para.lineSpacing
                p.firstLineHeadIndent = isActive(lineRange) ? 0 : baseSize
                p.headIndent = baseSize
                ts.addAttribute(.paragraphStyle, value: p, range: lineRange)
                hide(R(m.range(at: 1)), in: lineRange)
                }
            } else if let m = Self.list.firstMatch(in: line, range: lr) {
                let marker = R(m.range(at: 2))
                ts.addAttributes([.foregroundColor: dim, .font: font(.semibold)], range: marker)
                // 光标不在这一行时：标记画成按层级的圆点 / 层级编号（原文透明，加宽到显示的宽度）
                var markExtra: CGFloat = 0
                if m.range(at: 3).location == NSNotFound, !isActive(lineRange), marker.length > 0,
                   lineNo < listMarks.count, let mk = listMarks[lineNo] {
                    let f = mk.bullet ? font(scale: mk.label == "■" ? 0.5 : 0.62, family: .sans) : font(.semibold)
                    let shown = NSAttributedString(string: mk.label, attributes: [.font: f, .foregroundColor: dim])
                    let shownW = ceil(shown.size().width) + (mk.bullet ? baseSize * 0.25 : 0)
                    let markW = (text.substring(with: marker) as NSString).size(withAttributes: [.font: font(.semibold)]).width
                    markExtra = shownW - markW
                    ts.addAttribute(.foregroundColor, value: UIColor.clear, range: marker)
                    ts.addAttribute(.kern, value: markExtra, range: NSRange(location: marker.upperBound - 1, length: 1))
                    let raise = mk.bullet ? max(0, baseSize * 0.34 - f.pointSize * 0.36) : 0
                    ts.addAttribute(.mdListMark, value: MDListMark(text: shown, raise: raise), range: NSRange(location: marker.location, length: 1))
                }
                if m.range(at: 3).location != NSNotFound {
                    let box = R(NSRange(location: m.range(at: 3).location, length: 3))
                    let checked = (text.substring(with: box).lowercased() == "[x]")
                    ts.addAttributes([.foregroundColor: accent, .font: font(.semibold, family: .mono), .mdTask: box.location], range: box)
                    if checked {
                        let rest = NSRange(location: R(m.range).upperBound, length: lineRange.upperBound - R(m.range).upperBound)
                        if rest.length > 0 { ts.addAttributes([.foregroundColor: dim, .strikethroughStyle: NSUnderlineStyle.single.rawValue], range: rest) }
                    }
                    // 日期显示成小标签：过期标红、今天标橙；🔁 规则淡一些
                    let small = font(scale: 0.82, family: .sans)
                    for tok in NoteTodo.tokens(line) {
                        let r = R(tok.range)
                        guard let field = tok.field, let d = tok.date else {
                            ts.addAttributes([.foregroundColor: dim, .font: small], range: r)
                            continue
                        }
                        let open = !checked && field == .due
                        let color: UIColor = open && d < today ? .systemRed : open && d == today ? .systemOrange
                            : [.done, .created, .cancelled].contains(field) ? dim : second
                        var attrs: [NSAttributedString.Key: Any] = [.foregroundColor: color, .font: small, .mdTaskDate: field.rawValue]
                        if [.due, .scheduled, .start].contains(field) { attrs[.backgroundColor] = color.withAlphaComponent(0.12) }
                        if checked { attrs[.strikethroughStyle] = 0 }
                        ts.addAttributes(attrs, range: r)
                    }
                }
                // 续行缩进到正文
                let p = NSMutableParagraphStyle()
                p.lineSpacing = para.lineSpacing
                // 列表项之间的距离和对话里一样
                p.paragraphSpacing = baseSize * 0.35
                let indentWidth = (text.substring(with: R(m.range)) as NSString).size(withAttributes: [.font: font()]).width
                p.headIndent = max(0, indentWidth + markExtra)
                ts.addAttribute(.paragraphStyle, value: p, range: lineRange)
            }

            // 行内
            let code = Self.code.matches(in: line, range: lr).map { $0.range }
            func inCode(_ r: NSRange) -> Bool { code.contains { NSIntersectionRange($0, r).length > 0 } }
            for m in Self.code.matches(in: line, range: lr) {
                ts.addAttributes([.font: font(scale: 0.88, family: .mono), .backgroundColor: UIColor(Theme.inlineCodeBackground), .mdInlineCode: true], range: R(m.range(at: 2)))
                hide(R(m.range(at: 1)), in: lineRange); hide(R(m.range(at: 3)), in: lineRange)
            }
            // 粗体里可以有行内代码（**`x` 是……**）：只要 ** 本身不在代码里；里面的代码保持等宽
            for m in Self.bold.matches(in: line, range: lr) {
                let mark = m.range(at: 1).length
                guard !inCode(NSRange(location: m.range.location, length: mark)),
                      !inCode(NSRange(location: m.range.upperBound - mark, length: mark)) else { continue }
                ts.addAttribute(.font, value: font(.semibold), range: R(m.range))
                for c in code where NSIntersectionRange(c, m.range).length > 0 {
                    ts.addAttribute(.font, value: font(scale: 0.88, family: .mono), range: R(NSIntersectionRange(c, m.range)))
                }
                hide(R(NSRange(location: m.range.location, length: mark)), in: lineRange)
                hide(R(NSRange(location: m.range.upperBound - mark, length: mark)), in: lineRange)
            }
            for m in Self.italic.matches(in: line, range: lr) where !inCode(m.range) {
                ts.addAttribute(.font, value: font(italic: true), range: R(m.range))
                hide(R(NSRange(location: m.range.location, length: 1)), in: lineRange)
                hide(R(NSRange(location: m.range.upperBound - 1, length: 1)), in: lineRange)
            }
            for m in Self.strike.matches(in: line, range: lr) where !inCode(m.range) {
                ts.addAttributes([.strikethroughStyle: NSUnderlineStyle.single.rawValue, .foregroundColor: dim], range: R(m.range))
                hide(R(NSRange(location: m.range.location, length: 2)), in: lineRange)
                hide(R(NSRange(location: m.range.upperBound - 2, length: 2)), in: lineRange)
            }
            for m in Self.link.matches(in: line, range: lr) where !inCode(m.range) {
                let url = (line as NSString).substring(with: m.range(at: 4))
                // 句子中间的图片 ![说明](地址)：不在编辑时画成图（高度限一点，免得把这一行撑得太高）
                if m.range(at: 1).length == 2, !isActive(lineRange),
                   let img = image((url.removingPercentEncoding ?? url).trimmingCharacters(in: .whitespaces)) {
                    var w = min(width, img.size.width)
                    var h = img.size.height * w / max(img.size.width, 1)
                    let maxH = baseSize * 7
                    if h > maxH { w *= maxH / h; h = maxH }
                    let full = R(m.range)
                    // 行高跟着这一行里最大的字体走：给占位字符一个行高和图一样的字号，这一行就会被撑开
                    let f = font()
                    let ratio = f.lineHeight / max(f.pointSize, 1)
                    ts.addAttributes([.mdEmbed: MDEmbed(image: img, size: CGSize(width: floor(w), height: floor(h)), rounded: true, descent: 1),
                                      .font: font(scale: (h + baseSize * 0.3) / ratio / baseSize)],
                                     range: NSRange(location: full.location, length: 1))
                    ts.addAttribute(.mdHidden, value: true, range: NSRange(location: full.location + 1, length: full.length - 1))
                    continue
                }
                ts.addAttributes([.foregroundColor: accent, .mdURL: url], range: R(m.range(at: 2)))
                hide(R(m.range(at: 1)), in: lineRange); hide(R(m.range(at: 3)), in: lineRange)
            }
            for m in Self.bareURL.matches(in: line, range: lr) where !inCode(m.range) {
                if ts.attribute(.mdURL, at: R(m.range).location, effectiveRange: nil) == nil {
                    ts.addAttributes([.foregroundColor: accent, .mdURL: (line as NSString).substring(with: m.range)], range: R(m.range))
                }
            }
            for m in Self.wiki.matches(in: line, range: lr) where !inCode(m.range) {
                let inner = (line as NSString).substring(with: m.range(at: 2))
                let parts = inner.split(separator: "|", maxSplits: 1).map(String.init)
                let target = parts[0].split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map { String($0).trimmingCharacters(in: .whitespaces) } ?? ""
                let ok = target.isEmpty || exists(target)
                // 点击时传「目标#标题」整个，打开后跳到那一节 / 那一段
                ts.addAttributes([.foregroundColor: ok ? accent : second, .mdLink: parts[0].trimmingCharacters(in: .whitespaces)], range: R(m.range(at: 2)))
                if !ok { ts.addAttributes([.underlineStyle: NSUnderlineStyle.single.union(.patternDot).rawValue, .underlineColor: dim], range: R(m.range(at: 2))) }
                hide(R(m.range(at: 1)), in: lineRange); hide(R(m.range(at: 3)), in: lineRange)
                // [[目标|别名]]：不在编辑时只显示别名
                if parts.count > 1 && !isActive(lineRange) {
                    let aliasStart = m.range(at: 2).location + (parts[0] as NSString).length + 1
                    hide(R(NSRange(location: m.range(at: 2).location, length: aliasStart - m.range(at: 2).location)), in: lineRange)
                }
            }
            // 段落末尾的块 ID（^abc123）：不在编辑时隐藏
            if line.contains("^"), let m = NoteStructure.blockIdRe.firstMatch(in: line, range: lr), !inCode(m.range) {
                if isActive(lineRange) { ts.addAttributes([.foregroundColor: dim, .font: font(scale: 0.85)], range: R(m.range)) }
                else { ts.addAttribute(.mdHidden, value: true, range: R(m.range)) }
            }
            for m in Self.highlight.matches(in: line, range: lr) where !inCode(m.range) {
                ts.addAttribute(.backgroundColor, value: UIColor.systemYellow.withAlphaComponent(dark ? 0.35 : 0.4), range: R(m.range(at: 2)))
                hide(R(NSRange(location: m.range.location, length: 2)), in: lineRange)
                hide(R(NSRange(location: m.range.upperBound - 2, length: 2)), in: lineRange)
            }
            // <span style="…">文字</span>：不在编辑时隐藏标签、按样式显示；空的（色块）画成小方块
            if line.contains("<span") {
                for m in NoteInlineStyle.span.matches(in: line, range: lr) where !inCode(m.range) && !isActive(lineRange) {
                    let st = NoteInlineStyle.parse((line as NSString).substring(with: m.range(at: 2)))
                    let full = R(m.range)
                    if m.range(at: 3).length == 0 {
                        guard let img = NoteInlineStyle.swatch(st, fontSize: baseSize) else { continue }
                        ts.addAttribute(.mdEmbed, value: MDEmbed(image: img, size: img.size, rounded: false, descent: 1), range: NSRange(location: full.location, length: 1))
                        ts.addAttribute(.mdHidden, value: true, range: NSRange(location: full.location + 1, length: full.length - 1))
                        continue
                    }
                    if st.isEmpty { continue }
                    let body = R(m.range(at: 3))
                    var attrs: [NSAttributedString.Key: Any] = [:]
                    if let c = st.color { attrs[.foregroundColor] = c }
                    if let b = st.background { attrs[.backgroundColor] = b }
                    if st.bold || st.italic { attrs[.font] = font(st.bold ? .semibold : .regular, italic: st.italic) }
                    if st.underline { attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue }
                    if st.strike { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
                    ts.addAttributes(attrs, range: body)
                    ts.addAttribute(.mdHidden, value: true, range: NSRange(location: full.location, length: body.location - full.location))
                    ts.addAttribute(.mdHidden, value: true, range: NSRange(location: body.upperBound, length: full.upperBound - body.upperBound))
                }
            }
            // 脚注定义 [^1]: …
            if line.hasPrefix("[^"), let m = Self.footnoteDef.firstMatch(in: line, range: lr) {
                ts.addAttributes([.foregroundColor: second, .font: font(scale: 0.88)], range: lineRange)
                ts.addAttributes([.foregroundColor: accent, .font: font(.semibold, scale: 0.8)], range: R(m.range(at: 1)))
            }
            for m in Self.footnoteRef.matches(in: line, range: lr) where !inCode(m.range) {
                if m.range.location == 0 && line.hasPrefix("[^") && Self.footnoteDef.firstMatch(in: line, range: lr) != nil { continue }
                let name = (line as NSString).substring(with: m.range(at: 1))
                ts.addAttributes([.foregroundColor: accent, .font: font(.semibold, scale: 0.7), .baselineOffset: baseSize * 0.35, .mdFootnote: name], range: R(m.range))
                hide(R(NSRange(location: m.range.location, length: 2)), in: lineRange)
                hide(R(NSRange(location: m.range.upperBound - 1, length: 1)), in: lineRange)
            }
            if line.contains("%%") {
                for m in Self.comment.matches(in: line, range: lr) where !inCode(m.range) {
                    if isActive(lineRange) { ts.addAttributes([.foregroundColor: dim, .font: font(scale: 0.88)], range: R(m.range)) }
                    else { ts.addAttribute(.mdHidden, value: true, range: R(m.range)) }
                }
            }
            // 行内公式 $…$：不在编辑时画成公式
            if line.contains("$") {
                let editing = isActive(lineRange)
                for m in Self.inlineMath.matches(in: line, range: lr) where !inCode(m.range) {
                    let tex = (line as NSString).substring(with: m.range(at: 1))
                    if !editing, let r = MathRenderer.render(tex, fontSize: baseSize, color: resolvedInk, display: false, serif: true) {
                        let full = R(m.range)
                        ts.addAttribute(.mdEmbed, value: MDEmbed(image: r.image, size: r.image.size, rounded: false, descent: r.descent), range: NSRange(location: full.location, length: 1))
                        ts.addAttribute(.mdHidden, value: true, range: NSRange(location: full.location + 1, length: full.length - 1))
                    } else {
                        ts.addAttributes([.font: font(scale: 0.9, family: .mono), .foregroundColor: second], range: R(m.range))
                    }
                }
            }
            for m in Self.tag.matches(in: line, range: lr) where !inCode(m.range) {
                let t = (line as NSString).substring(with: m.range)
                if t.dropFirst().allSatisfy(\.isNumber) { continue }
                ts.addAttributes([.foregroundColor: accent, .backgroundColor: accent.withAlphaComponent(0.1), .mdTag: String(t.drop(while: { $0 == "#" || $0.isWhitespace }))], range: R(m.range))
            }
        }
        CJKTypesetting.apply(to: ts)
        ts.endEditing()
    }
}

/// 中文排版收尾（编辑器和嵌入卡片共用）：
/// - 正文两端对齐（代码等宽字体除外；段落最后一行不拉伸，标题这类单行不受影响）
/// - 换行时避免最后一行只剩一两个字（lineBreakStrategy .pushOut）
/// - 标点挤压：两个全角标点挨在一起时，前一个收掉半个字宽（「」，」→ 不再空出一整格）
enum CJKTypesetting {
    /// 字面右半边是空白的标点（收尾的）和左半边是空白的（开头的）
    private static let closing: Set<Character> = ["，", "。", "、", "；", "：", "！", "？", "」", "』", "）", "》", "〉", "】", "〕", "〗", "”", "’"]
    private static let opening: Set<Character> = ["「", "『", "（", "《", "〈", "【", "〔", "〖", "“", "‘"]

    static func apply(to ts: NSTextStorage) {
        let ns = ts.string as NSString
        let full = NSRange(location: 0, length: ns.length)
        guard full.length > 0 else { return }

        // 段落样式：没有的补一个默认的，再统一加上对齐和换行策略
        var spans: [(NSRange, NSParagraphStyle?)] = []
        ts.enumerateAttribute(.paragraphStyle, in: full) { v, r, _ in spans.append((r, v as? NSParagraphStyle)) }
        for (span, v) in spans {
            // 一个样式区间可能跨好几段：逐段判断，代码段（从头到尾都是等宽字体）不两端对齐，免得空格被拉开
            ns.enumerateSubstrings(in: span, options: [.byParagraphs, .substringNotRequired]) { _, _, r, _ in
                let p = (v ?? NSParagraphStyle.default).mutableCopy() as! NSMutableParagraphStyle
                p.lineBreakStrategy = .pushOut
                // 西文单词可以断字（加连字符），少留空白；有代码的段落不断，免得把代码断开
                if !hasMono(ts, r) { p.hyphenationFactor = 0.8 }
                if (p.alignment == .natural || p.alignment == .left), shouldJustify(ts, ns, r) {
                    p.alignment = .justified
                }
                ts.addAttribute(.paragraphStyle, value: p, range: r)
            }
        }

        // 标点挤压
        var prev: (Character, Int)?
        var i = 0
        for ch in ts.string {
            let len = String(ch).utf16.count
            if let (pc, pi) = prev, closing.contains(pc) || opening.contains(pc), closing.contains(ch) || opening.contains(ch),
               !isMono(ts, at: pi), ts.attribute(.mdHidden, at: pi, effectiveRange: nil) == nil {
                let size = (ts.attribute(.font, at: pi, effectiveRange: nil) as? UIFont)?.pointSize ?? 16
                ts.addAttribute(.kern, value: -size * 0.5, range: NSRange(location: pi, length: 1))
            }
            prev = (ch, i)
            i += len
        }
    }

    /// 两端对齐只给中文为主、没有长串代码的段落：西文和长代码不能在中间断开，
    /// 两端对齐会把一行里的空格（甚至字母之间）拉得很开，靠左对齐反而好看
    private static func shouldJustify(_ ts: NSTextStorage, _ ns: NSString, _ r: NSRange) -> Bool {
        guard r.length > 0 else { return false }
        // 代码段（从头到尾都是等宽字体）
        if isMono(ts, at: r.location) && isMono(ts, at: r.location + r.length - 1) { return false }
        // 有一段较长的等宽文字（行内代码）
        var longCode = false
        ts.enumerateAttribute(.font, in: r) { v, sub, stop in
            if sub.length >= 16, let f = v as? UIFont, isMonoFont(f) { longCode = true; stop.pointee = true }
        }
        if longCode { return false }
        // 中文和西文字母各多少：一个汉字大约顶一个西文单词（4～5 个字母）
        // 再看有没有不能断开的长西文串（accent1→accent6、文件路径、网址）：放不下时整串挪到下一行，
        // 上一行两端对齐就会把字距拉得很开
        var cjk = 0, latin = 0, run = 0, longest = 0
        for scalar in ns.substring(with: r).unicodeScalars {
            let v = scalar.value
            let isCJK = (0x3000...0x9FFF).contains(v) || (0xF900...0xFAFF).contains(v) || (0xFF00...0xFFEF).contains(v) || (0xAC00...0xD7AF).contains(v)
            if isCJK { cjk += 1 }
            if (0x41...0x5A).contains(v) || (0x61...0x7A).contains(v) || (0xC0...0x24F).contains(v) { latin += 1 }
            if isCJK || CharacterSet.whitespacesAndNewlines.contains(scalar) { run = 0 } else { run += 1; longest = max(longest, run) }
        }
        return cjk * 4 >= latin && longest < 12
    }

    private static func hasMono(_ ts: NSTextStorage, _ r: NSRange) -> Bool {
        var found = false
        ts.enumerateAttribute(.font, in: r) { v, _, stop in
            if let f = v as? UIFont, isMonoFont(f) { found = true; stop.pointee = true }
        }
        return found
    }

    private static func isMonoFont(_ f: UIFont) -> Bool {
        f.fontDescriptor.symbolicTraits.contains(.traitMonoSpace)
            || f.familyName == monoFamily
            || f.fontName.localizedCaseInsensitiveContains("mono")
    }

    private static func isMono(_ ts: NSTextStorage, at i: Int) -> Bool {
        guard i < ts.length, let f = ts.attribute(.font, at: i, effectiveRange: nil) as? UIFont else { return false }
        // 自带的等宽字体不一定标了 monoSpace（还带中文回退），按字体族认
        return isMonoFont(f)
    }

    private static let monoFamily = Typography.uiFont(.mono, .regular, italic: false, size: 12).familyName
}

/// 隐藏带 mdHidden 的字形；带 mdEmbed 的字符变成占位（大小 = 嵌入块大小），由 EmbedLayoutManager 画出来
final class HidingLayoutDelegate: NSObject, NSLayoutManagerDelegate {
    func layoutManager(_ layoutManager: NSLayoutManager, shouldGenerateGlyphs glyphs: UnsafePointer<CGGlyph>,
                       properties props: UnsafePointer<NSLayoutManager.GlyphProperty>, characterIndexes charIndexes: UnsafePointer<Int>,
                       font aFont: UIFont, forGlyphRange glyphRange: NSRange) -> Int {
        guard let ts = layoutManager.textStorage else { return 0 }
        let n = glyphRange.length
        var out = [NSLayoutManager.GlyphProperty](repeating: [], count: n)
        var any = false
        for i in 0..<n {
            var p = props[i]
            let ci = charIndexes[i]
            if ci < ts.length {
                if ts.attribute(.mdEmbed, at: ci, effectiveRange: nil) != nil { p = .controlCharacter; any = true }
                else if ts.attribute(.mdHidden, at: ci, effectiveRange: nil) != nil { p.insert(.null); any = true }
            }
            out[i] = p
        }
        guard any else { return 0 }
        out.withUnsafeBufferPointer { layoutManager.setGlyphs(glyphs, properties: $0.baseAddress!, characterIndexes: charIndexes, font: aFont, forGlyphRange: glyphRange) }
        return n
    }

    func layoutManager(_ layoutManager: NSLayoutManager, shouldUse action: NSLayoutManager.ControlCharacterAction,
                       forControlCharacterAt charIndex: Int) -> NSLayoutManager.ControlCharacterAction {
        if let ts = layoutManager.textStorage, charIndex < ts.length, ts.attribute(.mdEmbed, at: charIndex, effectiveRange: nil) != nil {
            return .whitespace
        }
        return action
    }

    func layoutManager(_ layoutManager: NSLayoutManager, boundingBoxForControlGlyphAt glyphIndex: Int, for textContainer: NSTextContainer,
                       proposedLineFragment proposedRect: CGRect, glyphPosition: CGPoint, characterIndex charIndex: Int) -> CGRect {
        guard let ts = layoutManager.textStorage, charIndex < ts.length,
              let e = ts.attribute(.mdEmbed, at: charIndex, effectiveRange: nil) as? MDEmbed else { return .zero }
        // 宽度不能超过一行实际能放的宽度：列表项等有缩进时，按整行宽度给会永远放不下，排版器一直换行重试（卡死）
        let w = e.fittedWidth(lineWidth: proposedRect.width, style: ts.attribute(.paragraphStyle, at: charIndex, effectiveRange: nil) as? NSParagraphStyle)
        let k = w / max(e.size.width, 1)
        return CGRect(x: 0, y: 0, width: w, height: (e.size.height - e.descent) * k)
    }
}

/// 在占位字形的位置画嵌入的图片 / 表格；提示框画整行底色和左边竖条
final class EmbedLayoutManager: NSLayoutManager {
    private var backgroundOrigin: CGPoint = .zero

    /// 行内代码跨行时，系统会把底色从行首（包括列表的缩进）铺到行尾：改成每行只画在字上
    override func fillBackgroundRectArray(_ rectArray: UnsafePointer<CGRect>, count rectCount: Int, forCharacterRange charRange: NSRange, color: UIColor) {
        guard let ts = textStorage, charRange.length > 0, charRange.location < ts.length,
              ts.attribute(.mdInlineCode, at: charRange.location, effectiveRange: nil) != nil else {
            super.fillBackgroundRectArray(rectArray, count: rectCount, forCharacterRange: charRange, color: color)
            return
        }
        let glyphs = glyphRange(forCharacterRange: charRange, actualCharacterRange: nil)
        var rects: [CGRect] = []
        enumerateLineFragments(forGlyphRange: glyphs) { _, _, container, lineGlyphs, _ in
            let g = NSIntersectionRange(lineGlyphs, glyphs)
            guard g.length > 0 else { return }
            rects.append(self.boundingRect(forGlyphRange: g, in: container).offsetBy(dx: self.backgroundOrigin.x, dy: self.backgroundOrigin.y))
        }
        guard !rects.isEmpty else { return }
        rects.withUnsafeBufferPointer { buf in
            super.fillBackgroundRectArray(buf.baseAddress!, count: buf.count, forCharacterRange: charRange, color: color)
        }
    }

    override func drawBackground(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        backgroundOrigin = origin
        if let ts = textStorage, let ctx = UIGraphicsGetCurrentContext() {
            let chars = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
            ts.enumerateAttribute(.mdCallout, in: chars) { value, range, _ in
                guard let color = value as? UIColor else { return }
                let glyphs = glyphRange(forCharacterRange: range, actualCharacterRange: nil)
                enumerateLineFragments(forGlyphRange: glyphs) { rect, _, _, _, _ in
                    guard rect.height > 0.5 else { return }
                    let r = rect.offsetBy(dx: origin.x, dy: origin.y)
                    ctx.setFillColor(color.withAlphaComponent(0.1).cgColor)
                    ctx.fill(r)
                    ctx.setFillColor(color.withAlphaComponent(0.8).cgColor)
                    ctx.fill(CGRect(x: r.minX, y: r.minY, width: 3, height: r.height))
                }
            }
        }
        super.drawBackground(forGlyphRange: glyphsToShow, at: origin)
    }

    override func drawGlyphs(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        super.drawGlyphs(forGlyphRange: glyphsToShow, at: origin)
        guard let ts = textStorage else { return }
        let chars = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
        // 列表标记：画在原标记（透明）的位置，基线对齐正文
        ts.enumerateAttribute(.mdListMark, in: chars) { value, range, _ in
            guard let mk = value as? MDListMark else { return }
            let g = glyphIndexForCharacter(at: range.location)
            guard g < numberOfGlyphs else { return }
            let line = lineFragmentRect(forGlyphAt: g, effectiveRange: nil)
            let loc = location(forGlyphAt: g)
            let f = mk.text.attribute(.font, at: 0, effectiveRange: nil) as? UIFont
            let baseline = origin.y + line.minY + loc.y
            mk.text.draw(at: CGPoint(x: origin.x + line.minX + loc.x, y: baseline - mk.raise - (f?.ascender ?? 0)))
        }
        ts.enumerateAttribute(.mdEmbed, in: chars) { value, range, _ in
            guard let e = value as? MDEmbed else { return }
            let g = glyphIndexForCharacter(at: range.location)
            guard g < numberOfGlyphs else { return }
            let line = lineFragmentRect(forGlyphAt: g, effectiveRange: nil)
            let loc = location(forGlyphAt: g)
            let w = e.fittedWidth(lineWidth: line.width, style: ts.attribute(.paragraphStyle, at: range.location, effectiveRange: nil) as? NSParagraphStyle)
            let k = w / max(e.size.width, 1)
            let h = e.size.height * k
            let rect = CGRect(x: origin.x + line.minX + loc.x, y: origin.y + line.minY + loc.y - h + e.descent * k, width: w, height: h)
            guard let ctx = UIGraphicsGetCurrentContext() else { e.image.draw(in: rect); return }
            ctx.saveGState()
            if e.rounded { UIBezierPath(roundedRect: rect, cornerRadius: 8).addClip() }
            e.image.draw(in: rect)
            ctx.restoreGState()
        }
    }
}

/// 嵌入的笔记（![[笔记#标题]]）画成图片：用同一套排版（MarkdownStyler + 隐藏标记）排好，加上标题栏
enum MDSnippetRenderer {
    private static let cache = NSCache<NSString, UIImage>()

    static func image(title: String, markdown: String, width: CGFloat, styler: MarkdownStyler, traits: UITraitCollection,
                      image: @escaping (String) -> UIImage?) -> UIImage? {
        guard width > 80 else { return nil }
        let dark = traits.userInterfaceStyle == .dark
        let key = "\(title)|\(Int(width))|\(styler.baseSize)|\(styler.family)|\(dark)|\(markdown)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let padX: CGFloat = 14, headH: CGFloat = 30, maxH: CGFloat = 640
        var st = styler
        st.baseSize = styler.baseSize * 0.94
        st.width = width - padX * 2
        st.traits = traits
        let ts = NSTextStorage(string: markdown.trimmingCharacters(in: .whitespacesAndNewlines))
        let lm = EmbedLayoutManager()
        let hider = HidingLayoutDelegate()
        lm.delegate = hider
        let tc = NSTextContainer(size: CGSize(width: st.width, height: .greatestFiniteMagnitude))
        tc.lineFragmentPadding = 0
        ts.addLayoutManager(lm)
        lm.addTextContainer(tc)
        var out: UIImage?
        traits.performAsCurrent {
            // 嵌入里的嵌入不再展开（只显示链接）
            st.apply(to: ts, active: NSRange(location: NSNotFound, length: 0), exists: { _ in true }, image: image, embed: { _ in nil })
            lm.ensureLayout(for: tc)
            let used = lm.usedRect(for: tc)
            let bodyH = min(ceil(used.height) + 12, maxH)
            let size = CGSize(width: width, height: headH + bodyH)
            let fmt = UIGraphicsImageRendererFormat()
            fmt.scale = UIScreen.main.scale
            out = UIGraphicsImageRenderer(size: size, format: fmt).image { ctx in
                let g = ctx.cgContext
                let box = CGRect(origin: .zero, size: size).insetBy(dx: 0.5, dy: 0.5)
                let path = UIBezierPath(roundedRect: box, cornerRadius: 8)
                UIColor(Theme.card).resolvedColor(with: traits).setFill()
                path.fill()
                UIColor(Theme.hairline).resolvedColor(with: traits).setStroke()
                path.lineWidth = 1
                path.stroke()
                g.saveGState()
                path.addClip()
                UIColor.tintColor.resolvedColor(with: traits).setFill()
                g.fill(CGRect(x: 0, y: 0, width: 3, height: size.height))
                UIColor(Theme.hairline).resolvedColor(with: traits).setFill()
                g.fill(CGRect(x: 0, y: headH, width: size.width, height: 1 / fmt.scale))
                let t = NSAttributedString(string: title, attributes: [
                    .font: UIFont.systemFont(ofSize: styler.baseSize * 0.78, weight: .semibold),
                    .foregroundColor: UIColor.tintColor.resolvedColor(with: traits),
                ])
                t.draw(with: CGRect(x: padX, y: (headH - t.size().height) / 2, width: width - padX * 2, height: headH), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], context: nil)
                g.clip(to: CGRect(x: 0, y: headH, width: size.width, height: bodyH))
                let range = lm.glyphRange(for: tc)
                let origin = CGPoint(x: padX, y: headH + 6)
                lm.drawBackground(forGlyphRange: range, at: origin)
                lm.drawGlyphs(forGlyphRange: range, at: origin)
                g.restoreGState()
            }
        }
        if let out { cache.setObject(out, forKey: key) }
        return out
    }
}

/// 把 Markdown 表格画成图片
enum MDTableRenderer {
    private static let cache = NSCache<NSString, UIImage>()
    /// 单元格里链接文字的标记（替换后再按它切分）
    private static let mark: Character = "\u{1}"

    static func cells(_ row: String) -> [String] {
        var s = row.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") && !s.hasSuffix("\\|") { s.removeLast() }
        var out: [String] = []
        var cur = ""
        var escaped = false
        var inCode = false
        for ch in s {
            if escaped { if ch != "|" { cur.append("\\") }; cur.append(ch); escaped = false; continue }
            if ch == "\\" { escaped = true; continue }
            if ch == "`" { inCode.toggle() }
            if ch == "|" && !inCode { out.append(cur); cur = ""; continue }
            cur.append(ch)
        }
        out.append(cur)
        return out.map { $0.trimmingCharacters(in: .whitespaces) }
    }

    /// 去掉单元格里的行内标记（加粗、行内代码、链接），返回带样式的文字
    static func cellText(_ raw: String, font: UIFont, bold: UIFont, mono: UIFont, color: UIColor, accent: UIColor) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let m = String(mark)
        var s = raw.replacingOccurrences(of: "<br>", with: "\n").replacingOccurrences(of: "<br/>", with: "\n")
        // [[目标|别名]] → 别名，[文字](地址) → 文字
        s = MarkdownStyler.wiki.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: m + "$2" + m)
        s = MarkdownStyler.link.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: m + "$2" + m)
        var bolding = false, coding = false, linking = false
        var buf = ""
        func flush() {
            guard !buf.isEmpty else { return }
            var t = buf
            if linking, let bar = t.firstIndex(of: "|") { t = String(t[t.index(after: bar)...]) }
            out.append(NSAttributedString(string: t, attributes: [.font: coding ? mono : (bolding ? bold : font), .foregroundColor: linking ? accent : color]))
            buf = ""
        }
        var i = s.startIndex
        while i < s.endIndex {
            let rest = s[i...]
            if s[i] == mark { flush(); linking.toggle(); i = s.index(after: i); continue }
            if !coding && (rest.hasPrefix("**") || rest.hasPrefix("__")) { flush(); bolding.toggle(); i = s.index(i, offsetBy: 2); continue }
            if s[i] == "`" { flush(); coding.toggle(); i = s.index(after: i); continue }
            buf.append(s[i])
            i = s.index(after: i)
        }
        flush()
        return out
    }

    static func image(rows: [String], width: CGFloat, base: CGFloat, family: FontFamily, traits: UITraitCollection) -> UIImage? {
        guard rows.count >= 2, width > 40 else { return nil }
        let dark = traits.userInterfaceStyle == .dark
        let key = "\(rows.joined(separator: "\n"))#\(Int(width))#\(base)#\(family)#\(dark)" as NSString
        if let img = cache.object(forKey: key) { return img }

        let aligns: [NSTextAlignment] = cells(rows[1]).map { c in
            let l = c.hasPrefix(":"), r = c.hasSuffix(":")
            return l && r ? .center : (r ? .right : .left)
        }
        var head = cells(rows[0])
        var body = Array(rows.dropFirst(2).map(cells))
        let cols = max(head.count, aligns.count)
        guard cols > 0 else { return nil }
        // 以「=」开头的单元格是公式：显示计算结果（蓝色，出错红色）
        var formulaCells = Set<Int>(), errorCells = Set<Int>()
        let rawGrid = [head] + body
        if TableFormula.hasFormula(rawGrid) {
            let vals = TableFormula.evaluate(rawGrid)
            for (r, row) in rawGrid.enumerated() {
                for (c, cell) in row.enumerated() where TableFormula.isFormula(cell) {
                    formulaCells.insert(r * 1000 + c)
                    if TableFormula.errors.contains(vals[r][c]) { errorCells.insert(r * 1000 + c) }
                }
            }
            head = vals[0]
            body = Array(vals.dropFirst())
        }

        let size = base * 0.88
        let font = Typography.uiFont(family, .regular, italic: false, size: size)
        let bold = Typography.uiFont(family, .semibold, italic: false, size: size)
        let mono = Typography.uiFont(.mono, .regular, italic: false, size: size * 0.92)
        let ink = UIColor(Theme.ink).resolvedColor(with: traits)
        let accent = UIColor.tintColor.resolvedColor(with: traits)
        let gridColor = UIColor(Theme.hairline).resolvedColor(with: traits)
        let headBG = UIColor(Theme.codeBackground).resolvedColor(with: traits)
        let padX: CGFloat = 10, padY: CGFloat = 7

        func attr(_ s: String, header: Bool, col: Int, row: Int) -> NSAttributedString {
            let isF = formulaCells.contains(row * 1000 + col)
            let color = errorCells.contains(row * 1000 + col) ? UIColor.systemRed : isF ? accent : ink
            let a = NSMutableAttributedString(attributedString: isF
                ? NSAttributedString(string: s, attributes: [.font: header ? bold : font, .foregroundColor: color])
                : cellText(s, font: header ? bold : font, bold: bold, mono: mono, color: ink, accent: accent))
            let p = NSMutableParagraphStyle()
            p.alignment = col < aligns.count ? aligns[col] : .left
            if isF, col >= aligns.count || aligns[col] == .left, Double(s) != nil { p.alignment = .right }
            p.lineBreakMode = .byWordWrapping
            a.addAttribute(.paragraphStyle, value: p, range: NSRange(location: 0, length: a.length))
            return a
        }
        let grid: [[NSAttributedString]] = [(0..<cols).map { attr($0 < head.count ? head[$0] : "", header: true, col: $0, row: 0) }]
            + body.enumerated().map { ri, r in (0..<cols).map { attr($0 < r.count ? r[$0] : "", header: false, col: $0, row: ri + 1) } }
        func measure(_ a: NSAttributedString, _ w: CGFloat) -> CGSize {
            a.boundingRect(with: CGSize(width: w, height: 100_000), options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil).size
        }

        // 列宽：自然宽度；总宽超出时把超出 56 的部分按比例压缩（文字换行）
        var natural = [CGFloat](repeating: 24, count: cols)
        for r in grid { for c in 0..<cols { natural[c] = max(natural[c], ceil(measure(r[c], 100_000).width) + padX * 2) } }
        var widths = natural
        if natural.reduce(0, +) > width {
            let minW: CGFloat = 56
            let floorSum = natural.map { min($0, minW) }.reduce(0, +)
            let extra = max(width - floorSum, 0)
            let over = natural.map { max($0 - minW, 0) }.reduce(0, +)
            widths = natural.map { min($0, minW) + (over > 0 ? max($0 - minW, 0) * extra / over : 0) }
        }
        let heights: [CGFloat] = grid.map { r in
            max((0..<cols).map { ceil(measure(r[$0], widths[$0] - padX * 2).height) }.max() ?? 0, font.lineHeight) + padY * 2
        }
        let tableW = widths.reduce(0, +), tableH = heights.reduce(0, +)
        let fmt = UIGraphicsImageRendererFormat()
        fmt.scale = UIScreen.main.scale
        let rendered = UIGraphicsImageRenderer(size: CGSize(width: ceil(tableW) + 1, height: ceil(tableH) + 1), format: fmt).image { ctx in
            let g = ctx.cgContext
            headBG.setFill()
            g.fill(CGRect(x: 0.5, y: 0.5, width: tableW, height: heights[0]))
            var y: CGFloat = 0.5
            for (ri, r) in grid.enumerated() {
                var x: CGFloat = 0.5
                for c in 0..<cols {
                    r[c].draw(with: CGRect(x: x + padX, y: y + padY, width: widths[c] - padX * 2, height: heights[ri] - padY * 2),
                              options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
                    x += widths[c]
                }
                y += heights[ri]
            }
            // 网格线
            gridColor.setStroke()
            g.setLineWidth(1)
            g.stroke(CGRect(x: 0.5, y: 0.5, width: tableW, height: tableH))
            var yy: CGFloat = 0.5
            for h in heights.dropLast() { yy += h; g.move(to: CGPoint(x: 0.5, y: yy)); g.addLine(to: CGPoint(x: tableW + 0.5, y: yy)) }
            var xx: CGFloat = 0.5
            for w in widths.dropLast() { xx += w; g.move(to: CGPoint(x: xx, y: 0.5)); g.addLine(to: CGPoint(x: xx, y: tableH + 0.5)) }
            g.strokePath()
        }
        // 列太多、压缩后仍放不下：整体缩小（EmbedLayoutManager 按可用宽度等比画）
        TableGeometry.set(TableGeometry(widths: widths, heights: heights), for: rendered)
        cache.setObject(rendered, forKey: key)
        return rendered
    }
}

/// 编辑器里显示的图片：本地文件同步读缩略图，网络图片异步下载，下载完发通知让编辑器重排
final class EmbedImages {
    static let shared = EmbedImages()
    static let didLoad = Notification.Name("ardelva.embedImageLoaded")
    private let cache = NSCache<NSString, UIImage>()
    private var loading = Set<String>()
    private var failed = Set<String>()

    func image(_ url: URL, maxWidth: CGFloat) -> UIImage? {
        let px = max(maxWidth, 420) * UIScreen.main.scale
        let key = "\(url.absoluteString)#\(Int(px))"
        if let i = cache.object(forKey: key as NSString) { return i }
        // SVG：ImageIO 不认，在屏幕外的网页里画好再截图（异步，画好后通知重排）
        if url.isFileURL, url.pathExtension.lowercased() == "svg" {
            guard !loading.contains(key), !failed.contains(key) else { return nil }
            loading.insert(key)
            Task { @MainActor [weak self] in
                let img = await SVGRasterizer.shared.render(url, maxWidth: max(maxWidth, 320))
                guard let self else { return }
                self.loading.remove(key)
                if let img {
                    self.cache.setObject(img, forKey: key as NSString)
                    NotificationCenter.default.post(name: Self.didLoad, object: nil)
                } else {
                    self.failed.insert(key)
                }
            }
            return nil
        }
        if url.isFileURL {
            guard let i = Self.thumbnail(CGImageSourceCreateWithURL(url as CFURL, nil), maxPixel: px) else { return nil }
            cache.setObject(i, forKey: key as NSString)
            return i
        }
        guard !loading.contains(key), !failed.contains(key) else { return nil }
        loading.insert(key)
        Task { @MainActor [weak self] in
            let data = try? await URLSession.shared.data(from: url).0
            let img = data.flatMap { Self.thumbnail(CGImageSourceCreateWithData($0 as CFData, nil), maxPixel: px) }
            guard let self else { return }
            self.loading.remove(key)
            if let img {
                self.cache.setObject(img, forKey: key as NSString)
                NotificationCenter.default.post(name: Self.didLoad, object: nil)
            } else {
                self.failed.insert(key)
            }
        }
        return nil
    }

    /// 本地图片按显示宽度解码（大照片不整张进内存）
    static func thumbnail(_ src: CGImageSource?, maxPixel: CGFloat) -> UIImage? {
        guard let src else { return nil }
        var opts: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                     kCGImageSourceThumbnailMaxPixelSize: max(Int(maxPixel), 64), kCGImageSourceShouldCacheImmediately: true,
                                     kCGImageSourceShouldCache: false]
        // 很大的图（拼接的长图、相机原图）先按 2/4/8 倍抽样解码：不然要先把整张解进内存，几亿像素会让 App 被系统杀掉
        if let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
           let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int {
            let longest = CGFloat(max(w, h))
            var factor = 1
            while factor < 8, longest / CGFloat(factor * 2) >= max(maxPixel, 64) { factor *= 2 }
            if factor > 1 { opts[kCGImageSourceSubsampleFactor] = factor }
        }
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        return UIImage(cgImage: cg, scale: UIScreen.main.scale, orientation: .up)
    }
}

// MARK: - SwiftUI 包装

/// 宽度或深浅色变了要重排（嵌入块按宽度缩放、表格按配色画）
final class NoteUITextView: UITextView {
    var onLayoutChange: (() -> Void)?
    /// 不滚动、高度随内容时（对话回复）：内容高度变了告诉外面
    var onContentHeight: ((CGFloat) -> Void)?
    private var lastHeight: CGFloat = -1

    /// 一秒内报了多少次高度：超过上限就先停（防止「高度变 → 改尺寸 → 重排 → 高度又变」来回振荡把主线程占满）
    private var reportWindow = Date.distantPast
    private var reportCount = 0
    /// 不在屏幕上时收到图片画好的通知：等回到屏幕上再重排
    var needsRestyle = false

    func reportHeight() {
        guard let onContentHeight, bounds.width > 1 else { return }
        // 直接量排好的文字（sizeThatFits 会临时改文字容器的尺寸，又触发一次排版和 layoutSubviews）
        layoutManager.ensureLayout(for: textContainer)
        let used = layoutManager.usedRect(for: textContainer).height
        let h = ceil(used + textContainerInset.top + textContainerInset.bottom)
        guard abs(h - lastHeight) > 0.5 else { return }
        let now = Date()
        if now.timeIntervalSince(reportWindow) > 1 { reportWindow = now; reportCount = 0 }
        reportCount += 1
        guard reportCount <= 12 else { return }
        lastHeight = h
        DispatchQueue.main.async { onContentHeight(h) }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil, needsRestyle {
            needsRestyle = false
            onLayoutChange?()
        }
    }
    /// 硬件键盘 Tab / Shift+Tab：列表项缩进 / 退回一级；返回 false 表示不是列表（Tab 照旧输入制表符）
    var onIndentKey: ((Bool) -> Bool)?
    private var lastWidth: CGFloat = 0

    override var keyCommands: [UIKeyCommand]? {
        let tab = UIKeyCommand(input: "\t", modifierFlags: [], action: #selector(tabKey))
        let back = UIKeyCommand(input: "\t", modifierFlags: .shift, action: #selector(shiftTabKey))
        for c in [tab, back] { c.wantsPriorityOverSystemBehavior = true }
        return (super.keyCommands ?? []) + [tab, back]
    }

    @objc private func tabKey() {
        if markedTextRange == nil, onIndentKey?(true) == true { return }
        insertText("\t")
    }

    @objc private func shiftTabKey() {
        guard markedTextRange == nil else { return }
        _ = onIndentKey?(false)
    }

    /// 粘贴网页内容：转成 Markdown（列表、粗体、标题等保留）；在代码块里或剪贴板没有网页内容时照常粘贴
    override func paste(_ sender: Any?) {
        if !inCodeBlock(at: selectedRange.location), let md = PasteHTML.markdownFromPasteboard() {
            insertText(md)
            return
        }
        super.paste(sender)
    }

    /// 光标前面的 ``` / ~~~ 围栏是奇数个：在代码块里
    private func inCodeBlock(at loc: Int) -> Bool {
        let before = (text as NSString).substring(to: min(loc, (text as NSString).length))
        var open = false
        for line in before.components(separatedBy: "\n") {
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("```") || t.hasPrefix("~~~") { open.toggle() }
        }
        return open
    }

    /// 上一次的顶部留白（安全区 + 面包屑等顶栏）
    private var lastTopInset: CGFloat?

    /// 打开后顶上才出现面包屑、建议栏时留白变大：原来停在最上面的话，继续停在最上面（不然开头的属性卡片被盖住一截）
    override func adjustedContentInsetDidChange() {
        super.adjustedContentInsetDidChange()
        let top = adjustedContentInset.top
        defer { lastTopInset = top }
        guard let old = lastTopInset, abs(old - top) > 0.5, contentOffset.y <= -old + 1 else { return }
        contentOffset.y = -top
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        reportHeight()
        if abs(bounds.width - lastWidth) > 0.5 {
            lastWidth = bounds.width
            DispatchQueue.main.async { [weak self] in self?.onLayoutChange?() }
        }
    }

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        if previous?.hasDifferentColorAppearance(comparedTo: traitCollection) == true { onLayoutChange?() }
    }
}

/// 编辑器跳转：到「标题 / ^块ID」或某个位置（UTF-16 偏移）
struct NoteJump: Equatable {
    /// cursor：把光标放到这里并开始编辑（新建自模板时 {{cursor}} 的位置）
    /// apply：助理写回的改动接受后，整篇换成新内容（只替换变了的部分，可以撤销，选中改过的地方）
    /// insert：在光标处插入文字（插入的图片等）
    enum Target: Equatable { case sub(String), offset(Int), cursor(Int), apply(String), insert(String) }
    var target: Target
    var n: Int
}

struct NoteTextEditor: UIViewRepresentable {
    @Binding var text: String
    var names: () -> [String]
    var exists: (String) -> Bool
    var onOpenLink: (String) -> Void
    var onPickImage: () -> Void
    /// 图片地址（![[名字]] 的名字、![](地址) 的地址）→ 本地文件或网址；找不到返回 nil
    var imageURL: (String) -> URL? = { _ in nil }
    /// 外部（同步）改了内容时加一：重新载入
    var reloadToken: Int
    /// 跳到某个标题 / 段落 / 位置（n 变了就跳一次）
    var jump: NoteJump? = nil
    /// 「[[目标#」补全用：目标笔记的内容；isSelf = 就是正在编辑的这篇
    var linkedContent: (String) -> (text: String, path: String, isSelf: Bool)? = { _ in nil }
    /// 给另一篇笔记的某一行所在段落加块 ID（路径、行号、ID）
    var onAddBlockId: (String, Int, String) -> Void = { _, _, _ in }
    /// ![[笔记#标题]] → （标题栏文字, 要显示的内容）；不是笔记返回 nil
    var embedContent: (String) -> (title: String, markdown: String)? = { _ in nil }
    /// ![[页面.html]] / ![[图.svg]] → （要显示的网页, 标题）
    var webContent: (String) -> (html: String, title: String)? = { _ in nil }
    /// 查询块（tasks / calendar / pages）的结果，Markdown；nil 表示照原样显示代码
    var queryContent: (String, String) -> String? = { _, _ in nil }
    /// 点了网页预览：全屏打开（网页, 标题）
    var onOpenWeb: (String, String) -> Void = { _, _ in }
    /// 点了 #标签
    var onTag: (String) -> Void = { _ in }
    /// 选区变了（插入模板、助理写到这里用）
    var onSelection: (NSRange) -> Void = { _ in }
    /// 点 ✨：打开笔记助理（当前选区记成「写到这里」）；instruction 是「@ai 指令」回车时直接发送的话
    var onAI: (NSRange, String?) -> Void = { _, _ in }
    /// 阅读模式：同样的排版，但不能编辑（全部按排好的样子显示，链接、勾选照常能点）
    var readOnly = false
    /// 对话回复：不滚动、没有边距、高度随内容（通过这个报给外面），不能选中文字（长按留给回复自己的菜单）
    var onContentHeight: ((CGFloat) -> Void)? = nil
    @AppStorage(ReadingFont.storageKey) private var readingFont: ReadingFont = .serif
    @AppStorage(LatinSerif.storageKey) private var latinSerif: LatinSerif = .noto
    @Environment(\.dynamicTypeSize) private var dynamicType

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    /// 高度随内容时：宽度用给的，高度用 onContentHeight 报出去后外面定的（不用 UITextView 的固有大小，免得长行把宽度撑出屏幕）
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard onContentHeight != nil else { return nil }
        return CGSize(width: proposal.width ?? 320, height: proposal.height ?? 20)
    }

    func makeUIView(context: Context) -> UITextView {
        // 自己搭 TextKit 1：EmbedLayoutManager 负责画嵌入的图片和表格
        let storage = NSTextStorage()
        let layout = EmbedLayoutManager()
        storage.addLayoutManager(layout)
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        layout.addTextContainer(container)
        let tv = NoteUITextView(frame: .zero, textContainer: container)
        tv.layoutManager.delegate = context.coordinator.hider
        tv.onLayoutChange = { [weak c = context.coordinator] in c?.restyle() }
        tv.onIndentKey = { [weak c = context.coordinator] inward in c?.indentList(inward) ?? false }
        tv.delegate = context.coordinator
        tv.backgroundColor = .clear
        tv.textContainerInset = UIEdgeInsets(top: 12, left: 20, bottom: 120, right: 20)
        tv.textContainer.lineFragmentPadding = 0
        tv.alwaysBounceVertical = true
        tv.keyboardDismissMode = .interactive
        tv.autocorrectionType = .default
        tv.smartDashesType = .no
        tv.smartQuotesType = .no
        tv.text = text
        // 起始光标放在属性（开头的 --- 块）之后
        tv.selectedRange = NSRange(location: NotePaths.bodyStart(text), length: 0)
        tv.inputAccessoryView = context.coordinator.makeAccessory(for: tv)
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped(_:)))
        tap.delegate = context.coordinator
        tv.addGestureRecognizer(tap)
        // 阅读模式：连续双击 词 → 句 → 段 → 全文
        let double = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTapped(_:)))
        double.numberOfTapsRequired = 2
        double.delegate = context.coordinator
        tv.addGestureRecognizer(double)
        if let report = onContentHeight {
            tv.isScrollEnabled = false
            tv.isSelectable = false
            tv.textContainerInset = .zero
            tv.alwaysBounceVertical = false
            tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            tv.setContentHuggingPriority(.defaultLow, for: .horizontal)
            tv.onContentHeight = report
        }
        context.coordinator.textView = tv
        context.coordinator.observeImages()
        context.coordinator.restyle()
        tv.isEditable = !readOnly
        if !readOnly, text.count < 40 { DispatchQueue.main.async { tv.becomeFirstResponder() } }
        return tv
    }

    func updateUIView(_ tv: UITextView, context: Context) {
        let c = context.coordinator
        c.parent = self
        if tv.isEditable == readOnly {
            tv.isEditable = !readOnly
            if readOnly { tv.resignFirstResponder() }
            c.restyle()
        }
        if c.lastReload != reloadToken {
            c.lastReload = reloadToken
            if tv.text != text {
                let sel = tv.selectedRange
                tv.text = text
                tv.selectedRange = NSRange(location: min(sel.location, (text as NSString).length), length: 0)
                c.restyle()
            }
        }
        if let j = jump, j.n != c.lastJump {
            c.lastJump = j.n
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { c.perform(j.target) }
        }
        // 字号和对话里的正文一样（MarkdownView 用 .body）
        let size = Typography.scaledSize(.body, dynamicType)
        if c.styler.baseSize != size || c.styler.family != readingFont.family || c.lastLatin != latinSerif {
            c.lastLatin = latinSerif
            c.styler.baseSize = size
            c.styler.family = readingFont.family
            c.restyle()
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate, UIGestureRecognizerDelegate, UIAdaptivePresentationControllerDelegate {
        var parent: NoteTextEditor
        weak var textView: UITextView?
        let hider = HidingLayoutDelegate()
        var styler: MarkdownStyler
        var lastReload: Int
        var lastJump: Int?
        /// 上次排版用的西文字体（设置里换了要重排）
        var lastLatin: LatinSerif = LatinSerif.current
        private var activeRange = NSRange(location: 0, length: 0)
        private var activeAtTouch = NSRange(location: NSNotFound, length: 0)
        private var suggestBar = UIStackView()
        /// 键盘上方工具条右侧的撤销 / 重做（不随工具条滚动，能不能用随撤销记录变化）
        private weak var undoButton: UIButton?
        private weak var redoButton: UIButton?
        private var suggestScroll = UIScrollView()

        init(_ p: NoteTextEditor) {
            parent = p
            styler = MarkdownStyler(baseSize: 17, family: .serif)
            lastReload = p.reloadToken
        }

        deinit { NotificationCenter.default.removeObserver(self) }

        /// 网络图片下载完：重排
        func observeImages() {
            NotificationCenter.default.addObserver(self, selector: #selector(imageLoaded), name: EmbedImages.didLoad, object: nil)
            NotificationCenter.default.addObserver(self, selector: #selector(imageLoaded), name: MermaidRenderer.didRender, object: nil)
        }
        /// 图片 / 图表 / 网页截图画好了：合并成一次重排（对话里每条回答都会收到，几张图连着画好时不要每条重排好几遍）；
        /// 不在屏幕上的等回到屏幕上再排
        private var restyleQueued = false
        @objc private func imageLoaded() {
            guard let tv = textView as? NoteUITextView else { restyle(); return }
            // 对话回复里没有图片、代码块（Mermaid、网页、SVG 预览）的，不受影响
            if tv.onContentHeight != nil, !tv.text.contains("```"), !tv.text.contains("![") { return }
            if tv.window == nil { tv.needsRestyle = true; return }
            guard !restyleQueued else { return }
            restyleQueued = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                self?.restyleQueued = false
                self?.restyle()
            }
        }

        private func image(_ src: String) -> UIImage? {
            guard let url = parent.imageURL(src) else { return nil }
            return EmbedImages.shared.image(url, maxWidth: styler.width)
        }

        // MARK: 样式

        func restyle() {
            guard let tv = textView, tv.markedTextRange == nil else { return }   // 输入法正在组字时不动样式
            let ns = tv.text as NSString
            activeRange = tv.isEditable && tv.isFirstResponder ? ns.paragraphRange(for: tv.selectedRange) : NSRange(location: NSNotFound, length: 0)
            let sel = tv.selectedRange
            let w = tv.textContainer.size.width - tv.textContainer.lineFragmentPadding * 2
            styler.width = w > 40 ? w : max(tv.bounds.width - 40, 280)
            styler.traits = tv.traitCollection
            styler.apply(to: tv.textStorage, active: activeRange, exists: parent.exists, image: image, embed: parent.embedContent, web: parent.webContent, query: parent.queryContent)
            tv.layoutManager.invalidateGlyphs(forCharacterRange: NSRange(location: 0, length: ns.length), changeInLength: 0, actualCharacterRange: nil)
            tv.selectedRange = sel
            tv.typingAttributes = [.font: styler.font(), .foregroundColor: UIColor(Theme.ink)]
            (tv as? NoteUITextView)?.reportHeight()
        }

        func textViewDidChange(_ tv: UITextView) {
            // 撤销记录在这次改动之后才更新，下一轮再刷新按钮
            DispatchQueue.main.async { [weak self] in self?.refreshUndo() }
            parent.text = tv.text
            restyle()
            updateSuggestions()
        }

        func textViewDidChangeSelection(_ tv: UITextView) {
            guard tv.markedTextRange == nil else { return }
            // updateUIView 里重排样式、恢复光标也会走到这里：晚一拍再告诉 SwiftUI，不在视图更新中途改状态
            let r = tv.selectedRange
            DispatchQueue.main.async { [weak self] in self?.parent.onSelection(r) }
            let now = (tv.text as NSString).paragraphRange(for: tv.selectedRange)
            if now != activeRange { restyle() }
            updateSuggestions()
        }

        func textViewDidBeginEditing(_ tv: UITextView) { restyle(); refreshUndo() }
        func textViewDidEndEditing(_ tv: UITextView) { restyle(); updateSuggestions() }

        /// 回车时延续列表 / 待办 / 引用
        func textView(_ tv: UITextView, shouldChangeTextIn range: NSRange, replacementText t: String) -> Bool {
            if !listEditing, !applying, tv.markedTextRange == nil {
                // Tab（硬件键盘）：列表项缩进一级，不是列表照旧输入制表符
                if t == "\t" { return !indentList(true) }
                // 删除：删掉了换行或者在有序列表项里删，删完后附近的有序列表重新编号
                if t.isEmpty, range.length > 0 {
                    let ns = tv.text as NSString
                    let lineText = ns.substring(with: ns.lineRange(for: NSRange(location: range.location, length: 0)))
                    if ns.substring(with: range).contains("\n") || NoteLists.parse(lineText.trimmingCharacters(in: .newlines))?.num != nil {
                        let old = tv.text ?? ""
                        let lineNo = Self.lineIndex(of: range.location, in: ns)
                        DispatchQueue.main.async { [weak self, weak tv] in
                            guard let self, let tv, tv.text != old, tv.markedTextRange == nil else { return }
                            self.renumberAfter(tv, old: old, line: lineNo)
                        }
                    }
                }
            }
            guard t == "\n", tv.markedTextRange == nil, !applying else { return true }
            let ns = tv.text as NSString
            // 「@ai 指令」回车：去掉这行文字，在这里执行指令
            let full = ns.lineRange(for: NSRange(location: range.location, length: 0))
            var lineEnd = full.upperBound
            if lineEnd > full.location && ns.character(at: lineEnd - 1) == 10 { lineEnd -= 1 }
            if range.length == 0, range.location == lineEnd {
                let lineText = ns.substring(with: NSRange(location: full.location, length: lineEnd - full.location))
                if let m = Self.aiLine.firstMatch(in: lineText, range: NSRange(location: 0, length: (lineText as NSString).length)) {
                    let instruction = (lineText as NSString).substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespaces)
                    let lr = NSRange(location: full.location, length: lineEnd - full.location)
                    if let s = tv.position(from: tv.beginningOfDocument, offset: lr.location),
                       let e = tv.position(from: tv.beginningOfDocument, offset: lr.upperBound),
                       let r = tv.textRange(from: s, to: e) {
                        tv.replace(r, withText: "")
                        textViewDidChange(tv)
                    }
                    tv.selectedRange = NSRange(location: full.location, length: 0)
                    parent.onAI(tv.selectedRange, instruction)
                    return false
                }
            }
            let line = ns.substring(with: NSRange(location: ns.lineRange(for: NSRange(location: range.location, length: 0)).location,
                                                  length: range.location - ns.lineRange(for: NSRange(location: range.location, length: 0)).location))
            let lr = NSRange(location: 0, length: (line as NSString).length)
            var prefix: String?
            if let m = MarkdownStyler.list.firstMatch(in: line, range: lr) {
                let all = (line as NSString).substring(with: m.range)
                if all.count == line.count {   // 空的列表项：嵌套的退回一级，顶层的回车结束列表
                    if m.range(at: 1).length > 0, range.length == 0, indentList(false) { return false }
                    tv.textStorage.replaceCharacters(in: NSRange(location: range.location - lr.length, length: lr.length), with: "")
                    tv.selectedRange = NSRange(location: range.location - lr.length, length: 0)
                    textViewDidChange(tv)
                    return false
                }
                let indent = (line as NSString).substring(with: m.range(at: 1))
                var marker = (line as NSString).substring(with: m.range(at: 2))
                if let n = Int(marker.dropLast()) {
                    // 有序列表：新的一项编号 +1，后面的项跟着重新编号
                    marker = "\(n + 1)\(marker.last!)"
                    let old = tv.text ?? ""
                    let lineNo = Self.lineIndex(of: range.location, in: ns)
                    insert("\n" + indent + marker + " " + (m.range(at: 3).location != NSNotFound ? "[ ] " : ""))
                    renumberAfter(tv, old: old, line: lineNo)
                    return false
                }
                prefix = indent + marker + " " + (m.range(at: 3).location != NSNotFound ? "[ ] " : "")
            } else if let m = MarkdownStyler.quote.firstMatch(in: line, range: lr) {
                prefix = (line as NSString).substring(with: m.range(at: 1))
            }
            guard let prefix else { return true }
            insert("\n" + prefix)
            return false
        }

        static let aiLine = try! NSRegularExpression(pattern: #"^\s*[@＠][aA][iI][\s:：]+(.+)$"#)
        /// 正在改列表（缩进、切换、重新编号），不要再触发列表处理
        private var listEditing = false
        /// 正在套用助理写回的改动（不要触发回车延续列表）
        var applying = false

        /// 选中文字后的菜单里加「助理」（打开笔记助理，回答写回选中处）
        func textView(_ tv: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
            guard range.length > 0 else { return nil }
            let ai = UIAction(title: String(localized: "助理"), image: UIImage(systemName: "sparkles")) { [weak self] _ in
                self?.parent.onAI(range, nil)
            }
            return UIMenu(children: [ai] + suggestedActions)
        }

        // MARK: 点链接、勾选框

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            activeAtTouch = activeRange
            return true
        }

        /// 阅读模式连续双击：上次选中的范围里再双击就扩大一级（词 → 句 → 段 → 全文 → 词）
        private var stepSel: NSRange?
        private var stepLevel = 0

        @objc func doubleTapped(_ g: UITapGestureRecognizer) {
            guard let tv = textView, !tv.isEditable, tv.isSelectable, g.state == .ended else { return }
            let ns = tv.text as NSString
            guard ns.length > 0 else { return }
            var p = g.location(in: tv)
            p.x -= tv.textContainerInset.left
            p.y -= tv.textContainerInset.top
            let ci = min(tv.layoutManager.characterIndex(for: p, in: tv.textContainer, fractionOfDistanceBetweenInsertionPoints: nil), ns.length - 1)
            let inside = stepSel.map { NSLocationInRange(ci, $0) || ($0.length == 0 && $0.location == ci) } ?? false
            var level = inside ? (stepLevel + 1) % 4 : 0
            var r = Self.selectionRange(level, at: ci, in: ns, bodyStart: NotePaths.bodyStart(tv.text))
            // 句子就是这个词、段落就是这一句时直接跳到下一级
            while inside, level > 0, level < 3, let old = stepSel, NSEqualRanges(r, old) {
                level += 1
                r = Self.selectionRange(level, at: ci, in: ns, bodyStart: NotePaths.bodyStart(tv.text))
            }
            stepSel = r
            stepLevel = level
            // 系统自己的双击也会选词：等它选完再换成这一级
            DispatchQueue.main.async {
                if !tv.isFirstResponder { tv.becomeFirstResponder() }
                tv.selectedRange = r
            }
        }

        static func selectionRange(_ level: Int, at i: Int, in ns: NSString, bodyStart: Int) -> NSRange {
            func trimmed(_ r: NSRange) -> NSRange {
                var r = r
                while r.length > 0, let c = Unicode.Scalar(ns.character(at: r.location + r.length - 1)),
                      CharacterSet.whitespacesAndNewlines.contains(c) { r.length -= 1 }
                return r
            }
            let para = trimmed(ns.paragraphRange(for: NSRange(location: i, length: 0)))
            func piece(_ opt: NSString.EnumerationOptions) -> NSRange {
                var found = NSRange(location: i, length: 0)
                ns.enumerateSubstrings(in: para, options: [opt, .substringNotRequired]) { _, r, _, stop in
                    if NSLocationInRange(i, r) { found = r; stop.pointee = true }
                }
                return trimmed(found)
            }
            switch level {
            case 0:
                let w = piece(.byWords)
                return w.length > 0 ? w : NSRange(location: i, length: (ns.rangeOfComposedCharacterSequence(at: i)).length)
            case 1: let s = piece(.bySentences); return s.length > 0 ? s : para
            case 2: return para
            default:
                let start = min(bodyStart, ns.length)
                return trimmed(NSRange(location: start, length: ns.length - start))
            }
        }

        @objc func tapped(_ g: UITapGestureRecognizer) {
            guard let tv = textView, g.state == .ended else { return }
            var p = g.location(in: tv)
            p.x -= tv.textContainerInset.left
            p.y -= tv.textContainerInset.top
            let lm = tv.layoutManager
            if embedTap(at: p, in: tv) { return }
            let glyph = lm.glyphIndex(for: p, in: tv.textContainer)
            guard lm.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: tv.textContainer).insetBy(dx: -6, dy: -4).contains(p) else { return }
            let ci = lm.characterIndexForGlyph(at: glyph)
            guard ci < tv.textStorage.length else { return }
            let line = (tv.text as NSString).paragraphRange(for: NSRange(location: ci, length: 0))
            // 正在编辑这一行时点链接只是移动光标
            let wasActive = activeAtTouch.location != NSNotFound && NSIntersectionRange(line, activeAtTouch).length > 0
            if let box = tv.textStorage.attribute(.mdTask, at: ci, effectiveRange: nil) as? Int {
                toggleTask(at: box)
                return
            }
            guard !wasActive else { return }
            if let web = tv.textStorage.attribute(.mdWeb, at: ci, effectiveRange: nil) as? WebEmbedRef {
                tv.resignFirstResponder()
                parent.onOpenWeb(web.html, web.title)
                return
            }
            var dateRange = NSRange(location: 0, length: 0)
            if let f = tv.textStorage.attribute(.mdTaskDate, at: ci, effectiveRange: &dateRange) as? String,
               let field = NoteTodo.DateField(rawValue: f), [.due, .scheduled, .start].contains(field) {
                let ns = tv.text as NSString
                let line = ns.lineRange(for: NSRange(location: ci, length: 0))
                let current = NoteTodo.parseLine(ns.substring(with: line).trimmingCharacters(in: .newlines))?.date(field)
                pickDate(field, current: current, line: line.location)
                return
            }
            if let tag = tv.textStorage.attribute(.mdTag, at: ci, effectiveRange: nil) as? String, !tag.isEmpty {
                tv.resignFirstResponder()
                parent.onTag(tag)
                return
            }
            if let name = tv.textStorage.attribute(.mdFootnote, at: ci, effectiveRange: nil) as? String {
                showFootnote(name, in: tv)
                return
            }
            if let target = tv.textStorage.attribute(.mdLink, at: ci, effectiveRange: nil) as? String, !target.isEmpty {
                tv.resignFirstResponder()
                parent.onOpenLink(target)
            } else if let url = tv.textStorage.attribute(.mdURL, at: ci, effectiveRange: nil) as? String {
                if let u = URL(string: url), u.scheme?.hasPrefix("http") == true { UIApplication.shared.open(u) }
                else { tv.resignFirstResponder(); parent.onOpenLink(url.removingPercentEncoding ?? url) }
            }
        }

        /// 点在画成图的表格 / 代码块第一行上：打开表格编辑器，或换语言 / 复制代码。处理了返回 true
        private func embedTap(at p: CGPoint, in tv: UITextView) -> Bool {
            let lm = tv.layoutManager
            let ns = tv.text as NSString
            guard ns.length > 0 else { return false }
            let ci = min(lm.characterIndex(for: p, in: tv.textContainer, fractionOfDistanceBetweenInsertionPoints: nil), ns.length - 1)
            let start = ns.paragraphRange(for: NSRange(location: ci, length: 0)).location
            guard start < tv.textStorage.length,
                  let e = tv.textStorage.attribute(.mdEmbed, at: start, effectiveRange: nil) as? MDEmbed else { return false }
            let isTable = tv.textStorage.attribute(.mdTable, at: start, effectiveRange: nil) != nil
            let isCode = tv.textStorage.attribute(.mdCodeHead, at: start, effectiveRange: nil) != nil
            guard isTable || isCode else { return false }
            // 和 EmbedLayoutManager 画图时一样算出图片的位置
            let g = lm.glyphIndexForCharacter(at: start)
            guard g < lm.numberOfGlyphs else { return false }
            let line = lm.lineFragmentRect(forGlyphAt: g, effectiveRange: nil)
            let loc = lm.location(forGlyphAt: g)
            let w = e.fittedWidth(lineWidth: line.width, style: tv.textStorage.attribute(.paragraphStyle, at: start, effectiveRange: nil) as? NSParagraphStyle)
            let k = w / max(e.size.width, 1)
            let h = e.size.height * k
            let rect = CGRect(x: line.minX + loc.x, y: line.minY + loc.y - h + e.descent * k, width: w, height: h)
            guard rect.insetBy(dx: -2, dy: -4).contains(p) else { return false }
            let inImage = CGPoint(x: (p.x - rect.minX) / max(k, 0.01), y: (p.y - rect.minY) / max(k, 0.01))
            if isTable {
                let cell = TableGeometry.of(e.image)?.cell(at: inImage) ?? (0, 0)
                openTableEditor(at: start, cell: cell)
            } else if inImage.x >= e.size.width - MDCodeHeadRenderer.copyWidth {
                copyCode(at: start, in: tv, near: CGPoint(x: rect.maxX + tv.textContainerInset.left, y: rect.minY + tv.textContainerInset.top))
            } else {
                pickCodeLanguage(at: start, in: tv, anchor: CGRect(x: rect.minX + tv.textContainerInset.left, y: rect.minY + tv.textContainerInset.top, width: 120, height: rect.height))
            }
            return true
        }

        // MARK: 表格编辑器

        /// 从 start（表格第一行的开头）往下数出整张表格的范围
        private func tableRange(at start: Int, in ns: NSString) -> NSRange {
            var end = start, at = start, first = true
            while at < ns.length {
                let lr = ns.lineRange(for: NSRange(location: at, length: 0))
                let text = ns.substring(with: lr).trimmingCharacters(in: .newlines)
                if !first && (!text.contains("|") || text.trimmingCharacters(in: .whitespaces).isEmpty) { break }
                first = false
                end = lr.location + (text as NSString).length
                at = lr.upperBound
            }
            return NSRange(location: start, length: end - start)
        }

        private var tableEdit: (model: TableEditModel, range: NSRange, source: String, host: UIViewController)?
        private var selectAllObserver: NSObjectProtocol?

        func openTableEditor(at start: Int, cell: (Int, Int)) {
            guard let tv = textView, tableEdit == nil else { return }
            let ns = tv.text as NSString
            let range = tableRange(at: start, in: ns)
            let source = ns.substring(with: range)
            let model = TableEditModel(MDTable.parse(source), start: cell)
            tv.resignFirstResponder()
            let host = UIHostingController(rootView: TableEditorView(model: model, close: {}))
            host.rootView = TableEditorView(model: model) { [weak self, weak host] in
                host?.dismiss(animated: true) { self?.finishTableEdit() }
            }
            host.modalPresentationStyle = .pageSheet
            if let sheet = host.sheetPresentationController {
                sheet.detents = [.medium(), .large()]
                sheet.prefersGrabberVisible = true
                sheet.prefersScrollingExpandsWhenScrolledToEdge = false
            }
            host.presentationController?.delegate = self
            tableEdit = (model, range, source, host)
            // 进入一格时选中整格内容（和网页一样：直接打字就是替换）
            selectAllObserver = NotificationCenter.default.addObserver(forName: UITextField.textDidBeginEditingNotification, object: nil, queue: .main) { [weak host] n in
                guard let f = n.object as? UITextField, let v = host?.view, f.isDescendant(of: v) else { return }
                DispatchQueue.main.async { f.selectAll(nil) }
            }
            var top = tv.window?.rootViewController
            while let next = top?.presentedViewController { top = next }
            top?.present(host, animated: true)
        }

        /// 下拉关掉表格编辑器：和点「完成」一样写回
        func presentationControllerDidDismiss(_ pc: UIPresentationController) {
            if pc.presentedViewController === tableEdit?.host { finishTableEdit() }
        }

        private func finishTableEdit() {
            guard let edit = tableEdit, let tv = textView else { tableEdit = nil; return }
            tableEdit = nil
            if let o = selectAllObserver { NotificationCenter.default.removeObserver(o); selectAllObserver = nil }
            let ns = tv.text as NSString
            // 编辑期间原文被别处改了（同步）：按原文重新找；找不到就不写，免得写错地方
            var range = edit.range
            if range.upperBound > ns.length || ns.substring(with: range) != edit.source {
                range = ns.range(of: edit.source)
                guard range.location != NSNotFound else { return }
            }
            let md = edit.model.table.markdown
            if !edit.model.cancelled, md != edit.source {
                replace(range, with: md, in: tv)
                range.length = (md as NSString).length
            }
            if edit.model.wantsRaw {
                tv.becomeFirstResponder()
                tv.selectedRange = NSRange(location: range.location, length: 0)
                tv.scrollRangeToVisible(range)
            }
        }

        /// 替换一段文字（可以撤销），然后保存、重排
        private func replace(_ range: NSRange, with text: String, in tv: UITextView) {
            if let a = tv.position(from: tv.beginningOfDocument, offset: range.location),
               let b = tv.position(from: a, offset: range.length), let r = tv.textRange(from: a, to: b) {
                tv.replace(r, withText: text)
            } else {
                tv.textStorage.replaceCharacters(in: range, with: text)
            }
            textViewDidChange(tv)
        }

        // MARK: 代码块

        /// 代码块正文（start 是开头 ``` 那一行的开头）
        private func codeBody(at start: Int, in ns: NSString) -> (fence: NSRange, body: String) {
            let fence = ns.lineRange(for: NSRange(location: start, length: 0))
            let first = ns.substring(with: fence).trimmingCharacters(in: .whitespacesAndNewlines)
            let mark = String(first.prefix(3))
            var lines: [String] = []
            var at = fence.upperBound
            while at < ns.length {
                let lr = ns.lineRange(for: NSRange(location: at, length: 0))
                let l = ns.substring(with: lr).trimmingCharacters(in: .newlines)
                if l.trimmingCharacters(in: .whitespaces).hasPrefix(mark) { break }
                lines.append(l)
                at = lr.upperBound
            }
            return (fence, lines.joined(separator: "\n"))
        }

        private func copyCode(at start: Int, in tv: UITextView, near p: CGPoint) {
            UIPasteboard.general.string = codeBody(at: start, in: tv.text as NSString).body
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            let toast = UILabel()
            toast.text = "  " + String(localized: "已复制") + "  "
            toast.font = .systemFont(ofSize: 13, weight: .medium)
            toast.textColor = .white
            toast.backgroundColor = UIColor.black.withAlphaComponent(0.75)
            toast.layer.cornerRadius = 8
            toast.clipsToBounds = true
            toast.sizeToFit()
            toast.frame.size.height += 8
            toast.center = CGPoint(x: min(p.x - toast.bounds.width / 2 - 4, tv.bounds.width - toast.bounds.width / 2 - 8), y: p.y - 18)
            tv.addSubview(toast)
            UIView.animate(withDuration: 0.3, delay: 1.0, options: []) { toast.alpha = 0 } completion: { _ in toast.removeFromSuperview() }
        }

        private func pickCodeLanguage(at start: Int, in tv: UITextView, anchor: CGRect) {
            let ns = tv.text as NSString
            let fence = ns.lineRange(for: NSRange(location: start, length: 0))
            let line = ns.substring(with: fence).trimmingCharacters(in: .newlines)
            guard let re = try? NSRegularExpression(pattern: "^(\\s*)(`{3,}|~{3,})[ \\t]*([^\\s`]*)"),
                  let m = re.firstMatch(in: line, range: NSRange(location: 0, length: (line as NSString).length)) else { return }
            let current = (line as NSString).substring(with: m.range(at: 3)).lowercased()
            let sheet = UIAlertController(title: String(localized: "代码语言"), message: nil, preferredStyle: .actionSheet)
            for (v, label) in MDCodeHeadRenderer.languages {
                sheet.addAction(UIAlertAction(title: v == current ? "✓ \(label)" : label, style: .default) { [weak self, weak tv] _ in
                    guard let self, let tv, v != current else { return }
                    // 只换 ``` 后面的语言：从「行首到语言结束」整段换掉
                    let head = (line as NSString).substring(with: m.range(at: 1)) + (line as NSString).substring(with: m.range(at: 2)) + v
                    let now = tv.text as NSString
                    guard fence.location + m.range.length <= now.length,
                          now.substring(with: NSRange(location: fence.location, length: m.range.length)) == (line as NSString).substring(with: m.range) else { return }
                    self.replace(NSRange(location: fence.location, length: m.range.length), with: head, in: tv)
                })
            }
            sheet.addAction(UIAlertAction(title: String(localized: "取消"), style: .cancel))
            sheet.popoverPresentationController?.sourceView = tv
            sheet.popoverPresentationController?.sourceRect = anchor
            var top = tv.window?.rootViewController
            while let next = top?.presentedViewController { top = next }
            top?.present(sheet, animated: true)
        }

        /// 点脚注引用：弹出脚注内容
        private func showFootnote(_ name: String, in tv: UITextView) {
            let esc = NSRegularExpression.escapedPattern(for: name)
            let re = try? NSRegularExpression(pattern: "^\\[\\^\(esc)\\]:[ \\t]*(.*)$", options: [.anchorsMatchLines])
            let ns = tv.text as NSString
            let m = re?.firstMatch(in: tv.text, range: NSRange(location: 0, length: ns.length))
            let body = m.map { ns.substring(with: $0.range(at: 1)) } ?? String(localized: "还没有写这条脚注。在文末加一行 [^\(name)]: 内容")
            let alert = UIAlertController(title: String(localized: "脚注 \(name)"), message: body, preferredStyle: .alert)
            if let m {
                alert.addAction(UIAlertAction(title: String(localized: "去编辑"), style: .default) { [weak tv] _ in
                    guard let tv else { return }
                    tv.becomeFirstResponder()
                    tv.selectedRange = NSRange(location: m.range.upperBound, length: 0)
                    tv.scrollRangeToVisible(m.range)
                })
            }
            alert.addAction(UIAlertAction(title: String(localized: "好"), style: .cancel))
            var top = tv.window?.rootViewController
            while let next = top?.presentedViewController { top = next }
            top?.present(alert, animated: true)
        }

        // MARK: 跳转

        func perform(_ target: NoteJump.Target) {
            guard let tv = textView else { return }
            let pos: Int
            switch target {
            case .cursor(let o):
                let loc = min(max(o, NotePaths.bodyStart(tv.text)), (tv.text as NSString).length)
                tv.becomeFirstResponder()
                tv.selectedRange = NSRange(location: loc, length: 0)
                tv.scrollRangeToVisible(tv.selectedRange)
                return
            case .apply(let new):
                applyText(new)
                return
            case .insert(let s):
                tv.insertText(s)
                return
            case .offset(let o): pos = o
            case .sub(let sub):
                guard let p = NoteStructure.position(tv.text, sub: sub) else { return }
                pos = p
            }
            let ns = tv.text as NSString
            let loc = min(max(pos, 0), ns.length)
            let lm = tv.layoutManager
            lm.ensureLayout(for: tv.textContainer)
            let glyph = lm.glyphIndexForCharacter(at: min(loc, max(ns.length - 1, 0)))
            var rect = ns.length == 0 ? .zero : lm.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
            rect.origin.x = tv.textContainerInset.left
            rect.origin.y += tv.textContainerInset.top
            rect.size.width = tv.textContainer.size.width
            let maxY = max(tv.contentSize.height - tv.bounds.height + tv.adjustedContentInset.bottom, -tv.adjustedContentInset.top)
            let y = min(max(rect.minY - 16 - tv.adjustedContentInset.top, -tv.adjustedContentInset.top), maxY)
            tv.setContentOffset(CGPoint(x: 0, y: y), animated: true)
            // 闪一下目标所在的行
            let flash = UIView(frame: rect.insetBy(dx: -8, dy: -2))
            flash.backgroundColor = UIColor.tintColor.withAlphaComponent(0.18)
            flash.layer.cornerRadius = 6
            flash.isUserInteractionEnabled = false
            tv.insertSubview(flash, at: 0)
            UIView.animate(withDuration: 1.2, delay: 0.4, options: [.curveEaseOut]) { flash.alpha = 0 } completion: { _ in flash.removeFromSuperview() }
        }

        // MARK: 待办

        /// 勾选 / 取消勾选：完成时加 ✅ 今天；有 🔁 的在上面生成下一次
        func toggleTask(at box: Int) {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let line = ns.lineRange(for: NSRange(location: box, length: 0))
            var raw = ns.substring(with: line)
            let nl = raw.hasSuffix("\n") ? "\n" : ""
            if !nl.isEmpty { raw.removeLast() }
            if let r = NoteTodo.toggle(raw, line: 0, today: NoteTodo.today()) {
                replaceLine(line, with: r.text + nl)
            } else {
                let cur = ns.substring(with: NSRange(location: box + 1, length: 1))
                tv.textStorage.replaceCharacters(in: NSRange(location: box + 1, length: 1), with: cur == " " ? "x" : " ")
                textViewDidChange(tv)
            }
        }

        /// 换掉一行，光标留在原处（和原来点勾选框一样直接改文字存储，不弹出键盘）
        private func replaceLine(_ line: NSRange, with text: String) {
            guard let tv = textView else { return }
            let sel = tv.selectedRange
            let delta = (text as NSString).length - line.length
            tv.textStorage.replaceCharacters(in: line, with: text)
            let loc = sel.location >= line.upperBound ? sel.location + delta : min(sel.location, (tv.text as NSString).length)
            tv.selectedRange = NSRange(location: max(0, loc), length: 0)
            textViewDidChange(tv)
        }

        /// 设置或去掉光标所在待办（或 lineStart 那一行）的日期；不是待办的行先变成待办
        func setTaskDate(_ field: NoteTodo.DateField, _ value: String?, line lineStart: Int? = nil) {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let line = ns.lineRange(for: NSRange(location: min(lineStart ?? tv.selectedRange.location, ns.length), length: 0))
            var raw = ns.substring(with: line)
            let nl = raw.hasSuffix("\n") ? "\n" : ""
            if !nl.isEmpty { raw.removeLast() }
            if NoteTodo.parseLine(raw) == nil {
                guard value != nil else { return }
                // 普通列表项、空行、一段文字：变成待办
                let body = raw.replacingOccurrences(of: #"^(\s*)(?:[-*+]|\d+[.)])\s+"#, with: "$1", options: .regularExpression)
                let indent = String(body.prefix { $0 == " " || $0 == "\t" })
                raw = indent + "- [ ] " + body.dropFirst(indent.count)
            }
            replaceLine(line, with: NoteTodo.setDate(raw, field, value) + nl)
        }

        /// 弹出日期选择：选好写回那一行；「去掉」删除这个日期
        func pickDate(_ field: NoteTodo.DateField, current: String?, line: Int? = nil) {
            guard let tv = textView else { return }
            let vc = TaskDatePickerController(title: taskDateTitle(field),
                                              date: current.flatMap { NoteTodo.localDate($0) } ?? Date(),
                                              canClear: current != nil) { [weak self] picked in
                self?.setTaskDate(field, picked.map { NoteTodo.today($0) }, line: line)
            }
            var top = tv.window?.rootViewController
            while let next = top?.presentedViewController { top = next }
            top?.present(vc, animated: true)
        }

        /// 工具条「到期日」：光标所在待办已经有到期日就改，没有就加
        func pickDueForCurrentLine() {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let line = ns.lineRange(for: NSRange(location: min(tv.selectedRange.location, ns.length), length: 0))
            let current = NoteTodo.parseLine(ns.substring(with: line).trimmingCharacters(in: .newlines))?.due
            pickDate(.due, current: current, line: line.location)
        }

        // MARK: 编辑命令

        /// 整篇换成 new：只替换前后不同的中间一段（撤销管理器记录这一步），然后选中改过的部分
        func applyText(_ new: String) {
            guard let tv = textView else { return }
            let old = tv.text as NSString
            let nw = new as NSString
            var a = 0
            while a < old.length && a < nw.length && old.character(at: a) == nw.character(at: a) { a += 1 }
            var b = 0
            while b < old.length - a && b < nw.length - a && old.character(at: old.length - 1 - b) == nw.character(at: nw.length - 1 - b) { b += 1 }
            // 不要切开代理对（emoji 等）
            while a > 0 && UTF16.isTrailSurrogate(old.character(at: a)) { a -= 1 }
            while b > 0 && UTF16.isLeadSurrogate(old.character(at: old.length - b - 1)) { b -= 1 }
            let insert = nw.substring(with: NSRange(location: a, length: nw.length - b - a))
            guard let start = tv.position(from: tv.beginningOfDocument, offset: a),
                  let end = tv.position(from: tv.beginningOfDocument, offset: old.length - b),
                  let range = tv.textRange(from: start, to: end) else { return }
            tv.becomeFirstResponder()
            applying = true
            tv.replace(range, withText: insert)
            applying = false
            textViewDidChange(tv)
            tv.selectedRange = NSRange(location: a, length: (insert as NSString).length)
            tv.scrollRangeToVisible(tv.selectedRange)
        }

        func insert(_ s: String, select: NSRange? = nil) {
            guard let tv = textView else { return }
            let r = tv.selectedRange
            tv.textStorage.replaceCharacters(in: r, with: s)
            tv.selectedRange = select.map { NSRange(location: r.location + $0.location, length: $0.length) } ?? NSRange(location: r.location + (s as NSString).length, length: 0)
            textViewDidChange(tv)
        }

        /// 插入 3 列 2 行的空表格（单独成段），选中第一个表头格，直接打字就是改表头
        func insertTable() {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let line = ns.lineRange(for: NSRange(location: tv.selectedRange.location, length: 0))
            let lineText = ns.substring(with: line).trimmingCharacters(in: .newlines)
            let hasText = !lineText.trimmingCharacters(in: .whitespaces).isEmpty
            let lineEnd = line.location + (lineText as NSString).length
            let table = MDTable.blank()
            let at = hasText ? lineEnd : line.location
            var before = hasText ? "\n\n" : ""
            if !hasText, at > 1, ns.substring(with: NSRange(location: at - 2, length: 2)) != "\n\n" { before = "\n" }
            let next = at + (hasText ? 0 : (lineText as NSString).length)
            let after = next < ns.length && ns.character(at: next) == 10 ? "\n" : "\n\n"
            tv.selectedRange = NSRange(location: at, length: hasText ? 0 : (lineText as NSString).length)
            insert(before + table + after, select: NSRange(location: (before as NSString).length + (table as NSString).length + 1, length: 0))
            // 插好后直接打开表格编辑器，第一个表头格选中
            let start = at + (before as NSString).length
            DispatchQueue.main.async { [weak self] in self?.openTableEditor(at: start, cell: (0, 0)) }
        }

        /// 选中的几行放进代码块；没选中就插一个空代码块，光标放进去
        func insertCode() {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let sel = tv.selectedRange
            if sel.length > 0 {
                let lines = ns.lineRange(for: sel)
                let body = ns.substring(with: lines).trimmingCharacters(in: .newlines)
                tv.selectedRange = NSRange(location: lines.location, length: (body as NSString).length)
                insert("```\n" + body + "\n```", select: NSRange(location: 4, length: (body as NSString).length))
            } else {
                let line = ns.lineRange(for: NSRange(location: sel.location, length: 0))
                let lineText = ns.substring(with: line).trimmingCharacters(in: .newlines)
                let prefix = lineText.trimmingCharacters(in: .whitespaces).isEmpty ? "" : "\n"
                if prefix.isEmpty { tv.selectedRange = NSRange(location: line.location, length: (lineText as NSString).length) }
                else { tv.selectedRange = NSRange(location: line.location + (lineText as NSString).length, length: 0) }
                insert(prefix + "```\n\n```", select: NSRange(location: (prefix as NSString).length + 4, length: 0))
            }
        }

        func wrap(_ a: String, _ b: String) {
            guard let tv = textView else { return }
            let r = tv.selectedRange
            let sel = (tv.text as NSString).substring(with: r)
            insert(a + sel + b, select: NSRange(location: (a as NSString).length, length: (sel as NSString).length))
        }

        func linePrefix(_ prefix: String) {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let line = ns.lineRange(for: NSRange(location: tv.selectedRange.location, length: 0))
            let text = ns.substring(with: line)
            let sel = tv.selectedRange
            if text.hasPrefix(prefix) {
                tv.textStorage.replaceCharacters(in: NSRange(location: line.location, length: (prefix as NSString).length), with: "")
                tv.selectedRange = NSRange(location: max(line.location, sel.location - (prefix as NSString).length), length: 0)
            } else {
                // 换掉已有的标题 / 列表标记
                var existing = 0
                for re in [MarkdownStyler.heading, MarkdownStyler.list] {
                    if let m = re.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) { existing = m.range.length; break }
                }
                tv.textStorage.replaceCharacters(in: NSRange(location: line.location, length: existing), with: prefix)
                tv.selectedRange = NSRange(location: sel.location + (prefix as NSString).length - existing, length: 0)
            }
            textViewDidChange(tv)
        }

        // MARK: 列表（规则在 NoteLists.swift）

        /// 第几行（从 0 数）
        static func lineIndex(of loc: Int, in ns: NSString) -> Int {
            var n = 0, i = 0
            let end = min(loc, ns.length)
            while i < end { if ns.character(at: i) == 10 { n += 1 }; i += 1 }
            return n
        }

        /// 全文按行拆开，和选区覆盖的行（选区结束在某行开头时不算那一行）
        private func selectedLines(_ tv: UITextView) -> (lines: [String], a: Int, b: Int) {
            let ns = tv.text as NSString
            let sel = tv.selectedRange
            let a = Self.lineIndex(of: sel.location, in: ns)
            var b = Self.lineIndex(of: sel.upperBound, in: ns)
            if b > a, sel.upperBound > 0, sel.upperBound <= ns.length, ns.character(at: sel.upperBound - 1) == 10 { b -= 1 }
            return ((tv.text ?? "").components(separatedBy: "\n"), a, b)
        }

        /// 把新的行写回（只替换变了的那几行，可以撤销）；选区按行跟着移动（光标在新加的标记前面时移到它后面）
        private func applyLines(_ tv: UITextView, old: [String], new: [String]) {
            guard old.count == new.count, old != new,
                  let first = old.indices.first(where: { old[$0] != new[$0] }),
                  let last = old.indices.last(where: { old[$0] != new[$0] }) else { return }
            var starts: [Int] = []
            var off = 0
            for l in old { starts.append(off); off += (l as NSString).length + 1 }
            func map(_ loc: Int) -> Int {
                var k = starts.count - 1
                while k > 0 && starts[k] > loc { k -= 1 }
                let col = loc - starts[k]
                var newStart = starts[k]
                for i in 0..<k { newStart += (new[i] as NSString).length - (old[i] as NSString).length }
                if old[k] == new[k] { return newStart + col }
                let o = old[k] as NSString, n = new[k] as NSString
                var pre = 0
                while pre < o.length && pre < n.length && o.character(at: pre) == n.character(at: pre) { pre += 1 }
                let c = col < pre ? col : max(pre, col + n.length - o.length)
                return newStart + min(max(c, 0), n.length)
            }
            let sel = tv.selectedRange
            let a = map(sel.location), b = map(sel.upperBound)
            let span = NSRange(location: starts[first], length: (old[first...last].joined(separator: "\n") as NSString).length)
            listEditing = true
            replace(span, with: new[first...last].joined(separator: "\n"), in: tv)
            listEditing = false
            tv.selectedRange = NSRange(location: a, length: max(0, b - a))
        }

        /// 工具条「列表 / 编号列表 / 待办」：选中的每一行都变成这种列表；全部已经是时变回普通文字
        func toggleList(_ kind: NoteLists.Kind) {
            guard let tv = textView else { return }
            let (lines, a, b) = selectedLines(tv)
            guard let next = NoteLists.toggle(lines, a, b, kind: kind) else { return }
            applyLines(tv, old: lines, new: next)
        }

        /// 缩进 / 减少缩进（工具条、Tab / Shift+Tab）：选中的列表项连同子项移动一级，重新编号。
        /// 选区里没有列表项时返回 false（调用方照旧处理）
        @discardableResult
        func indentList(_ inward: Bool) -> Bool {
            guard let tv = textView else { return false }
            let (lines, a, b) = selectedLines(tv)
            guard let next = NoteLists.indent(lines, a, b, inward: inward) else { return false }
            applyLines(tv, old: lines, new: next)
            return true
        }

        /// 回车、删除之后：附近的有序列表重新编号（old 是改之前的全文，line 是改动所在的行）
        private func renumberAfter(_ tv: UITextView, old: String, line: Int) {
            let o = old.components(separatedBy: "\n"), n = (tv.text ?? "").components(separatedBy: "\n")
            guard let next = NoteLists.renumberAfterEdit(old: o, new: n, line: line) else { return }
            applyLines(tv, old: n, new: next)
        }

        func indent(_ inward: Bool) {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let line = ns.lineRange(for: NSRange(location: tv.selectedRange.location, length: 0))
            let sel = tv.selectedRange
            if inward {
                tv.textStorage.replaceCharacters(in: NSRange(location: line.location, length: 0), with: "  ")
                tv.selectedRange = NSRange(location: sel.location + 2, length: 0)
            } else if ns.substring(with: line).hasPrefix("  ") {
                tv.textStorage.replaceCharacters(in: NSRange(location: line.location, length: 2), with: "")
                tv.selectedRange = NSRange(location: max(line.location, sel.location - 2), length: 0)
            }
            textViewDidChange(tv)
        }

        // MARK: 键盘工具条 + 双链补全

        func makeAccessory(for tv: UITextView) -> UIView {
            let bar = UIInputView(frame: CGRect(x: 0, y: 0, width: 320, height: 88), inputViewStyle: .keyboard)
            bar.allowsSelfSizing = true

            suggestBar.axis = .horizontal
            suggestBar.spacing = 6
            suggestScroll.showsHorizontalScrollIndicator = false
            suggestScroll.addSubview(suggestBar)
            suggestBar.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                suggestBar.leadingAnchor.constraint(equalTo: suggestScroll.contentLayoutGuide.leadingAnchor, constant: 10),
                suggestBar.trailingAnchor.constraint(equalTo: suggestScroll.contentLayoutGuide.trailingAnchor, constant: -10),
                suggestBar.topAnchor.constraint(equalTo: suggestScroll.contentLayoutGuide.topAnchor),
                suggestBar.bottomAnchor.constraint(equalTo: suggestScroll.contentLayoutGuide.bottomAnchor),
                suggestBar.heightAnchor.constraint(equalTo: suggestScroll.frameLayoutGuide.heightAnchor),
            ])

            let tools = UIStackView()
            tools.axis = .horizontal
            tools.spacing = 2
            let items: [(String, String, () -> Void)] = [
                ("sparkles", String(localized: "助理（写到这里）"), { [weak self] in
                    guard let self, let tv = self.textView else { return }
                    self.parent.onAI(tv.selectedRange, nil)
                }),
                ("number", String(localized: "标题"), { [weak self] in self?.linePrefix("## ") }),
                ("bold", String(localized: "加粗"), { [weak self] in self?.wrap("**", "**") }),
                ("italic", String(localized: "斜体"), { [weak self] in self?.wrap("*", "*") }),
                ("list.bullet", String(localized: "列表"), { [weak self] in self?.toggleList(.bullet) }),
                ("list.number", String(localized: "编号列表"), { [weak self] in self?.toggleList(.ordered) }),
                ("checklist", String(localized: "toolbar.todo", defaultValue: "待办"), { [weak self] in self?.toggleList(.todo) }),
                ("calendar.badge.clock", String(localized: "到期日"), { [weak self] in self?.pickDueForCurrentLine() }),
                ("link", String(localized: "链接笔记"), { [weak self] in self?.wrap("[[", "]]") }),
                ("tag", String(localized: "标签"), { [weak self] in self?.insert("#") }),
                ("tablecells", String(localized: "插入表格"), { [weak self] in self?.insertTable() }),
                ("curlybraces.square", String(localized: "代码块"), { [weak self] in self?.insertCode() }),
                ("photo", String(localized: "插入图片"), { [weak self] in self?.parent.onPickImage() }),
                ("increase.indent", String(localized: "缩进"), { [weak self] in if self?.indentList(true) == false { self?.indent(true) } }),
                ("decrease.indent", String(localized: "减少缩进"), { [weak self] in if self?.indentList(false) == false { self?.indent(false) } }),
            ]
            for (icon, label, run) in items {
                let b = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: icon)) { _ in run() })
                b.accessibilityLabel = label
                b.tintColor = UIColor(Theme.ink)
                b.widthAnchor.constraint(equalToConstant: 40).isActive = true
                tools.addArrangedSubview(b)
            }
            let toolScroll = UIScrollView()
            toolScroll.showsHorizontalScrollIndicator = false
            toolScroll.addSubview(tools)
            tools.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                tools.leadingAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.leadingAnchor, constant: 6),
                tools.trailingAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.trailingAnchor, constant: -6),
                tools.topAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.topAnchor),
                tools.bottomAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.bottomAnchor),
                tools.heightAnchor.constraint(equalTo: toolScroll.frameLayoutGuide.heightAnchor),
            ])
            let done = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: "keyboard.chevron.compact.down")) { [weak tv] _ in tv?.resignFirstResponder() })
            done.accessibilityLabel = String(localized: "收起键盘")
            done.tintColor = UIColor(Theme.ink)
            let undo = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: "arrow.uturn.backward")) { [weak self, weak tv] _ in
                tv?.undoManager?.undo()
                self?.refreshUndo()
            })
            undo.accessibilityLabel = String(localized: "撤销")
            let redo = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: "arrow.uturn.forward")) { [weak self, weak tv] _ in
                tv?.undoManager?.redo()
                self?.refreshUndo()
            })
            redo.accessibilityLabel = String(localized: "重做")
            for b in [undo, redo] {
                b.tintColor = UIColor(Theme.ink)
                b.widthAnchor.constraint(equalToConstant: 38).isActive = true
            }
            undoButton = undo
            redoButton = redo
            // 和左边滚动的工具隔开一条细线
            let sep = UIView()
            sep.backgroundColor = .separator
            sep.widthAnchor.constraint(equalToConstant: 1 / UIScreen.main.scale).isActive = true
            let row = UIStackView(arrangedSubviews: [toolScroll, sep, undo, redo, done])
            row.axis = .horizontal
            row.alignment = .fill
            done.widthAnchor.constraint(equalToConstant: 44).isActive = true
            refreshUndo()

            let col = UIStackView(arrangedSubviews: [suggestScroll, row])
            col.axis = .vertical
            col.translatesAutoresizingMaskIntoConstraints = false
            bar.addSubview(col)
            NSLayoutConstraint.activate([
                col.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
                col.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
                col.topAnchor.constraint(equalTo: bar.topAnchor, constant: 2),
                col.bottomAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.bottomAnchor, constant: -2),
                suggestScroll.heightAnchor.constraint(equalToConstant: 38),
                row.heightAnchor.constraint(equalToConstant: 44),
            ])
            suggestScroll.isHidden = true
            return bar
        }

        /// 撤销 / 重做按钮：没有可撤销（重做）的改动时变灰
        func refreshUndo() {
            let um = textView?.undoManager
            undoButton?.isEnabled = um?.canUndo ?? false
            redoButton?.isEnabled = um?.canRedo ?? false
        }

        /// 光标前是「[[xxx」时显示匹配的笔记名
        func updateSuggestions() {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let loc = tv.selectedRange.location
            let lineStart = ns.lineRange(for: NSRange(location: loc, length: 0)).location
            let before = ns.substring(with: NSRange(location: lineStart, length: loc - lineStart))
            var query: String?
            var subQuery: (target: String, sub: String)?
            if tv.isFirstResponder, let r = before.range(of: "[[", options: .backwards) {
                let q = String(before[r.upperBound...])
                if !q.contains("]") && !q.contains("|") {
                    if let h = q.firstIndex(of: "#") { subQuery = (String(q[..<h]), String(q[q.index(after: h)...])) }
                    else { query = q }
                }
            }
            suggestBar.arrangedSubviews.forEach { $0.removeFromSuperview() }
            if query == nil, subQuery == nil, tv.isFirstResponder, showTodoSuggestions(before) { return }
            if let sq = subQuery { showSubSuggestions(sq.target, sq.sub); return }
            guard let query else { setSuggestHidden(true); return }
            let names = parent.names()
            let q = query.lowercased()
            let hits = (q.isEmpty ? names : names.filter { $0.lowercased().contains(q) }
                .sorted { ($0.lowercased().hasPrefix(q) ? 0 : 1) < ($1.lowercased().hasPrefix(q) ? 0 : 1) }).prefix(20)
            guard !hits.isEmpty else { setSuggestHidden(true); return }
            for name in hits {
                var cfg = UIButton.Configuration.tinted()
                cfg.title = name
                cfg.cornerStyle = .capsule
                cfg.buttonSize = .small
                let b = UIButton(configuration: cfg, primaryAction: UIAction { [weak self] _ in self?.complete(name, replacing: (query as NSString).length) })
                suggestBar.addArrangedSubview(b)
            }
            setSuggestHidden(false)
        }

        /// 待办行里输入「@明天」「@周五」「@高」：显示日期、优先级、重复的补全
        private func showTodoSuggestions(_ before: String) -> Bool {
            guard NoteTodo.parseLine(before) != nil,
                  let at = before.range(of: "@", options: .backwards) else { return false }
            let q = String(before[at.upperBound...])
            // 补全的词跟着界面语言（和网页一样）；英文的词长一些（scheduled、tomorrow）
            let en = AppLanguage.current == .en
            guard q.count <= (en ? 16 : 8), !q.contains(" "), at.lowerBound == before.startIndex || before[before.index(before: at.lowerBound)].isWhitespace else { return false }
            let items = NoteTodo.suggestions(q, today: NoteTodo.today(), lang: en ? .en : .zh)
            guard !items.isEmpty else { return false }
            let n = (q as NSString).length + 1
            for s in items {
                suggestBar.addArrangedSubview(chip(s.label, subtitle: s.detail == s.label ? nil : s.detail) { [weak self] in
                    guard let self, let tv = self.textView else { return }
                    let loc = tv.selectedRange.location
                    tv.textStorage.replaceCharacters(in: NSRange(location: loc - n, length: n), with: s.insert)
                    tv.selectedRange = NSRange(location: loc - n + (s.insert as NSString).length, length: 0)
                    self.textViewDidChange(tv)
                })
            }
            setSuggestHidden(false)
            return true
        }

        private func chip(_ title: String, subtitle: String? = nil, _ run: @escaping () -> Void) -> UIButton {
            var cfg = UIButton.Configuration.tinted()
            cfg.title = title.count > 28 ? String(title.prefix(28)) + "…" : title
            cfg.subtitle = subtitle
            cfg.cornerStyle = .capsule
            cfg.buttonSize = .small
            return UIButton(configuration: cfg, primaryAction: UIAction { _ in run() })
        }

        /// 「[[笔记#」列出那篇的标题，「[[笔记#^」列出段落（选了没有 ID 的段落就给它加上）
        private func showSubSuggestions(_ target: String, _ sub: String) {
            guard let src = parent.linkedContent(target.trimmingCharacters(in: .whitespaces)) else { setSuggestHidden(true); return }
            let st = NoteStructure.parse(src.text)
            if sub.hasPrefix("^") {
                let q = String(sub.dropFirst()).lowercased()
                let blocks = st.blocks.filter { !$0.text.trimmingCharacters(in: .whitespaces).isEmpty && (q.isEmpty || $0.text.lowercased().contains(q) || ($0.id?.lowercased().contains(q) ?? false)) }.prefix(30)
                for b in blocks {
                    let preview = b.text.split(whereSeparator: \.isNewline).joined(separator: " ")
                    suggestBar.addArrangedSubview(chip(preview, subtitle: b.id.map { "^\($0)" }) { [weak self] in
                        self?.completeBlock(b, src: src, replacing: (sub as NSString).length)
                    })
                }
            } else {
                let q = (sub.split(separator: "#", omittingEmptySubsequences: false).last.map(String.init) ?? "").lowercased()
                for h in st.headings where q.isEmpty || h.text.lowercased().contains(q) {
                    let text = NoteStructure.headingLinkText(h.text)
                    suggestBar.addArrangedSubview(chip(text, subtitle: String(repeating: "#", count: h.level)) { [weak self] in
                        self?.complete(text, replacing: (q as NSString).length)
                    })
                }
            }
            setSuggestHidden(suggestBar.arrangedSubviews.isEmpty)
        }

        private func completeBlock(_ b: NoteStructure.Block, src: (text: String, path: String, isSelf: Bool), replacing n: Int) {
            guard let tv = textView else { return }
            if let id = b.id { complete("^" + id, replacing: n); return }
            let id = NoteStructure.newBlockId()
            if src.isSelf {
                // 这一篇：先在光标处补全，再在段落末尾加 ID（段落在光标前面时位置要跟着移）
                let loc = tv.selectedRange.location
                let cur = NoteStructure.parse(tv.text).blocks.first { $0.startLine == b.startLine && $0.text == b.text }
                let lenBefore = (tv.text as NSString).length
                complete("^" + id, replacing: n)
                guard let blk = cur else { return }
                let delta = (tv.text as NSString).length - lenBefore
                let tail = b.kind == .table ? "\n\n^\(id)" : " ^\(id)"
                let insertAt = blk.to <= loc - n ? blk.to : blk.to + delta
                let sel = tv.selectedRange
                tv.textStorage.replaceCharacters(in: NSRange(location: insertAt, length: 0), with: tail)
                tv.selectedRange = insertAt <= sel.location ? NSRange(location: sel.location + (tail as NSString).length, length: 0) : sel
                textViewDidChange(tv)
            } else {
                complete("^" + id, replacing: n)
                parent.onAddBlockId(src.path, b.startLine, id)
            }
        }

        private func setSuggestHidden(_ h: Bool) {
            guard suggestScroll.isHidden != h else { return }
            suggestScroll.isHidden = h
            textView?.reloadInputViews()
        }

        private func complete(_ name: String, replacing n: Int) {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let loc = tv.selectedRange.location
            let hasClose = loc + 2 <= ns.length && ns.substring(with: NSRange(location: loc, length: 2)) == "]]"
            tv.textStorage.replaceCharacters(in: NSRange(location: loc - n, length: n + (hasClose ? 2 : 0)), with: name + "]]")
            tv.selectedRange = NSRange(location: loc - n + (name as NSString).length + 2, length: 0)
            textViewDidChange(tv)
        }
    }
}

/// 任务日期选择器的标题（界面文字，和 NoteTodo.fieldName 里写进笔记的词分开）
fileprivate func taskDateTitle(_ field: NoteTodo.DateField) -> String {
    switch field {
    case .due: return String(localized: "到期日期")
    case .scheduled: return String(localized: "计划日期")
    case .start: return String(localized: "开始日期")
    case .done: return String(localized: "完成日期")
    case .created: return String(localized: "创建日期")
    case .cancelled: return String(localized: "取消日期")
    }
}
