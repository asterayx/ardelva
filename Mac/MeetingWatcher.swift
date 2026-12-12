import AppKit
import Foundation
import UserNotifications

// 检测到会议时提醒：会议 App（飞书、腾讯会议、Zoom、Teams、钉钉、Webex 等）开着、而且麦克风正被别的 App 用着，
// 就发一条通知「要录这场会议吗？」，点「开始录音」就开始（有正在进行的日程就记到那场日程上）。
// 每次麦克风被占用只提醒一次；正在录音时不提醒。只看进程名和麦克风状态，不读任何会议内容。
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
    @ObservationIgnored private var notified = false
    /// 「在开会议？」提醒还挂在通知中心里
    @ObservationIgnored private var pending = false

    /// 会议 App：bundle id 前缀或 App 名里的关键字
    private static let apps: [(match: [String], name: String)] = [
        (["us.zoom.", "zoom.us"], "Zoom"),
        (["com.microsoft.teams", "Microsoft Teams"], "Teams"),
        (["com.tencent.meeting", "腾讯会议", "TencentMeeting", "VooV"], String(localized: "腾讯会议")),
        (["com.bytedance.lark", "com.bytedance.macos.feishu", "com.electron.lark", "飞书", "Feishu", "Lark"], String(localized: "飞书")),
        (["com.alibaba.DingTalkMac", "钉钉", "DingTalk"], String(localized: "钉钉")),
        (["com.cisco.webex", "Webex"], "Webex"),
        (["com.tinyspeck.slackmacgap"], "Slack"),
    ]

    func start() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in
            Task { @MainActor in MeetingWatcher.shared.check() }
        }
    }

    private func check() {
        guard enabled, Account.shared.signedIn else { return }
        if Recorder.shared.isRecording || Self.recordingHere() != nil { notified = true; withdraw(); return }
        guard SystemAudioTap.microphoneInUse() else { notified = false; withdraw(); return }
        guard !notified, let app = Self.runningMeetingApp() else { return }
        notified = true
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
        let using = SystemAudioTap.appsUsingMicrophone()
        if using.contains(where: { $0.hasPrefix("com.ardelva.app") }) { return String(localized: "Ardelva App") }
        let meetingIDs = apps.flatMap { $0.match.filter { $0.contains(".") } }
        let browser = using.contains { id in browsers.contains { id.hasPrefix($0) } }
        let meeting = using.contains { id in meetingIDs.contains { id.hasPrefix($0) } }
        return browser && meeting ? String(localized: "网页版") : nil
    }

    static func runningMeetingApp() -> String? {
        for a in NSWorkspace.shared.runningApplications {
            let id = a.bundleIdentifier ?? ""
            let name = a.localizedName ?? ""
            for app in apps where app.match.contains(where: { id.hasPrefix($0) || name.localizedCaseInsensitiveContains($0) }) {
                return app.name
            }
        }
        return nil
    }
}
