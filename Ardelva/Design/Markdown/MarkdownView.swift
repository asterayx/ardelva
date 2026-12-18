import SwiftUI
import ImageIO
import UIKit

// MARK: - Markdown 渲染
//
// 支持：标题、段落、粗体 / 斜体 / 删除线、行内代码、链接、图片、有序 / 无序 / 任务列表（可嵌套）、
// 引用、代码块（语言标签、复制、简单高亮、横向滚动）、表格（按内容计算列宽、横向滚动）、分割线、
// LaTeX 公式（行内 $…$ \(…\)，块级 $$…$$ \[…\]）。
// 排版：正文默认 Noto Serif + Noto Serif SC（设置里可换无衬线），行距约 1.6 倍，段间距 0.8 倍字号。

/// 回复正文用衬线还是无衬线（只影响阅读区，界面始终是无衬线）
enum ReadingFont: String, CaseIterable, Identifiable {
    case serif, sans
    var id: String { rawValue }
    var label: String { self == .serif ? String(localized: "衬线（Noto Serif）") : String(localized: "无衬线（Noto Sans）") }
    var family: FontFamily { self == .serif ? .serif : .sans }
    static let storageKey = "ardelva.readingFont"
}

struct MDStyle {
    var family: FontFamily
    /// 正文字号（已按动态字体缩放）
    var size: CGFloat
    /// 公式颜色（公式是图片，需要明确的颜色）
    var mathColor: UIColor

    func font(_ weight: FontWeight = .regular, italic: Bool = false, scale: CGFloat = 1, family: FontFamily? = nil) -> Font {
        Font(Typography.uiFont(family ?? self.family, weight, italic: italic, size: size * scale) as CTFont)
    }
    func uiFont(_ weight: FontWeight = .regular, scale: CGFloat = 1, family: FontFamily? = nil) -> UIFont {
        Typography.uiFont(family ?? self.family, weight, size: size * scale)
    }
    var lineSpacing: CGFloat { size * 0.26 }
    var blockSpacing: CGFloat { size * 0.8 }
}

struct MarkdownView: View {
    let text: String
    /// nil：跟随设置
    var family: FontFamily? = nil
    var textStyle: Font.TextStyle = .body
    @AppStorage(ReadingFont.storageKey) private var readingFont: ReadingFont = .serif
    /// 换了西文字体时重画
    @AppStorage(LatinSerif.storageKey) private var latinSerif: LatinSerif = .noto
    @Environment(\.dynamicTypeSize) private var dynamicType
    @Environment(\.colorScheme) private var colorScheme

    init(_ text: String, family: FontFamily? = nil, textStyle: Font.TextStyle = .body) {
        self.text = text
        self.family = family
        self.textStyle = textStyle
    }

    var body: some View {
        let style = MDStyle(
            family: family ?? readingFont.family,
            size: Typography.scaledSize(textStyle, dynamicType),
            mathColor: colorScheme == .dark ? UIColor(hex: 0xE8E6E1) : UIColor(hex: 0x1F1F1E))
        MDBlocksView(blocks: MarkdownParser.parse(text), style: style, spacing: style.blockSpacing)
            .foregroundStyle(Theme.ink)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// 旧名字，保留给其他页面用
struct MarkdownText: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View { MarkdownView(text) }
}

// MARK: - 块

struct MDBlocksView: View {
    let blocks: [MDBlock]
    let style: MDStyle
    var spacing: CGFloat
    var depth: Int = 0

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                MDBlockView(block: block, style: style, depth: depth)
            }
        }
    }
}

struct MDBlockView: View {
    let block: MDBlock
    let style: MDStyle
    let depth: Int

    var body: some View {
        switch block {
        case .paragraph(let inlines):
            MDText(inlines: inlines, style: style)
        case .heading(let level, let inlines):
            MDText(inlines: inlines, style: style, weight: .semibold, scale: headingScale(level))
                .foregroundStyle(level >= 5 ? Theme.secondaryInk : Theme.ink)
                .padding(.top, level <= 2 ? style.size * 0.5 : style.size * 0.2)
                .accessibilityAddTraits(.isHeader)
        case .code(let language, let code):
            if language == "mermaid" { MermaidView(code: code, style: style) }
            else if WebPreview.isHTMLCode(language: language, code: code) { MDWebCodeBlockView(language: language, code: code, svg: false, style: style) }
            else if WebPreview.isSVGCode(language: language, code: code) { MDWebCodeBlockView(language: language, code: code, svg: true, style: style) }
            else { MDCodeBlockView(language: language, code: code, style: style) }
        case .math(let tex):
            MDMathBlockView(tex: tex, style: style)
        case .quote(let blocks):
            HStack(alignment: .top, spacing: style.size * 0.75) {
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(Theme.secondaryInk.opacity(0.28))
                    .frame(width: 3)
                AnyView(MDBlocksView(blocks: blocks, style: style, spacing: style.size * 0.6, depth: depth))
                    .foregroundStyle(Theme.secondaryInk)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .list(let ordered, let start, let items):
            MDListView(ordered: ordered, start: start, items: items, style: style, depth: depth)
        case .table(let alignments, let head, let rows):
            MDTableView(alignments: alignments, head: head, rows: rows, style: style)
        case .image(let alt, let source):
            MDImageView(alt: alt, source: source, style: style)
        case .rule:
            Rectangle()
                .fill(Theme.hairline)
                .frame(height: 1)
                .padding(.vertical, style.size * 0.4)
        case .html(let html):
            Text(html)
                .font(style.font(scale: 0.85, family: .mono))
                .foregroundStyle(Theme.secondaryInk)
                .textSelection(.enabled)
        }
    }

    private func headingScale(_ level: Int) -> CGFloat {
        switch level {
        case 1: return 1.32
        case 2: return 1.18
        case 3: return 1.07
        case 4: return 1.0
        default: return 0.94
        }
    }
}

// MARK: - 行内

/// 一段文字（段落、标题、表格单元格、列表项）
struct MDText: View {
    let inlines: [MDInline]
    let style: MDStyle
    var weight: FontWeight = .regular
    var scale: CGFloat = 1
    var selectable = true

    var body: some View {
        let text = MDInlineRenderer(style: style, baseWeight: weight, scale: scale).render(inlines)
            .lineSpacing(style.lineSpacing * scale)
            .fixedSize(horizontal: false, vertical: true)
        if selectable {
            text.textSelection(.enabled)
        } else {
            text
        }
    }
}

/// 把行内元素拼成一个 Text：文字部分合成 AttributedString，公式是图片，用 Text 拼接
final class MDInlineRenderer {
    private struct Traits {
        var bold = false
        var italic = false
        var strike = false
        var highlight = false
        var link: URL? = nil
    }

    private let style: MDStyle
    private let baseWeight: FontWeight
    private let scale: CGFloat
    private var parts: [Text] = []
    private var buffer = AttributedString()

    init(style: MDStyle, baseWeight: FontWeight, scale: CGFloat) {
        self.style = style
        self.baseWeight = baseWeight
        self.scale = scale
    }

    func render(_ inlines: [MDInline]) -> Text {
        walk(trimmed(inlines), Traits())
        flush()
        guard var result = parts.first else { return Text(verbatim: "") }
        for p in parts.dropFirst() { result = result + p }
        return result
    }

    /// 去掉开头、结尾的换行
    private func trimmed(_ inlines: [MDInline]) -> [MDInline] {
        var list = inlines
        while let f = list.first, f == .softBreak || f == .lineBreak { list.removeFirst() }
        while let l = list.last, l == .softBreak || l == .lineBreak { list.removeLast() }
        return list
    }

    private func flush() {
        guard !buffer.characters.isEmpty else { return }
        parts.append(Text(buffer))
        buffer = AttributedString()
    }

    private func walk(_ inlines: [MDInline], _ t: Traits) {
        for item in inlines {
            switch item {
            case .text(let s):
                add(s, t)
            case .emphasis(let children):
                var t2 = t; t2.italic = true
                walk(children, t2)
            case .strong(let children):
                var t2 = t; t2.bold = true
                walk(children, t2)
            case .strikethrough(let children):
                var t2 = t; t2.strike = true
                walk(children, t2)
            case .highlight(let children):
                var t2 = t; t2.highlight = true
                walk(children, t2)
            case .code(let s):
                addCode(s, t)
            case .link(let children, let url):
                var t2 = t; t2.link = url
                walk(children, t2)
            case .image(let alt, let source):
                var t2 = t; t2.link = URL(string: source)
                add(alt.isEmpty ? String(localized: "图片") : alt, t2)
            case .math(let tex):
                addMath(tex, t)
            case .softBreak, .lineBreak:
                // 聊天里的单个换行按换行显示（模型常用单换行分行）
                add("\n", t)
            }
        }
    }

    private func add(_ s: String, _ t: Traits) {
        var a = AttributedString(s)
        a.font = style.font(t.bold ? .semibold : baseWeight, italic: t.italic, scale: scale)
        if t.strike {
            a.strikethroughStyle = Text.LineStyle.single
            a.foregroundColor = Theme.secondaryInk
        }
        if t.highlight { a.backgroundColor = Color(red: 1, green: 0.84, blue: 0).opacity(0.38) }
        if let url = t.link {
            a.link = url
            a.foregroundColor = Color.accentColor
        }
        buffer += a
    }

    private func addCode(_ s: String, _ t: Traits) {
        // 两侧加细空格，让底色不贴着字
        var a = AttributedString("\u{2009}\(s)\u{2009}")
        a.font = style.font(t.bold ? .semibold : .regular, scale: scale * 0.86, family: .mono)
        a.backgroundColor = Theme.inlineCodeBackground
        if let url = t.link {
            a.link = url
            a.foregroundColor = Color.accentColor
        }
        buffer += a
    }

    private func addMath(_ tex: String, _ t: Traits) {
        let size = style.size * scale
        guard let r = MathRenderer.render(tex, fontSize: size * 1.04, color: style.mathColor,
                                          display: false, serif: style.family == .serif) else {
            addCode(tex, t)
            return
        }
        flush()
        parts.append(Text(Image(uiImage: r.image)).baselineOffset(-r.descent))
    }
}

// MARK: - 列表

struct MDListView: View {
    let ordered: Bool
    let start: Int
    let items: [MDListItem]
    let style: MDStyle
    let depth: Int

    private var markerWidth: CGFloat {
        if items.contains(where: { $0.checkbox != nil }) { return style.size * 1.1 }
        guard ordered else { return style.size * 0.75 }
        let digits = String(start + max(0, items.count - 1)).count
        return style.size * (0.58 * CGFloat(digits) + 0.45)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: style.size * 0.4) {
            ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                HStack(alignment: .firstTextBaseline, spacing: style.size * 0.4) {
                    marker(index, item)
                        .frame(width: markerWidth, alignment: ordered ? .trailing : .center)
                    AnyView(MDBlocksView(blocks: item.blocks, style: style, spacing: style.size * 0.4, depth: depth + 1))
                        .opacity(item.checkbox == true ? 0.6 : 1)
                }
            }
        }
    }

    @ViewBuilder
    private func marker(_ index: Int, _ item: MDListItem) -> some View {
        if let done = item.checkbox {
            Text(Image(systemName: done ? "checkmark.square.fill" : "square"))
                .font(style.font(scale: 0.95, family: .sans))
                .foregroundStyle(done ? Color.accentColor : Theme.secondaryInk)
        } else if ordered {
            Text(verbatim: "\(start + index).")
                .font(style.font(scale: 0.95).monospacedDigit())
                .foregroundStyle(Theme.secondaryInk)
        } else {
            Text(verbatim: ["•", "◦", "▪"][min(depth, 2)])
                .font(style.font(.semibold, family: .sans))
                .foregroundStyle(Theme.secondaryInk)
        }
    }
}

// MARK: - 代码块

struct MDCodeBlockView: View {
    let language: String?
    let code: String
    let style: MDStyle
    /// 显示「存到笔记」（只在对话里有）；网页 / SVG 代码块外面那层自己显示，这里关掉
    var clippable = true
    @State private var copied = false

    private var highlighted: AttributedString {
        var a = CodeHighlighter.highlight(code, language: language)
        a.font = style.font(scale: 0.86, family: .mono)
        return a
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(verbatim: language ?? String(localized: "代码"))
                    .font(style.font(.medium, scale: 0.75, family: .sans))
                    .foregroundStyle(Theme.tertiaryInk)
                Spacer()
                if clippable {
                    ClipToNoteButton(source: .code(code, language: language), font: style.font(scale: 0.75, family: .sans))
                        .padding(.trailing, 8)
                }
                Button {
                    UIPasteboard.general.string = code
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.6))
                        copied = false
                    }
                } label: {
                    Label(copied ? String(localized: "已复制") : String(localized: "复制"), systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(style.font(scale: 0.75, family: .sans))
                        .foregroundStyle(Theme.secondaryInk)
                        .contentTransition(.symbolEffect(.replace))
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.top, 8)
            .padding(.bottom, 2)

            ScrollView(.horizontal, showsIndicators: false) {
                Text(highlighted)
                    .lineSpacing(style.size * 0.2)
                    .fixedSize(horizontal: true, vertical: true)
                    .textSelection(.enabled)
                    .padding(.horizontal, 12)
                    .padding(.top, 4)
                    .padding(.bottom, 12)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
    }
}

// MARK: - 公式

struct MDMathBlockView: View {
    let tex: String
    let style: MDStyle

    var body: some View {
        if let r = MathRenderer.render(tex, fontSize: style.size * 1.1, color: style.mathColor,
                                       display: true, serif: style.family == .serif) {
            // 放得下就居中，放不下就横向滚动
            ViewThatFits(in: .horizontal) {
                HStack {
                    Spacer(minLength: 0)
                    Image(uiImage: r.image)
                    Spacer(minLength: 0)
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    Image(uiImage: r.image)
                }
            }
            .padding(.vertical, style.size * 0.2)
            .accessibilityLabel(tex)
        } else {
            MDCodeBlockView(language: "latex", code: tex, style: style)
        }
    }
}

// MARK: - 表格

struct MDTableView: View {
    let alignments: [MDAlignment]
    let head: [[MDInline]]
    let rows: [[[MDInline]]]
    let style: MDStyle

    private let padH: CGFloat = 12
    private let padV: CGFloat = 8
    private var cellScale: CGFloat { 0.92 }

    /// 按内容计算列宽（最窄 48、最宽 260），表格太宽时横向滚动
    private var widths: [CGFloat] {
        let n = alignments.count
        let regular = style.uiFont(scale: cellScale)
        let bold = style.uiFont(.semibold, scale: cellScale)
        func measure(_ cell: [MDInline], _ font: UIFont) -> CGFloat {
            let text = cell.map(\.plainText).joined()
            let longest = text.components(separatedBy: "\n").map {
                ($0 as NSString).size(withAttributes: [.font: font]).width
            }.max() ?? 0
            return longest * 1.04 + 4
        }
        return (0..<n).map { c in
            var w = c < head.count ? measure(head[c], bold) : 0
            for r in rows where c < r.count { w = max(w, measure(r[c], regular)) }
            return min(max(w, 48), 260).rounded(.up)
        }
    }

    var body: some View {
        let widths = self.widths
        let total = widths.reduce(0) { $0 + $1 + padH * 2 }
        ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 0) {
                row(head, header: true, widths)
                    .background(Theme.codeBackground)
                ForEach(rows.indices, id: \.self) { r in
                    Rectangle().fill(Theme.hairline).frame(width: total, height: 0.5)
                    row(rows[r], header: false, widths)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
            .padding(1)
        }
    }

    private func row(_ cells: [[MDInline]], header: Bool, _ widths: [CGFloat]) -> some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(widths.indices, id: \.self) { c in
                MDText(inlines: c < cells.count ? cells[c] : [], style: style,
                       weight: header ? .semibold : .regular, scale: cellScale, selectable: false)
                    .multilineTextAlignment(textAlignment(c))
                    .frame(width: widths[c], alignment: frameAlignment(c))
                    .padding(.horizontal, padH)
                    .padding(.vertical, padV)
            }
        }
    }

    private func textAlignment(_ c: Int) -> TextAlignment {
        switch alignments[c] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func frameAlignment(_ c: Int) -> Alignment {
        switch alignments[c] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }
}

// MARK: - 图片

struct MDImageView: View {
    let alt: String
    let source: String
    let style: MDStyle

    private static let cache = NSCache<NSURL, UIImage>()

    /// 本地图片按屏幕宽度解码并缓存
    static func local(_ url: URL) -> UIImage? {
        if let i = cache.object(forKey: url as NSURL) { return i }
        let opts: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                     kCGImageSourceThumbnailMaxPixelSize: 2048]
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        let i = UIImage(cgImage: cg)
        cache.setObject(i, forKey: url as NSURL)
        return i
    }

    var body: some View {
        // 笔记里嵌入的本地网页 / SVG（阅读模式把 ![[页面.html]] 换成了文件地址）
        if let url = URL(string: source), url.isFileURL, WebPreview.isWebFile(url.lastPathComponent) {
            if let page = WebPreview.page(forFile: url) {
                WebPreviewCard(html: page, title: alt.isEmpty ? url.lastPathComponent : alt, height: WebPreview.isSVGFile(url.lastPathComponent) ? 260 : 360)
            } else {
                Label(url.lastPathComponent, systemImage: "doc")
                    .font(style.font(scale: 0.9))
                    .foregroundStyle(Theme.secondaryInk)
            }
        } else if let url = URL(string: source), let scheme = url.scheme, scheme == "https" || scheme == "http" {
            AsyncImage(url: url) { phase in
                switch phase {
                case .success(let image):
                    image.resizable()
                        .scaledToFit()
                        .frame(maxHeight: 360)
                        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                        .accessibilityLabel(alt)
                case .failure:
                    Label(alt.isEmpty ? String(localized: "图片加载失败") : alt, systemImage: "photo")
                        .font(style.font(scale: 0.85, family: .sans))
                        .foregroundStyle(Theme.secondaryInk)
                default:
                    RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous)
                        .fill(Theme.codeBackground)
                        .frame(height: 160)
                        .overlay(ProgressView())
                }
            }
        } else if let url = URL(string: source), url.isFileURL, let image = Self.local(url) {
            // 本地图片（笔记附件）
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .frame(maxHeight: 420)
                .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                .accessibilityLabel(alt)
        } else {
            Text(verbatim: alt)
                .font(style.font(italic: true))
                .foregroundStyle(Theme.secondaryInk)
        }
    }
}
