import Foundation

/// 把 Word / Excel / PowerPoint（docx / xlsx / pptx）转换成 Markdown 文本，并取出内嵌图片。
enum OfficeExtractor {
    struct Output {
        var markdown: String
        var images: [(name: String, data: Data)]
        var summary: String
    }

    static let maxRowsPerSheet = 2000

    static func extract(_ data: Data, ext: String) throws -> Output {
        let zip = try ZipReader(data: data)
        switch ext {
        case "docx": return try docx(zip)
        case "xlsx": return try xlsx(zip)
        case "pptx": return try pptx(zip)
        default: throw ToolError.message(String(localized: "不支持的 Office 格式：\(ext)"))
        }
    }

    // MARK: - Word

    static func docx(_ zip: ZipReader) throws -> Output {
        guard let xml = zip.read("word/document.xml") else { throw ToolError.message(String(localized: "不是有效的 Word 文档")) }
        var out: [String] = []
        var para = "", style = "", isList = false, inText = false
        var tableDepth = 0
        var rows: [[String]] = [], row: [String] = [], cell = ""
        var paraCount = 0, tableCount = 0

        XMLWalker.walk(xml, start: { name, attrs in
            switch name {
            case "w:p": para = ""; style = ""; isList = false
            case "w:pStyle": style = attrs["w:val"] ?? ""
            case "w:numPr": isList = true
            case "w:t": inText = true
            case "w:tab": para += "\t"
            case "w:br", "w:cr": para += "\n"
            case "w:tbl":
                tableDepth += 1
                if tableDepth == 1 { rows = [] }
            case "w:tr": if tableDepth == 1 { row = [] }
            case "w:tc": if tableDepth == 1 { cell = "" }
            default: break
            }
        }, end: { name in
            switch name {
            case "w:t": inText = false
            case "w:p":
                let t = para.trimmingCharacters(in: .whitespaces)
                guard !t.isEmpty else { break }
                if tableDepth > 0 {
                    cell += (cell.isEmpty ? "" : " ") + t
                } else {
                    paraCount += 1
                    out.append(headingPrefix(style, isList) + t)
                }
            case "w:tc": if tableDepth == 1 { row.append(cell) }
            case "w:tr": if tableDepth == 1 { rows.append(row) }
            case "w:tbl":
                if tableDepth == 1 {
                    tableCount += 1
                    out.append(markdownTable(rows))
                }
                tableDepth -= 1
            default: break
            }
        }, text: { s in
            if inText { para += s }
        })

        let images = mediaFiles(zip, prefix: "word/media/")
        return Output(markdown: out.joined(separator: "\n\n"),
                      images: images,
                      summary: String(localized: "Word · \(paraCount) 段 · \(tableCount) 个表格 · \(images.count) 张图片"))
    }

    /// Word 样式 → Markdown 标题。英文模板是 Heading1，中文模板常是 "1"、"2"
    private static func headingPrefix(_ style: String, _ isList: Bool) -> String {
        let s = style.lowercased()
        if s == "title" { return "# " }
        let digits = s.hasPrefix("heading") ? String(s.dropFirst(7)) : s
        if let n = Int(digits), (1...6).contains(n) { return String(repeating: "#", count: min(n + 1, 6)) + " " }
        return isList ? "- " : ""
    }

    // MARK: - PowerPoint

    static func pptx(_ zip: ZipReader) throws -> Output {
        let slides = slideOrder(zip)
        guard !slides.isEmpty else { throw ToolError.message(String(localized: "不是有效的 PowerPoint 文档")) }
        var out: [String] = []
        var images: [(name: String, data: Data)] = []

        for (i, path) in slides.enumerated() {
            guard let xml = zip.read(path) else { continue }
            var section = "## 第 \(i + 1) 页\n" + paragraphs(xml, tag: "a:p", textTag: "a:t", breakTag: "a:br").joined(separator: "\n")

            let dir = (path as NSString).deletingLastPathComponent
            let relsPath = dir + "/_rels/" + (path as NSString).lastPathComponent + ".rels"
            var imageIndex = 0
            for rel in relationships(zip, relsPath) {
                let target = resolve(base: dir, target: rel.target)
                if rel.type.hasSuffix("/notesSlide"), let notesXML = zip.read(target) {
                    let notes = paragraphs(notesXML, tag: "a:p", textTag: "a:t", breakTag: "a:br")
                        .filter { Int($0) == nil } // 去掉页码占位
                    if !notes.isEmpty { section += "\n> 备注：" + notes.joined(separator: " ") }
                } else if rel.type.hasSuffix("/image"), let d = zip.read(target) {
                    imageIndex += 1
                    images.append((name: "第\(i + 1)页-图\(imageIndex)", data: d))
                    section += "\n[图片：第\(i + 1)页-图\(imageIndex)]"
                }
            }
            out.append(section)
        }
        return Output(markdown: out.joined(separator: "\n\n"),
                      images: images,
                      summary: String(localized: "PPT · \(slides.count) 页 · \(images.count) 张图片"))
    }

    /// 按 presentation.xml 中的实际顺序排列幻灯片（文件名编号不代表播放顺序）
    private static func slideOrder(_ zip: ZipReader) -> [String] {
        let rels = relationships(zip, "ppt/_rels/presentation.xml.rels")
        var byID: [String: String] = [:]
        for r in rels { byID[r.id] = resolve(base: "ppt", target: r.target) }
        var ordered: [String] = []
        if let pres = zip.read("ppt/presentation.xml") {
            XMLWalker.walk(pres, start: { name, attrs in
                if name == "p:sldId", let rid = attrs["r:id"], let path = byID[rid] { ordered.append(path) }
            })
        }
        if !ordered.isEmpty { return ordered }
        // 退而求其次：按文件名编号排序
        return zip.names
            .filter { $0.hasPrefix("ppt/slides/slide") && $0.hasSuffix(".xml") }
            .sorted { number(in: $0) < number(in: $1) }
    }

    // MARK: - Excel

    static func xlsx(_ zip: ZipReader) throws -> Output {
        guard let workbook = zip.read("xl/workbook.xml") else { throw ToolError.message(String(localized: "不是有效的 Excel 文档")) }
        let shared = sharedStrings(zip)
        let dateStyles = dateStyleIndexes(zip)

        var sheets: [(name: String, rid: String, hidden: Bool)] = []
        XMLWalker.walk(workbook, start: { name, attrs in
            if name == "sheet", let rid = attrs["r:id"] {
                sheets.append((attrs["name"] ?? "Sheet", rid, attrs["state"] == "hidden"))
            }
        })
        var targets: [String: String] = [:]
        for r in relationships(zip, "xl/_rels/workbook.xml.rels") { targets[r.id] = resolve(base: "xl", target: r.target) }

        var out: [String] = []
        for sheet in sheets {
            guard let path = targets[sheet.rid], let xml = zip.read(path) else { continue }
            let rows = sheetRows(xml, shared: shared, dateStyles: dateStyles)
            let shown = Array(rows.prefix(maxRowsPerSheet))
            let cols = shown.map(\.count).max() ?? 0
            var header = "## 工作表：\(sheet.name)（\(rows.count) 行 × \(cols) 列"
            if sheet.hidden { header += "，隐藏" }
            if rows.count > shown.count { header += "，只显示前 \(shown.count) 行" }
            header += "）"
            out.append(header + "\n" + (shown.isEmpty ? "（空）" : markdownTable(shown)))
        }
        return Output(markdown: out.joined(separator: "\n\n"),
                      images: mediaFiles(zip, prefix: "xl/media/"),
                      summary: String(localized: "Excel · \(sheets.count) 个工作表"))
    }

    private static func sharedStrings(_ zip: ZipReader) -> [String] {
        guard let xml = zip.read("xl/sharedStrings.xml") else { return [] }
        var result: [String] = []
        var cur = "", inT = false, inPhonetic = false
        XMLWalker.walk(xml, start: { name, _ in
            switch name {
            case "si": cur = ""
            case "t": inT = true
            case "rPh": inPhonetic = true
            default: break
            }
        }, end: { name in
            switch name {
            case "t": inT = false
            case "rPh": inPhonetic = false
            case "si": result.append(cur)
            default: break
            }
        }, text: { s in
            if inT && !inPhonetic { cur += s }
        })
        return result
    }

    /// 找出哪些单元格样式是日期格式（Excel 里日期存成数字，只能靠样式判断）
    private static func dateStyleIndexes(_ zip: ZipReader) -> Set<Int> {
        guard let xml = zip.read("xl/styles.xml") else { return [] }
        var customDate: Set<Int> = []
        var xfFormats: [Int] = []
        var inCellXfs = false
        XMLWalker.walk(xml, start: { name, attrs in
            switch name {
            case "numFmt":
                if let id = Int(attrs["numFmtId"] ?? ""), let code = attrs["formatCode"], isDateFormat(code) {
                    customDate.insert(id)
                }
            case "cellXfs": inCellXfs = true
            case "xf": if inCellXfs { xfFormats.append(Int(attrs["numFmtId"] ?? "") ?? 0) }
            default: break
            }
        }, end: { name in
            if name == "cellXfs" { inCellXfs = false }
        })
        let builtin: Set<Int> = Set(14...22).union(27...36).union(45...47).union(50...58)
        var result: Set<Int> = []
        for (i, fmt) in xfFormats.enumerated() where builtin.contains(fmt) || customDate.contains(fmt) {
            result.insert(i)
        }
        return result
    }

    private static func isDateFormat(_ code: String) -> Bool {
        var f = code.lowercased()
        f = f.replacingOccurrences(of: "\\[[^\\]]*\\]", with: "", options: .regularExpression)
        f = f.replacingOccurrences(of: "\"[^\"]*\"", with: "", options: .regularExpression)
        return f.contains("y") || f.contains("d") || f.contains("年") || f.contains("月") || f.contains("日")
    }

    private static func sheetRows(_ xml: Data, shared: [String], dateStyles: Set<Int>) -> [[String]] {
        var rows: [[String]] = []
        var cells: [Int: String] = [:]
        var ref = "", type = "", style = 0, value = "", formula = ""
        var inValue = false, inFormula = false, nextCol = 1

        XMLWalker.walk(xml, start: { name, attrs in
            switch name {
            case "row": cells = [:]; nextCol = 1
            case "c":
                ref = attrs["r"] ?? ""
                type = attrs["t"] ?? ""
                style = Int(attrs["s"] ?? "") ?? 0
                value = ""
                formula = ""
            case "v", "t": inValue = true
            case "f": inFormula = true
            default: break
            }
        }, end: { name in
            switch name {
            case "v", "t": inValue = false
            case "f": inFormula = false
            case "c":
                let col = columnIndex(ref) ?? nextCol
                nextCol = col + 1
                // 只有公式、没存算好的值：给出公式本身（与服务器 office.ts 一致）
                var text = cellText(value, type: type, isDate: dateStyles.contains(style), shared: shared)
                let f = formula.trimmingCharacters(in: .whitespacesAndNewlines)
                if text.isEmpty && !f.isEmpty { text = "=" + f }
                if !text.isEmpty { cells[col] = text }
            case "row":
                if let maxCol = cells.keys.max() {
                    rows.append((1...maxCol).map { cells[$0] ?? "" })
                } else {
                    rows.append([])
                }
            default: break
            }
        }, text: { s in
            if inValue { value += s } else if inFormula { formula += s }
        })
        while let last = rows.last, last.isEmpty { rows.removeLast() }
        return rows
    }

    private static func cellText(_ v: String, type: String, isDate: Bool, shared: [String]) -> String {
        switch type {
        case "s":
            guard let i = Int(v), i >= 0, i < shared.count else { return v }
            return shared[i]
        case "b": return v == "1" ? "TRUE" : "FALSE"
        case "inlineStr", "str", "e": return v
        default:
            guard let n = Double(v) else { return v }
            if isDate { return excelDate(n) }
            if n == n.rounded() && abs(n) < 1e15 { return String(Int(n)) }
            return String(format: "%.10g", n)
        }
    }

    private static func excelDate(_ serial: Double) -> String {
        let date = Date(timeIntervalSince1970: (serial - 25_569) * 86_400)
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = serial == serial.rounded() ? "yyyy-MM-dd" : "yyyy-MM-dd HH:mm"
        return f.string(from: date)
    }

    /// "AB12" → 28
    private static func columnIndex(_ ref: String) -> Int? {
        var n = 0
        for ch in ref.uppercased().unicodeScalars {
            guard ch.value >= 65 && ch.value <= 90 else { break }
            n = n * 26 + Int(ch.value - 64)
        }
        return n > 0 ? n : nil
    }

    // MARK: - 通用

    private struct Relationship {
        let id: String
        let type: String
        let target: String
    }

    private static func relationships(_ zip: ZipReader, _ path: String) -> [Relationship] {
        guard let xml = zip.read(path) else { return [] }
        var result: [Relationship] = []
        XMLWalker.walk(xml, start: { name, attrs in
            if name == "Relationship", let id = attrs["Id"], let target = attrs["Target"],
               attrs["TargetMode"] != "External" {
                result.append(Relationship(id: id, type: attrs["Type"] ?? "", target: target))
            }
        })
        return result
    }

    /// 把关系文件里的相对路径解析成包内路径："ppt/slides" + "../media/a.png" → "ppt/media/a.png"
    private static func resolve(base: String, target: String) -> String {
        if target.hasPrefix("/") { return String(target.dropFirst()) }
        var parts = base.split(separator: "/").map(String.init)
        for comp in target.split(separator: "/") {
            if comp == ".." { if !parts.isEmpty { parts.removeLast() } }
            else if comp != "." { parts.append(String(comp)) }
        }
        return parts.joined(separator: "/")
    }

    private static func paragraphs(_ xml: Data, tag: String, textTag: String, breakTag: String) -> [String] {
        var lines: [String] = []
        var para = "", inText = false
        XMLWalker.walk(xml, start: { name, _ in
            if name == tag { para = "" }
            else if name == textTag { inText = true }
            else if name == breakTag { para += "\n" }
        }, end: { name in
            if name == textTag { inText = false }
            else if name == tag {
                let t = para.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { lines.append(t) }
            }
        }, text: { s in
            if inText { para += s }
        })
        return lines
    }

    private static func mediaFiles(_ zip: ZipReader, prefix: String) -> [(name: String, data: Data)] {
        zip.names
            .filter { $0.hasPrefix(prefix) }
            .sorted { number(in: $0) < number(in: $1) }
            .compactMap { path in zip.read(path).map { (name: (path as NSString).lastPathComponent, data: $0) } }
    }

    private static func number(in s: String) -> Int {
        let digits = s.split(whereSeparator: { !$0.isNumber }).last.map(String.init) ?? ""
        return Int(digits) ?? 0
    }

    static func markdownTable(_ rows: [[String]]) -> String {
        let cols = rows.map(\.count).max() ?? 0
        guard cols > 0 else { return "" }
        func clean(_ s: String) -> String {
            s.replacingOccurrences(of: "|", with: "\\|")
                .replacingOccurrences(of: "\n", with: " ")
                .trimmingCharacters(in: .whitespaces)
        }
        func line(_ r: [String]) -> String {
            "| " + (0..<cols).map { $0 < r.count ? clean(r[$0]) : "" }.joined(separator: " | ") + " |"
        }
        var out = [line(rows[0]), "| " + Array(repeating: "---", count: cols).joined(separator: " | ") + " |"]
        out += rows.dropFirst().map(line)
        return out.joined(separator: "\n")
    }
}
