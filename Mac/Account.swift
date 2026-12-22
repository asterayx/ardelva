import AppKit
import AuthenticationServices
import CryptoKit
import Foundation
import Security

// 账号：服务器地址 + 这台 Mac 自己的设备令牌（钥匙串）。
// 登录和 iPhone 一样：系统网页登录窗口打开 /auth/login?client=mac，登录后服务器带一次性兑换码跳回 ardelva://auth，
// 用 PKCE verifier 兑换成令牌；在网页「设置 → 账号」的设备列表里显示为这台 Mac，可以随时吊销。
// 私有化部署用访问令牌（AUTH_TOKENS）的，也可以直接填令牌。

@MainActor @Observable
final class Account: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let shared = Account()

    private(set) var base: String
    private(set) var token: String
    private(set) var recordingOwner: String?
    private(set) var userName: String?
    var busy = false
    var error: String?

    @ObservationIgnored private var session: ASWebAuthenticationSession?
    /// 登录窗口挂在这个普通窗口上。菜单栏小工具平时没有自己的窗口，keyWindow 是菜单栏弹出的面板：
    /// 登录窗口挂在它上面时，面板一失去焦点就收起，登录页显示不出来
    @ObservationIgnored private var anchorWindow: NSWindow?
    private static let baseKey = "server.base"
    private static let tokenKey = "server.token"

    override init() {
        let saved = UserDefaults.standard.string(forKey: Self.baseKey)
        base = CloudAccount.loginAddress(saved)
        // 重装后钥匙串可能仍有旧令牌。服务器记录丢失时必须重新登录。
        token = CloudAccount.endpoint(saved ?? "").isEmpty ? "" : (Secrets.get(Self.tokenKey) ?? "")
        super.init()
        if signedIn { Task { await loadMe() } }
    }

    var signedIn: Bool { !token.isEmpty }
    var api: API? { signedIn ? API(base: base, token: token) : nil }

    /// 网页里打开（会议笔记、设置）
    func webURL(_ path: String) -> URL? { URL(string: API(base: base, token: "").base + path) }

    func login(base newBase: String) async {
        let api = API(base: newBase, token: "")
        guard !api.base.isEmpty else { error = String(localized: "请填写服务器地址"); return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let verifier = Self.randomURLSafe(32)
            let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URL
            let device = Host.current().localizedName ?? "Mac"
            var comps = URLComponents(string: api.base + "/auth/login")
            var items = [
                URLQueryItem(name: "client", value: "mac"),
                URLQueryItem(name: "challenge", value: challenge),
                URLQueryItem(name: "device", value: device),
            ]
            if UserDefaults.standard.bool(forKey: Self.signedOutKey) {
                items.append(URLQueryItem(name: "prompt", value: "login"))
            }
            comps?.queryItems = items
            guard let url = comps?.url, url.scheme?.hasPrefix("http") == true else { throw API.Failure.badURL(newBase) }
            showAnchor()
            defer { closeAnchor() }
            let callback: URL = try await withCheckedThrowingContinuation { cont in
                let s = ASWebAuthenticationSession(url: url, callbackURLScheme: "ardelva") { url, error in
                    if let url { cont.resume(returning: url) }
                    else if let e = error as? ASWebAuthenticationSessionError, e.code == .canceledLogin { cont.resume(throwing: CancellationError()) }
                    else { cont.resume(throwing: error ?? API.Failure.http(0, String(localized: "登录没有完成"))) }
                }
                s.presentationContextProvider = self
                s.prefersEphemeralWebBrowserSession = false
                session = s
                if !s.start() { cont.resume(throwing: API.Failure.http(0, String(localized: "无法打开登录页面"))) }
            }
            session = nil
            guard let code = URLComponents(url: callback, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "code" })?.value else {
                throw API.Failure.http(0, String(localized: "登录回调缺少兑换码"))
            }
            struct Redeem: Encodable { var code: String; var verifier: String; var name: String; var platform = "mac" }
            struct Token: Decodable { var token: String }
            let d = try await api.raw("POST", "/auth/redeem", body: try JSONEncoder().encode(Redeem(code: code, verifier: verifier, name: device)),
                                      authenticated: false, prefix: "")
            save(base: api.base, token: try JSONDecoder().decode(Token.self, from: d).token)
        } catch is CancellationError {
            session = nil
        } catch {
            session = nil
            self.error = error.localizedDescription
        }
    }

    /// 直接用访问令牌（私有化部署的 AUTH_TOKENS，或网页上生成的令牌）
    func login(base newBase: String, token newToken: String) async {
        let api = API(base: newBase, token: newToken.trimmingCharacters(in: .whitespacesAndNewlines))
        busy = true
        error = nil
        defer { busy = false }
        do {
            _ = try await api.raw("GET", "/meetings")
            save(base: api.base, token: api.token)
        } catch {
            self.error = String(localized: "连不上或令牌不对：\(error.localizedDescription)")
        }
    }

    func matches(_ source: API) -> Bool {
        api?.base == source.base && api?.token == source.token
    }

    func logout() async {
        let old = api
        recordingOwner = nil
        Recorder.shared.stop()
        MeetingStore.shared.resetForAccountChange()
        token = ""
        userName = nil
        UserDefaults.standard.set(true, forKey: Self.signedOutKey)
        Secrets.delete(Self.tokenKey)
        if let old { _ = try? await old.raw("POST", "/auth/logout", authenticated: true, prefix: "") }
    }

    private static let signedOutKey = "ardelva.mac.signedOut"

    private func save(base: String, token: String) {
        UserDefaults.standard.removeObject(forKey: Self.signedOutKey)
        recordingOwner = nil
        Recorder.shared.stop()
        MeetingStore.shared.resetForAccountChange()
        self.base = base
        self.token = token
        UserDefaults.standard.set(base, forKey: Self.baseKey)
        Secrets.set(token, for: Self.tokenKey)
        Task { await loadMe() }
        Uploader.shared.kick()
    }

    func verifyRecordingOwner() async -> String? {
        if recordingOwner == nil { await loadMe() }
        return recordingOwner
    }

    private func loadMe() async {
        struct Me: Decodable { var userId: String; var email: String?; var name: String? }
        guard let api, let d = try? await api.raw("GET", "/me"), let me = try? JSONDecoder().decode(Me.self, from: d) else { return }
        guard self.api?.base == api.base, self.api?.token == api.token, !me.userId.isEmpty else { return }
        recordingOwner = CloudAccount(server: api.base, userID: me.userId, token: api.token).scope
        userName = me.name ?? me.email
        Uploader.shared.kick()
    }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated { anchorWindow ?? NSApp.keyWindow ?? ASPresentationAnchor() }
    }

    /// 屏幕中间放一个小窗口给登录窗口挂（见 anchorWindow），登录结束就关掉
    private func showAnchor() {
        closeAnchor()
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 90), styleMask: [.titled], backing: .buffered, defer: false)
        w.title = String(localized: "登录 Ardelva")
        w.isReleasedWhenClosed = false
        let label = NSTextField(labelWithString: String(localized: "请在弹出的窗口里登录，登录完成后这个窗口会自动关闭。"))
        label.alignment = .center
        label.frame = NSRect(x: 20, y: 30, width: 380, height: 30)
        w.contentView?.addSubview(label)
        w.center()
        NSApp.activate(ignoringOtherApps: true)
        w.makeKeyAndOrderFront(nil)
        anchorWindow = w
    }

    private func closeAnchor() {
        anchorWindow?.orderOut(nil)
        anchorWindow = nil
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

// MARK: - 接口

struct API: Sendable {
    enum Failure: LocalizedError {
        case badURL(String)
        case http(Int, String)
        var errorDescription: String? {
            switch self {
            case .badURL(let s): return String(localized: "地址无效：\(s)")
            case .http(let code, let msg): return msg.isEmpty ? String(localized: "服务器返回 HTTP \(code)") : (code == 0 ? msg : String(localized: "\(msg)（HTTP \(code)）"))
            }
        }
        var statusCode: Int? { if case .http(let c, _) = self { return c } else { return nil } }
    }

    /// 例如 https://app.ardelva.com（不带结尾的 / 和 /api）
    let base: String
    let token: String

    init(base: String, token: String) {
        var b = base.trimmingCharacters(in: .whitespacesAndNewlines)
        while b.hasSuffix("/") { b.removeLast() }
        if b.hasSuffix("/api") { b.removeLast(4) }
        while b.hasSuffix("/") { b.removeLast() }
        if !b.isEmpty && !b.contains("://") { b = "https://" + b }
        self.base = b
        self.token = token
    }

    static func segment(_ s: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    /// 发出请求，返回响应体；非 2xx 时解析 {"error": "..."} 抛出。`prefix` 默认是 /api
    func raw(_ method: String, _ path: String, body: Data? = nil, contentType: String = "application/json",
             timeout: TimeInterval = 60, authenticated: Bool = true, prefix: String = "/api") async throws -> Data {
        guard let u = URL(string: base + prefix + path), u.scheme?.hasPrefix("http") == true else { throw Failure.badURL(base + prefix + path) }
        var req = URLRequest(url: u)
        req.httpMethod = method
        req.timeoutInterval = timeout
        if authenticated && !token.isEmpty { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.httpBody = body
            req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            struct ErrorBody: Decodable { var error: String? }
            let msg = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error ?? String(data: data.prefix(300), encoding: .utf8) ?? ""
            throw Failure.http(code, msg)
        }
        return data
    }

    func get<T: Decodable>(_ path: String, as: T.Type = T.self) async throws -> T {
        try JSONDecoder().decode(T.self, from: try await raw("GET", path))
    }

    func post<T: Decodable>(_ path: String, _ body: some Encodable, as: T.Type = T.self) async throws -> T {
        try JSONDecoder().decode(T.self, from: try await raw("POST", path, body: try JSONEncoder().encode(body)))
    }
}

// MARK: - 钥匙串

enum Secrets {
    private static let service = "com.ardelva.recorder"

    static func set(_ value: String, for key: String) {
        delete(key)
        guard let data = value.data(using: .utf8), !value.isEmpty else { return }
        SecItemAdd([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ] as CFDictionary, nil)
    }

    static func get(_ key: String) -> String? {
        var item: CFTypeRef?
        guard SecItemCopyMatching([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ] as CFDictionary, &item) == errSecSuccess, let d = item as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }

    static func delete(_ key: String) {
        SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ] as CFDictionary)
    }
}
