import Foundation

/// 「写到这里」：点 ✨ 时记下选中的文字或光标位置，助理的回答回来后写回这个位置（和网页 web/lib/noteAnchor.ts 一致）。
/// 中间笔记可能被改过，写回前按原文和前后文重新找位置。位置都是 UTF-16（NSString）偏移，和 UITextView 一样。
struct NoteAnchor: Equatable {
    var range: NSRange
    /// 选中的文字（光标时为空）
    var text: String
    /// 前后的原文（发给助理当上下文，也用来重新定位）
    var before: String
    var after: String
    /// 第几行（显示用，从 1 开始）
    var line: Int

    private static let context = 800

    init(doc: String, range r: NSRange) {
        let ns = doc as NSString
        let loc = min(max(0, r.location), ns.length)
        let len = min(max(0, r.length), ns.length - loc)
        range = NSRange(location: loc, length: len)
        text = ns.substring(with: range)
        let b = max(0, loc - Self.context)
        before = ns.substring(with: NSRange(location: b, length: loc - b))
        let end = loc + len
        after = ns.substring(with: NSRange(location: end, length: min(ns.length, end + Self.context) - end))
        line = ns.substring(to: loc).components(separatedBy: "\n").count
    }

    /// 发给服务器 / 本机模型的那部分
    var context: MessageContext.Anchor { .init(selected: !text.isEmpty, before: before, after: after) }

    var label: String {
        if text.isEmpty { return String(localized: "第 \(line) 行光标处") }
        let t = text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        let shown = t.count > 16 ? String(t.prefix(16)) + "…" : t
        return String(localized: "选中的「\(shown)」")
    }

    private static func unique(_ hay: NSString, _ needle: String) -> Int? {
        guard !needle.isEmpty else { return nil }
        let r = hay.range(of: needle)
        guard r.location != NSNotFound else { return nil }
        let rest = NSRange(location: r.location + 1, length: hay.length - r.location - 1)
        return hay.range(of: needle, options: [], range: rest).location == NSNotFound ? r.location : nil
    }

    private static func suffix(_ s: String, _ n: Int) -> String { let ns = s as NSString; return ns.substring(from: max(0, ns.length - n)) }
    private static func prefix(_ s: String, _ n: Int) -> String { let ns = s as NSString; return ns.substring(to: min(ns.length, n)) }

    /// 现在这个位置在哪；找不到返回 nil
    func resolve(in doc: String) -> NSRange? {
        let ns = doc as NSString
        let tail = Self.suffix(before, 80), head = Self.prefix(after, 80)
        let tl = (tail as NSString).length, hl = (head as NSString).length
        // 原地没动
        if range.upperBound <= ns.length, ns.substring(with: range) == text,
           range.location >= tl, ns.substring(with: NSRange(location: range.location - tl, length: tl)) == tail,
           range.upperBound + hl <= ns.length, ns.substring(with: NSRange(location: range.upperBound, length: hl)) == head {
            return range
        }
        let len = (text as NSString).length
        if !text.isEmpty {
            if let i = Self.unique(ns, tail + text) { return NSRange(location: i + tl, length: len) }
            return Self.unique(ns, text).map { NSRange(location: $0, length: len) }
        }
        for (b, f) in [(tail, head), (Self.suffix(tail, 40), Self.prefix(head, 40))] {
            if let i = Self.unique(ns, b + f) { return NSRange(location: i + (b as NSString).length, length: 0) }
        }
        if let i = Self.unique(ns, tail) { return NSRange(location: i + tl, length: 0) }
        return Self.unique(ns, head).map { NSRange(location: $0, length: 0) }
    }

    /// 把内容放进去：替换选中的文字时保留选区首尾的空白；插到光标处的多行内容前后空一行
    static func place(_ doc: String, at r: NSRange, text raw: String) -> String {
        let ns = doc as NSString
        var t = raw.replacingOccurrences(of: #"^\n+|\s+$"#, with: "", options: .regularExpression)
        let before = ns.substring(to: r.location), after = ns.substring(from: r.upperBound)
        if r.length > 0 {
            let sel = ns.substring(with: r)
            let lead = sel.range(of: #"^\s*"#, options: .regularExpression).map { String(sel[$0]) } ?? ""
            let trail = sel.range(of: #"\s*$"#, options: .regularExpression).map { String(sel[$0]) } ?? ""
            t = lead + t + trail
        } else if t.contains("\n") {
            if !before.isEmpty && !before.hasSuffix("\n\n") { t = (before.hasSuffix("\n") ? "\n" : "\n\n") + t }
            if !after.isEmpty && !after.hasPrefix("\n\n") { t += after.hasPrefix("\n") ? "\n" : "\n\n" }
        }
        return before + t + after
    }

    /// 回答整个包在一个 ```markdown 代码块里时去掉外壳
    static func unwrap(_ text: String) -> String {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard s.hasPrefix("```"), s.hasSuffix("```"), let nl = s.firstIndex(of: "\n") else { return s }
        let lang = s[s.index(s.startIndex, offsetBy: 3)..<nl].trimmingCharacters(in: .whitespaces).lowercased()
        guard ["", "markdown", "md"].contains(lang) else { return s }
        let body = s[s.index(after: nl)..<s.index(s.endIndex, offsetBy: -3)]
        return body.contains("```") ? s : String(body).trimmingCharacters(in: .newlines)
    }
}
