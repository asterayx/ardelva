import Foundation

/// Markdown → Word (.docx)：标题、段落、粗斜体、链接、有序/无序列表（真正的 Word 编号）、引用、代码块、表格、分隔线。
enum DocxWriter {
    static func make(markdown: String, title: String) -> Data {
        var w = Builder()
        for b in ExportMarkdown.parse(markdown) { w.add(b) }
        var zip = ZipWriter()
        zip.add("[Content_Types].xml", contentTypes)
        zip.add("_rels/.rels", rootRels)
        zip.add("docProps/core.xml", OfficeCommon.coreXML(title: title))
        zip.add("word/document.xml", w.documentXML())
        zip.add("word/styles.xml", styles)
        zip.add("word/numbering.xml", w.numberingXML())
        zip.add("word/_rels/document.xml.rels", w.relsXML())
        return zip.finish()
    }

    private struct Builder {
        var body = ""
        var links: [String] = []
        /// 每个有序列表一个 numId（从 2 开始，1 给无序列表）
        var orderedNums: [Int: Int] = [:]
        var lastWasTable = false

        mutating func add(_ b: ExportBlock) {
            lastWasTable = false
            switch b {
            case .heading(let level, let runs):
                body += para(style: "Heading\(level)", runs)
            case .paragraph(let runs):
                body += para(style: nil, runs)
            case .listItem(let ordered, let level, let runs, let listID):
                let numId: Int
                if ordered {
                    if orderedNums[listID] == nil { orderedNums[listID] = orderedNums.count + 2 }
                    numId = orderedNums[listID]!
                } else {
                    numId = 1
                }
                let ppr = "<w:pStyle w:val=\"ListParagraph\"/><w:numPr><w:ilvl w:val=\"\(level)\"/><w:numId w:val=\"\(numId)\"/></w:numPr>"
                body += "<w:p><w:pPr>\(ppr)</w:pPr>\(xmlRuns(runs))</w:p>"
            case .quote(let runs):
                body += para(style: "Quote", runs)
            case .code(let text):
                let lines = text.components(separatedBy: "\n")
                for (i, line) in lines.enumerated() {
                    // 代码块最后一行后面留点空
                    let spacing = i == lines.count - 1 ? "<w:spacing w:after=\"160\"/>" : ""
                    body += "<w:p><w:pPr><w:pStyle w:val=\"Code\"/>\(spacing)</w:pPr>\(textRun(line, rpr: ""))</w:p>"
                }
            case .rule:
                body += "<w:p><w:pPr><w:pBdr><w:bottom w:val=\"single\" w:sz=\"6\" w:space=\"1\" w:color=\"A0A0A0\"/></w:pBdr></w:pPr></w:p>"
            case .table(let rows):
                body += table(rows)
                lastWasTable = true
            }
        }

        mutating func para(style: String?, _ runs: [ExportRun]) -> String {
            let ppr = style.map { "<w:pPr><w:pStyle w:val=\"\($0)\"/></w:pPr>" } ?? ""
            return "<w:p>\(ppr)\(xmlRuns(runs))</w:p>"
        }

        mutating func xmlRuns(_ runs: [ExportRun]) -> String {
            var s = ""
            for r in runs {
                var rpr = ""
                if r.code { rpr += "<w:rFonts w:ascii=\"Menlo\" w:hAnsi=\"Menlo\"/>" }
                if r.bold { rpr += "<w:b/>" }
                if r.italic { rpr += "<w:i/>" }
                if r.code { rpr += "<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"F2F2F2\"/>" }
                if let link = r.link, URL(string: link)?.scheme != nil {
                    links.append(link)
                    s += "<w:hyperlink r:id=\"rIdL\(links.count)\" w:history=\"1\">"
                        + textRun(r.text, rpr: "<w:rStyle w:val=\"Hyperlink\"/>" + rpr) + "</w:hyperlink>"
                } else {
                    s += textRun(r.text, rpr: rpr)
                }
            }
            return s
        }

        /// 换行写成 <w:br/>
        func textRun(_ text: String, rpr: String) -> String {
            let parts = text.components(separatedBy: "\n").map {
                "<w:t xml:space=\"preserve\">\(ExportMarkdown.xmlEscape($0))</w:t>"
            }
            return "<w:r>" + (rpr.isEmpty ? "" : "<w:rPr>\(rpr)</w:rPr>") + parts.joined(separator: "<w:br/>") + "</w:r>"
        }

        mutating func table(_ rows: [[String]]) -> String {
            let cols = max(1, rows.map(\.count).max() ?? 1)
            let width = 9000 / cols   // A4 版心约 9000 dxa
            var s = "<w:tbl><w:tblPr><w:tblStyle w:val=\"TableGrid\"/><w:tblW w:w=\"5000\" w:type=\"pct\"/><w:tblLook w:val=\"04A0\" w:firstRow=\"1\" w:lastRow=\"0\" w:firstColumn=\"0\" w:lastColumn=\"0\" w:noHBand=\"0\" w:noVBand=\"1\"/></w:tblPr><w:tblGrid>"
            s += String(repeating: "<w:gridCol w:w=\"\(width)\"/>", count: cols)
            s += "</w:tblGrid>"
            for (ri, row) in rows.enumerated() {
                s += "<w:tr>" + (ri == 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : "")
                for ci in 0..<cols {
                    var runs = ExportMarkdown.runs(ci < row.count ? row[ci] : "")
                    if ri == 0 { runs = runs.map { var r = $0; r.bold = true; return r } }
                    let shade = ri == 0 ? "<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"EDEFF3\"/>" : ""
                    s += "<w:tc><w:tcPr><w:tcW w:w=\"\(width)\" w:type=\"dxa\"/>\(shade)</w:tcPr><w:p><w:pPr><w:spacing w:after=\"0\"/></w:pPr>\(xmlRuns(runs))</w:p></w:tc>"
                }
                s += "</w:tr>"
            }
            return s + "</w:tbl>"
        }

        func documentXML() -> String {
            // 表格不能是正文最后一个元素，后面补一个空段落
            let tail = lastWasTable || body.isEmpty ? "<w:p/>" : ""
            return """
            <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
            <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>\(body)\(tail)<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>
            """
        }

        func relsXML() -> String {
            var s = """
            <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
            <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
            """
            for (i, l) in links.enumerated() {
                s += "<Relationship Id=\"rIdL\(i + 1)\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink\" Target=\"\(ExportMarkdown.xmlEscape(l))\" TargetMode=\"External\"/>"
            }
            return s + "</Relationships>"
        }

        func numberingXML() -> String {
            let bullets = ["•", "◦", "▪", "•"]
            var s = """
            <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
            <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>
            """
            for l in 0..<4 {
                s += "<w:lvl w:ilvl=\"\(l)\"><w:start w:val=\"1\"/><w:numFmt w:val=\"bullet\"/><w:lvlText w:val=\"\(bullets[l])\"/><w:lvlJc w:val=\"left\"/><w:pPr><w:ind w:left=\"\(420 * (l + 1))\" w:hanging=\"420\"/></w:pPr><w:rPr><w:rFonts w:ascii=\"Arial\" w:hAnsi=\"Arial\"/></w:rPr></w:lvl>"
            }
            s += "</w:abstractNum><w:abstractNum w:abstractNumId=\"1\"><w:multiLevelType w:val=\"hybridMultilevel\"/>"
            let fmts = ["decimal", "lowerLetter", "lowerRoman", "decimal"]
            for l in 0..<4 {
                s += "<w:lvl w:ilvl=\"\(l)\"><w:start w:val=\"1\"/><w:numFmt w:val=\"\(fmts[l])\"/><w:lvlText w:val=\"%\(l + 1).\"/><w:lvlJc w:val=\"left\"/><w:pPr><w:ind w:left=\"\(420 * (l + 1))\" w:hanging=\"420\"/></w:pPr></w:lvl>"
            }
            s += "</w:abstractNum><w:num w:numId=\"1\"><w:abstractNumId w:val=\"0\"/></w:num>"
            for numId in orderedNums.values.sorted() {
                s += "<w:num w:numId=\"\(numId)\"><w:abstractNumId w:val=\"1\"/><w:lvlOverride w:ilvl=\"0\"><w:startOverride w:val=\"1\"/></w:lvlOverride></w:num>"
            }
            return s + "</w:numbering>"
        }
    }

    static let contentTypes = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>
    """

    static let rootRels = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>
    """

    static let styles = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="Microsoft YaHei" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="312" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="160"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3A5F"/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3A5F"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="100"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading5"><w:name w:val="heading 5"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="4"/></w:pPr><w:rPr><w:b/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading6"><w:name w:val="heading 6"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="5"/></w:pPr><w:rPr><w:b/><w:i/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="C8CDD6"/></w:pBdr><w:ind w:left="360"/></w:pPr><w:rPr><w:color w:val="595959"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Menlo" w:hAnsi="Menlo" w:cs="Menlo"/><w:sz w:val="19"/></w:rPr></w:style><w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style><w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style><w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:left w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:right w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/></w:tblBorders><w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>
    """
}

enum OfficeCommon {
    static func coreXML(title: String) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        let now = f.string(from: Date())
        return """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>\(ExportMarkdown.xmlEscape(title))</dc:title><dc:creator>Ardelva</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">\(now)</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">\(now)</dcterms:modified></cp:coreProperties>
        """
    }
}
