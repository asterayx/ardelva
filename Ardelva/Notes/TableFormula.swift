import Foundation

// 表格公式：以「=」开头的单元格按公式计算，文件里只存公式。和服务器 server/src/notes/formula.ts 同一套规则，
// 用例见 server/test/fixtures/table-formula.json。地址和 Excel 一样：表头是第 1 行，分隔行不算。

enum TableFormula {
    static let errors: Set<String> = ["#DIV/0!", "#REF!", "#NAME?", "#VALUE!", "#CYCLE!", "#ERROR!"]

    enum Val: Equatable {
        case num(Double), str(String), bool(Bool), empty, err(String)
        var isErr: Bool { if case .err = self { return true }; return false }
    }

    enum Arg { case one(Val), many([Val]) }

    static func isFormula(_ cell: String) -> Bool {
        let t = cell.trimmingCharacters(in: .whitespaces)
        return t.hasPrefix("=") && t.count > 1
    }

    static func hasFormula(_ rows: [[String]]) -> Bool { rows.contains { $0.contains(where: isFormula) } }

    static func colIndex(_ s: String) -> Int {
        var n = 0
        for ch in s.uppercased().unicodeScalars { n = n * 26 + Int(ch.value) - 64 }
        return n - 1
    }

    // MARK: 词法

    enum Tok: Equatable { case num(Double), str(String), ref(c: Int, r: Int), name(String), op(String) }

    private static func re(_ p: String) -> NSRegularExpression { try! NSRegularExpression(pattern: p) }
    private static let numRe = re(#"^(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?"#)
    private static let refRe = re(#"^\$?([A-Za-z]{1,3})\$?(\d+)(?![A-Za-z0-9_(])"#)
    private static let nameRe = re(#"^\$?[A-Za-z_][A-Za-z0-9_.]*"#)
    private static let opRe = re(#"^(<=|>=|<>|[-+*/^&=<>(),:%])"#)

    static func tokenize(_ src: String) -> [Tok]? {
        let map: [Character: Character] = ["（": "(", "）": ")", "＋": "+", "－": "-", "＊": "*", "／": "/", "，": ",", "：": ":", "＝": "=", "＜": "<", "＞": ">"]
        let s = String(src.map { map[$0] ?? $0 }) as NSString
        var out: [Tok] = []
        var i = 0
        func m(_ r: NSRegularExpression) -> NSTextCheckingResult? {
            r.firstMatch(in: s as String, options: [.anchored], range: NSRange(location: i, length: s.length - i))
        }
        let quotes: Set<unichar> = [34, 0x201C, 0x201D]
        while i < s.length {
            let ch = s.character(at: i)
            if let sc = UnicodeScalar(ch), CharacterSet.whitespacesAndNewlines.contains(sc) { i += 1; continue }
            if quotes.contains(ch) {
                var j = i + 1
                var v = ""
                while true {
                    if j >= s.length { return nil }
                    let c = s.character(at: j)
                    if quotes.contains(c) {
                        if j + 1 < s.length && s.character(at: j + 1) == 34 { v += "\""; j += 2; continue }
                        break
                    }
                    v += s.substring(with: NSRange(location: j, length: 1))
                    j += 1
                }
                out.append(.str(v))
                i = j + 1
                continue
            }
            if let r = m(numRe) { out.append(.num(Double(s.substring(with: r.range)) ?? 0)); i += r.range.length; continue }
            if let r = m(refRe) {
                out.append(.ref(c: colIndex(s.substring(with: r.range(at: 1))), r: (Int(s.substring(with: r.range(at: 2))) ?? 0) - 1))
                i += r.range.length
                continue
            }
            if let r = m(nameRe) {
                var n = s.substring(with: r.range)
                if n.hasPrefix("$") { n.removeFirst() }
                out.append(.name(n.uppercased()))
                i += r.range.length
                continue
            }
            if let r = m(opRe) { out.append(.op(s.substring(with: r.range))); i += r.range.length; continue }
            return nil
        }
        return out
    }

    // MARK: 语法树

    indirect enum Node {
        case lit(Val)
        case ref(c: Int, r: Int)
        case range(c1: Int, r1: Int, c2: Int, r2: Int)   // r1 = -1：整列
        case un(String, Node)
        case bin(String, Node, Node)
        case call(String, [Node])
    }

    struct SyntaxError: Error {}

    final class Parser {
        var toks: [Tok]
        var i = 0
        init(_ t: [Tok]) { toks = t }
        func peek() -> Tok? { i < toks.count ? toks[i] : nil }
        func isOp(_ v: String) -> Bool { if case .op(let o)? = peek() { return o == v }; return false }
        func eat(_ v: String) throws { guard isOp(v) else { throw SyntaxError() }; i += 1 }
        func parse() throws -> Node { let n = try cmp(); if i < toks.count { throw SyntaxError() }; return n }
        func cmp() throws -> Node {
            var a = try cat()
            while case .op(let o)? = peek(), ["=", "<>", "<", ">", "<=", ">="].contains(o) { i += 1; a = .bin(o, a, try cat()) }
            return a
        }
        func cat() throws -> Node {
            var a = try add()
            while isOp("&") { i += 1; a = .bin("&", a, try add()) }
            return a
        }
        func add() throws -> Node {
            var a = try mul()
            while case .op(let o)? = peek(), o == "+" || o == "-" { i += 1; a = .bin(o, a, try mul()) }
            return a
        }
        func mul() throws -> Node {
            var a = try pow()
            while case .op(let o)? = peek(), o == "*" || o == "/" { i += 1; a = .bin(o, a, try pow()) }
            return a
        }
        func pow() throws -> Node {
            var a = try unary()
            while isOp("^") { i += 1; a = .bin("^", a, try unary()) }
            return a
        }
        func unary() throws -> Node {
            if isOp("-") { i += 1; return .un("-", try unary()) }
            if isOp("+") { i += 1; return try unary() }
            return try postfix()
        }
        func postfix() throws -> Node {
            var a = try primary()
            while isOp("%") { i += 1; a = .un("%", a) }
            return a
        }
        func primary() throws -> Node {
            guard let t = peek() else { throw SyntaxError() }
            i += 1
            switch t {
            case .num(let v): return .lit(.num(v))
            case .str(let v): return .lit(.str(v))
            case .ref(let c, let r):
                if isOp(":") {
                    i += 1
                    guard case .ref(let c2, let r2)? = peek() else { throw SyntaxError() }
                    i += 1
                    return .range(c1: min(c, c2), r1: min(r, r2), c2: max(c, c2), r2: max(r, r2))
                }
                return .ref(c: c, r: r)
            case .name(let v):
                if isOp("(") {
                    i += 1
                    var args: [Node] = []
                    if !isOp(")") {
                        while true {
                            args.append(try cmp())
                            if isOp(",") { i += 1; continue }
                            break
                        }
                    }
                    try eat(")")
                    return .call(v, args)
                }
                if v == "TRUE" || v == "FALSE" { return .lit(.bool(v == "TRUE")) }
                let letters = v.count <= 3 && v.allSatisfy { $0 >= "A" && $0 <= "Z" }
                if letters && isOp(":") {
                    i += 1
                    guard case .name(let u)? = peek(), u.count <= 3, u.allSatisfy({ $0 >= "A" && $0 <= "Z" }) else { throw SyntaxError() }
                    i += 1
                    let a = TableFormula.colIndex(v), b = TableFormula.colIndex(u)
                    return .range(c1: min(a, b), r1: -1, c2: max(a, b), r2: -1)
                }
                return .lit(.err("#NAME?"))
            case .op(let o):
                if o == "(" { let n = try cmp(); try eat(")"); return n }
                throw SyntaxError()
            }
        }
    }

    // MARK: 值

    private static let litRe = re(#"^([-+]?)[¥$€£]?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(%?)$"#)

    /// 普通单元格的值：数字（可带千分位、百分号、货币符号）、TRUE/FALSE、文字、空
    static func literal(_ raw: String) -> Val {
        let s = raw.trimmingCharacters(in: .whitespaces)
        if s.isEmpty { return .empty }
        let ns = s as NSString
        if let m = litRe.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) {
            var n = Double(ns.substring(with: m.range(at: 2)).replacingOccurrences(of: ",", with: "")) ?? 0
            if ns.substring(with: m.range(at: 1)) == "-" { n = -n }
            return m.range(at: 3).length > 0 ? .num(n / 100) : .num(n)
        }
        if s.lowercased() == "true" { return .bool(true) }
        if s.lowercased() == "false" { return .bool(false) }
        return .str(s)
    }

    static func toNum(_ v: Val) -> Val {
        switch v {
        case .err: return v
        case .empty: return .num(0)
        case .num: return v
        case .bool(let b): return .num(b ? 1 : 0)
        case .str(let s): if case .num = literal(s) { return literal(s) }; return .err("#VALUE!")
        }
    }

    static func text(_ v: Val) -> String {
        switch v {
        case .empty: return ""
        case .num(let n): return format(n)
        case .bool(let b): return b ? "TRUE" : "FALSE"
        case .err(let e): return e
        case .str(let s): return s
        }
    }

    static func toBool(_ v: Val) -> Val {
        switch v {
        case .err, .bool: return v
        case .empty: return .bool(false)
        case .num(let n): return .bool(n != 0)
        case .str(let s):
            if s.lowercased() == "true" { return .bool(true) }
            if s.lowercased() == "false" { return .bool(false) }
            return .err("#VALUE!")
        }
    }

    /// 数字显示：最多 10 位有效数字，去掉多余的 0
    static func format(_ n: Double) -> String {
        guard n.isFinite else { return "#VALUE!" }
        if n == 0 { return "0" }
        if n == n.rounded(), abs(n) < 1e15 { return String(Int64(n)) }
        let a = abs(n)
        if a >= 1e15 || a < 1e-6 {
            // 和 JS 的 toPrecision(10) 一致：1.2345e+20
            var s = String(format: "%.9e", n)
            if let e = s.range(of: "e") {
                var mant = String(s[..<e.lowerBound])
                var exp = String(s[e.upperBound...])
                if mant.contains(".") { while mant.hasSuffix("0") { mant.removeLast() }; if mant.hasSuffix(".") { mant.removeLast() } }
                let sign = exp.hasPrefix("-") ? "-" : "+"
                exp = String(Int(exp) ?? 0).replacingOccurrences(of: "-", with: "")
                s = "\(mant)e\(sign)\(exp)"
            }
            return s
        }
        // 10 位有效数字
        let digits = 10 - Int(floor(log10(a))) - 1
        var s = String(format: "%.\(max(0, digits))f", n)
        if s.contains(".") { while s.hasSuffix("0") { s.removeLast() }; if s.hasSuffix(".") { s.removeLast() } }
        return s
    }

    static func compare(_ a: Val, _ b: Val) -> Double {
        func rank(_ v: Val) -> Int {
            switch v { case .num, .empty: return 0; case .str: return 1; default: return 2 }
        }
        let ra = rank(a), rb = rank(b)
        if ra != rb {
            if case .empty = a, case .str(let s) = b { return s.isEmpty ? 0 : -1 }
            if case .empty = b, case .str(let s) = a { return s.isEmpty ? 0 : 1 }
            return Double(ra - rb)
        }
        switch (a, b) {
        case (.str(let x), .str(let y)):
            let p = x.lowercased(), q = y.lowercased()
            return p < q ? -1 : p > q ? 1 : 0
        case (.bool(let x), .bool(let y)): return Double((x ? 1 : 0) - (y ? 1 : 0))
        default:
            func n(_ v: Val) -> Double { if case .num(let d) = v { return d }; return 0 }
            return n(a) - n(b)
        }
    }

    /// SUMIF / COUNTIF 的条件
    static func criterion(_ c: Val) -> (Val) -> Bool {
        switch c {
        case .num, .bool:
            return { v in
                if case .empty = v { return false }
                if v.isErr { return false }
                return compare(v, c) == 0
            }
        default: break
        }
        let s: String = { if case .str(let x) = c { return x }; return "" }()
        var op = "="
        var rest = s
        for o in ["<=", ">=", "<>", "<", ">", "="] where s.hasPrefix(o) { op = o; rest = String(s.dropFirst(o.count)); break }
        if case .num(let target) = literal(rest) {
            return { v in
                var n: Double?
                if case .num(let d) = v { n = d } else if case .str(let t) = v, case .num(let d) = literal(t) { n = d }
                guard let n else { return op == "<>" }
                switch op {
                case "<": return n < target
                case ">": return n > target
                case "<=": return n <= target
                case ">=": return n >= target
                case "<>": return n != target
                default: return n == target
                }
            }
        }
        if op == "=" || op == "<>" {
            let pattern = "^" + NSRegularExpression.escapedPattern(for: rest).replacingOccurrences(of: "\\*", with: ".*").replacingOccurrences(of: "\\?", with: ".") + "$"
            let r = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators])
            return { v in
                let hit: Bool
                if rest.isEmpty {
                    if case .empty = v { hit = true } else if case .str(let t) = v { hit = t.isEmpty } else { hit = false }
                } else if case .empty = v { hit = false } else if v.isErr { hit = false } else {
                    let t = text(v)
                    hit = r?.firstMatch(in: t, range: NSRange(location: 0, length: (t as NSString).length)) != nil
                }
                return op == "=" ? hit : !hit
            }
        }
        return { v in
            guard case .str = v else { return false }
            let d = compare(v, .str(rest))
            switch op { case "<": return d < 0; case ">": return d > 0; case "<=": return d <= 0; default: return d >= 0 }
        }
    }

    static func flat(_ args: [Arg]) -> [Val] {
        args.flatMap { a -> [Val] in if case .many(let l) = a { return l }; if case .one(let v) = a { return [v] }; return [] }
    }

    /// 函数参数里的数字：区域里的文字不算；直接写的参数会转成数字
    static func numbers(_ args: [Arg]) -> Result<[Double], Failure> {
        var out: [Double] = []
        for a in args {
            switch a {
            case .many(let l):
                for v in l {
                    if case .err(let e) = v { return .failure(Failure(e)) }
                    if case .num(let d) = v { out.append(d) }
                }
            case .one(let v):
                if case .empty = v { continue }
                let n = toNum(v)
                if case .err(let e) = n { return .failure(Failure(e)) }
                if case .num(let d) = n { out.append(d) }
            }
        }
        return .success(out)
    }

    struct Failure: Error { let code: String; init(_ c: String) { code = c } }

    static func round(_ n: Double, _ d: Int) -> Double {
        let k = Foundation.pow(10.0, Double(d))
        let x = abs(n) * k
        let r = (x + 1e-9 * max(1, x)).rounded(.toNearestOrAwayFromZero) / k
        return n < 0 ? -r : r
    }

    // MARK: 求值

    final class Sheet {
        let cells: [[String]]
        let today: String
        var cache: [Int: Val] = [:]
        var visiting = Set<Int>()
        let rowCount: Int, colCount: Int

        init(_ cells: [[String]], today: String) {
            self.cells = cells
            self.today = today
            rowCount = cells.count
            colCount = cells.map(\.count).max() ?? 0
        }

        func value(_ r: Int, _ c: Int) -> Val {
            guard r >= 0, c >= 0, r < rowCount, c < colCount else { return .err("#REF!") }
            let raw = c < cells[r].count ? cells[r][c] : ""
            guard TableFormula.isFormula(raw) else { return TableFormula.literal(raw) }
            let key = r * 10_000 + c
            if let hit = cache[key] { return hit }
            if visiting.contains(key) { return .err("#CYCLE!") }
            visiting.insert(key)
            var v: Val
            let src = String(raw.trimmingCharacters(in: .whitespaces).dropFirst())
            if let toks = TableFormula.tokenize(src), let node = try? Parser(toks).parse() {
                switch eval(node, r, c) {
                case .one(let x): v = x
                case .many(let l): v = l.count == 1 ? l[0] : .err("#VALUE!")
                }
            } else {
                v = .err("#ERROR!")
            }
            visiting.remove(key)
            cache[key] = v
            return v
        }

        func range(_ c1: Int, _ r1: Int, _ c2: Int, _ r2: Int, _ r0: Int, _ c0: Int) -> Arg {
            let whole = r1 < 0
            let a = whole ? 0 : r1, b = whole ? rowCount - 1 : r2
            if !whole && (b >= rowCount || c2 >= colCount) { return .one(.err("#REF!")) }
            if c2 >= colCount { return .one(.err("#REF!")) }
            var out: [Val] = []
            if a <= b {
                for r in a...b {
                    for c in c1...c2 {
                        if whole && r == r0 && c == c0 { continue }
                        out.append(value(r, c))
                    }
                }
            }
            return .many(out)
        }

        func scalar(_ n: Node, _ r0: Int, _ c0: Int) -> Val {
            switch eval(n, r0, c0) {
            case .one(let v): return v
            case .many(let l): return l.count == 1 ? l[0] : .err("#VALUE!")
            }
        }

        func eval(_ n: Node, _ r0: Int, _ c0: Int) -> Arg {
            switch n {
            case .lit(let v): return .one(v)
            case .ref(let c, let r): return .one(value(r, c))
            case .range(let c1, let r1, let c2, let r2): return range(c1, r1, c2, r2, r0, c0)
            case .un(let op, let a):
                let x = TableFormula.toNum(scalar(a, r0, c0))
                guard case .num(let d) = x else { return .one(x) }
                return .one(.num(op == "-" ? -d : d / 100))
            case .bin(let op, let a, let b):
                let x = scalar(a, r0, c0), y = scalar(b, r0, c0)
                if x.isErr { return .one(x) }
                if y.isErr { return .one(y) }
                if op == "&" { return .one(.str(TableFormula.text(x) + TableFormula.text(y))) }
                if ["=", "<>", "<", ">", "<=", ">="].contains(op) {
                    let d = TableFormula.compare(x, y)
                    switch op {
                    case "=": return .one(.bool(d == 0))
                    case "<>": return .one(.bool(d != 0))
                    case "<": return .one(.bool(d < 0))
                    case ">": return .one(.bool(d > 0))
                    case "<=": return .one(.bool(d <= 0))
                    default: return .one(.bool(d >= 0))
                    }
                }
                let p = TableFormula.toNum(x), q = TableFormula.toNum(y)
                guard case .num(let u) = p else { return .one(p) }
                guard case .num(let w) = q else { return .one(q) }
                switch op {
                case "+": return .one(.num(u + w))
                case "-": return .one(.num(u - w))
                case "*": return .one(.num(u * w))
                case "/": return .one(w == 0 ? .err("#DIV/0!") : .num(u / w))
                case "^": let v = Foundation.pow(u, w); return .one(v.isFinite ? .num(v) : .err("#VALUE!"))
                default: return .one(.err("#ERROR!"))
                }
            case .call(let name, let args): return .one(call(name, args, r0, c0))
            }
        }

        func call(_ name: String, _ nodes: [Node], _ r0: Int, _ c0: Int) -> Val {
            func argc(_ lo: Int, _ hi: Int? = nil) -> Bool { nodes.count >= lo && nodes.count <= (hi ?? lo) }
            func all() -> [Arg] { nodes.map { eval($0, r0, c0) } }
            func s(_ i: Int) -> Val { scalar(nodes[i], r0, c0) }
            func num(_ i: Int) -> Val { TableFormula.toNum(s(i)) }
            func nums() -> Result<[Double], Failure> { TableFormula.numbers(all()) }
            switch name {
            case "SUM":
                switch nums() { case .success(let l): return .num(l.reduce(0, +)); case .failure(let f): return .err(f.code) }
            case "AVERAGE", "AVG":
                switch nums() { case .success(let l): return l.isEmpty ? .err("#DIV/0!") : .num(l.reduce(0, +) / Double(l.count)); case .failure(let f): return .err(f.code) }
            case "MIN":
                switch nums() { case .success(let l): return .num(l.min() ?? 0); case .failure(let f): return .err(f.code) }
            case "MAX":
                switch nums() { case .success(let l): return .num(l.max() ?? 0); case .failure(let f): return .err(f.code) }
            case "COUNT": return .num(Double(TableFormula.flat(all()).filter { if case .num = $0 { return true }; return false }.count))
            case "COUNTA": return .num(Double(TableFormula.flat(all()).filter { v in
                if case .empty = v { return false }
                if case .str(let t) = v, t.isEmpty { return false }
                return true
            }.count))
            case "ROUND":
                guard argc(1, 2) else { return .err("#VALUE!") }
                guard case .num(let x) = num(0) else { return num(0) }
                var d = 0.0
                if nodes.count > 1 { guard case .num(let dd) = num(1) else { return num(1) }; d = dd }
                return .num(TableFormula.round(x, Int(d)))
            case "ABS", "INT", "SQRT":
                guard argc(1) else { return .err("#VALUE!") }
                guard case .num(let x) = num(0) else { return num(0) }
                if name == "ABS" { return .num(abs(x)) }
                if name == "INT" { return .num(floor(x)) }
                return x < 0 ? .err("#VALUE!") : .num(x.squareRoot())
            case "MOD", "POWER":
                guard argc(2) else { return .err("#VALUE!") }
                guard case .num(let x) = num(0) else { return num(0) }
                guard case .num(let y) = num(1) else { return num(1) }
                if name == "MOD" { return y == 0 ? .err("#DIV/0!") : .num(x - y * floor(x / y)) }
                let p = Foundation.pow(x, y)
                return p.isFinite ? .num(p) : .err("#VALUE!")
            case "IF":
                guard argc(2, 3) else { return .err("#VALUE!") }
                let c = TableFormula.toBool(s(0))
                guard case .bool(let b) = c else { return c }
                return b ? s(1) : nodes.count > 2 ? s(2) : .bool(false)
            case "AND", "OR":
                let vs = TableFormula.flat(all()).filter { v in
                    if case .empty = v { return false }
                    if case .str = v, TableFormula.toBool(v).isErr { return false }
                    return true
                }
                if let e = vs.first(where: { $0.isErr }) { return e }
                let bs = vs.map(TableFormula.toBool)
                if let e = bs.first(where: { $0.isErr }) { return e }
                if bs.isEmpty { return .err("#VALUE!") }
                let flags = bs.map { $0 == .bool(true) }
                return .bool(name == "AND" ? flags.allSatisfy { $0 } : flags.contains(true))
            case "NOT":
                guard argc(1) else { return .err("#VALUE!") }
                let b = TableFormula.toBool(s(0))
                guard case .bool(let x) = b else { return b }
                return .bool(!x)
            case "IFERROR":
                guard argc(2) else { return .err("#VALUE!") }
                let v = s(0)
                return v.isErr ? s(1) : v
            case "SUMIF", "AVERAGEIF":
                guard argc(2, 3) else { return .err("#VALUE!") }
                let range = eval(nodes[0], r0, c0)
                let crit = s(1)
                let vals: [Val] = { if case .many(let l) = range { return l }; if case .one(let v) = range { return [v] }; return [] }()
                let sums: [Val] = nodes.count > 2 ? { let x = eval(nodes[2], r0, c0); if case .many(let l) = x { return l }; if case .one(let v) = x { return [v] }; return [] }() : vals
                if case .one(let v) = range, v.isErr { return v }
                if crit.isErr { return crit }
                let test = TableFormula.criterion(crit)
                var total = 0.0, count = 0
                for (i, v) in vals.enumerated() where test(v) {
                    if i < sums.count, case .num(let x) = sums[i] { total += x; count += 1 }
                }
                if name == "SUMIF" { return .num(total) }
                return count > 0 ? .num(total / Double(count)) : .err("#DIV/0!")
            case "COUNTIF":
                guard argc(2) else { return .err("#VALUE!") }
                let range = eval(nodes[0], r0, c0)
                if case .one(let v) = range, v.isErr { return v }
                let crit = s(1)
                if crit.isErr { return crit }
                let test = TableFormula.criterion(crit)
                let vals: [Val] = { if case .many(let l) = range { return l }; if case .one(let v) = range { return [v] }; return [] }()
                return .num(Double(vals.filter(test).count))
            case "CONCAT", "CONCATENATE":
                let vs = TableFormula.flat(all())
                if let e = vs.first(where: { $0.isErr }) { return e }
                return .str(vs.map(TableFormula.text).joined())
            case "LEN", "UPPER", "LOWER":
                guard argc(1) else { return .err("#VALUE!") }
                let v = s(0)
                if v.isErr { return v }
                let t = TableFormula.text(v)
                if name == "LEN" { return .num(Double(t.unicodeScalars.count)) }
                return .str(name == "UPPER" ? t.uppercased() : t.lowercased())
            case "TODAY": return .str(today)
            default: return .err("#NAME?")
            }
        }
    }

    /// 今天（本机时区）YYYY-MM-DD
    static func todayString() -> String {
        let c = Calendar.current.dateComponents([.year, .month, .day], from: Date())
        return String(format: "%04d-%02d-%02d", c.year ?? 2000, c.month ?? 1, c.day ?? 1)
    }

    /// 计算整张表：rows 是表头 + 数据行（不含分隔行）的单元格原文。返回每格显示的文字（普通单元格原样）
    static func evaluate(_ rows: [[String]], today: String = todayString()) -> [[String]] {
        let sheet = Sheet(rows, today: today)
        return rows.enumerated().map { r, row in
            row.enumerated().map { c, cell in isFormula(cell) ? text(sheet.value(r, c)) : cell }
        }
    }

    /// 把 Markdown 里所有带公式的表格换成计算结果（阅读模式用）。代码块里的不动
    static func computeTables(in md: String, today: String = todayString()) -> String {
        guard md.contains("=") else { return md }
        var lines = md.components(separatedBy: "\n")
        var fence: String?
        var i = 0
        let delim = MarkdownStyler.tableDelimiter
        func isDelim(_ s: String) -> Bool { delim.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) != nil }
        while i < lines.count {
            defer { i += 1 }
            let t = lines[i].trimmingCharacters(in: .whitespaces)
            let f = t.hasPrefix("```") ? "```" : t.hasPrefix("~~~") ? "~~~" : nil
            if let open = fence { if f == open { fence = nil }; continue }
            if let f { fence = f; continue }
            guard lines[i].contains("|"), i + 1 < lines.count, isDelim(lines[i + 1]) else { continue }
            var end = i + 1
            while end + 1 < lines.count, lines[end + 1].contains("|"), !lines[end + 1].trimmingCharacters(in: .whitespaces).isEmpty { end += 1 }
            let idx = [i] + (i + 2 <= end ? Array((i + 2)...end) : [])
            let rows = idx.map { MDTableRenderer.cells(lines[$0]) }
            if hasFormula(rows) {
                let vals = evaluate(rows, today: today)
                for (n, k) in idx.enumerated() where rows[n].contains(where: isFormula) {
                    lines[k] = "| " + vals[n].map { $0.replacingOccurrences(of: "|", with: "\\|") }.joined(separator: " | ") + " |"
                }
            }
            i = end
        }
        return lines.joined(separator: "\n")
    }
}
