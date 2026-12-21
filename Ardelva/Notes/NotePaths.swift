import Foundation

// 笔记库的路径规则和 Markdown 解析（标题、双链），和服务器 server/src/notes/paths.ts 同一套规则。

enum NotePaths {
    static let maxNoteBytes = 1024 * 1024
    static let maxAttachmentBytes = 50 * 1024 * 1024

    /// 规范化并校验路径：NFC、/ 分隔、不以 / 开头、没有 . / .. / 空段 / 隐藏段 / 非法字符。不合法返回 nil
    static func normalize(_ raw: String) -> String? {
        var p = raw.precomposedStringWithCanonicalMapping.replacingOccurrences(of: "\\", with: "/")
        while p.contains("//") { p = p.replacingOccurrences(of: "//", with: "/") }
        p = p.trimmingCharacters(in: CharacterSet(charactersIn: "/")).trimmingCharacters(in: .whitespaces)
        guard !p.isEmpty, p.count <= 300 else { return nil }
        let bad = CharacterSet(charactersIn: "<>:\"|?*").union(.controlCharacters)
        for s in p.split(separator: "/", omittingEmptySubsequences: false) {
            let seg = String(s)
            if seg.isEmpty || seg != seg.trimmingCharacters(in: .whitespaces) || seg.hasPrefix(".") { return nil }
            if seg.rangeOfCharacter(from: bad) != nil { return nil }
        }
        return p
    }

    static func key(_ p: String) -> String { p.precomposedStringWithCanonicalMapping.lowercased() }

    static func isMarkdown(_ p: String) -> Bool {
        let l = p.lowercased()
        return l.hasSuffix(".md") || l.hasSuffix(".markdown")
    }

    static func fileName(_ p: String) -> String { p.split(separator: "/").last.map(String.init) ?? p }

    /// 文件名去掉 .md
    static func baseName(_ p: String) -> String {
        let n = fileName(p)
        guard isMarkdown(n) else { return n }
        return n.lowercased().hasSuffix(".markdown") ? String(n.dropLast(9)) : String(n.dropLast(3))
    }

    static func parent(_ p: String) -> String {
        guard let i = p.lastIndex(of: "/") else { return "" }
        return String(p[..<i])
    }

    static func join(_ dir: String, _ name: String) -> String { dir.isEmpty ? name : "\(dir)/\(name)" }

    /// 任意文字 → 可用的文件名
    static func safeFileName(_ title: String, fallback: String = "未命名") -> String {
        let bad = CharacterSet(charactersIn: "<>:\"|?*\\/#^[]").union(.controlCharacters)
        var s = title.precomposedStringWithCanonicalMapping.components(separatedBy: bad).joined(separator: " ")
        s = s.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        while s.hasPrefix(".") { s.removeFirst() }
        s = s.trimmingCharacters(in: .whitespaces)
        if s.isEmpty { s = fallback }
        return String(s.prefix(80)).trimmingCharacters(in: .whitespaces)
    }

    // MARK: 链接

    struct WikiLink: Hashable {
        var target: String
        var heading: String?
        var alias: String?
        var embed: Bool
        /// 在原文里的范围（UTF-16）
        var range: NSRange
    }

    static let wikiRegex = try! NSRegularExpression(pattern: #"(!?)\[\[([^\[\]\n]+?)\]\]"#)
    static let fenceRegex = try! NSRegularExpression(pattern: #"^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$"#, options: [.anchorsMatchLines])
    static let inlineCodeRegex = try! NSRegularExpression(pattern: #"`[^`\n]*`"#)

    /// 代码块和行内代码的范围（里面的 [[ ]] 不算链接）
    static func codeRanges(_ text: String) -> [NSRange] {
        let ns = text as NSString
        let all = NSRange(location: 0, length: ns.length)
        return fenceRegex.matches(in: text, range: all).map(\.range) + inlineCodeRegex.matches(in: text, range: all).map(\.range)
    }

    static func parseLinks(_ text: String) -> [WikiLink] {
        let ns = text as NSString
        let code = codeRanges(text)
        return wikiRegex.matches(in: text, range: NSRange(location: 0, length: ns.length)).compactMap { m in
            if code.contains(where: { NSIntersectionRange($0, m.range).length > 0 }) { return nil }
            let inner = ns.substring(with: m.range(at: 2))
            let parts = inner.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            let th = parts[0].split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            let target = th[0].trimmingCharacters(in: .whitespaces)
            let heading = th.count > 1 ? th[1].trimmingCharacters(in: .whitespaces) : nil
            if target.isEmpty && heading == nil { return nil }
            return WikiLink(target: target, heading: heading?.isEmpty == true ? nil : heading,
                            alias: parts.count > 1 ? parts[1].trimmingCharacters(in: .whitespaces) : nil,
                            embed: ns.substring(with: m.range(at: 1)) == "!", range: m.range)
        }
    }

    /// 链接匹配键：最后一段、去掉 .md、小写
    static func linkKey(_ target: String) -> String {
        baseName(target.replacingOccurrences(of: "\\", with: "/")).precomposedStringWithCanonicalMapping.lowercased()
    }

    /// 解析链接目标：先精确路径，再按文件名，同名多个时同目录优先、路径短的优先
    static func resolve(_ target: String, in paths: [String], from: String? = nil) -> String? {
        var t = target
        while t.hasPrefix("/") { t.removeFirst() }
        let withExt = isMarkdown(t) ? t : t + ".md"
        if let exact = paths.first(where: { key($0) == key(withExt) || key($0) == key(t) }) { return exact }
        let k = linkKey(t)
        let hits = paths.filter { linkKey($0) == k }
        guard !hits.isEmpty else { return nil }
        let dir = from.map(parent) ?? ""
        return hits.sorted { a, b in
            let sa = parent(a) == dir, sb = parent(b) == dir
            if sa != sb { return sa }
            let ca = a.split(separator: "/").count, cb = b.split(separator: "/").count
            if ca != cb { return ca < cb }
            return a.count < b.count
        }.first
    }

    /// 改名 / 移动后，把指向 oldPath 的 [[链接]] 改成指向 newPath。没改返回 nil
    static func rewriteLinks(_ text: String, old oldPath: String, new newPath: String) -> String? {
        let ns = text as NSString
        let oldKey = linkKey(oldPath)
        let oldNoExt = stripExt(oldPath).lowercased()
        var out = ""
        var last = 0
        var changed = false
        for m in wikiRegex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let inner = ns.substring(with: m.range(at: 2))
            let parts = inner.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            let th = parts[0].split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            let t = th[0].trimmingCharacters(in: .whitespaces)
            guard !t.isEmpty else { continue }
            let match = t.contains("/") ? stripExt(t).lowercased() == oldNoExt : linkKey(t) == oldKey
            guard match else { continue }
            changed = true
            let nt = t.contains("/") ? stripExt(newPath) : baseName(newPath)
            var rep = ns.substring(with: m.range(at: 1)) + "[[" + nt
            if th.count > 1 { rep += "#" + th[1] }
            if parts.count > 1 { rep += "|" + parts[1] }
            rep += "]]"
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last)) + rep
            last = m.range.location + m.range.length
        }
        guard changed else { return nil }
        return out + ns.substring(from: last)
    }

    private static func stripExt(_ p: String) -> String {
        let l = p.lowercased()
        if l.hasSuffix(".markdown") { return String(p.dropLast(9)) }
        if l.hasSuffix(".md") { return String(p.dropLast(3)) }
        return p
    }

    /// 标题：frontmatter 的 title 或第一个一级标题，否则文件名
    static func title(_ text: String, path: String) -> String {
        var body = Substring(text)
        if text.hasPrefix("---\n"), let end = text.range(of: "\n---", range: text.index(text.startIndex, offsetBy: 4)..<text.endIndex) {
            let fm = text[text.index(text.startIndex, offsetBy: 4)..<end.lowerBound]
            for line in fm.split(separator: "\n") where line.hasPrefix("title:") {
                let v = line.dropFirst(6).trimmingCharacters(in: CharacterSet(charactersIn: " \"'"))
                if !v.isEmpty { return v }
            }
            body = text[end.upperBound...]
        }
        for line in body.split(separator: "\n", omittingEmptySubsequences: true).prefix(50) where line.hasPrefix("# ") {
            let t = line.dropFirst(2).trimmingCharacters(in: CharacterSet(charactersIn: " #"))
            if !t.isEmpty { return t }
        }
        return baseName(path)
    }

    /// 正文从哪里开始（UTF-16 偏移）：开头有属性（--- 块）时是结束的 --- 行之后，否则是 0。起始光标放在这里，不落在属性里
    static func bodyStart(_ text: String) -> Int {
        guard text.hasPrefix("---\n") || text.hasPrefix("---\r\n") else { return 0 }
        let ns = text as NSString
        var loc = ns.lineRange(for: NSRange(location: 0, length: 0)).upperBound
        while loc < ns.length {
            let r = ns.lineRange(for: NSRange(location: loc, length: 0))
            if ns.substring(with: r).trimmingCharacters(in: .whitespacesAndNewlines) == "---" { return r.upperBound }
            loc = r.upperBound
        }
        return 0
    }

    /// frontmatter 原文（不含 --- 行），没有返回 nil
    static func frontmatter(_ text: String) -> String? {
        guard text.hasPrefix("---\n") || text.hasPrefix("---\r\n") else { return nil }
        let lines = text.components(separatedBy: "\n")
        guard let end = lines.dropFirst().firstIndex(where: { $0.trimmingCharacters(in: .whitespaces) == "---" }) else { return nil }
        return lines[1..<end].joined(separator: "\n")
    }

    /// frontmatter 里的列表属性：「key: [a, b]」「key:\n  - a」「key: a」三种写法（和服务器 frontmatterList 一致）
    static func frontmatterList(_ fm: String, key: String) -> [String] {
        var out: [String] = []
        let lines = fm.components(separatedBy: "\n")
        for (i, line) in lines.enumerated() where line.hasPrefix(key + ":") {
            let v = line.dropFirst(key.count + 1).trimmingCharacters(in: .whitespaces)
            if v.hasPrefix("[") && v.hasSuffix("]") {
                out += v.dropFirst().dropLast().split(separator: ",").map(String.init)
            } else if v.isEmpty {
                for l in lines[(i + 1)...] {
                    let t = l.trimmingCharacters(in: .whitespaces)
                    guard t.hasPrefix("-") else { break }
                    out.append(String(t.dropFirst()))
                }
            } else {
                out.append(v)
            }
        }
        return out.map { $0.trimmingCharacters(in: CharacterSet(charactersIn: " \t\"'")) }.filter { !$0.isEmpty }
    }

    /// 别名：frontmatter 的 aliases（或 alias）
    static func aliases(_ text: String) -> [String] {
        guard let fm = frontmatter(text) else { return [] }
        var seen = Set<String>()
        return (frontmatterList(fm, key: "aliases") + frontmatterList(fm, key: "alias")).filter { seen.insert($0).inserted }
    }

    /// frontmatter 的 icon：emoji 或内置图标名（NoteIcon）；没有时 nil（和服务器 parseIconProp 一致）
    static func iconProp(_ text: String) -> String? {
        guard let fm = frontmatter(text) else { return nil }
        for line in fm.components(separatedBy: "\n") where line.hasPrefix("icon:") {
            let v = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                .trimmingCharacters(in: CharacterSet(charactersIn: "\"'")).trimmingCharacters(in: .whitespaces)
            return v.isEmpty ? nil : v
        }
        return nil
    }

    /// 改笔记的 icon 属性（nil 去掉）：只动这一行；去掉后 frontmatter 空了就整个去掉（和服务器 withNoteIcon 一致）
    static func withIcon(_ text: String, _ icon: String?) -> String {
        let v = icon?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var line: String?
        if !v.isEmpty {
            let quote = v.first.map { "\t #&*!|>'\"%@`{[-?:,".contains($0) } == true || v.contains(": ") || v.contains(" #")
            line = "icon: " + (quote ? "\"" + v.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\"" : v)
        }
        var lines = text.components(separatedBy: "\n")
        let isFence = { (l: String) in l.trimmingCharacters(in: CharacterSet(charactersIn: " \t\r")) == "---" }
        guard let first = lines.first, isFence(first), let end = lines.indices.dropFirst().first(where: { isFence(lines[$0]) }) else {
            return line.map { "---\n\($0)\n---\n\n" + text } ?? text
        }
        var fm = Array(lines[1..<end])
        if let i = fm.firstIndex(where: { $0.hasPrefix("icon:") }) {
            if let line { fm[i] = line } else { fm.remove(at: i) }
        } else if let line {
            fm.insert(line, at: 0)
        } else {
            return text
        }
        lines = Array(lines[(end + 1)...])
        let rest = lines.joined(separator: "\n")
        if fm.isEmpty { return rest.hasPrefix("\n") ? String(rest.dropFirst()) : rest }
        return "---\n" + fm.joined(separator: "\n") + "\n---\n" + rest
    }

    private static let tagRegex = try! NSRegularExpression(pattern: #"(?:^|[\s(（，,。])#(?!(?=[0-9A-Fa-f]{0,7}\d)(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})(?![\p{L}\p{N}_\-/]))([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)"#, options: [.anchorsMatchLines])

    /// 标签：正文里的 #标签（支持中文和 a/b 层级）+ frontmatter 的 tags（和服务器 parseTags 一致）
    static func tags(_ text: String) -> [String] {
        var out: [String] = []
        var seen = Set<String>()
        func add(_ t: String) {
            var v = t.trimmingCharacters(in: .whitespaces)
            while let f = v.first, "\"'#".contains(f) { v.removeFirst() }
            while let l = v.last, "\"'".contains(l) { v.removeLast() }
            if !v.isEmpty, !v.allSatisfy(\.isNumber), seen.insert(v).inserted { out.append(v) }
        }
        var body = text
        if let fm = frontmatter(text) {
            for t in frontmatterList(fm, key: "tags") {
                // 「tags: a b」这种单行写法按空白和逗号分开
                t.components(separatedBy: CharacterSet(charactersIn: ", \t")).forEach(add)
            }
            if let p = NoteProperties.split(text) { body = (text as NSString).substring(from: p.end) }
        }
        let ns = body as NSString
        let code = codeRanges(body)
        for m in tagRegex.matches(in: body, range: NSRange(location: 0, length: ns.length)) {
            let r = m.range(at: 1)
            if code.contains(where: { NSIntersectionRange($0, r).length > 0 }) { continue }
            add(ns.substring(with: r))
        }
        return out
    }

    /// 用文档那一屏（网页的文档预览：翻页、AI 摘要、读书笔记、问这份文件）打开的附件，和 server/src/notes/documentBrief.ts 的 isDocument 一致
    static func isDocument(_ p: String) -> Bool {
        ["pdf", "ppt", "pptx"].contains((p as NSString).pathExtension.lowercased())
    }

    /// 文档那一屏的地址（server/web/embed/screen.tsx 的 /document）
    static func documentScreen(_ p: String) -> String {
        var c = URLComponents()
        c.path = "/document"
        c.queryItems = [URLQueryItem(name: "path", value: p)]
        return c.string ?? "/document"
    }

    static func isImage(_ p: String) -> Bool {
        ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp"].contains((p as NSString).pathExtension.lowercased())
    }

    static func yamlString(_ s: String) -> String {
        let e = JSONEncoder()
        e.outputFormatting = [.withoutEscapingSlashes]
        let data = (try? e.encode(s)) ?? Data()
        return String(data: data, encoding: .utf8) ?? "\"\(s)\""
    }
}
