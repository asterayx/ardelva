import AppKit
import SwiftUI
import UserNotifications

// Ardelva 录音助手（macOS 14.4+，菜单栏小工具）：给桌面版飞书、腾讯会议、Zoom、Teams 等开会时用。
// 两路分开录：麦克风是「我」，电脑播放的声音（Core Audio 系统音频旁路）是「对方」，
// 在停顿处切段（15～30 秒）上传到服务器，转写进会议笔记的转写稿（和网页、iPhone 是同一场会议、同一套接口，见 server/PROTOCOL.md「会议笔记」）。
// 只做录音和上传：会议笔记在网页或 iPhone 上看、整理。

@main
struct RecorderApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var account = Account.shared
    @State private var recorder = Recorder.shared
    @State private var uploader = Uploader.shared

    var body: some Scene {
        MenuBarExtra {
            MenuView()
                .environment(account)
                .environment(recorder)
                .environment(uploader)
        } label: {
            // 录音时图标变成红点 + 时长
            if recorder.isRecording {
                Label { Text(recorder.elapsedText) } icon: { Image(systemName: "record.circle.fill") }
                    .labelStyle(.titleAndIcon)
            } else {
                Image(systemName: uploader.pending > 0 ? "waveform.badge.exclamationmark" : "waveform")
            }
        }
        .menuBarExtraStyle(.window)
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        // 只在菜单栏，不进程序坞
        NSApp.setActivationPolicy(.accessory)
        let c = UNUserNotificationCenter.current()
        c.delegate = self
        c.setNotificationCategories([
            UNNotificationCategory(identifier: MeetingWatcher.category, actions: [
                UNNotificationAction(identifier: MeetingWatcher.startAction, title: String(localized: "开始录音"), options: []),
            ], intentIdentifiers: []),
        ])
        c.requestAuthorization(options: [.alert, .sound]) { _, _ in }
        Task { @MainActor in
            Uploader.shared.kick()
            MeetingWatcher.shared.start()
        }
    }

    /// 菜单栏图标可能看不到（刘海屏上图标太多被挡住、「系统设置 → 菜单栏」里没允许）：
    /// 再打开一次 App（访达、聚焦搜索、启动台）时，用一个普通窗口显示同一个面板
    private var panelWindow: NSWindow?

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        MainActor.assumeIsolated { showPanelWindow() }
        return false
    }

    @MainActor private func showPanelWindow() {
        if panelWindow == nil {
            let root = MenuView()
                .environment(Account.shared)
                .environment(Recorder.shared)
                .environment(Uploader.shared)
            let w = NSWindow(contentViewController: NSHostingController(rootView: root))
            w.title = String(localized: "Ardelva 录音助手")
            w.styleMask = [.titled, .closable, .miniaturizable]
            w.isReleasedWhenClosed = false
            w.center()
            panelWindow = w
        }
        NSApp.activate(ignoringOtherApps: true)
        panelWindow?.makeKeyAndOrderFront(nil)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // 退出前把正在录的这一段收尾放进上传队列（没传完的下次打开接着传）
        MainActor.assumeIsolated { Recorder.shared.stop() }
        return .terminateNow
    }

    /// Ardelva App 交过来的录音（ardelva-recorder://record、stop），见 AppHandoff
    func application(_ application: NSApplication, open urls: [URL]) {
        Task { @MainActor in for u in urls { await AppHandoff.handle(u) } }
    }

    // 「检测到会议」通知上点了「开始录音」
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let action = response.actionIdentifier
        let app = response.notification.request.content.userInfo["app"] as? String
        Task { @MainActor in
            if action == MeetingWatcher.startAction || action == UNNotificationDefaultActionIdentifier {
                await Recorder.shared.startDetected(appName: app)
            }
            completionHandler()
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }
}
