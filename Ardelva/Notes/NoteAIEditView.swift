import SwiftUI

/// 笔记 AI 编辑：输入指令 → 生成 → 按行预览改动 → 接受或放弃。和网页 web/ui/notes/AIEdit.tsx 一致
struct AIEditSheet: View {
    /// 打开时的全文和选区（UTF-16）
    let content: String
    let range: NSRange
    let path: String
    /// 「@ai 指令」：打开就执行
    var initialInstruction: String?
    let onAccept: (String) -> Void

    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var instruction = ""
    @State private var phase: Phase = .input
    @State private var task: Task<Void, Never>?
    @State private var chars = 0
    @FocusState private var focused: Bool

    enum Phase {
        case input
        case running
        case result(NoteAIEdit.Result, [LineDiff.Chunk])
        case error(String)
    }

    private static let selChips = ["润色", "改得更简洁", "翻译成英文", "整理成列表", "变成表格", "修正错别字"]
    private static let cursorChips = ["续写一段", "插入一个表格", "总结全文放在这里", "列出待办事项"]

    private var selectedCount: Int { range.length }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                switch phase {
                case .input, .error:
                    inputView
                case .running:
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("正在修改：\(instruction)" + (chars > 0 ? "（\(chars) 字）" : ""))
                            .font(.subheadline).foregroundStyle(Theme.secondaryInk).lineLimit(2)
                        Spacer()
                        Button("停止") { task?.cancel(); phase = .input }
                    }
                    Spacer()
                case .result(let r, let chunks):
                    resultView(r, chunks)
                }
            }
            .padding(16)
            .navigationTitle(selectedCount > 0 ? "修改选中的 \(selectedCount) 个字" : "AI 编辑")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { task?.cancel(); dismiss() }
                }
                if case .result(let r, _) = phase {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("接受") { onAccept(r.content); dismiss() }.bold()
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .onAppear {
            if let i = initialInstruction, !i.isEmpty { instruction = i; run() } else { focused = true }
        }
        .onDisappear { task?.cancel() }
    }

    private var inputView: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(selectedCount > 0 ? "对选中的文字做什么？" : "在光标处添加，或修改笔记里的内容")
                .font(.footnote).foregroundStyle(Theme.secondaryInk)
            TextField(selectedCount > 0 ? "例如：改成正式的语气" : "例如：插入一个三列的预算表、把第 3 行第 2 列改成 50、把「甲方」都换成「客户」",
                      text: $instruction, axis: .vertical)
                .lineLimit(2...5)
                .focused($focused)
                .submitLabel(.go)
                .onSubmit(run)
                .padding(10)
                .background(Theme.card, in: RoundedRectangle(cornerRadius: 10))
            if case .error(let msg) = phase {
                Text(msg).font(.footnote).foregroundStyle(.red)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(selectedCount > 0 ? Self.selChips : Self.cursorChips, id: \.self) { c in
                        Button(c) { instruction = c; run() }
                            .font(.subheadline)
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(Theme.card, in: Capsule())
                            .foregroundStyle(Theme.ink)
                    }
                }
            }
            Button {
                run()
            } label: {
                Label("生成", systemImage: "sparkles").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Spacer(minLength: 0)
        }
    }

    private func resultView(_ r: NoteAIEdit.Result, _ chunks: [LineDiff.Chunk]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if !r.summary.isEmpty {
                Text(r.summary).font(.subheadline).foregroundStyle(Theme.secondaryInk)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(chunks) { c in
                        switch c {
                        case .skip(_, let n):
                            Text("⋯ \(n) 行没变").font(.caption).foregroundStyle(Theme.tertiaryInk)
                                .padding(.horizontal, 10).padding(.vertical, 2)
                        case .line(let l):
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text(l.kind == .add ? "+" : l.kind == .del ? "−" : " ")
                                    .foregroundStyle(l.kind == .add ? Color.green : l.kind == .del ? Color.red : Theme.tertiaryInk)
                                    .frame(width: 12)
                                Text(l.text.isEmpty ? " " : l.text)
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
                .textSelection(.enabled)
            }
            .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 10))
            if !r.failed.isEmpty {
                Text("有 \(r.failed.count) 处修改没对上原文，已跳过：\(r.failed.joined(separator: "、"))")
                    .font(.footnote).foregroundStyle(.red)
            }
            HStack {
                Button("调整指令", systemImage: "arrow.counterclockwise") { phase = .input; focused = true }
                Spacer()
                Button("放弃", role: .cancel) { dismiss() }
                Button("接受") { onAccept(r.content); dismiss() }
                    .buttonStyle(.borderedProminent)
            }
        }
    }

    private func run() {
        let instr = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !instr.isEmpty else { return }
        task?.cancel()
        chars = 0
        phase = .running
        focused = false
        let provider = store.currentProvider
        let content = self.content, range = self.range, path = self.path
        task = Task {
            do {
                let r = try await NoteAIEdit.run(content: content, from: range.location, to: range.location + range.length,
                                                 instruction: instr, path: path, provider: provider) { d in
                    await MainActor.run { chars += d.count }
                }
                guard !Task.isCancelled else { return }
                if r.content == content {
                    phase = .error(r.summary.isEmpty ? "没有改动" : "没有改动：\(r.summary)")
                } else {
                    phase = .result(r, LineDiff.compact(content, r.content))
                }
            } catch {
                guard !Task.isCancelled else { return }
                phase = .error(error.localizedDescription)
            }
        }
    }
}
