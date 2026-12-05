import Foundation

// 今日手帐的「随手记」：今天的日记里「## 随手记」一节，每条一行 `- HH:MM 内容`（多行的后续行缩进两格）。
// 规则和服务器 server/src/notes/journal.ts 一致。云端模式由服务器记（POST /api/notes/journal），本机模式直接改文件。

enum NoteJournal {
    static let heading = "随手记"

    /// 只是客气话、不值得记的短回复（和网页首页一致）
    private static let trivial = try! NSRegularExpression(
        pattern: "^(好的?|好吧|嗯+|哦+|噢+|行|可以|收到|知道了|明白了?|谢谢(你|啦)?|多谢|辛苦了|ok(ay)?|thanks?( you)?|thx|👍|🙏)[\\s!！。.~～]*$",
        options: [.caseInsensitive])

    static func worthJotting(_ text: String) -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        return trivial.firstMatch(in: t, range: NSRange(t.startIndex..., in: t)) == nil
    }

    /// 「## 随手记」这一节：标题行之后到下一个同级或更高级标题之前（按行号，end 不含）
    private static func section(_ lines: [String]) -> (start: Int, end: Int)? {
        var fence = false
        var found: (level: Int, start: Int)?
        for (i, line) in lines.enumerated() {
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("```") || t.hasPrefix("~~~") { fence.toggle(); continue }
            if fence { continue }
            guard let (level, title) = headingOf(line) else { continue }
            if let f = found {
                if level <= f.level { return (f.start, i) }
                continue
            }
            if title == heading { found = (level, i + 1) }
        }
        return found.map { ($0.start, lines.count) }
    }

    private static func headingOf(_ line: String) -> (Int, String)? {
        var level = 0
        for ch in line { if ch == "#" { level += 1 } else { break } }
        guard (1...6).contains(level) else { return nil }
        let rest = line.dropFirst(level)
        guard let first = rest.first, first == " " || first == "\t" else { return nil }
        var title = rest.trimmingCharacters(in: .whitespaces)
        while title.hasSuffix("#") { title.removeLast() }
        return (level, title.trimmingCharacters(in: .whitespaces))
    }

    /// 一条随手记：多行的后面几行缩进，挂在同一个列表项下
    static func line(_ text: String, time: String) -> [String] {
        let parts = text.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        return ["- \(time) \(parts[0])"] + parts.dropFirst().map { $0.trimmingCharacters(in: .whitespaces).isEmpty ? "" : "  " + $0 }
    }

    private static func isListLine(_ s: String) -> Bool {
        s.range(of: "^([-*+]|\\d+\\.)[ \\t]|^[ \\t]+\\S", options: .regularExpression) != nil
    }

    /// 在随手记这一节末尾加一条（没有这一节就在「## 明天」之前或文末新建）
    static func append(_ md: String, text: String, time: String) -> String {
        let item = line(text, time: time)
        var lines = md.components(separatedBy: "\n")
        if let sec = section(lines) {
            // 这一节里最后一个非空行之后
            var last = sec.end - 1
            while last >= sec.start, lines[last].trimmingCharacters(in: .whitespaces).isEmpty { last -= 1 }
            if last < sec.start {
                // 空的一节：标题后空一行再写
                let rest = Array(lines[sec.end...]).drop { $0.trimmingCharacters(in: .whitespaces).isEmpty }
                lines = Array(lines[..<sec.start]) + [""] + item + (rest.isEmpty ? [""] : [""] + rest)
            } else {
                let sep: [String] = isListLine(lines[last]) ? [] : [""]
                let rest = Array(lines[(last + 1)...]).drop { $0.trimmingCharacters(in: .whitespaces).isEmpty }
                lines = Array(lines[...last]) + sep + item + (rest.isEmpty ? [""] : [""] + rest)
            }
            return lines.joined(separator: "\n")
        }
        let block = ["## \(heading)", ""] + item + [""]
        if let i = lines.firstIndex(where: { $0.range(of: "^##[ \\t]+明天[ \\t]*$", options: .regularExpression) != nil }) {
            return (Array(lines[..<i]) + block + Array(lines[i...])).joined(separator: "\n")
        }
        var out = md
        if !out.isEmpty { out += out.hasSuffix("\n") ? "\n" : "\n\n" }
        return out + block.joined(separator: "\n")
    }

    static func time(_ d: NoteTemplates.DateParts = NoteTemplates.now()) -> String {
        String(format: "%02d:%02d", d.hour, d.minute)
    }
}
