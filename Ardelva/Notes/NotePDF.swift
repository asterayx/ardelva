import SwiftUI
import UIKit

// 笔记导出 PDF（和网页的「导出 PDF」同一套排版规则，见 server/web/ui/PrintNote.tsx）：
// A4，第一页是大标题和「文件夹 · 最后修改日期」，从第二页起页眉左边是标题、右边是导出日期，页脚左边是文件夹、右边是页码。
// 先把笔记整理成通用的 Markdown（去掉属性和 %%注释%%、[[双链]] 换成文字、![[图片]] 嵌进去、![[笔记]] 展开一层、
// 表格公式换成结果、查询块去掉、$$公式$$ 和画好的 Mermaid 图换成图片），再用系统的排版引擎分页。

@MainActor
enum NotePDF {
    /// 生成 PDF，写到临时文件夹，返回文件地址
    static func make(path: String, text: String, notes: NotesStore) throws -> URL {
        var images: [String: String] = [:]
        var md = prepare(text, path: path, notes: notes, images: &images, depth: 0)
        md = TableFormula.computeTables(in: md)

        // 标题：正文第一行是一级标题就用它，否则用文件名
        var title = NotePaths.baseName(path)
        let trimmed = md.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("# "), let first = trimmed.components(separatedBy: "\n").first {
            title = String(first.dropFirst(2)).trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "*", with: "")
            md = String(trimmed.dropFirst(first.count))
        }
        var body = MarkdownHTML.body(md)
        // 待办不要列表圆点（和网页排版页一样）
        for box in ["☐", "☑", "☒"] { body = body.replacingOccurrences(of: "<li>\(box) ", with: "<li class=\"task\">\(box) ") }
        for (token, html) in images {
            body = body.replacingOccurrences(of: "<p>\(token)</p>", with: html).replacingOccurrences(of: token, with: html)
        }
        let folder = NotePaths.parent(path)
        let modified = notes.items.first { $0.path == path }?.modified ?? Date()
        let meta = [folder, String(localized: "最后修改 \(dateText(modified, long: true))")].filter { !$0.isEmpty }.joined(separator: " · ")
        let html = """
        <!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>\(css)</style></head><body>
        <h1 class="doc-title">\(MarkdownHTML.esc(title))</h1><div class="doc-meta">\(MarkdownHTML.esc(meta))</div>
        \(body)
        </body></html>
        """
        let data = render(html: html, title: title, folder: folder)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("NotePDF", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(NotePaths.safeFileName(title) + ".pdf")
        try data.write(to: url, options: .atomic)
        return url
    }

    private static func dateText(_ d: Date, long: Bool = false) -> String {
        let c = Calendar.current.dateComponents([.year, .month, .day], from: d)
        let y = c.year ?? 0, m = c.month ?? 0, day = c.day ?? 0
        return long ? d.formatted(date: .long, time: .omitted) : String(format: "%04d-%02d-%02d", y, m, day)
    }

    // MARK: 整理 Markdown

    private static let calloutNames: [String: String] = [
        "note": String(localized: "注意"), "info": String(localized: "信息"), "tip": String(localized: "提示"), "hint": String(localized: "提示"), "important": String(localized: "重要"), "success": String(localized: "完成"), "check": String(localized: "完成"),
        "done": String(localized: "完成"), "question": String(localized: "问题"), "faq": String(localized: "问题"), "warning": String(localized: "警告"), "caution": String(localized: "警告"), "attention": String(localized: "警告"),
        "failure": String(localized: "失败"), "danger": String(localized: "危险"), "error": String(localized: "错误"), "bug": String(localized: "缺陷"), "example": String(localized: "示例"), "quote": String(localized: "引用"),
        "abstract": String(localized: "摘要"), "summary": String(localized: "摘要"), "tldr": String(localized: "摘要"), "todo": String(localized: "待办"),
    ]

    private static func re(_ p: String) -> NSRegularExpression { try! NSRegularExpression(pattern: p, options: [.anchorsMatchLines]) }
    private static func sub(_ s: String, _ p: String, _ t: String) -> String {
        re(p).stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: t)
    }

    /// 在代码块外面的部分上做替换（代码块原样保留）
    private static func outsideCode(_ md: String, _ fn: (String) -> String) -> String {
        var out: [String] = [], buf: [String] = []
        var fence: String?
        for line in md.components(separatedBy: "\n") {
            let t = line.trimmingCharacters(in: .whitespaces)
            if let f = fence {
                out.append(line)
                if t.hasPrefix(f) { fence = nil }
            } else if t.hasPrefix("```") || t.hasPrefix("~~~") {
                if !buf.isEmpty { out.append(fn(buf.joined(separator: "\n"))); buf = [] }
                fence = String(t.prefix(3))
                out.append(line)
            } else {
                buf.append(line)
            }
        }
        if !buf.isEmpty { out.append(fn(buf.joined(separator: "\n"))) }
        return out.joined(separator: "\n")
    }

    private static func linkText(_ target: String, _ alias: String?) -> String {
        if let a = alias?.trimmingCharacters(in: .whitespaces), !a.isEmpty { return a }
        let parts = target.components(separatedBy: "#")
        let name = NotePaths.baseName(parts[0].isEmpty ? target : parts[0])
        if parts.count > 1, !parts[1].hasPrefix("^"), !parts[1].isEmpty { return "\(name) › \(parts[1])" }
        return name
    }

    private static func prepare(_ text: String, path: String, notes: NotesStore, images: inout [String: String], depth: Int) -> String {
        var md = NoteStructure.extract(text, sub: nil) ?? text
        // 查询块、Mermaid、$$公式$$（按行扫描，代码块整块处理）
        var lines: [String] = []
        let all = md.components(separatedBy: "\n")
        var i = 0
        while i < all.count {
            let t = all[i].trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("```") || t.hasPrefix("~~~") {
                let mark = String(t.prefix(3))
                let lang = t.dropFirst(3).trimmingCharacters(in: CharacterSet(charactersIn: "`~ ")).lowercased()
                var j = i + 1
                while j < all.count, !all[j].trimmingCharacters(in: .whitespaces).hasPrefix(mark) { j += 1 }
                let code = all[(i + 1)..<min(j, all.count)].joined(separator: "\n")
                if ["tasks", "pages", "calendar"].contains(lang) { i = j + 1; continue }
                if lang == "mermaid", let img = MermaidRenderer.shared.cached(code, dark: false) {
                    lines.append(placeholder(img, width: nil, images: &images)); i = j + 1; continue
                }
                lines.append(contentsOf: all[i...min(j, all.count - 1)])
                i = j + 1
                continue
            }
            if t.hasPrefix("$$") {
                let one = t.count > 4 && t.hasSuffix("$$")
                var j = i
                if !one { j = i + 1; while j < all.count, !all[j].trimmingCharacters(in: .whitespaces).hasSuffix("$$") { j += 1 } }
                if j < all.count {
                    var tex = all[i...j].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                    tex = String(tex.dropFirst(2).dropLast(2))
                    if let m = MathRenderer.render(tex, fontSize: 15, color: .black, display: true, serif: true) {
                        lines.append(placeholder(m.image, width: nil, images: &images, center: true)); i = j + 1; continue
                    }
                }
            }
            lines.append(all[i])
            i += 1
        }
        md = listLines(lines.joined(separator: "\n"))

        md = outsideCode(md) { t in
            var s = t
            s = sub(s, #"%%[\s\S]*?%%"#, "")
            s = sub(s, #"==([^=\n]+)=="#, "**$1**")
            s = sub(s, #"[ \t]\^[a-zA-Z0-9-]+[ \t]*$"#, "")
            s = sub(s, #"^(\s*>\s*)\[!(\w+)\][+-]?[ \t]*$"#, "$1**[[CALLOUT:$2]]**")
            s = sub(s, #"^(\s*>\s*)\[!(\w+)\][+-]?[ \t]+(.+)$"#, "$1**$3**")
            // 提示框没写标题：用类型的中文名
            for (k, v) in calloutNames { s = s.replacingOccurrences(of: "[[CALLOUT:\(k)]]", with: v, options: .caseInsensitive) }
            s = sub(s, #"\[\[CALLOUT:(\w+)\]\]"#, "$1")
            // 待办：[x] 完成、[-] 取消、其他（[ ]、[/] 进行中…）未完成；有序列表、空待办、[ ] 后面是不换行空格的也认
            let item = #"^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)"#, end = #"(?:[ \t\x{00A0}]+|$)"#
            s = sub(s, item + #"\[[xX]\]"# + end, "$1☑ ")
            s = sub(s, item + #"\[-\]"# + end, "$1☒ ")
            s = sub(s, item + #"\[[^\]xX-]\]"# + end, "$1☐ ")
            return s
        }

        // 整行的 ![[...]]：图片嵌进去，笔记展开一层，其他附件写文件名
        let embed = re(#"^[ \t]*!\[\[([^\]|#]+)(#[^\]|]*)?(?:\|([^\]]*))?\]\][ \t]*$"#)
        let ns = md as NSString
        var out = md
        for m in embed.matches(in: md, range: NSRange(location: 0, length: ns.length)).reversed() {
            let target = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespaces)
            let subpath = m.range(at: 2).location != NSNotFound ? ns.substring(with: m.range(at: 2)) : nil
            let alias = m.range(at: 3).location != NSNotFound ? ns.substring(with: m.range(at: 3)) : nil
            var rep = "*\(linkText(target + (subpath ?? ""), alias))*"
            if NotePaths.isImage(target), let f = notes.attachment(for: target), let img = UIImage(contentsOfFile: notes.url(f.path).path) {
                rep = "\n" + placeholder(img, width: alias.flatMap { Double($0) }.map { CGFloat($0) }, images: &images) + "\n"
            } else if depth < 1, let p = NotePaths.resolve(target, in: notes.markdownPaths, from: path),
                      let part = NoteStructure.extract(notes.read(p), sub: subpath.map { String($0.dropFirst()) }) {
                // 嵌进来的笔记标题降两级，不和正文的大标题抢
                let inner = prepare(part, path: p, notes: notes, images: &images, depth: depth + 1)
                rep = outsideCode(inner) { sub($0, #"^(#{1,4})(?=\s)"#, "$1##") }
            } else if let f = notes.attachment(for: target) {
                rep = "📎 " + NotePaths.fileName(f.path)
            }
            out = (out as NSString).replacingCharacters(in: m.range, with: rep)
        }
        md = out

        return outsideCode(md) { t in
            var s = sub(t, #"!\[\[([^\]|]+)\|([^\]]*)\]\]"#, "*$2*")
            s = sub(s, #"!\[\[([^\]|]+)\]\]"#, "*$1*")
            let link = re(#"\[\[([^\]|]+)(?:\|([^\]]*))?\]\]"#)
            let n = s as NSString
            var r = s
            for m in link.matches(in: s, range: NSRange(location: 0, length: n.length)).reversed() {
                let target = n.substring(with: m.range(at: 1))
                let alias = m.range(at: 2).location != NSNotFound ? n.substring(with: m.range(at: 2)) : nil
                r = (r as NSString).replacingCharacters(in: m.range, with: linkText(target, alias))
            }
            return r
        }
    }

    /// 列表、待办按编辑器里看到的那样一行一项（和 server/src/notes/print.ts 的 listLines 同一套规则，阅读模式也用）：
    /// 不在列表里时，列表前面是段落就补一个空行，整段列表去掉多余的缩进（段落后面按 Tab 缩进的待办不会变成第三层列表）。
    nonisolated static func listLines(_ md: String) -> String {
        let r = { (p: String) in try! NSRegularExpression(pattern: p) }
        let listItem = r(#"^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+\S"#)
        let rule = r(#"^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$"#)
        let otherBlock = r(#"^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|\||<)"#)
        func match(_ x: NSRegularExpression, _ s: String) -> NSTextCheckingResult? {
            x.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length))
        }
        func width(_ s: String) -> Int {
            var w = 0
            for c in s {
                if c == "\t" { w += 4 - w % 4 } else if c == " " { w += 1 } else { break }
            }
            return w
        }
        func dedent(_ line: String, _ n: Int) -> String {
            var w = 0
            var i = line.startIndex
            while i < line.endIndex, w < n, line[i] == " " || line[i] == "\t" {
                w += line[i] == "\t" ? 4 - w % 4 : 1
                i = line.index(after: i)
            }
            return String(repeating: " ", count: max(0, w - n)) + String(line[i...])
        }
        var out: [String] = []
        var fence: String?
        var prev = "blank"
        var inList = false
        var shift = 0
        for raw in md.components(separatedBy: "\n") {
            var line = raw
            let t = line.trimmingCharacters(in: .whitespaces)
            let mark: String? = t.hasPrefix("```") || t.hasPrefix("~~~") ? String(t.prefix(3)) : nil
            if let f = fence {
                out.append(shift > 0 ? dedent(line, shift) : line)
                if t.hasPrefix(f) { fence = nil }
                continue
            }
            if t.isEmpty { out.append(line); prev = "blank"; continue }
            if match(rule, line) == nil, let m = match(listItem, line) {
                if !inList {
                    if prev == "para" { out.append("") }
                    inList = true
                    shift = width((line as NSString).substring(with: m.range(at: 1)))
                }
                if shift > 0 { line = dedent(line, shift) }
                out.append(line)
                prev = "list"
                continue
            }
            if inList {
                // 列表里的续行（缩进的，或者紧跟着的续行）；空行后面顶格写的才算列表结束
                let d = dedent(line, shift)
                if width(line) > shift || (prev != "blank" && match(otherBlock, d) == nil && match(rule, d) == nil) {
                    if mark != nil { fence = mark }
                    out.append(d)
                    prev = "list"
                    continue
                }
                inList = false
                shift = 0
            }
            out.append(line)
            if let f = mark {
                fence = f
                prev = "other"
            } else {
                prev = match(otherBlock, line) != nil || match(rule, line) != nil ? "other" : "para"
            }
        }
        return out.joined(separator: "\n")
    }

    /// 图片换成占位符（单独一段），最后换成 <img>
    private static func placeholder(_ img: UIImage, width: CGFloat?, images: inout [String: String], center: Bool = false) -> String {
        let token = "ARDPDFIMG\(images.count)X"
        var image = img
        let maxPx: CGFloat = 1600
        if image.size.width * image.scale > maxPx {
            let k = maxPx / (image.size.width * image.scale)
            let size = CGSize(width: image.size.width * image.scale * k, height: image.size.height * image.scale * k)
            let fmt = UIGraphicsImageRendererFormat()
            fmt.scale = 1
            image = UIGraphicsImageRenderer(size: size, format: fmt).image { _ in img.draw(in: CGRect(origin: .zero, size: size)) }
        }
        let png = image.pngData()
        let data = (png.map { $0.count < 600_000 } ?? false) ? png : image.jpegData(compressionQuality: 0.85)
        let mime = data == png ? "image/png" : "image/jpeg"
        let w = width.map { "width:\(Int(min($0 * 0.75, 480)))pt;" } ?? (center ? "max-width:100%;" : "")
        images[token] = "<div class=\"\(center ? "math" : "img")\"><img style=\"\(w)\" src=\"data:\(mime);base64,\(data?.base64EncodedString() ?? "")\"></div>"
        return "\n\(token)\n"
    }

    // MARK: 排版

    private static let css = """
    @page { size: A4; }
    body { font-family: "Iowan Old Style", "Songti SC", "PingFang SC", serif; font-size: 10.5pt; line-height: 1.75; color: #1d1c1a; margin: 0; }
    h1, h2, h3, h4, h5, h6 { font-family: "PingFang SC", -apple-system, sans-serif; color: #141413; line-height: 1.35; page-break-after: avoid; }
    h1.doc-title { font-size: 23pt; font-weight: 700; margin: 6pt 0 6pt; }
    .doc-meta { font-family: "PingFang SC", -apple-system, sans-serif; font-size: 8.5pt; color: #8a867e; padding-bottom: 14pt; margin-bottom: 20pt; border-bottom: 1.2pt solid #1d1c1a; }
    h1 { font-size: 17pt; font-weight: 700; margin: 24pt 0 8pt; }
    h2 { font-size: 14pt; font-weight: 600; margin: 22pt 0 8pt; padding-bottom: 4pt; border-bottom: 0.5pt solid #e2ded6; }
    h3 { font-size: 12pt; font-weight: 600; margin: 16pt 0 6pt; }
    h4, h5, h6 { font-size: 10.5pt; font-weight: 600; margin: 14pt 0 4pt; }
    p { margin: 0 0 9pt; text-align: justify; }
    ul, ol { margin: 0 0 9pt; padding-left: 18pt; }
    li { margin: 2pt 0; }
    li.task { list-style: none; margin-left: -13pt; }
    strong { font-weight: 700; color: #000; }
    a { color: #1f5d99; text-decoration: none; }
    blockquote { margin: 0 0 10pt; padding: 6pt 12pt; border-left: 2.4pt solid #c9c2b4; background: #f7f5f1; color: #3d3b37; }
    hr { border: none; border-top: 0.5pt solid #cfcac0; margin: 16pt 0; }
    code { font-family: Menlo, monospace; font-size: 0.86em; background: #f1efea; padding: 0 3pt; border-radius: 3pt; }
    pre { font-family: Menlo, monospace; font-size: 8.4pt; line-height: 1.55; background: #f7f6f3; border: 0.5pt solid #e4e0d8; border-radius: 4pt; padding: 8pt 10pt; margin: 0 0 10pt; white-space: pre-wrap; page-break-inside: avoid; }
    pre code { background: none; padding: 0; font-size: inherit; }
    table { width: 100%; border-collapse: collapse; margin: 0 0 11pt; font-family: "PingFang SC", -apple-system, sans-serif; font-size: 9pt; line-height: 1.5; }
    th { background: #f1efea; font-weight: 600; text-align: left; }
    th, td { border: 0.5pt solid #d6d1c7; padding: 4.5pt 7pt; vertical-align: top; }
    tr { page-break-inside: avoid; }
    .img { text-align: center; margin: 6pt 0 11pt; page-break-inside: avoid; }
    .img img { max-width: 100%; max-height: 560pt; }
    .math { text-align: center; margin: 8pt 0; }
    """

    private static func render(html: String, title: String, folder: String) -> Data {
        let formatter = UIMarkupTextPrintFormatter(markupText: html)
        let renderer = Renderer(title: title, date: dateText(Date()), folder: folder)
        renderer.addPrintFormatter(formatter, startingAtPageAt: 0)
        let paper = CGRect(x: 0, y: 0, width: 595.2, height: 841.8)
        // 左右 19 mm；上下留出页眉、页脚的位置
        let printable = CGRect(x: 54, y: 34, width: paper.width - 108, height: paper.height - 34 - 30)
        renderer.headerHeight = 32
        renderer.footerHeight = 30
        renderer.setValue(NSValue(cgRect: paper), forKey: "paperRect")
        renderer.setValue(NSValue(cgRect: printable), forKey: "printableRect")
        let data = NSMutableData()
        UIGraphicsBeginPDFContextToData(data, paper, [kCGPDFContextTitle as String: title, kCGPDFContextCreator as String: "Ardelva"])
        renderer.prepare(forDrawingPages: NSRange(location: 0, length: renderer.numberOfPages))
        for i in 0..<renderer.numberOfPages {
            UIGraphicsBeginPDFPage()
            renderer.drawPage(at: i, in: UIGraphicsGetPDFContextBounds())
        }
        UIGraphicsEndPDFContext()
        return data as Data
    }

    /// 页眉（第二页起：左边标题、右边导出日期、下面一条细线）和页脚（左边文件夹、右边页码）
    private final class Renderer: UIPrintPageRenderer {
        let title: String, date: String, folder: String
        init(title: String, date: String, folder: String) {
            self.title = title; self.date = date; self.folder = folder
            super.init()
        }

        private var attrs: [NSAttributedString.Key: Any] {
            [.font: UIFont.systemFont(ofSize: 8), .foregroundColor: UIColor(red: 0.54, green: 0.53, blue: 0.49, alpha: 1)]
        }

        private func draw(_ text: String, in rect: CGRect, right: Bool, top: Bool) {
            let maxW = rect.width * 0.62
            let s = NSAttributedString(string: text, attributes: attrs)
            let size = s.boundingRect(with: CGSize(width: maxW, height: 20), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], context: nil).size
            let x = right ? rect.maxX - size.width : rect.minX
            let y = top ? rect.maxY - size.height - 8 : rect.minY + 8
            s.draw(with: CGRect(x: x, y: y, width: min(size.width, maxW), height: size.height), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], context: nil)
        }

        override func drawHeaderForPage(at pageIndex: Int, in headerRect: CGRect) {
            guard pageIndex > 0 else { return }
            draw(title, in: headerRect, right: false, top: true)
            draw(date, in: headerRect, right: true, top: true)
            let line = UIBezierPath()
            line.move(to: CGPoint(x: headerRect.minX, y: headerRect.maxY - 3))
            line.addLine(to: CGPoint(x: headerRect.maxX, y: headerRect.maxY - 3))
            line.lineWidth = 0.5
            UIColor(red: 0.85, green: 0.83, blue: 0.8, alpha: 1).setStroke()
            line.stroke()
        }

        override func drawFooterForPage(at pageIndex: Int, in footerRect: CGRect) {
            if !folder.isEmpty { draw(folder, in: footerRect, right: false, top: false) }
            draw("\(pageIndex + 1) / \(numberOfPages)", in: footerRect, right: true, top: false)
        }
    }
}

/// 系统分享面板（导出的 PDF 存到「文件」、发微信等）
struct ShareFileSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ vc: UIActivityViewController, context: Context) {}
}
