import SwiftUI

// MARK: - 记忆首页

struct MemoryView: View {
    @Environment(MemoryManager.self) private var memory
    @State private var filter = ""
    @State private var editing: MemoryItem?
    @State private var creating = false

    private var core: [MemoryItem] { memory.memories.filter(\.core) }
    private var others: [MemoryItem] {
        let list = memory.memories.filter { !$0.core }
        guard !filter.isEmpty else { return list }
        return list.filter { $0.content.localizedCaseInsensitiveContains(filter) || $0.category.contains(filter) }
    }

    var body: some View {
        List {
            if memory.status != nil || memory.lastError != nil {
                Section {
                    if let s = memory.status { Label(s, systemImage: "hourglass") }
                    if let e = memory.lastError { Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
                }
            }

            if !memory.pending.isEmpty {
                Section {
                    ForEach(memory.pending) { p in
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
                } header: {
                    Text("等待确认（\(memory.pending.count)）").appFont(.footnote)
                }
            }

            Section {
                NavigationLink { KnowledgeView() } label: {
                    LabeledContent("资料索引", value: String(localized: "\(memory.documents.count) 个文档 · \(memory.conversationChunks) 段对话"))
                }
                NavigationLink { MemoryLogView() } label: { Text("修改记录") }
                NavigationLink { RecallTestView() } label: { Text("检索测试") }
                NavigationLink { MemorySettingsView() } label: { Text("记忆设置") }
            }

            Section {
                if core.isEmpty { Text("还没有核心资料").foregroundStyle(.secondary) }
                ForEach(core) { row($0) }
            } header: {
                Text("核心资料（\(core.count)）").appFont(.footnote)
            } footer: {
                Text("每次对话都会带上。其余记忆只在和问题相关时才会被检索出来。").appFont(.footnote)
            }

            Section {
                ForEach(others) { row($0) }
            } header: {
                Text("记忆（\(memory.memories.count - core.count)）").appFont(.footnote)
            }
        }
        .searchable(text: $filter, prompt: "筛选记忆")
        .navigationTitle("记忆")
        .toolbar {
            Button { creating = true } label: { Image(systemName: "plus") }
                .accessibilityLabel("添加记忆")
        }
        .sheet(item: $editing) { m in NavigationStack { MemoryEditView(original: m) } }
        .sheet(isPresented: $creating) { NavigationStack { MemoryEditView(original: nil) } }
        .refreshable { await memory.ensureEmbeddings() }
        .task { if memory.isCloud { await memory.refreshFromCloud() } }
    }

    private func row(_ m: MemoryItem) -> some View {
        Button { editing = m } label: {
            VStack(alignment: .leading, spacing: 3) {
                Text(m.content).foregroundStyle(.primary)
                Text(verbatim: "\(NSLocalizedString(m.category, comment: "")) · \(m.updated.formatted(date: .abbreviated, time: .omitted))")
                    .appFont(.caption).foregroundStyle(.secondary)
            }
        }
        .swipeActions {
            Button("删除", role: .destructive) { Task { _ = await memory.delete(m.id) } }
            Button(m.core ? LocalizedStringKey("取消核心") : LocalizedStringKey("设为核心")) { Task { _ = await memory.update(m.id, core: !m.core) } }
                .tint(.indigo)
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

    init(original: MemoryItem?) {
        self.original = original
        _content = State(initialValue: original?.content ?? "")
        _category = State(initialValue: original?.category ?? "其他")
        _core = State(initialValue: original?.core ?? false)
    }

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
                    Task {
                        if let o = original {
                            _ = await memory.update(o.id, content: t, category: category, core: core)
                        } else {
                            _ = await memory.add(t, category: category, core: core)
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
                if !memory.isCloud {
                    Button("重新导入全部历史对话") { memory.indexAllConversations() }
                }
            } footer: {
                Text(memory.isCloud ? LocalizedStringKey("云端模式：每轮对话结束后由服务端自动存入，删除对话时一并删除。")
                                    : LocalizedStringKey("每轮对话结束后自动存入，检索时会排除当前正在进行的对话。删除对话时一并删除。")).appFont(.footnote)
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
                Toggle("在对话中提示记忆变化", isOn: bind(\.memoryNotifyInChat, default: true))
                Picker("整理用的模型", selection: Binding(get: { store.settings.memoryProviderID },
                                                     set: { store.settings.memoryProviderID = $0; store.save() })) {
                    Text("跟随当前服务商").tag(UUID?.none)
                    ForEach(store.providers) { Text($0.name).tag(Optional($0.id)) }
                }
            } header: {
                Text("提取").appFont(.footnote)
            } footer: {
                Text("每轮对话结束后，在后台让模型从这一轮里提取、更新或删除记忆。").appFont(.footnote)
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
                Toggle("用记忆提升语音识别准确率", isOn: Binding(
                    get: { store.settings.speechUseMemory },
                    set: { store.settings.speechMemoryHints = $0; store.save(); if $0 { memory.refreshVocabularyIfNeeded() } }))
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
