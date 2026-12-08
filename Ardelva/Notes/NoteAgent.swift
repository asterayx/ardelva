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
    private var isFile: Bool { !NotePaths.isMarkdown(path) }

    private var typeLabel: String? {
        guard let t = pageType?.type, !t.isEmpty else { return nil }
        return NotePageType.typeName(t, AppLanguage.current == .en ? .en : .zh)
    }
    private var categoryLabel: String? {
        guard let c = pageType?.category, !c.isEmpty else { return nil }
        return AppLanguage.current == .en ? NotePageType.categoryNamesEn[c] ?? c : c
    }
    /// 和网页一样：「博客助理」，没有类型就是「助理」
    private var title: String {
        guard let t = typeLabel else { return String(localized: "助理") }
        return String(localized: "\(t)助理")
    }
    private var hasMessages: Bool { !(store.conversation(convID)?.messages.isEmpty ?? true) }

    private var placeholder: String {
        if isFile { return String(localized: "问这个文件…") }
        if let h = here {
            return h.text.isEmpty ? String(localized: "要在这里写什么？例如：续写一段、插入预算表、把刚才的方案写进来")
                                  : String(localized: "要怎么改这段？例如：改成正式语气、变成表格")
        }
        if withSelection && !selection.isEmpty { return String(localized: "针对选中的文字提问或下指令") }
        return String(localized: "问问关于这篇的…")
    }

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
                title: title,
                welcomeText: "",
                placeholder: placeholder,
                accessory: AnyView(accessory),
                welcome: AnyView(welcome),
                onSend: send))
            .id(convID)
            .toolbar {
                // 和网页一样：这篇的对话、新对话、关闭
                ToolbarItemGroup(placement: .topBarTrailing) {
                    let others = related.filter { $0.id != convID }
                    if !others.isEmpty {
                        Menu {
                            Section("这篇的对话") {
                                ForEach(others.prefix(10)) { c in
                                    Button(c.title) { convID = c.id }
                                }
                            }
                        } label: { Image(systemName: "clock.arrow.circlepath") }
                        .accessibilityLabel("对话")
                    }
                    Button { convID = UUID() } label: { Image(systemName: "plus") }
                        .accessibilityLabel("新对话")
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                        .accessibilityLabel("关闭")
                }
            }
        }
        .onChange(of: runner.isBusy(in: convID)) { _, busy in if !busy { answerFinished() } }
        .onAppear {
            // 每次打开都是新对话（上下文就是这篇）；以前的对话在右上角的对话列表里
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

    // MARK: 空白页（和网页一样：页面类型 + 这类页面的快捷指令）

    private var welcome: some View {
        VStack(spacing: 14) {
            Image(systemName: "sparkles").font(.system(size: 22, weight: .light)).foregroundStyle(Theme.secondaryInk)
            if let t = typeLabel {
                Text(categoryLabel.map { "\(t) · \($0)" } ?? t)
                    .appFont(.caption)
                    .foregroundStyle(Theme.secondaryInk)
                    .padding(.horizontal, 10).padding(.vertical, 4)
                    .background(Theme.composer, in: Capsule())
            }
            let actions = pageType?.actions ?? []
            if actions.isEmpty {
                Text(isFile ? String(localized: "问这个文件…") : String(localized: "问问关于这篇的…")).appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
            } else {
                VStack(spacing: 8) {
                    ForEach(actions, id: \.self) { a in
                        Button { send(a, [], nil) } label: {
                            Text(a)
                                .appFont(.subheadline)
                                .foregroundStyle(Theme.ink)
                                .multilineTextAlignment(.leading)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 14).padding(.vertical, 11)
                                .background(Theme.composer, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 40)
        .padding(.horizontal, 12)
    }

    // MARK: 输入框上方：快捷指令（对话开始后）、带上的内容、结果去向

    private var accessory: some View {
        VStack(alignment: .leading, spacing: 8) {
            if hasMessages, let actions = pageType?.actions, !actions.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(actions, id: \.self) { a in
                            Button { send(a, [], nil) } label: {
                                Text(a).lineLimit(1).appFont(.caption)
                                    .padding(.horizontal, 10).padding(.vertical, 5)
                                    .foregroundStyle(Theme.ink)
                                    .overlay(Capsule().strokeBorder(Theme.secondaryInk.opacity(0.3), lineWidth: 0.5))
                            }
                            .buttonStyle(.plain)
                            .disabled(runner.isBusy(in: convID))
                        }
                    }
                    .padding(.horizontal, 6)
                }
            }
            let showAnchor = anchor != nil && useAnchor && output == "note" && onAnswer != nil
            let showSel = !selection.isEmpty && withSelection && here?.text != selection
            if showAnchor || showSel || !files.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        if showAnchor, let a = anchor {
                            chip(String(localized: "写到\(a.label)"), system: "text.insert") { useAnchor = false }
                        }
                        if showSel {
                            chip(String(localized: "选中的「\(Self.short(selection))」"), system: "text.cursor") { withSelection = false }
                        }
                        ForEach(files) { f in
                            if picked.contains(f.path) {
                                chip(f.name, system: "paperclip") { picked.remove(f.path) }
                            } else {
                                Button { picked.insert(f.path) } label: {
                                    Label(f.name, systemImage: "paperclip").lineLimit(1).appFont(.caption)
                                        .padding(.horizontal, 10).padding(.vertical, 5)
                                        .foregroundStyle(Theme.secondaryInk)
                                        .overlay(Capsule().strokeBorder(Theme.secondaryInk.opacity(0.3), style: StrokeStyle(lineWidth: 0.5, dash: [3])))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(.horizontal, 6)
                }
            }
            if !isFile && (cloudMode || anchor != nil) { outputPicker.padding(.horizontal, 6) }
            if let errorText { Text(errorText).appFont(.caption).foregroundStyle(.red).padding(.horizontal, 6) }
        }
    }

    /// 结果放哪：回答 / 写到这里（写进这篇）/ 新建笔记
    private var outputPicker: some View {
        var opts: [(String, String)] = [("answer", String(localized: "回答")),
                                        ("note", anchor != nil && useAnchor ? String(localized: "写到这里") : String(localized: "写进这篇"))]
        if cloudMode { opts.append(("new_note", String(localized: "新建笔记"))) }
        return HStack(spacing: 2) {
            ForEach(opts, id: \.0) { o in
                Button { output = o.0 } label: {
                    Text(o.1).appFont(.caption).lineLimit(1)
                        .padding(.horizontal, 10).padding(.vertical, 4)
                        .foregroundStyle(output == o.0 ? Theme.ink : Theme.secondaryInk)
                        .background(output == o.0 ? Color(.systemBackground) : .clear, in: Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(2)
        .background(Theme.composer, in: Capsule())
        .accessibilityLabel("结果放哪")
    }

    /// 带上的内容：点 × 不带
    private func chip(_ label: String, system: String, remove: @escaping () -> Void) -> some View {
        HStack(spacing: 4) {
            Image(systemName: system)
            Text(label).lineLimit(1)
            Button(action: remove) { Image(systemName: "xmark").font(.system(size: 9, weight: .semibold)) }
                .buttonStyle(.plain)
                .accessibilityLabel("不带")
        }
        .appFont(.caption)
        .padding(.horizontal, 10).padding(.vertical, 5)
        .foregroundStyle(Color.accentColor)
        .background(Color.accentColor.opacity(0.12), in: Capsule())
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
        let ref = MessageContext.NoteRef(id: subjectId, path: path)
        let chosen = files.filter { picked.contains($0.path) }
        Task {
            var atts = attachments
            // 本机模式只能回答，写到这里时由这里写回笔记
            var ctx = MessageContext(note: ref, selection: sel, output: isFile ? "answer" : here != nil ? "note" : cloudMode ? output : "answer")
            ctx.anchor = here?.context
            if !cloudMode, let r = pageType?.rules(NoteLang(store.settings)), !r.isEmpty { ctx.localRules = r }
            if cloudMode {
                // 云端：服务器按 id 读笔记附件
                let ids = chosen.compactMap { notes.serverId(for: $0.path) }
                if ids.count < chosen.count { errorText = String(localized: "有附件还没同步到云端，先不带上它") }
                ctx.files = ids.isEmpty ? nil : ids
            } else {
                // 本机：笔记本身和勾选的附件作为附件发送
                do {
                    if !isFile { atts.insert(try await AttachmentStore.importFile(notes.url(path)), at: 0) }
                    for f in chosen { atts.append(try await AttachmentStore.importFile(notes.url(f.path))) }
                } catch {
                    errorText = String(localized: "读不了附件：\(error.localizedDescription)")
                }
            }
            if store.conversation(target) == nil {
                var c = Conversation()
                c.id = target
                c.subject = ConversationSubject(id: ref.id, path: ref.path, via: "note")
                store.conversations.append(c)
            }
            if here != nil { pendingFrom = store.conversation(target)?.messages.count ?? 0 }
            runner.send(text, attachments: atts, effort: effort, context: ctx, in: target)
        }
    }
}

