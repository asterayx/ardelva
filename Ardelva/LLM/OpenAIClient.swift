import Foundation

/// OpenAI Chat Completions 格式客户端。适用于 OpenAI、DeepSeek、OpenRouter、通义、Kimi、
/// 智谱、Groq、Ollama 等所有兼容 /chat/completions 的服务。
struct OpenAIClient: LLMClient {
    let provider: Provider
    let apiKey: String

    func complete(system: String,
                  messages: [ChatMessage],
                  tools: [LLMToolSpec],
                  onDelta: @escaping (LLMDelta) async -> Void) async throws -> LLMResult {
        guard let url = provider.endpoint("/chat/completions") else { throw LLMError.invalidURL(provider.baseURL) }

        var msgs: [[String: Any]] = []
        if !system.isEmpty { msgs.append(["role": "system", "content": system]) }
        msgs += Self.convert(messages, vision: provider.supportsVision)

        var body: [String: Any] = ["model": provider.model, "messages": msgs]
        if !tools.isEmpty {
            body["tools"] = tools.map { t -> [String: Any] in
                ["type": "function",
                 "function": ["name": t.name, "description": t.description, "parameters": t.schema]]
            }
        }
        if provider.stream { body["stream"] = true }
        // 推理模型的思考强度；auto 由云端服务器判断，本机不指定
        if !provider.effort.isEmpty && provider.effort != "auto" { body["reasoning_effort"] = provider.effort }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 600
        provider.applyHeaders(to: &req, apiKey: apiKey)
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        if provider.stream { return try await streamed(req, onDelta: onDelta) }

        let obj = try await HTTPUtil.sendJSON(req)
        guard let choice = (obj["choices"] as? [[String: Any]])?.first,
              let msg = choice["message"] as? [String: Any] else {
            throw LLMError.badResponse(JSONText.string(obj))
        }
        var r = LLMResult()
        r.text = Self.textContent(msg["content"])
        r.reasoning = (msg["reasoning_content"] as? String) ?? (msg["reasoning"] as? String) ?? ""
        for tc in msg["tool_calls"] as? [[String: Any]] ?? [] {
            let f = tc["function"] as? [String: Any] ?? [:]
            r.toolCalls.append(ToolCall(id: tc["id"] as? String ?? "call_\(UUID().uuidString.prefix(8))",
                                        name: f["name"] as? String ?? "",
                                        arguments: f["arguments"] as? String ?? "{}"))
        }
        r.stopReason = choice["finish_reason"] as? String
        r.notice = Self.notice(r.stopReason)
        return r
    }

    private func streamed(_ req: URLRequest, onDelta: @escaping (LLMDelta) async -> Void) async throws -> LLMResult {
        var text = ""
        var reasoning = ""
        var finish: String?
        var calls: [Int: (id: String, name: String, args: String)] = [:]

        try await HTTPUtil.streamData(req) { payload in
            if payload == "[DONE]" { return }
            guard let data = payload.data(using: .utf8),
                  let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
            if let err = obj["error"] as? [String: Any] {
                throw LLMError.api(err["message"] as? String ?? payload)
            }
            guard let choice = (obj["choices"] as? [[String: Any]])?.first else { return }
            if let f = choice["finish_reason"] as? String { finish = f }
            guard let delta = choice["delta"] as? [String: Any] else { return }

            // DeepSeek / Qwen 等用 reasoning_content，OpenRouter 用 reasoning
            if let r = (delta["reasoning_content"] as? String) ?? (delta["reasoning"] as? String), !r.isEmpty {
                reasoning += r
                await onDelta(.reasoning(r))
            }
            if let t = delta["content"] as? String, !t.isEmpty {
                text += t
                await onDelta(.text(t))
            }
            if let tcs = delta["tool_calls"] as? [[String: Any]] {
                for (pos, tc) in tcs.enumerated() {
                    let i = tc["index"] as? Int ?? pos
                    var cur = calls[i] ?? (id: "", name: "", args: "")
                    if let id = tc["id"] as? String, !id.isEmpty { cur.id = id }
                    if let f = tc["function"] as? [String: Any] {
                        if let n = f["name"] as? String, !n.isEmpty, cur.name.isEmpty { cur.name = n }
                        if let a = f["arguments"] as? String { cur.args += a }
                    }
                    calls[i] = cur
                }
            }
        }

        var r = LLMResult(text: text, reasoning: reasoning)
        r.toolCalls = calls.keys.sorted().compactMap { i in
            guard let c = calls[i], !c.name.isEmpty else { return nil }
            return ToolCall(id: c.id.isEmpty ? "call_\(UUID().uuidString.prefix(8))" : c.id,
                            name: c.name, arguments: c.args)
        }
        r.stopReason = finish
        r.notice = Self.notice(finish)
        return r
    }

    private static func notice(_ finish: String?) -> String? {
        switch finish {
        case "length": return String(localized: "输出达到长度上限被截断。")
        case "content_filter": return String(localized: "回复被服务商的内容过滤拦截。")
        default: return nil
        }
    }

    /// content 可能是字符串，也可能是 [{type:text,text:...}]
    private static func textContent(_ any: Any?) -> String {
        if let s = any as? String { return s }
        if let parts = any as? [[String: Any]] {
            return parts.compactMap { $0["text"] as? String }.joined()
        }
        return ""
    }

    /// 所有文档都在手机上转成文字内联（OpenAI 兼容接口普遍不支持文档输入）。
    /// 模型支持图片时，再附上照片、PDF 扫描页和 Office 内嵌图片。
    static func userParts(_ text: String, _ atts: [Attachment], vision: Bool) -> [[String: Any]] {
        var images: [[String: Any]] = []
        var inlined = ""

        func addImage(_ data: Data, mime: String = "image/jpeg") {
            images.append(["type": "image_url",
                           "image_url": ["url": "data:\(mime);base64,\(data.base64EncodedString())"]])
        }

        for a in atts {
            switch a.kind {
            case .image:
                if vision, let d = AttachmentStore.data(a) {
                    addImage(d, mime: a.mimeType)
                } else if let ocr = AttachmentStore.text(a) {
                    inlined += "<image name=\"\(a.filename)\" note=\"OCR 识别的文字\">\n\(ocr)\n</image>\n\n"
                } else {
                    inlined += "[图片 \(a.filename)：当前模型不支持图片输入，且图中没有识别到文字]\n\n"
                }
            case .pdf, .office, .text:
                let body = AttachmentStore.text(a) ?? "[无法读取文件内容]"
                var header = "<file name=\"\(a.filename)\""
                if let s = a.summary { header += " info=\"\(s)\"" }
                inlined += header + ">\n\(body)\n</file>\n\n"
                if vision { AttachmentStore.derivedImages(a).forEach { addImage($0) } }
            }
        }
        var parts: [[String: Any]] = []
        let combined = inlined + text
        if !combined.isEmpty { parts.append(["type": "text", "text": combined]) }
        return parts + images
    }

    static func convert(_ msgs: [ChatMessage], vision: Bool = true) -> [[String: Any]] {
        msgs.compactMap { m -> [String: Any]? in
            switch m.role {
            case .user:
                let atts = m.attachments ?? []
                if atts.isEmpty { return m.text.isEmpty ? nil : ["role": "user", "content": m.text] }
                return ["role": "user", "content": userParts(m.text, atts, vision: vision)]
            case .assistant:
                if m.toolCalls.isEmpty {
                    return m.text.isEmpty ? nil : ["role": "assistant", "content": m.text]
                }
                let content: Any = m.text.isEmpty ? NSNull() : m.text
                return [
                    "role": "assistant",
                    "content": content,
                    "tool_calls": m.toolCalls.map { c -> [String: Any] in
                        let args = JSONText.object(c.arguments) != nil && !c.arguments.isEmpty ? c.arguments : "{}"
                        return ["id": c.id, "type": "function", "function": ["name": c.name, "arguments": args]]
                    },
                ]
            case .tool:
                return ["role": "tool",
                        "tool_call_id": m.toolCallId ?? "",
                        "content": m.text.isEmpty ? "(empty)" : m.text]
            }
        }
    }
}
