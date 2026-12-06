import Foundation

/// Anthropic Messages API 客户端（官方 API 或任何兼容该格式的第三方服务）。
/// 文档：POST {base}/messages ，请求头 x-api-key + anthropic-version
struct AnthropicClient: LLMClient {
    let provider: Provider
    let apiKey: String

    /// 支持服务端 `fallbacks: "default"`（拒答时自动换模型）的模型
    private static let fallbackModels: Set<String> = [
        "claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5",
    ]

    func complete(system: String,
                  messages: [ChatMessage],
                  tools: [LLMToolSpec],
                  onDelta: @escaping (LLMDelta) async -> Void) async throws -> LLMResult {
        guard let url = provider.endpoint("/messages") else { throw LLMError.invalidURL(provider.baseURL) }
        let official = provider.isOfficialAnthropic

        var body: [String: Any] = [
            "model": provider.model,
            "max_tokens": provider.maxTokens,
            "messages": Self.convert(messages),
        ]
        if !system.isEmpty { body["system"] = system }

        var toolDefs: [[String: Any]] = tools.map { t -> [String: Any] in
            var d: [String: Any] = ["name": t.name, "description": t.description, "input_schema": t.schema]
            // 流式时让大参数边生成边返回（仅官方 API，第三方代理可能不认识该字段）
            if provider.stream && official { d["eager_input_streaming"] = true }
            return d
        }
        if provider.serverWebSearch {
            toolDefs.append(["type": "web_search_20260209", "name": "web_search"])
        }
        if !toolDefs.isEmpty { body["tools"] = toolDefs }

        if provider.thinkingSummary {
            body["thinking"] = ["type": "adaptive", "display": "summarized"]
        }
        // auto（按问题自动）由云端服务器判断；本机模式不指定，用模型默认
        if !provider.effort.isEmpty && provider.effort != "auto" {
            body["output_config"] = ["effort": provider.effort]
        }
        var betas: [String] = []
        if provider.refusalFallback && official && Self.fallbackModels.contains(provider.model) {
            body["fallbacks"] = "default"
            betas.append("server-side-fallback-2026-07-01")
        }
        if provider.stream { body["stream"] = true }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 600
        provider.applyHeaders(to: &req, apiKey: apiKey)
        if !betas.isEmpty { req.setValue(betas.joined(separator: ","), forHTTPHeaderField: "anthropic-beta") }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        if provider.stream {
            return try await streamed(req, onDelta: onDelta)
        }
        let obj = try await HTTPUtil.sendJSON(req)
        var r = Self.result(from: obj["content"] as? [Any] ?? [], invalidArgs: [:])
        r.stopReason = obj["stop_reason"] as? String
        r.notice = Self.notice(stopReason: r.stopReason, details: obj["stop_details"])
        return r
    }

    // MARK: 流式

    private func streamed(_ req: URLRequest, onDelta: @escaping (LLMDelta) async -> Void) async throws -> LLMResult {
        var blocks: [Int: [String: Any]] = [:]
        var partialJSON: [Int: String] = [:]
        var stopReason: String?
        var stopDetails: Any?

        try await HTTPUtil.streamData(req) { payload in
            guard let data = payload.data(using: .utf8),
                  let ev = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
            let idx = ev["index"] as? Int ?? 0
            switch ev["type"] as? String ?? "" {
            case "content_block_start":
                if let b = ev["content_block"] as? [String: Any] {
                    blocks[idx] = b
                    if let t = b["type"] as? String, t.hasSuffix("tool_use") { partialJSON[idx] = "" }
                }
            case "content_block_delta":
                guard let d = ev["delta"] as? [String: Any], var b = blocks[idx] else { return }
                switch d["type"] as? String {
                case "text_delta":
                    let t = d["text"] as? String ?? ""
                    b["text"] = (b["text"] as? String ?? "") + t
                    await onDelta(.text(t))
                case "thinking_delta":
                    let t = d["thinking"] as? String ?? ""
                    b["thinking"] = (b["thinking"] as? String ?? "") + t
                    await onDelta(.reasoning(t))
                case "signature_delta":
                    b["signature"] = d["signature"]
                case "input_json_delta":
                    partialJSON[idx, default: ""] += d["partial_json"] as? String ?? ""
                case "citations_delta":
                    if let c = d["citation"] {
                        var arr = b["citations"] as? [Any] ?? []
                        arr.append(c)
                        b["citations"] = arr
                    }
                default:
                    break
                }
                blocks[idx] = b
            case "message_delta":
                if let d = ev["delta"] as? [String: Any] {
                    if let s = d["stop_reason"] as? String { stopReason = s }
                    if let sd = d["stop_details"], !(sd is NSNull) { stopDetails = sd }
                }
            case "error":
                let e = ev["error"] as? [String: Any]
                throw LLMError.api(e?["message"] as? String ?? payload)
            default:
                break
            }
        }

        // 组装最终 content，解析工具参数
        var invalid: [String: String] = [:]
        var content: [Any] = []
        for i in blocks.keys.sorted() {
            guard var b = blocks[i] else { continue }
            if let p = partialJSON[i], !p.isEmpty {
                if let d = p.data(using: .utf8),
                   let obj = try? JSONSerialization.jsonObject(with: d), obj is [String: Any] {
                    b["input"] = obj
                } else {
                    // 参数 JSON 不完整（例如被 max_tokens 截断）：回放时用 {}，执行时报错给模型
                    b["input"] = [String: Any]()
                    if let id = b["id"] as? String { invalid[id] = p }
                }
            }
            content.append(b)
        }
        var r = Self.result(from: content, invalidArgs: invalid)
        r.stopReason = stopReason
        r.notice = Self.notice(stopReason: stopReason, details: stopDetails)
        return r
    }

    // MARK: 解析

    static func result(from content: [Any], invalidArgs: [String: String]) -> LLMResult {
        var r = LLMResult()
        for case let b as [String: Any] in content {
            switch b["type"] as? String {
            case "text":
                r.text += b["text"] as? String ?? ""
            case "thinking":
                r.reasoning += b["thinking"] as? String ?? ""
            case "tool_use":
                let id = b["id"] as? String ?? UUID().uuidString
                let args = invalidArgs[id] ?? JSONText.string(b["input"] ?? [String: Any]())
                r.toolCalls.append(ToolCall(id: id, name: b["name"] as? String ?? "", arguments: args))
            case "server_tool_use":
                let input = JSONText.string(b["input"] ?? [String: Any]())
                r.reasoning += "\n" + String(localized: "[服务端工具 \(b["name"] as? String ?? "")]") + " \(input)\n"
            default:
                break
            }
        }
        r.rawAnthropicContent = JSONValue(any: content)
        return r
    }

    static func notice(stopReason: String?, details: Any?) -> String? {
        switch stopReason {
        case "refusal":
            let exp = (details as? [String: Any])?["explanation"] as? String
            return exp.map { String(localized: "模型拒绝了这个请求：\($0)") } ?? String(localized: "模型拒绝了这个请求。")
        case "max_tokens":
            return String(localized: "输出达到 max_tokens 上限被截断，可在服务商设置中调大。")
        default:
            return nil
        }
    }

    // MARK: 消息转换

    /// Anthropic 的 tool_use id 只允许字母数字、下划线和连字符
    private static func safeID(_ id: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "_-"))
        let s = String(id.unicodeScalars.map { allowed.contains($0) && $0.isASCII ? Character($0) : "_" })
        return s.isEmpty ? "toolu_unknown" : s
    }

    /// 图片 → image 块；PDF → 原生 document 块；文本 → 纯文本 document；
    /// Office → 提取出的 Markdown 作为 document，加上内嵌图片
    static func attachmentBlocks(_ a: Attachment) -> [[String: Any]] {
        switch a.kind {
        case .image:
            guard let d = AttachmentStore.data(a) else { return [missing(a)] }
            return [["type": "image",
                     "source": ["type": "base64", "media_type": a.mimeType, "data": d.base64EncodedString()]]]
        case .pdf:
            guard let d = AttachmentStore.data(a) else { return [missing(a)] }
            return [["type": "document", "title": a.filename,
                     "source": ["type": "base64", "media_type": "application/pdf", "data": d.base64EncodedString()]]]
        case .text, .office:
            guard let t = AttachmentStore.text(a), !t.isEmpty else { return [missing(a)] }
            var blocks: [[String: Any]] = [["type": "document", "title": a.filename,
                                            "source": ["type": "text", "media_type": "text/plain", "data": t]]]
            for img in AttachmentStore.derivedImages(a) {
                blocks.append(["type": "image",
                               "source": ["type": "base64", "media_type": "image/jpeg", "data": img.base64EncodedString()]])
            }
            return blocks
        }
    }

    private static func missing(_ a: Attachment) -> [String: Any] {
        ["type": "text", "text": "[附件 \(a.filename) 已丢失或为空]"]
    }

    static func convert(_ msgs: [ChatMessage]) -> [[String: Any]] {
        var out: [[String: Any]] = []

        func append(_ role: String, _ blocks: [Any]) {
            guard !blocks.isEmpty else { return }
            // 合并相邻同角色消息（例如多个 tool_result 必须放在同一条 user 消息里）
            if var last = out.last, last["role"] as? String == role, var lb = last["content"] as? [Any] {
                lb.append(contentsOf: blocks)
                last["content"] = lb
                out[out.count - 1] = last
            } else {
                out.append(["role": role, "content": blocks])
            }
        }

        for m in msgs {
            switch m.role {
            case .user:
                // 附件放在文字之前
                var blocks: [Any] = (m.attachments ?? []).flatMap(attachmentBlocks)
                let t = m.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { blocks.append(["type": "text", "text": m.text]) }
                append("user", blocks)

            case .assistant:
                // 由 Anthropic 格式生成的回复：原样回传（保留 thinking 签名、服务端工具结果）
                if m.sourceFormat == .anthropic, case .array(let arr)? = m.anthropicContent, !arr.isEmpty {
                    append("assistant", arr.map { $0.anyValue })
                    continue
                }
                var blocks: [Any] = []
                if !m.text.isEmpty { blocks.append(["type": "text", "text": m.text]) }
                for c in m.toolCalls {
                    blocks.append([
                        "type": "tool_use",
                        "id": safeID(c.id),
                        "name": c.name,
                        "input": JSONText.object(c.arguments) ?? [String: Any](),
                    ])
                }
                append("assistant", blocks)

            case .tool:
                var block: [String: Any] = [
                    "type": "tool_result",
                    "tool_use_id": safeID(m.toolCallId ?? ""),
                    "content": m.text.isEmpty ? "(empty)" : m.text,
                ]
                if m.isError { block["is_error"] = true }
                append("user", [block])
            }
        }
        return out
    }
}
