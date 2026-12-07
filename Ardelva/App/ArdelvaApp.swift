import SwiftUI
import UserNotifications

@main
struct ArdelvaApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var store: AppStore
    @State private var runner: AgentRunner
    @State private var memory: MemoryManager
    @State private var cloud: CloudSession
    @State private var tts: TTSPlayer
    @State private var notes: NotesStore

    init() {
        // 导航栏、标签栏等 UIKit 部分的字体（Noto Sans / Noto Serif + 中文 CJK）
        Typography.applyAppearance()
        let s = AppStore()
        let c = CloudSession(store: s)
        let m = MemoryManager(store: s)
        m.cloud = c
        let r = AgentRunner(store: s, memory: m, cloud: c)
        c.runner = r
        c.memory = m
        let t = TTSPlayer()
        t.store = s
        r.tts = t
        c.tts = t
        let n = NotesStore()
        n.cloud = c
        n.lang = NoteLang(s.settings)
        c.notes = n
        m.notes = n
        NoteSuggestionStore.shared.attach(cloud: c, notes: n, memory: m)
        _notes = State(initialValue: n)
        CloudPush.shared.attach(store: s, cloud: c, notes: n)
        _store = State(initialValue: s)
        _memory = State(initialValue: m)
        _runner = State(initialValue: r)
        _cloud = State(initialValue: c)
        _tts = State(initialValue: t)
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environment(store)
                .environment(runner)
                .environment(memory)
                .environment(cloud)
                .environment(tts)
                .environment(notes)
                .task {
                    cloud.start()
                    await memory.load()
                    // 第一次启用记忆系统时，把以前的对话存进知识库（云端模式由服务端负责）
                    if !cloud.isActive, store.settings.indexConversations, await memory.needsConversationBackfill() {
                        memory.indexAllConversations()
                    }
                }
                // ardelva://inbox （分享扩展的通知、快捷指令会打开这个地址）
                .onOpenURL { url in
                    if url.host == "inbox" { runner.importInbox() }
                    if url.host == "translate" { store.selectedTab = .translate }
                }
        }
    }
}

struct ContentView: View {
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(MemoryManager.self) private var memory
    @Environment(CloudSession.self) private var cloud
    @Environment(NotesStore.self) private var notes
    @Environment(\.scenePhase) private var scenePhase
    @State private var watch = RunWatch()

    @Environment(\.horizontalSizeClass) private var sizeClass

    /// iPad、Mac 等宽窗口用左侧栏（和网页一致）；手机（包括横屏的大屏手机）和窄的分屏窗口用标签栏
    private var useSidebar: Bool {
        sizeClass == .regular && UIDevice.current.userInterfaceIdiom != .phone
    }

    var body: some View {
        Group {
            if useSidebar {
                SidebarRootView(initial: store.selectedTab)
            } else {
                AppTabView()
            }
        }
        .overlay(alignment: .top) { RunNoticeBanner().animation(.snappy, value: watch.notice) }
        // 多个对话同时运行：别的对话跑完时提示（未读点、顶部横幅）
        .onChange(of: runner.busyConversationIDs, initial: true) { watch.update(runner.busyConversationIDs, store: store) }
        .environment(watch)
        // 界面语言属于账号：别的设备改了时，下次打开 App 用新的语言
        .onChange(of: store.settings.language, initial: true) {
            AppLanguage.apply(store.settings.language)
            notes.lang = NoteLang(store.settings)
        }
        // 全局默认字体：Noto Sans（中文 Noto Sans SC），跟随动态字体
        .appFont(.body)
        .onChange(of: scenePhase, initial: true) {
            cloud.scenePhaseChanged(scenePhase)
            if scenePhase == .active {
                runner.importInbox()
                memory.consolidateIfDue()
                // 账号用户在本机模式：拉一次记忆镜像，发出排队的修改
                memory.scheduleMirrorSync()
                // 笔记可能在「文件」App 或其他编辑器里改过
                notes.reload()
                notes.scheduleSync(after: 1)
            } else {
                store.save()
            }
        }
    }
}

/// 手机和窄窗口：底部标签栏
private struct AppTabView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        @Bindable var store = store
        TabView(selection: $store.selectedTab) {
            ConversationsView()
                .tabItem { Label("助理", systemImage: "bubble.left.and.bubble.right") }
                .tag(AppTab.chats)
            NotesHomeView()
                .tabItem { Label("知识库", systemImage: "note.text") }
                .tag(AppTab.notes)
            PlanView()
                .tabItem { Label("计划", systemImage: "calendar.badge.checkmark") }
                .tag(AppTab.plan)
            NavigationStack { TranslateView() }
                .tabItem { Label("翻译", systemImage: "character.bubble") }
                .tag(AppTab.translate)
            MoreView()
                .tabItem { Label("更多", systemImage: "ellipsis.circle") }
                .tag(AppTab.more)
        }
    }
}

/// 让 App 在前台时也能显示本地通知横幅；点分享扩展发出的通知时导入内容。
/// 云端模式：接收 APNs 设备令牌；点推送时打开对应的对话
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse) async {
        // 云端推送带 convId：打开那个对话；带 notePath（紧急邮件）：打开那篇笔记
        let info = response.notification.request.content.userInfo
        if let path = info["notePath"] as? String {
            await MainActor.run { CloudPush.shared.openNote(path) }
            return
        }
        guard let s = info["convId"] as? String, let id = UUID(uuidString: s) else { return }
        await MainActor.run { CloudPush.shared.open(id) }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in CloudPush.shared.didRegister(token: hex) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        let message = error.localizedDescription
        Task { @MainActor in CloudPush.shared.cloud?.lastError = String(localized: "无法注册推送通知：\(message)") }
    }
}
