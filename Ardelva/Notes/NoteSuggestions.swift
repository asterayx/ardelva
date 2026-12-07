import SwiftUI

// 页面修改建议按页面显示（设计见 docs/memory-cache.md「页面上的建议」，接口见 server/MEMORY_API.md）：
// 记忆从对话里提取出关于人、组织、项目的事实，建议写进知识库某一页的某一节。不在对话里打断，打开那一页时显示。
//
// 网页在编辑器里就地插入（CodeMirror 的块装饰）。iPhone 的编辑器是 TextKit 1 + 自定义的隐藏 / 嵌入排版（NoteEditor.swift），
// 在正文里插入不属于文字的块会和光标、撤销、隐藏标记的排版互相干扰，所以这里用更稳的做法：
// 页面顶上一条可以展开的「记忆建议」栏，每条一张卡片（差异 + 接受 / 修改 / 忽略），点「定位」滚到那一节并闪一下。
//
// - 云端模式：建议在服务器上（GET /api/notes/:id/suggestions），接受后服务器写进页面，再同步笔记
// - 有账号的本机模式：服务器上的建议只能看、忽略（接受要改服务器上的页面，本机模式不同步笔记，切回云端模式再接受）；
//   本机提取、还没发出去的建议显示为「待同步」，可以丢弃
// - 没有账号：没有页面修改建议

/// 本机提取、排队等着发给服务器的页面修改建议（mirror_ops 里 op = "page" 的一项）
struct QueuedPageEdit: Identifiable, Hashable {
    var id: String
    var page: String
    var anchor: String
    var action: String
    var text: String
    var from: String?
    var newPageTitle: String?
}

/// WebSocket note_suggestions_changed：受影响的笔记、各页面现在的条数、要新建页面的建议条数
struct CloudNoteSuggestionsEvent: Decodable {
    var noteIds: [String]?
    var counts: [String: Int]?
    var newPages: Int?
}

/// GET /api/notes/suggestions
struct CloudSuggestionSummary: Decodable {
    var counts: [String: Int]?
    var newPages: [CloudPendingOp]?
}

/// GET /api/notes/:id/suggestions
struct CloudNoteSuggestions: Decodable {
    var noteId: String
    var path: String?
    var rev: Int?
    var suggestions: [CloudPendingOp]?
}

@MainActor @Observable
final class NoteSuggestionStore {
    static let shared = NoteSuggestionStore()

    @ObservationIgnored weak var cloud: CloudSession?
    @ObservationIgnored weak var notes: NotesStore?
    @ObservationIgnored weak var memory: MemoryManager?

    /// 服务器笔记 id → 待确认的建议条数（笔记列表的小圆点）
    private(set) var counts: [String: Int] = [:]
    /// 要新建页面的建议（知识库首页的「建议新建页面」）
    private(set) var newPages: [PendingOp] = []
    /// 收到 note_suggestions_changed 时加一（打开着的页面据此重新拉）
    private(set) var version = 0
    @ObservationIgnored private var refreshing = false

    func attach(cloud: CloudSession, notes: NotesStore, memory: MemoryManager) {
        self.cloud = cloud
        self.notes = notes
        self.memory = memory
    }

    /// 有账号（云端模式，或本机模式但登录了服务器）
    var api: CloudAPI? { cloud?.api }
    /// 能不能接受：只有云端模式（接受是服务器改页面，再同步回手机）
    var canAccept: Bool { cloud?.isActive == true }

    func refresh() async {
        guard let api, !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        guard let r = try? await api.request("GET", "/notes/suggestions", as: CloudSuggestionSummary.self, timeout: 30) else { return }
        counts = r.counts ?? [:]
        newPages = (r.newPages ?? []).map(\.local)
    }

    /// WebSocket note_suggestions_changed（或本机排队的建议发出去了）
    func changed(noteIds: [String], counts: [String: Int]?) {
        if let counts { self.counts = counts }
        version += 1
        Task { await refresh() }
    }

    /// 这一页上服务器的建议；页面没同步过（没有服务器 id）时为空
    func suggestions(forPath path: String) async throws -> [PendingOp] {
        guard let api, let id = notes?.serverId(for: path) else { return [] }
        let r = try await api.request("GET", "/notes/\(CloudAPI.segment(id))/suggestions", as: CloudNoteSuggestions.self, timeout: 30)
        return (r.suggestions ?? []).map(\.local)
    }

    /// 本机排队、还没发出去的建议里指向这一页的
    func queued(forPath path: String) -> [QueuedPageEdit] {
        guard let memory else { return [] }
        return memory.queuedPages.filter { q in
            memory.localPath(forPageRef: q.page, newPageTitle: q.newPageTitle).map { NotePaths.key($0) == NotePaths.key(path) } ?? false
        }
    }

    /// 笔记列表的小圆点
    func count(forPath path: String) -> Int {
        let server = notes?.serverId(for: path).flatMap { counts[$0] ?? counts[$0.uppercased()] } ?? 0
        return server + queued(forPath: path).count
    }

    /// 接受：先把本机的修改同步上去，服务器写进页面，再同步回来（编辑器没有未保存的修改时自动重新载入）
    func approve(_ p: PendingOp) async throws {
        guard let api, canAccept else { return }
        await notes?.sync()
        try await api.perform("POST", "/memory/pending/\(CloudAPI.segment(p.id))/approve", timeout: 120)
        await notes?.sync()
        changed(noteIds: [], counts: nil)
    }

    func reject(_ p: PendingOp) async throws {
        guard let api else { return }
        try await api.perform("POST", "/memory/pending/\(CloudAPI.segment(p.id))/reject", timeout: 60)
        changed(noteIds: [], counts: nil)
    }
}

// MARK: - 页面上的「记忆建议」栏

/// 笔记页顶上的记忆建议：折叠时一行「n 条记忆建议」，展开后每条一张卡片
struct NoteSuggestionsBar: View {
    let path: String
    /// 当前编辑器里的内容（判断小节在不在、定位）
    let text: String
    /// 接受前先保存编辑器里的内容
    let save: () -> Void
    /// 滚到这一节并闪一下（「标题」或「^块ID」）
    let locate: (String) -> Void
    @Environment(MemoryManager.self) private var memory
    @State private var server: [PendingOp] = []
    @State private var expanded = false
    @State private var editing: PendingOp?
    @State private var busy: String?
    @State private var errorText: String?
    private var store: NoteSuggestionStore { NoteSuggestionStore.shared }

    private var queued: [QueuedPageEdit] { store.queued(forPath: path) }
    private var total: Int { server.count + queued.count }

    var body: some View {
        // 没有建议时也放一个零高度的占位，好让 .task 照常运行（拉建议）
        VStack(spacing: 0) {
            if total == 0 {
                Color.clear.frame(height: 0)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "lightbulb").foregroundStyle(Color.accentColor)
                            Text("\(total) 条记忆建议").appFont(.subheadline, weight: .medium).foregroundStyle(Theme.ink)
                            if !queued.isEmpty {
                                Text("\(queued.count) 条待同步").appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                            }
                            Spacer(minLength: 0)
                            Image(systemName: expanded ? "chevron.up" : "chevron.down").appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                        }
                        .padding(.horizontal, 16).padding(.vertical, 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if expanded {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 10) {
                                ForEach(server, id: \.id) { p in serverCard(p) }
                                ForEach(queued) { q in queuedCard(q) }
                                if let errorText {
                                    Label(errorText, systemImage: "exclamationmark.triangle").appFont(.footnote).foregroundStyle(.orange)
                                }
                            }
                            .padding(.horizontal, 16).padding(.bottom, 10)
                        }
                        .frame(maxHeight: 360)
                    }
                }
                .background(.bar)
            }
        }
        .task(id: "\(path)|\(store.version)") { await load() }
        .sheet(item: $editing, onDismiss: { Task { await load() } }) { p in
            NavigationStack { PageSuggestionEditView(p: p) }
        }
    }

    private func load() async {
        guard store.api != nil else { server = []; return }
        do { server = try await store.suggestions(forPath: path) } catch { /* 离线：保留上次的 */ }
    }

    /// 这条建议要改的小节在当前内容里找不到（小节已经不在、刚改了标题）
    private func anchorGone(_ anchor: String) -> Bool {
        let a = anchor.trimmingCharacters(in: .whitespaces)
        guard !a.isEmpty else { return false }
        return SectionHash.sectionText(text, anchor: a) == nil
    }

    private func whereText(action: String?, anchor: String) -> String {
        let a = anchor.hasPrefix("^") ? String(anchor.dropFirst()) : anchor
        if action == "replace" { return a.isEmpty ? String(localized: "改写页面") : String(localized: "改写「\(a)」这一节") }
        return a.isEmpty ? String(localized: "追加到页面末尾") : String(localized: "追加到「\(a)」")
    }

    @ViewBuilder private func serverCard(_ p: PendingOp) -> some View {
        let anchor = p.page?.anchor ?? ""
        let gone = p.preview?.anchorMissing == true || anchorGone(anchor)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(whereText(action: p.page?.action, anchor: anchor)).appFont(.callout, weight: .medium)
                Spacer(minLength: 0)
                if !gone && !anchor.isEmpty {
                    Button { locate(anchor) } label: { Label("定位", systemImage: "scope") }
                        .appFont(.caption).buttonStyle(.borderless)
                }
            }
            if gone && !anchor.isEmpty {
                Text("这一页已经没有「\(anchor)」这一节了，接受后会在页面末尾新建这一节。").appFont(.caption).foregroundStyle(Theme.secondaryInk)
            }
            if let r = p.page?.reason, !r.isEmpty { Text(r).appFont(.caption).foregroundStyle(Theme.secondaryInk) }
            if let pv = p.preview, pv.before != nil || pv.after != nil {
                PageDiffLines(before: pv.before ?? "", after: pv.after ?? "")
            } else {
                Text(p.page?.text ?? "").appFont(.callout)
            }
            if let from = p.page?.from, !from.isEmpty {
                Text("来自对话「\(from)」").appFont(.caption).foregroundStyle(Theme.tertiaryInk)
            }
            if let e = p.preview?.error, !e.isEmpty {
                Label(e, systemImage: "exclamationmark.triangle").appFont(.footnote).foregroundStyle(.orange)
            }
            HStack {
                if store.canAccept {
                    Button("接受") { run(p.id) { save(); try await store.approve(p) } }
                        .buttonStyle(.borderedProminent)
                        .disabled(p.preview?.error != nil)
                    Button("修改") { editing = p }
                        .buttonStyle(.bordered)
                }
                Button("忽略", role: .destructive) { run(p.id) { try await store.reject(p) } }
                    .buttonStyle(.bordered)
                if busy == p.id { ProgressView().controlSize(.small) }
            }
            .controlSize(.small)
            .disabled(busy != nil)
            if !store.canAccept {
                Text("本机模式下只能查看和忽略；切换到云端模式后可以接受。").appFont(.caption2).foregroundStyle(Theme.tertiaryInk)
            }
        }
        .padding(10)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
    }

    @ViewBuilder private func queuedCard(_ q: QueuedPageEdit) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(whereText(action: q.action, anchor: q.anchor)).appFont(.callout, weight: .medium)
                Text("待同步")
                    .appFont(.caption2)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Color.secondary.opacity(0.15), in: Capsule())
                Spacer(minLength: 0)
                if !q.anchor.isEmpty && !anchorGone(q.anchor) {
                    Button { locate(q.anchor) } label: { Label("定位", systemImage: "scope") }
                        .appFont(.caption).buttonStyle(.borderless)
                }
            }
            Text(q.text).appFont(.callout).foregroundStyle(Theme.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
                .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 8))
            if let from = q.from, !from.isEmpty {
                Text("来自对话「\(from)」").appFont(.caption).foregroundStyle(Theme.tertiaryInk)
            }
            Text("联网后发给服务器，之后可以接受或忽略。").appFont(.caption2).foregroundStyle(Theme.tertiaryInk)
            Button("丢弃", role: .destructive) { Task { await memory.discardQueuedPage(q.id) } }
                .buttonStyle(.bordered).controlSize(.small)
        }
        .padding(10)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
    }

    private func run(_ id: String, _ f: @escaping () async throws -> Void) {
        busy = id
        errorText = nil
        Task {
            do { try await f() } catch { errorText = error.localizedDescription }
            busy = nil
            await load()
        }
    }
}

// MARK: - 知识库首页的「建议新建页面」

/// 记忆建议新建的页面（知识库里还没有对应的页面）：在笔记列表最上面，点「新建」由服务器按类型模板建好并写进去
struct NewPageSuggestionsSection: View {
    let onOpen: (String) -> Void
    @Environment(NotesStore.self) private var notes
    @State private var busy: String?
    @State private var errorText: String?
    private var store: NoteSuggestionStore { NoteSuggestionStore.shared }

    var body: some View {
        if !store.newPages.isEmpty {
            Section {
                ForEach(store.newPages, id: \.id) { p in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Image(systemName: "doc.badge.plus").foregroundStyle(Color.accentColor)
                            Text(verbatim: p.page?.newPage?.title ?? p.page?.page ?? "").appFont(.body, weight: .medium)
                            if let t = p.page?.newPage?.type, !t.isEmpty {
                                Text(verbatim: t).appFont(.caption2)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(Color.accentColor.opacity(0.12), in: Capsule())
                            }
                        }
                        Text(p.page?.text ?? "").appFont(.footnote).foregroundStyle(Theme.secondaryInk).lineLimit(4)
                        if let from = p.page?.from, !from.isEmpty {
                            Text("来自对话「\(from)」").appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                        }
                        HStack {
                            if store.canAccept {
                                Button("新建") { create(p) }.buttonStyle(.borderedProminent)
                            }
                            Button("忽略", role: .destructive) { act(p.id) { try await store.reject(p) } }.buttonStyle(.bordered)
                            if busy == p.id { ProgressView().controlSize(.small) }
                        }
                        .controlSize(.small)
                        .disabled(busy != nil)
                    }
                    .padding(.vertical, 2)
                }
                if let errorText { Text(errorText).appFont(.footnote).foregroundStyle(.orange) }
            } header: {
                Text("建议新建页面")
            }
        }
    }

    private func create(_ p: PendingOp) {
        act(p.id) {
            try await store.approve(p)
            let title = (p.page?.newPage?.title ?? p.page?.page ?? "").lowercased()
            if let hit = notes.markdownPaths.first(where: { NotePaths.baseName($0).lowercased() == title }) { onOpen(hit) }
        }
    }

    private func act(_ id: String, _ f: @escaping () async throws -> Void) {
        busy = id
        errorText = nil
        Task {
            do { try await f() } catch { errorText = error.localizedDescription }
            busy = nil
        }
    }
}
