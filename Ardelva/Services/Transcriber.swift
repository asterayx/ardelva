import Foundation

/// 上传录音到云端语音识别 API
enum Transcriber {
    /// hints：热词。OpenAI 兼容接口放进 prompt；Deepgram nova-3 用 keyterm，旧模型用 keywords
    static func transcribe(_ file: URL, cfg: ServiceConfig, key: String, hints: [String] = []) async throws -> String {
        let audio = try Data(contentsOf: file)
        // 云端模式：交给服务器识别（Key 和热词都在服务器上）
        if let server = ServerAssist.current() {
            return try await server.transcribe(audio, contentType: "audio/m4a", serviceID: cfg.id)
        }
        var req: URLRequest

        switch cfg.kind {
        case .openaiTranscription:
            var base = cfg.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            while base.hasSuffix("/") { base.removeLast() }
            let suffix = "/audio/transcriptions"
            if base.hasSuffix(suffix) { base.removeLast(suffix.count) }
            guard let url = URL(string: base + suffix) else { throw LLMError.invalidURL(cfg.baseURL) }
            req = URLRequest(url: url)
            req.httpMethod = "POST"
            if !key.isEmpty { req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
            var form = MultipartForm()
            form.addField("model", cfg.model.isEmpty ? "whisper-1" : cfg.model)
            form.addField("response_format", "json")
            if !cfg.language.isEmpty { form.addField("language", cfg.language) }
            if let p = prompt(hints) { form.addField("prompt", p) }
            form.addFile("file", filename: "audio.m4a", mimeType: "audio/m4a", data: audio)
            req.setValue(form.contentType, forHTTPHeaderField: "Content-Type")
            req.httpBody = form.finalize()

        case .deepgram:
            var c = URLComponents(string: "https://api.deepgram.com/v1/listen")!
            var items = [URLQueryItem(name: "model", value: cfg.model.isEmpty ? "nova-3" : cfg.model),
                         URLQueryItem(name: "smart_format", value: "true")]
            if cfg.language.isEmpty { items.append(URLQueryItem(name: "detect_language", value: "true")) }
            else { items.append(URLQueryItem(name: "language", value: cfg.language)) }
            let model = cfg.model.isEmpty ? "nova-3" : cfg.model
            for h in hints.prefix(50) {
                items.append(model.hasPrefix("nova-3") ? URLQueryItem(name: "keyterm", value: h)
                                                       : URLQueryItem(name: "keywords", value: h))
            }
            c.queryItems = items
            req = URLRequest(url: c.url!)
            req.httpMethod = "POST"
            req.setValue("Token \(key)", forHTTPHeaderField: "Authorization")
            req.setValue("audio/mp4", forHTTPHeaderField: "Content-Type")
            req.httpBody = audio

        default:
            throw ToolError.message(String(localized: "「\(cfg.name)」不是云端语音识别服务"))
        }

        req.timeoutInterval = 120
        for (k, v) in HTTPUtil.parseHeaderLines(cfg.extraHeaders) { req.setValue(v, forHTTPHeaderField: k) }
        let obj = try await HTTPUtil.sendJSON(req)

        if cfg.kind == .deepgram {
            let channels = (obj["results"] as? [String: Any])?["channels"] as? [[String: Any]]
            let alts = channels?.first?["alternatives"] as? [[String: Any]]
            return alts?.first?["transcript"] as? String ?? ""
        }
        return obj["text"] as? String ?? ""
    }
}

extension Transcriber {
    /// Whisper 类模型把 prompt 当作「前文」，只看大约 224 个 token，所以控制在 300 字以内。
    /// 用中文句子还能引导模型输出简体中文和标点。
    static func prompt(_ hints: [String]) -> String? {
        guard !hints.isEmpty else { return nil }
        var words: [String] = []
        var length = 0
        for h in hints {
            if length + h.count + 1 > 300 { break }
            words.append(h)
            length += h.count + 1
        }
        return "以下对话中可能出现这些词：" + words.joined(separator: "、") + "。"
    }
}

struct MultipartForm {
    private let boundary = "Boundary-\(UUID().uuidString)"
    private var body = Data()

    var contentType: String { "multipart/form-data; boundary=\(boundary)" }

    mutating func addField(_ name: String, _ value: String) {
        body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".utf8))
    }

    mutating func addFile(_ name: String, filename: String, mimeType: String, data: Data) {
        body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"; filename=\"\(filename)\"\r\nContent-Type: \(mimeType)\r\n\r\n".utf8))
        body.append(data)
        body.append(Data("\r\n".utf8))
    }

    func finalize() -> Data {
        var d = body
        d.append(Data("--\(boundary)--\r\n".utf8))
        return d
    }
}
