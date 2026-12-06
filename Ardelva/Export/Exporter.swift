import Foundation
import UIKit

enum ExportFormat: String, CaseIterable, Identifiable {
    case docx, xlsx, pptx, pdf, md, html, csv, txt, json
    var id: String { rawValue }
    var label: String {
        switch self {
        case .docx: return "Word"
        case .xlsx: return "Excel"
        case .pptx: return "PowerPoint"
        case .pdf: return "PDF"
        case .md: return "Markdown"
        case .html: return String(localized: "网页 HTML")
        case .csv: return "CSV"
        case .txt: return String(localized: "纯文本")
        case .json: return "JSON"
        }
    }
    var icon: String {
        switch self {
        case .docx: return "doc.text"
        case .xlsx, .csv: return "tablecells"
        case .pptx: return "rectangle.on.rectangle"
        case .pdf: return "doc.richtext"
        default: return "doc.plaintext"
        }
    }
}

/// 把模型给出的内容（Markdown / 表格 / 幻灯片）生成各种格式的文件
enum Exporter {
    @MainActor
    static func make(_ format: ExportFormat, title: String, content: String,
                     sheets: [XlsxWriter.Sheet]? = nil, slides: [PptxWriter.Slide]? = nil) throws -> Data {
        switch format {
        case .docx:
            return DocxWriter.make(markdown: content, title: title)
        case .xlsx:
            let s = (sheets?.isEmpty == false) ? sheets! : XlsxWriter.sheets(fromMarkdown: content)
            guard !s.isEmpty else { throw ToolError.message("生成 Excel 需要 sheets 参数，或者 content 中包含 Markdown 表格。") }
            return XlsxWriter.make(s, title: title)
        case .pptx:
            let s = (slides?.isEmpty == false) ? slides! : PptxWriter.slides(fromMarkdown: content, title: title)
            return PptxWriter.make(s, title: title)
        case .pdf:
            return pdf(html: MarkdownHTML.page(content, title: title))
        case .html:
            return Data(MarkdownHTML.page(content, title: title).utf8)
        case .csv:
            let rows: [[String]]
            if let first = sheets?.first {
                rows = first.rows.map { $0.map { ($0 as? String) ?? (($0 as? NSNumber)?.stringValue ?? "") } }
            } else if let t = XlsxWriter.sheets(fromMarkdown: content).first {
                rows = t.rows.map { $0.map { "\($0)" } }
            } else {
                return Data(("\u{FEFF}" + content).utf8)
            }
            // 带 BOM，Excel 打开中文不乱码
            return Data(("\u{FEFF}" + rows.map { $0.map(csvField).joined(separator: ",") }.joined(separator: "\r\n")).utf8)
        case .md, .txt, .json:
            return Data(content.utf8)
        }
    }

    private static func csvField(_ s: String) -> String {
        s.contains(where: { ",\"\n\r".contains($0) }) ? "\"" + s.replacingOccurrences(of: "\"", with: "\"\"") + "\"" : s
    }

    /// 用系统的 HTML 排版引擎分页输出 A4 PDF
    @MainActor
    static func pdf(html: String) -> Data {
        let formatter = UIMarkupTextPrintFormatter(markupText: html)
        let renderer = UIPrintPageRenderer()
        renderer.addPrintFormatter(formatter, startingAtPageAt: 0)
        let paper = CGRect(x: 0, y: 0, width: 595.2, height: 841.8)
        renderer.setValue(NSValue(cgRect: paper), forKey: "paperRect")
        renderer.setValue(NSValue(cgRect: paper.insetBy(dx: 54, dy: 60)), forKey: "printableRect")
        let data = NSMutableData()
        UIGraphicsBeginPDFContextToData(data, paper, nil)
        renderer.prepare(forDrawingPages: NSRange(location: 0, length: renderer.numberOfPages))
        for i in 0..<renderer.numberOfPages {
            UIGraphicsBeginPDFPage()
            renderer.drawPage(at: i, in: UIGraphicsGetPDFContextBounds())
        }
        UIGraphicsEndPDFContext()
        return data as Data
    }
}

/// Markdown → HTML（PDF 和 HTML 导出共用）
enum MarkdownHTML {
    static func page(_ md: String, title: String) -> String {
        """
        <!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>\(esc(title))</title>
        <style>
        body{font-family:-apple-system,"PingFang SC","Helvetica Neue",sans-serif;font-size:11pt;line-height:1.6;color:#222;max-width:760px;margin:0 auto;padding:8px}
        h1{font-size:20pt;color:#1F3A5F;margin:0 0 12px}h2{font-size:15pt;color:#1F3A5F;margin:20px 0 8px}h3{font-size:12.5pt;margin:16px 0 6px}
        p{margin:0 0 8px}ul,ol{margin:0 0 8px;padding-left:22px}li{margin:2px 0}
        blockquote{margin:8px 0;padding:2px 12px;border-left:3px solid #C8CDD6;color:#555}
        code{font-family:Menlo,monospace;font-size:9.5pt;background:#F2F2F2;padding:1px 3px;border-radius:3px}
        pre{background:#F2F2F2;padding:10px;border-radius:6px;white-space:pre-wrap;font-size:9.5pt}pre code{background:none;padding:0}
        table{border-collapse:collapse;width:100%;margin:8px 0;font-size:10pt}th,td{border:1px solid #BFBFBF;padding:4px 8px;text-align:left;vertical-align:top}th{background:#EDEFF3}
        hr{border:none;border-top:1px solid #CCC;margin:16px 0}a{color:#0563C1}
        tr{page-break-inside:avoid}h1,h2,h3{page-break-after:avoid}
        </style></head><body>
        \(body(md))
        </body></html>
        """
    }

    static func body(_ md: String) -> String {
        var html = ""
        var listStack: [(ordered: Bool, listID: Int)] = []

        func closeLists(to depth: Int) {
            while listStack.count > depth {
                html += listStack.removeLast().ordered ? "</ol>" : "</ul>"
            }
        }

        for b in ExportMarkdown.parse(md) {
            if case .listItem(let ordered, let level, let runs, let listID) = b {
                if let top = listStack.first, top.listID != listID { closeLists(to: 0) }
                closeLists(to: level + 1)
                while listStack.count < level + 1 {
                    listStack.append((ordered, listID))
                    html += ordered ? "<ol>" : "<ul>"
                }
                html += "<li>\(inline(runs))</li>"
                continue
            }
            closeLists(to: 0)
            switch b {
            case .heading(let level, let runs): html += "<h\(level)>\(inline(runs))</h\(level)>"
            case .paragraph(let runs): html += "<p>\(inline(runs))</p>"
            case .quote(let runs): html += "<blockquote>\(inline(runs))</blockquote>"
            case .code(let text): html += "<pre><code>\(esc(text))</code></pre>"
            case .rule: html += "<hr>"
            case .table(let rows):
                html += "<table>"
                for (i, row) in rows.enumerated() {
                    let tag = i == 0 ? "th" : "td"
                    html += "<tr>" + row.map { "<\(tag)>\(inline(ExportMarkdown.runs($0)))</\(tag)>" }.joined() + "</tr>"
                }
                html += "</table>"
            case .listItem: break
            }
        }
        closeLists(to: 0)
        return html
    }

    static func inline(_ runs: [ExportRun]) -> String {
        runs.map { r in
            var s = esc(r.text).replacingOccurrences(of: "\n", with: "<br>")
            if r.code { s = "<code>\(s)</code>" }
            if r.italic { s = "<em>\(s)</em>" }
            if r.bold { s = "<strong>\(s)</strong>" }
            if let l = r.link { s = "<a href=\"\(esc(l))\">\(s)</a>" }
            return s
        }.joined()
    }

    static func esc(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
    }
}
