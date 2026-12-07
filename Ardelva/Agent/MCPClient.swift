import Foundation

/// 远程 MCP 服务器客户端，使用 Streamable HTTP 传输（JSON-RPC 2.0 over HTTP POST，
/// 响应可以是 application/json 或 text/event-stream）。
/// 支持 initialize → tools/list → tools/call，带 Mcp-Session-Id 会话。
actor MCPClient {
    struct ToolInfo: @unchecked Sendable {
        let name: String
        let description: String
        let inputSchema: [String: Any]
    }

    enum MCPError: LocalizedError {
        case invalidURL(String), http(Int, String), rpc(String), protocolError(String)
        var errorDescription: String? {
            switch self {
            case .invalidURL(let u): return String(localized: "MCP 地址无效：\(u)")
            case .http(let c, let b): return String(localized: "MCP HTTP \(c)：\(String(b.prefix(300)))")
            case .rpc(let m): return String(localized: "MCP 错误：\(m)")
            case .protocolError(let m): return String(localized: "MCP 协议错误：\(m)")
            }
        }
    }

    let server: MCPServer
    private let token: String
    private var sessionID: String?
    private var protocolVersion = "2025-06-18"
    private var initialized = false
    private var nextID = 1

    init(server: MCPServer, token: String) {
        self.server = server
        self.token = token
    }

    // MARK: 公开接口

    func listTools() async throws -> [ToolInfo] {
        try await ensureInitialized()
        var tools: [ToolInfo] = []
        var cursor: String?
        repeat {
            var params: [String: Any] = [:]
            if let cursor { params["cursor"] = cursor }
            let res = try await rpc("tools/list", params)
            for t in res["tools"] as? [[String: Any]] ?? [] {
                guard let name = t["name"] as? String else { continue }
                var schema = t["inputSchema"] as? [String: Any] ?? [:]
                if schema["type"] == nil { schema["type"] = "object" }
                if schema["properties"] == nil { schema["properties"] = [String: Any]() }
                tools.append(ToolInfo(name: name,
                                      description: (t["description"] as? String) ?? (t["title"] as? String) ?? name,
                                      inputSchema: schema))
            }
            cursor = res["nextCursor"] as? String
        } while cursor != nil && tools.count < 500
        return tools
    }

    func callTool(_ name: String, arguments: [String: Any]) async throws -> (text: String, isError: Bool) {
        try await ensureInitialized()
        let res = try await rpc("tools/call", ["name": name, "arguments": arguments])
        var parts: [String] = []
        for c in res["content"] as? [[String: Any]] ?? [] {
            switch c["type"] as? String {
            case "text":
                parts.append(c["text"] as? String ?? "")
            case "image":
                parts.append("[图片 \(c["mimeType"] as? String ?? "")，\((c["data"] as? String)?.count ?? 0) 字节 base64]")
            case "audio":
                parts.append("[音频 \(c["mimeType"] as? String ?? "")]")
            case "resource":
                let r = c["resource"] as? [String: Any] ?? [:]
                parts.append((r["text"] as? String) ?? "[资源 \(r["uri"] as? String ?? "")]")
            case "resource_link":
                parts.append("[链接 \(c["name"] as? String ?? "") \(c["uri"] as? String ?? "")]")
            default:
                parts.append(JSONText.string(c))
            }
        }
        if parts.isEmpty, let structured = res["structuredContent"] {
            parts.append(JSONText.string(structured))
        }
        return (parts.joined(separator: "\n"), (res["isError"] as? Bool) ?? false)
    }

    // MARK: 协议

    private func ensureInitialized() async throws {
        if initialized { return }
        let res = try await rpc("initialize", [
            "protocolVersion": protocolVersion,
            "capabilities": [String: Any](),
            "clientInfo": ["name": "Ardelva", "version": "1.0"],
        ])
        if let v = res["protocolVersion"] as? String { protocolVersion = v }
        initialized = true
        try await send(["jsonrpc": "2.0", "method": "notifications/initialized"], expectResponseID: nil)
    }

    private func rpc(_ method: String, _ params: [String: Any]) async throws -> [String: Any] {
        let id = nextID
        nextID += 1
        let body: [String: Any] = ["jsonrpc": "2.0", "id": id, "method": method, "params": params]
        do {
            return try await send(body, expectResponseID: id) ?? [:]
        } catch MCPError.http(404, _) where sessionID != nil && method != "initialize" {
            // 会话过期：重新初始化后重试一次
            sessionID = nil
            initialized = false
            try await ensureInitialized()
            let retryID = nextID
            nextID += 1
            var b = body
            b["id"] = retryID
            return try await send(b, expectResponseID: retryID) ?? [:]
        }
    }

    @discardableResult
    private func send(_ body: [String: Any], expectResponseID id: Int?) async throws -> [String: Any]? {
        guard let url = URL(string: server.url.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            throw MCPError.invalidURL(server.url)
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 120
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json, text/event-stream", forHTTPHeaderField: "Accept")
        if initialized { req.setValue(protocolVersion, forHTTPHeaderField: "MCP-Protocol-Version") }
        if let sessionID { req.setValue(sessionID, forHTTPHeaderField: "Mcp-Session-Id") }
        if !token.isEmpty {
            if server.sendsTokenAsAPIKey { req.setValue(token, forHTTPHeaderField: "x-api-key") }
            else { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        }
        for (k, v) in HTTPUtil.parseHeaderLines(server.headers) { req.setValue(v, forHTTPHeaderField: k) }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (bytes, resp) = try await URLSession.shared.bytes(for: req)
        let http = resp as? HTTPURLResponse
        if let sid = http?.value(forHTTPHeaderField: "Mcp-Session-Id"), !sid.isEmpty { sessionID = sid }
        let code = http?.statusCode ?? 0
        let ctype = (http?.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()

        guard (200..<300).contains(code) else {
            var text = ""
            for try await line in bytes.lines {
                text += line + "\n"
                if text.count > 2000 { break }
            }
            if code == 401 || code == 403 {
                throw MCPError.http(code, String(localized: "认证失败，请检查访问令牌。") + text)
            }
            throw MCPError.http(code, text)
        }
        guard let id else { return nil } // 通知：202 Accepted，无需读取

        if ctype.contains("text/event-stream") {
            for try await line in bytes.lines {
                guard line.hasPrefix("data:") else { continue }
                let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                guard let d = payload.data(using: .utf8),
                      let obj = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
                      Self.matches(obj["id"], id) else { continue } // 忽略服务器发来的其他通知/请求
                return try Self.result(obj)
            }
            throw MCPError.protocolError(String(localized: "事件流结束，但没有收到响应"))
        }

        var data = Data()
        for try await b in bytes { data.append(b) }
        let any = try? JSONSerialization.jsonObject(with: data)
        if let obj = any as? [String: Any] { return try Self.result(obj) }
        if let arr = any as? [[String: Any]], let obj = arr.first(where: { Self.matches($0["id"], id) }) {
            return try Self.result(obj)
        }
        throw MCPError.protocolError(String(data: data, encoding: .utf8)?.prefix(300).description ?? String(localized: "空响应"))
    }

    private static func matches(_ raw: Any?, _ id: Int) -> Bool {
        if let n = raw as? NSNumber { return n.intValue == id }
        if let s = raw as? String { return s == String(id) }
        return false
    }

    private static func result(_ obj: [String: Any]) throws -> [String: Any] {
        if let e = obj["error"] as? [String: Any] {
            throw MCPError.rpc(e["message"] as? String ?? JSONText.string(e))
        }
        return obj["result"] as? [String: Any] ?? [:]
    }
}

/// 把 MCP 服务器上的一个工具包装成 Agent 工具
struct MCPTool: AgentTool, @unchecked Sendable {
    let name: String
    let description: String
    let schema: [String: Any]
    let remoteName: String
    let client: MCPClient
    let approval: Bool
    /// 来自预置的免费搜索 MCP
    var defaultSearch = false

    func needsApproval(_ args: [String: Any]) -> Bool { approval }

    func run(_ args: [String: Any]) async throws -> String {
        let result: (text: String, isError: Bool)
        do {
            result = try await client.callTool(remoteName, arguments: args)
        } catch MCPClient.MCPError.http(429, _) where defaultSearch {
            throw ToolError.message("免费额度暂时用完了（HTTP 429）。可以换用另一个搜索工具；用户也可以在 MCP 服务器设置里给它填 Key 提高额度。")
        }
        let (text, isError) = result
        if isError { throw ToolError.message(text.isEmpty ? "MCP 工具返回错误" : text) }
        return text.isEmpty ? "(空结果)" : text
    }

    /// 工具名需符合 ^[a-zA-Z0-9_-]{1,64}$，并加上服务器前缀避免重名
    static func exposedName(serverIndex: Int, server: MCPServer, tool: String) -> String {
        func clean(_ s: String) -> String {
            String(s.unicodeScalars.map { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "_" || $0 == "-") ? Character($0) : "_" })
        }
        var prefix = String(clean(server.name).prefix(16))
        // 预置的搜索 MCP 名称带中文：去掉多余的下划线，工具名是 Exa__web_search_exa、Parallel__web_search
        if server.isDefaultSearch {
            prefix = prefix.split(separator: "_", omittingEmptySubsequences: true).joined(separator: "_")
        }
        if prefix.allSatisfy({ $0 == "_" }) { prefix = "s\(serverIndex + 1)" }
        return String("\(prefix)__\(clean(tool))".prefix(64))
    }

    /// 读取所有启用的 MCP 服务器的工具。单个服务器失败不影响其他服务器。
    static func loadAll(_ servers: [MCPServer]) async -> (tools: [MCPTool], errors: [String]) {
        await withTaskGroup(of: ([MCPTool], String?).self) { group in
            for (i, s) in servers.enumerated() where s.enabled && !s.url.isEmpty {
                group.addTask {
                    let client = MCPClient(server: s, token: Keychain.get(s.keychainKey) ?? "")
                    do {
                        // 预置的搜索 MCP 只提供搜索工具（读网页用 fetch_webpage）
                        let infos = try await client.listTools().filter {
                            !s.isDefaultSearch || $0.name.range(of: "search", options: .caseInsensitive) != nil
                        }
                        let tools = infos.map { info in
                            MCPTool(name: exposedName(serverIndex: i, server: s, tool: info.name),
                                    description: "[MCP: \(s.name)] \(info.description)",
                                    schema: info.inputSchema,
                                    remoteName: info.name,
                                    client: client,
                                    approval: s.requiresApproval,
                                    defaultSearch: s.isDefaultSearch)
                        }
                        return (tools, nil)
                    } catch {
                        return ([], String(localized: "MCP 服务器「\(s.name)」连接失败：\(error.localizedDescription)"))
                    }
                }
            }
            var tools: [MCPTool] = []
            var errors: [String] = []
            for await (t, e) in group {
                tools += t
                if let e { errors.append(e) }
            }
            return (tools, errors)
        }
    }
}
