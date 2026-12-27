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
                    TeamLiveWebView(base: api.base, token: api.token, path: store.teamPath, onReady: { loaded = true })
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

private struct TeamLiveWebView: UIViewRepresentable {
    let base: String
    let token: String
    let path: String
    var onReady: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.navigationDelegate = context.coordinator
        wv.uiDelegate = context.coordinator
        context.coordinator.webView = wv
        context.coordinator.bootstrap()
        return wv
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.navigateIfNeeded(to: path)
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var parent: TeamLiveWebView
        weak var webView: WKWebView?
        private var bootstrapped = false
        private var currentPath = ""

        init(_ parent: TeamLiveWebView) {
            self.parent = parent
        }

        private var serverOrigin: String? {
            guard let u = URL(string: parent.base), let scheme = u.scheme?.lowercased(), let host = u.host?.lowercased() else { return nil }
            let port = u.port.map { ":\($0)" } ?? ""
            return "\(scheme)://\(host)\(port)"
        }

        private func safePath(_ raw: String) -> String {
            guard raw.hasPrefix("/"), !raw.hasPrefix("//"), !raw.hasPrefix("/\\") else { return "/team" }
            return raw
        }

        func bootstrap() {
            guard let webView, let targetURL = URL(string: parent.base + safePath(parent.path)) else { return }
            currentPath = safePath(parent.path)
            // 先加载服务器同源首页并换取 HttpOnly 会话，再由 SPA 进入目标路径
            var req = URLRequest(url: targetURL)
            req.setValue("Bearer \(parent.token)", forHTTPHeaderField: "Authorization")
            req.setValue("1", forHTTPHeaderField: "x-ardelva-browser")
            webView.load(req)
        }

        func navigateIfNeeded(to rawPath: String) {
            let next = safePath(rawPath)
            guard next != currentPath, let webView else { return }
            currentPath = next
            guard bootstrapped else { return }
            guard let jsonData = try? JSONEncoder().encode(next), let jsonStr = String(data: jsonData, encoding: .utf8) else { return }
            webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('ardelva-shell-open',{detail:\(jsonStr)}))")
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            if !bootstrapped {
                bootstrapped = true
                // 确保浏览器会话 Cookie 在同源页面中落盘，供后续 WebSocket /api/o/:orgId/ws 握手携带
                let tokenData = try? JSONEncoder().encode(parent.token)
                let tokenJSON = tokenData.flatMap { String(data: $0, encoding: .utf8) } ?? "\"\""
                let js = "fetch('/api/me',{headers:{authorization:'Bearer '+\(tokenJSON),'x-ardelva-browser':'1'},cache:'no-store'}).catch(()=>{})"
                webView.evaluateJavaScript(js)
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
            let navOrigin: String? = {
                guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return nil }
                let port = url.port.map { ":\($0)" } ?? ""
                return "\(scheme)://\(host)\(port)"
            }()
            if let serverOrigin, navOrigin == serverOrigin {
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
            let port = origin.port > 0 ? ":\(origin.port)" : ""
            let reqOrigin = "\(origin.protocol.lowercased())://\(origin.host.lowercased())\(port)"
            guard let serverOrigin, reqOrigin == serverOrigin else {
                decisionHandler(.deny)
                return
            }
            // 同源 Huddle 音视频通话允许麦克风与摄像头采集
            decisionHandler(.grant)
        }
    }
}
