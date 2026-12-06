import Foundation
import Markdown

// MARK: - 渲染用的数据结构
//
// 用 swift-markdown（cmark-gfm）解析，转换成下面这些简单的值类型，视图只认这些类型。
// 解析前先把 LaTeX 公式（$…$、$$…$$、\(…\)、\[…\]）换成占位，避免里面的 _ * 被当成强调。

indirect enum MDInline: Hashable {
    case text(String)
    case emphasis([MDInline])
    case strong([MDInline])
    case strikethrough([MDInline])
    /// ==高亮==（笔记里写成 <mark>…</mark> 传进来）
    case highlight([MDInline])
    case code(String)
    case link([MDInline], URL?)
    case image(alt: String, source: String)
    case math(String)
    case softBreak
    case lineBreak
}

enum MDAlignment: Hashable { case leading, center, trailing }

struct MDListItem: Hashable {
    /// 任务列表：true 已完成，false 未完成，nil 普通列表项
    var checkbox: Bool?
    var blocks: [MDBlock]
}

indirect enum MDBlock: Hashable {
    case paragraph([MDInline])
    case heading(level: Int, [MDInline])
    case code(language: String?, code: String)
    case math(String)
    case quote([MDBlock])
    case list(ordered: Bool, start: Int, items: [MDListItem])
    case table(alignments: [MDAlignment], head: [[MDInline]], rows: [[[MDInline]]])
    case image(alt: String, source: String)
    case rule
    case html(String)
}

enum MarkdownParser {
    /// 行内公式的占位标记（私用区字符），放在行内代码里
    static let mathMarker: Character = "\u{E000}"

    private static let cache = NSCache<NSString, BlocksBox>()
    private final class BlocksBox { let blocks: [MDBlock]; init(_ b: [MDBlock]) { blocks = b } }

    /// 解析（结果缓存，流式输出时同一段文字不会重复解析）
    static func parse(_ text: String) -> [MDBlock] {
        let key = text as NSString
        if let hit = cache.object(forKey: key) { return hit.blocks }
        let doc = Document(parsing: preprocessMath(text))
        let blocks = Array(doc.blockChildren).compactMap { convertBlock($0) }
        cache.setObject(BlocksBox(blocks), forKey: key, cost: text.utf8.count)
        return blocks
    }

    // MARK: AST → 值类型

    private static func convertBlock(_ m: Markup) -> MDBlock? {
        switch m {
        case let p as Paragraph:
            let inlines = convertInlines(p.children)
            // 单独一张图片：按块显示
            if inlines.count == 1, case let .image(alt, src) = inlines[0] { return .image(alt: alt, source: src) }
            return inlines.isEmpty ? nil : .paragraph(inlines)
        case let h as Heading:
            return .heading(level: h.level, convertInlines(h.children))
        case let c as CodeBlock:
            let code = c.code.hasSuffix("\n") ? String(c.code.dropLast()) : c.code
            let lang = c.language?.trimmingCharacters(in: .whitespaces).lowercased()
            if lang == "math" || (lang == "latex" && looksLikeFormula(code)) { return .math(code) }
            return .code(language: (lang?.isEmpty ?? true) ? nil : lang, code: code)
        case let q as BlockQuote:
            return .quote(Array(q.blockChildren).compactMap { convertBlock($0) })
        case let l as UnorderedList:
            return .list(ordered: false, start: 1, items: Array(l.listItems).map { convertItem($0) })
        case let l as OrderedList:
            return .list(ordered: true, start: Int(l.startIndex), items: Array(l.listItems).map { convertItem($0) })
        case let t as Markdown.Table:
            let aligns: [MDAlignment] = t.columnAlignments.map { (a: Markdown.Table.ColumnAlignment?) -> MDAlignment in
                switch a {
                case .center?: return .center
                case .right?: return .trailing
                default: return .leading
                }
            }
            let head: [[MDInline]] = Array(t.head.cells).map { convertInlines($0.children) }
            let rows: [[[MDInline]]] = Array(t.body.rows).map { row in Array(row.cells).map { convertInlines($0.children) } }
            let n = max(aligns.count, head.count, rows.map(\.count).max() ?? 0)
            func pad<T>(_ a: [T], _ filler: T) -> [T] { a.count >= n ? a : a + Array(repeating: filler, count: n - a.count) }
            return .table(alignments: pad(aligns, .leading), head: pad(head, []), rows: rows.map { pad($0, []) })
        case is ThematicBreak:
            return .rule
        case let h as HTMLBlock:
            let s = h.rawHTML.trimmingCharacters(in: .whitespacesAndNewlines)
            return s.isEmpty ? nil : .html(s)
        default:
            // 其他（指令块等）按纯文本处理
            let s = m.format().trimmingCharacters(in: .whitespacesAndNewlines)
            return s.isEmpty ? nil : .paragraph([.text(s)])
        }
    }

    private static func convertItem(_ item: ListItem) -> MDListItem {
        let checkbox: Bool?
        switch item.checkbox {
        case .checked?: checkbox = true
        case .unchecked?: checkbox = false
        case nil: checkbox = nil
        }
        return MDListItem(checkbox: checkbox, blocks: Array(item.blockChildren).compactMap { convertBlock($0) })
    }

    private static func convertInlines(_ children: MarkupChildren) -> [MDInline] {
        var out: [MDInline] = []
        for c in children {
            switch c {
            case let t as Markdown.Text: out.append(.text(t.string))
            case let e as Emphasis: out.append(.emphasis(convertInlines(e.children)))
            case let s as Strong: out.append(.strong(convertInlines(s.children)))
            case let s as Strikethrough: out.append(.strikethrough(convertInlines(s.children)))
            case let code as InlineCode:
                if code.code.first == mathMarker { out.append(.math(String(code.code.dropFirst()))) }
                else { out.append(.code(code.code)) }
            case let l as Markdown.Link:
                let url = l.destination.flatMap { URL(string: $0.trimmingCharacters(in: .whitespaces)) }
                out.append(.link(convertInlines(l.children), url))
            case let img as Markdown.Image:
                out.append(.image(alt: img.plainText, source: img.source ?? ""))
            case is SoftBreak: out.append(.softBreak)
            case is LineBreak: out.append(.lineBreak)
            case let h as InlineHTML:
                let tag = h.rawHTML.lowercased().replacingOccurrences(of: " ", with: "")
                // <br> 换行；其他标签（<sup>、<span> 等）去掉标签本身，里面的文字是单独的节点，照常显示
                if tag == "<br>" || tag == "<br/>" { out.append(.lineBreak) }
                else if tag == "<mark>" { out.append(.text(markOpen)) }
                else if tag == "</mark>" { out.append(.text(markClose)) }
            default:
                out.append(.text(c.format()))
            }
        }
        return groupMarks(out)
    }

    private static let markOpen = "\u{E001}", markClose = "\u{E002}"

    /// <mark> … </mark> 之间的内容收成 .highlight
    private static func groupMarks(_ list: [MDInline]) -> [MDInline] {
        guard list.contains(.text(markOpen)) else { return list }
        var out: [MDInline] = []
        var inner: [MDInline]?
        for x in list {
            if x == .text(markOpen) { inner = [] }
            else if x == .text(markClose) { if let i = inner { out.append(.highlight(i)) }; inner = nil }
            else if inner != nil { inner!.append(x) }
            else { out.append(x) }
        }
        if let i = inner { out += i }
        return out
    }

    private static func looksLikeFormula(_ s: String) -> Bool {
        !s.contains("\\documentclass") && !s.contains("\\begin{document}") && s.count < 2000
    }

    // MARK: 公式预处理

    /// 块公式变成 ```math 代码块，行内公式变成带标记的行内代码。代码块、行内代码里的内容不动
    static func preprocessMath(_ text: String) -> String {
        guard text.contains("$") || text.contains("\\(") || text.contains("\\[") else { return text }
        let lines = text.components(separatedBy: "\n")
        var out: [String] = []
        out.reserveCapacity(lines.count)
        var fence: String? = nil
        var i = 0
        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let f = fence {
                if trimmed.hasPrefix(f) { fence = nil }
                out.append(line); i += 1; continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                fence = String(trimmed.prefix(3))
                out.append(line); i += 1; continue
            }
            // 块公式：$$ … $$ 或 \[ … \]，可以跨行
            if case let (block, next)? = blockMath(lines, at: i) {
                out.append(contentsOf: block)
                i = next
                continue
            }
            out.append(inlineMath(line))
            i += 1
        }
        return out.joined(separator: "\n")
    }

    /// 第 i 行开始的块公式：返回替换后的行和下一行的位置；不是块公式（或还没输出完）时返回 nil
    private static func blockMath(_ lines: [String], at i: Int) -> ([String], Int)? {
        let line = lines[i]
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        let indent = line.prefix { $0 == " " || $0 == ">" }
        for (open, close) in [("$$", "$$"), ("\\[", "\\]")] where trimmed.hasPrefix(open) {
            let rest = String(trimmed.dropFirst(open.count))
            if let r = rest.range(of: close) {
                // 同一行结束：后面不能再有别的文字（否则按行内公式处理）
                guard rest[r.upperBound...].trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
                return (mathFence(String(rest[..<r.lowerBound]), indent: indent), i + 1)
            }
            var body = [rest]
            var j = i + 1
            while j < lines.count {
                let l = lines[j]
                if let r = l.range(of: close) {
                    guard l[r.upperBound...].trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
                    body.append(String(l[..<r.lowerBound]))
                    return (mathFence(body.joined(separator: "\n"), indent: indent), j + 1)
                }
                body.append(l)
                j += 1
            }
            // 没有结束标记（例如还在流式输出）：先按原文显示
            return nil
        }
        return nil
    }

    private static func mathFence(_ body: String, indent: Substring) -> [String] {
        let content = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty else { return [] }
        let pre = String(indent)
        return ["\(pre)```math"] + content.components(separatedBy: "\n").map { pre + $0 } + ["\(pre)```"]
    }

    /// 一行里的行内公式换成占位；跳过已有的行内代码
    static func inlineMath(_ line: String) -> String {
        guard line.contains("$") || line.contains("\\(") else { return line }
        let chars = Array(line)
        var out = ""
        var i = 0
        func formula(_ s: String) -> String {
            s.contains("`") ? s : "`\(mathMarker)\(s)`"
        }
        while i < chars.count {
            let c = chars[i]
            // 行内代码原样保留
            if c == "`" {
                var n = 0
                while i + n < chars.count && chars[i + n] == "`" { n += 1 }
                var j = i + n
                var end: Int? = nil
                while j < chars.count {
                    if chars[j] == "`" {
                        var m = 0
                        while j + m < chars.count && chars[j + m] == "`" { m += 1 }
                        if m == n { end = j + m; break }
                        j += m
                    } else { j += 1 }
                }
                let stop = end ?? chars.count
                out += String(chars[i..<stop])
                i = stop
                continue
            }
            // 转义的 \$ 原样保留
            if c == "\\" && i + 1 < chars.count {
                if chars[i + 1] == "(" {
                    if let close = find(chars, "\\)", from: i + 2) {
                        out += formula(String(chars[(i + 2)..<close]))
                        i = close + 2
                        continue
                    }
                }
                out.append(c); out.append(chars[i + 1]); i += 2
                continue
            }
            if c == "$" {
                // $$…$$ 出现在句中：按行内公式处理
                if i + 1 < chars.count && chars[i + 1] == "$" {
                    if let close = find(chars, "$$", from: i + 2), close > i + 2 {
                        out += formula(String(chars[(i + 2)..<close]))
                        i = close + 2
                        continue
                    }
                    out += "$$"; i += 2; continue
                }
                // $…$：开头后面不能是空白，结尾前面不能是空白、后面不能紧跟数字（避免把 $5 和 $10 当公式）
                if i + 1 < chars.count && !chars[i + 1].isWhitespace {
                    var j = i + 1
                    var close: Int? = nil
                    while j < chars.count {
                        if chars[j] == "\\" { j += 2; continue }
                        if chars[j] == "$" {
                            let before = chars[j - 1]
                            let after: Character? = j + 1 < chars.count ? chars[j + 1] : nil
                            if !before.isWhitespace && !(after?.isNumber ?? false) { close = j }
                            break
                        }
                        j += 1
                    }
                    if let close, close > i + 1 {
                        out += formula(String(chars[(i + 1)..<close]))
                        i = close + 1
                        continue
                    }
                }
            }
            out.append(c)
            i += 1
        }
        return out
    }

    private static func find(_ chars: [Character], _ pattern: String, from start: Int) -> Int? {
        let p = Array(pattern)
        guard start <= chars.count - p.count else { return nil }
        var i = start
        while i <= chars.count - p.count {
            if Array(chars[i..<(i + p.count)]) == p { return i }
            i += 1
        }
        return nil
    }
}

extension MDInline {
    /// 纯文本（用于测量表格列宽、无障碍朗读）
    var plainText: String {
        switch self {
        case .text(let s), .code(let s): return s
        case .math(let s): return s
        case .emphasis(let c), .strong(let c), .strikethrough(let c), .highlight(let c), .link(let c, _): return c.map(\.plainText).joined()
        case .image(let alt, _): return alt
        case .softBreak, .lineBreak: return "\n"
        }
    }
}
