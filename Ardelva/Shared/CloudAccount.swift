import Foundation

/// A credential belongs to one endpoint (including its path) and the user verified by /me.
/// Store this record only in Keychain. The cache key never contains the bearer token.
struct CloudAccount: Codable, Equatable {
    static let defaultServer = "https://app.ardelva.com"
    static let modelGateway = "https://tg.ardelva.ai/v1"

    /// 只在未配置服务器时预填。已有账号的地址和钥匙串作用域保持不变。
    static func loginAddress(_ saved: String?) -> String {
        guard let saved, !saved.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return defaultServer }
        return saved
    }

    let server: String
    let userID: String
    let token: String

    static func endpoint(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("/") { s.removeLast() }
        if s.hasSuffix("/api") { s.removeLast(4) }
        while s.hasSuffix("/") { s.removeLast() }
        if !s.isEmpty && !s.contains("://") { s = "https://" + s }
        return s
    }

    init(server: String, userID: String, token: String) {
        self.server = Self.endpoint(server)
        self.userID = userID
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func token(for address: String) -> String? {
        guard !server.isEmpty, !userID.isEmpty, !token.isEmpty, server == Self.endpoint(address) else { return nil }
        return token
    }

    /// The digest is the base64 SHA-256 of the exact credential. Only a fixed token
    /// can bind a pre-login notebook to a verified account at the same endpoint.
    static func noteIdentity(server: String, token: String, userID: String?, digest: String) -> (current: String, fixedToken: String?) {
        let parts = token.components(separatedBy: "~")
        let legacy = server + "|legacy:" + digest
        let current = userID.map { server + "|" + $0 } ?? (parts.count == 3 ? server + "|" + parts[0] : legacy)
        return (current, parts.count == 1 ? legacy : nil)
    }

    var scope: String {
        Data(server.utf8).base64EncodedString() + "." + Data(userID.utf8).base64EncodedString()
    }

    func scopedKey(_ key: String) -> String {
        guard ["provider.", "service.", "tool.", "mcp."].contains(where: { key.hasPrefix($0) }) else { return key }
        return "cloud.api." + scope + "." + key
    }
}
