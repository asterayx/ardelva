import Foundation

// Markdown 列表的编辑操作（规则和网页 server/src/notes/lists.ts 一致，那边有单元测试）：
// - 选中多行点「列表 / 编号 / 待办」：每一行都变成这种列表；全部已经是这种列表时变回普通文字（保留缩进）
// - 缩进 / 减少缩进（工具条按钮、硬件键盘 Tab / Shift+Tab）：列表项连同子项缩进一级 / 退回一级
// - 改动后把受影响的有序列表重新编号（同一级 1. 2. 3.，新的一级从 1 开始）
// - 实时预览：圆点按层级 ● ○ ■ 循环，嵌套在有序列表里的编号显示成 1.1、1.2.1（原文不变）
// 原文始终是标准 Markdown（「- 」「1. 」「- [ ] 」，嵌套用空格缩进到上一项正文开始的列）。
// 下标都是 UTF-16（NSString），和 UITextView 的 NSRange 一致。

enum NoteLists {
    enum Kind { case bullet, ordered, todo }

    struct Item {
        /// 缩进的列数（制表符按 4 列对齐）
        var indent: Int
        var kind: Kind
        /// 无序列表的符号（- * +）；有序列表是 ""
        var bullet: String
        /// 有序列表的编号；无序列表是 nil
        var num: Int?
        /// 有序列表编号后面的「.」或「)」
        var delim: String
        /// 列表标记（含后面的空格和 [ ] ）结束的位置，后面是正文
        var markEnd: Int
        /// 正文开始的列（子项缩进到这一列）
        var contentCol: Int
    }

    private static let listRE = try! NSRegularExpression(pattern: #"^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[^\]]\](?:[ \t]+|$))?"#)
    private static let hrRE = try! NSRegularExpression(pattern: #"^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$"#)
    private static let fenceRE = try! NSRegularExpression(pattern: #"^[ \t]*(`{3,}|~{3,})"#)
    private static let numRE = try! NSRegularExpression(pattern: #"^([ \t]*)(\d+)"#)

    /// 一段空白占多少列（制表符跳到下一个 4 的倍数）
    static func columns(_ ws: String, start: Int = 0) -> Int {
        var c = start
        for ch in ws.unicodeScalars { c = ch == "\t" ? c + 4 - c % 4 : c + 1 }
        return c
    }

    static func leading(_ s: String) -> String { String(s.prefix { $0 == " " || $0 == "\t" }) }
    static func indentOf(_ s: String) -> Int { columns(leading(s)) }
    static func blank(_ s: String) -> Bool { s.trimmingCharacters(in: .whitespaces).isEmpty }

    /// 解析一行列表项；不是列表项返回 nil
    static func parse(_ text: String) -> Item? {
        let ns = text as NSString
        let full = NSRange(location: 0, length: ns.length)
        if hrRE.firstMatch(in: text, range: full) != nil { return nil }
        guard let m = listRE.firstMatch(in: text, range: full) else { return nil }
        let ws = ns.substring(with: m.range(at: 1))
        let indent = columns(ws)
        let isBullet = m.range(at: 2).location != NSNotFound
        let markerLen = isBullet ? 1 : m.range(at: 3).length + 1
        let markCol = indent + markerLen
        let spaceCols = columns(ns.substring(with: m.range(at: 5)), start: markCol) - markCol
        let task = m.range(at: 6).location != NSNotFound
        return Item(
            indent: indent,
            kind: task ? .todo : isBullet ? .bullet : .ordered,
            bullet: isBullet ? ns.substring(with: m.range(at: 2)) : "",
            num: isBullet ? nil : Int(ns.substring(with: m.range(at: 3))),
            delim: isBullet ? "" : ns.substring(with: m.range(at: 4)),
            markEnd: m.range.length,
            contentCol: markCol + (spaceCols > 4 ? 1 : spaceCols)
        )
    }

    /// 哪些行不按列表处理：代码块（``` 或 ~~~ 之间，含这两行）和开头的属性块（--- 之间）
    static func verbatim(_ lines: [String]) -> [Bool] {
        var out = Array(repeating: false, count: lines.count)
        var i = 0
        if let first = lines.first, first.trimmingCharacters(in: .whitespaces) == "---" {
            let end = lines.indices.first { k in
                k > 0 && (lines[k].hasPrefix("---") || lines[k].hasPrefix("...")) && lines[k].dropFirst(3).trimmingCharacters(in: .whitespaces).isEmpty
            }
            if let end { while i <= end { out[i] = true; i += 1 } }
        }
        var fence: String?
        while i < lines.count {
            let l = lines[i], ns = l as NSString
            let m = fenceRE.firstMatch(in: l, range: NSRange(location: 0, length: ns.length))
            if let f = fence {
                out[i] = true
                if let m {
                    let mark = ns.substring(with: m.range(at: 1))
                    if mark.first == f.first, mark.count >= f.count,
                       ns.substring(from: m.range(at: 1).upperBound).trimmingCharacters(in: .whitespaces).isEmpty { fence = nil }
                }
            } else if let m {
                fence = ns.substring(with: m.range(at: 1))
                out[i] = true
            }
            i += 1
        }
        return out
    }

    /// 圆点按层级换样子：● ○ ■ 循环
    static func bulletGlyph(_ level: Int) -> String { ["●", "○", "■"][(max(1, level) - 1) % 3] }

    private enum Member { case yes, skip, stop }

    /// 和第 idx 行同一组的有序列表项（同一级、连续、同样的「.」或「)」），按顺序
    private static func orderedGroup(_ lines: [String], _ idx: Int, _ skip: [Bool]) -> [Int] {
        guard idx >= 0, idx < lines.count, !skip[idx], let p = parse(lines[idx]), p.num != nil else { return [] }
        func member(_ k: Int) -> Member {
            if skip[k] { return .stop }
            if blank(lines[k]) { return .skip }
            if let q = parse(lines[k]) {
                if q.indent > p.indent { return .skip }
                if q.indent < p.indent { return .stop }
                return q.num != nil && q.delim == p.delim ? .yes : .stop
            }
            return indentOf(lines[k]) > p.indent ? .skip : .stop
        }
        var before: [Int] = []
        var k = idx - 1
        while k >= 0 {
            let r = member(k)
            if r == .stop { break }
            if r == .yes { before.insert(k, at: 0) }
            k -= 1
        }
        var after: [Int] = []
        k = idx + 1
        while k < lines.count {
            let r = member(k)
            if r == .stop { break }
            if r == .yes { after.append(k) }
            k += 1
        }
        return before + [idx] + after
    }

    /// 第 idx 行是某组有序列表的第一项时返回它的编号（用来保留「从 5 开始」的列表）
    static func groupStart(_ lines: [String], _ idx: Int, _ skip: [Bool]) -> Int? {
        let g = orderedGroup(lines, idx, skip)
        return g.first == idx ? parse(lines[idx])?.num : nil
    }

    /// 把 [a, b] 行范围碰到的有序列表各自重新编号。每组从 startOf(第一项) 开始，nil 时从 1 开始。返回改过的行号
    @discardableResult
    static func renumber(_ lines: inout [String], _ a: Int, _ b: Int, startOf: (Int) -> Int?) -> [Int] {
        let lo = max(0, a), hi = min(b, lines.count - 1)
        guard lo <= hi else { return [] }
        let skip = verbatim(lines)
        var done = Set<Int>()
        var changed: [Int] = []
        for i in lo...hi {
            if done.contains(i) { continue }
            let g = orderedGroup(lines, i, skip)
            if g.isEmpty { continue }
            var n = startOf(g[0]) ?? 1
            for k in g {
                done.insert(k)
                let ns = lines[k] as NSString
                if let m = numRE.firstMatch(in: lines[k], range: NSRange(location: 0, length: ns.length)),
                   ns.substring(with: m.range(at: 2)) != String(n) {
                    lines[k] = ns.substring(with: m.range(at: 1)) + String(n) + ns.substring(from: m.range.upperBound)
                    changed.append(k)
                }
                n += 1
            }
        }
        return changed
    }

    /// 选中的 [a, b] 行切换成 kind 列表；全部已经是这种列表时变回普通文字。没有变化返回 nil
    static func toggle(_ lines: [String], _ a: Int, _ b: Int, kind: Kind) -> [String]? {
        guard a >= 0, a <= b, b < lines.count else { return nil }
        let skip = verbatim(lines)
        var idxs = (a...b).filter { !skip[$0] && !blank(lines[$0]) }
        if idxs.isEmpty {
            if a != b || skip[a] { return nil }
            idxs = [a]
        }
        let all = idxs.allSatisfy { parse(lines[$0])?.kind == kind }
        var out = lines
        for i in idxs {
            let text = lines[i], ns = text as NSString
            let p = parse(text)
            let ws = leading(text)
            let body = p.map { ns.substring(from: $0.markEnd) } ?? ns.substring(from: (ws as NSString).length)
            if all { out[i] = ws + body; continue }
            if p?.kind == kind { continue }
            let bullet = (p?.bullet ?? "").isEmpty ? "-" : p!.bullet
            let delim = (p?.delim ?? "").isEmpty ? "." : p!.delim
            switch kind {
            case .bullet: out[i] = ws + bullet + " " + body
            case .ordered: out[i] = ws + "1" + delim + " " + body
            case .todo: out[i] = ws + bullet + " [ ] " + body
            }
        }
        renumber(&out, a, b + 1) { k in parse(lines[k])?.num != nil ? groupStart(lines, k, skip) : nil }
        return out == lines ? nil : out
    }

    /// 改一行的缩进（按列数，结果用空格）
    private static func shift(_ text: String, _ delta: Int) -> String {
        if blank(text) || delta == 0 { return text }
        let ws = leading(text)
        return String(repeating: " ", count: max(0, columns(ws) + delta)) + (text as NSString).substring(from: (ws as NSString).length)
    }

    /// 第 i 行列表项连同子项（下面缩进更深的行）到哪一行结束
    private static func subtreeEnd(_ lines: [String], _ i: Int, _ indent: Int) -> Int {
        var end = i
        var j = i + 1
        while j < lines.count {
            if !blank(lines[j]) {
                if indentOf(lines[j]) <= indent { break }
                end = j
            }
            j += 1
        }
        return end
    }

    /// [a, b] 行里的列表项缩进一级（inward）或退回一级，子项跟着走，再重新编号。
    /// 范围里没有列表项返回 nil（调用方按普通缩进处理）；有列表项但不能再移动时返回原样的行
    static func indent(_ lines: [String], _ a: Int, _ b: Int, inward: Bool) -> [String]? {
        guard a >= 0, a <= b, b < lines.count else { return nil }
        let skip = verbatim(lines)
        var out = lines
        var any = false, done = -1, last = b
        for i in a...b {
            if i <= done || skip[i] { continue }
            guard let p = parse(out[i]) else { continue }
            any = true
            var target = p.indent
            if inward {
                // 上一个同级的项：缩进到它的正文那一列（它已经有子项时对齐子项）
                var sib = -1
                var k = i - 1
                while k >= 0 {
                    if skip[k] { break }
                    if blank(out[k]) { k -= 1; continue }
                    if let q = parse(out[k]) {
                        if q.indent <= p.indent { if q.indent == p.indent { sib = k }; break }
                        k -= 1; continue
                    }
                    if indentOf(out[k]) <= p.indent { break }
                    k -= 1
                }
                if sib >= 0, let s = parse(out[sib]) {
                    var child = Int.max
                    for c in (sib + 1)..<i {
                        if !skip[c], let q = parse(out[c]), q.indent > p.indent { child = min(child, q.indent) }
                    }
                    target = child == Int.max ? s.contentCol : child
                } else {
                    target = p.contentCol
                }
            } else {
                if p.indent == 0 { continue }
                target = 0
                var k = i - 1
                while k >= 0 {
                    if skip[k] { break }
                    if blank(out[k]) { k -= 1; continue }
                    if let q = parse(out[k]) {
                        if q.indent < p.indent { target = q.indent; break }
                        k -= 1; continue
                    }
                    if indentOf(out[k]) < p.indent { break }
                    k -= 1
                }
            }
            let end = subtreeEnd(out, i, p.indent)
            for k in i...end where !skip[k] { out[k] = shift(out[k], target - p.indent) }
            done = end
            last = max(last, end)
        }
        if !any { return nil }
        renumber(&out, a, last + 1) { k in parse(lines[k])?.num != nil ? groupStart(lines, k, skip) : nil }
        return out
    }

    /// 回车、删除之后（old → new，改动从第 line 行开始）：附近的有序列表重新编号。没有变化返回 nil
    static func renumberAfterEdit(old: [String], new: [String], line: Int) -> [String]? {
        var out = new
        let delta = old.count - new.count
        let oldSkip = verbatim(old)
        let changed = renumber(&out, line - 1, line + 1) { k in
            let ok = k <= line ? k : k + delta
            guard ok >= 0, ok < old.count, parse(old[ok])?.num != nil else { return nil }
            return groupStart(old, ok, oldSkip)
        }
        return changed.isEmpty ? nil : out
    }

    /// 实时预览里每一行列表标记显示成什么：无序列表按层级 ● ○ ■，有序列表同一级 1. 2. 3.，
    /// 嵌套在有序列表里的显示成 1.2、1.2.1（中间隔着的无序列表不算）。待办和不是列表的行是 nil
    struct Mark { var label: String; var bullet: Bool }

    static func marks(_ lines: [String]) -> [Mark?] {
        struct Entry { var indent: Int; var contentCol: Int; var ordered: Bool; var delim: String; var n: Int }
        let skip = verbatim(lines)
        var stack: [Entry] = []
        var out: [Mark?] = []
        out.reserveCapacity(lines.count)
        for (i, text) in lines.enumerated() {
            if skip[i] { stack.removeAll(); out.append(nil); continue }
            if blank(text) { out.append(nil); continue }
            guard let p = parse(text) else {
                let ind = indentOf(text)
                while let top = stack.last, top.contentCol > ind { stack.removeLast() }
                out.append(nil)
                continue
            }
            while let top = stack.last, top.indent > p.indent { stack.removeLast() }
            let ordered = p.num != nil
            if let top = stack.last, top.indent == p.indent {
                if top.ordered == ordered && top.delim == p.delim { stack[stack.count - 1].n += 1 }
                else { stack[stack.count - 1] = Entry(indent: p.indent, contentCol: p.contentCol, ordered: ordered, delim: p.delim, n: p.num ?? 1) }
                stack[stack.count - 1].contentCol = p.contentCol
            } else {
                stack.append(Entry(indent: p.indent, contentCol: p.contentCol, ordered: ordered, delim: p.delim, n: p.num ?? 1))
            }
            if p.kind == .todo { out.append(nil); continue }
            if ordered {
                let path = stack.filter { $0.ordered }.map { String($0.n) }
                out.append(Mark(label: path.count > 1 ? path.joined(separator: ".") : path[0] + p.delim, bullet: false))
            } else {
                out.append(Mark(label: bulletGlyph(stack.count), bullet: true))
            }
        }
        return out
    }
}
