import Foundation

struct LLMToolSpec {
    let name: String
    let description: String
    let schema: [String: Any]
}

enum LLMDelta {
    case text(String)
    case reasoning(String)
}

struct LLMResult {
    var text = ""
    var reasoning = ""
    var toolCalls: [ToolCall] = []
    var stopReason: String?
    var rawAnthropicContent: JSONValue?
    /// 需要展示给用户的提示（拒答、截断等）
    var notice: String?
}

enum LLMError: LocalizedError {
    case invalidURL(String)
    case http(Int, String)
    case badResponse(String)
    case api(String)

    var errorDescription: String? {
        switch self {
        case .invalidURL(let u): return String(localized: "无效的地址：\(u)")
        case .http(let code, let body): return String(localized: "HTTP \(code)：\(Self.extractMessage(body))")
        case .badResponse(let s): return String(localized: "无法解析响应：\(String(s.prefix(300)))")
        case .api(let s): return String(localized: "API 错误：\(s)")
        }
    }

    /// 尽量从 {"error":{"message":...}} 中提取可读信息
    private static func extractMessage(_ body: String) -> String {
        if let d = body.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            if let e = obj["error"] as? [String: Any], let m = e["message"] as? String { return m }
            if let m = obj["message"] as? String { return m }
        }
        return String(body.prefix(500))
    }
}

protocol LLMClient {
    func complete(system: String,
                  messages: [ChatMessage],
                  tools: [LLMToolSpec],
                  onDelta: @escaping (LLMDelta) async -> Void) async throws -> LLMResult
}

enum LLMFactory {
    static func client(for p: Provider, apiKey: String) -> LLMClient {
        switch p.format {
        case .anthropic: return AnthropicClient(provider: p, apiKey: apiKey)
        case .openai: return OpenAIClient(provider: p, apiKey: apiKey)
        }
    }
}

// MARK: - Provider 网络辅助

extension Provider {
    /// 去掉用户可能填写的完整端点后缀，得到根地址
    var rootBase: String {
        var base = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        while base.hasSuffix("/") { base.removeLast() }
        for suffix in ["/chat/completions", "/messages"] where base.hasSuffix(suffix) {
            base.removeLast(suffix.count)
        }
        return base
    }

    func endpoint(_ path: String) -> URL? {
        URL(string: rootBase + path)
    }

    var isOfficialAnthropic: Bool {
        guard let host = URL(string: rootBase)?.host else { return false }
        return host == "api.anthropic.com"
    }

    func applyHeaders(to req: inout URLRequest, apiKey: String) {
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        switch format {
        case .anthropic:
            req.setValue(anthropicVersion, forHTTPHeaderField: "anthropic-version")
            if !apiKey.isEmpty {
                switch authStyle {
                case .xApiKey: req.setValue(apiKey, forHTTPHeaderField: "x-api-key")
                case .bearer: req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "authorization")
                }
            }
        case .openai:
            if !apiKey.isEmpty {
                req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "authorization")
            }
        }
        for (k, v) in HTTPUtil.parseHeaderLines(extraHeaders) {
            req.setValue(v, forHTTPHeaderField: k)
        }
    }
}

// MARK: - HTTP

enum HTTPUtil {
    static func parseHeaderLines(_ text: String) -> [(String, String)] {
        text.split(whereSeparator: \.isNewline).compactMap { line -> (String, String)? in
            guard let idx = line.firstIndex(of: ":") else { return nil }
            let k = line[..<idx].trimmingCharacters(in: .whitespaces)
            let v = line[line.index(after: idx)...].trimmingCharacters(in: .whitespaces)
            return k.isEmpty ? nil : (k, v)
        }
    }

    static func sendJSON(_ req: URLRequest) async throws -> [String: Any] {
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        let text = String(data: data, encoding: .utf8) ?? ""
        guard (200..<300).contains(code) else { throw LLMError.http(code, text) }
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw LLMError.badResponse(text)
        }
        return obj
    }

    /// 读取 SSE 流，把每个 `data:` 行的内容交给 handler。
    static func streamData(_ req: URLRequest, _ handle: (String) async throws -> Void) async throws {
        let (bytes, resp) = try await URLSession.shared.bytes(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            var body = ""
            for try await line in bytes.lines {
                body += line + "\n"
                if body.count > 8000 { break }
            }
            throw LLMError.http(code, body)
        }
        for try await line in bytes.lines {
            try Task.checkCancellation()
            guard line.hasPrefix("data:") else { continue }
            let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
            if payload.isEmpty { continue }
            try await handle(payload)
        }
    }
}

// MARK: - 获取模型列表

enum ModelLister {
    static func list(_ p: Provider, key: String) async throws -> [String] {
        guard var comps = URLComponents(string: p.rootBase + "/models") else {
            throw LLMError.invalidURL(p.baseURL)
        }
        if p.format == .anthropic { comps.queryItems = [URLQueryItem(name: "limit", value: "100")] }
        guard let url = comps.url else { throw LLMError.invalidURL(p.baseURL) }
        var req = URLRequest(url: url)
        req.timeoutInterval = 30
        p.applyHeaders(to: &req, apiKey: key)
        let obj = try await HTTPUtil.sendJSON(req)
        let data = obj["data"] as? [[String: Any]] ?? []
        return data.compactMap { $0["id"] as? String }.sorted()
    }
}
