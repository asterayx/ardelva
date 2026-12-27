import Foundation
import UIKit
import UserNotifications

/// 云端模式的推送：任务完成、需要手机处理时，服务端在 App 不在前台时通过 APNs 通知。
@MainActor
final class CloudPush {
    static let shared = CloudPush()

    weak var store: AppStore?
    weak var cloud: CloudSession?
    weak var notes: NotesStore?
    /// APNs 设备令牌（十六进制）
    private(set) var deviceToken: String?
    /// 冷启动时点开的推送，等 store 就绪后再打开
    private var pendingOpen: UUID?
    private var pendingNote: String?
    private var pendingTeamPath: String?

    func attach(store: AppStore, cloud: CloudSession, notes: NotesStore) {
        self.store = store
        self.cloud = cloud
        self.notes = notes
        if let id = pendingOpen {
            pendingOpen = nil
            open(id)
        }
        if let p = pendingNote {
            pendingNote = nil
            openNote(p)
        }
        if let t = pendingTeamPath {
            pendingTeamPath = nil
            openTeam(t)
        }
    }

    /// 开启云端模式时请求通知权限并注册远程推送
    func requestAuthorizationAndRegister() {
        Task {
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    /// 启动时：已经授权过就直接注册（设备令牌可能会变）
    func registerIfAuthorized() {
        Task {
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            if settings.authorizationStatus == .notDetermined {
                _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
            }
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func didRegister(token: String) {
        guard token != deviceToken else { return }
        deviceToken = token
        let c = cloud
        Task { await c?.registerDevice() }
    }

    /// 点推送：打开对应的对话
    func open(_ convID: UUID) {
        guard let store else {
            pendingOpen = convID
            return
        }
        store.selectedTab = .chats
        store.openConversationID = convID
    }

    /// 点了对话回复里的 [[笔记]]（「笔记#标题」只认前面的笔记名）：按名字找到那篇打开；
    /// 助理刚新建、本机还没同步下来时先同步，再等一会儿找（最多 5 秒）
    func openNoteLink(_ full: String, exactPath: Bool = false) {
        // 录音助手传的是完整文件路径，# 也属于文件名，不能跳到其他目录的同名笔记。
        let target = exactPath ? full : (full.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? full)
            .trimmingCharacters(in: .whitespaces)
        guard !target.isEmpty, let notes else { return }
        let find = { () -> String? in
            if exactPath {
                let key = NotePaths.key(notes.currentPath(target) ?? target)
                return notes.items.first { !$0.isDir && NotePaths.key($0.path) == key }?.path
            }
            let files = notes.items.filter { !$0.isDir }
            if let p = NotePaths.resolve(target, in: files.filter(\.isMarkdown).map(\.path)) { return p }
            let name = NotePaths.fileName(target).lowercased()
            return files.first { $0.path == target || $0.name.lowercased() == name }?.path
        }
        if let p = find() { openNote(p); return }
        notes.scheduleSync(after: 0)
        Task { @MainActor in
            for _ in 0..<10 {
                try? await Task.sleep(for: .milliseconds(500))
                if let p = find() { self.openNote(p); return }
            }
            if exactPath { self.cloud?.report(String(localized: "这篇笔记还没同步到这台设备，稍后再试")) }
        }
    }

    /// 点紧急邮件的推送：到「笔记」打开那篇详情（还没同步下来时先同步）
    func openNote(_ path: String) {
        PerfMarks.mark("note.open")
        guard let store, let notes else {
            pendingNote = path
            return
        }
        notes.scheduleSync(after: 0)
        notes.openPath = path
        store.selectedTab = .notes
    }

    /// 点团队 IM / Huddle 来电推送或 CallKit 接听：切到「团队」并直达对应组织会话
    func openTeam(_ path: String) {
        let safe = path.hasPrefix("/") && !path.hasPrefix("//") && !path.hasPrefix("/\\") ? path : "/team"
        guard let store else {
            pendingTeamPath = safe
            return
        }
        store.teamPath = safe
        store.selectedTab = .team
    }
}
