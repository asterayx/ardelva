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
    /// 点 ✨ 时记下的位置（选中的文字或光标）：结果放「写到这里」时，回答就是要写在那里的内容
    var anchor: NoteAnchor? = nil
    /// 写到这里的回答出来了：交给笔记页显示改动（会先关掉这个面板）
    var onAnswer: ((String) -> Void)? = nil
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
    @State private var useAnchor = true
    /// 写到这里：等这次回答结束，取这条之后最后的回答
    @State private var pendingFrom: Int?

    private var here: NoteAnchor? { useAnchor && output == "note" && onAnswer != nil ? anchor : nil }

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
                    ? "助理看得到这篇笔记\(selection.isEmpty ? "" : "和你选中的文字")，可以回答问题、写到选中处或光标处、写进这篇或存成新笔记（写入前都会请你确认）。"
                    : "助理看得到这篇笔记\(selection.isEmpty ? "" : "和你选中的文字")，可以回答问题\(anchor == nil ? "" : "，也可以写到选中处或光标处（写入前请你确认）")。")
                    + (pageType?.type.isEmpty == false ? "\n这是一篇「\(pageType!.type)」，上面有这类页面的快捷指令。" : ""),
                placeholder: isFile ? "问这个文件…" : here.map { $0.text.isEmpty ? "要在这里写什么？" : "要怎么改这段？" } ?? "问这篇笔记…",
                accessory: AnyView(accessory),
                onSend: send))
            .id(convID)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("完成") { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("新话题", systemImage: "square.and.pencil") { convID = UUID(); PanelConversation.remember(nil, for: subjectId) }
                        let others = related.filter { $0.id != convID }
                        if !others.isEmpty {
                            Section("这篇的对话") {
                                ForEach(others.prefix(10)) { c in
                                    Button(c.title) { convID = c.id; PanelConversation.remember(c.id, for: subjectId) }
                                }
                            }
                        }
                    } label: { Image(systemName: "text.bubble") }
                    .accessibilityLabel("对话")
                }
            }
        }
        .onChange(of: runner.isBusy(in: convID)) { _, busy in if !busy { answerFinished() } }
        .onAppear {
            // 只接着在这篇的助理面板里最近聊过的对话；首页、对话页关联过来的对话（比如在首页聊的会关联到今天的日记）
            // 不自动接上，免得一打开看到的是别处的上下文。它们在右上角的对话列表里
            if let id = PanelConversation.recent(for: subjectId), related.contains(where: { $0.id == id && Date().timeIntervalSince($0.updatedAt) < PanelConversation.resumeWindow }) {
                convID = id
            }
            if isFile { picked = [path] }
            let t = notes.pageType(of: path, content: text, NoteTemplates.settings(store.settings))
            pageType = t
            output = initialOutput ?? (anchor != nil && !isFile ? "note" : cloudMode && !isFile ? t.output : "answer")
            if let p = initialPrompt, !sentInitial {
                sentInitial = true
                send(p, [], nil)
            }
        }
    }

    /// 写到这里的回答结束了：交给笔记页
    private func answerFinished() {
        guard let from = pendingFrom, !runner.isBusy(in: convID) else { return }
        pendingFrom = nil
        let msgs = store.conversation(convID)?.messages ?? []
        guard from < msgs.count,
              let last = msgs[from...].last(where: { $0.role == .assistant && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
              !last.isError else { return }
        onAnswer?(last.text)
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
                if let a = anchor, output == "note", onAnswer != nil {
                    chip("写到\(a.label)", system: "text.insert", on: useAnchor) { useAnchor.toggle() }
                }
                if !selection.isEmpty && withSelection && here?.text != selection {
                    chip("选中：\(Self.short(selection))", system: "text.cursor", on: true) { withSelection = false }
                }
                ForEach(files) { f in
                    chip(f.name, system: "paperclip", on: picked.contains(f.path)) {
                        if picked.contains(f.path) { picked.remove(f.path) } else { picked.insert(f.path) }
                    }
                }
                if !isFile && (cloudMode || anchor != nil) {
                    let noteLabel = anchor != nil && useAnchor ? "写到这里" : "写进这篇"
                    Menu {
                        Picker("结果", selection: $output) {
                            Text("只回答").tag("answer")
                            Text(noteLabel).tag("note")
                            if cloudMode { Text("新建笔记").tag("new_note") }
                        }
                    } label: {
                        Label(output == "note" ? noteLabel : output == "new_note" ? "新建笔记" : "只回答", systemImage: "arrow.turn.down.right")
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
        let here = self.here
        let sel = here.map { $0.text.isEmpty ? nil : $0.text } ?? (withSelection && !selection.isEmpty ? selection : nil)
        let target = convID
        PanelConversation.remember(target, for: subjectId)
        let ref = MessageContext.NoteRef(id: subjectId, path: path)
        let chosen = files.filter { picked.contains($0.path) }
        Task {
            var atts = attachments
            // 本机模式只能回答，写到这里时由这里写回笔记
            var ctx = MessageContext(note: ref, selection: sel, output: isFile ? "answer" : here != nil ? "note" : cloudMode ? output : "answer")
            ctx.anchor = here?.context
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
            if here != nil { pendingFrom = store.conversation(target)?.messages.count ?? 0 }
            runner.send(text, attachments: atts, effort: effort, context: ctx, in: target)
        }
    }
}

/// 每篇笔记上次在助理面板里用的对话（本机记住）：几个小时内再打开接着聊，否则开新对话
enum PanelConversation {
    static let resumeWindow: TimeInterval = 6 * 3600
    private static let key = "ardelva.noteAgentConv"

    static func recent(for subject: String) -> UUID? {
        (UserDefaults.standard.dictionary(forKey: key)?[subject] as? String).flatMap(UUID.init(uuidString:))
    }

    static func remember(_ id: UUID?, for subject: String) {
        var m = UserDefaults.standard.dictionary(forKey: key) as? [String: String] ?? [:]
        m[subject] = id?.uuidString
        if m.count > 200 { for k in m.keys.prefix(m.count - 200) { m[k] = nil } }
        UserDefaults.standard.set(m, forKey: key)
    }
}
