import SwiftUI

/// 把对话里单独的一段内容存到笔记：一个代码块，或者一个生成的文件（和网页端 web/lib/clip.ts 同一套写法）。
/// 原文件存进笔记「附件」；网页（HTML）和 SVG 再截一张预览图（PNG）一起存，
/// 笔记里写成「预览截图 + 附件链接」，在编辑模式、导出、别的 Markdown 软件里也看得到。
struct NoteClip: Identifiable {
    enum Source {
        case code(String, language: String?)
        case file(OutputFile)
    }
    enum Kind { case html, svg, code, image, file }

    let id = UUID()
    let source: Source

    var kind: Kind {
        switch source {
        case .code(let code, let lang):
            if WebPreview.isHTMLCode(language: lang, code: code) { return .html }
            if WebPreview.isSVGCode(language: lang, code: code) { return .svg }
            return .code
        case .file(let f):
            if WebPreview.isSVGFile(f.filename) { return .svg }
            if WebPreview.isHTMLFile(f.filename) { return .html }
            if FileImagePreview.supports(f.fileExtension) { return .image }
            return .file
        }
    }

    /// 默认的名字：网页用 <title>，文件用文件名，否则按类型
    var defaultName: String {
        switch source {
        case .file(let f): return (f.filename as NSString).deletingPathExtension
        case .code(let code, _):
            switch kind {
            case .html:
                if let r = code.range(of: #"<title[^>]*>([^<]{1,60})</title>"#, options: [.regularExpression, .caseInsensitive]) {
                    let t = code[r].replacingOccurrences(of: #"</?title[^>]*>"#, with: "", options: [.regularExpression, .caseInsensitive])
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !t.isEmpty { return t }
                }
                return String(localized: "网页")
            case .svg: return String(localized: "SVG 图")
            default: return String(localized: "代码")
            }
        }
    }

    /// 弹框里的内容预览
    var previewText: String {
        switch source {
        case .code(let code, _): return code
        case .file(let f): return f.filename
        }
    }

    var label: String {
        switch kind {
        case .html, .svg: return String(localized: "会把源文件存进笔记附件，并截一张预览图放进笔记。")
        case .code: return String(localized: "会把代码写进笔记，并存一份代码文件到附件。")
        case .image, .file: return String(localized: "会把这个文件复制进笔记附件。")
        }
    }

    /// 存附件（和截图），返回写进笔记的 Markdown。name 是用户填的名字（代码块用作附件名）
    @MainActor
    func build(name: String, notes: NotesStore, cloud: CloudSession) async throws -> String {
        switch source {
        case .code(let code, let lang):
            let k = kind
            let ext = k == .html ? "html" : k == .svg ? "svg" : Self.codeExt(lang)
            var stem = name.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: #"\.[A-Za-z0-9]{1,8}$"#, with: "", options: .regularExpression)
            if stem.isEmpty { stem = defaultName }
            let file = try notes.saveAttachment(Data(code.utf8), preferredName: "\(stem).\(ext)")
            if k == .html || k == .svg {
                return await withPreview(page: k == .svg ? WebPreview.svgPage(code) : code, file: file, stem: stem, notes: notes)
            }
            let fence = code.contains("```") ? "~~~~" : "```"
            return "\(fence)\(lang ?? "")\n\(code)\n\(fence)\n\n📎 [[\(file)]]"
        case .file(let f):
            var url = f.url
            if !FileManager.default.fileExists(atPath: url.path), f.remoteKey != nil {
                url = try await cloud.download(f)
            }
            let data = try Data(contentsOf: url)
            let file = try notes.saveAttachment(data, preferredName: f.filename)
            let stem = (file as NSString).deletingPathExtension
            switch kind {
            case .image: return "![[\(file)]]"
            case .html, .svg:
                let text = String(decoding: data, as: UTF8.self)
                return await withPreview(page: kind == .svg ? WebPreview.svgPage(text) : text, file: file, stem: stem, notes: notes)
            default: return "📎 [[\(file)]]"
            }
        }
    }

    /// 附件 + 预览截图 → 笔记里的写法；截不了图就直接嵌入
    @MainActor
    private func withPreview(page: String, file: String, stem: String, notes: NotesStore) async -> String {
        guard let png = await WebSnapshotRenderer.shared.png(page),
              let shot = try? notes.saveAttachment(png, preferredName: notes.lang == .en ? "\(stem) preview.png" : "\(stem) 预览.png") else { return "![[\(file)]]" }
        return "![[\(shot)]]\n\n📎 [[\(file)]]"
    }

    private static let ext: [String: String] = [
        "html": "html", "htm": "html", "xhtml": "html", "svg": "svg", "xml": "xml",
        "python": "py", "py": "py", "javascript": "js", "js": "js", "jsx": "jsx", "typescript": "ts", "ts": "ts", "tsx": "tsx",
        "json": "json", "css": "css", "scss": "scss", "sql": "sql", "bash": "sh", "sh": "sh", "shell": "sh", "zsh": "sh",
        "swift": "swift", "go": "go", "rust": "rs", "rs": "rs", "java": "java", "kotlin": "kt", "c": "c", "cpp": "cpp", "c++": "cpp",
        "csharp": "cs", "cs": "cs", "ruby": "rb", "php": "php", "r": "r", "yaml": "yaml", "yml": "yaml", "toml": "toml",
        "csv": "csv", "markdown": "md", "md": "md", "latex": "tex", "tex": "tex", "mermaid": "mmd", "dockerfile": "dockerfile",
    ]

    /// 代码块语言 → 文件扩展名
    static func codeExt(_ lang: String?) -> String { ext[(lang ?? "").lowercased()] ?? "txt" }
}

/// 对话页设置：代码块、文件卡片上的「存到笔记」按钮点了交给它（笔记里没有这个按钮）
private struct ClipToNoteKey: EnvironmentKey {
    static let defaultValue: ((NoteClip.Source) -> Void)? = nil
}

extension EnvironmentValues {
    var clipToNote: ((NoteClip.Source) -> Void)? {
        get { self[ClipToNoteKey.self] }
        set { self[ClipToNoteKey.self] = newValue }
    }
}

/// 「存到笔记」小按钮（代码块标题栏、文件卡片用）
struct ClipToNoteButton: View {
    let source: NoteClip.Source
    var font: Font = .system(size: 12)
    @Environment(\.clipToNote) private var clip

    var body: some View {
        if let clip {
            Button { clip(source) } label: {
                Label("存到笔记", systemImage: "square.and.arrow.down.on.square")
                    .font(font)
                    .foregroundStyle(Theme.secondaryInk)
            }
            .buttonStyle(.plain)
        }
    }
}
