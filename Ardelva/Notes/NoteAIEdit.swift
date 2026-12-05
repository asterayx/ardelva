import Foundation

// 笔记里的 AI 指令编辑：选中文字（或光标放在某处）输入指令，模型返回「原文 → 改后」替换块，套用后得到新全文，
// 预览改动后由用户接受或放弃。和服务器 server/src/notes/aiedit.ts 同一套规则，用例见 server/test/fixtures/note-aiedit.json。
// 云端模式交给服务器（POST /api/notes/ai-edit，用服务器上的 Key）；本机模式直接调用当前模型。

enum NoteAIEdit {
    static let selStart = "⟦选中⟧"
    static let selEnd = "⟦/选中⟧"
    static let cursorMark = "⟦光标⟧"
    static let markers = [selStart, selEnd, cursorMark]
    static let maxChars = 120_000

    struct Result: Equatable {
        var content: String
        var summary: String
        var failed: [String]
    }

    struct Edit: Equatable { var search: String; var replace: String }

    static let prompt = """
    你是 Markdown 笔记的编辑助手。用户会发来一篇笔记的全文和一条修改指令，你按指令修改笔记。

    笔记里的标记：
    - \(selStart)……\(selEnd)：用户选中的文字。指令通常针对选中的部分（「改写这段」「翻译」「变成表格」），除非指令明确说的是别处。
    - \(cursorMark)：用户的光标位置。用户要求「加」「插入」「写」新内容时，放在这里。

    用下面的格式输出修改，一处修改一块，可以有多块：

    <<<<<<< 原文
    笔记里要被替换的原文，逐字照抄（包括空格、标点、Markdown 符号），要长到在笔记里只出现一次
    =======
    替换后的文字
    >>>>>>> 修改

    规则：
    - 只改指令要求的地方，其他内容一个字都不要动。
    - 原文必须和笔记完全一致；标记可以写进原文里，用来定位（例如原文只写 \(cursorMark)，就是在光标处插入）。
    - 改后的文字里不要出现标记。
    - 删除内容时，改后的部分留空。
    - 表格：保持 Markdown 表格格式，列数对齐；「第 N 行」指表头下面的第 N 行数据（不算表头和分隔行），「第 N 列」从左往右数。以 = 开头的单元格是公式（如 =SUM(B2:B5)，表头算第 1 行），除非指令要求，不要改掉公式。
    - 保持笔记原来的语言、格式和风格。
    - 所有块之后可以用一句话说明改了什么；不要输出别的内容，不要把整篇笔记重写一遍。
    """

    /// 带标记的全文。from/to 是 UTF-16 偏移
    static func marked(_ content: String, from: Int?, to: Int?) -> String {
        let ns = content as NSString
        guard let from else { return content }
        let a = max(0, min(ns.length, from))
        let b = max(a, min(ns.length, to ?? a))
        if a == b { return ns.substring(to: a) + cursorMark + ns.substring(from: a) }
        return ns.substring(to: a) + selStart + ns.substring(with: NSRange(location: a, length: b - a)) + selEnd + ns.substring(from: b)
    }

    static func userMessage(_ marked: String, instruction: String) -> String {
        "指令：\(instruction.trimmingCharacters(in: .whitespacesAndNewlines))\n\n笔记全文：\n\n\(marked)"
    }

    private static let blockRe = try! NSRegularExpression(
        pattern: #"^<{5,}[^\n]*\n([\s\S]*?)\n?^={5,}[ \t]*\n([\s\S]*?)\n?^>{5,}[^\n]*$"#, options: [.anchorsMatchLines])

    static func parse(_ output: String) -> (edits: [Edit], summary: String) {
        let text = output.replacingOccurrences(of: "\r\n", with: "\n")
        let ns = text as NSString
        var edits: [Edit] = []
        var rest = ""
        var last = 0
        for m in blockRe.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            rest += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            last = m.range.upperBound
            edits.append(Edit(search: ns.substring(with: m.range(at: 1)), replace: ns.substring(with: m.range(at: 2))))
        }
        rest += ns.substring(from: last)
        let lines = rest.components(separatedBy: "\n")
            .filter { !$0.hasPrefix("```") }
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        return (edits, String(lines.joined(separator: " ").prefix(300)))
    }

    static func strip(_ s: String) -> String {
        markers.reduce(s) { $0.replacingOccurrences(of: $1, with: "") }
    }

    private static func indexes(of s: String, in text: NSString) -> [Int] {
        var out: [Int] = []
        var from = 0
        while from <= text.length, out.count < 1000 {
            let r = text.range(of: s, options: [.literal], range: NSRange(location: from, length: text.length - from))
            if r.location == NSNotFound { break }
            out.append(r.location)
            from = r.location + 1
        }
        return out
    }

    private static func firstIndex(of s: String, in text: NSString) -> Int? {
        let r = text.range(of: s, options: [.literal])
        return r.location == NSNotFound ? nil : r.location
    }

    /// 只出现一次就用它；多次时取离标记最近的一处
    private static func locate(_ text: String, _ search: String) -> Int? {
        let ns = text as NSString
        let hits = indexes(of: search, in: ns)
        guard let first = hits.first else { return nil }
        if hits.count == 1 { return first }
        let anchors = markers.compactMap { firstIndex(of: $0, in: ns) }
        if anchors.isEmpty { return first }
        func dist(_ i: Int) -> Int { anchors.map { abs($0 - i) }.min() ?? 0 }
        return hits.reduce(first) { dist($1) < dist($0) ? $1 : $0 }
    }

    private static func trimEnd(_ s: String) -> String {
        var t = Substring(s)
        while let c = t.last, c == " " || c == "\t" || c == "\r" { t.removeLast() }
        return String(t)
    }

    /// 逐行比较（忽略行尾空白和标记），返回 [起点, 终点)
    private static func locateLines(_ text: String, _ search: String) -> (Int, Int)? {
        var want = strip(search).components(separatedBy: "\n").map(trimEnd)
        while let l = want.last, l.isEmpty { want.removeLast() }
        while let f = want.first, f.isEmpty { want.removeFirst() }
        if want.isEmpty { return nil }
        let lines = text.components(separatedBy: "\n")
        var starts: [Int] = []
        var off = 0
        for l in lines { starts.append(off); off += (l as NSString).length + 1 }
        let norm = lines.map { trimEnd(strip($0)) }
        guard lines.count >= want.count else { return nil }
        for i in 0...(lines.count - want.count) where (0..<want.count).allSatisfy({ norm[i + $0] == want[$0] }) {
            let end = i + want.count - 1
            return (starts[i], starts[end] + (lines[end] as NSString).length)
        }
        return nil
    }

    private static func trimNewlines(_ s: String) -> String {
        var t = Substring(s)
        while t.first == "\n" { t.removeFirst() }
        while t.last == "\n" { t.removeLast() }
        return String(t)
    }

    /// 光标在空行上插入时，前后补空行
    private static func padOnBlankLine(_ text: String, at: Int, end: Int, _ insert: String) -> String {
        let ns = text as NSString
        let before0 = ns.range(of: "\n", options: [.backwards, .literal], range: NSRange(location: 0, length: at))
        let lineStart = before0.location == NSNotFound ? 0 : before0.location + 1
        let after0 = ns.range(of: "\n", options: [.literal], range: NSRange(location: end, length: ns.length - end))
        let lineEnd = after0.location == NSNotFound ? ns.length : after0.location
        let line = strip(ns.substring(with: NSRange(location: lineStart, length: lineEnd - lineStart)))
        if !line.trimmingCharacters(in: .whitespaces).isEmpty || insert.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return insert }
        let body = trimNewlines(insert)
        let before = strip(ns.substring(to: lineStart))
        let after = strip(ns.substring(from: lineEnd))
        let prevBlank = before.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || before.hasSuffix("\n\n")
        let nextBlank = after.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || after.hasPrefix("\n\n")
        return (prevBlank ? "" : "\n") + body + (nextBlank ? "" : "\n")
    }

    private static func splice(_ text: String, _ a: Int, _ b: Int, _ insert: String) -> String {
        let ns = text as NSString
        return ns.substring(to: a) + insert + ns.substring(from: b)
    }

    /// 把替换块依次套用到带标记的全文上，返回去掉标记的新全文
    static func apply(_ marked: String, _ edits: [Edit]) -> (content: String, applied: Int, failed: [String]) {
        var text = marked
        var applied = 0
        var failed: [String] = []
        for e in edits {
            let replace = strip(e.replace)
            let bareSearch = strip(e.search)
            if bareSearch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !markers.contains(where: { e.search.contains($0) }) {
                if let at = [cursorMark, selEnd].compactMap({ firstIndex(of: $0, in: text as NSString) }).first {
                    text = splice(text, at, at, padOnBlankLine(text, at: at, end: at, replace))
                } else {
                    var t = text
                    while t.hasSuffix("\n") { t.removeLast() }
                    let hasContent = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    text = t + (hasContent ? "\n\n" : "") + replace + "\n"
                }
                applied += 1
                continue
            }
            if let i = locate(text, e.search) {
                let len = (e.search as NSString).length
                let kept = markers.filter { e.search.contains($0) && !replace.contains($0) }.joined()
                let rep = bareSearch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? padOnBlankLine(text, at: i, end: i + len, replace) : replace
                text = splice(text, i, i + len, kept + rep)
                applied += 1
                continue
            }
            let plain = strip(text)
            if !bareSearch.isEmpty, let i = locate(plain, bareSearch) {
                text = splice(plain, i, i + (bareSearch as NSString).length, replace)
                applied += 1
                continue
            }
            if let r = locateLines(text, e.search) {
                var rep = replace
                if rep.hasSuffix("\n") { rep.removeLast() }
                text = splice(text, r.0, r.1, rep)
                applied += 1
                continue
            }
            failed.append(String(bareSearch.prefix(80)))
        }
        return (strip(text), applied, failed)
    }

    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// 执行一次编辑。onDelta：模型输出的字数进度
    static func run(content: String, from: Int, to: Int, instruction: String, path: String?, provider: Provider?,
                    onDelta: @escaping (String) async -> Void = { _ in }) async throws -> Result {
        let instr = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !instr.isEmpty else { throw Failure(message: "指令是空的") }
        if let server = ServerAssist.current() {
            let raw = try await server.noteEdit(content: content, instruction: instr, from: from, to: to, path: path, onDelta: onDelta)
            guard let obj = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any],
                  let c = obj["content"] as? String else { throw Failure(message: "服务器返回的内容无法识别") }
            return Result(content: c, summary: obj["summary"] as? String ?? "", failed: obj["failed"] as? [String] ?? [])
        }
        guard (content as NSString).length <= maxChars else { throw Failure(message: "笔记太长了，选一段再改") }
        guard let provider else { throw Failure(message: "请先在 设置 > 模型服务 中添加服务商。") }
        let client = LLMFactory.client(for: provider, apiKey: Keychain.get(provider.keychainKey) ?? "")
        let m = marked(content, from: from, to: to)
        var text = userMessage(m, instruction: instr)
        if let path { text += "\n\n（笔记：\(path.hasSuffix(".md") ? String(path.dropLast(3)) : path)）" }
        let r = try await client.complete(system: prompt, messages: [ChatMessage(role: .user, text: text)], tools: []) { d in
            if case .text(let t) = d { await onDelta(t) }
        }
        if r.text.isEmpty, let n = r.notice { throw Failure(message: n) }
        let p = parse(r.text)
        guard !p.edits.isEmpty else { throw Failure(message: p.summary.isEmpty ? "AI 没有给出修改" : "没有改动：\(p.summary)") }
        let res = apply(m, p.edits)
        guard res.applied > 0 else { throw Failure(message: "AI 给出的修改对不上笔记原文，换个说法再试一次") }
        return Result(content: res.content, summary: p.summary, failed: res.failed)
    }
}

/// 按行比较（LCS），给预览用。和网页 web/lib/linediff.ts 一致
enum LineDiff {
    enum Kind { case same, add, del }
    struct Line: Identifiable { let id: Int; let kind: Kind; let text: String }
    enum Chunk: Identifiable {
        case line(Line)
        case skip(id: Int, count: Int)
        var id: Int { switch self { case .line(let l): return l.id; case .skip(let id, _): return id } }
    }

    static func diff(_ a: String, _ b: String) -> [(Kind, String)] {
        let x = a.components(separatedBy: "\n"), y = b.components(separatedBy: "\n")
        var s = 0
        while s < x.count && s < y.count && x[s] == y[s] { s += 1 }
        var e = 0
        while e < x.count - s && e < y.count - s && x[x.count - 1 - e] == y[y.count - 1 - e] { e += 1 }
        let xm = Array(x[s..<(x.count - e)]), ym = Array(y[s..<(y.count - e)])
        var out: [(Kind, String)] = x[0..<s].map { (Kind.same, $0) }
        let n = xm.count, m = ym.count
        if n * m > 4_000_000 {
            out += xm.map { (Kind.del, $0) }
            out += ym.map { (Kind.add, $0) }
        } else {
            var dp = Array(repeating: Array(repeating: 0, count: m + 1), count: n + 1)
            if n > 0 && m > 0 {
                for i in stride(from: n - 1, through: 0, by: -1) {
                    for j in stride(from: m - 1, through: 0, by: -1) {
                        dp[i][j] = xm[i] == ym[j] ? dp[i + 1][j + 1] + 1 : max(dp[i + 1][j], dp[i][j + 1])
                    }
                }
            }
            var i = 0, j = 0
            while i < n || j < m {
                if i < n && j < m && xm[i] == ym[j] { out.append((.same, xm[i])); i += 1; j += 1 }
                else if i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1]) { out.append((.del, xm[i])); i += 1 }
                else { out.append((.add, ym[j])); j += 1 }
            }
        }
        out += x[(x.count - e)...].map { (Kind.same, $0) }
        return out
    }

    /// 改动前后各留 context 行，其余折叠
    static func compact(_ a: String, _ b: String, context: Int = 2) -> [Chunk] {
        compact(lines: diff(a, b), context: context)
    }

    /// 按 Markdown 块（空行分隔；代码块、开头的属性整块）比较，给「效果」预览用；改动前后各留 1 块
    static func blocks(_ a: String, _ b: String) -> [Chunk] {
        let enc = { (t: String) in mdBlocks(t).map { $0.replacingOccurrences(of: "\n", with: "\u{0}") }.joined(separator: "\n") }
        let lines = diff(enc(a), enc(b)).map { ($0.0, $0.1.replacingOccurrences(of: "\u{0}", with: "\n")) }
        return compact(lines: pairUp(lines), context: 1)
    }

    static func mdBlocks(_ text: String) -> [String] {
        let lines = text.components(separatedBy: "\n")
        var out: [String] = []
        var cur: [String] = []
        var fence: String?
        func flush() { if !cur.isEmpty { out.append(cur.joined(separator: "\n")) }; cur = [] }
        var i = 0
        if lines.first == "---", let end = lines.dropFirst().firstIndex(of: "---") {
            out.append(lines[0...end].joined(separator: "\n"))
            i = end + 1
        }
        while i < lines.count {
            let l = lines[i]
            i += 1
            let t = l.trimmingCharacters(in: .whitespaces)
            let f: String? = (t.hasPrefix("```") || t.hasPrefix("~~~")) ? String(t.prefix(while: { $0 == t.first })) : nil
            if let open = fence {
                cur.append(l)
                if let f, f.first == open.first, f.count >= open.count { fence = nil; flush() }
                continue
            }
            if let f { flush(); fence = f; cur.append(l); continue }
            if t.isEmpty { flush(); continue }
            cur.append(l)
        }
        flush()
        return out
    }

    /// 连续的一段改动里，删掉的和新的一对一交替排列
    static func pairUp(_ lines: [(Kind, String)]) -> [(Kind, String)] {
        var out: [(Kind, String)] = []
        var dels: [(Kind, String)] = [], adds: [(Kind, String)] = []
        func flush() {
            for i in 0..<max(dels.count, adds.count) {
                if i < dels.count { out.append(dels[i]) }
                if i < adds.count { out.append(adds[i]) }
            }
            dels = []; adds = []
        }
        for l in lines {
            switch l.0 {
            case .del: dels.append(l)
            case .add: adds.append(l)
            case .same: flush(); out.append(l)
            }
        }
        flush()
        return out
    }

    static func compact(lines: [(Kind, String)], context: Int) -> [Chunk] {
        var keep = Array(repeating: false, count: lines.count)
        for (i, l) in lines.enumerated() where l.0 != .same {
            for k in max(0, i - context)...min(lines.count - 1, i + context) { keep[k] = true }
        }
        var out: [Chunk] = []
        var skipped = 0
        for (i, l) in lines.enumerated() {
            if keep[i] {
                if skipped > 0 { out.append(.skip(id: -i, count: skipped)); skipped = 0 }
                out.append(.line(Line(id: i, kind: l.0, text: l.1)))
            } else { skipped += 1 }
        }
        if skipped > 0 { out.append(.skip(id: -lines.count - 1, count: skipped)) }
        return out
    }
}
