import Foundation
import SwiftUI

// 页面类型里和笔记库、界面有关的部分（类型本身在 NotePageTypes.swift，那个文件只用 Foundation，Linux 上也编译、测试）

extension NotesStore {
    /// 全部页面类型（内置 + 模板定义的）
    func pageTypes(_ s: NoteTemplates.Settings) -> [NotePageType] {
        NotePageType.all(templates: templates(s).map { ($0.path, read($0.path)) }, lang: s.lang)
    }

    /// 某篇笔记的类型；没写 type 时日记文件夹里的按「手帐」；不认识的类型按普通笔记
    func pageType(of path: String, content: String, _ s: NoteTemplates.Settings) -> NotePageType {
        var t = NotePageType.canonicalType(NotePages.props(content)["type"]?.text ?? "")
        if t.isEmpty { t = Self.defaultType(path, s) }
        return pageTypes(s).first { $0.type == t } ?? NotePageType(type: t, category: nil, instructions: "", actions: [], output: "note")
    }
}

// MARK: 随手记一条的处理（和网页 web/lib/agentRequest.ts 一致）

enum JotAction: String, CaseIterable, Identifiable {
    case page, merge, blog
    var id: String { rawValue }
    var label: String {
        switch self {
        case .page: return String(localized: "转成页面")
        case .merge: return String(localized: "并入…")
        case .blog: return String(localized: "写成博客")
        }
    }
    var hint: String {
        switch self {
        case .page: return String(localized: "整理成一篇独立页面（会议、人、项目、文档……），这里留下链接")
        case .merge: return String(localized: "并入一篇已有页面（助理先找到那篇，请你确认）")
        case .blog: return String(localized: "保留你的口吻扩写成一篇博客")
        }
    }
    var icon: String {
        switch self {
        case .page: return "doc.badge.plus"
        case .merge: return "arrow.triangle.merge"
        case .blog: return "text.quote"
        }
    }

    /// lang：英文账号用英文的说法（和网页的英文一致）；blogFolder：英文账号博客放哪（Blog，已有「博客」文件夹时用它）
    func prompt(_ text: String, lang: NoteLang = .zh, blogFolder: String = "Blog") -> String {
        let flat = Self.stripLinks(text)
        if lang == .en {
            let item = "\"\(flat.prefix(400))\""
            switch self {
            case .page:
                return "Turn this journal entry into its own page: \(item)\nPick a suitable page type and template based on the content (meeting, person, organization, project, document, blog, etc.). Fill in what you can be sure of, leave uncertain parts blank or mark them, and don't make anything up; create it with note_create. Then use note_edit to append \"→ [[new page]]\" to the end of this entry in the journal, without deleting the original text."
            case .merge:
                return "Merge this journal entry into an existing page: \(item)\nFirst use note_search to find the most relevant page (person, organization, project, document, etc.), then tell me which page you plan to merge it into, which section, and what it will look like, and wait for my confirmation. Once I confirm, write it in with note_edit (noting the date and source: today's journal), then append \"→ [[that page]]\" to the end of this entry in the journal, without deleting the original text."
            case .blog:
                return "Write this journal entry up as a blog post: \(item)\nKeep my voice and opinions; only expand and smooth it out, don't invent facts, and mark anything I need to fill in with \"(TODO: …)\". Create it with note_create in the \"\(blogFolder)\" folder with properties type: Blog and date: today; then append \"→ [[new page]]\" to the end of this entry in the journal."
            }
        }
        let item = "「\(flat.prefix(400))」"
        switch self {
        case .page:
            return "把手帐里这条记录转成一篇独立页面：\(item)\n按内容选合适的类型和模板（会议、人、组织、项目、文档、博客等），把能确定的信息整理进去，不确定的留空或标出来，不要编造；用 note_create 新建。然后用 note_edit 在手帐里这一条的末尾加上「→ [[新页面]]」，原文不删。"
        case .merge:
            return "把手帐里这条记录并入一篇已有页面：\(item)\n先用 note_search 找最相关的页面（人、组织、项目、文档等），告诉我打算并入哪篇、放在哪一节、写成什么样，等我确认。确认后用 note_edit 写进去（注明日期和来源：今天的手帐），再在手帐里这一条的末尾加上「→ [[那篇]]」，原文不删。"
        case .blog:
            return "把手帐里这条记录写成一篇博客：\(item)\n保留我的口吻和观点，只扩写和理顺，不要编造事实，需要我补充的地方用「（待补：…）」标出来。用 note_create 新建在「博客」文件夹，属性写 type: 博客、date: 今天；然后在手帐里这一条的末尾加上「→ [[新页面]]」。"
        }
    }

    /// 手帐条目末尾已经加过的「→ [[页面]]」不算原话
    static func stripLinks(_ text: String) -> String {
        text.replacingOccurrences(of: "\\s*→\\s*\\[\\[[^\\]]*\\]\\]", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }

    /// 挑了好几问当素材时发给助理的话：把挑中的几条都列出来，和用户看到的一致（每一条的问答由服务器附上）。和网页 jotPromptMany 一致
    func prompt(items: [(time: String?, text: String)], lang: NoteLang = .zh, blogFolder: String = "Blog") -> String {
        let n = items.count
        let list = items.map { "- \($0.time.map { $0 + " " } ?? "")\(Self.stripLinks($0.text).prefix(200))" }.joined(separator: "\n")
        if lang == .en {
            switch self {
            case .page:
                return "Turn these \(n) journal entries together into one page:\n\(list)\nPick a suitable page type and template based on the content (meeting, person, organization, project, document, blog, etc.). Fill in what you can be sure of, leave uncertain parts blank or mark them, and don't make anything up; create it with note_create, deciding the title after writing the content: it should sum up the core question or view of these entries together, not copy the wording of any one entry. Then use note_edit to append \"→ [[new page]]\" to the end of each of these entries in the journal, without deleting the original text."
            case .merge:
                return "Merge these \(n) journal entries together into an existing page:\n\(list)\nFirst use note_search to find the most relevant page (person, organization, project, document, etc.), then tell me which page you plan to merge them into, which section, and what it will look like, and wait for my confirmation. Once I confirm, write it in with note_edit (noting the date and source: today's journal), then append \"→ [[that page]]\" to the end of each of these entries in the journal, without deleting the original text."
            case .blog:
                return "Write these \(n) journal entries together as one blog post:\n\(list)\nKeep my voice and opinions; only expand and smooth it out, don't invent facts, and mark anything I need to fill in with \"(TODO: …)\". Create it with note_create in the \"\(blogFolder)\" folder with properties type: Blog and date: today, deciding the title after writing the content: it should sum up the core question or view of these entries together, not copy the wording of any one entry; then append \"→ [[new page]]\" to the end of each of these entries in the journal."
            }
        }
        switch self {
        case .page:
            return "把手帐里这 \(n) 条记录合起来转成一篇独立页面：\n\(list)\n按内容选合适的类型和模板（会议、人、组织、项目、文档、博客等），把能确定的信息整理进去，不确定的留空或标出来，不要编造；用 note_create 新建，标题等内容写完再定：概括这几条合起来的核心问题或观点，不要照搬其中某一条的原话。然后用 note_edit 在手帐里这几条的末尾都加上「→ [[新页面]]」，原文不删。"
        case .merge:
            return "把手帐里这 \(n) 条记录合起来并入一篇已有页面：\n\(list)\n先用 note_search 找最相关的页面（人、组织、项目、文档等），告诉我打算并入哪篇、放在哪一节、写成什么样，等我确认。确认后用 note_edit 写进去（注明日期和来源：今天的手帐），再在手帐里这几条的末尾都加上「→ [[那篇]]」，原文不删。"
        case .blog:
            return "把手帐里这 \(n) 条记录合起来写成一篇博客：\n\(list)\n保留我的口吻和观点，只扩写和理顺，不要编造事实，需要我补充的地方用「（待补：…）」标出来。用 note_create 新建在「博客」文件夹，属性写 type: 博客、date: 今天，标题等内容写完再定：概括这几条合起来的核心问题或观点，不要照搬其中某一条的原话；然后在手帐里这几条的末尾都加上「→ [[新页面]]」。"
        }
    }
}

/// 手帐里的随手记，逐条交给助理：转成页面 / 并入… / 写成博客（改动前会请你确认，原条目后面留下 → [[链接]]）
struct JotItemsSheet: View {
    let items: [String]
    var onAction: (JotAction, String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List { Group {
                Section {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        VStack(alignment: .leading, spacing: 8) {
                            Text(item).appFont(.body).foregroundStyle(Theme.ink)
                            HStack(spacing: 8) {
                                ForEach(JotAction.allCases) { a in
                                    Button { onAction(a, item) } label: {
                                        Label(a.label, systemImage: a.icon).appFont(.caption)
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                    }
                } footer: {
                    Text("交给助理去做：转成独立页面、并入已有页面或写成博客。改动前会请你确认，原条目后面留下 → [[链接]]。也可以在助理里点「整理今天」一次看全部建议。")
                }
            }.listRowBackground(Theme.surface)
            }.canvasBackground()
            .navigationTitle("处理随手记和随心聊")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } } }
        }
    }
}
