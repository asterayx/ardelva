import Foundation

enum CloudError: LocalizedError {
    case notConfigured
    case badURL(String)
    case http(Int, String)

    var errorDescription: String? {
        switch self {
        case .notConfigured: return String(localized: "还没有填写云端服务器地址或访问令牌")
        case .badURL(let s): return String(localized: "地址无效：\(s)")
        case .http(let code, let msg): return msg.isEmpty ? String(localized: "服务器返回 HTTP \(code)") : String(localized: "\(msg)（HTTP \(code)）")
        }
    }

    var statusCode: Int? {
        if case .http(let c, _) = self { return c }
        return nil
    }
}

/// 云端 Agent 的 REST 客户端。只保存地址和令牌，可以在任何线程使用。
struct CloudAPI: Sendable {
    /// 例如 https://app.ardelva.com（不带结尾的 / 和 /api）
    let base: String
    let token: String

    init(base: String, token: String) {
        self.base = CloudAccount.endpoint(base)
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func encoder(sorted: Bool = false) -> JSONEncoder {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .millisecondsSince1970
        if sorted { e.outputFormatting = [.sortedKeys] }
        return e
    }

    static func decoder() -> JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .millisecondsSince1970
        return d
    }

    /// 路径里的一段（id、文件名）：只保留非保留字符
    static func segment(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: TextUtil.urlUnreserved) ?? s
    }

    func url(_ path: String) throws -> URL {
        guard let u = URL(string: base + "/api" + path), u.scheme?.hasPrefix("http") == true else {
            throw CloudError.badURL(base + "/api" + path)
        }
        return u
    }

    /// wss://<worker>/api/ws（或别的 WebSocket 接口，例如 /speech/stream），带 Authorization 头
    func webSocketRequest(_ path: String = "/ws") throws -> URLRequest {
        var s = base + "/api" + path
        if s.hasPrefix("https://") { s = "wss://" + String(s.dropFirst(8)) }
        else if s.hasPrefix("http://") { s = "ws://" + String(s.dropFirst(7)) }
        guard let u = URL(string: s) else { throw CloudError.badURL(s) }
        var req = URLRequest(url: u)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.timeoutInterval = 30
        return req
    }

    // MARK: 请求

    /// 带登录信息的请求（后台 URLSession 上传用：请求体另给文件）
    func authorizedRequest(_ method: String, _ path: String, contentType: String) throws -> URLRequest {
        guard !base.isEmpty, !token.isEmpty else { throw CloudError.notConfigured }
        var req = URLRequest(url: try url(path))
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        return req
    }

    /// 发出请求，返回响应体；非 2xx 时解析 {"error": "..."} 抛出
    func raw(_ method: String, _ path: String, body: Data? = nil, contentType: String = "application/json",
             headers: [String: String] = [:],
             timeout: TimeInterval = 60, delegate: URLSessionTaskDelegate? = nil) async throws -> Data {
        if path == "/notes" || path.hasPrefix("/notes/") || path.hasPrefix("/notes?") {
            if try await DeviceLibrary.scope(self) != nil {
                return try await DeviceLibrary.notes(method, path, body: body)
            }
        }
        guard !base.isEmpty, !token.isEmpty else { throw CloudError.notConfigured }
        var req = URLRequest(url: try url(path))
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        for (k, v) in headers {
            req.setValue(v, forHTTPHeaderField: k)
        }
        if let body {
            req.httpBody = body
            req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        let (data, resp) = try await URLSession.shared.data(for: req, delegate: delegate)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            struct ErrorBody: Decodable { var error: String? }
            let msg = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
                ?? String(data: data.prefix(300), encoding: .utf8) ?? ""
            throw CloudError.http(code, msg)
        }
        return data
    }

    /// JSON 请求，解码响应
    func request<T: Decodable>(_ method: String, _ path: String, body: (any Encodable)? = nil,
                               as type: T.Type = T.self, timeout: TimeInterval = 60) async throws -> T {
        let data = try await raw(method, path, body: try body.map { try Self.encoder().encode($0) }, timeout: timeout)
        return try Self.decoder().decode(T.self, from: data)
    }

    /// JSON 请求，不关心响应内容
    func perform(_ method: String, _ path: String, body: (any Encodable)? = nil, timeout: TimeInterval = 60) async throws {
        _ = try await raw(method, path, body: try body.map { try Self.encoder().encode($0) }, timeout: timeout)
    }

    // MARK: 文件

    /// 上传附件相关的文件，返回 R2 key
    func uploadBlob(_ data: Data, filename: String, mimeType: String) async throws -> String {
        let name = filename.isEmpty ? "file" : filename
        let d = try await raw("PUT", "/blobs/att/" + Self.segment(name), body: data, contentType: mimeType, timeout: 300)
        return try Self.decoder().decode(CloudBlobKey.self, from: d).key
    }

    /// 上传附件原文件，服务器解析（文字、OCR、扫描页、内嵌图片）后返回附件。处理扫描件可能要几十秒
    func attach(_ data: Data, filename: String, mimeType: String) async throws -> CloudAttachment {
        let name = filename.isEmpty ? "file" : filename
        var q = URLComponents()
        q.queryItems = [URLQueryItem(name: "filename", value: name)]
        let d = try await raw("POST", "/attachments?" + (q.percentEncodedQuery ?? ""), body: data, contentType: mimeType, timeout: 300)
        return try Self.decoder().decode(CloudAttachment.self, from: d)
    }

    /// 下载 R2 里的文件（key 形如 u/<用户>/files/<uuid>/<文件名>）
    func downloadBlob(_ key: String) async throws -> Data {
        let path = key.split(separator: "/", omittingEmptySubsequences: false).map { Self.segment(String($0)) }.joined(separator: "/")
        return try await raw("GET", "/blobs/" + path, timeout: 300)
    }
}
