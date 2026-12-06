import Foundation

// 笔记内容的语言：app 写进笔记库的东西（默认模板、手帐的小节标题、默认文件夹名、会议笔记、AI 对话导出…）
// 按写入那一刻账号的语言（AppSettings.language）来写；已经写好的笔记不改、不搬。
// 读的时候两种语言都认（见 NotePageTypes / NotePages / NoteJournal / NoteTodo 里的别名），中文是内部的规范值。
// 规则和服务器 server/src/notes/lang.ts 一致：
// 1. 有设置项的文件夹（模板、日记、日记模板名、会议）：设置为空时用当前语言的默认名。
//    切换语言时，还没设置过的项，如果「旧语言的默认文件夹」在笔记库里已经存在，就把设置固定成旧的默认名（pinFolderSettings）。
// 2. 没有设置项的文件夹（附件、技能、AI 对话、会议转写…）：localName——中文账号一律用中文名；
//    英文账号如果中文名的那个文件夹已经存在就继续用它，否则用英文名。

enum NoteLang: String {
    case zh, en

    /// 账号设置 → 笔记内容的语言（没设置时是中文）
    init(_ s: AppSettings) { self = s.language == "en" ? .en : .zh }

    enum Folder { case templates, daily, dailyTemplate, meetings, transcripts, attachments, skills, mail, mailTodo, aiChats }

    /// 默认文件夹（和文件）名
    func name(_ f: Folder) -> String {
        switch f {
        case .templates: return self == .en ? "Templates" : "模板"
        case .daily: return self == .en ? "Journal" : "日记"
        case .dailyTemplate: return self == .en ? "Journal" : "日记"
        case .meetings: return self == .en ? "Meetings" : "会议"
        case .transcripts: return self == .en ? "Transcripts" : "转写"
        case .attachments: return self == .en ? "Attachments" : "附件"
        case .skills: return self == .en ? "Skills" : "技能"
        case .mail: return self == .en ? "Mail" : "邮件"
        case .mailTodo: return self == .en ? "Mail tasks" : "邮件待办"
        case .aiChats: return self == .en ? "AI chats" : "AI 对话"
        }
    }

    /// 没有设置项的文件夹名：中文账号用中文名；英文账号中文名的已经存在就用它，否则用英文名。
    /// exists(相对路径)：笔记库里有没有这个文件夹 / 文件；parent：所在的文件夹（比如会议文件夹下的「转写」）
    func localName(_ kind: Folder, exists: (String) -> Bool, parent: String = "") -> String {
        let zh = NoteLang.zh.name(kind)
        if self == .zh { return zh }
        return exists(parent.isEmpty ? zh : "\(parent)/\(zh)") ? zh : name(kind)
    }

    private static func unset(_ v: String?) -> Bool {
        (v ?? "").trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/")).isEmpty
    }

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
