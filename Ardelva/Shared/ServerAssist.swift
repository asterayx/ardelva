import Foundation

/// 单次能力：翻译、快捷问答、语音识别、朗读都交给服务器（见 server/PROTOCOL.md「翻译、问答、语音」）。
/// 服务器用保存在服务器上的 API Key 调用第三方服务，手机上不需要 Key，调用也计入服务器的统计。
/// 放在 Shared 里：主 App、快捷指令、分享扩展、翻译扩展都能用。
struct ServerAssist: Sendable {
    /// 例如 https://app.ardelva.com（不带 /api）
    let base: String
    let token: String

    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// 已经登录（有服务器地址和令牌）时返回，否则 nil
    static func current(_ settings: AppSettings? = SharedConfig.load()?.settings) -> ServerAssist? {
        guard let s = settings,
              let url = s.cloudURL?.trimmingCharacters(in: .whitespacesAndNewlines), !url.isEmpty,
              let t = Keychain.token(for: url), !t.isEmpty else { return nil }
        return ServerAssist(base: url, token: t)
    }

    /// 没有登录时抛出「请先登录」
    static func required(_ settings: AppSettings? = SharedConfig.load()?.settings) throws -> ServerAssist {
        guard let s = current(settings) else { throw Failure(message: notSignedIn) }
        return s
    }

    static var notSignedIn: String { String(localized: "请先打开 Ardelva App 登录服务器。") }

    init(base: String, token: String) {
        var b = base.trimmingCharacters(in: .whitespacesAndNewlines)
        while b.hasSuffix("/") { b.removeLast() }
        if b.hasSuffix("/api") { b.removeLast(4) }
        while b.hasSuffix("/") { b.removeLast() }
        if !b.isEmpty && !b.contains("://") { b = "https://" + b }
        self.base = b
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: 翻译、问答

    func translate(_ text: String, target: String, providerID: UUID?, document: Bool,
                   progress: @escaping (Int, Int) async -> Void = { _, _ in },
                   onDelta: @escaping (String) async -> Void) async throws -> String {
        var body: [String: Any] = ["text": text, "target": target, "document": document]
        if let providerID { body["providerId"] = providerID.uuidString }
        return try await stream("/translate", body: body, progress: progress, onDelta: onDelta)
    }

    /// 附件先交给服务器解析（POST /attachments），再一起发给模型
    func ask(_ prompt: String, attachments: [Attachment], onDelta: @escaping (String) async -> Void) async throws -> String {
        var atts: [Any] = []
        for a in attachments {
            guard let data = AttachmentStore.data(a) else { throw Failure(message: String(localized: "附件不可用，请重新选择文件")) }
            atts.append(try await attach(data, filename: a.filename, mimeType: a.mimeType))
        }
        return try await stream("/ask", body: ["prompt": prompt, "attachments": atts], progress: { _, _ in }, onDelta: onDelta)
    }

    /// 会议笔记「整理笔记」：返回 JSON {content, noteId, path, baseRev}（见 PROTOCOL.md「会议笔记」）
    func meetingEnhance(id: String, content: String, onDelta: @escaping (String) async -> Void) async throws -> String {
        try await stream("/meetings/\(id)/enhance", body: ["content": content], progress: { _, _ in }, onDelta: onDelta)
    }

    func attach(_ data: Data, filename: String, mimeType: String) async throws -> Any {
        var q = URLComponents()
        q.queryItems = [URLQueryItem(name: "filename", value: filename.isEmpty ? "file" : filename)]
        let d = try await send("/attachments?" + (q.percentEncodedQuery ?? ""), body: data, contentType: mimeType, timeout: 300)
        return try JSONSerialization.jsonObject(with: d)
    }

    func extractSharedPage(_ url: URL, serviceID: UUID) async throws -> String {
        let body = try JSONSerialization.data(withJSONObject: ["url": url.absoluteString, "serviceId": serviceID.uuidString])
        let data = try await send("/compose/web", body: body, contentType: "application/json", timeout: 120)
        struct Page: Decodable { let content: String }
        return try JSONDecoder().decode(Page.self, from: data).content
    }

    // MARK: 语音

    /// serviceID：用哪个语音识别服务（服务器上的配置）；热词由服务器从记忆和自定义热词里取
    func transcribe(_ audio: Data, contentType: String = "audio/m4a", serviceID: UUID?) async throws -> String {
        var path = "/speech/transcribe"
        if let serviceID { path += "?serviceId=" + serviceID.uuidString }
        let d = try await send(path, body: audio, contentType: contentType, timeout: 120)
        return (try JSONSerialization.jsonObject(with: d) as? [String: Any])?["text"] as? String ?? ""
    }

    /// 返回 MP3
    func speak(_ text: String, serviceID: UUID?) async throws -> Data {
        var body: [String: Any] = ["text": text]
        if let serviceID { body["serviceId"] = serviceID.uuidString }
        let data = try await send("/tts", body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json", timeout: 60)
        guard !data.isEmpty else { throw Failure(message: String(localized: "服务器返回了空的音频")) }
        return data
    }

    // MARK: 请求

    private func request(_ path: String, body: Data, contentType: String, timeout: TimeInterval) throws -> URLRequest {
        guard let url = URL(string: base + "/api" + path), url.scheme?.hasPrefix("http") == true else {
            throw Failure(message: String(localized: "云端服务器地址无效：\(base)"))
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = timeout
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        req.httpBody = body
        return req
    }

    private func send(_ path: String, body: Data, contentType: String, timeout: TimeInterval) async throws -> Data {
        let (data, resp) = try await URLSession.shared.data(for: try request(path, body: body, contentType: contentType, timeout: timeout))
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else { throw Self.failure(code, data) }
        return data
    }

    /// NDJSON 流：每行 {"delta"} 或 {"progress":[已完成,总数]}，最后一行 {"done":true,"text"} 或 {"error"}
    private func stream(_ path: String, body: [String: Any], progress: @escaping (Int, Int) async -> Void,
                        onDelta: @escaping (String) async -> Void) async throws -> String {
        let req = try request(path, body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json", timeout: 300)
        let (bytes, resp) = try await URLSession.shared.bytes(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            var data = Data()
            for try await b in bytes { data.append(b); if data.count > 4096 { break } }
            throw Self.failure(code, data)
        }
        for try await line in bytes.lines {
            guard let obj = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { continue }
            if let t = obj["delta"] as? String { await onDelta(t) }
            else if let p = obj["progress"] as? [Int], p.count == 2 { await progress(p[0], p[1]) }
            else if let e = obj["error"] as? String { throw Failure(message: e) }
            else if obj["done"] as? Bool == true { return obj["text"] as? String ?? "" }
        }
        throw Failure(message: String(localized: "和服务器的连接中断了"))
    }

    private static func failure(_ code: Int, _ data: Data) -> Failure {
        let msg = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["error"] as? String
        if code == 401 { return Failure(message: String(localized: "登录已失效，请打开 Ardelva App 重新登录")) }
        return Failure(message: msg ?? String(localized: "服务器返回 HTTP \(code)"))
    }
}
