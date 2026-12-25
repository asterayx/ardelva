import SwiftUI

// 笔记的助理面板（和网页笔记页右侧的助理侧栏一致）：自动带上这篇笔记和选中的文字，
// 可以把这篇引用的附件一起交给助理，选择结果放哪（只回答 / 写进这篇 / 新建笔记）。
// 在这里开始的对话关联到这篇笔记，下次打开接着聊。
// 服务器读笔记最新内容、按页面类型给助理规矩、改笔记前请你确认。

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
    /// 手帐里一条的「转成页面 / 并入… / 写成博客」：先挑素材（默认是同一次对话的几问，可以叉掉，也可以加今天别的对话），点「开始」才发出
    var jot: JotAction? = nil
    /// 点 ✨ 时记下的位置（选中的文字或光标）：结果放「写到这里」时，回答就是要写在那里的内容
    var anchor: NoteAnchor? = nil
    /// 让笔记页接管本次请求，收起面板后仍能收到结果。
    var resumeConversation: UUID? = nil
    var beginEdit: ((UUID, UUID) -> Bool)? = nil
    var cancelEdit: (UUID) -> Void = { _ in }
    var consumePrompt: () -> Bool = { true }
    /// 嵌在笔记右侧（Mac / iPad 宽屏，和网页的助理侧栏一样）：自己画标题栏，点 × 调这个；nil = 弹出的面板
    var onClose: (() -> Void)? = nil
    var flushEdits: (@MainActor () async throws -> Void)? = nil
    @State private var preparing = false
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
    /// 正在挑素材（和网页 web/ui/JotMaterial.tsx 一致）；material 为 nil 时还在找这一条所在的对话
    @State private var staging = false
    @State private var material: [NotesStore.JotChat]?
    /// 挑中的首页那几句话（用户消息的 id）
    @State private var chatPicked: [String] = []
    /// 并入时选好的页面（今天已经写成的，条目后面的 → [[页面]]）；nil = 让助理去找
    @State private var mergeTarget: String?

    private var here: NoteAnchor? { useAnchor && output == "note" && beginEdit != nil ? anchor : nil }

    /// 关联对话用的 id：服务器的笔记 id（和网页同一个）；还没同步上去时用路径
    private var subjectId: String { notes.serverId(for: path) ?? path }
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
    /// 这个对话已经开始了（快捷指令收到输入框上方）。记成状态、不在 body 里读对话的消息：
    /// 回复生成中消息每来一小段都在变，读了整个面板连同标题栏都会跟着重画，看起来一闪一闪
    @State private var started = false
    /// 要删的对话（这一个，或这篇的全部）
    @State private var deleting: [UUID]?

    private var placeholder: String {
        if staging && material != nil { return String(localized: "可以补充要求（选填），或者直接点「开始」") }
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
        Group {
            if let onClose {
                // 笔记右侧的助理栏：自己的标题栏
                VStack(spacing: 0) {
                    HStack(spacing: 14) {
                        Image(systemName: "sparkles").foregroundStyle(Color.accentColor)
                        Text(title).appFont(.headline).foregroundStyle(Theme.ink).lineLimit(1)
                        Spacer(minLength: 4)
                        headerButtons(close: onClose)
                    }
                    .padding(.horizontal, 14)
                    .frame(height: 44)
                    Divider()
                    chat
                }
                .background(Theme.canvas)
            } else {
                NavigationStack {
                    chat.toolbar {
                        ToolbarItemGroup(placement: .topBarTrailing) { headerButtons(close: { dismiss() }) }
                    }
                }
            }
        }
        .confirmDeleteConversations($deleting) { ids in
            // 删了正在看的对话：换成新对话
            if ids.contains(convID) { convID = UUID() }
        }
        .onChange(of: convID) { old, id in cancelEdit(old); started = !(store.conversation(id)?.messages.isEmpty ?? true) }
        .onAppear {
            if let resumeConversation { convID = resumeConversation }
            if isFile { picked = [path] }
            let t = notes.pageType(of: path, content: text, NoteTemplates.settings(store.settings))
            pageType = t
            output = initialOutput ?? (isFile ? "answer" : anchor != nil ? "note" : t.output)
            if let p = initialPrompt, !sentInitial, jot != nil || consumePrompt() {
                sentInitial = true
                if jot != nil { stage(p) } else { send(p, [], nil) }
            }
        }
    }

    private var chat: some View {
        ChatView(conversationID: convID, host: ChatHost(
            title: title,
            welcomeText: "",
            placeholder: placeholder,
            accessory: AnyView(accessory),
            welcome: AnyView(welcome),
            onSend: send,
            embedded: onClose != nil,
            // 挑素材时输入框的发送按钮就是「开始」，卡片里不再另放一个，免得两个按钮分不清
            sendLabel: staging && material != nil ? String(localized: "开始") : nil,
            beforeSend: { _ in validateEdit() }))
        .id(convID)
    }

    /// 和网页一样：这篇的对话、新对话、关闭
    @ViewBuilder
    private func headerButtons(close: @escaping () -> Void) -> some View {
        NoteConversationsMenu(subjectId: subjectId, path: path, convID: $convID, started: started, deleting: $deleting)
        Button { convID = UUID() } label: { Image(systemName: "plus") }
            .accessibilityLabel("新对话")
        Button(action: close) { Image(systemName: "xmark") }
            .accessibilityLabel("关闭")
    }

    // MARK: 空白页（和网页一样：页面类型 + 这类页面的快捷指令）

    private var welcome: some View {
        VStack(spacing: 14) {
            Image(systemName: "sparkles").iconFont(.xxl, weight: .light).foregroundStyle(Theme.secondaryInk)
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
                                .padding(.horizontal, 14).padding(.vertical, 12)
                                .background(Theme.composer, in: RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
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
            if staging { materialView }
            if started, let actions = pageType?.actions, !actions.isEmpty {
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
            let showAnchor = anchor != nil && useAnchor && output == "note" && beginEdit != nil
            // 挑素材时：素材卡片已经说清楚用哪几问、结果放哪由这个动作自己决定，不再显示选中的文字和「结果放哪」
            let showSel = !staging && !selection.isEmpty && withSelection && here?.text != selection
            if showAnchor || showSel || !files.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        if showAnchor, let a = anchor {
                            chip(String(localized: "写到\(a.label)"), system: "text.insert") { useAnchor = false; cancelEdit(convID) }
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
            if !isFile && !staging { outputPicker.padding(.horizontal, 6) }
            if let errorText { Text(errorText).appFont(.caption).foregroundStyle(Theme.danger).padding(.horizontal, 6) }
        }
    }

    /// 结果放哪：回答 / 写到这里（写进这篇）/ 新建笔记
    private var outputPicker: some View {
        var opts: [(String, String)] = [("answer", String(localized: "回答")),
                                        ("note", anchor != nil && useAnchor ? String(localized: "写到这里") : String(localized: "写进这篇")),
                                        ("new_note", String(localized: "新建笔记"))]
        return HStack(spacing: 2) {
            ForEach(opts, id: \.0) { o in
                Button { output = o.0 } label: {
                    Text(o.1).appFont(.caption).lineLimit(1)
                        .padding(.horizontal, 10).padding(.vertical, 4)
                        .foregroundStyle(output == o.0 ? Theme.ink : Theme.secondaryInk)
                        .background(output == o.0 ? Theme.surface : .clear, in: Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(2)
        .background(Theme.composer, in: Capsule())
        .accessibilityLabel("结果放哪")
    }

    /// 带上的内容：点 × 不带
    /// 挑中的一问：时间 + 原话（最多两行），× 不用这一问
    private func materialRow(_ x: NotesStore.JotChat) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if let t = x.time { Text(t).monospacedDigit().foregroundStyle(Color.accentColor) }
            Text(x.text).foregroundStyle(Theme.ink).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            Button { chatPicked.removeAll { $0 == x.id } } label: {
                Image(systemName: "xmark").iconFont(.xxs, weight: .semibold)
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.secondaryInk)
            .accessibilityLabel(String(localized: "不用「\(Self.short(x.text))」"))
        }
        .appFont(.caption)
        .padding(.horizontal, 8).padding(.vertical, 5)
        .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
    }

    private func chip(_ label: String, system: String, remove: @escaping () -> Void) -> some View {
        HStack(spacing: 4) {
            Image(systemName: system)
            Text(label).lineLimit(1)
            Button(action: remove) { Image(systemName: "xmark").iconFont(.xxs, weight: .semibold) }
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

    // MARK: 挑素材（手帐里一条的「写成博客」等）

    /// 找到这一条所在的对话，默认带上同一次对话的几问；对不上首页说的话（手写的随手记）或找不到时直接发出
    private func stage(_ prompt: String) {
        staging = true
        Task {
            let items = (try? await notes.journalChats(noteId: subjectId)) ?? []
            guard staging else { return }
            let key = NoteJournal.jotKey(selection)
            guard let me = items.first(where: { $0.text == key }) ?? (key.count >= 12 ? items.first(where: { $0.text.hasPrefix(key) }) : nil) else {
                staging = false
                send(prompt, [], nil)
                return
            }
            material = items
            chatPicked = items.filter { $0.convId == me.convId }.map(\.id)
        }
    }

    /// 挑好了，发出去；extra 是在输入框里补充的话
    private func startStaged(_ extra: String = "", _ attachments: [Attachment] = [], _ effort: String? = nil, _ executionMode: String? = nil) {
        guard var prompt = initialPrompt else { return }
        // 挑了好几问：发出去的话里把这几条都列出来，不再只说点进来的那一条（和网页一致）
        let chosen = (material ?? []).filter { chatPicked.contains($0.id) }
        if let jot, chosen.count > 1 {
            let folder = NotePages.defaultFolder(templateContent: "---\ntype: 博客\n---\n", lang: notes.lang, exists: { notes.existsUnder($0) }) ?? "Blog"
            prompt = jot.prompt(items: chosen.map { (time: $0.time, text: $0.text) }, lang: notes.lang, blogFolder: folder)
        }
        if let t = mergeTarget {
            prompt += "\n" + String(localized: "用户已经选好并入「[[\(t)]]」，不用再找，直接说明放在哪一节、写成什么样。")
        }
        let more = extra.trimmingCharacters(in: .whitespacesAndNewlines)
        if !more.isEmpty { prompt += "\n\n" + more }
        let ids = chatPicked
        staging = false
        material = nil
        sendNow(prompt, attachments, effort, executionMode, chats: ids)
    }

    private struct ChatGroup: Identifiable {
        let id: String
        let title: String
        var items: [NotesStore.JotChat]
    }

    /// 按对话分组（保持手帐里的顺序）
    private static func groups(_ list: [NotesStore.JotChat]) -> [ChatGroup] {
        var out: [ChatGroup] = []
        for x in list {
            if let i = out.firstIndex(where: { $0.id == x.convId }) { out[i].items.append(x) }
            else { out.append(ChatGroup(id: x.convId, title: x.title.isEmpty ? String(localized: "新对话") : x.title, items: [x])) }
        }
        return out
    }

    /// 今天已经写成的页面（并入时可以直接选）
    private static func pages(_ items: [NotesStore.JotChat]) -> [String] {
        var seen = Set<String>()
        return items.flatMap(\.links).filter { seen.insert($0).inserted }
    }

    private static func itemLabel(_ x: NotesStore.JotChat, long: Bool = false) -> String {
        let t = x.text.count > (long ? 40 : 18) ? String(x.text.prefix(long ? 40 : 18)) + "…" : x.text
        return (x.time.map { "\($0) " } ?? "") + t
    }

    private var materialView: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "bubble.left.and.bubble.right").foregroundStyle(Color.accentColor)
                Text("\(jot?.label ?? "")：用哪几问当素材").appFont(.caption).foregroundStyle(Theme.ink)
                Spacer()
                Button { staging = false; material = nil } label: {
                    Image(systemName: "xmark").iconFont(.xs, weight: .semibold)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.secondaryInk)
                .accessibilityLabel("取消")
            }
            if let items = material {
                let chosen = items.filter { chatPicked.contains($0.id) }
                let rest = items.filter { !chatPicked.contains($0.id) }
                if chosen.isEmpty {
                    Text("没选素材：助理只看这一条记录").appFont(.caption).foregroundStyle(Theme.secondaryInk)
                }
                ForEach(Self.groups(chosen)) { g in
                    VStack(alignment: .leading, spacing: 4) {
                        Text("对话「\(g.title)」").appFont(.caption2).foregroundStyle(Theme.secondaryInk).lineLimit(1)
                        // 一问一行，竖着排（横着排要左右滑才看得全）
                        ForEach(g.items) { x in materialRow(x) }
                    }
                }
                if !rest.isEmpty {
                    Menu {
                        ForEach(Self.groups(rest)) { g in
                            Section("对话「\(g.title)」") {
                                ForEach(g.items) { x in
                                    Button(Self.itemLabel(x, long: true)) {
                                        // 按手帐里的顺序
                                        chatPicked = items.map(\.id).filter { $0 == x.id || chatPicked.contains($0) }
                                    }
                                }
                            }
                        }
                    } label: {
                        Label(String(localized: "加今天的其他问题（\(rest.count)）"), systemImage: "plus")
                            .appFont(.caption)
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .foregroundStyle(Theme.secondaryInk)
                            .overlay(Capsule().strokeBorder(Theme.secondaryInk.opacity(0.3), style: StrokeStyle(lineWidth: 0.5, dash: [3])))
                    }
                }
                let pages = jot == .merge ? Self.pages(items) : []
                if !pages.isEmpty {
                    Text("并入到（不选就让助理去找）").appFont(.caption2).foregroundStyle(Theme.secondaryInk)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(pages, id: \.self) { p in
                                let on = mergeTarget == p
                                Button { mergeTarget = on ? nil : p } label: {
                                    Label((p as NSString).lastPathComponent, systemImage: on ? "checkmark" : "doc.text")
                                        .lineLimit(1).appFont(.caption)
                                        .padding(.horizontal, 10).padding(.vertical, 5)
                                        .foregroundStyle(on ? Color.accentColor : Theme.secondaryInk)
                                        .background(on ? Color.accentColor.opacity(0.12) : .clear, in: Capsule())
                                        .overlay(Capsule().strokeBorder(Theme.secondaryInk.opacity(on ? 0 : 0.3), lineWidth: 0.5))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
                if !chosen.isEmpty {
                    Text("\(chosen.count) 问，来自 \(Set(chosen.map(\.convId)).count) 次对话")
                        .appFont(.caption2).foregroundStyle(Theme.secondaryInk)
                }
            } else {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text("正在找这一条所在的对话…").appFont(.caption).foregroundStyle(Theme.secondaryInk)
                }
            }
        }
        .padding(10)
        .background(Theme.composer, in: RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
        .padding(.horizontal, 6)
    }

    // MARK: 发送

    /// 输入框发出：正在挑素材时，这段话当作补充要求，和挑好的素材一起发出
    private func send(_ text: String, _ attachments: [Attachment], _ effort: String?, _ executionMode: String? = nil) {
        if staging && material != nil { startStaged(text, attachments, effort, executionMode) }
        else { sendNow(text, attachments, effort, executionMode, chats: nil) }
    }

    private func validateEdit() -> Bool {
        guard !preparing else { return false }
        guard let here else { return true }
        if here.text.utf16.count > 8000 || (!here.text.isEmpty && here.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
            errorText = String(localized: "请选择 1 至 8000 个非空白字符，较长的内容请分段修改")
            return false
        }
        if runner.isBusy(in: convID) {
            errorText = String(localized: "请等待上一次修改完成")
            return false
        }
        return true
    }

    private func sendNow(_ text: String, _ attachments: [Attachment], _ effort: String?, _ executionMode: String? = nil, chats: [String]?) {
        let here = self.here
        let blockDirectWrite = executionMode == "plan" || (executionMode == "confirm" && here != nil)
        let effectiveHere = blockDirectWrite ? nil : here
        let sel = here.map { $0.text.isEmpty ? nil : $0.text } ?? (withSelection && !selection.isEmpty ? selection : nil)
        let target = convID
        if effectiveHere != nil {
            guard validateEdit() else { return }
        } else {
            guard !preparing else { return }
        }
        preparing = true
        let chosen = files.filter { picked.contains($0.path) }
        Task {
            defer { preparing = false }
            let source: (id: String, files: [String], revisions: [String: Int])
            do {
                try await flushEdits?()
                source = try await notes.confirmedSources(path, attachments: chosen.map(\.path))
            } catch { errorText = error.localizedDescription; return }
            guard target == convID else { return }
            let ref = MessageContext.NoteRef(id: source.id, path: path)
            // P0-02: Plan 模式只读、Confirm 模式禁止未经确认的直接正文写回；仍保留选区文字供助理参考
            let effectiveOutput = isFile ? "answer" : (blockDirectWrite ? "answer" : (effectiveHere != nil ? "note" : output))
            var ctx = MessageContext(note: ref, selection: sel, output: effectiveOutput)
            ctx.revisions = source.revisions
            ctx.anchor = effectiveHere?.context
            // 服务器按 id 读笔记附件
            ctx.files = source.files.isEmpty ? nil : source.files
            ctx.chats = chats
            if store.conversation(target) == nil {
                var c = Conversation()
                c.id = target
                c.subject = ConversationSubject(id: ref.id, path: ref.path, via: "note")
                store.conversations.append(c)
            }
            let messageID = UUID()
            guard effectiveHere == nil || !runner.isBusy(in: target) else {
                errorText = String(localized: "请等待上一次修改完成")
                return
            }
            if effectiveHere != nil, beginEdit?(target, messageID) != true {
                errorText = String(localized: "请等待上一次修改完成")
                return
            }
            errorText = nil
            started = true
            runner.send(text, attachments: attachments, effort: effort, executionMode: executionMode, context: ctx, in: target, messageID: messageID)
        }
    }
}


/// 这篇笔记的其他对话（单独一个视图：回复生成中对话列表一直在变，只有这个按钮跟着重画，不连带整个面板和标题栏）
private struct NoteConversationsMenu: View {
    let subjectId: String
    let path: String
    @Binding var convID: UUID
    /// 当前这个对话已经开始了（有消息，可以删）
    let started: Bool
    @Binding var deleting: [UUID]?
    @Environment(AppStore.self) private var store

    var body: some View {
        // 这篇的全部对话（含当前这个）
        let all = store.conversations
            .filter { $0.subject?.id == subjectId || $0.subject?.path == path || ($0.id == convID && started) }
            .sorted { $0.updatedAt > $1.updatedAt }
        let others = all.filter { $0.id != convID }
        if !all.isEmpty {
            Menu {
                if !others.isEmpty {
                    Section("这篇的对话") {
                        ForEach(others.prefix(10)) { c in
                            Button(c.title) { convID = c.id }
                        }
                    }
                }
                // 从笔记里开的对话多半是一次性的：用完可以删掉
                Section {
                    if started {
                        Button("删除这个对话", systemImage: "trash", role: .destructive) { deleting = [convID] }
                    }
                    if all.count > 1 {
                        Button("删除这篇的全部对话", systemImage: "trash", role: .destructive) { deleting = all.map(\.id) }
                    }
                }
            } label: { Image(systemName: "clock.arrow.circlepath") }
            .accessibilityLabel("对话")
        }
    }
}
