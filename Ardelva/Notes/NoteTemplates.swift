import Foundation

// 模板和日记。和服务器 server/src/notes/template.ts 同一套规则，用例见 server/test/fixtures/note-template.json。
// 变量：{{title}} {{date}} {{time}} {{date:格式}} {{time:格式}} {{yesterday}} {{tomorrow}}（也可带「:格式」）{{cursor}}
// 格式：YYYY YY MM M DD D HH H mm ss dddd（星期六）ddd（周六）WW W（ISO 周数），[方括号] 里的原样输出

enum NoteTemplates {
    static let defaultTemplateFolder = "模板"
    static let defaultDailyFolder = "日记"
    static let defaultDailyFormat = "YYYY-MM-DD"
    static let defaultDailyTemplate = "日记"

    struct DateParts: Equatable { var year, month, day, hour, minute, second: Int }

    struct Settings: Equatable {
        var templateFolder: String
        var dailyFolder: String
        var dailyFormat: String
        var dailyTemplate: String
    }

    static func settings(_ s: AppSettings) -> Settings {
        func clean(_ v: String?, _ d: String) -> String {
            let t = (v ?? "").trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return t.isEmpty ? d : t
        }
        return Settings(
            templateFolder: clean(s.notesTemplateFolder, defaultTemplateFolder),
            dailyFolder: (s.notesDailyFolder ?? defaultDailyFolder).trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "/")),
            dailyFormat: clean(s.notesDailyFormat, defaultDailyFormat),
            dailyTemplate: clean(s.notesDailyTemplate, defaultDailyTemplate))
    }

    static func now(_ date: Date = Date(), tz: TimeZone = .current) -> DateParts {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = tz
        let c = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        return DateParts(year: c.year ?? 2000, month: c.month ?? 1, day: c.day ?? 1, hour: c.hour ?? 0, minute: c.minute ?? 0, second: c.second ?? 0)
    }

    private static var utc: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "UTC")!
        return c
    }()

    private static func date(_ d: DateParts) -> Date {
        utc.date(from: DateComponents(year: d.year, month: d.month, day: d.day)) ?? Date()
    }

    static func addDays(_ d: DateParts, _ n: Int) -> DateParts {
        let t = utc.date(byAdding: .day, value: n, to: date(d)) ?? date(d)
        let c = utc.dateComponents([.year, .month, .day], from: t)
        var out = d
        out.year = c.year ?? d.year; out.month = c.month ?? d.month; out.day = c.day ?? d.day
        return out
    }

    private static let weekLong = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"]
    private static let weekShort = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]

    private static func weekday(_ d: DateParts) -> Int { utc.component(.weekday, from: date(d)) - 1 }

    private static func isoWeek(_ d: DateParts) -> Int {
        var c = Calendar(identifier: .iso8601)
        c.timeZone = TimeZone(identifier: "UTC")!
        return c.component(.weekOfYear, from: date(d))
    }

    private static let tokenRe = try! NSRegularExpression(pattern: #"\[([^\]]*)\]|YYYY|YY|MM|M|DD|D|dddd|ddd|HH|H|mm|ss|WW|W"#)

    static func format(_ fmt: String, _ d: DateParts) -> String {
        let ns = fmt as NSString
        var out = ""
        var last = 0
        func pad(_ n: Int, _ w: Int = 2) -> String { String(format: "%0\(w)d", n) }
        for m in tokenRe.matches(in: fmt, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            last = m.range.upperBound
            if m.range(at: 1).location != NSNotFound { out += ns.substring(with: m.range(at: 1)); continue }
            switch ns.substring(with: m.range) {
            case "YYYY": out += pad(d.year, 4)
            case "YY": out += pad(d.year % 100)
            case "MM": out += pad(d.month)
            case "M": out += String(d.month)
            case "DD": out += pad(d.day)
            case "D": out += String(d.day)
            case "dddd": out += weekLong[weekday(d)]
            case "ddd": out += weekShort[weekday(d)]
            case "HH": out += pad(d.hour)
            case "H": out += String(d.hour)
            case "mm": out += pad(d.minute)
            case "ss": out += pad(d.second)
            case "WW": out += pad(isoWeek(d))
            case "W": out += String(isoWeek(d))
            default: break
            }
        }
        return out + ns.substring(from: last)
    }

    private static let varRe = try! NSRegularExpression(pattern: #"\{\{\s*(title|date|time|yesterday|tomorrow|cursor)\s*(?:([+-])\s*(\d+))?\s*(?::([^}]*))?\}\}"#)

    /// 模板里定义页面类型用的属性（和 server/src/notes/pagetypes.ts 的 TYPE_DEF_KEYS 一致）
    static let typeDefKeys: Set<String> = ["大类", "助理", "快捷指令", "输出", "文件夹"]
    private static let keyRe = try! NSRegularExpression(pattern: #"^([^\s:#][^:]*?)\s*:"#)

    /// 模板原文去掉定义类型用的属性（连同它们下面缩进的列表项）
    static func stripTypeKeys(_ tpl: String) -> String {
        guard let b = NoteProperties.split(tpl) else { return tpl }
        let lines = b.fm.components(separatedBy: "\n")
        var keep: [String] = []
        var skipping = false
        for l in lines {
            let ns = l as NSString
            if let m = keyRe.firstMatch(in: l, range: NSRange(location: 0, length: ns.length)) {
                skipping = typeDefKeys.contains(ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespaces))
            } else if !(l.first?.isWhitespace ?? false) {
                skipping = false
            }
            if !skipping { keep.append(l) }
        }
        if keep.count == lines.count { return tpl }
        let fm = keep.joined(separator: "\n")
        return "---\n" + fm + (fm.isEmpty ? "" : "\n") + "---\n" + (tpl as NSString).substring(from: b.end)
    }

    /// 替换模板变量。cursor：{{cursor}} 的位置（UTF-16 偏移）
    static func render(_ template: String, title: String, date d: DateParts) -> (text: String, cursor: Int?) {
        let tpl = stripTypeKeys(template) // 定义类型用的属性（助理、快捷指令等）不带进新笔记
        let ns = tpl as NSString
        var out = ""
        var cursor: Int?
        var last = 0
        for m in varRe.matches(in: tpl, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            last = m.range.upperBound
            let fmt = m.range(at: 4).location == NSNotFound ? "" : ns.substring(with: m.range(at: 4)).trimmingCharacters(in: .whitespaces)
            // {{date-6}} {{date+1:M-D}}：往前 / 往后几天
            var off = 0
            if m.range(at: 2).location != NSNotFound {
                off = (Int(ns.substring(with: m.range(at: 3))) ?? 0) * (ns.substring(with: m.range(at: 2)) == "-" ? -1 : 1)
            }
            switch ns.substring(with: m.range(at: 1)) {
            case "title": out += title
            case "date": out += format(fmt.isEmpty ? "YYYY-MM-DD" : fmt, addDays(d, off))
            case "time": out += format(fmt.isEmpty ? "HH:mm" : fmt, d)
            case "yesterday": out += format(fmt.isEmpty ? "YYYY-MM-DD" : fmt, addDays(d, -1))
            case "tomorrow": out += format(fmt.isEmpty ? "YYYY-MM-DD" : fmt, addDays(d, 1))
            default: if cursor == nil { cursor = (out as NSString).length }
            }
        }
        out += ns.substring(from: last)
        return (out, cursor)
    }

    /// 把渲染好的模板插进已有笔记的 at 处：模板的属性合并进笔记（已有的键不动，列表取并集），正文插在 at
    static func insert(into current: String, at: Int, rendered: (text: String, cursor: Int?)) -> (text: String, cursor: Int) {
        let rt = rendered.text as NSString
        let tpl = NoteProperties.split(rendered.text)
        let tplBody = tpl.map { rt.substring(from: $0.end) } ?? rendered.text
        let tplCursor: Int? = rendered.cursor.map { c in tpl.map { max(0, c - $0.end) } ?? c }
        let cn = current as NSString
        let cur = NoteProperties.split(current)
        var head = ""
        var body = current
        var pos = at
        if let cur { head = cn.substring(to: cur.end); body = cn.substring(from: cur.end); pos = max(0, at - cur.end) }
        if let tpl {
            let tplProps = NoteProperties.parse(tpl.fm)
            let curProps = cur.map { NoteProperties.parse($0.fm) } ?? []
            if let tplProps, let curProps {
                var merged = curProps
                for p in tplProps {
                    if let i = merged.firstIndex(where: { $0.key == p.key }) {
                        if case .list(let a) = merged[i].value, case .list(let b) = p.value {
                            var union = a
                            for x in b where !union.contains(x) { union.append(x) }
                            if union.count != a.count { merged[i] = NoteProperties.Prop(key: p.key, type: .list, value: .list(union)) }
                        }
                    } else { merged.append(p) }
                }
                head = NoteProperties.setFrontmatter("", merged)
                while head.hasSuffix("\n\n") { head.removeLast() }
                if !head.hasSuffix("\n") { head += "\n" }
                if cur == nil && !body.isEmpty && !body.hasPrefix("\n") { head += "\n" }
            } else if cur == nil {
                head = rt.substring(to: tpl.end)
            }
        }
        let bn = body as NSString
        pos = min(pos, bn.length)
        let before = bn.substring(to: pos), after = bn.substring(from: pos)
        var ins = tplBody
        var shift = 0
        while ins.hasPrefix("\n") { ins.removeFirst(); shift += 1 }
        var lead = ""
        if !before.isEmpty && !before.hasSuffix("\n") { lead = "\n\n" }
        else if !before.isEmpty && !before.hasSuffix("\n\n") && !ins.isEmpty { lead = "\n" }
        let trail = !after.isEmpty && !ins.hasSuffix("\n") ? "\n" : ""
        let text = head + before + lead + ins + trail + after
        let base = (head as NSString).length + (before as NSString).length + (lead as NSString).length
        let cursor = tplCursor.map { base + max(0, $0 - shift) } ?? base + (ins as NSString).length
        return (text, cursor)
    }

    static func dailyPath(_ s: Settings, _ d: DateParts) -> String {
        (s.dailyFolder.isEmpty ? "" : s.dailyFolder + "/") + format(s.dailyFormat, d) + ".md"
    }

    static func templatePath(_ s: Settings, _ name: String) -> String { "\(s.templateFolder)/\(name).md" }

    /// 以前版本的默认「日记」模板：用户没改过的话升级成现在的，和服务器 OLD_DAILY_TEMPLATES 一致
    static let oldDailyTemplates: [String] = ["""
        ---
        date: {{date}}
        tags: [日记]
        ---

        # {{date:YYYY年M月D日 dddd}}

        ← [[{{yesterday}}]] · [[{{tomorrow}}]] →

        ## 今日要事

        - [ ] {{cursor}}

        ## 到期和计划

        ```tasks
        not done
        due on or before {{date}}
        ```

        ## 记录

        ## 明天

        """, """
        ---
        date: {{date}}
        tags: [日记]
        ---

        # {{date:YYYY年M月D日 dddd}}

        ← [[{{yesterday}}]] · [[{{tomorrow}}]] →

        ## 今日要事

        - [ ] {{cursor}}

        ## 记录

        ## 明天

        """]

    /// 以前版本的默认模板（按名字）：用户没改过的升级成现在的，和服务器 OLD_TEMPLATES 一致
    static let oldTemplates: [String: [String]] = [
        "会议记录": ["""
            ---
            date: {{date}}
            attendees: []
            tags: [会议]
            ---

            # {{title}}

            ## 议题

            - {{cursor}}

            ## 讨论

            ## 结论

            ## 待办

            - [ ]

            """],
        "读书笔记": ["""
            ---
            title: {{title}}
            author:
            status: 在读
            rating:
            tags: [读书]
            ---

            # {{title}}

            ## 摘录

            > {{cursor}}

            ## 想法

            """, """
            ---
            type: 文章
            title: {{title}}
            来源: 书
            author:
            状态: 在读
            rating:
            tags: [读书]
            ---

            # {{title}}

            ## 摘录

            > {{cursor}}

            ## 想法

            """],
        "项目": ["""
            ---
            status: 进行中
            start: {{date}}
            due:
            tags: [项目]
            ---

            # {{title}}

            ## 目标

            {{cursor}}

            ## 任务

            - [ ]

            ## 进展记录

            - {{date}}：

            """, """
            ---
            type: 项目
            status: 进行中
            start: {{date}}
            due:
            tags: [项目]
            ---

            # {{title}}

            ## 目标

            {{cursor}}

            ## 任务

            - [ ]

            ## 风险

            ## 进展记录

            - {{date}}：

            ## 相关页面

            ```pages
            links: this
            sort: date desc
            view: timeline
            limit: 30
            ```

            """],
        "组织": ["""
            ---
            type: 组织
            关系: 客户
            行业:
            网站:
            tags: [组织]
            ---

            # {{title}}

            > 关系写 客户 / 供应商 / 合作伙伴 / 竞争对手（可以写多个）。

            ## 基本情况

            {{cursor}}

            ## 联系人

            ```pages
            type: 人
            where: 组织 包含 {{title}}
            view: list
            ```

            ## 没解决的问题

            - [ ]

            ## 往来记录

            ```pages
            links: this
            sort: date desc
            view: timeline
            limit: 30
            ```

            """],
        "回顾": ["""
            ---
            type: 回顾
            从: {{date-6}}
            到: {{date}}
            tags: [回顾]
            ---

            # 回顾：{{date-6:M月D日}}–{{date:M月D日}}

            > 改上面的「从」「到」就能换成任意一段时间（一周、一个月、一个项目阶段）。打开右边的助理，点「起草这段时间的回顾」。

            ## 完成了什么

            {{cursor}}

            ## 学到什么

            ## 问题

            ## 下一步

            - [ ]

            ---

            ## 这段时间的记录

            ```pages
            type: 手帐, 会议, 邮件
            from: this.从
            to: this.到
            sort: date asc
            view: timeline
            ```

            ## 这段时间新写或更新的页面

            ```pages
            type: 文章, 项目, 人, 组织
            from: this.从
            to: this.到
            view: table
            fields: type, 状态
            ```

            """],
        "视图": ["""
            ---
            type: 视图
            tags: [视图]
            ---

            # {{title}}

            > 视图页的内容由下面的查询块生成。改条件：点进查询块直接改（每行一个条件，例如 type: 文章 / folder: 博客 / where: 状态 = 草稿 / days: 30 / view: 卡片）。

            ```pages
            type: 文章
            sort: date desc
            view: cards
            ```

            """],
        "日记": ["""
            ---
            date: {{date}}
            tags: [日记]
            ---

            # {{date:YYYY年M月D日 dddd}}

            ← [[{{yesterday}}]] · [[{{tomorrow}}]] →

            ## 今日要事

            - [ ] {{cursor}}

            ## 到期和计划

            ```tasks
            not done
            due on or before {{date}}
            ```

            ## 记录

            ## 明天

            """, """
            ---
            date: {{date}}
            tags: [日记]
            ---

            # {{date:YYYY年M月D日 dddd}}

            ← [[{{yesterday}}]] · [[{{tomorrow}}]] →

            ## 今日要事

            - [ ] {{cursor}}

            ## 记录

            ## 明天

            """, """
            ---
            date: {{date}}
            tags: [日记]
            ---

            # {{date:YYYY年M月D日 dddd}}

            ← [[{{yesterday}}]] · [[{{tomorrow}}]] →

            ## 日程

            ```calendar
            {{date}}
            ```

            ## 今日要事

            - [ ] {{cursor}}

            ## 到期和计划

            ```tasks
            not done
            due on or before {{date}}
            ```

            ## 记录

            ## 明天

            """],
    ]

    /// 改了名字的默认模板：用户没改过的旧模板移到新名字（和服务器 RENAMED_TEMPLATES 一致）
    static let renamedTemplates: [String: (to: String, olds: [String])] = [
        "文章": (to: "文档", olds: ["""
            ---
            type: 文章
            状态: 草稿
            来源:
            tags: [文章]
            ---

            # {{title}}

            {{cursor}}

            """]),
    ]

    /// 第一次用时放进「模板/」的默认模板（和服务器 DEFAULT_TEMPLATES 一致）
    static let defaults: [(name: String, content: String)] = [
        ("日记", """
        ---
        type: 手帐
        date: {{date}}
        tags: [日记]
        ---

        # {{date:YYYY年M月D日 dddd}}

        ← [[{{yesterday}}]] · [[{{tomorrow}}]] →

        ## 日程

        ```calendar
        {{date}}
        ```

        ## 今日要事

        - [ ] {{cursor}}

        ## 到期和计划

        ```tasks
        not done
        due on or before {{date}}
        ```

        ## 随手记

        ## 明天

        """),
        ("待办", """
        ---
        tags: [待办]
        ---

        # {{title}}

        - [ ] {{cursor}} 📅 {{tomorrow}}

        > 到期日写成 📅 2026-12-10（点日期可以改，输入 @明天 自动补全）；⏫ 高优先级，⏳ 计划哪天做，🔁 every week 每周重复。

        """),
        ("会议记录", """
        ---
        type: 会议
        date: {{date}}
        attendees: []
        tags: [会议]
        ---

        # {{title}}

        ## 议题

        - {{cursor}}

        ## 讨论

        ## 结论

        ## 待办

        - [ ]

        """),
        ("人", """
        ---
        type: 人
        组织:
        职位:
        电话:
        邮箱:
        tags: [人]
        ---

        # {{title}}

        ## 基本情况

        {{cursor}}

        ## 往来记录

        > 提到这个人的会议、邮件、手帐和其他页面会自动列在下面（在那些页面里写 [[{{title}}]] 就行）。

        ```pages
        links: this
        sort: date desc
        view: timeline
        limit: 30
        ```

        """),
        ("组织", """
        ---
        type: 组织
        关系: 客户
        行业:
        网站:
        tags: [组织]
        ---

        # {{title}}

        > 关系写 客户 / 供应商 / 合作伙伴 / 竞争对手（可以写多个）。

        ## 基本情况

        {{cursor}}

        ## 联系人

        ```pages
        type: 人
        where: 组织 包含 {{title}}
        view: list
        ```

        ## 没解决的问题

        - [ ]

        ```tasks
        not done
        description includes {{title}}
        ```

        ## 往来记录

        ```pages
        links: this
        sort: date desc
        view: timeline
        limit: 30
        ```

        """),
        ("项目", """
        ---
        type: 项目
        status: 进行中
        start: {{date}}
        due:
        tags: [项目]
        ---

        # {{title}}

        ## 目标

        {{cursor}}

        ## 任务

        - [ ]

        > 其他页面里提到这个项目的待办（写成 - [ ] 某事 [[{{title}}]]）：

        ```tasks
        not done
        description includes {{title}}
        ```

        ## 风险

        ## 进展记录

        - {{date}}：

        ## 相关页面

        ```pages
        links: this
        sort: date desc
        view: timeline
        limit: 30
        ```

        """),
        ("文档", """
        ---
        type: 文档
        状态: 草稿
        读者:
        来源:
        tags: [文档]
        ---

        # {{title}}

        ## 背景

        {{cursor}}

        ## 内容

        ## 结论

        """),
        ("博客", """
        ---
        type: 博客
        date: {{date}}
        来源:
        tags: [博客]
        ---

        # {{title}}

        {{cursor}}

        """),
        ("读书笔记", """
        ---
        type: 博客
        title: {{title}}
        来源: 书
        author:
        状态: 在读
        rating:
        tags: [读书]
        ---

        # {{title}}

        ## 摘录

        > {{cursor}}

        ## 想法

        """),
        ("回顾", """
        ---
        type: 回顾
        从: {{date-6}}
        到: {{date}}
        tags: [回顾]
        ---

        # 回顾：{{date-6:M月D日}}–{{date:M月D日}}

        > 改上面的「从」「到」就能换成任意一段时间（一周、一个月、一个项目阶段）。打开右边的助理，点「起草这段时间的回顾」。

        ## 完成了什么

        {{cursor}}

        ## 学到什么

        ## 问题

        ## 下一步

        - [ ]

        ---

        ## 这段时间的记录

        ```pages
        type: 手帐, 会议, 邮件
        from: this.从
        to: this.到
        sort: date asc
        view: timeline
        ```

        ## 这段时间新写或更新的页面

        ```pages
        type: 文档, 博客, 项目, 人, 组织
        from: this.从
        to: this.到
        view: table
        fields: type, 状态
        ```

        """),
        ("视图", """
        ---
        type: 视图
        tags: [视图]
        ---

        # {{title}}

        > 视图页的内容由下面的查询块生成。改条件：点进查询块直接改（每行一个条件，例如 type: 博客 / folder: 客户 / where: 状态 = 草稿 / days: 30 / view: 卡片）。

        ```pages
        type: 博客
        sort: date desc
        view: cards
        ```

        """),
    ]
}
