import SwiftUI
import CoreSpotlight
import UniformTypeIdentifiers
import UserNotifications
import os

/// 性能测量的时间点（测试计划 3.4）：调试版写到系统日志，记距进程启动多少毫秒，正式版什么也不做。
///   xcrun simctl spawn <模拟器> log show --last 10m --style compact --predicate 'subsystem == "com.ardelva.perf"'
/// 界面测试（WalkthroughTests 的 testPerf…）自己计时含 XCUITest 等界面空闲的时间，App 真正花的时间看这里。
enum PerfMarks {
    #if DEBUG
    private static let log = Logger(subsystem: "com.ardelva.perf", category: "marks")
    private static let start: Date = {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return Date() }
        let t = info.kp_proc.p_un.__p_starttime
        return Date(timeIntervalSince1970: Double(t.tv_sec) + Double(t.tv_usec) / 1_000_000)
    }()
    nonisolated(unsafe) private static var once = Set<String>()
    static func mark(_ name: String, once: Bool = false) {
        if once { guard Self.once.insert(name).inserted else { return } }
        note("\(name) \(Int(Date().timeIntervalSince(start) * 1000)) ms")
    }
    /// 记一行。给了 ARDELVA_PERF_LOG 时同时写进那个文件（系统日志一条最长 1 KB，放不下调用栈）
    static func note(_ text: String) {
        log.notice("\(text, privacy: .public)")
        guard let file else { return }
        writer.async {
            file.seekToEndOfFile()
            file.write(Data((text + "\n").utf8))
        }
    }
    private static let writer = DispatchQueue(label: "ardelva.perf-log")
    private static let file: FileHandle? = {
        guard let path = ProcessInfo.processInfo.environment["ARDELVA_PERF_LOG"] else { return nil }
        if !FileManager.default.fileExists(atPath: path) { FileManager.default.createFile(atPath: path, contents: nil) }
        return FileHandle(forWritingAtPath: path)
    }()
    #else
    @inline(__always) static func mark(_ name: @autoclosure () -> String, once: Bool = false) {}
    #endif
}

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
        PerfMarks.mark("app.init")
        // 第一次建 WebSocket 时系统要加载网络组件，在主线程上会卡一两秒（启动时连云端）：先在后台建一个不用的，让它在后台加载
        DispatchQueue.global(qos: .userInitiated).async {
            if let u = URL(string: "wss://localhost/") { _ = URLSession.shared.webSocketTask(with: u) }
        }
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
        // 离线可用的网页页面（待办等）用这个笔记库回答 /api/notes/…
        LocalNotesAPI.attach(n)
        n.cloud = c
        n.lang = NoteLang(s.settings)
        c.notes = n
        m.notes = n
        NoteSuggestionStore.shared.attach(cloud: c, notes: n)
        _notes = State(initialValue: n)
        CloudPush.shared.attach(store: s, cloud: c, notes: n)
        CallManager.shared.attach(cloud: c)
        _store = State(initialValue: s)
        _memory = State(initialValue: m)
        _runner = State(initialValue: r)
        _cloud = State(initialValue: c)
        _tts = State(initialValue: t)
        PerfMarks.mark("app.init.done")
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .onAppear { PerfMarks.mark("app.appear", once: true) }
                // 系统控件的强调色：和资源里的 AccentColor 是同一个颜色，这里再明确设一次（只靠资源时模拟器里仍是系统蓝）
                .tint(Theme.action)
                .environment(store)
                .environment(runner)
                .environment(memory)
                .environment(cloud)
                .environment(tts)
                .environment(notes)
                .task {
                    HangWatch.start()
                    #if DEBUG
                    PerfProbe.start()
                    #endif
                    cloud.start()
                    // 预先建好网页（第一次打开笔记、第一条回复不用等网页加载）。每个网页是一个单独的进程，
                    // 和首页一起同时启动会互相抢，每个都要好几秒：先让首页出来，再一个一个建。
                    // 新建网页时要等网页进程起来，主线程会被挡住（启动时网页进程要好几秒才起来，曾经卡住界面 6 秒多）：
                    // 阅读页等编辑器的网页加载好（网页进程已经起来）、界面再空闲两秒以后才建
                    try? await Task.sleep(for: .milliseconds(800))
                    if !EditorPool.started { EditorPool.warm() }
                    for _ in 0..<40 where !EditorPool.warmReady { try? await Task.sleep(for: .milliseconds(500)) }
                    try? await Task.sleep(for: .seconds(2))
                    ReaderPool.warm()
                    // 页面索引（子页面数、页面查询用）也趁空闲在后台读好，第一次打开笔记时就不用再读全库
                    await notes.warmPageIndex(NoteTemplates.settings(store.settings))
                    // 整屏网页（记忆、定时任务、运行统计、待办…）也备一个，第一次进去不用对着空白等
                    try? await Task.sleep(for: .seconds(2))
                    ScreenPool.warm()
                    // 系统搜索的索引：启动后补上不在线时变了的笔记
                    SpotlightIndex.schedule(notes, cloud: cloud, after: 3)
                }
                // 会议录音的实时字幕开关（设置里，各设备同步）
                .onChange(of: store.settings.meetingLiveCaptions, initial: true) { _, v in MeetingRecorder.shared.liveCaptions = v != false }
                // 登录后：拉记忆；旧版本「本机模式」的对话和记忆存成笔记（只做一次，见 LocalModeMigration）
                .task(id: cloud.isSignedIn) {
                    // 没登录（退出了、登录失效了、还没登录过）：系统搜索和桌面小组件里不留笔记和待办
                    guard cloud.isSignedIn else { SpotlightIndex.clear(); WidgetFeed.clear(); Inbox.owner = ""; return }
                    CallManager.shared.start()
                    Inbox.owner = notes.accountKey
                    SpotlightIndex.schedule(notes, cloud: cloud, after: 3)
                    await memory.load()
                    LocalModeMigration.runIfNeeded(store: store, notes: notes)
                }
                // 在系统搜索（Spotlight）里点了一篇笔记
                .onContinueUserActivity(CSSearchableItemActionType) { SpotlightIndex.open($0) }
                // 笔记变了：过一会儿更新系统搜索的索引（只处理变了的几篇）
                .onReceive(NotificationCenter.default.publisher(for: .localNotesChanged)) { _ in
                    SpotlightIndex.schedule(notes, cloud: cloud)
                    DevicePlanAlerts.refresh(notes, store: store, cloud: cloud)
                }
                .onChange(of: notes.deviceOnly && cloud.isSignedIn, initial: true) { _, _ in
                    DevicePlanAlerts.refresh(notes, store: store, cloud: cloud)
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
                    DevicePlanAlerts.refresh(notes, store: store, cloud: cloud)
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)) { _ in
                    DevicePlanAlerts.refresh(notes, store: store, cloud: cloud)
                }
                // ardelva://inbox （分享扩展的通知、快捷指令会打开这个地址）
                .onOpenURL { url in
                    // 在「文件」、访达、别的 App 里用 Ardelva 打开 Markdown 文件：导入笔记库并打开
                    if url.isFileURL { openMarkdownFile(url); return }
                    if url.host == "inbox" { importSharedNotes(); runner.importInbox() }
                    // 桌面小组件的几个入口
                    if url.host == "plan" { store.selectedTab = .plan }
                    if url.host == "team" { CloudPush.shared.openTeam("/team") }
                    if url.host == "new-chat" { store.selectedTab = .chats; store.openConversationID = UUID() }
                    if url.host == "daily", let r = try? notes.openDaily(NoteTemplates.settings(store.settings)) {
                        if let c = r.cursor { notes.pendingCursor[r.path] = c }
                        CloudPush.shared.openNote(r.path)
                    }
                    if url.host == "inspiration" || url.host == "translate", let p = try? notes.createInspiration() { CloudPush.shared.openNote(p) }
                    // Mac：录音助手回话（交给它录音开始了、开始不了、停了）
                    if url.host == "recorder" { MeetingRecorder.shared.handleHelperURL(url) }
                    // ardelva://note?path=… （Mac 录音助手里点「会议笔记」）：只打开文件（不把文件夹当文件预览）；
                    // 刚建的笔记还没同步下来时先同步再打开
                    if url.host == "note", let p = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "path" })?.value {
                        CloudPush.shared.openNoteLink(p, exactPath: true)
                    }
                }
        }
        .commands { AppCommands() }
        WindowGroup(for: LibraryWindow.self) { $document in
            LibraryDocumentWindow(window: document)
                .tint(Theme.action)
                .environment(store)
                .environment(runner)
                .environment(memory)
                .environment(cloud)
                .environment(tts)
                .environment(notes)
                .appFont(.body)
        }
    }
}

extension ArdelvaApp {
    /// 外面的 Markdown 文件导入笔记库后打开那篇笔记（阅读状态）
    @MainActor func openMarkdownFile(_ url: URL) { ExternalNotes.openFiles([url], notes: notes, cloud: cloud) }
    @MainActor func importSharedNotes() { ExternalNotes.importShared(notes: notes, cloud: cloud) }
}

/// 外面来的文件（「打开方式」、分享、拖进窗口）：Markdown、txt 存进个人库的根目录，以阅读状态打开；别的文件存进「附件」
enum ItemTypes {
    static let markdown = UTType(importedAs: "net.daringfireball.markdown", conformingTo: .plainText)
}

enum ExternalNotes {
    static let extensions: Set<String> = ["md", "markdown", "mdown", "txt"]
    static func accepts(_ url: URL) -> Bool { url.isFileURL && extensions.contains(url.pathExtension.lowercased()) }

    /// 几个文件一起来时都导入，打开最后一个
    @MainActor static func open(_ urls: [URL], notes: NotesStore, cloud: CloudSession) {
        var last: String?
        for url in urls where accepts(url) {
            do { last = try notes.importMarkdownFile(url) }
            catch { cloud.report(String(localized: "「\(url.lastPathComponent)」没能导入：\(error.localizedDescription)")) }
        }
        if let last { CloudPush.shared.openNote(last) }
    }

    static let markdownExtensions: Set<String> = ["md", "markdown", "mdown"]
    static func isMarkdown(_ url: URL) -> Bool { markdownExtensions.contains(url.pathExtension.lowercased()) }
    /// 纯文本（txt）和 Markdown 一样存成笔记直接打开；读不出文字或超过单篇笔记上限的，原样存进「附件」（和网页导入一样）
    static func isPlainText(_ url: URL) -> Bool { url.pathExtension.lowercased() == "txt" }

    /// 用 Ardelva 打开的文件（「文件」「访达」里的打开方式、分享到 Ardelva、拖到程序坞的图标上）：
    /// Markdown、txt 存成笔记，别的文件原样存进「附件」；几个一起来时都存，打开最后一个
    @MainActor static func openFiles(_ urls: [URL], notes: NotesStore, cloud: CloudSession) {
        var last: String?
        for url in urls where url.isFileURL {
            do {
                if (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
                    throw CocoaError(.fileReadUnsupportedScheme, userInfo: [NSLocalizedDescriptionKey: String(localized: "不能导入文件夹")])
                }
                if isMarkdown(url) { last = try notes.importMarkdownFile(url) }
                else if isPlainText(url), let p = try? notes.importMarkdownFile(url) { last = p }
                else { last = try notes.importAttachmentFile(url) }
            } catch {
                cloud.report(String(localized: "「\(url.lastPathComponent)」没能导入：\(error.localizedDescription)"))
            }
        }
        if let last { CloudPush.shared.openNote(last) }
    }

    /// 分享扩展里点了「存入笔记库」的文件（扩展写不到笔记库，交给 App 存）。
    /// 一项存好了才从待存的里面删掉，没存成的（磁盘满了、中途退出）留着下次再试；只存分享时登录的那个账号的
    @MainActor static func importShared(notes: NotesStore, cloud: CloudSession) {
        guard cloud.isSignedIn else { return }
        var last: String?
        for item in Inbox.pendingNotes(account: notes.accountKey) {
            var failed: [InboxNote] = []
            for note in item.notes ?? [] {
                do { last = try notes.importMarkdown(title: note.title, text: note.text) }
                catch NotesError.tooBig {
                    // 再试也存不进去：说明原因，不留着反复提示
                    cloud.report(String(localized: "「\(note.title)」没能导入：\(NotesError.tooBig.localizedDescription)"))
                }
                catch {
                    failed.append(note)
                    cloud.report(String(localized: "「\(note.title)」没能导入：\(error.localizedDescription)"))
                }
            }
            // 别的文件：原样存进「附件」，存好的文件从收件箱里删掉
            var failedFiles: [InboxFile] = []
            for file in item.files ?? [] {
                do {
                    last = try notes.importAttachmentFile(Inbox.url(file), name: file.name)
                    Inbox.removeFile(file)
                } catch NotesError.fileTooBig {
                    cloud.report(String(localized: "「\(file.name)」没能导入：\(NotesError.fileTooBig.localizedDescription)"))
                    Inbox.removeFile(file)
                } catch CocoaError.fileReadNoSuchFile {
                    // 文件已经不在了（收件箱被清过）：没法再试
                    Inbox.removeFile(file)
                } catch {
                    failedFiles.append(file)
                    cloud.report(String(localized: "「\(file.name)」没能导入：\(error.localizedDescription)"))
                }
            }
            // 只留没存成的那几项下次再试：已经存好的不会再存一遍（重名时会多出一份「名字 2」）
            if failed.isEmpty && failedFiles.isEmpty { Inbox.remove(item) }
            else if failed.count < (item.notes ?? []).count || failedFiles.count < (item.files ?? []).count {
                var rest = item
                if item.notes != nil { rest.notes = failed }
                if item.files != nil { rest.files = failedFiles }
                try? Inbox.put(rest)
            }
        }
        if let last { CloudPush.shared.openNote(last) }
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

    /// iPad、Mac 等宽窗口用左侧栏（和网页一致）；手机（包括横屏的大屏手机）和窄的分屏窗口用左上角菜单滑出侧栏
    private var useSidebar: Bool {
        sizeClass == .regular && UIDevice.current.userInterfaceIdiom != .phone
    }

    var body: some View {
        // 没有登录（没有服务器地址和令牌，或令牌已失效）：只显示登录页
        if cloud.isSignedIn { main } else { SignInGate() }
    }

    private var main: some View {
        Group {
            if useSidebar {
                SidebarRootView(initial: store.selectedTab)
            } else {
                PhoneMenuRoot(initial: store.selectedTab)
            }
        }
        .overlay(alignment: .top) {
            VStack(spacing: 8) {
                RunNoticeBanner()
                CloudFailureBanner()
            }
            .animation(.snappy, value: watch.notice)
            .animation(.snappy, value: cloud.failure)
        }
        .overlay {
            NativeHuddleOverlay()
        }
        // 多个对话同时运行：别的对话跑完时提示（未读点、顶部横幅）
        .onChange(of: runner.busyConversationIDs, initial: true) { watch.update(runner.busyConversationIDs, store: store) }
        .environment(watch)
        .onChange(of: store.selectedTab) { _, tab in PerfMarks.mark("tab.\(tab)") }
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
                ExternalNotes.importShared(notes: notes, cloud: cloud)
                runner.importInbox()
                // 笔记可能在「文件」App 或其他编辑器里改过（后台扫描，不卡界面）
                Task { await notes.reloadInBackground() }
                notes.scheduleSync(after: 1)
            } else {
                // 进后台：之后 App 可能随时被挂起。向系统要一段后台时间把状态写完，不在主线程上等
                //（对话多了以后编码要一会儿，等在主线程上会让切换应用的动画卡一下）
                let saving = BackgroundTime("state-save")
                store.save { Task { @MainActor in saving.end() } }
                if scenePhase == .background {
                    // 桌面小组件（只有 iPhone / iPad 有）：把今天前后的待办写给它
                    #if !targetEnvironment(macCatalyst)
                    WidgetFeed.refresh(notes: notes, store: store, cloud: cloud)
                    #endif
                    // 刚改完笔记就切走：安排好的同步还没到时间 App 就被挂起了，改动要等下次回到前台才上传。
                    // 向系统要一段后台时间，现在就传上去
                    let time = BackgroundTime("notes-sync")
                    Task {
                        await notes.sync()
                        time.end()
                    }
                }
            }
        }
    }
}

/// 登录页：服务器地址、账号登录或访问令牌（和 设置 > 服务器与账号 同一个界面）。登录成功后 ContentView 换成主界面
struct SignInGate: View {
    @Environment(CloudSession.self) private var cloud
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        NavigationStack {
            CloudSettingsView(gate: true)
                .frame(maxWidth: 640)
                .frame(maxWidth: .infinity)
                // 宽窗口（Mac、iPad）里表单两边也是页面底色，不露出系统的灰底
                .background(Theme.canvas.ignoresSafeArea())
        }
        .appFont(.body)
        .onChange(of: scenePhase, initial: true) { cloud.scenePhaseChanged(scenePhase) }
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
        // 云端推送带 kind=im/call_invite/assistant_inbox 打开团队对应页面；带 notePath（紧急邮件）打开那篇笔记；带 convId 打开助理对话
        let info = response.notification.request.content.userInfo
        if let kind = info["kind"] as? String, kind == "im" || kind == "call_invite" || kind == "assistant_inbox" {
            let path: String = {
                if kind == "assistant_inbox" {
                    let inboxId = (info["inboxId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    let fallback: String = {
                        if let orgId = info["orgId"] as? String, !orgId.isEmpty {
                            let base = "/team/\(CloudAPI.segment(orgId))/contacts"
                            return inboxId.isEmpty ? base : "\(base)?inbox=\(CloudAPI.segment(inboxId))"
                        }
                        return "/team"
                    }()
                    if let p = info["path"] as? String, p.hasPrefix("/team/") && !p.hasPrefix("//") && !p.hasPrefix("/\\") && !p.contains("/c/") {
                        if !inboxId.isEmpty && !p.contains("inbox=") {
                            let sep = p.contains("?") ? "&" : "?"
                            return "\(p)\(sep)inbox=\(CloudAPI.segment(inboxId))"
                        }
                        return p
                    }
                    return fallback
                }
                if let p = info["path"] as? String, p.hasPrefix("/") && !p.hasPrefix("//") && !p.hasPrefix("/\\") {
                    return p
                }
                if let orgId = info["orgId"] as? String, let channelId = info["channelId"] as? String {
                    return "/team/\(CloudAPI.segment(orgId))/c/\(CloudAPI.segment(channelId))"
                }
                return "/team"
            }()
            await MainActor.run { CloudPush.shared.openTeam(path) }
            return
        }
        if let path = info["notePath"] as? String {
            await MainActor.run { CloudPush.shared.openNote(path) }
            return
        }
        guard let s = info["convId"] as? String, let id = UUID(uuidString: s) else { return }
        await MainActor.run { CloudPush.shared.open(id) }
    }

    /// 会议录音在后台传完了（App 被系统唤醒）：交给上传队列处理
    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        // 对话附件在后台传完：等着结果的那次发送会接着把消息发出去
        if identifier == BackgroundUpload.sessionID { BackgroundUpload.shared.handleBackgroundEvents(completionHandler); return }
        guard identifier == MeetingUploader.sessionID else { completionHandler(); return }
        Task { @MainActor in MeetingUploader.shared.handleBackgroundEvents(completionHandler) }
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
