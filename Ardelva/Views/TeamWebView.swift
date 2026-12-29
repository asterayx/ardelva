import SwiftUI
import WebKit

/// 团队一级模块页面：加载已登录服务器同源的 `/team` 实时 IM 与 Huddle 网页。
/// - 自动用当前设备的 Bearer 令牌在同源换取 HttpOnly 会话（不把令牌暴露到 URL 或跨源页面）；
/// - 允许 WebRTC 音视频自动播放与同源麦克风/摄像头采集（移动端严格不提供屏幕采集，遵循 D13）；
/// - 响应 `store.teamPath` 变更（APNs 推送 / CallKit 接听直达 `/team/:orgId/c/:channelId`）；
/// - 网页由 `TeamWebHost` 保管：切到别的页面时继续运行（通话不断、回来不重新加载）。
struct TeamWebView: View {
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @Environment(\.mainMenu) private var menu
    private let host = TeamWebHost.shared

    var body: some View {
        if menu != nil {
            // 手机：顶栏由网页画（左上角的图标打开主菜单），不再叠一层原生标题
            content
        } else {
            NavigationStack {
                content
                    .navigationTitle(String(localized: "团队"))
                    .navigationBarTitleDisplayMode(.inline)
            }
        }
    }

    @ViewBuilder private var content: some View {
        if let api = cloud.api {
            TeamWebContainer(base: api.base, token: api.token, path: store.teamPath, serial: store.teamPathSerial, menu: menu)
                .id("\(api.base)|\(api.token)")
                .overlay {
                    if let error = host.error {
                        ContentUnavailableView {
                            Label(String(localized: "打不开团队"), systemImage: "wifi.exclamationmark")
                        } description: {
                            Text(error)
                        } actions: {
                            Button(String(localized: "重试")) { host.bootstrap() }.buttonStyle(.borderedProminent)
                        }
                        .background(Theme.canvas)
                    } else if !host.ready {
                        ProgressView().controlSize(.large)
                    }
                }
        } else {
            ContentUnavailableView(
                String(localized: "尚未连接云端服务器"),
                systemImage: "person.3",
                description: Text(String(localized: "登录后即可使用团队消息与音视频通话"))
            )
            .mainMenuButton(title: String(localized: "团队"))
        }
    }
}

/// 不在团队页时：正在通话或有来电，点一下回到团队页。放在底部图标（手机）、账号栏（宽屏）的上面，不挡页面
struct TeamCallBar: View {
    let selection: SidebarItem
    let open: () -> Void
    private let host = TeamWebHost.shared
    private let huddle = NativeHuddleManager.shared

    var body: some View {
        let displayName = host.ring ?? (huddle.session == nil ? host.call : nil)
        if selection != .team, let name = displayName {
            Button(action: open) {
                HStack(spacing: 8) {
                    Image(systemName: host.ring != nil ? "phone.arrow.down.left.fill" : "phone.fill")
                    Text(host.ring != nil ? String(localized: "\(name) 来电") : String(localized: "正在通话：\(name)")).lineLimit(1)
                    Spacer(minLength: 8)
                    Text(host.ring != nil ? String(localized: "查看") : String(localized: "返回")).fontWeight(.semibold)
                }
                .appFont(.subheadline)
                .foregroundStyle(.white)
                .padding(.horizontal, 14)
                .frame(minHeight: 40)
                .background(Theme.ok, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
    }
}

/// 团队图标上的未读数
struct TeamUnreadBadge: View {
    private let host = TeamWebHost.shared
    var body: some View {
        if host.unread > 0 {
            Text(verbatim: host.unread > 99 ? "99+" : "\(host.unread)")
                .appFont(.caption2, weight: .semibold).monospacedDigit()
                .foregroundStyle(.white)
                .padding(.horizontal, 4)
                .frame(minWidth: 16, minHeight: 16)
                .background(Theme.danger, in: Capsule())
                .fixedSize()
                .accessibilityLabel(String(localized: "\(host.unread) 条未读"))
        }
    }
}

extension View {
    /// 放在 App 的根上：换账号、退出登录时关掉上一个账号的团队网页；
    /// 这个账号用过团队的，启动后在后台打开，未读数和来电不用先点进团队页
    func teamWebLifecycle(_ api: CloudAPI?) -> some View {
        task(id: api.map { "\($0.base)|\($0.token)" }) {
            let host = TeamWebHost.shared
            host.closeUnless(base: api?.base, token: api?.token)
            guard let api, UserDefaults.standard.string(forKey: TeamWebHost.usedKey) == api.base else { return }
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            host.preload(base: api.base, token: api.token)
        }
    }
}

/// 放网页的空盒子：显示时把网页接过来，离开时交回去
private struct TeamWebContainer: UIViewRepresentable {
    let base: String
    let token: String
    let path: String
    let serial: Int
    let menu: MainMenuAction?

    final class Box: UIView {
        var onWindow: (() -> Void)?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { onWindow?() }
        }
    }

    func makeUIView(context: Context) -> Box {
        let box = Box()
        let host = TeamWebHost.shared
        host.open(base: base, token: token, path: path, serial: serial)
        host.openMenu = menu?.open
        let hasMenu = menu != nil
        box.onWindow = { [weak box] in
            if let box { host.show(in: box, menu: hasMenu) }
        }
        return box
    }

    func updateUIView(_ box: Box, context: Context) {
        TeamWebHost.shared.openMenu = menu?.open
        TeamWebHost.shared.open(base: base, token: token, path: path, serial: serial)
    }

    static func dismantleUIView(_ box: Box, coordinator: ()) {
        TeamWebHost.shared.park(from: box)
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

/// 团队网页的保管者：整个 App 只有一个，每个账号一份 WKWebView。
/// 离开团队页时网页移到窗口最底层（仍在窗口里，通话和消息照常），再进来时原样接回。
@MainActor @Observable final class TeamWebHost: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    static let shared = TeamWebHost()
    /// 用过团队的服务器地址：下次启动时在后台打开
    static let usedKey = "team.usedBase"

    private(set) var ready = false
    private(set) var error: String?
    private(set) var unread = 0
    /// 正在进行的通话、来电的人
    private(set) var call: String?
    private(set) var ring: String?

    @ObservationIgnored var openMenu: (() -> Void)?
    @ObservationIgnored private var base = ""
    @ObservationIgnored private var token = ""
    @ObservationIgnored private var path = "/team"
    @ObservationIgnored private var serial = -1
    @ObservationIgnored private var hidden = true
    @ObservationIgnored private var hasMenu = false
    @ObservationIgnored private var webView: WKWebView?
    @ObservationIgnored private var bootstrapped = false
    @ObservationIgnored private var currentPath = ""
    @ObservationIgnored private var loadedPath = ""
    @ObservationIgnored private var pendingPath: String?
    @ObservationIgnored private var cancelledMeetings: Set<String> = []
    @ObservationIgnored private var bootstrapTask: Task<Void, Never>?
    @ObservationIgnored private var cancelObserver: NSObjectProtocol?

    // MARK: 打开、收起、关闭

    /// 团队页显示或目标地址变了。serial 每次请求打开都变，重复打开同一个会话也能跳过去
    func open(base: String, token: String, path: String, serial: Int) {
        if webView == nil || self.base != base || self.token != token {
            close()
            self.base = base
            self.token = token
            self.path = path
            self.serial = serial
            UserDefaults.standard.set(base, forKey: Self.usedKey)
            create()
        } else if self.serial != serial {
            self.serial = serial
            self.path = path
            navigate(to: path)
        }
    }

    func preload(base: String, token: String) {
        guard webView == nil else { return }
        self.base = base
        self.token = token
        path = "/team"
        // 没有记下 serial：打开团队页时照常跳到它要的地址
        serial = -1
        create()
        park(from: nil)
    }

    func closeUnless(base: String?, token: String?) {
        if webView != nil, base != self.base || token != self.token { close() }
    }

    /// 关掉网页，会话 Cookie 和缓存随非持久的 DataStore 一起销毁
    private func close() {
        bootstrapTask?.cancel()
        NativeHuddleManager.shared.disconnectAll(leaving: base.isEmpty ? nil : CloudAPI(base: base, token: token))
        if let webView {
            webView.stopLoading()
            webView.configuration.userContentController.removeAllScriptMessageHandlers()
            webView.removeFromSuperview()
        }
        webView = nil
        bootstrapped = false
        ready = false
        error = nil
        unread = 0
        call = nil
        ring = nil
        pendingPath = nil
        loadedPath = ""
    }

    private func create() {
        let cfg = WKWebViewConfiguration()
        // P0-07：使用隔离的非持久 DataStore，切换账号或服务器时彻底销毁旧会话 Cookie 与缓存
        cfg.websiteDataStore = .nonPersistent()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.preferences.isElementFullscreenEnabled = true // 看对方共享的屏幕时可以全屏
        cfg.userContentController.add(WeakScriptMessageHandler(self), name: "ardelvaCallResult")
        cfg.userContentController.add(WeakScriptMessageHandler(self), name: "ardelvaTeam")
        cfg.userContentController.add(WeakScriptMessageHandler(self), name: "ardelvaNativeHuddle")
        // 告诉网页它在 App 里：不画自己的底部图标和主菜单（server/web/lib/teamEmbed.ts），并启用原生 LiveKit Huddle 媒体桥
        let nativePlatform = NativeHuddleManager.rtcPlatform
        let nativeScreenShare = NativeHuddleManager.platformSupportsScreenShare
        cfg.userContentController.addUserScript(WKUserScript(
            source: "window.ardelvaTeamEmbed={menu:\(UIDevice.current.userInterfaceIdiom == .phone),focus:\(ProcessInfo.processInfo.isMacCatalystApp),notes:true};window.ardelvaTeamHidden=true;window.__ardelvaNativeHuddle={supported:\(NativeHuddleManager.isAvailable),platform:\"\(nativePlatform)\",canScreenShare:\(nativeScreenShare),callWaiting:true,incomingUI:\(NativeHuddleManager.ownsIncomingUI)};",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let wv = WKWebView(frame: UIScreen.main.bounds, configuration: cfg)
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.navigationDelegate = self
        wv.uiDelegate = self
        webView = wv
        bootstrap()
    }

    fileprivate func show(in box: UIView, menu: Bool) {
        guard let webView else { return }
        if webView.superview !== box {
            webView.removeFromSuperview()
            webView.frame = box.bounds
            webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            box.addSubview(webView)
        }
        webView.isUserInteractionEnabled = true
        webView.accessibilityElementsHidden = false
        hidden = false
        hasMenu = menu
        sendState()
    }

    /// 移到窗口最底层：不在窗口里的网页会被系统暂停，通话就断了
    fileprivate func park(from box: UIView?) {
        guard let webView, box == nil || webView.superview === box else { return }
        webView.endEditing(true)
        webView.removeFromSuperview()
        webView.isUserInteractionEnabled = false
        webView.accessibilityElementsHidden = true
        hidden = true
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        if let window = box?.window ?? windows.first(where: \.isKeyWindow) ?? windows.first {
            window.insertSubview(webView, at: 0)
        }
        sendState()
    }

    /// 看得到 / 看不到、有没有主菜单
    private func sendState() {
        guard bootstrapped, let webView, Self.originOf(webView.url) == serverOrigin else { return }
        webView.evaluateJavaScript("window.ardelvaTeamHidden=\(hidden);if(window.ardelvaTeamEmbed)window.ardelvaTeamEmbed.menu=\(hasMenu);window.dispatchEvent(new Event('ardelva-team-visible'))")
    }

    private func dispatchNativeHuddleEvent(_ payload: [String: Any]) {
        guard bootstrapped, let webView, Self.originOf(webView.url) == serverOrigin else { return }
        guard let jsonData = try? JSONSerialization.data(withJSONObject: payload),
              let jsonStr = String(data: jsonData, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('ardelva-native-huddle',{detail:\(jsonStr)}))")
    }

    // MARK: 载入

    private override init() {
        super.init()
        NativeHuddleManager.shared.onEvent = { [weak self] payload in
            self?.dispatchNativeHuddleEvent(payload)
        }
        cancelObserver = NotificationCenter.default.addObserver(
            forName: CallManager.callAnswerCancelledNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let meetingId = note.userInfo?["meetingId"] as? String ?? ""
            guard !meetingId.isEmpty else { return }
            Task { @MainActor [weak self] in
                self?.handleCallCancelled(meetingId: meetingId)
            }
        }
    }

    /// R4-P1-05：从深链中剥离已取消/超时会议的自动接听参数，防止 bootstrap 回退到旧 currentPath 或迟到 didFinish 触发入房
    private func sanitizeCancelledPath(_ raw: String) -> String {
        guard !cancelledMeetings.isEmpty,
              var comps = URLComponents(string: raw),
              let items = comps.queryItems,
              let accept = items.first(where: { $0.name == "acceptMeeting" })?.value,
              cancelledMeetings.contains(accept) else {
            return raw
        }
        let remaining = items.filter { $0.name != "acceptMeeting" && $0.name != "answerTicket" && $0.name != "video" }
        comps.queryItems = remaining.isEmpty ? nil : remaining
        return comps.string ?? (raw.split(separator: "?").first.map(String.init) ?? "/team")
    }

    private func handleCallCancelled(meetingId: String) {
        if cancelledMeetings.count > 128 { cancelledMeetings.removeAll() }
        cancelledMeetings.insert(meetingId)
        NativeHuddleManager.shared.disconnect(meetingId: meetingId, notifyWeb: false)
        if let pending = pendingPath {
            let cleaned = sanitizeCancelledPath(pending)
            pendingPath = cleaned == pending ? pending : nil
        }
        currentPath = sanitizeCancelledPath(currentPath)
        guard bootstrapped, let webView, Self.originOf(webView.url) == serverOrigin else { return }
        guard let jsonData = try? JSONEncoder().encode(["meetingId": meetingId]),
              let jsonStr = String(data: jsonData, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('ardelva-call-cancel',{detail:\(jsonStr)}))")
    }

    nonisolated func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let name = message.name
        let isMainFrame = message.frameInfo.isMainFrame
        let frameURL = message.frameInfo.request.url
        let body = message.body as? [String: Any]
        let meetingId = body?["meetingId"] as? String ?? ""
        let ok = body?["ok"] as? Bool ?? false
        let type = body?["type"] as? String ?? ""
        let unread = (body?["unread"] as? NSNumber)?.intValue ?? 0
        let call = body?["call"] as? String
        let ring = body?["ring"] as? String
        let path = body?["path"] as? String ?? ""
        // Native Huddle 桥字段在非隔离边界先抽取为值类型，避免跨并发域传递 [String: Any]
        let action = body?["action"] as? String ?? ""
        let orgId = body?["orgId"] as? String ?? ""
        let channelId = body?["channelId"] as? String ?? ""
        let channelName = body?["channelName"] as? String ?? ""
        let kind = body?["kind"] as? String ?? "group_meeting"
        let status = body?["status"] as? String
        let initialVideo = body?["initialVideo"] as? Bool ?? false
        let canScreenShare = body?["canScreenShare"] as? Bool ?? false
        let canEndAll = body?["canEndAll"] as? Bool
        let rtcUrl = body?["rtcUrl"] as? String ?? ""
        let rtcToken = body?["rtcToken"] as? String ?? ""
        let rtcIdentity = body?["rtcIdentity"] as? String ?? ""
        let startedAtMs = (body?["startedAt"] as? NSNumber)?.doubleValue
        let participantCount = (body?["participantCount"] as? NSNumber)?.intValue
        let screenSharerName = body?["screenSharerName"] as? String
        let revokedBy = body?["by"] as? String ?? ""
        let requestId = body?["requestId"] as? String ?? ""
        let conflict = body?["conflict"] as? Bool ?? false
        let currentSharerName = body?["currentSharerName"] as? String
        let errorMsg = body?["error"] as? String
        let names = body?["names"] as? [String: String] ?? [:]
        let notice = body?["message"] as? String
        let notesNotice = body?["notesNotice"] as? String
        let notesByOther = body?["notesByOther"] as? Bool ?? false
        let callerName = body?["callerName"] as? String ?? ""
        let noteId = body?["id"] as? String ?? ""
        let noteMeetingId = body?["noteMeetingId"] as? String ?? ""
        Task { @MainActor [weak self] in
            guard let self, isMainFrame,
                  let expectedOrigin = self.serverOrigin,
                  Self.originOf(frameURL) == expectedOrigin,
                  Self.originOf(self.webView?.url) == expectedOrigin else { return }
            if name == "ardelvaCallResult", !meetingId.isEmpty {
                CallManager.shared.completeAnswer(meetingId: meetingId, ok: ok)
            } else if name == "ardelvaTeam", type == "menu" {
                self.openMenu?()
            } else if name == "ardelvaTeam", type == "browser" {
                // Mac 版的网页组件没有 WebRTC，通话在系统浏览器里进行
                if path.hasPrefix("/team/"), let url = URL(string: self.base + self.safePath(path)) { UIApplication.shared.open(url) }
            } else if name == "ardelvaTeam", type == "note", !noteId.isEmpty {
                // 通话的界面收成小窗，不盖住要看的笔记
                NativeHuddleManager.shared.setMinimized(true)
                CloudPush.shared.openNote(serverId: noteId)
            } else if name == "ardelvaTeam", type == "state" {
                self.unread = unread
                self.call = call
                self.ring = ring
            } else if name == "ardelvaNativeHuddle" {
                switch action {
                case "connect":
                    guard !meetingId.isEmpty, !rtcUrl.isEmpty, !rtcToken.isEmpty else { return }
                    let startedAt = startedAtMs.map { Date(timeIntervalSince1970: $0 / 1000.0) } ?? Date()
                    let session = NativeHuddleSession(
                        meetingId: meetingId,
                        orgId: orgId,
                        channelId: channelId,
                        channelName: channelName.isEmpty ? String(localized: "音视频通话") : channelName,
                        kind: kind,
                        status: status ?? "active",
                        initialVideo: initialVideo,
                        canScreenShare: canScreenShare,
                        canEndAll: canEndAll ?? false,
                        rtcUrl: rtcUrl,
                        rtcToken: rtcToken,
                        rtcIdentity: rtcIdentity,
                        startedAt: startedAt,
                        serverParticipantCount: participantCount ?? 1,
                        screenSharerName: screenSharerName?.isEmpty == true ? nil : screenSharerName,
                        names: names
                    )
                    NativeHuddleManager.shared.connect(session)
                case "updateMeta":
                    guard !meetingId.isEmpty else { return }
                    NativeHuddleManager.shared.updateMeta(
                        meetingId: meetingId,
                        status: status,
                        participantCount: participantCount,
                        screenSharerName: screenSharerName,
                        canEndAll: canEndAll,
                        names: names,
                        notesNotice: notesNotice,
                        notesByOther: notesByOther
                    )
                case "incoming":
                    guard !meetingId.isEmpty else { return }
                    NativeHuddleManager.shared.showIncoming(NativeIncomingCall(
                        meetingId: meetingId, orgId: orgId, channelId: channelId,
                        callerName: callerName, isVideo: kind == "direct_video"
                    ))
                case "incomingEnded":
                    NativeHuddleManager.shared.incomingEnded(meetingId: meetingId)
                case "incomingFailed":
                    NativeHuddleManager.shared.answerFailed(meetingId: meetingId, message: notice ?? "")
                case "retryFailed":
                    NativeHuddleManager.shared.retryFailed(meetingId: meetingId, error: errorMsg ?? "")
                case "notesStart":
                    NativeHuddleManager.shared.startNotes(meetingId: meetingId, noteMeetingId: noteMeetingId, message: notice)
                case "notesResult":
                    NativeHuddleManager.shared.notesResult(meetingId: meetingId, message: errorMsg ?? notice)
                case "disconnect":
                    NativeHuddleManager.shared.disconnect(
                        meetingId: meetingId.isEmpty ? nil : meetingId,
                        notifyWeb: false
                    )
                case "maximize":
                    NativeHuddleManager.shared.setMinimized(
                        false,
                        meetingId: meetingId.isEmpty ? nil : meetingId,
                        notifyWeb: false
                    )
                case "screenShareRevoked":
                    guard !meetingId.isEmpty else { return }
                    NativeHuddleManager.shared.handleScreenShareRevoked(meetingId: meetingId, by: revokedBy)
                case "screenShareClaimResult":
                    guard !requestId.isEmpty else { return }
                    NativeHuddleManager.shared.resolveScreenShareClaim(
                        requestId: requestId,
                        ok: ok,
                        conflict: conflict,
                        currentSharerName: currentSharerName,
                        error: errorMsg
                    )
                default:
                    break
                }
            }
        }
    }

    private static func originOf(_ url: URL?) -> String? {
        guard let u = url, let scheme = u.scheme?.lowercased(), let host = u.host?.lowercased() else { return nil }
        let port = u.port.map { ":\($0)" } ?? ""
        return "\(scheme)://\(host)\(port)"
    }

    private var serverOrigin: String? {
        Self.originOf(URL(string: base))
    }

    private func safePath(_ raw: String) -> String {
        guard raw.hasPrefix("/"), !raw.hasPrefix("//"), !raw.hasPrefix("/\\") else { return "/team" }
        return sanitizeCancelledPath(raw)
    }

    func bootstrap() {
        bootstrapTask?.cancel()
        guard let webView,
              let meURL = URL(string: base + "/api/me"),
              let expectedOrigin = serverOrigin else { return }
        error = nil
        ready = false
        bootstrapped = false
        let initialPath = safePath(path)
        currentPath = initialPath
        if pendingPath == nil { pendingPath = initialPath }
        let token = self.token

        // P0-07 / P1-12：原生换取 HttpOnly Cookie 后加载最新目标路径（保留 bootstrap 期间到达的新深链）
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
                    if !Task.isCancelled { self.failed(String(localized: "服务器没有接受登录，请稍后重试")) }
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
                let targetPath = self.sanitizeCancelledPath(self.pendingPath ?? self.currentPath)
                self.pendingPath = nil
                self.currentPath = targetPath
                self.loadedPath = targetPath
                guard let targetURL = URL(string: self.base + targetPath) else { return }
                var pageReq = URLRequest(url: targetURL)
                pageReq.cachePolicy = .reloadIgnoringLocalCacheData
                webView.load(pageReq)
            } catch {
                if !Task.isCancelled { self.failed(error.localizedDescription) }
            }
        }
    }

    private func dispatchShellOpen(_ path: String, on webView: WKWebView) {
        guard Self.originOf(webView.url) == serverOrigin else { return }
        let cleanPath = sanitizeCancelledPath(path)
        guard let jsonData = try? JSONEncoder().encode(cleanPath), let jsonStr = String(data: jsonData, encoding: .utf8) else { return }
        loadedPath = cleanPath
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('ardelva-shell-open',{detail:\(jsonStr)}))")
    }

    private func navigate(to rawPath: String) {
        let next = safePath(rawPath)
        guard let webView else { return }
        if !bootstrapped {
            // P1-12：bootstrap / 首次加载未完成前，保留最新待跳转路径，防止 CallKit/推送深链被丢弃
            currentPath = next
            pendingPath = next
            return
        }
        currentPath = next
        dispatchShellOpen(next, on: webView)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard Self.originOf(webView.url) == serverOrigin else { return }
        if !bootstrapped {
            bootstrapped = true
            ready = true
            error = nil
            sendState()
        }
        if let rawPending = pendingPath {
            let pending = sanitizeCancelledPath(rawPending)
            pendingPath = nil
            if pending != loadedPath {
                currentPath = pending
                dispatchShellOpen(pending, on: webView)
            }
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if !bootstrapped { failed(error.localizedDescription) }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if !bootstrapped { failed(error.localizedDescription) }
    }

    /// 系统收回了网页进程（内存紧张）：页面会变成空白，重新打开
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        NativeHuddleManager.shared.disconnectAll(leaving: CloudAPI(base: base, token: token))
        call = nil
        ring = nil
        // 回到刚才的会话；参数不带，免得再接听一次旧的来电
        let last = webView.url
        path = Self.originOf(last) == serverOrigin && last?.path.hasPrefix("/team/") == true ? last!.path : "/team"
        pendingPath = nil
        bootstrap()
    }

    private func failed(_ message: String) {
        ready = false
        error = message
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
        // 点了分享链接：在这里载入会顶掉团队网页，通话也就断了，改用系统浏览器
        let shared = navigationAction.navigationType == .linkActivated && ["/l", "/f"].contains { url.path == $0 || url.path.hasPrefix($0 + "/") }
        if !shared, let serverOrigin, Self.originOf(url) == serverOrigin {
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
