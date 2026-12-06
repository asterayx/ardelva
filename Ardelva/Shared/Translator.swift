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

/// 用大模型翻译。短文本一次完成；长文档按段落切块逐块翻译，保留 Markdown 格式。
enum Translator {
    static let chunkChars = 3000

    static func systemPrompt(target: String) -> String {
        """
        你是专业翻译。把用户发来的全部内容翻译成\(target)。
        要求：
        - 只输出译文，不要解释、不要加引号或前后缀。
        - 准确、通顺、符合目标语言习惯；专有名词、代码、网址、数字保持原样。
        - 保留原有的 Markdown 格式（标题、列表、表格、粗体、链接）和段落结构。
        - 如果内容已经是\(target)，润色后原样输出。
        """
    }

    static func translate(_ text: String, target: TranslateLanguage, provider: Provider, apiKey: String,
                          onDelta: @escaping (String) async -> Void = { _ in }) async throws -> String {
        // 云端模式：交给服务器（用服务器上的 Key），apiKey 不用
        if let server = ServerAssist.current() {
            return try await server.translate(text, target: target.code, providerID: provider.id, document: false, onDelta: onDelta)
        }
        let targetName = target.resolvedName(for: text)
        let client = LLMFactory.client(for: provider, apiKey: apiKey)
        let msg = ChatMessage(role: .user, text: text)
        let r = try await client.complete(system: systemPrompt(target: targetName), messages: [msg], tools: []) { d in
            if case .text(let t) = d { await onDelta(t) }
        }
        if r.text.isEmpty, let n = r.notice { throw ToolError.message(n) }
        return r.text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// 长文档：按段落切成约 3000 字的块，依次翻译。progress(已完成块数, 总块数)
    static func translateDocument(_ text: String, target: TranslateLanguage, provider: Provider, apiKey: String,
                                  progress: @escaping (Int, Int) async -> Void,
                                  onDelta: @escaping (String) async -> Void = { _ in }) async throws -> String {
        if let server = ServerAssist.current() {
            return try await server.translate(text, target: target.code, providerID: provider.id, document: true,
                                              progress: progress, onDelta: onDelta)
        }
        let chunks = split(text)
        // 整篇统一判断目标语言，避免「自动」模式下各块方向不一致
        let fixed = target.code == "auto"
            ? TranslateLanguage(code: "resolved", name: target.resolvedName(for: text))
            : target
        var out: [String] = []
        for (i, c) in chunks.enumerated() {
            try Task.checkCancellation()
            await progress(i, chunks.count)
            let t = try await translate(c, target: fixed, provider: provider, apiKey: apiKey, onDelta: onDelta)
            out.append(t)
            await onDelta("\n\n")
        }
        await progress(chunks.count, chunks.count)
        return out.joined(separator: "\n\n")
    }

    static func split(_ text: String) -> [String] {
        var chunks: [String] = []
        var cur = ""
        for para in text.components(separatedBy: "\n\n") {
            if cur.count + para.count > chunkChars && !cur.isEmpty {
                chunks.append(cur)
                cur = ""
            }
            if para.count > chunkChars {
                // 超长段落再按行切
                for line in para.components(separatedBy: "\n") {
                    if cur.count + line.count > chunkChars && !cur.isEmpty { chunks.append(cur); cur = "" }
                    cur += (cur.isEmpty ? "" : "\n") + line
                }
            } else {
                cur += (cur.isEmpty ? "" : "\n\n") + para
            }
        }
        if !cur.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { chunks.append(cur) }
        return chunks
    }
}

/// 不带工具的一次性问答（分享扩展、快捷指令用）
enum QuickAsk {
    static func ask(_ prompt: String, attachments: [Attachment] = [], provider: Provider, apiKey: String,
                    onDelta: @escaping (String) async -> Void = { _ in }) async throws -> String {
        if let server = ServerAssist.current() {
            return try await server.ask(prompt, attachments: attachments, onDelta: onDelta)
        }
        let client = LLMFactory.client(for: provider, apiKey: apiKey)
        let msg = ChatMessage(role: .user, text: prompt, attachments: attachments.isEmpty ? nil : attachments)
        let system = "你是 Ardelva，用户 iPhone 上的助理。用简洁的中文回答，可以使用 Markdown。当前时间：\(Date().formatted(date: .complete, time: .shortened))"
        let r = try await client.complete(system: system, messages: [msg], tools: []) { d in
            if case .text(let t) = d { await onDelta(t) }
        }
        if r.text.isEmpty, let n = r.notice { throw ToolError.message(n) }
        return r.text
    }
}
