import SwiftUI

// 首页：对话式的今日手帐（和网页首页一致）。说的每句话都带上时间记进今天手帐的「随心聊」（客气话不记；「随手记」留给自己写），同时交给助理；
// 对话挂在今天的手帐上，默认接着当天最近的对话；左上角「新话题」另起一个、「手帐」打开今天的手帐，右上角「＋」新建页面；过了零点换到新一天。

struct HomeView: View {
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(NotesStore.self) private var notes
    @Environment(CloudSession.self) private var cloud
    @Environment(\.scenePhase) private var scenePhase
    @State private var note: MessageContext.NoteRef?
    /// 正在显示的对话（可能还没发过消息、不在对话列表里）
    @State private var convID = UUID()
    @State private var picked = false
    @State private var errorText: String?
    @State private var newPage = false

    private var settings: NoteTemplates.Settings { NoteTemplates.settings(store.settings) }

    var body: some View {
        NavigationStack {
            ChatView(conversationID: convID, host: ChatHost(
                title: title,
                welcomeText: "说的每句话都会带上时间记进今天的手帐（\(title)），问题和要办的事交给助理。",
                placeholder: "问点什么，或者记一笔…",
                onSend: send))
                .id(convID)
                .toolbar {
                    ToolbarItemGroup(placement: .topBarLeading) {
                        if store.conversation(convID)?.messages.isEmpty == false {
                            Button { newTopic() } label: { Image(systemName: "square.and.pencil") }
                                .accessibilityLabel("新话题")
                        }
                        if let note {
                            Button { openJournal(note.path) } label: { Image(systemName: "book.pages") }
                                .accessibilityLabel("打开今天的手帐")
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { newPage = true } label: { Image(systemName: "plus") }
                            .accessibilityLabel("新建页面")
                    }
                }
                .sheet(isPresented: $newPage) {
                    NewPageSheet(parent: nil, initialFolder: "", onDaily: openToday, onCreated: openJournal)
                }
                .safeAreaInset(edge: .top) {
                    if let errorText {
                        Text(errorText).appFont(.caption).foregroundStyle(.red).padding(.horizontal)
                    }
                }
        }
        .task { await refresh() }
        // 回到 App 时看看是不是过了零点
        .onChange(of: scenePhase) { if scenePhase == .active { Task { await refresh() } } }
        .onChange(of: store.conversations.count) { pickIfNeeded() }
    }

    private var title: String {
        note.map { NotePaths.baseName($0.path).replacingOccurrences(of: ".md", with: "") } ?? "今天"
    }

    /// 今天的手帐；换了一天就换新对话
    private func refresh() async {
        do {
            let n = try await notes.today(settings)
            errorText = nil
            if let old = note, old.id != n.id { newTopic() }
            note = n
            pickIfNeeded()
        } catch {
            errorText = "打不开今日手帐：\(error.localizedDescription)"
        }
    }

    /// 第一次打开：接着今天最近的对话
    private func pickIfNeeded() {
        guard !picked, let note else { return }
        if let c = store.conversations.filter({ ($0.subject?.id == note.id || $0.subject?.path == note.path) && $0.subject?.via != "note" }).max(by: { $0.updatedAt < $1.updatedAt }) {
            convID = c.id
            picked = true
        } else if !cloud.isActive || cloud.connection == .connected {
            picked = true
        }
    }

    private func newTopic() {
        picked = true
        convID = UUID()
    }

    /// 新建框里选了「今日手帐」
    private func openToday() {
        Task {
            guard let n = try? await notes.today(settings) else { return }
            note = n
            openJournal(n.path)
        }
    }

    private func openJournal(_ path: String) {
        notes.openPath = path
        store.selectedTab = .notes
    }

    private func send(_ text: String, _ attachments: [Attachment], _ effort: String?) {
        picked = true
        let s = settings
        let target = convID
        let cur = note
        // 消息先显示出来；记进手帐、拿今天的手帐在后台做，做完再发给助理
        ensureConversation(target, ref: cur)
        runner.send(text, attachments: attachments, effort: effort,
                    context: cur.map { MessageContext(note: $0, output: "answer", source: "home") }, in: target) {
            var ref = cur
            var moveTo: UUID?
            if NoteJournal.worthJotting(text) {
                do {
                    let r = try await notes.jot(text, s)
                    // 记到了另一篇：已经是新的一天，换成新对话
                    if let old = cur, old.id != r.id, (store.conversation(target)?.messages.count ?? 0) > 1 {
                        let next = UUID()
                        convID = next
                        ensureConversation(next, ref: r)
                        moveTo = next
                    }
                    ref = r
                    note = r
                } catch {
                    errorText = "没能记进手帐：\(error.localizedDescription)"
                }
            }
            if ref == nil { ref = try? await notes.today(s) }
            if let ref, let i = store.conversations.firstIndex(where: { $0.id == (moveTo ?? target) }), store.conversations[i].subject == nil {
                store.conversations[i].subject = ConversationSubject(id: ref.id, path: ref.path, via: "home")
            }
            return (ref.map { MessageContext(note: $0, output: "answer", source: "home") }, moveTo)
        }
    }

    private func ensureConversation(_ id: UUID, ref: MessageContext.NoteRef?) {
        guard store.conversation(id) == nil else { return }
        var c = Conversation()
        c.id = id
        c.subject = ref.map { ConversationSubject(id: $0.id, path: $0.path, via: "home") }
        store.conversations.append(c)
    }
}
