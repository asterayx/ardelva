import Foundation

struct TranslateLanguage: Identifiable, Hashable {
    let code: String
    let name: String
    var id: String { code }

    /// auto：中文译成英文，其他语言译成简体中文
    static let auto = TranslateLanguage(code: "auto", name: String(localized: "自动（中↔英）"))
    static let all: [TranslateLanguage] = [
        .auto,
        .init(code: "zh-Hans", name: "简体中文"),
        .init(code: "zh-Hant", name: "繁體中文"),
        .init(code: "en", name: "English"),
        .init(code: "ja", name: "日本語"),
        .init(code: "ko", name: "한국어"),
        .init(code: "fr", name: "Français"),
        .init(code: "de", name: "Deutsch"),
        .init(code: "es", name: "Español"),
        .init(code: "pt", name: "Português"),
        .init(code: "ru", name: "Русский"),
        .init(code: "ar", name: "العربية"),
        .init(code: "it", name: "Italiano"),
        .init(code: "vi", name: "Tiếng Việt"),
        .init(code: "th", name: "ไทย"),
    ]

    static func find(_ code: String?) -> TranslateLanguage {
        all.first { $0.code == code } ?? .auto
    }

    /// 实际的目标语言名（给模型看）
    func resolvedName(for text: String) -> String {
        if code == "resolved" { return name }
        guard code == "auto" else { return "\(name)（\(code)）" }
        let cjk = text.unicodeScalars.filter { (0x4E00...0x9FFF).contains($0.value) }.count
        let letters = text.unicodeScalars.filter { CharacterSet.letters.contains($0) }.count
        return letters > 0 && Double(cjk) / Double(letters) > 0.3 ? "English" : "简体中文"
    }
}

/// 翻译交给服务器（POST /api/translate，用服务器上的模型和 Key）。长文档由服务器按段落切块逐块翻译，保留 Markdown 格式。
enum Translator {
    /// 超过这个字数按长文档翻译（显示进度）
    static let chunkChars = 3000

    /// providerID：用哪个模型服务商（服务器上的配置），nil = 服务器默认
    static func translate(_ text: String, target: TranslateLanguage, providerID: UUID?,
                          onDelta: @escaping (String) async -> Void = { _ in }) async throws -> String {
        try await ServerAssist.required().translate(text, target: target.code, providerID: providerID, document: false, onDelta: onDelta)
    }

    /// 长文档：progress(已完成块数, 总块数)
    static func translateDocument(_ text: String, target: TranslateLanguage, providerID: UUID?,
                                  progress: @escaping (Int, Int) async -> Void,
                                  onDelta: @escaping (String) async -> Void = { _ in }) async throws -> String {
        try await ServerAssist.required().translate(text, target: target.code, providerID: providerID, document: true,
                                                    progress: progress, onDelta: onDelta)
    }
}

/// 不带工具的一次性问答（分享扩展、快捷指令用），交给服务器（POST /api/ask）
enum QuickAsk {
    static func ask(_ prompt: String, attachments: [Attachment] = [],
                    onDelta: @escaping (String) async -> Void = { _ in }) async throws -> String {
        try await ServerAssist.required().ask(prompt, attachments: attachments, onDelta: onDelta)
    }
}
