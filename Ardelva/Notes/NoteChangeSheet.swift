import SwiftUI

/// 两版笔记的差异：效果（渲染后的块）或源码（按行）。供助理写回时预览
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
                        Text("⋯ \(n) 段没变").appFont(.caption).foregroundStyle(Theme.tertiaryInk).padding(.horizontal, 10)
                    case .line(let l):
                        HStack(spacing: 0) {
                            Rectangle()
                                .fill(l.kind == .add ? Theme.ok : l.kind == .del ? Theme.danger : Color.clear)
                                .frame(width: 3)
                            // 和阅读模式同一套排版；删掉的块靠红条、底色和「删」标出来
                            ReplyTextView(text: Self.renderable(l.text))
                                .padding(.horizontal, 10).padding(.vertical, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .background(l.kind == .add ? Theme.ok.opacity(0.08) : l.kind == .del ? Theme.danger.opacity(0.06) : Color.clear,
                                    in: RoundedRectangle(cornerRadius: Theme.Radius.sm))
                        .opacity(l.kind == .same ? 0.55 : l.kind == .del ? 0.75 : 1)
                        .overlay(alignment: .topTrailing) {
                            if l.kind != .same {
                                Text(l.kind == .add ? String(localized: "新") : String(localized: "删")).appFont(.caption2).foregroundStyle(Theme.tertiaryInk).padding(4)
                            }
                        }
                    }
                }
            }
            .padding(6)
        }
        .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: Theme.Radius.lg))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg).stroke(Theme.hairline))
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
                            Text("⋯ \(n) 行没变").appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                                .padding(.horizontal, 10).padding(.vertical, 2)
                        case .line(let l):
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text(l.kind == .add ? "+" : l.kind == .del ? "−" : " ")
                                    .foregroundStyle(l.kind == .add ? Theme.ok : l.kind == .del ? Theme.danger : Theme.tertiaryInk)
                                    .frame(width: 12)
                                Text(l.text.isEmpty ? " " : l.text)
                                    .strikethrough(l.kind == .del, color: Theme.danger.opacity(0.5))
                                    .foregroundStyle(l.kind == .del ? Theme.secondaryInk : Theme.ink)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .font(.system(.footnote, design: .monospaced))
                            .padding(.horizontal, 8).padding(.vertical, 1)
                            .background(l.kind == .add ? Theme.ok.opacity(0.12) : l.kind == .del ? Theme.danger.opacity(0.08) : Color.clear)
                        }
                    }
                }
                .padding(.vertical, 4)
                .textSelection(.enabled)
            }
            .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: Theme.Radius.lg))
        }
    }

}
