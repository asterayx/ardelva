import UIKit

/// 粘贴网页内容（从 Safari、网页版对话或别的 App 复制）时把 HTML 转成 Markdown：
/// 列表、标题、粗体、斜体、链接、行内代码、代码块、引用、表格保留下来，不再只剩纯文字。
/// 只在 HTML 里真有这些结构时才转，否则照常按纯文字粘贴。和网页 server/web/ui/notes/pasteHtml.ts 同一套规则。
enum PasteHTML {
    /// 剪贴板里的网页内容（public.html，或 Safari 的网页归档）转成 Markdown；没有可保留的结构时为 nil
    static func markdownFromPasteboard(_ pb: UIPasteboard = .general) -> String? {
        guard !pb.hasImages, let html = html(from: pb) else { return nil }
        return markdown(fromHTML: html)
    }

    private static func html(from pb: UIPasteboard) -> String? {
        if let d = pb.data(forPasteboardType: "public.html"), let s = String(data: d, encoding: .utf8) { return s }
        // Safari：网页归档（plist），正文在 WebMainResource.WebResourceData
        if let d = pb.data(forPasteboardType: "Apple Web Archive pasteboard type") ?? pb.data(forPasteboardType: "com.apple.webarchive"),
           let plist = try? PropertyListSerialization.propertyList(from: d, format: nil) as? [String: Any],
           let main = plist["WebMainResource"] as? [String: Any],
           let data = main["WebResourceData"] as? Data {
            return String(data: data, encoding: .utf8)
        }
        return nil
    }

    static func markdown(fromHTML html: String) -> String? {
        let root = HTMLNode.parse(html)
        let body = root.first { $0.tag == "BODY" } ?? root
        guard body.first(where: { structure($0) }) != nil else { return nil }
        var md = blocks(body, indent: "")
        md = md.replacingOccurrences(of: "\n{3,}", with: "\n\n", options: .regularExpression)
        md = md.trimmingCharacters(in: .whitespacesAndNewlines)
        return md.isEmpty ? nil : md
    }

    private static let block: Set<String> = ["P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "FIGURE", "FIGCAPTION", "DETAILS", "SUMMARY"]
    private static let skipped: Set<String> = ["SCRIPT", "STYLE", "META", "LINK", "BUTTON", "SVG", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE"]

    private static func structure(_ n: HTMLNode) -> Bool {
        guard let t = n.tag else { return false }
        if ["UL", "OL", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "STRONG", "B", "EM", "I", "CODE", "PRE", "BLOCKQUOTE", "TABLE", "HR"].contains(t) { return true }
        return t == "A" && n.attrs["href"] != nil
    }

    private static func isHeading(_ t: String) -> Bool { t.count == 2 && t.hasPrefix("H") && ("1"..."6").contains(String(t.last!)) }

    /// 块级内容：块之间空一行
    private static func blocks(_ el: HTMLNode, indent: String) -> String {
        var out: [String] = []
        var inline = ""
        func flush() {
            let t = inline.replacingOccurrences(of: "[ \t]+\n", with: "\n", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { out.append(t.components(separatedBy: "\n").map { indent + $0.trimmingCharacters(in: .whitespaces) }.joined(separator: "\n")) }
            inline = ""
        }
        for n in el.children {
            guard let tag = n.tag else { inline += squash(n.text); continue }
            if skipped.contains(tag) { continue }
            if isHeading(tag) { flush(); out.append(indent + String(repeating: "#", count: Int(String(tag.last!))!) + " " + inlines(n).trimmingCharacters(in: .whitespaces)) }
            else if tag == "UL" || tag == "OL" { flush(); out.append(list(n, indent: indent)) }
            else if tag == "PRE" { flush(); out.append(code(n, indent: indent)) }
            else if tag == "BLOCKQUOTE" { flush(); out.append(blocks(n, indent: "").components(separatedBy: "\n").map { indent + ($0.isEmpty ? ">" : "> " + $0) }.joined(separator: "\n")) }
            else if tag == "TABLE" { flush(); out.append(table(n, indent: indent)) }
            else if tag == "HR" { flush(); out.append(indent + "---") }
            else if tag == "BR" { inline += "\n" }
            else if block.contains(tag) { flush(); let b = blocks(n, indent: indent); if !b.isEmpty { out.append(b) } }
            else { inline += inlineNode(n) }
        }
        flush()
        return out.joined(separator: "\n\n")
    }

    /// 列表：每项一行，嵌套的列表缩进两个空格
    private static func list(_ el: HTMLNode, indent: String) -> String {
        let ordered = el.tag == "OL"
        var k = Int(el.attrs["start"] ?? "") ?? 1
        var lines: [String] = []
        for li in el.children where li.tag == "LI" {
            let box = li.children.first { $0.tag == "INPUT" && $0.attrs["type"]?.lowercased() == "checkbox" }
            var marker = ordered ? "\(k)." : "-"
            if ordered { k += 1 }
            if let box { marker += box.attrs["checked"] != nil ? " [x]" : " [ ]" }
            let head = HTMLNode(tag: "DIV")
            var nested: [HTMLNode] = []
            for c in li.children {
                if c.tag == "UL" || c.tag == "OL" { nested.append(c) }
                else if !(c.tag == "INPUT" && c.attrs["type"]?.lowercased() == "checkbox") { head.children.append(c) }
            }
            let text = blocks(head, indent: "").components(separatedBy: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
                .joined(separator: " ").trimmingCharacters(in: .whitespaces)
            lines.append("\(indent)\(marker) \(text)".replacingOccurrences(of: "\\s+$", with: "", options: .regularExpression))
            for sub in nested { lines.append(list(sub, indent: indent + "  ")) }
        }
        return lines.joined(separator: "\n")
    }

    private static func code(_ pre: HTMLNode, indent: String) -> String {
        let c = pre.first { $0.tag == "CODE" }
        let cls = c?.attrs["class"] ?? ""
        var lang = ""
        if let r = cls.range(of: "language-[\\w+#-]+", options: .regularExpression) { lang = String(cls[r].dropFirst("language-".count)) }
        var text = (c ?? pre).textContent
        if text.hasSuffix("\n") { text.removeLast() }
        let fence = text.contains("```") ? "~~~" : "```"
        return ([indent + fence + lang] + text.components(separatedBy: "\n").map { indent + $0 } + [indent + fence]).joined(separator: "\n")
    }

    private static func table(_ t: HTMLNode, indent: String) -> String {
        let rows: [[String]] = t.all { $0.tag == "TR" }.map { tr in
            tr.children.filter { $0.tag == "TD" || $0.tag == "TH" }.map {
                inlines($0).replacingOccurrences(of: "|", with: "\\|").replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
            }
        }
        guard let first = rows.first else { return "" }
        let w = rows.map(\.count).max() ?? 0
        func line(_ r: [String]) -> String { indent + "| " + (0..<w).map { $0 < r.count ? r[$0] : "" }.joined(separator: " | ") + " |" }
        return ([line(first), indent + "|" + String(repeating: " --- |", count: w)] + rows.dropFirst().map(line)).joined(separator: "\n")
    }

    private static func inlines(_ el: HTMLNode) -> String { el.children.map(inlineNode).joined() }

    /// 行内内容：粗体、斜体、行内代码、链接、删除线
    private static func inlineNode(_ n: HTMLNode) -> String {
        guard let tag = n.tag else { return squash(n.text) }
        switch tag {
        case "STRONG", "B": return wrap(inlines(n), "**")
        case "EM", "I": return wrap(inlines(n), "*")
        case "DEL", "S": return wrap(inlines(n), "~~")
        case "CODE": let t = n.textContent; return t.contains("`") ? "`` " + t + " ``" : "`" + t + "`"
        case "A":
            let href = n.attrs["href"] ?? ""
            let text = inlines(n).trimmingCharacters(in: .whitespaces)
            let ok = href.range(of: "^(https?:|mailto:)", options: [.regularExpression, .caseInsensitive]) != nil
            return ok && !text.isEmpty ? (text == href ? href : "[\(text)](\(href))") : text
        case "BR": return "\n"
        case "IMG": return n.attrs["alt"] ?? ""
        default:
            if skipped.contains(tag) { return "" }
            if block.contains(tag) || isHeading(tag) || ["UL", "OL", "PRE", "TABLE", "BLOCKQUOTE"].contains(tag) { return "\n" + blocks(n, indent: "") + "\n" }
            return inlines(n)
        }
    }

    /// 标记包在文字外面，首尾空白放到标记外（「** 文字**」不算粗体）
    private static func wrap(_ t: String, _ mark: String) -> String {
        let core = t.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !core.isEmpty, let r = t.range(of: core) else { return t }
        return String(t[..<r.lowerBound]) + mark + core + mark + String(t[r.upperBound...])
    }

    /// HTML 里的连续空白算一个空格
    private static func squash(_ t: String) -> String {
        t.replacingOccurrences(of: "[ \t\r\n]+", with: " ", options: .regularExpression)
    }
}

/// 很小的 HTML 解析：够剪贴板里的网页片段用（标签、属性、文字、实体），不处理脚本
final class HTMLNode {
    let tag: String?
    var attrs: [String: String] = [:]
    var text = ""
    var children: [HTMLNode] = []

    init(tag: String?, text: String = "") { self.tag = tag; self.text = text }

    var textContent: String { tag == nil ? text : (tag == "BR" ? "\n" : children.map(\.textContent).joined()) }

    func first(where f: (HTMLNode) -> Bool) -> HTMLNode? {
        for c in children { if f(c) { return c }; if let x = c.first(where: f) { return x } }
        return nil
    }

    func all(_ f: (HTMLNode) -> Bool) -> [HTMLNode] {
        children.flatMap { (f($0) ? [$0] : []) + $0.all(f) }
    }

    private static let void: Set<String> = ["BR", "HR", "IMG", "INPUT", "META", "LINK", "WBR", "COL", "SOURCE", "AREA", "BASE"]
    private static let rawText: Set<String> = ["SCRIPT", "STYLE"]

    static func parse(_ html: String) -> HTMLNode {
        let root = HTMLNode(tag: "#ROOT")
        var stack = [root]
        let s = html as NSString
        let tagRe = try! NSRegularExpression(pattern: "<!--[\\s\\S]*?-->|<![^>]*>|<\\?[^>]*>|<(/?)([A-Za-z][A-Za-z0-9-]*)((?:\\s+[^\\s/>=]+(?:\\s*=\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s>]+))?)*)\\s*(/?)>")
        let attrRe = try! NSRegularExpression(pattern: "([^\\s/>=]+)(?:\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+)))?")
        var pos = 0
        var rawUntil: String?
        func addText(_ t: String) {
            guard !t.isEmpty else { return }
            stack.last!.children.append(HTMLNode(tag: nil, text: decode(t)))
        }
        while pos < s.length {
            if let end = rawUntil {
                let r = s.range(of: "</" + end, options: .caseInsensitive, range: NSRange(location: pos, length: s.length - pos))
                pos = r.location == NSNotFound ? s.length : r.location
                rawUntil = nil
                continue
            }
            guard let m = tagRe.firstMatch(in: html, range: NSRange(location: pos, length: s.length - pos)) else {
                addText(s.substring(from: pos)); break
            }
            addText(s.substring(with: NSRange(location: pos, length: m.range.location - pos)))
            pos = m.range.upperBound
            guard m.range(at: 2).location != NSNotFound else { continue }   // 注释、doctype
            let name = s.substring(with: m.range(at: 2)).uppercased()
            if m.range(at: 1).length > 0 {
                // 结束标签：关到最近的同名标签；没有就忽略
                if let i = stack.lastIndex(where: { $0.tag == name }), i > 0 { stack.removeSubrange(i...) }
                continue
            }
            // 新的 <li> / <p> 会自动结束前一个没关的
            if name == "LI", let i = stack.lastIndex(where: { $0.tag == "LI" }), !stack[i...].contains(where: { $0.tag == "UL" || $0.tag == "OL" }) { stack.removeSubrange(i...) }
            if name == "P", let i = stack.lastIndex(where: { $0.tag == "P" }), i == stack.count - 1 { stack.removeLast() }
            let node = HTMLNode(tag: name)
            let attrText = s.substring(with: m.range(at: 3))
            for a in attrRe.matches(in: attrText, range: NSRange(location: 0, length: (attrText as NSString).length)) {
                let key = (attrText as NSString).substring(with: a.range(at: 1)).lowercased()
                var val = ""
                for g in 2...4 where a.range(at: g).location != NSNotFound { val = (attrText as NSString).substring(with: a.range(at: g)) }
                node.attrs[key] = decode(val)
            }
            stack.last!.children.append(node)
            if rawText.contains(name) { rawUntil = name; continue }
            if !void.contains(name) && m.range(at: 4).length == 0 { stack.append(node) }
        }
        return root
    }

    private static let entities: [String: String] = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": " ", "#39": "'"]

    static func decode(_ t: String) -> String {
        guard t.contains("&") else { return t }
        let re = try! NSRegularExpression(pattern: "&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);")
        let ns = t as NSString
        var out = "", last = 0
        for m in re.matches(in: t, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            let name = ns.substring(with: m.range(at: 1))
            if let v = entities[name.lowercased()] { out += v }
            else if name.hasPrefix("#x"), let n = UInt32(name.dropFirst(2), radix: 16), let u = Unicode.Scalar(n) { out += String(u) }
            else if name.hasPrefix("#"), let n = UInt32(name.dropFirst()), let u = Unicode.Scalar(n) { out += String(u) }
            else { out += ns.substring(with: m.range) }
            last = m.range.upperBound
        }
        return out + ns.substring(from: last)
    }
}
