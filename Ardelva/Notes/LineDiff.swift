import Foundation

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
