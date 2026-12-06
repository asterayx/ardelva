import SwiftUI

/// 助理写进笔记前的改动确认：按段显示改动（红删绿加），接受后写进编辑器（可以撤销）。
/// 内容来自笔记助理（点 ✨ 时记下的选区或光标），要调整就回助理接着说。和网页 web/ui/notes/ChangePreview.tsx 一致
struct NoteChangeSheet: View {
    let before: String
    let after: String
    let summary: String
    let onAccept: () -> Void
    let onAdjust: () -> Void
    @Environment(\.dismiss) private var dismiss
    @AppStorage("notes.aiEditView") private var mode = "render"

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                Text("确认后写进笔记，可以撤销").font(.subheadline).foregroundStyle(Theme.secondaryInk)
                Picker("显示", selection: $mode) {
                    Text("效果").tag("render")
                    Text("源码").tag("source")
                }
                .pickerStyle(.segmented)
                NoteDiffView(old: before, new: after, mode: mode)
                HStack {
                    Button("接着调整", systemImage: "bubble.left") { onAdjust(); dismiss() }
                    Spacer()
                    Button("放弃", role: .cancel) { dismiss() }
                    Button("接受") { onAccept(); dismiss() }
                        .buttonStyle(.borderedProminent)
                }
            }
            .padding(16)
            .navigationTitle(summary)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("接受") { onAccept(); dismiss() }.bold() }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

/// 两版笔记的差异：效果（渲染后的块）或源码（按行）。助理写回、整理会议笔记共用
struct NoteDiffView: View {
    let old: String
    let new: String
    /// render / source
    let mode: String

    var body: some View {
        if mode == "render" {
            renderedDiff(LineDiff.blocks(old, new))
        } else {
            sourceDiff(LineDiff.compact(old, new))
        }
    }

    /// 渲染后的样子：改动的块左边画色条（绿 = 新，红 = 删掉），没变的块淡一些
    private func renderedDiff(_ chunks: [LineDiff.Chunk]) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(chunks) { c in
                    switch c {
                    case .skip(_, let n):
                        Text("⋯ \(n) 段没变").font(.caption).foregroundStyle(Theme.tertiaryInk).padding(.horizontal, 10)
                    case .line(let l):
                        HStack(spacing: 0) {
                            Rectangle()
                                .fill(l.kind == .add ? Color.green : l.kind == .del ? Color.red : Color.clear)
                                .frame(width: 3)
                            MarkdownView(Self.renderable(l.text))
                                .strikethrough(l.kind == .del, color: .red.opacity(0.5))
                                .padding(.horizontal, 10).padding(.vertical, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .background(l.kind == .add ? Color.green.opacity(0.08) : l.kind == .del ? Color.red.opacity(0.06) : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 6))
                        .opacity(l.kind == .same ? 0.55 : l.kind == .del ? 0.75 : 1)
                        .overlay(alignment: .topTrailing) {
                            if l.kind != .same {
                                Text(l.kind == .add ? String(localized: "新") : String(localized: "删")).font(.caption2).foregroundStyle(Theme.tertiaryInk).padding(4)
                            }
                        }
                    }
                }
            }
            .padding(6)
        }
        .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.hairline))
    }

    /// 预览用：开头的属性显示成代码块，其余和阅读模式一样（公式表格算出结果、双链显示成文字）
    static func renderable(_ block: String) -> String {
        if block.hasPrefix("---\n") && block.hasSuffix("\n---") {
            return "```yaml\n" + String(block.dropFirst(4).dropLast(4)) + "\n```"
        }
        return NoteDetailView.readable(block)
    }

    private func sourceDiff(_ chunks: [LineDiff.Chunk]) -> some View {
        Group {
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
        }
    }

}
