import SwiftUI
import UniformTypeIdentifiers

/// 从扩展收到的内容里取出文字、网址和文件（文件按主 App 同样的方式解析）
enum ItemLoader {
    struct Loaded {
        var text = ""
        var url: URL?
        var attachments: [Attachment] = []
        var errors: [String] = []

        var isEmpty: Bool { text.isEmpty && url == nil && attachments.isEmpty }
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
                    if importFiles, p.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                        let data = try await loadData(p, .image)
                        out.attachments.append(try await AttachmentStore.importImage(data, filename: p.suggestedName ?? "image.jpg"))
                    } else if importFiles, let type = fileTypes.first(where: { p.hasItemConformingToTypeIdentifier($0.identifier) }) {
                        let url = try await copyFile(p, type)
                        out.attachments.append(try await AttachmentStore.importFile(url))
                    } else if p.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                        guard let u = try await p.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL else { continue }
                        if u.isFileURL {
                            if importFiles { out.attachments.append(try await AttachmentStore.importFile(u)) }
                        } else if out.url == nil {
                            out.url = u
                        }
                    } else if p.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                        let obj = try await p.loadItem(forTypeIdentifier: UTType.plainText.identifier)
                        let s = (obj as? String) ?? (obj as? Data).flatMap { String(data: $0, encoding: .utf8) } ?? ""
                        if !s.isEmpty && !out.text.contains(s) { out.text += (out.text.isEmpty ? "" : "\n\n") + s }
                    }
                } catch {
                    out.errors.append(error.localizedDescription)
                }
            }
        }
        return out
    }

    private static func loadData(_ p: NSItemProvider, _ type: UTType) async throws -> Data {
        try await withCheckedThrowingContinuation { c in
            _ = p.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, err in
                if let data { c.resume(returning: data) } else { c.resume(throwing: err ?? ToolError.message(String(localized: "无法读取图片"))) }
            }
        }
    }

    /// 系统给的临时文件在回调结束后就会删除，必须马上复制出来
    private static func copyFile(_ p: NSItemProvider, _ type: UTType) async throws -> URL {
        try await withCheckedThrowingContinuation { c in
            _ = p.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, err in
                guard let url else { c.resume(throwing: err ?? ToolError.message(String(localized: "无法读取文件"))); return }
                let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
                var name = p.suggestedName ?? url.lastPathComponent
                if (name as NSString).pathExtension.isEmpty, let ext = type.preferredFilenameExtension {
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
        let host = UIHostingController(rootView: view)
        addChild(host)
        host.view.frame = self.view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        self.view.addSubview(host.view)
        host.didMove(toParent: self)
    }
}
