import AppKit
import Foundation
import UserNotifications

// 检测到会议时提醒：确认当前实际占用麦克风的进程属于已知会议 App（飞书、腾讯会议、Zoom、Teams、钉钉、Webex、Slack 等），
// 就发一条通知「要录这场会议吗？」，点「开始录音」就开始（有正在进行的日程就记到那场日程上）。
// 只按实际用麦的进程识别，不扫后台常驻进程（避免飞书挂在后台时把别的会议都误报成飞书）。
// 每次麦克风被占用只提醒一次；正在录音时不提醒。只看进程信息和麦克风状态，不读任何会议内容。
// 这台 Mac 上已经在用 Ardelva App 或网页录音时也不提醒（看是哪些进程在用麦克风），提醒发出后才开始录的，把提醒收回。

@MainActor @Observable
final class MeetingWatcher {
    static let shared = MeetingWatcher()
    static let category = "meeting-detected"
    static let startAction = "start-recording"

    var enabled: Bool {
        get { access(keyPath: \.enabled); return UserDefaults.standard.object(forKey: "detectMeetings") as? Bool ?? true }
        set { withMutation(keyPath: \.enabled) { UserDefaults.standard.set(newValue, forKey: "detectMeetings") } }
    }

    @ObservationIgnored private var timer: Timer?
    @ObservationIgnored private var notifiedApp: String?
    /// 本轮麦克风占用期间已在本机录过音：在麦克风释放前不再重复弹窗
    @ObservationIgnored private var suppressed = false
    /// 「在开会议？」提醒还挂在通知中心里
    @ObservationIgnored private var pending = false

    private struct MeetingAppRule {
        let bundlePrefixes: [String]
        let nameKeywords: [String]
        let name: String
    }

    private struct MicClient {
        let bundleIDs: [String]
        let names: [String]

        func hasBundlePrefix(_ prefix: String) -> Bool {
            let p = prefix.lowercased()
            return bundleIDs.contains { $0.lowercased().hasPrefix(p) }
        }

        func hasNameKeyword(_ keyword: String) -> Bool {
            names.contains { $0.localizedCaseInsensitiveContains(keyword) }
        }
    }

    /// 会议 App：按 bundle id 前缀或 App 名关键字匹配（仅针对当前实际占用麦克风的进程及其所属主 .app）
    private static let apps: [MeetingAppRule] = [
        .init(bundlePrefixes: ["us.zoom.", "zoom.us"], nameKeywords: ["zoom.us", "Zoom Workplace", "Zoom"], name: "Zoom"),
        .init(bundlePrefixes: ["com.microsoft.teams"], nameKeywords: ["Microsoft Teams"], name: "Teams"),
        .init(bundlePrefixes: ["com.tencent.meeting", "com.tencent.wemeet", "com.tencent.voov"], nameKeywords: ["腾讯会议", "TencentMeeting", "VooV"], name: String(localized: "腾讯会议")),
        .init(bundlePrefixes: ["com.bytedance.lark", "com.bytedance.macos.feishu", "com.electron.lark", "com.larksuite."], nameKeywords: ["飞书", "Feishu", "Lark"], name: String(localized: "飞书")),
        .init(bundlePrefixes: ["com.alibaba.DingTalkMac", "com.laiwang.DingTalk"], nameKeywords: ["钉钉", "DingTalk"], name: String(localized: "钉钉")),
        .init(bundlePrefixes: ["com.cisco.webex", "Cisco-Systems.Spark"], nameKeywords: ["Webex"], name: "Webex"),
        .init(bundlePrefixes: ["com.tinyspeck.slackmacgap"], nameKeywords: ["Slack"], name: "Slack"),
    ]

    func start() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in
            Task { @MainActor in MeetingWatcher.shared.check() }
        }
    }

    private func check() {
        guard enabled, Account.shared.signedIn else { return }
        let processes = SystemAudioTap.processesUsingMicrophone()
        if Recorder.shared.isRecording || Self.recordingHere(from: processes) != nil {
            suppressed = true
            withdraw()
            return
        }
        guard !processes.isEmpty || SystemAudioTap.microphoneInUse() else {
            suppressed = false
            notifiedApp = nil
            withdraw()
            return
        }
        guard !suppressed, let app = Self.activeMeetingApp(from: processes), notifiedApp != app else { return }
        notifiedApp = app
        pending = true
        let c = UNMutableNotificationContent()
        c.title = String(localized: "在开\(app)会议？")
        if let e = MeetingStore.shared.current {
            c.body = String(localized: "录下来记进「\(e.title)」的会议笔记：你说的记成「我」，电脑里传出的声音记成「对方」。")
        } else {
            c.body = String(localized: "录下来记进会议笔记：你说的记成「我」，电脑里传出的声音记成「对方」。")
        }
        c.categoryIdentifier = Self.category
        c.userInfo = ["app": app]
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "meeting-detected", content: c, trigger: nil))
        Task { await MeetingStore.shared.refresh() }
    }

    /// 收回还挂着的「在开会议？」提醒
    private func withdraw() {
        guard pending else { return }
        pending = false
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["meeting-detected"])
    }

    /// 浏览器（录音、共享时用麦克风的常是它们的 helper / GPU 进程，按前缀认）
    private static let browsers = ["com.google.Chrome", "com.apple.Safari", "com.apple.WebKit", "com.microsoft.edgemac", "org.mozilla.firefox",
                                   "company.thebrowser.", "com.brave.Browser", "com.operasoftware.", "com.vivaldi."]

    /// 这台 Mac 上正在用 Ardelva 录音的地方：App，或者网页（浏览器在用麦克风、会议 App 自己也在用——浏览器就不是在开会，多半是在录音）。
    /// 返回给用户看的名字；没有返回 nil
    static func recordingHere() -> String? {
        recordingHere(from: SystemAudioTap.processesUsingMicrophone())
    }

    static func recordingHere(from processes: [SystemAudioTap.AudioClientProcess]) -> String? {
        let clients = resolveMicClients(from: processes)
        if clients.contains(where: { $0.hasBundlePrefix("com.ardelva.app") }) { return String(localized: "Ardelva App") }
        let browser = clients.contains { client in browsers.contains { client.hasBundlePrefix($0) } }
        let meeting = clients.contains { matchMeetingApp($0) != nil }
        return browser && meeting ? String(localized: "网页版") : nil
    }

    /// 当前真正正在占用麦克风的会议 App 名称；只检查活跃输入进程，绝不回退到后台常驻应用列表
    static func activeMeetingApp() -> String? {
        activeMeetingApp(from: SystemAudioTap.processesUsingMicrophone())
    }

    static func activeMeetingApp(from processes: [SystemAudioTap.AudioClientProcess]) -> String? {
        for client in resolveMicClients(from: processes) {
            if let app = matchMeetingApp(client) { return app }
        }
        return nil
    }

    private static func resolveMicClients(from processes: [SystemAudioTap.AudioClientProcess]) -> [MicClient] {
        let selfPID = ProcessInfo.processInfo.processIdentifier
        return processes.compactMap { p in
            guard p.pid != selfPID else { return nil }
            var bundleIDs: [String] = []
            var names: [String] = []
            func addID(_ s: String?) {
                guard let s, !s.isEmpty, !bundleIDs.contains(s) else { return }
                bundleIDs.append(s)
            }
            func addName(_ s: String?) {
                guard let s, !s.isEmpty, !names.contains(s) else { return }
                names.append(s)
            }

            addID(p.bundleID)
            if p.pid > 0, let running = NSRunningApplication(processIdentifier: p.pid) {
                addID(running.bundleIdentifier)
                addName(running.localizedName)
                if let appURL = running.bundleURL.flatMap({ outermostAppURL(forPath: $0.path) }) {
                    appendBundleInfo(from: appURL, addID: addID, addName: addName)
                }
            }
            if let appURL = outermostAppURL(forPath: p.executablePath) {
                appendBundleInfo(from: appURL, addID: addID, addName: addName)
            }
            if bundleIDs.contains(where: { $0.lowercased().hasPrefix("com.ardelva.recorder") }) { return nil }
            return MicClient(bundleIDs: bundleIDs, names: names)
        }
    }

    private static func appendBundleInfo(from appURL: URL, addID: (String?) -> Void, addName: (String?) -> Void) {
        addName(appURL.deletingPathExtension().lastPathComponent)
        if let bundle = Bundle(url: appURL) {
            addID(bundle.bundleIdentifier)
            addName(bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
            addName(bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
        }
    }

    /// 从 helper / 子进程的可执行文件路径反查最外层主 .app 包（例如 .../zoom.us.app/Contents/Frameworks/CptHost.app/... -> .../zoom.us.app）
    private static func outermostAppURL(forPath path: String) -> URL? {
        guard !path.isEmpty else { return nil }
        let components = URL(fileURLWithPath: path).pathComponents
        guard let idx = components.firstIndex(where: { $0.lowercased().hasSuffix(".app") }) else { return nil }
        var base = URL(fileURLWithPath: "/")
        for comp in components.prefix(idx + 1) where comp != "/" {
            base.appendPathComponent(comp)
        }
        return base
    }

    private static func matchMeetingApp(_ client: MicClient) -> String? {
        for app in apps {
            if app.bundlePrefixes.contains(where: { client.hasBundlePrefix($0) })
                || app.nameKeywords.contains(where: { client.hasNameKeyword($0) }) {
                return app.name
            }
        }
        return nil
    }
}
