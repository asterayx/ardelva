import SwiftUI
import UniformTypeIdentifiers

/// 从扩展收到的内容里取出文字、网址和文件（文件按主 App 同样的方式解析）
enum ItemLoader {
    struct Loaded {
        var text = ""
        var url: URL?
        var attachments: [Attachment] = []
        var errors: [String] = []
        /// 分享来的 Markdown 文件：除了交给助理，还可以直接存进笔记库
        var notes: [InboxNote] = []
        /// 超过单篇笔记上限（1 MB）的 Markdown 文件：不能存进笔记库（不截断着存），界面上说明
        var tooBig: [String] = []
        /// 分享来的别的文件（PDF、图片、压缩包…）的原样副本：可以存进笔记库的「附件」
        var files: [URL] = []

        /// 没有助理能读的内容（只有压缩包这类只能存进笔记库的文件）
        var nothingForAssistant: Bool { text.isEmpty && url == nil && attachments.isEmpty }
        /// 有能存进笔记库的（Markdown 或别的文件）
        var hasLibraryItems: Bool { !notes.isEmpty || !files.isEmpty }

        var isEmpty: Bool { text.isEmpty && url == nil && attachments.isEmpty && files.isEmpty }

        /// 存进笔记库的副本：超过附件上限的不存，记下名字在界面上说明
        /// Markdown、txt 文件存成笔记，存的是原文件的全文（交给助理的附件会按模型能读的长度截断，不能拿它当原文）。
        /// Markdown 超过单篇上限的不存；txt 读不出文字或太长的原样存进「附件」（和网页导入一样）
        /// 文本文件的内容并进分享的文字（翻译用）。太大的不读，记进 tooBig
        mutating func readText(_ url: URL) {
            let title = url.deletingPathExtension().lastPathComponent
            guard let data = try? Data(contentsOf: url), data.count <= InboxNote.maxBytes,
                  let t = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .utf16) else { tooBig.append(title); return }
            let s = t.trimmingCharacters(in: .whitespacesAndNewlines)
            if !s.isEmpty && !text.contains(s) { text += (text.isEmpty ? "" : "\n\n") + s }
        }

        mutating func keepText(_ url: URL) {
            let data = try? Data(contentsOf: url)
            let title = url.deletingPathExtension().lastPathComponent
            let txt = url.pathExtension.lowercased() == "txt"
            let text = data.flatMap { String(data: $0, encoding: .utf8) ?? String(data: $0, encoding: .utf16) }
            if let text, let data, data.count <= InboxNote.maxBytes { notes.append(InboxNote(title: title, text: text)) }
            else if txt { keep(url) }
            else if text != nil { tooBig.append(title) }
        }

        mutating func keep(_ file: URL) {
            let size = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            if size > InboxFile.maxBytes { tooBig.append(file.lastPathComponent) } else { files.append(file) }
        }
    }

    private static var fileTypes: [UTType] {
        [.pdf] + AttachmentStore.officeTypes + [.spreadsheet, .presentation, .commaSeparatedText, .json, .rtf]
    }

    static func load(_ context: NSExtensionContext?, importFiles: Bool) async -> Loaded {
        var out = Loaded()
        for item in (context?.inputItems as? [NSExtensionItem]) ?? [] {
            if let t = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
                out.text += (out.text.isEmpty ? "" : "\n\n") + t
            }
            for p in item.attachments ?? [] {
                do {
                    if importFiles, let type = markdownType(p) {
                        // Markdown、txt 文件：按文件取（当作文字取时系统给的可能是文件地址，读不到内容）
                        let url = try await copyFile(p, type)
                        out.attachments.append(try await AttachmentStore.importFile(url))
                        out.keepText(url)
                    } else if !importFiles, let type = markdownType(p) {
                        // 翻译：txt、Markdown 文件按文字读（只给文件、不给文字的 App，比如「文件」）
                        out.readText(try await copyFile(p, type))
                    } else if importFiles, p.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                        let data = try await loadData(p, .image)
                        let name = p.suggestedName.map { ($0 as NSString).pathExtension.isEmpty ? $0 + ".jpg" : $0 } ?? "image.jpg"
                        out.keep(try write(data, name: name))
                        out.attachments.append(try await AttachmentStore.importImage(data, filename: name))
                    } else if importFiles, let type = fileTypes.first(where: { p.hasItemConformingToTypeIdentifier($0.identifier) }) {
                        let url = try await copyFile(p, type)
                        // 先留好原样副本：交给助理时读不了（太大、格式不支持）也还能存进笔记库
                        out.keep(url)
                        out.attachments.append(try await AttachmentStore.importFile(url))
                    } else if p.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                        guard let u = try await p.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL else { continue }
                        if u.isFileURL {
                            if !importFiles, textExtensions.contains(u.pathExtension.lowercased()) {
                                out.readText(try copy(u))
                            } else if importFiles {
                                let copied = try copy(u)
                                if textExtensions.contains(copied.pathExtension.lowercased()) { out.keepText(copied) } else { out.keep(copied) }
                                out.attachments.append(try await AttachmentStore.importFile(u))
                            }
                        } else if out.url == nil {
                            out.url = u
                        }
                    } else if p.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                        let obj = try await p.loadItem(forTypeIdentifier: UTType.plainText.identifier)
                        let s = (obj as? String) ?? (obj as? Data).flatMap { String(data: $0, encoding: .utf8) } ?? ""
                        if !s.isEmpty && !out.text.contains(s) { out.text += (out.text.isEmpty ? "" : "\n\n") + s }
                    } else if importFiles, p.hasItemConformingToTypeIdentifier(UTType.data.identifier) {
                        // 别的文件（压缩包、音频、视频…）：助理读不了，只能存进笔记库
                        out.keep(try await copyFile(p, .data))
                    }
                } catch {
                    out.errors.append(error.localizedDescription)
                }
            }
        }
        return out
    }

    static let markdown = UTType(importedAs: "net.daringfireball.markdown", conformingTo: .plainText)

    /// 存成笔记的文件：Markdown 和纯文本（txt）
    static let textExtensions: Set<String> = ["md", "markdown", "mdown", "txt"]

    /// 这一项是不是 Markdown 或 txt 文件（有的 App 只标成纯文本，看文件名）
    private static func markdownType(_ p: NSItemProvider) -> UTType? {
        if p.hasItemConformingToTypeIdentifier(markdown.identifier) { return markdown }
        let ext = ((p.suggestedName ?? "") as NSString).pathExtension.lowercased()
        guard textExtensions.contains(ext) else { return nil }
        return [UTType.plainText, .data].first { p.hasItemConformingToTypeIdentifier($0.identifier) }
    }

    private static func loadData(_ p: NSItemProvider, _ type: UTType) async throws -> Data {
        try await withCheckedThrowingContinuation { c in
            _ = p.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, err in
                if let data { c.resume(returning: data) } else { c.resume(throwing: err ?? ToolError.message(String(localized: "无法读取图片"))) }
            }
        }
    }

    /// 图片数据写成临时文件（存进笔记库用）
    private static func write(_ data: Data, name: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let target = dir.appendingPathComponent(name)
        try data.write(to: target)
        return target
    }

    /// 别的 App 给的文件地址：复制一份到自己的临时目录
    private static func copy(_ u: URL) throws -> URL {
        let scoped = u.startAccessingSecurityScopedResource()
        defer { if scoped { u.stopAccessingSecurityScopedResource() } }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let target = dir.appendingPathComponent(u.lastPathComponent)
        try FileManager.default.copyItem(at: u, to: target)
        return target
    }

    /// 系统给的临时文件在回调结束后就会删除，必须马上复制出来
    private static func copyFile(_ p: NSItemProvider, _ type: UTType) async throws -> URL {
        try await withCheckedThrowingContinuation { c in
            _ = p.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, err in
                guard let url else { c.resume(throwing: err ?? ToolError.message(String(localized: "无法读取文件"))); return }
                let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
                var name = p.suggestedName ?? url.lastPathComponent
                if (name as NSString).pathExtension.isEmpty, let ext = type == markdown ? "md" : type.preferredFilenameExtension {
                    name += ".\(ext)"
                }
                let target = dir.appendingPathComponent(name)
                do {
                    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                    try FileManager.default.copyItem(at: url, to: target)
                    c.resume(returning: target)
                } catch {
                    c.resume(throwing: error)
                }
            }
        }
    }
}

/// 扩展里显示 Markdown 回答
struct AnswerText: View {
    let text: String
    var body: some View {
        if let a = try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
            Text(a).textSelection(.enabled)
        } else {
            Text(text).textSelection(.enabled)
        }
    }
}

/// 把 SwiftUI 界面放进扩展的视图控制器
extension UIViewController {
    func embed<V: View>(_ view: V) {
        // 扩展里系统控件的强调色默认是系统蓝，这里换成和 App 一样的青色
        let host = UIHostingController(rootView: view.tint(StatusColor.action))
        addChild(host)
        host.view.frame = self.view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        self.view.addSubview(host.view)
        host.didMove(toParent: self)
    }
}
