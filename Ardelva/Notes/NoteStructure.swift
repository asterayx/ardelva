import Foundation

// 笔记的结构：标题、段落（块）、块 ID（^abc123）、章节。和服务器 server/src/notes/structure.ts 同一套规则，
// 用例见 server/test/fixtures/note-structure.json。位置（from / to）都是 UTF-16 偏移，可以直接当 NSRange 用。

enum NoteStructure {
    struct Heading: Hashable {
        var level: Int
        var text: String
        var line: Int
        var from: Int
        var to: Int
    }

    enum BlockKind: String { case paragraph, list, quote, table }

    struct Block: Hashable {
        var id: String?
        /// 块的文字（去掉结尾的 ^id）
        var text: String
        var startLine: Int
        var endLine: Int
        var from: Int
        var to: Int
        var kind: BlockKind
    }

    private struct Line { var text: String; var from: Int; var to: Int }

    private static func re(_ p: String) -> NSRegularExpression { try! NSRegularExpression(pattern: p) }
    private static let headingRe = re(#"^(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$"#)
    private static let fenceRe = re(#"^\s*(```|~~~)"#)
    private static let listRe = re(#"^(\s*)([-*+]|\d+[.)])[ \t]+"#)
    private static let quoteRe = re(#"^\s*>"#)
    private static let tableRe = re(#"^\s*\|"#)
    static let blockIdRe = re(#"(?:^|\s)\^([A-Za-z0-9-]+)[ \t]*$"#)

    private static func lines(_ md: String) -> [Line] {
        var out: [Line] = []
        var from = 0
        for s in md.components(separatedBy: "\n") {
            let n = (s as NSString).length
            out.append(Line(text: s, from: from, to: from + n))
            from += n + 1
        }
        return out
    }

    private static func match(_ r: NSRegularExpression, _ s: String) -> NSTextCheckingResult? {
        r.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length))
    }

    /// 解析标题和块。跳过开头的 YAML 属性和代码块
    static func parse(_ md: String) -> (headings: [Heading], blocks: [Block]) {
        let ls = lines(md)
        let ns = md as NSString
        var headings: [Heading] = []
        var blocks: [Block] = []
        var i = 0
        if ls.first?.text == "---" {
            i = 1
            while i < ls.count && ls[i].text != "---" { i += 1 }
            i = i < ls.count ? i + 1 : 0
        }
        var cur: (kind: BlockKind, start: Int, end: Int, indent: Int)?
        func close() {
            guard let c = cur else { return }
            let from = ls[c.start].from, to = ls[c.end].to
            let raw = ns.substring(with: NSRange(location: from, length: to - from))
            var text = raw
            var id: String?
            let last = ls[c.end].text
            if let m = match(blockIdRe, last) {
                id = (last as NSString).substring(with: m.range(at: 1))
                let cut = (last as NSString).length - m.range.location
                text = (raw as NSString).substring(to: (raw as NSString).length - cut)
                while let ch = text.unicodeScalars.last, CharacterSet.whitespacesAndNewlines.contains(ch) { text.unicodeScalars.removeLast() }
            }
            blocks.append(Block(id: id, text: text, startLine: c.start, endLine: c.end, from: from, to: to, kind: c.kind))
            cur = nil
        }
        var fence: String?
        while i < ls.count {
            defer { i += 1 }
            let t = ls[i].text
            let f = match(fenceRe, t).map { (t as NSString).substring(with: $0.range(at: 1)) }
            if let open = fence { if f == open { fence = nil }; continue }
            if let f { close(); fence = f; continue }
            if t.trimmingCharacters(in: .whitespaces).isEmpty { close(); continue }
            if let h = match(headingRe, t) {
                close()
                let text = (t as NSString).substring(with: h.range(at: 2)).trimmingCharacters(in: .whitespaces)
                headings.append(Heading(level: h.range(at: 1).length, text: text, line: i, from: ls[i].from, to: ls[i].to))
                continue
            }
            let isList = match(listRe, t) != nil
            let kind: BlockKind = isList ? .list : match(quoteRe, t) != nil ? .quote : match(tableRe, t) != nil ? .table : .paragraph
            let indent = (t as NSString).length - (t.drop(while: { $0 == " " || $0 == "\t" }) as Substring).utf16.count
            if let c = cur {
                let continues: Bool
                if kind == .list { continues = false }
                else if c.kind == .list { continues = indent > c.indent || kind == .paragraph }
                else { continues = c.kind == kind }
                if continues && match(blockIdRe, ls[c.end].text) == nil { cur?.end = i; continue }
                close()
            }
            cur = (kind, i, i, indent)
        }
        close()
        return (headings, blocks)
    }

    /// 标题匹配用的键：去掉链接里不能写的字符（# | ^ : [ ]），合并空白，小写
    static func headingKey(_ s: String) -> String {
        headingLinkText(s).lowercased()
    }

    /// 标题写进 [[笔记#标题]] 时的样子：不能写的字符换成空格
    static func headingLinkText(_ s: String) -> String {
        let bad = CharacterSet(charactersIn: "#|^:[]")
        let replaced = String(String.UnicodeScalarView(s.precomposedStringWithCanonicalMapping.unicodeScalars.map { bad.contains($0) ? " " : $0 }))
        return replaced.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    /// 链接里的子目标：「标题」「上级#标题」「^块ID」
    static func parseSubpath(_ sub: String?) -> (heading: String?, block: String?) {
        guard let s = sub?.trimmingCharacters(in: .whitespaces), !s.isEmpty else { return (nil, nil) }
        if s.hasPrefix("^") { return (nil, String(s.dropFirst())) }
        let parts = s.split(separator: "#").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        return (parts.last, nil)
    }

    static func findHeading(_ md: String, _ heading: String) -> Heading? {
        let k = headingKey(heading)
        return parse(md).headings.first { headingKey($0.text) == k }
    }

    /// 章节：从这个标题到下一个同级或更高级的标题之前
    static func findSection(_ md: String, _ heading: String) -> (heading: Heading, range: NSRange, text: String)? {
        let hs = parse(md).headings
        let k = headingKey(heading)
        guard let idx = hs.firstIndex(where: { headingKey($0.text) == k }) else { return nil }
        let h = hs[idx]
        let ns = md as NSString
        let to = hs[(idx + 1)...].first(where: { $0.level <= h.level })?.from ?? ns.length
        var text = ns.substring(with: NSRange(location: h.from, length: to - h.from))
        while let ch = text.unicodeScalars.last, CharacterSet.whitespacesAndNewlines.contains(ch) { text.unicodeScalars.removeLast() }
        return (h, NSRange(location: h.from, length: to - h.from), text)
    }

    static func findBlock(_ md: String, _ id: String) -> Block? {
        parse(md).blocks.first { $0.id == id }
    }

    /// 「笔记#子目标」指向的内容：整篇（去掉属性）、某一节或某一块
    static func extract(_ md: String, sub: String?) -> String? {
        let (heading, block) = parseSubpath(sub)
        if let block { return findBlock(md, block)?.text }
        if let heading { return findSection(md, heading)?.text }
        if md.hasPrefix("---"), let r = try? NSRegularExpression(pattern: #"^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)"#),
           let m = r.firstMatch(in: md, range: NSRange(location: 0, length: (md as NSString).length)) {
            return String((md as NSString).substring(from: m.range.length).drop(while: { $0.isWhitespace || $0.isNewline }))
        }
        return md
    }

    /// 「标题」或「^块ID」在文中的位置
    static func position(_ md: String, sub: String) -> Int? {
        let (heading, block) = parseSubpath(sub)
        if let block { return findBlock(md, block)?.from }
        if let heading { return findHeading(md, heading)?.from }
        return nil
    }

    /// 新的块 ID：6 位小写字母数字
    static func newBlockId() -> String {
        let chars = Array("abcdefghijklmnopqrstuvwxyz0123456789")
        return String((0..<6).map { _ in chars.randomElement()! })
    }

    /// 给包含第 line 行的块加上块 ID（已有就用已有的）。那一行不在任何块里返回 nil
    static func ensureBlockId(_ md: String, line: Int, id: String = newBlockId()) -> (text: String, id: String)? {
        guard let b = parse(md).blocks.first(where: { line >= $0.startLine && line <= $0.endLine }) else { return nil }
        if let existing = b.id { return (md, existing) }
        let ns = md as NSString
        let tail = ns.substring(from: b.to)
        if b.kind == .table { return (ns.substring(to: b.to) + "\n\n^\(id)" + tail, id) }
        var head = ns.substring(to: b.to)
        while head.hasSuffix(" ") || head.hasSuffix("\t") { head.removeLast() }
        return (head + " ^\(id)" + tail, id)
    }
}
