import SwiftUI

// 笔记的助理面板（和网页笔记页右侧的助理侧栏一致）：自动带上这篇笔记和选中的文字，
// 可以把这篇引用的附件一起交给助理，选择结果放哪（只回答 / 写进这篇 / 新建笔记）。
// 在这里开始的对话关联到这篇笔记，下次打开接着聊。
// 云端模式由服务器读笔记最新内容、按页面类型给助理规矩、改笔记前请你确认；
// 本机模式把笔记和勾选的附件作为附件发给本机助理，只回答、不改笔记。

struct NoteAgentSheet: View {
    let path: String
    /// 打开时编辑器里选中的文字（没有为空）
    let selection: String
    /// 笔记当前内容（找引用的附件、判断页面类型）
    let text: String
    /// 打开后马上发出的话（随手记的「转成页面」等）
    var initialPrompt: String? = nil
    /// 结果放哪（nil = 按页面类型的默认）
    var initialOutput: String? = nil
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(NotesStore.self) private var notes
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss
    @State private var convID = UUID()
    @State private var withSelection = true
    @State private var output = "answer"
    @State private var picked: Set<String> = []
    @State private var errorText: String?
    @State private var pageType: NotePageType?
    @State private var sentInitial = false

    private var cloudMode: Bool { notes.cloudAPI != nil }
    /// 关联对话用的 id：云端是服务器的笔记 id（和网页同一个），本机用路径
    private var subjectId: String { (cloudMode ? notes.serverId(for: path) : nil) ?? path }
    private var name: String { NotePaths.baseName(path).replacingOccurrences(of: ".md", with: "") }
    private var isFile: Bool { !NotePaths.isMarkdown(path) }

    /// 这篇引用的、库里确实存在的附件
    private var files: [NotesStore.Item] {
        if isFile { return notes.items.filter { $0.path == path } }
        var seen: [NotesStore.Item] = []
        let re = try? NSRegularExpression(pattern: "!?\\[\\[([^\\]|#^]+)")
        let ns = text as NSString
        for m in re?.matches(in: text, range: NSRange(location: 0, length: ns.length)) ?? [] {
            let t = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespaces)
            if let f = notes.attachment(for: t), !seen.contains(f) { seen.append(f) }
        }
        return seen
    }

    var body: some View {
        NavigationStack {
            ChatView(conversationID: convID, host: ChatHost(
                title: "助理 · \(name)",
                welcomeTitle: isFile ? "关于这个文件" : "关于这篇",
                welcomeText: (cloudMode
                    ? "助理看得到这篇笔记\(selection.isEmpty ? "" : "和你选中的文字")，可以回答问题、写进这篇或存成新笔记（改动前会请你确认）。"
                    : "助理看得到这篇笔记\(selection.isEmpty ? "" : "和你选中的文字")，可以回答问题。（本机模式不会改动笔记）")
                    + (pageType?.type.isEmpty == false ? "\n这是一篇「\(pageType!.type)」，上面有这类页面的快捷指令。" : ""),
                placeholder: isFile ? "问这个文件…" : "问这篇笔记…",
                accessory: AnyView(accessory),
                onSend: send))
            .id(convID)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("完成") { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("新话题", systemImage: "square.and.pencil") { convID = UUID() }
                        let others = related.filter { $0.id != convID }
                        if !others.isEmpty {
                            Section("这篇的对话") {
                                ForEach(others.prefix(10)) { c in
                                    Button(c.title) { convID = c.id }
                                }
                            }
                        }
                    } label: { Image(systemName: "text.bubble") }
                    .accessibilityLabel("对话")
                }
            }
        }
        .onAppear {
            if let c = related.first { convID = c.id }
            if isFile { picked = [path] }
            let t = notes.pageType(of: path, content: text, NoteTemplates.settings(store.settings))
            pageType = t
            output = initialOutput ?? (cloudMode && !isFile ? t.output : "answer")
            if let p = initialPrompt, !sentInitial {
                sentInitial = true
                send(p, [], nil)
            }
        }
    }

    private var related: [Conversation] {
        store.conversations
            .filter { $0.subject?.id == subjectId || $0.subject?.path == path }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    // MARK: 输入框上方：选中的文字、附件、结果去向

    private var accessory: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(pageType?.actions ?? [], id: \.self) { a in
                    Button { send(a, [], nil) } label: {
                        Label(a, systemImage: "bolt").lineLimit(1).appFont(.caption)
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .foregroundStyle(Color.accentColor)
                            .overlay(Capsule().strokeBorder(Color.accentColor.opacity(0.35), lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .disabled(runner.isBusy(in: convID))
                }
                if !selection.isEmpty && withSelection {
                    chip("选中：\(Self.short(selection))", system: "text.cursor", on: true) { withSelection = false }
                }
                ForEach(files) { f in
                    chip(f.name, system: "paperclip", on: picked.contains(f.path)) {
                        if picked.contains(f.path) { picked.remove(f.path) } else { picked.insert(f.path) }
                    }
                }
                if cloudMode && !isFile {
                    Menu {
                        Picker("结果", selection: $output) {
                            Text("只回答").tag("answer")
                            Text("写进这篇").tag("note")
                            Text("新建笔记").tag("new_note")
                        }
                    } label: {
                        Label(output == "note" ? "写进这篇" : output == "new_note" ? "新建笔记" : "只回答", systemImage: "arrow.turn.down.right")
                            .appFont(.caption)
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(Theme.composer, in: Capsule())
                    }
                }
                if let errorText { Text(errorText).appFont(.caption).foregroundStyle(.red) }
            }
            .padding(.horizontal, 6)
        }
    }

    private func chip(_ label: String, system: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(label, systemImage: on ? system : "plus")
                .lineLimit(1)
                .appFont(.caption)
                .padding(.horizontal, 10).padding(.vertical, 5)
                .foregroundStyle(on ? Color.accentColor : Theme.secondaryInk)
                .background(on ? Color.accentColor.opacity(0.12) : Theme.composer, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    static func short(_ s: String) -> String {
        let t = s.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
        return t.count > 18 ? String(t.prefix(18)) + "…" : t
    }

    // MARK: 发送

    private func send(_ text: String, _ attachments: [Attachment], _ effort: String?) {
        let sel = withSelection && !selection.isEmpty ? selection : nil
        let target = convID
        let ref = MessageContext.NoteRef(id: subjectId, path: path)
        let chosen = files.filter { picked.contains($0.path) }
        Task {
            var atts = attachments
            var ctx = MessageContext(note: ref, selection: sel, output: cloudMode && !isFile ? output : "answer")
            if !cloudMode, let r = pageType?.rules, !r.isEmpty { ctx.localRules = r }
            if cloudMode {
                // 云端：服务器按 id 读笔记附件
                let ids = chosen.compactMap { notes.serverId(for: $0.path) }
                if ids.count < chosen.count { errorText = "有附件还没同步到云端，先不带上它" }
                ctx.files = ids.isEmpty ? nil : ids
            } else {
                // 本机：笔记本身和勾选的附件作为附件发送
                do {
                    if !isFile { atts.insert(try await AttachmentStore.importFile(notes.url(path)), at: 0) }
                    for f in chosen { atts.append(try await AttachmentStore.importFile(notes.url(f.path))) }
                } catch {
                    errorText = "读不了附件：\(error.localizedDescription)"
                }
            }
            if store.conversation(target) == nil {
                var c = Conversation()
                c.id = target
                c.subject = ConversationSubject(id: ref.id, path: ref.path)
                store.conversations.append(c)
            }
            runner.send(text, attachments: atts, effort: effort, context: ctx, in: target)
        }
    }
}
