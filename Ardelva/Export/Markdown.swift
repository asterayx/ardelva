import Foundation

/// 一个够用的 Markdown 解析器：把模型输出的 Markdown 拆成块，供 Word / PPT / PDF 导出使用。
struct ExportRun: Equatable {
    var text: String
    var bold = false
    var italic = false
    var code = false
    var link: String?
}

enum ExportBlock: Equatable {
    case heading(level: Int, runs: [ExportRun])
    case paragraph([ExportRun])
    /// listID 区分不同的列表，编号列表各自从 1 开始
    case listItem(ordered: Bool, level: Int, runs: [ExportRun], listID: Int)
    case quote([ExportRun])
    case code(String)
    case table([[String]])
    case rule
}

enum ExportMarkdown {
    static func parse(_ text: String) -> [ExportBlock] {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var blocks: [ExportBlock] = []
        var para: [String] = []
        var listID = 0
        var lastWasList = false
        var i = 0

        func flush() {
            if !para.isEmpty {
                blocks.append(.paragraph(runs(para.joined(separator: "\n"))))
                para = []
            }
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            // 代码块
            if trimmed.hasPrefix("```") {
                flush()
                var code: [String] = []
                i += 1
                while i < lines.count && !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                    code.append(lines[i])
                    i += 1
                }
                i += 1
                blocks.append(.code(code.joined(separator: "\n")))
                lastWasList = false
                continue
            }
            if trimmed.isEmpty {
                flush()
                i += 1
                continue
            }
            // 标题
            if let m = trimmed.range(of: "^#{1,6}\\s+", options: .regularExpression) {
                flush()
                let level = trimmed[m].filter { $0 == "#" }.count
                let t = String(trimmed[m.upperBound...]).replacingOccurrences(of: "\\s+#+$", with: "", options: .regularExpression)
                blocks.append(.heading(level: level, runs: runs(t)))
                lastWasList = false
                i += 1
                continue
            }
            // 分隔线
            if trimmed.range(of: "^(-{3,}|\\*{3,}|_{3,})$", options: .regularExpression) != nil {
                flush()
                blocks.append(.rule)
                lastWasList = false
                i += 1
                continue
            }
            // 表格：本行有 |，下一行是 |---|---|
            if trimmed.contains("|"), i + 1 < lines.count, isTableSeparator(lines[i + 1]) {
                flush()
                var rows = [cells(trimmed)]
                i += 2
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    guard t.contains("|"), !t.isEmpty else { break }
                    rows.append(cells(t))
                    i += 1
                }
                blocks.append(.table(rows))
                lastWasList = false
                continue
            }
            // 列表
            if let m = line.range(of: "^(\\s*)([-*+]|\\d{1,3}[.)])\\s+", options: .regularExpression) {
                flush()
                let prefix = String(line[m])
                let indent = prefix.prefix { $0 == " " || $0 == "\t" }
                    .reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }
                let marker = prefix.trimmingCharacters(in: .whitespaces)
                let ordered = marker.first?.isNumber ?? false
                if !lastWasList { listID += 1 }
                blocks.append(.listItem(ordered: ordered, level: min(indent / 2, 3),
                                        runs: runs(String(line[m.upperBound...])), listID: listID))
                lastWasList = true
                i += 1
                continue
            }
            // 引用
            if trimmed.hasPrefix(">") {
                flush()
                var q: [String] = []
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    guard t.hasPrefix(">") else { break }
                    q.append(String(t.dropFirst()).trimmingCharacters(in: .whitespaces))
                    i += 1
                }
                blocks.append(.quote(runs(q.joined(separator: "\n"))))
                lastWasList = false
                continue
            }
            para.append(trimmed)
            lastWasList = false
            i += 1
        }
        flush()
        return blocks
    }

    static func isTableSeparator(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        return t.contains("-") && t.range(of: "^\\|?\\s*:?-+:?\\s*(\\|\\s*:?-+:?\\s*)*\\|?$", options: .regularExpression) != nil
    }

    static func cells(_ line: String) -> [String] {
        var t = line.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("|") { t.removeFirst() }
        if t.hasSuffix("|") && !t.hasSuffix("\\|") { t.removeLast() }
        // 支持单元格里的 \| 转义
        let placeholder = "\u{E000}"
        return t.replacingOccurrences(of: "\\|", with: placeholder)
            .components(separatedBy: "|")
            .map { $0.replacingOccurrences(of: placeholder, with: "|").trimmingCharacters(in: .whitespaces) }
    }

    /// 行内格式：**粗体**、*斜体*、`代码`、[链接](url)
    static func runs(_ s: String) -> [ExportRun] {
        var out: [ExportRun] = []
        var buf = ""
        var bold = false
        var italic = false
        let chars = Array(s)
        var i = 0

        func flush() {
            if !buf.isEmpty { out.append(ExportRun(text: buf, bold: bold, italic: italic)) }
            buf = ""
        }

        while i < chars.count {
            let c = chars[i]
            if c == "\\", i + 1 < chars.count, "*_`[]()#|\\".contains(chars[i + 1]) {
                buf.append(chars[i + 1])
                i += 2
                continue
            }
            if c == "`", let end = chars[(i + 1)...].firstIndex(of: "`") {
                flush()
                out.append(ExportRun(text: String(chars[(i + 1)..<end]), bold: bold, italic: italic, code: true))
                i = end + 1
                continue
            }
            if c == "*" && i + 1 < chars.count && chars[i + 1] == "*" {
                flush()
                bold.toggle()
                i += 2
                continue
            }
            if c == "*" {
                flush()
                italic.toggle()
                i += 1
                continue
            }
            if c == "[", let close = chars[(i + 1)...].firstIndex(of: "]"),
               close + 1 < chars.count, chars[close + 1] == "(",
               let paren = chars[(close + 2)...].firstIndex(of: ")") {
                flush()
                out.append(ExportRun(text: String(chars[(i + 1)..<close]), bold: bold, italic: italic,
                                 link: String(chars[(close + 2)..<paren])))
                i = paren + 1
                continue
            }
            buf.append(c)
            i += 1
        }
        flush()
        return out
    }

    static func plain(_ runs: [ExportRun]) -> String { runs.map(\.text).joined() }

    static func xmlEscape(_ s: String) -> String {
        var out = ""
        out.reserveCapacity(s.count)
        for u in s.unicodeScalars {
            switch u {
            case "&": out += "&amp;"
            case "<": out += "&lt;"
            case ">": out += "&gt;"
            case "\"": out += "&quot;"
            case "\t", "\n", "\r": out.unicodeScalars.append(u)
            default:
                // XML 1.0 不允许的控制字符直接去掉
                if u.value < 0x20 || (0xFFFE...0xFFFF).contains(u.value) { continue }
                out.unicodeScalars.append(u)
            }
        }
        return out
    }
}
