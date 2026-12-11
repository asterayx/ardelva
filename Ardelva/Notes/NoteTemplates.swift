import Foundation

// 模板和日记。
// 变量：{{title}} {{date}} {{time}} {{date:格式}} {{time:格式}} {{yesterday}} {{tomorrow}}（也可带「:格式」）{{cursor}}
// 格式：YYYY YY MM M DD D HH H mm ss dddd（星期六）ddd（周六）WW W（ISO 周数），[方括号] 里的原样输出
// 英文：MMMM（December）MMM（Dec）EEEE（Saturday）EEE（Sat）。星期和月份名的语言由格式里写的记号决定、不跟账号语言走
//
// 规则和默认模板的内容只有一份：服务器的 server/src/notes/template.ts，由 JSCore 运行
//（方法登记在 server/core/methods.ts 的 template.*）；用例见 server/test/fixtures/note-template.json。

enum NoteTemplates {
    /// 中文的默认名（各语言的默认名见 NoteLang.name）
    static let defaultTemplateFolder = NoteLang.zh.name(.templates)
    static let defaultDailyFolder = NoteLang.zh.name(.daily)
    static let defaultDailyFormat = "YYYY-MM-DD"
    static let defaultDailyTemplate = NoteLang.zh.name(.dailyTemplate)

    struct DateParts: Equatable, Codable { var year, month, day, hour, minute, second: Int }

    struct Settings: Equatable {
        var templateFolder: String
        var dailyFolder: String
        var dailyFormat: String
        var dailyTemplate: String
        /// 笔记内容的语言（账号的 language）：新写进笔记的默认内容、默认文件夹名用它
        var lang: NoteLang = .zh
    }

    static func now(_ date: Date = Date(), tz: TimeZone = .current) -> DateParts {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = tz
        let c = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        return DateParts(year: c.year ?? 2000, month: c.month ?? 1, day: c.day ?? 1, hour: c.hour ?? 0, minute: c.minute ?? 0, second: c.second ?? 0)
    }

    static func format(_ fmt: String, _ d: DateParts) -> String {
        JSCore.call("template.format", fmt, d) ?? fmt
    }

    /// 模板里定义页面类型用的属性，中文键 → 英文键（和 server/src/notes/pagetypes.ts 的 TYPE_DEF_KEY_NAMES 一致）
    static let typeDefKeyNames: [String: String] = ["大类": "category", "助理": "assistant", "快捷指令": "actions", "输出": "output", "文件夹": "folder"]

    /// 模板原文去掉定义类型用的属性（连同它们下面缩进的列表项）
    static func stripTypeKeys(_ tpl: String) -> String {
        JSCore.call("template.stripTypeKeys", tpl) ?? tpl
    }

    private struct Rendered: Codable { var text: String; var cursor: Int? }

    /// 套用模板：替换变量，去掉定义类型用的属性；cursor 是 {{cursor}} 的位置（UTF-16），模板里没写为 nil
    static func render(_ template: String, title: String, date d: DateParts) -> (text: String, cursor: Int?) {
        guard let r: Rendered = JSCore.call("template.render", template, title, d) else { return (template, nil) }
        return (r.text, r.cursor)
    }

    private struct Inserted: Decodable { var text: String; var cursor: Int }

    /// 把套用好的模板插进正在写的笔记（at 是光标位置，UTF-16）：属性合并到开头，正文插在光标处
    static func insert(into current: String, at: Int, rendered: (text: String, cursor: Int?)) -> (text: String, cursor: Int) {
        guard let r: Inserted = JSCore.call("template.insert", current, at, Rendered(text: rendered.text, cursor: rendered.cursor)) else { return (current, at) }
        return (r.text, r.cursor)
    }

    static func dailyPath(_ s: Settings, _ d: DateParts) -> String {
        (s.dailyFolder.isEmpty ? "" : s.dailyFolder + "/") + format(s.dailyFormat, d) + ".md"
    }

    static func templatePath(_ s: Settings, _ name: String) -> String { "\(s.templateFolder)/\(name).md" }

    private struct Template: Decodable { var name: String; var content: String }

    /// 某种语言的默认模板：每种页面类型一个
    static func defaultSet(_ lang: NoteLang) -> [(name: String, content: String)] { lang == .en ? defaultsEn : defaults }

    static let defaults: [(name: String, content: String)] = load(.zh)
    static let defaultsEn: [(name: String, content: String)] = load(.en)

    private static func load(_ lang: NoteLang) -> [(name: String, content: String)] {
        let list: [Template] = JSCore.call("template.defaults", lang.rawValue) ?? []
        return list.map { ($0.name, $0.content) }
    }
}
