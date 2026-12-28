import SwiftUI
import WebKit

/// 团队一级模块页面：加载已登录服务器同源的 `/team` 实时 IM 与 Huddle 网页。
/// - 自动用当前设备的 Bearer 令牌在同源换取 HttpOnly 会话（不把令牌暴露到 URL 或跨源页面）；
/// - 允许 WebRTC 音视频自动播放与同源麦克风/摄像头采集（移动端严格不提供屏幕采集，遵循 D13）；
/// - 响应 `store.teamPath` 变更（APNs 推送 / CallKit 接听直达 `/team/:orgId/c/:channelId`）。
struct TeamWebView: View {
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @State private var loaded = false

    var body: some View {
        NavigationStack {
            Group {
                if let api = cloud.api {
                    let sessionKey = "\(api.base)|\(api.token)"
                    TeamLiveWebView(base: api.base, token: api.token, path: store.teamPath, onReady: { loaded = true })
                        .id(sessionKey)
                        .onChange(of: sessionKey) { _, _ in loaded = false }
                        .overlay { if !loaded { ProgressView().controlSize(.large) } }
                        .ignoresSafeArea(.container, edges: .bottom)
                } else {
                    ContentUnavailableView(
                        String(localized: "尚未连接云端服务器"),
                        systemImage: "person.3",
                        description: Text(String(localized: "登录后即可使用团队消息与音视频通话"))
                    )
                }
            }
            .navigationTitle(String(localized: "团队"))
            .navigationBarTitleDisplayMode(.inline)
            .mainMenuButton(title: String(localized: "团队"))
        }
    }
}

/// P0-07：原生换取 HttpOnly 会话 Cookie 时拒绝一切 HTTP 重定向，防止 Authorization 头跨源泄露
private final class SameOriginNoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

private struct TeamLiveWebView: UIViewRepresentable {
    let base: String
    let token: String
    let path: String
    var onReady: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        // P0-07：使用隔离的非持久 DataStore，切换账号或服务器时彻底销毁旧会话 Cookie 与缓存
        cfg.websiteDataStore = .nonPersistent()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.userContentController.add(WeakScriptMessageHandler(context.coordinator), name: "ardelvaCallResult")
        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.navigationDelegate = context.coordinator
        wv.uiDelegate = context.coordinator
        context.coordinator.webView = wv
        context.coordinator.bootstrap()
        return wv
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "ardelvaCallResult")
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let prevBase = context.coordinator.parent.base
        let prevToken = context.coordinator.parent.token
        context.coordinator.parent = self
        if prevBase != base || prevToken != token {
            context.coordinator.resetAndBootstrap()
        } else {
            context.coordinator.navigateIfNeeded(to: path)
        }
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var parent: TeamLiveWebView
        weak var webView: WKWebView?
        private var bootstrapped = false
        private var currentPath = ""
        private var bootstrapTask: Task<Void, Never>?

        init(_ parent: TeamLiveWebView) {
            self.parent = parent
        }

        deinit {
            bootstrapTask?.cancel()
        }

        nonisolated func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "ardelvaCallResult" else { return }
            let isMainFrame = message.frameInfo.isMainFrame
            let frameURL = message.frameInfo.request.url
            let body = message.body as? [String: Any]
            let meetingId = body?["meetingId"] as? String ?? ""
            let ok = body?["ok"] as? Bool ?? false
            Task { @MainActor [weak self] in
                guard let self, isMainFrame, !meetingId.isEmpty,
                      let expectedOrigin = self.serverOrigin,
                      Self.originOf(frameURL) == expectedOrigin,
                      Self.originOf(self.webView?.url) == expectedOrigin else { return }
                CallManager.shared.completeAnswer(meetingId: meetingId, ok: ok)
            }
        }

        private static func originOf(_ url: URL?) -> String? {
            guard let u = url, let scheme = u.scheme?.lowercased(), let host = u.host?.lowercased() else { return nil }
            let port = u.port.map { ":\($0)" } ?? ""
            return "\(scheme)://\(host)\(port)"
        }

        private var serverOrigin: String? {
            Self.originOf(URL(string: parent.base))
        }

        private func safePath(_ raw: String) -> String {
            guard raw.hasPrefix("/"), !raw.hasPrefix("//"), !raw.hasPrefix("/\\") else { return "/team" }
            return raw
        }

        func resetAndBootstrap() {
            bootstrapTask?.cancel()
            bootstrapped = false
            guard let webView else { return }
            let dataStore = webView.configuration.websiteDataStore
            dataStore.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) { [weak self] in
                Task { @MainActor in
                    self?.bootstrap()
                }
            }
        }

        func bootstrap() {
            bootstrapTask?.cancel()
            guard let webView,
                  let meURL = URL(string: parent.base + "/api/me"),
                  let targetURL = URL(string: parent.base + safePath(parent.path)),
                  let expectedOrigin = serverOrigin else { return }
            currentPath = safePath(parent.path)
            let token = parent.token

            // P0-07：在原生侧用禁止重定向的临时 URLSession 换取 HttpOnly Cookie，绝不把长期 Bearer 令牌注入页面 JS 或 URL
            bootstrapTask = Task { @MainActor [weak self, weak webView] in
                guard let self, let webView else { return }
                let sessionCfg = URLSessionConfiguration.ephemeral
                sessionCfg.httpShouldSetCookies = false
                sessionCfg.httpCookieAcceptPolicy = .never
                sessionCfg.requestCachePolicy = .reloadIgnoringLocalCacheData
                let delegate = SameOriginNoRedirectDelegate()
                let urlSession = URLSession(configuration: sessionCfg, delegate: delegate, delegateQueue: nil)
                defer { urlSession.finishTasksAndInvalidate() }

                var req = URLRequest(url: meURL)
                req.httpMethod = "GET"
                req.cachePolicy = .reloadIgnoringLocalCacheData
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                req.setValue("1", forHTTPHeaderField: "x-ardelva-browser")

                do {
                    let (_, resp) = try await urlSession.data(for: req)
                    guard !Task.isCancelled,
                          let http = resp as? HTTPURLResponse,
                          (200..<300).contains(http.statusCode),
                          Self.originOf(http.url) == expectedOrigin else {
                        return
                    }
                    let headerFields = http.allHeaderFields.reduce(into: [String: String]()) { acc, pair in
                        if let k = pair.key as? String, let v = pair.value as? String { acc[k] = v }
                    }
                    let cookies = HTTPCookie.cookies(withResponseHeaderFields: headerFields, for: meURL)
                    let cookieStore = webView.configuration.websiteDataStore.httpCookieStore
                    for cookie in cookies {
                        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                            cookieStore.setCookie(cookie) { cont.resume() }
                        }
                    }
                    guard !Task.isCancelled else { return }
                    var pageReq = URLRequest(url: targetURL)
                    pageReq.cachePolicy = .reloadIgnoringLocalCacheData
                    webView.load(pageReq)
                } catch {
                    return
                }
            }
        }

        func navigateIfNeeded(to rawPath: String) {
            let next = safePath(rawPath)
            guard next != currentPath, let webView else { return }
            currentPath = next
            guard bootstrapped else { return }
            guard Self.originOf(webView.url) == serverOrigin else { return }
            guard let jsonData = try? JSONEncoder().encode(next), let jsonStr = String(data: jsonData, encoding: .utf8) else { return }
            webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('ardelva-shell-open',{detail:\(jsonStr)}))")
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard Self.originOf(webView.url) == serverOrigin else { return }
            if !bootstrapped {
                bootstrapped = true
                parent.onReady()
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard navigationAction.targetFrame?.isMainFrame == true, let url = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }
            if let scheme = url.scheme?.lowercased(), scheme == "about" || scheme == "blob" {
                decisionHandler(.allow)
                return
            }
            if let serverOrigin, Self.originOf(url) == serverOrigin {
                decisionHandler(.allow)
            } else {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
            }
        }

        @available(iOS 15.0, *)
        func webView(
            _ webView: WKWebView,
            requestMediaCapturePermissionFor origin: WKSecurityOrigin,
            initiatedByFrame frame: WKFrameInfo,
            type: WKMediaCaptureType,
            decisionHandler: @escaping (WKPermissionDecision) -> Void
        ) {
            // P0-07：必须校验主框架（isMainFrame）与最终页面来源完全一致，拒绝任何子帧媒体权限请求
            guard frame.isMainFrame else {
                decisionHandler(.deny)
                return
            }
            let port = origin.port > 0 ? ":\(origin.port)" : ""
            let reqOrigin = "\(origin.protocol.lowercased())://\(origin.host.lowercased())\(port)"
            guard let serverOrigin,
                  reqOrigin == serverOrigin,
                  Self.originOf(frame.request.url) == serverOrigin,
                  Self.originOf(webView.url) == serverOrigin else {
                decisionHandler(.deny)
                return
            }
            decisionHandler(.grant)
        }
    }
}
