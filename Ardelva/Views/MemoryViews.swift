import SwiftUI

// 记忆页本身是网页（WebScreenView 的 /memory，见 Views/WebScreenView.swift）。这里留下原生的部分：
// 笔记页面上的修改建议（差异、修改建议的编辑）、资料索引、这台设备上的记忆设置。

// MARK: - 页面修改建议

extension PendingOp {
    /// 目标：页面名#小节
    var pageTarget: String {
        let name = MemorySource.pageName(preview?.path ?? page?.page ?? "")
        let anchor = preview?.anchor ?? page?.anchor ?? ""
        return anchor.isEmpty ? name : "\(name)#\(anchor)"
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

// MARK: - 记忆设置

struct MemorySettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(MemoryManager.self) private var memory
    @State private var confirmWipe: WipeTarget?
    @State private var fixWrong = ""
    @State private var fixRight = ""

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

            speechFixSection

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

    /// 语音识别纠错表（和网页记忆页一致）：查看、左滑删除、手动添加
    private var speechFixSection: some View {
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

    /// 可选布尔设置的绑定，修改后立即保存
    private func bind(_ kp: WritableKeyPath<AppSettings, Bool?>, default d: Bool) -> Binding<Bool> {
        Binding(get: { store.settings[keyPath: kp] ?? d },
                set: { store.settings[keyPath: kp] = $0; store.save() })
    }
}
