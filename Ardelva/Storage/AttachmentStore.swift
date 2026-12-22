import Foundation
import UIKit
import PDFKit
import Vision
import UniformTypeIdentifiers

/// 附件处理与存储。
/// 导入时一次性完成解析（文字提取、OCR、页面渲染），结果存在 App Group 共享容器的 attachments/，
/// 之后每轮对话直接复用，不重复计算。
enum AttachmentStore {
    static let maxImageSide: CGFloat = 1568
    static let maxTextChars = 200_000
    static let maxFileBytes = 30 * 1024 * 1024
    /// 每个附件最多附带多少张派生图片（扫描页、文档内嵌图）
    static let maxDerivedImages = 8
    static let maxOCRPages = 30

    /// 放在 App Group 共享容器里，分享扩展导入的附件主 App 也能直接用
    static var dir: URL { AppGroup.directory("attachments") }

    static func fileURL(_ stored: String) -> URL { dir.appendingPathComponent(stored) }
    static func url(_ a: Attachment) -> URL { fileURL(a.storedName) }
    static func data(_ a: Attachment) -> Data? {
        guard !a.storedName.isEmpty else { return nil }
        return try? Data(contentsOf: url(a))
    }

    /// 文本内容：文本文件本身，或 PDF / Office / 图片中提取出的文字
    static func text(_ a: Attachment) -> String? {
        if a.kind == .text, a.textStoredName == nil { return data(a).flatMap { String(data: $0, encoding: .utf8) } }
        if let n = a.textStoredName, let d = try? Data(contentsOf: fileURL(n)) { return String(data: d, encoding: .utf8) }
        if a.kind == .pdf { return legacyPDFText(a) }
        return nil
    }

    /// 派生图片：PDF 扫描页渲染图、Office 文档内嵌图片
    static func derivedImages(_ a: Attachment) -> [Data] {
        (a.imageStoredNames ?? []).compactMap { try? Data(contentsOf: fileURL($0)) }
    }

    static func delete(_ a: Attachment) {
        // 云端同步下来的附件 storedName 为空，不能删（空名字会指向整个 attachments 目录）
        for name in [a.storedName] + [a.textStoredName].compactMap({ $0 }) + (a.imageStoredNames ?? []) where !name.isEmpty {
            try? FileManager.default.removeItem(at: fileURL(name))
        }
    }

    private static func write(_ data: Data, ext: String) throws -> String {
        let stored = "\(UUID().uuidString).\(ext)"
        // 目录建不出来时（例如 Mac 上 App Group 容器不让写）报出真实原因，而不是「文件夹 xxx.docx 不存在」
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try data.write(to: fileURL(stored), options: .atomic)
        return stored
    }

    private static func clip(_ s: String) -> String {
        s.count > maxTextChars ? String(s.prefix(maxTextChars)) + "\n…[内容过长，已截断]" : s
    }

    // MARK: 导入入口（在后台线程执行）

    /// parse = false：云端模式，只保存原文件（图片仍在本机缩小，省流量），文字提取、OCR、扫描页渲染由服务器做
    static func importImage(_ data: Data, filename: String = "photo.jpg", parse: Bool = true) async throws -> Attachment {
        try await Task.detached(priority: .userInitiated) { try importImageSync(data, filename: filename, ocr: parse) }.value
    }

    static func importFile(_ url: URL, parse: Bool = true) async throws -> Attachment {
        try await Task.detached(priority: .userInitiated) { try importFileSync(url, parse: parse) }.value
    }

    static let officeTypes: [UTType] = ["docx", "xlsx", "pptx"].compactMap { UTType(filenameExtension: $0) }

    private static func importFileSync(_ url: URL, parse: Bool) throws -> Attachment {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let data = try Data(contentsOf: url)
        let name = url.lastPathComponent
        guard data.count <= maxFileBytes else { throw ToolError.message(String(localized: "文件超过 30MB：\(name)")) }
        let ext = url.pathExtension.lowercased()

        switch ext {
        case "doc", "xls", "ppt":
            throw ToolError.message(String(localized: "「\(name)」是旧版 Office 格式，请在 Office 或 WPS 中另存为 .\(ext)x 后再试。"))
        case "pages", "numbers", "key":
            throw ToolError.message(String(localized: "「\(name)」请先在对应的 Apple App 中导出为 Word / Excel / PowerPoint 或 PDF。"))
        case "docx", "xlsx", "pptx":
            if !parse { return try importRaw(data, filename: name, kind: .office, mimeType: UTType(filenameExtension: ext)?.preferredMIMEType) }
            return try importOffice(data, filename: name, ext: ext)
        case "pdf":
            if !parse { return try importRaw(data, filename: name, kind: .pdf, mimeType: "application/pdf") }
            return try importPDF(data, filename: name)
        default:
            break
        }
        if let t = UTType(filenameExtension: ext), t.conforms(to: .image) {
            // HEIC 等格式本机就能转成 JPEG；解不开的交给服务器
            if !parse, UIImage(data: data) == nil { return try importRaw(data, filename: name, kind: .image, mimeType: t.preferredMIMEType) }
            return try importImageSync(data, filename: name, ocr: parse)
        }
        if !parse { return try importRaw(data, filename: name, kind: .text, mimeType: UTType(filenameExtension: ext)?.preferredMIMEType) }
        guard let text = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .utf16) else {
            throw ToolError.message(String(localized: "不支持的文件类型：\(name)"))
        }
        // 原文件原样保存（发到 App、上传给服务器的是它，不能只留截断后的文字）；
        // 太长或不是 UTF-8 时另存一份截断的 UTF-8 文字，给本机回答和翻译用
        var a = Attachment(kind: .text, filename: name, mimeType: "text/plain",
                           storedName: try write(data, ext: ext.isEmpty ? "txt" : ext),
                           summary: String(localized: "文本 · \(text.count) 字"))
        if text.count > maxTextChars || String(data: data, encoding: .utf8) == nil {
            a.textStoredName = try write(Data(clip(text).utf8), ext: "txt")
        }
        return a
    }

    // MARK: 图片

    private static func resizedJPEG(_ data: Data) throws -> (jpeg: Data, image: UIImage) {
        guard let img = UIImage(data: data) else { throw ToolError.message(String(localized: "无法读取图片")) }
        let scale = min(1, maxImageSide / max(img.size.width, img.size.height))
        let size = CGSize(width: max(1, floor(img.size.width * scale)), height: max(1, floor(img.size.height * scale)))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let resized = UIGraphicsImageRenderer(size: size, format: format).image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            img.draw(in: CGRect(origin: .zero, size: size))
        }
        guard let jpeg = resized.jpegData(compressionQuality: 0.85) else { throw ToolError.message(String(localized: "图片编码失败")) }
        return (jpeg, resized)
    }

    /// 只保存原文件，不解析（云端模式：上传后由服务器解析）
    private static func importRaw(_ data: Data, filename: String, kind: Attachment.Kind, mimeType: String?) throws -> Attachment {
        let ext = (filename as NSString).pathExtension.lowercased()
        let stored = try write(data, ext: ext.isEmpty ? "bin" : ext)
        return Attachment(kind: kind, filename: filename, mimeType: mimeType ?? "application/octet-stream", storedName: stored)
    }

    private static func importImageSync(_ data: Data, filename: String, ocr runOCR: Bool = true) throws -> Attachment {
        let (jpeg, image) = try resizedJPEG(data)
        let stored = try write(jpeg, ext: "jpg")
        var a = Attachment(kind: .image, filename: (filename as NSString).deletingPathExtension + ".jpg",
                           mimeType: "image/jpeg", storedName: stored)
        guard runOCR else { return a }
        // OCR 结果给不支持图片输入的模型用
        let text = image.cgImage.map(ocr) ?? ""
        if text.count >= 10 {
            a.textStoredName = try write(Data(text.utf8), ext: "txt")
            a.summary = String(localized: "图片 · 含文字")
        }
        return a
    }

    // MARK: PDF

    private static func importPDF(_ data: Data, filename: String) throws -> Attachment {
        guard let doc = PDFDocument(data: data) else { throw ToolError.message(String(localized: "无法打开 PDF：\(filename)")) }
        if doc.isLocked { throw ToolError.message(String(localized: "「\(filename)」有密码保护，请先解除密码。")) }

        var text = ""
        var images: [String] = []
        var ocrPages = 0
        for i in 0..<doc.pageCount {
            guard let page = doc.page(at: i) else { continue }
            let pageText = (page.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if pageText.count >= 30 {
                text += "\n\n--- 第 \(i + 1) 页 ---\n" + pageText
            } else if ocrPages < maxOCRPages, let img = render(page) {
                // 几乎没有文字层：扫描件或纯图片页
                ocrPages += 1
                let o = img.cgImage.map(ocr) ?? ""
                text += "\n\n--- 第 \(i + 1) 页（扫描页，OCR 识别）---\n" + (o.isEmpty ? "[本页没有识别到文字]" : o)
                if images.count < maxDerivedImages, let jpeg = img.jpegData(compressionQuality: 0.8) {
                    images.append(try write(jpeg, ext: "jpg"))
                }
            } else {
                text += "\n\n--- 第 \(i + 1) 页 ---\n[扫描页，超出 OCR 页数上限]"
            }
            if text.count > maxTextChars {
                text += "\n…[超出长度上限，第 \(i + 2) 页之后已省略]"
                break
            }
        }

        let stored = try write(data, ext: "pdf")
        var summary = String(localized: "PDF · \(doc.pageCount) 页")
        if ocrPages > 0 { summary += String(localized: " · \(ocrPages) 页扫描件已 OCR") }
        return Attachment(kind: .pdf, filename: filename, mimeType: "application/pdf", storedName: stored,
                          textStoredName: try write(Data(clip(text).utf8), ext: "txt"),
                          imageStoredNames: images, summary: summary)
    }

    private static func render(_ page: PDFPage) -> UIImage? {
        let box = page.bounds(for: .mediaBox)
        guard box.width > 0, box.height > 0 else { return nil }
        let scale = maxImageSide / max(box.width, box.height)
        return page.thumbnail(of: CGSize(width: box.width * scale, height: box.height * scale), for: .mediaBox)
    }

    /// 兼容旧版本导入、没有预先提取文字的 PDF
    private static func legacyPDFText(_ a: Attachment) -> String? {
        guard let doc = PDFDocument(url: url(a)) else { return nil }
        var out = ""
        for i in 0..<doc.pageCount {
            if let t = doc.page(at: i)?.string { out += "\n--- 第 \(i + 1) 页 ---\n" + t }
            if out.count > maxTextChars { break }
        }
        return clip(out)
    }

    // MARK: Office

    private static func importOffice(_ data: Data, filename: String, ext: String) throws -> Attachment {
        let out = try OfficeExtractor.extract(data, ext: ext)
        let stored = try write(data, ext: ext)
        var images: [String] = []
        for img in out.images where images.count < maxDerivedImages {
            // EMF/WMF 等矢量格式无法解码，直接跳过
            if let r = try? resizedJPEG(img.data) { images.append(try write(r.jpeg, ext: "jpg")) }
        }
        var summary = out.summary
        if out.images.count > images.count && !images.isEmpty { summary += String(localized: "（发送前 \(images.count) 张）") }
        let mime: String
        switch ext {
        case "docx": mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        case "xlsx": mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        default: mime = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        }
        let markdown = out.markdown.isEmpty ? "[文档中没有可提取的文字]" : out.markdown
        return Attachment(kind: .office, filename: filename, mimeType: mime, storedName: stored,
                          textStoredName: try write(Data(clip(markdown).utf8), ext: "md"),
                          imageStoredNames: images, summary: summary)
    }

    // MARK: OCR

    /// Apple Vision 本地文字识别（中英文），不联网
    static func ocr(_ image: CGImage) -> String {
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
        req.usesLanguageCorrection = true
        try? VNImageRequestHandler(cgImage: image, options: [:]).perform([req])
        return (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }
}
