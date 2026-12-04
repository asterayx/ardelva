import Foundation

/// 生成 Excel (.xlsx)。单元格可以是数字、布尔、文本或以 = 开头的公式；第一行可作为加粗表头并冻结。
enum XlsxWriter {
    struct Sheet {
        var name: String
        var rows: [[Any]]
        var header = true
    }

    static func make(_ input: [Sheet], title: String) -> Data {
        let sheets = uniqueNames(input.isEmpty ? [Sheet(name: "Sheet1", rows: [])] : input)
        var zip = ZipWriter()
        zip.add("[Content_Types].xml", contentTypes(sheets.count))
        zip.add("_rels/.rels", rootRels)
        zip.add("docProps/core.xml", OfficeCommon.coreXML(title: title))
        zip.add("xl/workbook.xml", workbook(sheets))
        zip.add("xl/_rels/workbook.xml.rels", workbookRels(sheets.count))
        zip.add("xl/styles.xml", styles)
        for (i, s) in sheets.enumerated() {
            zip.add("xl/worksheets/sheet\(i + 1).xml", sheetXML(s))
        }
        return zip.finish()
    }

    /// 从 Markdown 中取出所有表格，每个表格一个工作表，表名用表格前最近的标题
    static func sheets(fromMarkdown md: String) -> [Sheet] {
        var out: [Sheet] = []
        var lastHeading: String?
        for b in ExportMarkdown.parse(md) {
            switch b {
            case .heading(_, let runs): lastHeading = ExportMarkdown.plain(runs)
            case .table(let rows):
                out.append(Sheet(name: lastHeading ?? "表\(out.count + 1)",
                                 rows: rows.map { $0.map { ExportMarkdown.plain(ExportMarkdown.runs($0)) } }))
                lastHeading = nil
            default: break
            }
        }
        return out
    }

    static func columnName(_ index: Int) -> String {
        var n = index + 1
        var s = ""
        while n > 0 {
            let r = (n - 1) % 26
            s = String(UnicodeScalar(UInt8(65 + r))) + s
            n = (n - 1) / 26
        }
        return s
    }

    private static func uniqueNames(_ sheets: [Sheet]) -> [Sheet] {
        var used = Set<String>()
        return sheets.enumerated().map { i, s in
            var s = s
            var name = s.name.components(separatedBy: CharacterSet(charactersIn: "[]:*?/\\")).joined()
                .trimmingCharacters(in: CharacterSet(charactersIn: "' ").union(.whitespacesAndNewlines))
            if name.isEmpty { name = "Sheet\(i + 1)" }
            name = String(name.prefix(31))
            var candidate = name
            var k = 2
            while used.contains(candidate.lowercased()) {
                let suffix = " (\(k))"
                candidate = String(name.prefix(31 - suffix.count)) + suffix
                k += 1
            }
            used.insert(candidate.lowercased())
            s.name = candidate
            return s
        }
    }

    /// 估算显示宽度：中日韩字符算 2
    private static func displayWidth(_ s: String) -> Int {
        s.unicodeScalars.reduce(0) { $0 + ($1.value > 0x2E80 ? 2 : 1) }
    }

    private static func text(_ v: Any) -> String? {
        if v is NSNull { return nil }
        if let s = v as? String { return s }
        if let n = v as? NSNumber { return n.stringValue }
        return JSONText.string(v)
    }

    private static let numberPattern = "^-?(0|[1-9][0-9]{0,14})(\\.[0-9]+)?$"

    private static func cell(_ v: Any, ref: String, style: Int) -> String {
        let s = style > 0 ? " s=\"\(style)\"" : ""
        if v is NSNull { return "" }
        if let n = v as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() {
                return "<c r=\"\(ref)\" t=\"b\"\(s)><v>\(n.boolValue ? 1 : 0)</v></c>"
            }
            let d = n.doubleValue
            guard d.isFinite else { return "" }
            return "<c r=\"\(ref)\"\(s)><v>\(n.stringValue)</v></c>"
        }
        guard let str = text(v), !str.isEmpty else { return "" }
        if str.hasPrefix("="), str.count > 1 {
            return "<c r=\"\(ref)\"\(s)><f>\(ExportMarkdown.xmlEscape(String(str.dropFirst())))</f></c>"
        }
        if str.range(of: numberPattern, options: .regularExpression) != nil {
            return "<c r=\"\(ref)\"\(s)><v>\(str)</v></c>"
        }
        return "<c r=\"\(ref)\" t=\"inlineStr\"\(s)><is><t xml:space=\"preserve\">\(ExportMarkdown.xmlEscape(str))</t></is></c>"
    }

    private static func sheetXML(_ sheet: Sheet) -> String {
        let rows = Array(sheet.rows.prefix(100_000))
        let cols = min(rows.map(\.count).max() ?? 0, 16384)
        var widths = Array(repeating: 8, count: cols)
        for row in rows.prefix(500) {
            for (c, v) in row.prefix(cols).enumerated() {
                if let t = text(v) { widths[c] = max(widths[c], min(60, displayWidth(t) + 2)) }
            }
        }

        var s = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        """
        if sheet.header && rows.count > 1 {
            s += "<sheetViews><sheetView workbookViewId=\"0\"><pane ySplit=\"1\" topLeftCell=\"A2\" activePane=\"bottomLeft\" state=\"frozen\"/></sheetView></sheetViews>"
        } else {
            s += "<sheetViews><sheetView workbookViewId=\"0\"/></sheetViews>"
        }
        s += "<sheetFormatPr defaultRowHeight=\"16\"/>"
        if cols > 0 {
            s += "<cols>"
            for (i, w) in widths.enumerated() {
                s += "<col min=\"\(i + 1)\" max=\"\(i + 1)\" width=\"\(w)\" customWidth=\"1\"/>"
            }
            s += "</cols>"
        }
        s += "<sheetData>"
        for (r, row) in rows.enumerated() {
            s += "<row r=\"\(r + 1)\">"
            let style = sheet.header && r == 0 ? 1 : 0
            for (c, v) in row.prefix(cols).enumerated() {
                s += cell(v, ref: "\(columnName(c))\(r + 1)", style: style)
            }
            s += "</row>"
        }
        s += "</sheetData><pageMargins left=\"0.7\" right=\"0.7\" top=\"0.75\" bottom=\"0.75\" header=\"0.3\" footer=\"0.3\"/></worksheet>"
        return s
    }

    private static func contentTypes(_ n: Int) -> String {
        var s = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
        """
        for i in 1...n {
            s += "<Override PartName=\"/xl/worksheets/sheet\(i).xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>"
        }
        return s + "</Types>"
    }

    private static let rootRels = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>
    """

    private static func workbook(_ sheets: [Sheet]) -> String {
        var s = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>
        """
        for (i, sh) in sheets.enumerated() {
            s += "<sheet name=\"\(ExportMarkdown.xmlEscape(sh.name))\" sheetId=\"\(i + 1)\" r:id=\"rId\(i + 1)\"/>"
        }
        return s + "</sheets><calcPr calcId=\"191029\" fullCalcOnLoad=\"1\"/></workbook>"
    }

    private static func workbookRels(_ n: Int) -> String {
        var s = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        """
        for i in 1...n {
            s += "<Relationship Id=\"rId\(i)\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet\(i).xml\"/>"
        }
        s += "<Relationship Id=\"rId\(n + 1)\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/>"
        return s + "</Relationships>"
    }

    private static let styles = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEDEFF3"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>
    """
}
