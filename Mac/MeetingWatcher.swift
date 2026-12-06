import AppKit
import Foundation
import UserNotifications

// 检测到会议时提醒：会议 App（飞书、腾讯会议、Zoom、Teams、钉钉、Webex 等）开着、而且麦克风正被别的 App 用着，
// 就发一条通知「要录这场会议吗？」，点「开始录音」就开始（有正在进行的日程就记到那场日程上）。
// 每次麦克风被占用只提醒一次；正在录音时不提醒。只看进程名和麦克风状态，不读任何会议内容。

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
        if Recorder.shared.isRecording { notified = true; return }
        guard SystemAudioTap.microphoneInUse() else { notified = false; return }
        guard !notified, let app = Self.runningMeetingApp() else { return }
        notified = true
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
