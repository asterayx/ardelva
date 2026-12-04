import Foundation

/// 生成 PowerPoint (.pptx)，16:9。第一页为封面（标题 + 副标题），其余为标题 + 要点。
enum PptxWriter {
    struct Slide {
        var title: String
        var subtitle: String?
        /// 要点；行首每两个空格缩进一级，支持 **粗体**
        var bullets: [String] = []
        var notes: String?
    }

    // 尺寸单位 EMU：1 英寸 = 914400
    private static let width = 12_192_000
    private static let height = 6_858_000
    private static let accent = "1F3A5F"
    private static let accent2 = "3D7DD8"

    static func make(_ slides: [Slide], title: String) -> Data {
        let list = slides.isEmpty ? [Slide(title: title)] : slides
        var zip = ZipWriter()
        zip.add("[Content_Types].xml", contentTypes(list.count))
        zip.add("_rels/.rels", rootRels)
        zip.add("docProps/core.xml", OfficeCommon.coreXML(title: title))
        zip.add("ppt/presentation.xml", presentation(list.count))
        zip.add("ppt/_rels/presentation.xml.rels", presentationRels(list.count))
        zip.add("ppt/presProps.xml", presProps)
        zip.add("ppt/viewProps.xml", viewProps)
        zip.add("ppt/tableStyles.xml", tableStyles)
        zip.add("ppt/theme/theme1.xml", theme)
        zip.add("ppt/slideMasters/slideMaster1.xml", master)
        zip.add("ppt/slideMasters/_rels/slideMaster1.xml.rels", masterRels)
        zip.add("ppt/slideLayouts/slideLayout1.xml", layout)
        zip.add("ppt/slideLayouts/_rels/slideLayout1.xml.rels", layoutRels)
        for (i, s) in list.enumerated() {
            let xml = i == 0 && s.bullets.isEmpty ? coverSlide(s) : contentSlide(s, number: i + 1)
            zip.add("ppt/slides/slide\(i + 1).xml", xml)
            zip.add("ppt/slides/_rels/slide\(i + 1).xml.rels", slideRels)
        }
        return zip.finish()
    }

    /// Markdown → 幻灯片：# 为封面标题，## 开始新的一页，列表项和段落成为要点。
    /// 没有 ## 时按 # 分页。
    static func slides(fromMarkdown md: String, title: String) -> [Slide] {
        let blocks = ExportMarkdown.parse(md)
        let headingLevels = blocks.compactMap { b -> Int? in
            if case .heading(let l, _) = b { return l }
            return nil
        }
        // 分页用的标题级别：有二级标题用二级，否则用最高级别
        let splitLevel = headingLevels.contains(2) ? 2 : (headingLevels.min() ?? 2)
        var slides: [Slide] = []
        var current: Slide?
        var cover: Slide?

        func push() { if let c = current { slides.append(c) }; current = nil }

        for b in blocks {
            switch b {
            case .heading(let level, let runs):
                let t = ExportMarkdown.plain(runs)
                if level < splitLevel {
                    if cover == nil && slides.isEmpty && current == nil { cover = Slide(title: t) }
                    else { push(); current = Slide(title: t) }
                } else if level == splitLevel {
                    push()
                    current = Slide(title: t)
                } else {
                    if current == nil { current = Slide(title: t) } else { current?.bullets.append("**\(t)**") }
                }
            case .paragraph(let runs):
                let t = flat(runs)
                if current == nil, var c = cover, c.subtitle == nil, slides.isEmpty {
                    c.subtitle = ExportMarkdown.plain(runs)
                    cover = c
                } else {
                    if current == nil { current = Slide(title: title) }
                    current?.bullets.append(t)
                }
            case .listItem(_, let level, let runs, _):
                if current == nil { current = Slide(title: cover == nil ? title : "") }
                current?.bullets.append(String(repeating: "  ", count: level) + flat(runs))
            case .quote(let runs):
                if current == nil { current = Slide(title: title) }
                current?.bullets.append("“\(flat(runs))”")
            case .table(let rows):
                if current == nil { current = Slide(title: title) }
                current?.bullets.append(contentsOf: rows.map { $0.joined(separator: "  |  ") })
            case .code(let text):
                if current == nil { current = Slide(title: title) }
                current?.bullets.append(contentsOf: text.components(separatedBy: "\n").prefix(12))
            case .rule:
                push()
            }
        }
        push()
        if cover == nil, slides.first?.bullets.isEmpty == false { cover = Slide(title: title) }
        return (cover.map { [$0] } ?? []) + slides
    }

    /// 保留 **粗体** 标记，去掉其他格式
    private static func flat(_ runs: [ExportRun]) -> String {
        runs.map { $0.bold ? "**\($0.text)**" : $0.text }.joined()
    }

    // MARK: 幻灯片

    private static let groupHeader = "<p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr>"

    private static let ns = "xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\""

    private static func runXML(_ text: String, size: Int, bold: Bool, color: String) -> String {
        "<a:r><a:rPr lang=\"zh-CN\" altLang=\"en-US\" sz=\"\(size)\" b=\"\(bold ? 1 : 0)\" dirty=\"0\"><a:solidFill><a:srgbClr val=\"\(color)\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/></a:rPr><a:t>\(ExportMarkdown.xmlEscape(text))</a:t></a:r>"
    }

    private static func richRuns(_ text: String, size: Int, color: String) -> String {
        let runs = ExportMarkdown.runs(text)
        if runs.isEmpty { return "<a:endParaRPr lang=\"zh-CN\" sz=\"\(size)\" dirty=\"0\"/>" }
        return runs.map { runXML($0.text, size: size, bold: $0.bold, color: color) }.joined()
    }

    private static func textBox(id: Int, name: String, x: Int, y: Int, cx: Int, cy: Int,
                                anchor: String, paragraphs: String, fill: String? = nil) -> String {
        let fillXML = fill.map { "<a:solidFill><a:srgbClr val=\"\($0)\"/></a:solidFill>" } ?? "<a:noFill/>"
        return "<p:sp><p:nvSpPr><p:cNvPr id=\"\(id)\" name=\"\(name)\"/><p:cNvSpPr txBox=\"1\"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x=\"\(x)\" y=\"\(y)\"/><a:ext cx=\"\(cx)\" cy=\"\(cy)\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom>\(fillXML)</p:spPr><p:txBody><a:bodyPr wrap=\"square\" lIns=\"91440\" tIns=\"45720\" rIns=\"91440\" bIns=\"45720\" anchor=\"\(anchor)\"><a:normAutofit/></a:bodyPr><a:lstStyle/>\(paragraphs)</p:txBody></p:sp>"
    }

    private static func rect(id: Int, x: Int, y: Int, cx: Int, cy: Int, color: String) -> String {
        "<p:sp><p:nvSpPr><p:cNvPr id=\"\(id)\" name=\"Bar \(id)\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x=\"\(x)\" y=\"\(y)\"/><a:ext cx=\"\(cx)\" cy=\"\(cy)\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val=\"\(color)\"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>"
    }

    private static func slideXML(background: String?, shapes: String) -> String {
        let bg = background.map { "<p:bg><p:bgPr><a:solidFill><a:srgbClr val=\"\($0)\"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>" } ?? ""
        return """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <p:sld \(ns)><p:cSld>\(bg)<p:spTree>\(groupHeader)\(shapes)</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>
        """
    }

    private static func coverSlide(_ s: Slide) -> String {
        let margin = 914_400
        var shapes = textBox(id: 2, name: "Title", x: margin, y: 2_011_680, cx: width - 2 * margin, cy: 1_554_480,
                             anchor: "b", paragraphs: "<a:p><a:pPr algn=\"l\"/>\(richRuns(s.title, size: 4400, color: "FFFFFF"))</a:p>")
        shapes += rect(id: 3, x: margin + 91_440, y: 3_657_600, cx: 1_097_280, cy: 54_864, color: accent2)
        if let sub = s.subtitle, !sub.isEmpty {
            shapes += textBox(id: 4, name: "Subtitle", x: margin, y: 3_840_480, cx: width - 2 * margin, cy: 1_188_720,
                              anchor: "t", paragraphs: "<a:p><a:pPr algn=\"l\"/>\(richRuns(sub, size: 2000, color: "D6DEEA"))</a:p>")
        }
        return slideXML(background: accent, shapes: shapes)
    }

    private static func contentSlide(_ s: Slide, number: Int) -> String {
        let margin = 640_080
        var shapes = textBox(id: 2, name: "Title", x: margin, y: 320_040, cx: width - 2 * margin, cy: 868_680,
                             anchor: "b", paragraphs: "<a:p>\(richRuns(s.title, size: 3200, color: accent))</a:p>")
        shapes += rect(id: 3, x: margin + 91_440, y: 1_225_296, cx: 731_520, cy: 45_720, color: accent2)
        // 要点多时字号自动缩小
        let count = s.bullets.count
        let size = count > 12 ? 1400 : count > 8 ? 1600 : count > 5 ? 1800 : 2000
        var paras = ""
        for b in s.bullets {
            let indent = b.prefix { $0 == " " }.count / 2
            let level = min(indent, 3)
            let text = b.trimmingCharacters(in: .whitespaces)
            let marL = 342_900 + level * 400_050
            let bullet = level == 0 ? "•" : "–"
            paras += "<a:p><a:pPr marL=\"\(marL)\" lvl=\"\(level)\" indent=\"-342900\"><a:spcBef><a:spcPts val=\"600\"/></a:spcBef><a:buClr><a:srgbClr val=\"\(accent2)\"/></a:buClr><a:buFont typeface=\"Arial\"/><a:buChar char=\"\(bullet)\"/></a:pPr>\(richRuns(text, size: level == 0 ? size : size - 200, color: "333333"))</a:p>"
        }
        if paras.isEmpty { paras = "<a:p><a:endParaRPr lang=\"zh-CN\" dirty=\"0\"/></a:p>" }
        shapes += textBox(id: 4, name: "Body", x: margin, y: 1_463_040, cx: width - 2 * margin, cy: 4_754_880,
                          anchor: "t", paragraphs: paras)
        shapes += textBox(id: 5, name: "Page", x: width - margin - 914_400, y: height - 502_920, cx: 914_400, cy: 320_040,
                          anchor: "ctr", paragraphs: "<a:p><a:pPr algn=\"r\"/>\(runXML("\(number)", size: 1100, bold: false, color: "999999"))</a:p>")
        return slideXML(background: nil, shapes: shapes)
    }

    // MARK: 包结构

    private static func contentTypes(_ n: Int) -> String {
        var s = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/><Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/><Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
        """
        for i in 1...n {
            s += "<Override PartName=\"/ppt/slides/slide\(i).xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/>"
        }
        return s + "</Types>"
    }

    private static let rootRels = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>
    """

    private static func presentation(_ n: Int) -> String {
        var ids = ""
        for i in 1...n { ids += "<p:sldId id=\"\(255 + i)\" r:id=\"rId\(10 + i)\"/>" }
        return """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <p:presentation \(ns) saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>\(ids)</p:sldIdLst><p:sldSz cx="\(width)" cy="\(height)"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>
        """
    }

    private static func presentationRels(_ n: Int) -> String {
        var s = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps" Target="presProps.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps" Target="viewProps.xml"/><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>
        """
        for i in 1...n {
            s += "<Relationship Id=\"rId\(10 + i)\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide\" Target=\"slides/slide\(i).xml\"/>"
        }
        return s + "</Relationships>"
    }

    private static let presProps = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:presentationPr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>
    """

    private static let viewProps = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:viewPr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>
    """

    private static let tableStyles = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>
    """

    private static let slideRels = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>
    """

    private static let layoutRels = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>
    """

    private static let masterRels = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>
    """

    private static let layout = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>
    """

    private static let master = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="3200"><a:latin typeface="+mj-lt"/><a:ea typeface="+mj-ea"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="2000"><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/></a:defRPr></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>
    """

    private static let theme = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Assistant"><a:themeElements><a:clrScheme name="Assistant"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F3A5F"/></a:dk2><a:lt2><a:srgbClr val="EDEFF3"/></a:lt2><a:accent1><a:srgbClr val="3D7DD8"/></a:accent1><a:accent2><a:srgbClr val="E07B39"/></a:accent2><a:accent3><a:srgbClr val="4AA564"/></a:accent3><a:accent4><a:srgbClr val="8E6AC8"/></a:accent4><a:accent5><a:srgbClr val="D9A93B"/></a:accent5><a:accent6><a:srgbClr val="C9514A"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Assistant"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Assistant"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>
    """
}
