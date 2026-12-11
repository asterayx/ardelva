import Foundation

// NoteLang 里和 App 的设置、笔记库有关的部分（规则本身在 NoteLang.swift，那个文件只用 Foundation，
// 可以在 Linux 上编译、测试，见仓库根目录的 Package.swift）。

extension NoteLang {
    /// 账号设置 → 笔记内容的语言（没设置时是中文）
    init(_ s: AppSettings) { self = s.language == "en" ? .en : .zh }

    /// 账号语言从 from 变成 s.language 时：还没设置（为空）的文件夹，旧语言的默认文件夹已经存在就把设置固定成它。
    /// 日记文件夹的空字符串表示放在最外层，算设置过。日记模板名：模板文件夹（固定之后的）里有旧语言的默认日记模板就固定。
    /// 云端模式服务器收到设置后也做同样的事（已经固定的不会再变）
    static func pinFolderSettings(_ s: inout AppSettings, from: NoteLang, exists: (String) -> Bool) {
        let to = NoteLang(s)
        guard from != to else { return }
        let tpl = from.name(.templates), daily = from.name(.daily), meet = from.name(.meetings)
        if unset(s.notesTemplateFolder), tpl != to.name(.templates), exists(tpl) { s.notesTemplateFolder = tpl }
        if s.notesDailyFolder == nil, daily != to.name(.daily), exists(daily) { s.notesDailyFolder = daily }
        if unset(s.notesMeetingFolder), meet != to.name(.meetings), exists(meet) { s.notesMeetingFolder = meet }
        if unset(s.notesDailyTemplate) {
            let tf = unset(s.notesTemplateFolder) ? to.name(.templates)
                : (s.notesTemplateFolder ?? "").trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            let old = from.name(.dailyTemplate)
            if old != to.name(.dailyTemplate), exists("\(tf)/\(old).md") { s.notesDailyTemplate = old }
        }
    }
}

extension NotesStore {
    /// 笔记库里有没有这个文件夹或文件（路径本身，或它下面有东西；不分大小写）
    func existsUnder(_ path: String) -> Bool {
        let k = NotePaths.key(path.trimmingCharacters(in: CharacterSet(charactersIn: "/")))
        guard !k.isEmpty else { return false }
        return items.contains { let x = NotePaths.key($0.path); return x == k || x.hasPrefix(k + "/") }
    }

    /// 没有设置项的默认文件夹（附件、AI 对话、会议转写…）：规则见 NoteLang.localName
    func folder(_ kind: NoteLang.Folder, parent: String = "") -> String {
        lang.localName(kind, exists: { existsUnder($0) }, parent: parent)
    }
}

extension NoteTemplates {
    /// 账号设置（notes* 字段）→ 带默认值的笔记设置
    static func settings(_ s: AppSettings) -> Settings {
        func clean(_ v: String?, _ d: String) -> String {
            let t = (v ?? "").trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return t.isEmpty ? d : t
        }
        let lang = NoteLang(s)
        return Settings(
            templateFolder: clean(s.notesTemplateFolder, lang.name(.templates)),
            dailyFolder: (s.notesDailyFolder ?? lang.name(.daily)).trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "/")),
            dailyFormat: clean(s.notesDailyFormat, defaultDailyFormat),
            dailyTemplate: clean(s.notesDailyTemplate, lang.name(.dailyTemplate)),
            lang: lang)
    }
}
