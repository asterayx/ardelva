import Foundation

// 页面查询块 ```pages 和 wiki 式的上级 / 子页面，规则和服务器 server/src/notes/pages.ts 一致：
//   type: 会议, 邮件 / folder: 客户 / tag: 重要 / links: this / children: this / where: 状态 = 草稿
//   from: / to: / days: 30 / sort: date desc / limit: 20 / view: list|cards|timeline|table / fields: 状态, 来源
// 父子关系由属性「上级: "[[某篇]]"」决定，和文件放在哪个文件夹无关。
// iPhone 上笔记文件都在本机，索引直接从文件算（云端模式和网页看到的是同一批笔记）。
// 属性名两种语言都认：条件、排序、列、this.属性 里写的属性名在页面上找不到时，按 propAliases 找另一种语言的写法
// （where: organization contains X 也能查到写了「组织」的页面）。类型名按 NotePageType.canonicalType 统一。

enum NotePages {
    enum PV: Equatable {
        case s(String), l([String])
        var text: String { switch self { case .s(let x): return x; case .l(let a): return a.joined(separator: ", ") } }
    }

    struct Entry: Identifiable, Hashable {
        var path: String
        var title: String
        var type: String
        var props: [String: PV]
        var tags: [String]
        /// 链接到的笔记（linkKey）
        var links: [String]
        /// 属性 date / 日期 / start，否则创建日期（YYYY-MM-DD）
        var date: String
        var mtime: Date
        var created: Date
        var excerpt: String
        var id: String { path }

        static func == (a: Entry, b: Entry) -> Bool { a.path == b.path && a.mtime == b.mtime }
        func hash(into h: inout Hasher) { h.combine(path) }
    }

    enum View: String { case list, cards, timeline, table }

    struct Where { var key: String; var op: String; var value: String }

    struct Query {
        var types: [String] = [], folders: [String] = [], tags: [String] = [], links: [String] = [], children: [String] = []
        var wheres: [Where] = []
        var from: String?, to: String?
        var days: Int?
        var sortKey = "date", sortDesc = true
        var limit = 50
        var view: View = .list
        var fields: [String] = []
        var errors: [String] = []
    }

    static let parentKeyName = "上级"
    static let parentKeyNameEn = "parent"
    static let parentKeys = [parentKeyName, parentKeyNameEn]

    /// app 自己读写的属性名：中文 ↔ 英文（英文账号新写的笔记用英文；和服务器 PROP_NAMES_EN 一致）
    static let propNamesEn: [String: String] = [
        "上级": "parent", "读者": "audience", "来源": "source", "状态": "status", "从": "from", "到": "to", "组织": "organization", "职位": "role",
        "电话": "phone", "邮箱": "email", "关系": "relationship", "行业": "industry", "网站": "website", "日期": "date",
    ]
    private static let propAliases: [String: String] = {
        var m: [String: String] = [:]
        for (zh, en) in propNamesEn { m[zh] = en; m[en] = zh }
        return m
    }()
    /// 读属性：key 没有时试另一种语言的写法
    static func propAlias(_ props: [String: PV], _ key: String) -> PV? {
        if let v = props[key] { return v }
        guard let alt = propAliases[key] ?? propAliases[key.lowercased()] else { return nil }
        return props[alt]
    }

    // MARK: 属性

    static func props(_ md: String) -> [String: PV] {
        guard let (fm, _) = NoteProperties.split(md), let list = NoteProperties.parse(fm) else { return [:] }
        var out: [String: PV] = [:]
        for p in list {
            switch p.value {
            case .text(let v): if let v { out[p.key] = .s(v) }
            case .list(let a): out[p.key] = .l(a)
            case .number(let n): if let n { out[p.key] = .s(NoteProperties.number(n)) }
            case .checkbox(let b): out[p.key] = .s(b ? "true" : "false")
            case .date(let d): if let d { out[p.key] = .s(d) }
            }
        }
        return out
    }

    /// 「上级」属性里的链接目标（去掉 [[ ]]、别名和 #小节）
    static func parentTarget(_ props: [String: PV]) -> String? {
        let raw: String?
        switch props[parentKeyName] ?? props[parentKeyNameEn] {
        case .s(let x): raw = x
        case .l(let a): raw = a.first
        case nil: raw = nil
        }
        guard var t = raw?.trimmingCharacters(in: .whitespaces) else { return nil }
        if t.hasPrefix("[[") { t.removeFirst(2) }
        if t.hasSuffix("]]") { t.removeLast(2) }
        t = String(t.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        t = String(t.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        t = t.trimmingCharacters(in: .whitespaces)
        return t.isEmpty ? nil : t
    }

    static func parentKey(_ e: Entry) -> String? { parentTarget(e.props).map(NotePaths.linkKey) }

    /// 给一篇笔记写上「上级: "[[name]]"」（已经有就替换，沿用这篇已经用的键：上级 或 parent；没有时按 lang 选）
    static func withParent(_ md: String, name: String, lang: NoteLang = .zh) -> String {
        let fmLines: [String] = NoteProperties.split(md).map { b -> [String] in b.fm.isEmpty ? [] : b.fm.components(separatedBy: "\n") } ?? []
        let has = parentKeys.first { k in fmLines.contains { $0.range(of: "^\(k)[ \\t]*:", options: .regularExpression) != nil } }
        let key = has ?? (lang == .en ? parentKeyNameEn : parentKeyName)
        let line = "\(key): \"[[\(name)]]\""
        guard let (_, end) = NoteProperties.split(md) else { return "---\n\(line)\n---\n" + md }
        var lines = fmLines
        if let i = lines.firstIndex(where: { $0.range(of: "^\(key)[ \\t]*:", options: .regularExpression) != nil }) {
            lines[i] = line
        } else {
            lines.insert(line, at: 0)
        }
        let rest = (md as NSString).substring(from: end)
        return "---\n" + lines.joined(separator: "\n") + "\n---\n" + rest
    }

    // MARK: 解析查询

    private static let keys: [String: String] = [
        "type": "type", "类型": "type", "folder": "folder", "文件夹": "folder", "path": "folder", "tag": "tag", "标签": "tag",
        "links": "links", "链接到": "links", "children": "children", "subpages": "children", "子页面": "children", "下级": "children",
        "where": "where", "条件": "where", "from": "from", "从": "from", "to": "to", "到": "to",
        "days": "days", "最近": "days", "sort": "sort", "排序": "sort", "limit": "limit", "数量": "limit",
        "view": "view", "显示": "view", "fields": "fields", "列": "fields",
    ]
    private static let views: [String: View] = ["list": .list, "列表": .list, "cards": .cards, "卡片": .cards, "timeline": .timeline, "时间线": .timeline, "table": .table, "表格": .table]
    private static let sortKeys: [String: String] = ["date": "date", "日期": "date", "updated": "updated", "更新": "updated", "mtime": "updated", "created": "created", "创建": "created", "title": "title", "标题": "title"]
    private static let ops = ["!=", ">=", "<=", "=", ">", "<", " 包含 ", " contains "]

    private static func splitList(_ v: String) -> [String] {
        v.replacingOccurrences(of: "\\s+(或|or|OR|Or)\\s+", with: ",", options: .regularExpression)
            .components(separatedBy: CharacterSet(charactersIn: ",，、"))
            .map { s -> String in
                var t = s.trimmingCharacters(in: .whitespaces)
                if t.hasPrefix("[[") { t.removeFirst(2) }
                if t.hasSuffix("]]") { t.removeLast(2) }
                if t.hasPrefix("#") { t.removeFirst() }
                return t
            }
            .filter { !$0.isEmpty }
    }

    static func parse(_ src: String) -> Query {
        var q = Query()
        for raw in src.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || (line.hasPrefix("#") && !line.contains(":")) { continue }
            guard let r = line.range(of: "[:：]", options: .regularExpression) else { q.errors.append(line); continue }
            let k = line[..<r.lowerBound].trimmingCharacters(in: .whitespaces)
            guard let key = keys[k.lowercased()] ?? keys[k] else { q.errors.append(line); continue }
            let v = line[r.upperBound...].trimmingCharacters(in: .whitespaces)
            switch key {
            case "type": q.types += splitList(v)
            case "folder": q.folders += splitList(v).map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "/")) }
            case "tag": q.tags += splitList(v)
            case "links": q.links += splitList(v)
            case "children": q.children += splitList(v)
            case "from": q.from = v.isEmpty ? nil : v
            case "to": q.to = v.isEmpty ? nil : v
            case "days": if let n = Int(v.prefix { $0.isNumber }), n > 0 { q.days = n } else { q.errors.append(line) }
            case "limit": if let n = Int(v.prefix { $0.isNumber }), n > 0 { q.limit = min(n, 500) } else { q.errors.append(line) }
            case "view": if let x = views[v.lowercased()] ?? views[v] { q.view = x } else { q.errors.append(line) }
            case "fields": q.fields = splitList(v)
            case "sort":
                let parts = v.split(whereSeparator: { $0 == " " || $0 == "\t" }).map(String.init)
                let k = parts.first ?? "date"
                q.sortKey = sortKeys[k.lowercased()] ?? k
                q.sortDesc = !(parts.count > 1 && ["asc", "升序", "正序"].contains(parts[1].lowercased()))
            case "where":
                guard let op = ops.first(where: { v.contains($0) }), let r = v.range(of: op) else { q.errors.append(line); break }
                let k = v[..<r.lowerBound].trimmingCharacters(in: .whitespaces)
                var val = v[r.upperBound...].trimmingCharacters(in: .whitespaces)
                if let f = val.first, "\"'「".contains(f) { val.removeFirst() }
                if let l = val.last, "\"'」".contains(l) { val.removeLast() }
                guard !k.isEmpty else { q.errors.append(line); break }
                let o = op.trimmingCharacters(in: .whitespaces)
                q.wheres.append(Where(key: k, op: o == "contains" ? "包含" : o, value: val))
            default: break
            }
        }
        return q
    }

    // MARK: 运行查询

    struct Context {
        var selfPath: String?
        var selfProps: [String: PV] = [:]
        var today: String
        var exclude: [String] = []
    }

    private static func resolveThis(_ v: String, _ ctx: Context) -> String {
        let t = v.trimmingCharacters(in: .whitespaces)
        if t.lowercased().hasPrefix("this.") {
            let key = String(t.dropFirst(5)).trimmingCharacters(in: .whitespaces)
            return String((propAlias(ctx.selfProps, key)?.text ?? "").prefix(10))
        }
        return v
    }

    private static func addDays(_ d: String, _ n: Int) -> String {
        guard let date = NoteTodo.localDate(d), let x = Calendar.current.date(byAdding: .day, value: n, to: date) else { return d }
        let c = Calendar.current.dateComponents([.year, .month, .day], from: x)
        return String(format: "%04d-%02d-%02d", c.year ?? 2000, c.month ?? 1, c.day ?? 1)
    }

    private static func propOf(_ e: Entry, _ key: String) -> PV? {
        switch key {
        case "date": return .s(e.date)
        case "title": return .s(e.title)
        case "type": return .s(e.type)
        case "path": return .s(e.path)
        case "tags": return .l(e.tags)
        default: return propAlias(e.props, key)
        }
    }

    /// 「where: 组织 包含 this」：属性值（文字或 [[链接]]，可以写多个）指的是当前页面——文件名或别名对得上
    private static func refersToSelf(_ pv: PV?, _ ctx: Context) -> Bool {
        guard let selfPath = ctx.selfPath else { return false }
        func norm(_ s: String) -> String { s.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespaces).lowercased() }
        func base(_ p: String) -> String {
            let last = p.split(separator: "/").last.map(String.init) ?? p
            return last.lowercased().hasSuffix(".md") ? String(last.dropLast(3)) : last
        }
        var names = Set([norm(base(selfPath))])
        for k in ["aliases", "alias"] {
            switch ctx.selfProps[k] { case .s(let x)?: names.insert(norm(x)); case .l(let a)?: a.forEach { names.insert(norm($0)) }; default: break }
        }
        names.remove("")
        let raw: [String]
        switch pv { case .s(let x)?: raw = [x]; case .l(let a)?: raw = a; default: raw = [] }
        return raw.flatMap { $0.split(whereSeparator: { ",，、".contains($0) }).map(String.init) }.contains { item in
            var t = item.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("[["), t.hasSuffix("]]") {
                t = String(t.dropFirst(2).dropLast(2))
                if let cut = t.firstIndex(where: { $0 == "|" || $0 == "#" }) { t = String(t[..<cut]) }
            }
            return names.contains(norm(base(t)))
        }
    }

    private static func matchWhere(_ e: Entry, _ w: Where, _ ctx: Context) -> Bool {
        let pv = propOf(e, w.key)
        if w.value.trimmingCharacters(in: .whitespaces).lowercased() == "this", !["<", ">", "<=", ">="].contains(w.op) {
            let hit = refersToSelf(pv, ctx)
            return w.op == "!=" ? !hit : hit
        }
        let target = resolveThis(w.value, ctx)
        if w.op == "包含" {
            if case .l(let a)? = pv { return a.contains { $0 == target || $0.contains(target) } }
            return (pv?.text ?? "").contains(target)
        }
        if w.op == "=" || w.op == "!=" {
            let eq: Bool
            if case .l(let a)? = pv { eq = a.contains(target) } else { eq = (pv?.text ?? "") == target }
            return w.op == "=" ? eq : !eq
        }
        guard case .s(let a)? = pv, !a.isEmpty else { return false }
        let cmp: Int
        if let na = Double(a), let nb = Double(target), !target.isEmpty {
            cmp = na < nb ? -1 : na > nb ? 1 : 0
        } else {
            cmp = a.localizedStandardCompare(target) == .orderedAscending ? -1 : a == target ? 0 : 1
        }
        switch w.op {
        case ">": return cmp > 0
        case "<": return cmp < 0
        case ">=": return cmp >= 0
        default: return cmp <= 0
        }
    }

    static func run(_ entries: [Entry], _ q: Query, _ ctx: Context) -> (pages: [Entry], total: Int, errors: [String]) {
        let selfKey = ctx.selfPath.map(NotePaths.key)
        func target(_ l: String) -> String {
            l.lowercased() == "this" ? (ctx.selfPath.map(NotePaths.linkKey) ?? "") : NotePaths.linkKey(l)
        }
        let linkTargets = q.links.map(target).filter { !$0.isEmpty }
        let parents = q.children.map(target).filter { !$0.isEmpty }
        let types = q.types.map { NotePageType.canonicalType(resolveThis($0, ctx)) }.filter { !$0.isEmpty }
        let from = q.from.map { resolveThis($0, ctx) }
        let to = q.to.map { resolveThis($0, ctx) }
        let since = q.days.map { addDays(ctx.today, -($0 - 1)) }
        let excl = ctx.exclude.filter { !$0.isEmpty }.map { NotePaths.key($0) + "/" }
        let isDay = { (s: String) in s.range(of: "^\\d{4}-\\d{2}-\\d{2}", options: .regularExpression) != nil }
        var out = entries.filter { e in
            let pk = NotePaths.key(e.path)
            if pk == selfKey { return false }
            if excl.contains(where: { pk.hasPrefix($0) }) { return false }
            if !types.isEmpty && !types.contains(NotePageType.canonicalType(e.type)) { return false }
            if !q.folders.isEmpty && !q.folders.contains(where: { pk.hasPrefix(NotePaths.key($0) + "/") }) { return false }
            if !q.tags.isEmpty && !q.tags.contains(where: { t in e.tags.contains { $0 == t || $0.hasPrefix(t + "/") } }) { return false }
            if !linkTargets.isEmpty && !linkTargets.contains(where: { e.links.contains($0) }) { return false }
            if !q.children.isEmpty { guard let p = parentKey(e), parents.contains(p) else { return false } }
            if let from, isDay(from), e.date < String(from.prefix(10)) { return false }
            if let to, isDay(to), e.date > String(to.prefix(10)) { return false }
            if let since, e.date < since { return false }
            return q.wheres.allSatisfy { matchWhere(e, $0, ctx) }
        }
        let k = q.sortKey
        out.sort { a, b in
            let c: Int
            switch k {
            case "updated": c = a.mtime < b.mtime ? -1 : a.mtime > b.mtime ? 1 : 0
            case "created": c = a.created < b.created ? -1 : a.created > b.created ? 1 : 0
            default:
                let x = propOf(a, k)?.text ?? "", y = propOf(b, k)?.text ?? ""
                // 和服务器一样按中文排序（拼音），不随手机的系统语言变；数字按大小
                c = x == y ? 0 : x.compare(y, options: [.numeric, .caseInsensitive], locale: Locale(identifier: "zh")) == .orderedAscending ? -1 : 1
            }
            if c != 0 { return q.sortDesc ? c > 0 : c < 0 }
            return a.mtime > b.mtime
        }
        return (Array(out.prefix(q.limit)), out.count, q.errors)
    }

    // MARK: 摘要

    /// 摘要只看开头这么多字（UTF-16 长度，和服务器 EXCERPT_SCAN 一样）：很长的笔记全文跑一遍正则太慢
    static let excerptScan = 20_000
    private static func rx(_ p: String, _ o: NSRegularExpression.Options = []) -> NSRegularExpression {
        try! NSRegularExpression(pattern: p, options: o)
    }
    /// 摘要用的正则只编译一次（列子页面时每篇笔记都要算）
    private static let excerptRules: [(NSRegularExpression, String)] = [
        (rx("!\\[\\[[^\\]]*\\]\\]"), " "),
        (rx("\\[\\[([^\\]|]*\\|)?([^\\]]*)\\]\\]"), "$2"),
        (rx("\\[([^\\]]*)\\]\\([^)]*\\)"), "$1"),
        (rx("^\\s{0,3}(?:(?:#{1,6}|>)\\s*|(?:[-*+](?: \\[.\\])?|\\d+\\.)\\s+)", .anchorsMatchLines), ""),
        (rx("(\\*\\*|__|~~|==|`)"), ""),
        (rx("%%[\\s\\S]*?%%"), ""),
        (rx("\\s+"), " "),
    ]
    private static let excerptFence = rx("```[\\s\\S]*?(```|$)")
    private static let excerptTitle = rx("^\\s*#\\s+.*$", .anchorsMatchLines)

    static func excerpt(_ md: String, _ n: Int = 140) -> String {
        var body = md
        if let (_, end) = NoteProperties.split(md) { body = (md as NSString).substring(from: end) }
        let ns = body as NSString
        if ns.length > excerptScan { body = ns.substring(to: excerptScan) }
        func rep(_ r: NSRegularExpression, _ t: String) {
            body = r.stringByReplacingMatches(in: body, range: NSRange(location: 0, length: (body as NSString).length), withTemplate: t)
        }
        rep(excerptFence, " ")
        // 只去掉第一个一级标题
        if let m = excerptTitle.firstMatch(in: body, range: NSRange(location: 0, length: (body as NSString).length)) {
            body = (body as NSString).replacingCharacters(in: m.range, with: "")
        }
        for (r, t) in excerptRules { rep(r, t) }
        let t = body.trimmingCharacters(in: .whitespaces)
        return t.count > n ? String(t.prefix(n)) + "…" : t
    }

    // MARK: 渲染（阅读模式：把 ```pages 代码块换成 Markdown）

    private static let fence = try! NSRegularExpression(pattern: "^```pages[ \\t]*\\n([\\s\\S]*?)\\n?^```[ \\t]*$", options: [.anchorsMatchLines])

    static func expand(_ text: String, path: String, entries: () -> [Entry], ctx: (String) -> Context) -> String {
        let ns = text as NSString
        let ms = fence.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !ms.isEmpty else { return text }
        let all = entries()
        let c = ctx(text)
        var out = "", last = 0
        for m in ms {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            let q = parse(ns.substring(with: m.range(at: 1)))
            out += render(run(all, q, c), q)
            last = m.range.location + m.range.length
        }
        return out + ns.substring(from: last)
    }

    private static func link(_ e: Entry) -> String {
        "[[\(e.path.hasSuffix(".md") ? String(e.path.dropLast(3)) : e.path)|\(e.title)]]"
    }

    private static func cell(_ s: String) -> String {
        s.replacingOccurrences(of: "|", with: "\\|").replacingOccurrences(of: "\n", with: " ")
    }

    /// 显示用的类型名（界面是英文时内置类型显示英文名）
    private static func shownType(_ t: String) -> String {
        NotePageType.typeName(t, AppLanguage.current == .en ? .en : .zh)
    }

    static func render(_ r: (pages: [Entry], total: Int, errors: [String]), _ q: Query) -> String {
        var lines = ["> " + (r.pages.count < r.total ? String(localized: "**页面查询** · \(r.total) 篇，显示 \(r.pages.count) 篇") : String(localized: "**页面查询** · \(r.total) 篇")), ">"]
        if !r.errors.isEmpty { lines.append("> " + String(localized: "看不懂的条件：\(r.errors.joined(separator: String(localized: "；")))")) }
        if r.pages.isEmpty { lines.append("> " + String(localized: "没有符合条件的页面")) }
        switch q.view {
        case .table where !r.pages.isEmpty:
            let cols = q.fields.isEmpty ? ["日期", "类型"] : q.fields
            let heads = q.fields.isEmpty ? [String(localized: "日期"), String(localized: "类型")] : cols.map(cell)
            lines.append("> | " + String(localized: "页面") + " | " + heads.joined(separator: " | ") + " |")
            lines.append("> |" + String(repeating: " --- |", count: cols.count + 1))
            for e in r.pages {
                let vals = cols.map { c -> String in
                    if c == "日期" && q.fields.isEmpty { return e.date }
                    if c == "类型" && q.fields.isEmpty { return shownType(e.type) }
                    return cell(propOf(e, c)?.text ?? "")
                }
                lines.append("> | \(link(e)) | " + vals.joined(separator: " | ") + " |")
            }
        case .timeline:
            var day = ""
            for e in r.pages {
                if e.date != day { day = e.date; lines.append("> **\(day)**") }
                lines.append("> - \(link(e))\(e.type.isEmpty ? "" : " · \(shownType(e.type))")")
            }
        case .cards:
            for e in r.pages {
                lines.append("> - **\(link(e))**\(e.type.isEmpty ? "" : " · \(shownType(e.type))") · \(e.date)")
                if !e.excerpt.isEmpty { lines.append(">   \(e.excerpt)") }
            }
        default:
            for e in r.pages { lines.append("> - \(link(e)) · \(e.date)\(e.type.isEmpty ? "" : " · \(shownType(e.type))")") }
        }
        return lines.joined(separator: "\n")
    }
}

extension NotePages {
    static let builtinFolders: [String: String] = ["会议": "会议", "人": "人", "组织": "组织", "项目": "项目", "文档": "文档", "博客": "博客", "视图": "视图", "回顾": "回顾"]
    /// 英文账号的默认文件夹（「会议」和会议笔记文件夹的英文默认名一样）
    static let builtinFoldersEn: [String: String] = ["会议": "Meetings", "人": "People", "组织": "Organizations", "项目": "Projects", "文档": "Docs", "博客": "Blog", "视图": "Views", "回顾": "Reviews"]

    /// 用这个模板新建的页面默认放哪：模板属性「文件夹」（folder），否则内置类型的默认文件夹；都没有为 nil。
    /// 英文账号用英文名，中文名的文件夹已经存在时接着用它（规则同 NoteLang.localName）
    static func defaultFolder(templateContent: String, lang: NoteLang = .zh, exists: (String) -> Bool = { _ in false }) -> String? {
        let p = props(templateContent)
        if let f = NotePageType.defProp(p, "文件夹")?.text.trimmingCharacters(in: CharacterSet(charactersIn: " /")), !f.isEmpty { return f }
        guard case .s(let t)? = p["type"], let zh = builtinFolders[NotePageType.canonicalType(t)] else { return nil }
        if lang == .en && !exists(zh) { return builtinFoldersEn[NotePageType.canonicalType(t)] ?? zh }
        return zh
    }
}

/// 子页面（属性「上级」是这篇的页面），可以新建子页面
