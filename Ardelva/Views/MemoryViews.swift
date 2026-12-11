import SwiftUI

// MARK: - 记忆首页

/// 记忆页。三个页签：「关于你」（个人记忆，可以增、改、删）、「工作知识」（知识库的热缓存，只读）、
/// 「语音纠错」（会议转写用的纠错表）。
/// 数据都在服务器上（MemoryManager 转发）。见 docs/memory-cache.md
struct MemoryView: View {
    @Environment(MemoryManager.self) private var memory
    @State private var filter = ""
    @State private var editing: MemoryItem?
    @State private var creating = false
    @State private var tab: MemoryTab = .personal
    @State private var confirmRebuild = false

    enum MemoryTab: Hashable { case personal, knowledge, speech }


    private func matches(_ m: MemoryItem) -> Bool {
        filter.isEmpty || m.content.localizedCaseInsensitiveContains(filter) || m.category.contains(filter)
            || (m.source?.path ?? "").localizedCaseInsensitiveContains(filter)
    }

    private var personal: [MemoryItem] { memory.personalMemories }
    private var core: [MemoryItem] { personal.filter(\.core) }

    /// 非核心的个人记忆，按类别分组（类别顺序同 MemoryItem.categories，不认识的类别排在后面）
    private var otherGroups: [(category: String, items: [MemoryItem])] {
        var map: [String: [MemoryItem]] = [:]
        for m in personal where !m.core && matches(m) { map[m.category, default: []].append(m) }
        let known = MemoryItem.categories
        let extra = map.keys.filter { !known.contains($0) }.sorted()
        return (known + extra).compactMap { c in map[c].map { (category: c, items: $0) } }
    }

    /// 工作知识按来源页面分组
    private var knowledgeGroups: [(path: String, items: [MemoryItem])] {
        var map: [String: [MemoryItem]] = [:]
        for m in memory.knowledgeMemories where matches(m) { map[m.source?.path ?? "", default: []].append(m) }
        return map.keys.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            .map { (path: $0, items: map[$0] ?? []) }
    }

    var body: some View {
        List {
            Section {
                Picker("记忆类型", selection: $tab) {
                    Text("关于你").tag(MemoryTab.personal)
                    Text("工作知识").tag(MemoryTab.knowledge)
                    Text("语音纠错").tag(MemoryTab.speech)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())

            if memory.status != nil || memory.lastError != nil {
                Section {
                    if let s = memory.status { Label(s, systemImage: "hourglass") }
                    if let e = memory.lastError { Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
                }
            }

            if tab == .personal { migrationSection }

            if !memory.pending.isEmpty {
                Section {
                    ForEach(memory.pending) { p in
                        if p.isPage {
                            PagePendingRow(p: p)
                        } else {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(memory.describe(p)).appFont(.callout)
                                HStack {
                                    Button("保留") { Task { await memory.approve(p) } }
                                        .buttonStyle(.borderedProminent)
                                    Button("忽略", role: .destructive) { Task { await memory.reject(p) } }
                                        .buttonStyle(.bordered)
                                }
                                .controlSize(.small)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                } header: {
                    Text("等待确认（\(memory.pending.count)）").appFont(.footnote)
                }
            }

            Section {
                NavigationLink { MemoryLogView() } label: { Text("修改记录") }
                NavigationLink { RecallTestView() } label: { Text("检索测试") }
                NavigationLink { MemorySettingsView() } label: { Text("记忆设置") }
            }

            switch tab {
            case .personal: personalSections
            case .knowledge: knowledgeSections
            case .speech: SpeechFixesSection()
            }
        }
        .searchable(text: $filter, prompt: "筛选记忆")
        .navigationTitle("记忆")
        .toolbar {
            if tab == .personal {
                Button { creating = true } label: { Image(systemName: "plus") }
                    .accessibilityLabel("添加记忆")
            }
        }
        .sheet(item: $editing) { m in NavigationStack { MemoryEditView(original: m) } }
        .sheet(isPresented: $creating) { NavigationStack { MemoryEditView(original: nil) } }
        .confirmationDialog("清空工作知识，从知识库重新提炼？", isPresented: $confirmRebuild, titleVisibility: .visible) {
            Button("重建工作知识") { memory.rebuildKnowledge() }
        }
        .refreshable { await memory.refreshFromCloud() }
        .task { await memory.refreshFromCloud() }
        // 迁移进行中：服务端只在完成时广播 memory_changed，这里定时刷新进度
        .task(id: memory.migration?.state == "running") {
            while memory.migration?.state == "running", !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                await memory.refreshFromCloud()
            }
        }
    }

    // MARK: 关于你

    @ViewBuilder private var personalSections: some View {
        Section {
            if core.isEmpty { Text("还没有核心资料").foregroundStyle(.secondary) }
            ForEach(core.filter { matches($0) }) { row($0) }
        } header: {
            Text("核心资料（\(core.count)）").appFont(.footnote)
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                Text("每次对话都会带上。其余记忆只在和问题相关时才会被检索出来。").appFont(.footnote)
                if let c = memory.coreChars, c > 1500 {
                    Text("核心资料共 \(c) 字，超过了约 1500 字，建议精简。").appFont(.footnote).foregroundStyle(.orange)
                }
            }
        }

        ForEach(otherGroups, id: \.category) { g in
            Section {
                ForEach(g.items) { row($0) }
            } header: {
                Text(verbatim: "\(NSLocalizedString(g.category, comment: "")) · \(g.items.count)").appFont(.footnote)
            }
        }
    }

    private func row(_ m: MemoryItem) -> some View {
        Button { editing = m } label: {
            VStack(alignment: .leading, spacing: 3) {
                Text(m.content).foregroundStyle(.primary)
                Text(verbatim: meta(m)).appFont(.caption).foregroundStyle(.secondary)
            }
        }
        .swipeActions {
            Button("删除", role: .destructive) { Task { _ = await memory.delete(m.id) } }
            Button(m.core ? LocalizedStringKey("取消核心") : LocalizedStringKey("设为核心")) { Task { _ = await memory.update(m.id, core: !m.core) } }
                .tint(.indigo)
        }
    }

    private func meta(_ m: MemoryItem) -> String {
        var s = "\(NSLocalizedString(m.category, comment: "")) · \(m.updated.formatted(date: .abbreviated, time: .omitted))"
        if let e = m.expires {
            s += " · " + String(localized: "到期 \(e.formatted(date: .abbreviated, time: .omitted))")
        }
        return s
    }

    /// 旧记忆迁移：还没做过时提示，进行中显示进度（云端）
    @ViewBuilder private var migrationSection: some View {
        if let mig = memory.migration {
            if mig.state == "running" {
                Section {
                    VStack(alignment: .leading, spacing: 6) {
                        Label("正在整理旧记忆…", systemImage: "sparkles")
                        if let t = mig.total, t > 0 {
                            ProgressView(value: Double(min(mig.done ?? 0, t)), total: Double(t))
                            Text(verbatim: "\(mig.done ?? 0)/\(t)").appFont(.caption).foregroundStyle(.secondary)
                        } else {
                            ProgressView()
                        }
                    }
                    .padding(.vertical, 2)
                }
            } else if (mig.state ?? "none") == "none" && !personal.isEmpty {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Label("整理旧记忆", systemImage: "sparkles").appFont(.headline)
                        Text("以前存成记忆的人、组织、项目的事实，会整理成页面修改建议，确认后写进知识库；其余的继续作为关于你的记忆保留，不会丢。")
                            .appFont(.footnote).foregroundStyle(.secondary)
                        Button("开始整理") { memory.migrateMemories() }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                    }
                    .padding(.vertical, 2)
                }
            }
        }
    }

    // MARK: 工作知识

    @ViewBuilder private var knowledgeSections: some View {
        Section {
            LabeledContent("条数", value: "\(memory.knowledgeStats?.items ?? memory.knowledgeMemories.count)/\(memory.knowledgeStats?.max ?? 300)")
            if let n = memory.knowledgeStats?.stale, n > 0 {
                LabeledContent("更新中", value: "\(n)")
            }
            if let n = memory.knowledgeStats?.queued, n > 0 {
                LabeledContent("等待重新提炼的页面", value: "\(n)")
            }
            Button("重建工作知识") { confirmRebuild = true }
                .disabled(memory.knowledgeStats?.available?.value == false)
        } header: {
            Text("工作知识").appFont(.footnote)
        } footer: {
            Text("从知识库里人、组织、项目的页面提炼出的常用事实，只读。要修改，请编辑来源页面；页面一改，相关条目会自动更新。").appFont(.footnote)
        }

        if knowledgeGroups.isEmpty {
            Section { Text("还没有工作知识").foregroundStyle(.secondary) }
        }
        ForEach(knowledgeGroups, id: \.path) { g in
            Section {
                ForEach(g.items) { knowledgeRow($0) }
            } header: {
                Text(verbatim: g.path.isEmpty ? "—" : g.path).appFont(.footnote)
            }
        }
    }

    private func knowledgeRow(_ m: MemoryItem) -> some View {
        Button {
            if let p = m.source?.path, !p.isEmpty { CloudPush.shared.openNote(p) }
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(m.content).foregroundStyle(m.stale == true ? HierarchicalShapeStyle.secondary : HierarchicalShapeStyle.primary)
                    Spacer(minLength: 4)
                    if m.stale == true {
                        Text("更新中")
                            .appFont(.caption2)
                            .foregroundStyle(.orange)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Color.orange.opacity(0.12), in: Capsule())
                    }
                }
                Text(verbatim: knowledgeMeta(m)).appFont(.caption).foregroundStyle(.secondary)
            }
        }
    }

    /// [[页面#小节]] · v12 · 类型
    private func knowledgeMeta(_ m: MemoryItem) -> String {
        var parts: [String] = []
        if let s = m.source {
            parts.append(s.rev.map { "\(s.link) · v\($0)" } ?? s.link)
        }
        if !m.category.isEmpty { parts.append(NSLocalizedString(m.category, comment: "")) }
        return parts.joined(separator: " · ")
    }
}

// MARK: - 页面修改建议

extension PendingOp {
    /// 目标：页面名#小节
    var pageTarget: String {
        let name = MemorySource.pageName(preview?.path ?? page?.page ?? "")
        let anchor = preview?.anchor ?? page?.anchor ?? ""
        return anchor.isEmpty ? name : "\(name)#\(anchor)"
    }
}

/// 待确认列表里的一条页面修改建议：目标页面和小节、差异、修改 / 写进页面 / 忽略
struct PagePendingRow: View {
    let p: PendingOp
    @Environment(MemoryManager.self) private var memory
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @State private var editing = false

    /// 目标页面在本机的路径（同步过才有）：「在页面上查看」打开它，建议显示在页面顶上
    private var localPath: String? {
        (p.noteId ?? p.preview?.noteId).flatMap { notes.localPath(serverId: $0) }
    }

    private var error: String? {
        guard let e = p.preview?.error, !e.isEmpty else { return nil }
        return e
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: p.preview?.newPage == true ? "doc.badge.plus" : "doc.text")
                    .foregroundStyle(.secondary)
                Text(verbatim: p.pageTarget).bold().appFont(.callout).lineLimit(2)
                if p.preview?.newPage == true {
                    Text("新页面")
                        .appFont(.caption2)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(Color.accentColor.opacity(0.12), in: Capsule())
                }
            }
            HStack {
                Text(p.page?.action == "replace" ? LocalizedStringKey("改写这一节") : LocalizedStringKey("追加到这一节"))
                    .appFont(.caption).foregroundStyle(.secondary)
                if p.preview?.anchorMissing == true {
                    Text("小节已不在").appFont(.caption2).foregroundStyle(.orange)
                }
                Spacer(minLength: 0)
                if let localPath {
                    Button("在页面上查看") {
                        notes.openPath = localPath
                        store.selectedTab = .notes
                    }
                    .appFont(.caption).buttonStyle(.borderless)
                }
            }
            if let r = p.page?.reason, !r.isEmpty {
                Text(r).appFont(.caption).foregroundStyle(.secondary)
            }
            if let pv = p.preview, pv.before != nil || pv.after != nil {
                PageDiffLines(before: pv.before ?? "", after: pv.after ?? "")
            } else {
                Text(p.page?.text ?? p.op.content ?? memory.describe(p)).appFont(.callout)
            }
            if let from = p.page?.from, !from.isEmpty {
                Text("来自对话「\(from)」").appFont(.caption).foregroundStyle(.secondary)
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle").appFont(.footnote).foregroundStyle(.orange)
            }
            HStack {
                Button("写进页面") { Task { await memory.approve(p) } }
                    .buttonStyle(.borderedProminent)
                    .disabled(error != nil)
                Button("修改") { editing = true }
                    .buttonStyle(.bordered)
                Button("忽略", role: .destructive) { Task { await memory.reject(p) } }
                    .buttonStyle(.bordered)
            }
            .controlSize(.small)
        }
        .padding(.vertical, 2)
        .sheet(isPresented: $editing) { NavigationStack { PageSuggestionEditView(p: p) } }
    }
}

/// 按行比较一节修改前后的样子：新增绿色，删掉红色，没变的折叠
struct PageDiffLines: View {
    let before: String
    let after: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(LineDiff.compact(before, after)) { c in
                switch c {
                case .skip(_, let n):
                    Text("⋯ \(n) 行没变").font(.caption).foregroundStyle(Theme.tertiaryInk)
                        .padding(.horizontal, 8).padding(.vertical, 2)
                case .line(let l):
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(verbatim: l.kind == .add ? "+" : l.kind == .del ? "−" : " ")
                            .foregroundStyle(l.kind == .add ? Color.green : l.kind == .del ? Color.red : Theme.tertiaryInk)
                            .frame(width: 12)
                        Text(verbatim: l.text.isEmpty ? " " : l.text)
                            .strikethrough(l.kind == .del, color: .red.opacity(0.5))
                            .foregroundStyle(l.kind == .del ? Theme.secondaryInk : Theme.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .font(.system(.footnote, design: .monospaced))
                    .padding(.horizontal, 8).padding(.vertical, 1)
                    .background(l.kind == .add ? Color.green.opacity(0.12) : l.kind == .del ? Color.red.opacity(0.08) : Color.clear)
                }
            }
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 8))
    }
}

/// 确认前修改页面修改建议的文字和写入方式（PATCH /api/memory/pending/:id）
struct PageSuggestionEditView: View {
    let p: PendingOp
    @Environment(MemoryManager.self) private var memory
    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var action: String
    @State private var saving = false

    init(p: PendingOp) {
        self.p = p
        _text = State(initialValue: p.page?.text ?? p.op.content ?? "")
        _action = State(initialValue: p.page?.action == "replace" ? "replace" : "append")
    }

    var body: some View {
        Form {
            Section {
                LabeledContent("页面", value: p.pageTarget)
            }
            Section {
                Picker("写入方式", selection: $action) {
                    Text("追加到这一节").tag("append")
                    Text("改写这一节").tag("replace")
                }
                TextField("要写进页面的文字", text: $text, axis: .vertical)
                    .lineLimit(3...12)
            } footer: {
                Text("写入时会在后面注明日期和来源对话。").appFont(.footnote)
            }
        }
        .navigationTitle("修改建议")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button("保存") {
                    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task {
                        saving = true
                        if await memory.editPending(p, text: t, action: action) { dismiss() }
                        saving = false
                    }
                }
                .disabled(saving || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }
}

// MARK: - 编辑

struct MemoryEditView: View {
    let original: MemoryItem?
    @Environment(MemoryManager.self) private var memory
    @Environment(\.dismiss) private var dismiss
    @State private var content: String
    @State private var category: String
    @State private var core: Bool
    @State private var hasExpiry: Bool
    @State private var expiry: Date

    init(original: MemoryItem?) {
        self.original = original
        _content = State(initialValue: original?.content ?? "")
        _category = State(initialValue: original?.category ?? "其他")
        _core = State(initialValue: original?.core ?? false)
        _hasExpiry = State(initialValue: original?.expires != nil)
        _expiry = State(initialValue: original?.expires ?? Calendar.current.date(byAdding: .day, value: 7, to: Date()) ?? Date())
    }

    /// 到期时间只给「近期状态」设置
    private var canExpire: Bool { category == MemoryItem.expiringCategory }

    var body: some View {
        Form {
            Section {
                TextField("例如：用户住在上海浦东，在一家咨询公司做产品经理", text: $content, axis: .vertical)
                    .lineLimit(3...8)
                Picker("类别", selection: $category) {
                    ForEach(MemoryItem.categories, id: \.self) { Text(LocalizedStringKey($0)).tag($0) }
                }
                Toggle("核心资料（每次对话都带上）", isOn: $core)
            }
            if canExpire {
                Section {
                    Toggle("设置到期时间", isOn: $hasExpiry)
                    if hasExpiry {
                        DatePicker("到期时间", selection: $expiry, displayedComponents: .date)
                    }
                } footer: {
                    Text("到期后这条记忆不再使用，并在每日整理时删除。").appFont(.footnote)
                }
            }
            if let o = original {
                Section {
                    LabeledContent("创建", value: o.created.formatted(date: .abbreviated, time: .shortened))
                    LabeledContent("更新", value: o.updated.formatted(date: .abbreviated, time: .shortened))
                    LabeledContent("id", value: o.id)
                    Button("删除这条记忆", role: .destructive) {
                        Task { _ = await memory.delete(o.id); dismiss() }
                    }
                }
            }
        }
        .navigationTitle(original == nil ? LocalizedStringKey("添加记忆") : LocalizedStringKey("编辑记忆"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button("保存") {
                    let t = content.trimmingCharacters(in: .whitespacesAndNewlines)
                    let newExpiry: Date? = canExpire && hasExpiry ? expiry : nil
                    Task {
                        if let o = original {
                            // 到期时间：没变时不传
                            var change: Date?? = nil
                            let old = o.expires.map { MemoryManager.dayString($0) }
                            let new = newExpiry.map { MemoryManager.dayString($0) }
                            if old != new { change = .some(newExpiry) }
                            _ = await memory.update(o.id, content: t, category: category, core: core, expires: change)
                        } else {
                            _ = await memory.add(t, category: category, core: core, expires: newExpiry)
                        }
                        dismiss()
                    }
                }
                .disabled(content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }
}

// MARK: - 知识库

struct KnowledgeView: View {
    @Environment(MemoryManager.self) private var memory
    @Environment(AppStore.self) private var store

    var body: some View {
        List {
            Section {
                LabeledContent("对话片段", value: "\(memory.conversationChunks)")
                LabeledContent("已建立向量索引", value: memory.indexedRatio)
            } footer: {
                Text("每轮对话结束后由服务端自动存入，删除对话时一并删除。").appFont(.footnote)
            }
            Section {
                if memory.documents.isEmpty {
                    Text("在对话中发送 Word、Excel、PPT、PDF 后，会自动加入这里").foregroundStyle(.secondary)
                }
                ForEach(memory.documents) { d in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(d.title).lineLimit(1)
                        Text("\(d.chunks) 段 · \(d.created.formatted(date: .abbreviated, time: .omitted))")
                            .appFont(.caption).foregroundStyle(.secondary)
                    }
                    .swipeActions {
                        Button("移除", role: .destructive) { Task { await memory.deleteDocument(d.id) } }
                    }
                }
            } header: {
                Text("文档（\(memory.documents.count)）").appFont(.footnote)
            } footer: {
                Text(store.settings.contextualDocs
                     ? LocalizedStringKey("入库时会先让模型概括全文，再给每一段写一句说明后一起向量化，检索更准，但大文档入库要多花一些时间。")
                     : LocalizedStringKey("已关闭上下文增强，文档按原文切段入库。")).appFont(.footnote)
            }
        }
        .navigationTitle("资料索引")
    }
}

// MARK: - 修改记录

struct MemoryLogView: View {
    @Environment(MemoryManager.self) private var memory
    @State private var entries: [MemoryLogEntry] = []

    /// 按批次分组，保持时间倒序
    private var batches: [(id: String, items: [MemoryLogEntry])] {
        var order: [String] = []
        var map: [String: [MemoryLogEntry]] = [:]
        for e in entries {
            if map[e.batch] == nil { order.append(e.batch) }
            map[e.batch, default: []].append(e)
        }
        return order.map { ($0, map[$0]!) }
    }

    var body: some View {
        List {
            ForEach(batches, id: \.id) { b in
                Section {
                    ForEach(b.items) { e in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(describe(e)).appFont(.callout).strikethrough(e.undone)
                        }
                    }
                    if !(b.items.first?.undone ?? true) {
                        Button("撤销这一批") {
                            Task { await memory.undo(batch: b.id); entries = await memory.logs() }
                        }
                    }
                } header: {
                    Text("\(b.items.first?.note ?? "") · \(b.items.first?.ts.formatted(date: .abbreviated, time: .shortened) ?? "")").appFont(.footnote)
                }
            }
        }
        .overlay { if entries.isEmpty { ContentUnavailableView("还没有修改记录", systemImage: "clock") } }
        .navigationTitle("修改记录")
        .task { entries = await memory.logs() }
    }

    private func describe(_ e: MemoryLogEntry) -> String {
        switch e.action {
        case "add": return "＋ \(e.after?.content ?? "")"
        case "delete": return "－ \(e.before?.content ?? "")"
        default:
            let b = e.before?.content ?? "", a = e.after?.content ?? ""
            return b == a ? String(localized: "～ \(a)（调整类别或核心）") : "～ \(b)\n→ \(a)"
        }
    }
}

// MARK: - 检索测试

/// 输入一个问题，看会检索出什么、各项分数多少，用来检验向量和重排模型
struct RecallTestView: View {
    @Environment(MemoryManager.self) private var memory
    @State private var query = ""
    @State private var hits: [SearchHit] = []
    @State private var degraded: String?
    @State private var elapsed: Double?
    @State private var running = false

    var body: some View {
        List {
            Section {
                TextField("输入一个问题，例如：我下周有什么安排", text: $query, axis: .vertical)
                Button {
                    Task {
                        running = true
                        let t0 = Date()
                        let r = await memory.search(query, limit: 15)
                        hits = r.hits
                        degraded = r.degraded
                        elapsed = Date().timeIntervalSince(t0)
                        running = false
                    }
                } label: {
                    if running { ProgressView() } else { Text("检索") }
                }
                .disabled(query.isEmpty || running)
            } footer: {
                if let elapsed { Text("用时 \(Int((elapsed * 1000).rounded())) 毫秒") }
            }
            if let degraded { Section { Label(degraded, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) } }
            Section {
                ForEach(hits) { h in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(label(h)).appFont(.caption).foregroundStyle(.secondary)
                        Text(h.text).appFont(.callout).lineLimit(4)
                        Text(scores(h)).appFont(.caption, .mono).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .navigationTitle("检索测试")
    }

    private func label(_ h: SearchHit) -> String {
        switch h.kind {
        case .memory(let m):
            let category = NSLocalizedString(m.category, comment: "")
            return m.core ? String(localized: "记忆 · \(category) · 核心") : String(localized: "记忆 · \(category)")
        case .chunk(let c): return c.source == .document ? String(localized: "文档 · \(c.title)") : c.title
        }
    }

    private func scores(_ h: SearchHit) -> String {
        var s = String(format: NSLocalizedString("向量 %.3f  关键词 %.2f  融合 %.4f", comment: ""), h.vector, h.keyword, h.fused)
        if let r = h.rerank { s += String(format: NSLocalizedString("  重排 %.3f", comment: ""), r) }
        return s
    }
}

// MARK: - 记忆设置

struct MemorySettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(MemoryManager.self) private var memory
    @State private var confirmWipe: WipeTarget?

    enum WipeTarget: String, Identifiable {
        case memories, knowledge
        var id: String { rawValue }
    }

    var body: some View {
        @Bindable var store = store
        Form {
            Section {
                Toggle("自动记忆", isOn: bind(\.memoryAuto, default: true))
                Picker("保存方式", selection: bind(\.memoryConfirm, default: false)) {
                    Text("自动保存").tag(false)
                    Text("先给我确认").tag(true)
                }
                Toggle("页面修改建议直接写入", isOn: bind(\.memoryPageEditsDirect, default: false))
                Toggle("在对话中提示记忆变化", isOn: bind(\.memoryNotifyInChat, default: true))
                Picker("整理用的模型", selection: Binding(get: { store.settings.memoryProviderID },
                                                     set: { store.settings.memoryProviderID = $0; store.save() })) {
                    Text("跟随当前服务商").tag(UUID?.none)
                    ForEach(store.providers) { Text($0.name).tag(Optional($0.id)) }
                }
            } header: {
                Text("提取").appFont(.footnote)
            } footer: {
                VStack(alignment: .leading, spacing: 4) {
                    Text("每轮对话结束后，在后台让模型从这一轮里提取、更新或删除记忆。").appFont(.footnote)
                    Text("关于人、组织、项目的事实会写进知识库页面。默认先放进待确认列表；直接写入时页面有历史版本，可以退回。读过网页等外部内容的一轮总是先确认。").appFont(.footnote)
                }
            }

            Section {
                Toggle("每天自动整理", isOn: bind(\.memoryDailyConsolidate, default: true))
                Button("立即整理") { memory.consolidate() }
                if let last = memory.lastConsolidation {
                    LabeledContent("上次整理", value: last.formatted(date: .abbreviated, time: .shortened))
                }
            } header: {
                Text("整理").appFont(.footnote)
            } footer: {
                Text("合并重复、修正矛盾、清理过期的计划、调整核心资料。所有修改都可以在修改记录里撤销。").appFont(.footnote)
            }

            Section {
                Stepper("每轮带上 \(store.settings.recallMemories) 条相关记忆",
                        value: Binding(get: { store.settings.recallMemories }, set: { store.settings.memoryTopK = $0; store.save() }),
                        in: 0...30)
                Stepper("每轮带上 \(store.settings.recallChunks) 段相关资料",
                        value: Binding(get: { store.settings.recallChunks }, set: { store.settings.knowledgeTopK = $0; store.save() }),
                        in: 0...20)
                Toggle("把对话存入资料索引", isOn: bind(\.memoryIndexConversations, default: true))
                Toggle("文档上下文增强", isOn: bind(\.memoryContextualDocs, default: true))
            } header: {
                Text("检索").appFont(.footnote)
            }

            Section {
                NavigationLink { ServiceListView(category: .embedding) } label: {
                    LabeledContent("向量化", value: store.activeService(.embedding)?.name ?? String(localized: "未设置"))
                }
                NavigationLink { ServiceListView(category: .rerank) } label: {
                    LabeledContent("重排", value: store.activeService(.rerank)?.name ?? String(localized: "未设置"))
                }
                LabeledContent("已建立索引", value: memory.indexedRatio)
                Button("重建向量索引") { memory.rebuildIndex() }
            } header: {
                Text("检索服务").appFont(.footnote)
            } footer: {
                Text("更换向量模型或维度后需要重建索引。服务器暂时连不上时，会自动退回关键词检索。").appFont(.footnote)
            }

            Section {
                NavigationLink { KnowledgeView() } label: {
                    LabeledContent("资料索引", value: String(localized: "\(memory.documents.count) 个文档 · \(memory.conversationChunks) 段对话"))
                }
            } header: {
                Text("高级").appFont(.footnote)
            } footer: {
                Text("资料索引是对话、文档的检索片段，按问题召回。").appFont(.footnote)
            }

            Section {
                Toggle("用记忆提升语音识别准确率", isOn: Binding(
                    get: { store.settings.speechUseMemory },
                    set: { store.settings.speechMemoryHints = $0; store.save() }))
                if store.settings.speechUseMemory {
                    DisclosureGroup("记忆热词 · \(memory.speechVocabulary.count) 个") {
                        Text(memory.speechVocabulary.isEmpty ? String(localized: "还没有生成") : memory.speechVocabulary.joined(separator: "、"))
                            .appFont(.footnote).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                    Button("重新生成热词") { memory.refreshVocabulary() }
                    TextField("自定义热词，用逗号或换行分隔", text: Binding(
                        get: { store.settings.speechCustomWords ?? "" },
                        set: { store.settings.speechCustomWords = $0; store.save() }), axis: .vertical)
                        .lineLimit(2...6)
                }
            } header: {
                Text("语音识别").appFont(.footnote)
            } footer: {
                Text("从记忆里提取人名、地名、公司和专业术语等词，识别时交给语音服务，减少同音字错误。系统识别用 contextualStrings，OpenAI 兼容接口用 prompt，Deepgram 用 keyterm。记忆有变化时会自动更新。").appFont(.footnote)
            }

            Section {
                Button("清空所有记忆", role: .destructive) { confirmWipe = .memories }
                Button("清空资料索引", role: .destructive) { confirmWipe = .knowledge }
            }
        }
        .navigationTitle("记忆设置")
        .confirmationDialog("确定清空吗？此操作无法撤销。", isPresented: Binding(get: { confirmWipe != nil }, set: { if !$0 { confirmWipe = nil } }),
                            titleVisibility: .visible, presenting: confirmWipe) { t in
            Button(t == .memories ? LocalizedStringKey("清空所有记忆") : LocalizedStringKey("清空资料索引"), role: .destructive) {
                Task { await memory.wipe(memories: t == .memories, knowledge: t == .knowledge) }
            }
        }
    }

    /// 可选布尔设置的绑定，修改后立即保存
    private func bind(_ kp: WritableKeyPath<AppSettings, Bool?>, default d: Bool) -> Binding<Bool> {
        Binding(get: { store.settings[keyPath: kp] ?? d },
                set: { store.settings[keyPath: kp] = $0; store.save() })
    }
}

// MARK: - 语音识别纠错

/// 语音识别纠错表（和网页记忆页的「语音纠错」页签一致）：查看、左滑删除、手动添加
struct SpeechFixesSection: View {
    @Environment(MemoryManager.self) private var memory
    @State private var fixWrong = ""
    @State private var fixRight = ""

    var body: some View {
        Section {
            if memory.speechFixes.isEmpty {
                Text("还没有纠错。").foregroundStyle(.secondary)
            }
            ForEach(memory.speechFixes) { f in
                Text("「\(f.wrong)」→「\(f.right)」")
                    .swipeActions {
                        Button("删除", role: .destructive) { Task { await memory.removeSpeechFix(f) } }
                    }
            }
            HStack {
                TextField("识别错的写法", text: $fixWrong)
                TextField("正确写法", text: $fixRight)
                    .onSubmit(addFix)
                Button("添加", action: addFix)
                    .disabled(fixWrong.trimmingCharacters(in: .whitespaces).isEmpty || fixRight.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        } header: {
            Text("语音识别纠错").appFont(.footnote)
        } footer: {
            Text("会议转写时把左边的写法直接换成右边的，整理纪要时也会参考。在助理侧栏里说「安德瓦 → Ardelva」这样的纠正，会自动记下，先出现在记忆的等待确认里。").appFont(.footnote)
        }
    }

    private func addFix() {
        let w = fixWrong.trimmingCharacters(in: .whitespaces), r = fixRight.trimmingCharacters(in: .whitespaces)
        guard !w.isEmpty, !r.isEmpty else { return }
        Task {
            if await memory.addSpeechFix(wrong: w, right: r) { fixWrong = ""; fixRight = "" }
        }
    }
}
