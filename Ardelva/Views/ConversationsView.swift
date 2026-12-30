import SwiftUI

// 「对话」（和网页一致）：全部对话按时间分组，可以搜索、按 全部 / 随心聊 / 笔记里 筛选；正在运行的带转圈，跑完没看的带未读点。
// 打开 App 直接进上次打开的对话（没有就进最近的随心聊，再没有就是新对话），左上角返回列表。
// 新对话和随心聊里说的每句话都带上时间记进今天手帐的「随心聊」（客气话不记），同时交给助理；在笔记助理面板里开始的对话照常发送。
// 云端模式多个对话可以同时运行；别的对话跑完时顶部弹出「“标题”已完成」（RunWatch，挂在 ContentView 上，哪个标签页都看得到）。

/// 在笔记的助理面板里开始的对话（其余都算随心聊）
private func inNote(_ c: Conversation?) -> Bool { c?.startedInNote ?? false }

extension Conversation {
    /// 在笔记的助理面板里开始的对话（其余都算随心聊）；iPad 侧栏也用它显示笔记图标
    var startedInNote: Bool {
        guard let s = subject else { return false }
        return s.via != "home"
    }
}

/// 共用同一份确认快照，云端拒绝时保留本机附件和对话。
struct ConfirmDeleteConversations: ViewModifier {
    @Binding var ids: [UUID]?
    var onDeleted: ([UUID]) -> Void = { _ in }
    @Environment(CloudSession.self) private var cloud
    private struct Plan {
        let ids: [UUID]
        let api: CloudAPI
        let links: [ConversationTaskLink]
    }
    private struct Interruption {
        let api: CloudAPI
        let batch: ConversationDeletionBatch
        let message: String
    }
    @State private var interruption: Interruption?
    @State private var plan: Plan?
    @State private var deleting = false

    func body(content: Content) -> some View {
        content.task(id: ids) {
            guard let selected = ids, !selected.isEmpty else { return }
            do {
                guard let api = cloud.api, cloud.isCurrent(api) else { throw CloudError.notConfigured }
                let tasks = try await api.request("GET", "/tasks", as: [ConversationTaskLink].self)
                guard !Task.isCancelled, cloud.isCurrent(api), ids == selected else { return }
                plan = Plan(ids: selected, api: api, links: tasks.filter { selected.contains($0.convId) })
            } catch {
                guard !Task.isCancelled else { return }
                ids = nil
                cloud.report(error.localizedDescription)
            }
        }
        .disabled(deleting)
        .confirmationDialog(title, isPresented: Binding(get: { plan != nil }, set: {
            if !$0 { plan = nil; ids = nil }
        }), titleVisibility: .visible, presenting: plan) { selection in
            if selection.links.contains(where: { $0.enabled }) {
                Button("删除并停用任务", role: .destructive) { remove(selection, pause: true) }
                Button("删除并保留任务运行", role: .destructive) { remove(selection, pause: false) }
            } else {
                Button("删除", role: .destructive) { remove(selection, pause: false) }
            }
        } message: { selection in
            if selection.links.isEmpty {
                Text("对话里的附件和生成的文件也会一起删除，无法恢复。")
            } else {
                let names = selection.links.map(\.title).joined(separator: "、")
                Text("对话及附件将永久删除。关联的定时任务将使用新的空对话：\(names)")
            }
        }
        .alert("删除中断", isPresented: Binding(get: { interruption != nil }, set: {
            if !$0 { interruption = nil }
        }), presenting: interruption) { failure in
            Button("核对并重试剩余对话") { review(failure) }
            Button("取消", role: .cancel) {}
        } message: { failure in
            let batch = failure.batch
            Text("已永久删除 \(batch.removed.count) 个对话，1 个待核对，另有 \(batch.untouched) 个尚未处理。\n\(failure.message)")
        }
    }

    private func review(_ failure: Interruption) {
        guard cloud.isCurrent(failure.api), let id = failure.batch.remaining.first else { return }
        deleting = true
        Task {
            defer { deleting = false }
            var batch = failure.batch
            do {
                let removed = try await cloud.verifyConversationRemoved(id, using: failure.api)
                guard cloud.isCurrent(failure.api) else { return }
                if removed {
                    batch.confirmed(id)
                    onDeleted([id])
                }
                // 重新读取关联任务，用户再次确认后才发出剩余请求。
                if !batch.remaining.isEmpty { ids = batch.remaining }
            } catch {
                guard cloud.isCurrent(failure.api) else { return }
                interruption = Interruption(api: failure.api, batch: batch, message: error.localizedDescription)
            }
        }
    }

    private func remove(_ selection: Plan, pause: Bool) {
        deleting = true
        Task {
            defer { deleting = false }
            var batch = ConversationDeletionBatch(ids: selection.ids)
            do {
                for id in selection.ids {
                    let link = selection.links.first { $0.convId == id }
                    try await cloud.deleteConfirmed(id, using: selection.api, linked: link, pause: pause)
                    batch.confirmed(id)
                }
            } catch {
                guard cloud.isCurrent(selection.api) else { return }
                interruption = Interruption(api: selection.api, batch: batch, message: error.localizedDescription)
            }
            if !batch.removed.isEmpty && cloud.isCurrent(selection.api) { onDeleted(batch.removed) }
        }
    }

    private var title: String {
        let n = ids?.count ?? 0
        return n > 1 ? String(localized: "删除这篇的全部 \(n) 个对话？") : String(localized: "删除这个对话？")
    }
}

extension View {
    func confirmDeleteConversations(_ ids: Binding<[UUID]?>, onDeleted: @escaping ([UUID]) -> Void = { _ in }) -> some View {
        modifier(ConfirmDeleteConversations(ids: ids, onDeleted: onDeleted))
    }
}

struct ConversationsView: View {
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(CloudSession.self) private var cloud
    @Environment(RunWatch.self) private var watch
    @State private var path: [UUID] = []
    /// 宽屏（iPad、Mac，左边有侧栏）打开的对话直接换掉导航栈最底下这一页（同 NotesHomeView.root）：
    /// 不经过对话列表、没有推入动画；侧栏的「全部对话」回到列表
    @State private var root: UUID?
    @Environment(\.horizontalSizeClass) private var hsize
    @State private var query = ""
    @AppStorage("conversationFilter") private var filter = "all"
    @AppStorage("lastConversation") private var last = ""
    /// 上次停在对话列表（而不是某个对话里）：再进来、重新打开 App 时还是列表
    @AppStorage(LastPlace.chatListKey) private var atList = false
    @State private var openedRecent = false
    /// 这一页正露在外面（手机上切到别的底部图标时还留着，但不算）
    @State private var visible = false
    @State private var deleting: [UUID]?

    private var sorted: [Conversation] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        return store.conversations
            .filter { filter == "all" || (filter == "note") == inNote($0) }
            .filter { c in
                q.isEmpty || "\(c.title) \(ConversationRow.preview(c) ?? "") \(c.subject?.path ?? "")".lowercased().contains(q)
            }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    private var groups: [(label: String, items: [Conversation])] {
        var out: [(label: String, items: [Conversation])] = []
        for c in sorted {
            let g = Self.groupOf(c.updatedAt)
            if out.last?.label == g { out[out.count - 1].items.append(c) } else { out.append((g, [c])) }
        }
        return out
    }

    var body: some View {
        NavigationStack(path: $path) {
            if let root {
                ConversationScreen(id: root, onNew: { open(UUID()) })
                    .id(root)
                    .onAppear { last = root.uuidString }
                    .navigationDestination(for: UUID.self) { id in
                        ConversationScreen(id: id, onNew: { open(UUID()) })
                    }
            } else {
                list
            }
        }
        // 进来时回到上次停的地方：上次在列表就留在列表；不然进上次打开的对话，没有就进最近的随心聊，再没有就是新对话
        // 用 onAppear（不用 task）：这一页露面之前就定下来，不先闪一下列表
        .onDisappear { visible = false }
        .onAppear {
            defer { visible = true }
            guard !openedRecent else { return }
            openedRecent = true
            guard path.isEmpty, root == nil, store.openConversationID == nil, !atList else { return }
            let pick = store.conversations.first { $0.id.uuidString == last }
                ?? store.conversations.filter { !inNote($0) }.max { $0.updatedAt < $1.updatedAt }
            open(pick?.id ?? UUID())
        }
        // 分享扩展、快捷指令、推送、完成提示、侧栏进来时直接打开对应对话
        .onChange(of: store.openConversationID, initial: true) {
            if let id = store.openConversationID {
                openedRecent = true
                store.openConversationID = nil
                open(id)
            }
        }
        // 记下是停在列表还是对话里（进来时自动打开对话之前不算）
        .onChange(of: path) { atList = path.isEmpty && root == nil }
        .onChange(of: root) { atList = path.isEmpty && root == nil }
        // iPad 侧栏的「全部对话…」：回到对话列表
        .onChange(of: store.showConversationList, initial: true) {
            if store.showConversationList {
                openedRecent = true
                root = nil
                path = []
                store.showConversationList = false
            }
        }
    }

    /// 宽屏换掉最底下一页；手机推进去
    private func open(_ id: UUID) {
        var t = Transaction()
        if hsize == .regular {
            t.disablesAnimations = true
            withTransaction(t) { root = id; path = [] }
        } else if path != [id] {
            t.disablesAnimations = !visible
            withTransaction(t) { path = [id] }
        }
    }

    private var list: some View {
            List { Group {
                Picker("筛选", selection: $filter) {
                    Text("全部").tag("all")
                    Text("随心聊").tag("home")
                    Text("笔记里").tag("note")
                    if cloud.api != nil { Text("回收站").tag("trash") }
                }
                .pickerStyle(.segmented)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 6, trailing: 16))
                if filter == "trash" {
                    ConversationTrashSection(query: query)
                } else {
                ForEach(groups, id: \.label) { g in
                    Section {
                        ForEach(g.items) { c in
                            NavigationLink(value: c.id) {
                                ConversationRow(conversation: c, running: runner.isBusy(in: c.id), unread: watch.unread.contains(c.id))
                            }
                            .listRowInsets(EdgeInsets(top: 10, leading: 20, bottom: 10, trailing: 16))
                            // Mac 上没有左滑：右键删除
                            .contextMenu {
                                PinButton(conversation: c.id)
                                Button("删除", systemImage: "trash", role: .destructive) { deleting = [c.id] }
                            }
                        }
                        .onDelete { offsets in
                            deleting = offsets.map { g.items[$0].id }
                        }
                    } header: {
                        Text(g.label).appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                    }
                }
                }
            }.listRowBackground(Theme.canvas)
            }
            .listStyle(.plain).canvasBackground()
            .confirmDeleteConversations($deleting)
            .phoneSearchable(text: $query, prompt: "搜标题、内容或笔记名", active: path.isEmpty)
            .overlay {
                if filter == "trash" {
                    EmptyView()
                } else if store.conversations.isEmpty {
                    ContentUnavailableView {
                        Label {
                            Text("还没有对话").appFont(.title3, .serif, weight: .semibold)
                        } icon: {
                            Image("ArdelvaSymbol").resizable().scaledToFit().frame(width: 64, height: 64)
                        }
                    } description: {
                        Text("点右上角开始，让 Ardelva 帮你做事")
                            .appFont(.subheadline)
                            .foregroundStyle(Theme.secondaryInk)
                    }
                } else if sorted.isEmpty {
                    ContentUnavailableView.search
                }
            }
            .navigationTitle(title)
            .refreshable { await cloud.syncConversations() }
            .toolbar {
                Button { open(UUID()) } label: { Image(systemName: "square.and.pencil") }
                    .accessibilityLabel("新对话")
            }
            .mainMenuButton(title: title)
            .navigationDestination(for: UUID.self) { id in
                ConversationScreen(id: id, onNew: { open(UUID()) })
                    .onAppear { last = id.uuidString }
            }
    }

    private var title: String {
        let n = store.conversations.filter { runner.isBusy(in: $0.id) }.count
        return n > 0 ? String(localized: "助理 · \(n) 个在运行") : String(localized: "助理")
    }

    static func groupOf(_ date: Date) -> String {
        let cal = Calendar.current
        if cal.isDateInToday(date) { return String(localized: "今天") }
        if cal.isDateInYesterday(date) { return String(localized: "昨天") }
        if let d = cal.dateComponents([.day], from: cal.startOfDay(for: date), to: cal.startOfDay(for: .now)).day, d < 7 { return String(localized: "最近 7 天") }
        if cal.isDate(date, equalTo: .now, toGranularity: .year) { return date.formatted(.dateTime.month(.wide)) }
        return date.formatted(.dateTime.year())
    }
}

/// 对话的回收站（云端）：笔记助理栏里多天没动过的对话自动放进来（服务器 NOTE_CHAT_RETENTION_DAYS），内容都在。
/// 可以恢复（回到对话列表）或彻底删除；在对话里再说话也会自动恢复
private struct ConversationTrashSection: View {
    let query: String
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @State private var list: [CloudConversationSummary]?
    @State private var days = 0
    @State private var errorText: String?
    @State private var deleting: [UUID]?

    private var shown: [CloudConversationSummary] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        return (list ?? []).filter { c in
            q.isEmpty || "\(c.title) \(c.preview ?? "") \(c.subject?.path ?? "")".lowercased().contains(q)
        }
    }

    var body: some View {
        Section {
            if days > 0 {
                Text("笔记助理栏里 \(days) 天没动过的对话会自动放到这里，内容都还在。点「恢复」回到对话列表，打开后再说话也会自动恢复。")
                    .appFont(.footnote)
                    .foregroundStyle(Theme.secondaryInk)
                    .listRowSeparator(.hidden)
            }
            if let errorText {
                Text(errorText).appFont(.footnote).foregroundStyle(Theme.danger)
            }
            if list != nil && shown.isEmpty {
                Group {
                    if query.isEmpty { Text("回收站是空的") } else { Text("没有找到") }
                }
                .appFont(.subheadline)
                .foregroundStyle(Theme.tertiaryInk)
            }
            ForEach(shown, id: \.id) { c in
                VStack(alignment: .leading, spacing: 4) {
                    Text(c.title.isEmpty ? String(localized: "新对话") : c.title)
                        .appFont(.body, weight: .medium)
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                    if let s = c.subject {
                        Label(NotePaths.baseName(s.path).replacingOccurrences(of: ".md", with: ""), systemImage: "doc.text")
                            .appFont(.caption)
                            .foregroundStyle(Theme.tertiaryInk)
                            .lineLimit(1)
                    }
                    HStack(spacing: 16) {
                        Button("恢复", systemImage: "arrow.uturn.backward") { restore(c) }
                        Button("彻底删除", systemImage: "trash", role: .destructive) { deleting = [c.id] }
                            .foregroundStyle(Theme.danger)
                    }
                    .buttonStyle(.borderless)
                    .appFont(.subheadline)
                    .padding(.top, 2)
                }
                .padding(.vertical, 4)
                .contextMenu {
                    Button("恢复", systemImage: "arrow.uturn.backward") { restore(c) }
                    Button("彻底删除", systemImage: "trash", role: .destructive) { deleting = [c.id] }
                }
            }
        }
        .task(id: store.conversations.count) { await load() }
        .confirmDeleteConversations($deleting) { removed in
            list?.removeAll { removed.contains($0.id) }
        }
    }

    private func load() async {
        guard let api = cloud.api else { return }
        do {
            let r = try await api.request("GET", "/conversations?trashed=1", as: CloudTrashedConversations.self)
            list = r.conversations
            days = r.days
            errorText = nil
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func restore(_ c: CloudConversationSummary) {
        act(c) { api in
            try await api.perform("PATCH", "/conversations/" + c.id.uuidString, body: CloudConversationPatch(trashed: false))
            // 回到对话列表：服务器会发 conversation 事件；这里再同步一次，断线时也能马上看到
            await cloud.syncConversations()
        }
    }

    private func act(_ c: CloudConversationSummary, _ fn: @escaping (CloudAPI) async throws -> Void) {
        guard let api = cloud.api else { return }
        Task {
            do {
                try await fn(api)
                list?.removeAll { $0.id == c.id }
            } catch {
                errorText = error.localizedDescription
            }
        }
    }
}

private struct ConversationRow: View {
    let conversation: Conversation
    var running = false
    var unread = false

    /// 最后一条有文字的消息（云端模式下未打开过的对话可能没有）
    static func preview(_ c: Conversation) -> String? {
        // 和服务器的预览一样：只取开头一段，去掉 Markdown 标记
        c.messages.last { !$0.isNote && !$0.text.isEmpty && $0.role != .tool }
            .map { NotePages.excerpt(String($0.text.prefix(240)), 80) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if running {
                    ProgressView().controlSize(.mini).accessibilityLabel("正在运行")
                } else if unread {
                    Circle().fill(Color.accentColor).frame(width: 8, height: 8).accessibilityLabel("有新回复")
                }
                Text(conversation.title)
                    .appFont(.body, weight: .medium)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 8)
                // 标题再长也不把日期挤掉
                Text(Self.shortDate(conversation.updatedAt))
                    .appFont(.caption)
                    .foregroundStyle(Theme.tertiaryInk)
                    .fixedSize()
                    .layoutPriority(1)
            }
            HStack(spacing: 6) {
                if inNote(conversation), let s = conversation.subject {
                    Label(NotePaths.baseName(s.path).replacingOccurrences(of: ".md", with: ""), systemImage: s.kind == "table" ? "tablecells" : "doc.text")
                        .labelStyle(.titleAndIcon)
                        .appFont(.caption)
                        .foregroundStyle(Theme.secondaryInk)
                        .lineLimit(1)
                        .fixedSize()
                }
                if let preview = Self.preview(conversation) {
                    Text(preview)
                        .appFont(.subheadline)
                        .foregroundStyle(Theme.secondaryInk)
                        .lineLimit(1)
                }
            }
        }
    }

    static func shortDate(_ date: Date) -> String { date.listShortText }
}

extension Date {
    /// 列表右边的短日期（对话列表、文档列表）：今天显示时间，昨天显示「昨天」，今年显示月日，更早显示年月日
    var listShortText: String {
        let cal = Calendar.current
        if cal.isDateInToday(self) { return formatted(.dateTime.hour().minute()) }
        if cal.isDateInYesterday(self) { return String(localized: "昨天") }
        if cal.isDate(self, equalTo: .now, toGranularity: .year) { return formatted(.dateTime.month().day()) }
        return formatted(.dateTime.year().month().day())
    }
}

/// 一个对话：随心聊（新对话、从这里开始的对话）记进今日手帐；笔记里开始的对话照常发送
private struct ConversationScreen: View {
    let id: UUID
    var onNew: () -> Void
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(NotesStore.self) private var notes
    @Environment(RunWatch.self) private var watch
    @Environment(\.scenePhase) private var scenePhase
    @Environment(CloudSession.self) private var cloud
    @Environment(\.horizontalSizeClass) private var hsize
    @State private var note: MessageContext.NoteRef?
    @State private var errorText: String?
    @State private var deleting: [UUID]?
    @State private var showLinks = false

    /// 手机上标题栏只留「新对话」和「更多」，其余的收进菜单，把位置让给标题
    private var compact: Bool { hsize == .compact }

    private var settings: NoteTemplates.Settings { NoteTemplates.settings(store.settings) }
    private var conversation: Conversation? { store.conversation(id) }

    var body: some View {
        ChatView(conversationID: id, host: inNote(conversation) ? nil : ChatHost(
            title: conversation?.title ?? String(localized: "新对话"),
            welcomeText: String(localized: "对话会记入\(String(localized: "今日手帐"))的「随心聊」。"),
            placeholder: String(localized: "问点什么，或者记一笔…"),
            onSend: send, shareInMenu: compact))
            .id(id)
            .sheet(isPresented: $showLinks) { ShareLinksSheet(kind: "chat", source: id.uuidString) }
            .toolbar {
                if !compact, !inNote(conversation), let note {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { openJournal(note.path) } label: { Image(systemName: "book.pages") }
                            .accessibilityLabel("打开今天的手帐")
                    }
                }
                if conversation?.messages.isEmpty == false {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(action: onNew) { Image(systemName: "square.and.pencil") }
                            .accessibilityLabel("新对话")
                    }
                }
                if conversation != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            if compact {
                                if !inNote(conversation), let note {
                                    Button("打开今天的手帐", systemImage: "book.pages") { openJournal(note.path) }
                                }
                                if cloud.api != nil, !inNote(conversation) {
                                    Button("链接分享", systemImage: "square.and.arrow.up") { showLinks = true }
                                }
                            }
                            PinButton(conversation: id)
                            Button("删除这个对话", systemImage: "trash", role: .destructive) { deleting = [id] }
                        } label: { Image(systemName: "ellipsis.circle") }
                        .accessibilityLabel("更多")
                    }
                }
            }
            .confirmDeleteConversations($deleting) { _ in onNew() }
            .safeAreaInset(edge: .top) {
                if let errorText {
                    Text(errorText).appFont(.caption).foregroundStyle(Theme.danger).padding(.horizontal)
                }
            }
            .task { await refresh() }
            .onChange(of: scenePhase) { if scenePhase == .active { Task { await refresh() } } }
            .onAppear { watch.markRead(id) }
            .onChange(of: runner.isBusy(in: id)) { watch.markRead(id) }
    }

    private func refresh() async {
        guard !inNote(conversation) else { return }
        if let n = try? await notes.today(settings) { note = n; errorText = nil }
    }

    private func openJournal(_ path: String) {
        notes.openPath = path
        store.selectedTab = .notes
    }

    private func send(_ text: String, _ attachments: [Attachment], _ effort: String?, _ executionMode: String? = nil) {
        let s = settings
        let cur = note
        // 消息先显示出来；记进手帐、拿今天的手帐在后台做，做完再发给助理
        if store.conversation(id) == nil {
            var c = Conversation()
            c.id = id
            c.subject = cur.map { ConversationSubject(id: $0.id, path: $0.path, via: "home") }
            store.conversations.append(c)
        }
        let target = id
        runner.send(text, attachments: attachments, effort: effort, executionMode: executionMode,
                    context: cur.map { MessageContext(note: $0, output: "answer", source: "home") }, in: target) {
            var ref = cur
            if NoteJournal.worthJotting(text) {
                do {
                    ref = try await notes.jot(text, s)
                    note = ref
                } catch {
                    errorText = String(localized: "没能记进手帐：\(error.localizedDescription)")
                }
            }
            if ref == nil { ref = try? await notes.today(s) }
            if let ref, let i = store.conversations.firstIndex(where: { $0.id == target }), store.conversations[i].subject == nil {
                store.conversations[i].subject = ConversationSubject(id: ref.id, path: ref.path, via: "home")
            }
            return (ref.map { MessageContext(note: $0, output: "answer", source: "home") }, nil)
        }
    }
}

// MARK: - 运行完成提示

/// 别的对话跑完了：记为未读，顶部弹出「“标题”已完成」，点一下打开。正在看的对话跑完不提示
@MainActor @Observable
final class RunWatch {
    struct Notice: Identifiable, Equatable { let id: UUID; let title: String; let error: Bool }
    private(set) var unread: Set<UUID> = []
    private(set) var notice: Notice?
    @ObservationIgnored private var previous: Set<UUID> = []

    func update(_ busy: Set<UUID>, store: AppStore) {
        for id in previous.subtracting(busy) where id != store.visibleConversationID {
            guard let c = store.conversation(id) else { continue }
            unread.insert(id)
            let n = Notice(id: id, title: c.title, error: c.messages.last?.isError == true || c.messages.last?.noteKind == "error")
            notice = n
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(6))
                if self?.notice == n { self?.notice = nil }
            }
        }
        previous = busy
    }

    func markRead(_ id: UUID) {
        unread.remove(id)
        if notice?.id == id { notice = nil }
    }

    func dismiss() { notice = nil }
}

struct RunNoticeBanner: View {
    @Environment(RunWatch.self) private var watch
    @Environment(AppStore.self) private var store

    var body: some View {
        if let n = watch.notice {
            HStack(spacing: 10) {
                Image(systemName: n.error ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(n.error ? Theme.danger : Color.accentColor)
                VStack(alignment: .leading, spacing: 1) {
                    Text(n.error ? String(localized: "“\(n.title)”出错了") : String(localized: "“\(n.title)”已完成")).appFont(.subheadline, weight: .semibold).lineLimit(1)
                    Text("点一下查看").appFont(.caption).foregroundStyle(Theme.secondaryInk)
                }
                Spacer(minLength: 0)
                Button { watch.dismiss() } label: { Image(systemName: "xmark").appFont(.caption, weight: .semibold) }
                    .foregroundStyle(Theme.tertiaryInk)
                    .accessibilityLabel("关闭")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Theme.Radius.xl))
            .shadow(color: .black.opacity(0.12), radius: 10, y: 3)
            .padding(.horizontal, 16)
            .contentShape(Rectangle())
            .onTapGesture {
                watch.markRead(n.id)
                store.selectedTab = .chats
                store.openConversationID = n.id
            }
            .transition(.move(edge: .top).combined(with: .opacity))
        }
    }
}

/// 云端动作失败的提示（加载、停止、删除、导入……）：和完成提示同一个位置、同一个样子，6 秒后自己消失
struct CloudFailureBanner: View {
    @Environment(CloudSession.self) private var cloud

    var body: some View {
        if let f = cloud.failure {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Theme.danger)
                Text(f.message).appFont(.subheadline).lineLimit(3)
                Spacer(minLength: 0)
                Button { cloud.dismissFailure() } label: { Image(systemName: "xmark").appFont(.caption, weight: .semibold) }
                    .foregroundStyle(Theme.tertiaryInk)
                    .accessibilityLabel("关闭")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Theme.Radius.xl))
            .shadow(color: .black.opacity(0.12), radius: 10, y: 3)
            .padding(.horizontal, 16)
            .transition(.move(edge: .top).combined(with: .opacity))
            .task(id: f.id) {
                try? await Task.sleep(for: .seconds(6))
                if cloud.failure?.id == f.id { cloud.dismissFailure() }
            }
        }
    }
}
