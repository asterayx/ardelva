import Foundation

// 今日手帐里两节原始记录，每条一行 `- HH:MM 内容`（多行的后续行缩进两格）：
// 「随手记」是用户自己随手写的；「随心聊」是在首页和助理说的话，自动记下（笔记助理面板里的对话不记）。
// 英文：Jottings / Quick chat / Tomorrow。找小节时两种语言都认；新建小节时跟着这篇已有的小节的语言（都没有时用账号语言）。
//
// 规则只有一份：服务器的 server/src/notes/journal.ts，由 JSCore 运行（方法登记在 server/core/methods.ts 的 journal.*）。
// 往手帐里记一条由服务器做（POST /api/notes/journal）。

enum NoteJournal {
    static let heading = "随手记"
    static let chatHeading = "随心聊"

    /// 只是客气话、不值得记的短回复（和网页首页一致）
    static func worthJotting(_ text: String) -> Bool {
        JSCore.call("journal.worthJotting", text) ?? !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// 随心聊一条和首页那句原话比较用的样子：去掉开头的时间、后来加上的「→ [[页面]]」，空白合并
    static func jotKey(_ text: String) -> String {
        JSCore.call("journal.jotKey", text) ?? text
    }

    /// 「## 随手记」和「## 随心聊」里的条目（多行的接在一起，待办除外）
    static func items(_ md: String) -> [String] {
        JSCore.call("journal.items", md) ?? []
    }

    /// 在随手记（或随心聊）这一节末尾加一条。没有这一节就新建：随心聊放在随手记后面，否则在「## 明天」之前或文末。
    /// heading 是两节里的哪一节（中英文写法都行）；新建小节的标题跟着这篇已有小节的语言，否则按 lang
    static func append(_ md: String, text: String, time: String, heading wanted: String = heading, lang: NoteLang = .zh) -> String {
        JSCore.call("journal.append", md, text, time, wanted, lang.rawValue) ?? md
    }

    /// 把现成的几行（比如「- [ ] 事项 📅 2026-12-10」）加到这一节最后；规则同 append
    static func appendItem(_ md: String, item: [String], heading wanted: String = heading, lang: NoteLang = .zh) -> String {
        JSCore.call("journal.appendItem", md, item.joined(separator: "\n"), wanted, lang.rawValue) ?? md
    }

    /// 日记模板加上「## 随心聊」一节（放在随手记后面）：有随手记、还没有随心聊（或旧名对话记）时才加，否则原样返回
    static func withChatSection(_ md: String) -> String {
        JSCore.call("journal.withChatSection", md) ?? md
    }

    static func time(_ d: NoteTemplates.DateParts = NoteTemplates.now()) -> String {
        String(format: "%02d:%02d", d.hour, d.minute)
    }
}
