import Foundation

// 属性（笔记开头的 YAML frontmatter）：解析成「键 + 类型 + 值」给属性面板编辑，改完再写回。
// 和服务器 server/src/notes/properties.ts 同一套规则，用例见 server/test/fixtures/note-properties.json。
// 只支持一层的「键: 值」「键: [a, b]」「键:\n  - a」；有嵌套、多行文本、注释等返回 nil（界面上退回直接改原文）。

enum NoteProperties {
    enum PropType: String, CaseIterable, Identifiable {
        case text, list, number, checkbox, date, datetime
        var id: String { rawValue }
        var label: String {
            switch self {
            case .text: return String(localized: "文字")
            case .list: return String(localized: "列表")
            case .number: return String(localized: "数字")
            case .checkbox: return String(localized: "勾选")
            case .date: return String(localized: "日期")
            case .datetime: return String(localized: "日期和时间")
            }
        }
        var icon: String {
            switch self {
            case .text: return "text.alignleft"
            case .list: return "list.bullet"
            case .number: return "number"
            case .checkbox: return "checkmark.square"
            case .date: return "calendar"
            case .datetime: return "calendar.badge.clock"
            }
        }
    }

    enum Value: Equatable {
        case text(String?), list([String]), number(Double?), checkbox(Bool), date(String?)
    }

    struct Prop: Equatable, Identifiable {
        var id = UUID()
        var key: String
        var type: PropType
        var value: Value
        /// 原文（没改过时按原样写回）
        var raw: String?

        static func == (a: Prop, b: Prop) -> Bool { a.key == b.key && a.type == b.type && a.value == b.value && a.raw == b.raw }
    }

    /// 开头的 frontmatter：fm 是两条 --- 之间的原文，end 是第二条 --- 那一行（含换行）之后的位置（UTF-16）
    static func split(_ md: String) -> (fm: String, end: Int)? {
        let r = try! NSRegularExpression(pattern: #"^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)"#)
        let ns = md as NSString
        guard let m = r.firstMatch(in: md, range: NSRange(location: 0, length: ns.length)) else { return nil }
        let fm = m.range(at: 1).location == NSNotFound ? "" : ns.substring(with: m.range(at: 1))
        return (fm, m.range.length)
    }

    private static let listKeys: Set<String> = ["tags", "aliases", "alias", "cssclasses"]
    private static func re(_ p: String) -> NSRegularExpression { try! NSRegularExpression(pattern: p) }
    private static let dateRe = re(#"^\d{4}-\d{2}-\d{2}$"#)
    private static let datetimeRe = re(#"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?$"#)
    private static let numberRe = re(#"^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$"#)
    private static let keyRe = re(#"^([^\s:#\-'"\[{][^:]*?|"[^"]*"|'[^']*'):(?:[ \t]+(.*?))?[ \t]*$"#)
    private static let itemRe = re(#"^[ \t]*-([ \t]|$)"#)

    private static func test(_ r: NSRegularExpression, _ s: String) -> Bool {
        r.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) != nil
    }

    static func isDate(_ s: String) -> Bool { test(dateRe, s) }
    static func isDatetime(_ s: String) -> Bool { test(datetimeRe, s) }

    static func unquote(_ s: String) -> String {
        let t = s.trimmingCharacters(in: .whitespaces)
        if t.count >= 2, t.hasPrefix("\""), t.hasSuffix("\"") {
            if let d = t.data(using: .utf8), let v = try? JSONDecoder().decode(String.self, from: d) { return v }
            return String(t.dropFirst().dropLast())
        }
        if t.count >= 2, t.hasPrefix("'"), t.hasSuffix("'") { return String(t.dropFirst().dropLast()).replacingOccurrences(of: "''", with: "'") }
        return t
    }

    static func splitInlineList(_ s: String) -> [String] {
        var out: [String] = []
        var cur = ""
        var q: Character?
        for ch in s {
            if let qq = q { cur.append(ch); if ch == qq { q = nil }; continue }
            if ch == "\"" || ch == "'" { q = ch; cur.append(ch); continue }
            if ch == "," { out.append(cur); cur = ""; continue }
            cur.append(ch)
        }
        out.append(cur)
        return out.map(unquote).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    private static func scalar(_ key: String, _ v: String) -> (PropType, Value)? {
        let lk = key.lowercased()
        if v.isEmpty || v == "~" || v == "null" { return listKeys.contains(lk) ? (.list, .list([])) : (.text, .text(nil)) }
        if v.hasPrefix("[") {
            guard v.hasSuffix("]") else { return nil }
            return (.list, .list(splitInlineList(String(v.dropFirst().dropLast()))))
        }
        if let f = v.first, "{|>&*!".contains(f) { return nil }
        let quoted = v.hasPrefix("\"") || v.hasPrefix("'")
        if quoted && !(v.count >= 2 && v.last == v.first) { return nil }
        let u = unquote(v)
        if listKeys.contains(lk) {
            if quoted { return (.list, .list([u])) }
            let parts: [String]
            if lk == "tags" { parts = u.components(separatedBy: CharacterSet(charactersIn: ", \t")) }
            else { parts = u.components(separatedBy: ",") }
            return (.list, .list(parts.map { $0.trimmingCharacters(in: .whitespaces) }.map { $0.hasPrefix("#") ? String($0.dropFirst()) : $0 }.filter { !$0.isEmpty }))
        }
        if quoted { return (.text, .text(u)) }
        if v.hasPrefix("#") || v.contains(" #") { return nil }
        if v == "true" || v == "false" { return (.checkbox, .checkbox(v == "true")) }
        if test(numberRe, v) { return (.number, .number(Double(v))) }
        if test(dateRe, v) { return (.date, .date(v)) }
        if test(datetimeRe, v) { return (.datetime, .date(v.replacingOccurrences(of: " ", with: "T"))) }
        return (.text, .text(v))
    }

    /// 解析 frontmatter 原文（不含 --- 行）。不支持的写法返回 nil
    static func parse(_ fm: String) -> [Prop]? {
        let lines = fm.components(separatedBy: "\n").map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
        var out: [Prop] = []
        var i = 0
        while i < lines.count {
            defer { i += 1 }
            let line = lines[i]
            if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            let ns = line as NSString
            guard let m = keyRe.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) else { return nil }
            let key = unquote(ns.substring(with: m.range(at: 1))).trimmingCharacters(in: .whitespaces)
            let v = m.range(at: 2).location == NSNotFound ? "" : ns.substring(with: m.range(at: 2)).trimmingCharacters(in: .whitespaces)
            if key.isEmpty || out.contains(where: { $0.key == key }) { return nil }
            if v.isEmpty, i + 1 < lines.count, test(itemRe, lines[i + 1]) {
                var items: [String] = []
                var j = i + 1
                while j < lines.count, test(itemRe, lines[j]) {
                    var item = lines[j].trimmingCharacters(in: .whitespaces)
                    item = String(item.dropFirst()).trimmingCharacters(in: .whitespaces)
                    if item.hasPrefix("[") || item.hasPrefix("{") { return nil }
                    if !item.hasPrefix("\"") && !item.hasPrefix("'"), let c = item.range(of: ": "), !item[..<c.lowerBound].contains(":") { return nil }
                    if !item.isEmpty {
                        var u = unquote(item)
                        if key.lowercased() == "tags", u.hasPrefix("#") { u.removeFirst() }
                        items.append(u)
                    }
                    j += 1
                }
                out.append(Prop(key: key, type: .list, value: .list(items), raw: lines[i..<j].joined(separator: "\n")))
                i = j - 1
                continue
            }
            if i + 1 < lines.count, let f = lines[i + 1].first, f == " " || f == "\t", !lines[i + 1].trimmingCharacters(in: .whitespaces).isEmpty { return nil }
            guard let (t, val) = scalar(key, v) else { return nil }
            out.append(Prop(key: key, type: t, value: val, raw: line))
        }
        return out
    }

    static func needsQuote(_ s: String) -> Bool {
        if s.isEmpty || s != s.trimmingCharacters(in: .whitespaces) { return true }
        if let f = s.first, "-?:,[]{}#&*!|>'\"%@`".contains(f) { return true }
        if s.contains(": ") || s.contains(" #") || s.contains("\t#") || s.hasSuffix(":") { return true }
        if ["true", "false", "null", "~", "yes", "no", "on", "off"].contains(s.lowercased()) { return true }
        if test(numberRe, s) || test(dateRe, s) || test(datetimeRe, s) { return true }
        return false
    }

    static func jsonQuote(_ s: String) -> String {
        let enc = JSONEncoder()
        enc.outputFormatting = [.withoutEscapingSlashes]
        if let d = try? enc.encode(s), let t = String(data: d, encoding: .utf8) { return t }
        return "\"\(s)\""
    }

    static func yamlString(_ s: String) -> String { needsQuote(s) ? jsonQuote(s) : s }

    static func yamlKey(_ k: String) -> String {
        guard let f = k.first else { return jsonQuote(k) }
        let ok = k == k.trimmingCharacters(in: .whitespaces) && !k.contains(":") && !"#-'\"[{".contains(f)
        return ok ? k : jsonQuote(k)
    }

    static func number(_ n: Double) -> String {
        if n == n.rounded(), abs(n) < 1e15 { return String(Int64(n)) }
        return String(n)
    }

    static func serialize(_ p: Prop) -> String {
        if let raw = p.raw { return raw }
        let k = yamlKey(p.key)
        switch p.value {
        case .list(let items):
            let l = items.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            if l.isEmpty { return "\(k): []" }
            return "\(k):\n" + l.map { "  - \(yamlString($0))" }.joined(separator: "\n")
        case .checkbox(let b): return "\(k): \(b ? "true" : "false")"
        case .number(let n): return n.map { "\(k): \(number($0))" } ?? "\(k):"
        case .date(let d): return (d?.isEmpty == false) ? "\(k): \(d!)" : "\(k):"
        case .text(let t): return (t?.isEmpty == false) ? "\(k): \(yamlString(t!))" : "\(k):"
        }
    }

    /// 用 props 替换笔记的 frontmatter；props 为空时去掉 frontmatter
    static func setFrontmatter(_ md: String, _ props: [Prop]) -> String {
        let cur = split(md)
        var body = cur.map { (md as NSString).substring(from: $0.end) } ?? md
        if props.isEmpty { if body.hasPrefix("\n") { body.removeFirst() }; return body }
        let fm = "---\n" + props.map(serialize).joined(separator: "\n") + "\n---\n"
        return fm + (cur != nil ? body : body.isEmpty ? "" : "\n" + body)
    }

    /// 换类型时尽量保留内容
    static func convert(_ v: Value, to t: PropType) -> Value {
        let asText: String = {
            switch v {
            case .text(let s): return s ?? ""
            case .list(let l): return l.joined(separator: ", ")
            case .number(let n): return n.map(number) ?? ""
            case .checkbox(let b): return b ? "true" : "false"
            case .date(let d): return d ?? ""
            }
        }()
        switch t {
        case .list:
            if case .list = v { return v }
            return .list(asText.isEmpty ? [] : asText.components(separatedBy: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
        case .checkbox:
            if case .checkbox = v { return v }
            return .checkbox(asText == "true")
        case .number: return .number(asText.isEmpty ? nil : Double(asText))
        case .date: return .date(isDate(asText) ? asText : isDatetime(asText) ? String(asText.prefix(10)) : nil)
        case .datetime: return .date(isDatetime(asText) ? asText.replacingOccurrences(of: " ", with: "T") : isDate(asText) ? asText + "T00:00" : nil)
        case .text: return .text(asText.isEmpty ? nil : asText)
        }
    }

    static func emptyValue(_ t: PropType) -> Value {
        switch t {
        case .text: return .text(nil)
        case .list: return .list([])
        case .number: return .number(nil)
        case .checkbox: return .checkbox(false)
        case .date, .datetime: return .date(nil)
        }
    }
}
