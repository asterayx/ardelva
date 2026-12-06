import AuthenticationServices
import CryptoKit
import UIKit

/// 账号登录：用系统的网页登录窗口（ASWebAuthenticationSession）打开服务端的 /auth/login，
/// 服务端再跳到 Logto。登录完成后服务端带一次性兑换码跳回 ardelva://auth?code=…，
/// 手机用 PKCE verifier 兑换成这台设备自己的令牌（保存在钥匙串）。
@MainActor
final class CloudLogin: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?

    /// 登录并返回设备令牌。`fresh` 为 true 时让 IdP 重新询问账号（切换账号）
    func login(base: String, fresh: Bool = false) async throws -> String {
        let api = CloudAPI(base: base, token: "")
        let verifier = Self.randomURLSafe(32)
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URL
        let device = UIDevice.current.name
        var comps = URLComponents(string: api.base + "/auth/login")
        comps?.queryItems = [
            URLQueryItem(name: "client", value: "ios"),
            URLQueryItem(name: "challenge", value: challenge),
            URLQueryItem(name: "device", value: device),
        ] + (fresh ? [URLQueryItem(name: "prompt", value: "login")] : [])
        guard let url = comps?.url, url.scheme?.hasPrefix("http") == true else { throw CloudError.badURL(base) }

        let callback: URL = try await withCheckedThrowingContinuation { cont in
            let s = ASWebAuthenticationSession(url: url, callbackURLScheme: "ardelva") { url, error in
                if let url { cont.resume(returning: url) }
                else if let e = error as? ASWebAuthenticationSessionError, e.code == .canceledLogin { cont.resume(throwing: CancellationError()) }
                else { cont.resume(throwing: error ?? CloudError.http(0, String(localized: "登录没有完成"))) }
            }
            s.presentationContextProvider = self
            // 共用 Safari 的登录状态：已经在浏览器里登录过 Logto 时不用再输密码
            s.prefersEphemeralWebBrowserSession = false
            session = s
            if !s.start() { cont.resume(throwing: CloudError.http(0, String(localized: "无法打开登录页面"))) }
        }
        session = nil
        guard let code = URLComponents(url: callback, resolvingAgainstBaseURL: false)?
            .queryItems?.first(where: { $0.name == "code" })?.value else {
            throw CloudError.http(0, String(localized: "登录回调缺少兑换码"))
        }
        struct Redeem: Encodable { var code: String; var verifier: String; var name: String }
        struct Token: Decodable { var token: String }
        let data = try await api.rawUnauthenticated("POST", "/auth/redeem",
                                                    body: try JSONEncoder().encode(Redeem(code: code, verifier: verifier, name: device)))
        return try JSONDecoder().decode(Token.self, from: data).token
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }

    static func randomURLSafe(_ bytes: Int) -> String {
        var b = [UInt8](repeating: 0, count: bytes)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes, &b)
        return Data(b).base64URL
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

// MARK: - 账号相关的接口

struct CloudHealth: Decodable { var ok: Bool?; var login: String? }
struct CloudMe: Decodable { var userId: String; var sessionId: String; var email: String?; var name: String? }
struct CloudDeviceSession: Decodable, Identifiable, Hashable {
    var id: String
    var platform: String
    var name: String
    var created: Date
    var lastSeen: Date
    var timeZone: String?
    var tools: [String]
    var current: Bool
}

extension CloudAPI {
    /// 不带令牌的请求（/auth/*、/api/health）
    func rawUnauthenticated(_ method: String, _ path: String, body: Data? = nil) async throws -> Data {
        guard let u = URL(string: base + path) else { throw CloudError.badURL(base + path) }
        var req = URLRequest(url: u)
        req.httpMethod = method
        req.timeoutInterval = 30
        if !token.isEmpty { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            struct ErrorBody: Decodable { var error: String? }
            throw CloudError.http(code, (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error ?? "")
        }
        return data
    }

    func health() async throws -> CloudHealth {
        try JSONDecoder().decode(CloudHealth.self, from: try await rawUnauthenticated("GET", "/api/health"))
    }

    /// 让服务端作废这台设备的令牌
    func logout() async {
        _ = try? await rawUnauthenticated("POST", "/auth/logout")
    }
}
