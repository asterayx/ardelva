import Foundation

// 今日手帐里两节原始记录，每条一行 `- HH:MM 内容`（多行的后续行缩进两格）：
// 「随手记」是用户自己随手写的；「随心聊」是在首页和助理说的话，自动记下（笔记助理面板里的对话不记）。
// 规则和服务器 server/src/notes/journal.ts 一致。云端模式由服务器记（POST /api/notes/journal），本机模式直接改文件。

enum NoteJournal {
    static let heading = "随手记"
    static let chatHeading = "随心聊"
    /// 这两节里的条目都可以转成页面、并入、写成博客
    static let headings: Set<String> = [heading, chatHeading, chatOld]
    /// 随心聊以前叫「对话记」：已经有这一节的日记接着往里记
    static let chatOld = "对话记"

    /// 只是客气话、不值得记的短回复（和网页首页一致）
    private static let trivial = try! NSRegularExpression(
        pattern: "^(好的?|好吧|嗯+|哦+|噢+|行|可以|收到|知道了|明白了?|谢谢(你|啦)?|多谢|辛苦了|ok(ay)?|thanks?( you)?|thx|👍|🙏)[\\s!！。.~～]*$",
        options: [.caseInsensitive])

    static func worthJotting(_ text: String) -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        return trivial.firstMatch(in: t, range: NSRange(t.startIndex..., in: t)) == nil
    }

    /// 「## 随手记」（或别的标题）这一节：标题行之后到下一个同级或更高级标题之前（按行号，end 不含）
    private static func section(_ lines: [String], _ name: String) -> (start: Int, end: Int)? {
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
            if title == name { found = (level, i + 1) }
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

    /// 在随手记（或随心聊）这一节末尾加一条。没有这一节就新建：随心聊放在随手记后面，否则在「## 明天」之前或文末
    static func append(_ md: String, text: String, time: String, heading name: String = heading) -> String {
        let item = line(text, time: time)
        var lines = md.components(separatedBy: "\n")
        if let sec = section(lines, name) ?? (name == chatHeading ? section(lines, chatOld) : nil) {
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
        let block = ["## \(name)", ""] + item + [""]
        if name != heading, let jots = section(lines, heading) {
            // 放在随手记这一节后面
            var last = jots.end - 1
            while last >= jots.start - 1, last >= 0, lines[last].trimmingCharacters(in: .whitespaces).isEmpty { last -= 1 }
            let rest = Array(lines[jots.end...]).drop { $0.trimmingCharacters(in: .whitespaces).isEmpty }
            return (Array(lines[...last]) + [""] + block + (rest.isEmpty ? [] : Array(rest))).joined(separator: "\n")
        }
        if let i = lines.firstIndex(where: { $0.range(of: "^##[ \\t]+明天[ \\t]*$", options: .regularExpression) != nil }) {
            return (Array(lines[..<i]) + block + Array(lines[i...])).joined(separator: "\n")
        }
        var out = md
        if !out.isEmpty { out += out.hasSuffix("\n") ? "\n" : "\n\n" }
        return out + block.joined(separator: "\n")
    }

    /// 日记模板加上「## 随心聊」一节（放在随手记后面）：有随手记、还没有随心聊（或旧名对话记）时才加，否则原样返回
    static func withChatSection(_ md: String) -> String {
        let lines = md.components(separatedBy: "\n")
        guard let jots = section(lines, heading), section(lines, chatHeading) == nil, section(lines, chatOld) == nil else { return md }
        var last = jots.end - 1
        while last >= jots.start - 1, last >= 0, lines[last].trimmingCharacters(in: .whitespaces).isEmpty { last -= 1 }
        let rest = Array(lines[jots.end...]).drop { $0.trimmingCharacters(in: .whitespaces).isEmpty }
        return (Array(lines[...last]) + ["", "## \(chatHeading)", ""] + Array(rest)).joined(separator: "\n")
    }

    static func time(_ d: NoteTemplates.DateParts = NoteTemplates.now()) -> String {
        String(format: "%02d:%02d", d.hour, d.minute)
    }
}
