import SwiftUI
import UIKit

// 笔记里的表格和代码块的「所见即所得」编辑（和网页同一套规则，见 server/src/notes/table.ts）：
// - 点表格里的某一格：弹出表格编辑器，直接改单元格；换格时选中整格内容；最后一格按「下一格」加一行；
//   上面一排按钮加行、加列、删行、删列、设这一列左对齐 / 居中 / 右对齐，「原文」回到 Markdown 原文。
//   单元格里写「|」自动转义成「\|」，换行变成空格。
// - 代码块第一行（光标不在代码块里时）画成「语言 ⌄ … 复制」：点语言换语言，点「复制」复制代码；结尾的 ``` 隐藏。

struct MDTable: Equatable {
    enum Align: Equatable { case none, left, center, right }
    var aligns: [Align]
    /// 第 0 行是表头；每行列数和 aligns 一样多
    var rows: [[String]]

    var cols: Int { aligns.count }

    static func parse(_ src: String) -> MDTable {
        let lines = src.components(separatedBy: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        let header = lines.first.map(MDTableRenderer.cells) ?? [""]
        let aligns: [Align] = (lines.count > 1 ? MDTableRenderer.cells(lines[1]) : []).map { c in
            let l = c.hasPrefix(":"), r = c.hasSuffix(":")
            return l && r ? .center : r ? .right : l ? .left : .none
        }
        let n = max(header.count, aligns.count, 1)
        func fit(_ r: [String]) -> [String] { (0..<n).map { $0 < r.count ? r[$0] : "" } }
        return MDTable(aligns: (0..<n).map { $0 < aligns.count ? aligns[$0] : .none },
                       rows: [fit(header)] + lines.dropFirst(2).map { fit(MDTableRenderer.cells($0)) })
    }

    /// 单元格写回 Markdown：换行变空格，没转义的「|」转义
    static func escape(_ s: String) -> String {
        var out = ""
        var prev: Character = " "
        for ch in s.replacingOccurrences(of: "\r\n", with: " ").replacingOccurrences(of: "\n", with: " ") {
            if ch == "|" && prev != "\\" { out.append("\\") }
            out.append(ch)
            prev = ch
        }
        return out.trimmingCharacters(in: .whitespaces)
    }

    var markdown: String {
        let sep = aligns.map { a -> String in
            switch a { case .center: return ":---:"; case .right: return "---:"; case .left: return ":---"; case .none: return "---" }
        }
        func line(_ cells: [String]) -> String { "| " + cells.map(Self.escape).joined(separator: " | ") + " |" }
        return ([line(rows[0]), "| " + sep.joined(separator: " | ") + " |"] + rows.dropFirst().map(line)).joined(separator: "\n")
    }

    mutating func insertRow(at i: Int) { rows.insert(Array(repeating: "", count: cols), at: max(1, min(i, rows.count))) }
    mutating func deleteRow(_ r: Int) {
        guard r >= 1, r < rows.count else { return }
        rows.remove(at: r)
        if rows.count == 1 { rows.append(Array(repeating: "", count: cols)) }
    }
    mutating func insertCol(at i: Int) {
        let c = max(0, min(i, cols))
        aligns.insert(.none, at: c)
        for r in rows.indices { rows[r].insert("", at: c) }
    }
    mutating func deleteCol(_ c: Int) {
        guard cols > 1, c >= 0, c < cols else { return }
        aligns.remove(at: c)
        for r in rows.indices { rows[r].remove(at: c) }
    }

    /// 新插入的空表格：3 列、2 行数据
    static func blank(cols: Int = 3, rows: Int = 2) -> String {
        MDTable(aligns: Array(repeating: .none, count: cols),
                rows: [(1...cols).map { "列 \($0)" }] + Array(repeating: Array(repeating: "", count: cols), count: rows)).markdown
    }
}

/// 表格编辑器的数据（编辑器关掉时由编辑器写回笔记）
final class TableEditModel: ObservableObject {
    @Published var table: MDTable
    var cancelled = false
    var wantsRaw = false
    let start: (r: Int, c: Int)
    init(_ t: MDTable, start: (Int, Int)) { table = t; self.start = (r: start.0, c: start.1) }
}

struct TableCell: Hashable { var r: Int; var c: Int }

struct TableEditorView: View {
    @ObservedObject var model: TableEditModel
    var close: () -> Void
    @FocusState private var focus: TableCell?
    @State private var cur = TableCell(r: 0, c: 0)

    private var t: MDTable { model.table }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                actions
                Divider()
                ScrollView([.horizontal, .vertical]) {
                    grid.padding(16)
                }
            }
            .navigationTitle("编辑表格")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { model.cancelled = true; close() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { close() }.bold()
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Button { move(-1) } label: { Image(systemName: "chevron.left") }.accessibilityLabel("上一格")
                    Button { move(1) } label: { Image(systemName: "chevron.right") }.accessibilityLabel("下一格")
                    Spacer()
                    Button("加一行") { addRow() }
                }
            }
        }
        .onAppear {
            cur = TableCell(r: min(model.start.r, t.rows.count - 1), c: min(model.start.c, t.cols - 1))
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { focus = cur }
        }
        .onChange(of: focus) { _, f in if let f { cur = f } }
    }

    private var actions: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                bar(String(localized: "＋行"), String(localized: "在这一行下面加一行")) { addRow() }
                bar(String(localized: "＋列"), String(localized: "在这一列右边加一列")) { model.table.insertCol(at: cur.c + 1); refocus(TableCell(r: cur.r, c: cur.c + 1)) }
                bar(String(localized: "删行"), String(localized: "删掉这一行"), danger: true, disabled: cur.r == 0) {
                    model.table.deleteRow(cur.r); refocus(TableCell(r: min(cur.r, t.rows.count - 1), c: cur.c))
                }
                bar(String(localized: "删列"), String(localized: "删掉这一列"), danger: true, disabled: t.cols <= 1) {
                    model.table.deleteCol(cur.c); refocus(TableCell(r: cur.r, c: min(cur.c, t.cols - 1)))
                }
                Divider().frame(height: 18)
                align(.left, "text.alignleft", String(localized: "这一列左对齐"))
                align(.center, "text.aligncenter", String(localized: "这一列居中"))
                align(.right, "text.alignright", String(localized: "这一列右对齐"))
                Divider().frame(height: 18)
                bar(String(localized: "原文"), String(localized: "编辑表格的 Markdown 原文")) { model.wantsRaw = true; close() }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
    }

    private func bar(_ title: String, _ hint: String, danger: Bool = false, disabled: Bool = false, _ run: @escaping () -> Void) -> some View {
        Button(title, action: run)
            .font(.footnote)
            .buttonStyle(.bordered)
            .tint(danger ? .red : .primary)
            .disabled(disabled)
            .accessibilityHint(hint)
    }

    private func align(_ a: MDTable.Align, _ icon: String, _ hint: String) -> some View {
        let on = cur.c < t.cols && t.aligns[cur.c] == a
        return Button {
            guard cur.c < t.cols else { return }
            model.table.aligns[cur.c] = on ? .none : a
        } label: { Image(systemName: icon) }
            .font(.footnote)
            .buttonStyle(.bordered)
            .tint(on ? .accentColor : .primary)
            .accessibilityLabel(hint)
            .accessibilityAddTraits(on ? .isSelected : [])
    }

    private var grid: some View {
        Grid(horizontalSpacing: 0, verticalSpacing: 0) {
            ForEach(t.rows.indices, id: \.self) { r in
                GridRow {
                    ForEach(0..<t.cols, id: \.self) { c in cell(r, c) }
                }
            }
        }
        .overlay(Rectangle().stroke(Theme.hairline, lineWidth: 1))
    }

    private func cell(_ r: Int, _ c: Int) -> some View {
        let id = TableCell(r: r, c: c)
        let a = t.aligns[c]
        return TextField(r == 0 ? String(localized: "表头") : "", text: Binding(
            get: { r < model.table.rows.count && c < model.table.cols ? model.table.rows[r][c] : "" },
            set: { v in
                guard r < model.table.rows.count, c < model.table.cols else { return }
                model.table.rows[r][c] = v.replacingOccurrences(of: "\n", with: " ")
            }))
            .font(r == 0 ? .body.weight(.semibold) : .body)
            .multilineTextAlignment(a == .center ? .center : a == .right ? .trailing : .leading)
            .submitLabel(.next)
            .onSubmit { move(1, grow: true) }
            .focused($focus, equals: id)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(minWidth: 96, maxWidth: 240)
            .background(r == 0 ? Theme.codeBackground : Color.clear)
            .overlay(Rectangle().stroke(Theme.hairline, lineWidth: 0.5))
            .overlay(Rectangle().stroke(cur == id && focus != nil ? Color.accentColor : .clear, lineWidth: 2))
    }

    /// 上一格 / 下一格（行末接下一行）；grow：最后一格再往后就加一行
    private func move(_ d: Int, grow: Bool = false) {
        let idx = cur.r * t.cols + cur.c + d
        if idx < 0 { return }
        if idx >= t.rows.count * t.cols {
            if grow { addRow() }
            return
        }
        refocus(TableCell(r: idx / t.cols, c: idx % t.cols))
    }

    private func addRow() {
        model.table.insertRow(at: cur.r + 1)
        refocus(TableCell(r: cur.r + 1, c: min(cur.c, t.cols - 1)))
    }

    private func refocus(_ c: TableCell) {
        cur = c
        DispatchQueue.main.async { focus = c }
    }
}

/// 代码块第一行：「语言 ⌄」和「复制」（画成一张图，点哪一边由编辑器判断）
enum MDCodeHeadRenderer {
    static let languages: [(String, String)] = [
        ("", String(localized: "纯文本")), ("js", "JavaScript"), ("ts", "TypeScript"), ("python", "Python"), ("java", "Java"), ("go", "Go"), ("rust", "Rust"),
        ("c", "C"), ("cpp", "C++"), ("csharp", "C#"), ("swift", "Swift"), ("kotlin", "Kotlin"), ("php", "PHP"), ("ruby", "Ruby"),
        ("sql", "SQL"), ("bash", "Shell"), ("json", "JSON"), ("yaml", "YAML"), ("xml", "XML"), ("html", "HTML"), ("css", "CSS"),
        ("svg", "SVG"), ("markdown", "Markdown"), ("mermaid", String(localized: "Mermaid 图")),
    ]
    /// 右边「复制」的宽度（点在这一段算复制）
    static let copyWidth: CGFloat = 64
    private static let cache = NSCache<NSString, UIImage>()

    static func label(_ lang: String) -> String {
        languages.first { $0.0 == lang.lowercased() }?.1 ?? lang
    }

    static func image(lang: String, width: CGFloat, base: CGFloat, traits: UITraitCollection) -> UIImage {
        let dark = traits.userInterfaceStyle == .dark
        let key = "\(lang)#\(Int(width))#\(base)#\(dark)" as NSString
        if let img = cache.object(forKey: key) { return img }
        let h = ceil(base * 1.9)
        let size = base * 0.78
        let font = UIFont.systemFont(ofSize: size, weight: .medium)
        let bg = UIColor(Theme.codeBackground).resolvedColor(with: traits)
        let ink = UIColor(Theme.secondaryInk).resolvedColor(with: traits)
        let line = UIColor(Theme.hairline).resolvedColor(with: traits)
        let fmt = UIGraphicsImageRendererFormat()
        fmt.scale = UIScreen.main.scale
        let img = UIGraphicsImageRenderer(size: CGSize(width: width, height: h), format: fmt).image { ctx in
            bg.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: h))
            let name = NSAttributedString(string: label(lang) + "  ⌄", attributes: [.font: font, .foregroundColor: ink])
            let ns = name.size()
            let pill = CGRect(x: 8, y: (h - ns.height - 8) / 2, width: ns.width + 16, height: ns.height + 8)
            let path = UIBezierPath(roundedRect: pill, cornerRadius: 6)
            UIColor.systemBackground.resolvedColor(with: traits).withAlphaComponent(0.6).setFill()
            path.fill()
            line.setStroke()
            path.lineWidth = 1
            path.stroke()
            name.draw(at: CGPoint(x: pill.minX + 8, y: pill.minY + 4))
            let copy = NSAttributedString(string: String(localized: "复制"), attributes: [.font: font, .foregroundColor: ink])
            let cs = copy.size()
            copy.draw(at: CGPoint(x: width - copyWidth + (copyWidth - cs.width) / 2, y: (h - cs.height) / 2))
        }
        cache.setObject(img, forKey: key)
        return img
    }
}

/// 表格图片里每一列的宽、每一行的高（点表格时按它找出点的是哪一格）
final class TableGeometry: NSObject {
    let widths: [CGFloat]
    let heights: [CGFloat]
    init(widths: [CGFloat], heights: [CGFloat]) { self.widths = widths; self.heights = heights }
    private static let byImage = NSMapTable<UIImage, TableGeometry>.weakToStrongObjects()
    static func set(_ g: TableGeometry, for img: UIImage) { byImage.setObject(g, forKey: img) }
    static func of(_ img: UIImage) -> TableGeometry? { byImage.object(forKey: img) }

    /// 图片里的点 → (行, 列)
    func cell(at p: CGPoint) -> (Int, Int) {
        var y: CGFloat = 0, r = heights.count - 1
        for (i, h) in heights.enumerated() { y += h; if p.y < y { r = i; break } }
        var x: CGFloat = 0, c = widths.count - 1
        for (i, w) in widths.enumerated() { x += w; if p.x < x { c = i; break } }
        return (max(r, 0), max(c, 0))
    }
}
