import EventKit
import SwiftUI
import UIKit
import WebKit

// 整屏用网页的页面：记忆、定时任务、运行统计、技能、品牌设置、待办、翻译。就是网页端的同一个页面（server/web/embed/screen.tsx，
// 内置网页 screen.html，见 Design/Markdown/WebEmbed.swift），界面和网页完全一样，原生只留导航栏。
// 数据在服务器上的页面：网页的 /api/… 请求由 CloudBridge 带上登录信息转给服务器；服务器推来的变化（.serverChanged）告诉网页重新取数。
// 离线可用的页面（local，待办）：/api/notes/… 由 LocalNotesAPI 用设备上的笔记库回答，不联网。
// 网页里点了对话、笔记由这里打开。自动测试在 server/test/screens-e2e.mjs（浏览器 + 本机服务器，不需要 Mac）。

struct WebScreenView: View {
    @Environment(TTSPlayer.self) private var tts: TTSPlayer?
    @State private var speechScope = UUID()
    /// 哪一屏：/memory、/tasks、/stats、/skills、/settings/brand（server/web/embed/screen.tsx 的 SCREENS）
    let path: String
    var title: String?
    /// 离线可用的页面：/api/notes/… 用设备上的笔记库回答（LocalNotesAPI），笔记的 id 就是路径
    var local = false
    /// 本机页面里点了一篇笔记（没给时切到知识库打开）
    var onOpenNote: ((String) -> Void)?
    /// 日程那一屏（/plan/occurrence）保存了；直接关掉的不算
    var onSaved: (() -> Void)?
    @Environment(AppStore.self) private var store
    @Environment(NotesStore.self) private var notes
    @Environment(AgentRunner.self) private var runner
    @Environment(MemoryManager.self) private var memory
    @Environment(CloudSession.self) private var cloud
    @State private var errorText: String?
    private struct SharedURL: Identifiable { let url: URL; var id: URL { url } }
    @State private var sharedURL: SharedURL?
    @State private var temporaryFolder: URL?
    /// 网页已经加载好、可以显示内容了（没好之前盖一个转圈，不让人对着空白等）
    @State private var loaded = false
    /// 文档那一屏点了「问这份文件」
    private struct AskFile: Identifiable { let path: String; var id: String { path } }
    @State private var askFile: AskFile?

    private func shareFile(_ data: Data, _ name: String) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let filename = (name as NSString).lastPathComponent
        guard !filename.isEmpty, ![".", "..", "/"].contains(filename) else { return }
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let file = folder.appendingPathComponent(filename)
            try data.write(to: file, options: .atomic)
            temporaryFolder = folder
            sharedURL = SharedURL(url: file)
        } catch { errorText = error.localizedDescription }
    }

    var body: some View {
        WebScreenWebView(path: path, local: local, onNav: open, onShare: { sharedURL = SharedURL(url: $0) }, onFile: shareFile,
                         onReady: { loaded = true }, onAsk: { askFile = AskFile(path: $0) })
            .onChange(of: path, initial: true) { _, route in
                tts?.teamView(speechScope, visible: route.hasPrefix("/spaces"))
            }
            .onDisappear { tts?.teamView(speechScope, visible: false) }
            .overlay { if !loaded { ProgressView().controlSize(.large) } }
            .sheet(item: $sharedURL, onDismiss: {
                if let folder = temporaryFolder {
                    try? FileManager.default.removeItem(at: folder)
                    temporaryFolder = nil
                }
            }) { ShareFileSheet(url: $0.url) }
            .sheet(item: $askFile) { f in
                // Mac（Catalyst）上弹出的页面拿不到上层的环境对象（点「问这份文件」就崩溃），显式传进去（同 ChatView 的语音对话）
                NoteAgentSheet(path: f.path, selection: "", text: "", onClose: { askFile = nil })
                    .environment(store)
                    .environment(runner)
                    .environment(memory)
                    .environment(cloud)
                    .environment(tts)
                    .environment(notes)
            }
            .ignoresSafeArea(.container, edges: .bottom)
            .modifier(ScreenTitle(title: title))
            .alert(String(localized: "打不开"), isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
    }

    private struct ScreenTitle: ViewModifier {
        let title: String?
        func body(content: Content) -> some View {
            if let title { content.navigationTitle(title).navigationBarTitleDisplayMode(.inline) } else { content }
        }
    }

    /// 网页里点了这一屏以外的地方：对话（/c/<id>）、笔记（/notes/<服务器上的 id>）
    @Environment(\.dismiss) private var dismissScreen
    private func open(_ href: String, line: Int?) {
        if path.hasPrefix("/plan/occurrence?") && (href == "/plan/done" || href == "/plan/saved" || href.hasPrefix("/notes/")) {
            if href == "/plan/saved" { onSaved?() }
            dismissScreen()
            if href == "/plan/done" || href == "/plan/saved" { return }
        }
        let bare = String(href.split(whereSeparator: { $0 == "?" || $0 == "#" }).first ?? "")
        if local, bare.hasPrefix("/notes/") {
            // 本机页面里笔记的 id 就是路径；从待办打开时光标放到那一行
            guard let p = NotePaths.normalize(String(bare.dropFirst("/notes/".count)).removingPercentEncoding ?? ""), notes.exists(p) else { return }
            if let line {
                let lines = notes.read(p).components(separatedBy: "\n")
                notes.pendingOffset[p] = lines.prefix(max(0, min(line, lines.count))).reduce(0) { $0 + ($1 as NSString).length + 1 }
            }
            if let onOpenNote { onOpenNote(p) } else {
                notes.openPath = p
                store.selectedTab = .notes
            }
            return
        }
        if bare.hasPrefix("/c/") {
            guard let id = UUID(uuidString: String(bare.dropFirst("/c/".count))) else { return }
            store.selectedTab = .chats
            store.openConversationID = id
        } else if bare.hasPrefix("/notes/") {
            let id = String(bare.dropFirst("/notes/".count)).removingPercentEncoding ?? ""
            guard let p = notes.path(forServerId: id) else {
                notes.scheduleSync(after: 0)
                errorText = String(localized: "这篇笔记还没同步到这台设备，稍后再试")
                return
            }
            notes.openPath = p
            store.selectedTab = .notes
        }
    }
}

/// 加载 screen.html 的 WKWebView，整页由网页自己滚动
struct WebScreenWebView: UIViewRepresentable {
    let path: String
    var local = false
    var onNav: (String, Int?) -> Void
    var onShare: (URL) -> Void
    var onFile: (Data, String) -> Void
    /// 网页加载好了（预先建好的网页一拿来就是好的）
    var onReady: () -> Void = {}
    /// 文档那一屏点了「问这份文件」（参数是笔记库里的路径）
    var onAsk: (String) -> Void = { _ in }

    /// 文档那一屏（/document?path=…）打开的是哪个文件：页面只能让 App 分享、提问这一个
    fileprivate var documentPath: String? {
        guard path.hasPrefix("/document?") else { return nil }
        return URLComponents(string: path)?.queryItems?.first(where: { $0.name == "path" })?.value
    }

    @Environment(AppStore.self) fileprivate var store
    @Environment(NotesStore.self) fileprivate var notes

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicType
    @AppStorage(ReadingFont.storageKey) private var readingFont: ReadingFont = .serif
    @AppStorage(LatinSerif.storageKey) private var latinSerif: LatinSerif = .noto

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let c = context.coordinator
        c.page.onMessage = { [weak c] type, body in c?.handle(type, body) }
        // 文档那一屏的原文从设备上的笔记库读（/api/notes/raw，id 是服务器上的 id 或路径）
        if documentPath != nil { EmbedSchemeHandler.shared.fileResolver = EmbedSchemeHandler.resolver(notes) }
        // 备用的网页可能在后台被系统冻结或回收：拿来显示时问一下，没回应就重新加载
        c.page.checkAlive()
        if c.page.ready {
            let ready = onReady
            DispatchQueue.main.async { ready() }
        }
        return c.page.webView
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.stop()
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let c = context.coordinator
        c.parent = self
        // 日程那一屏铺满整个面板、自己留出底部安全区（env(safe-area-inset-bottom)）：不让滚动视图再留一截，
        // 不然网页的遮罩、弹窗止步于安全区上方，底下露出一条没变暗的白边
        let inset: UIScrollView.ContentInsetAdjustmentBehavior = path.hasPrefix("/plan/occurrence") ? .never : .automatic
        if webView.scrollView.contentInsetAdjustmentBehavior != inset { webView.scrollView.contentInsetAdjustmentBehavior = inset }
        let look = WebEmbed.look(dark: colorScheme == .dark, reading: readingFont, latin: latinSerif,
                                 size: Typography.embedSize(dynamicType))
        let key = WebEmbed.js(look)
        if key != c.lookKey {
            c.lookKey = key
            c.page.call("look", look, sticky: "look")
        }
        if path.hasPrefix("/spaces") || path.hasPrefix("/enterprise") || path.hasPrefix("/org/") {
            let preferences = notes.library.spaceNavigation
            if c.libraryPreferences != preferences {
                c.libraryPreferences = preferences
                c.page.call("libraryPreferences", preferences, sticky: "libraryPreferences")
            }
        }
        if c.started != path {
            c.started = path
            PerfMarks.mark("screen.go \(path)\(c.page.ready ? "" : "（网页还没加载好）")")
            c.page.call("go", path, sticky: "go")
        }
    }

    @MainActor final class Coordinator: NSObject {
        var parent: WebScreenWebView
        let page = ScreenPool.take()
        var lookKey = ""
        var libraryPreferences: [String: String]?
        var started: String?
        private var observer: NSObjectProtocol?
        /// 组织文档的听写：开关麦克风、转发实时识别
        let dictation = EmbedDictation()
        /// 正在流式转发的请求（网页取消时停掉）
        private var streams: [Int: Task<Void, Never>] = [:]

        /// 离开这一屏：停听写、停还在转发的请求
        func stop() {
            dictation.stop()
            for t in streams.values { t.cancel() }
            streams = [:]
        }

        // Only the bundled calendar screen may read EventKit. Never route this request to the network.
        @MainActor private static func systemEvents(_ path: String) -> String {
            guard EKEventStore.authorizationStatus(for: .event) == .fullAccess,
                  let items = URLComponents(string: path)?.queryItems,
                  let from = Double(items.first(where: { $0.name == "from" })?.value ?? ""),
                  let to = Double(items.first(where: { $0.name == "to" })?.value ?? ""),
                  from.isFinite, to.isFinite, to > from, to - from <= 100 * 86400000 else { return "[]" }
            let store = EventKitService.shared.store
            let predicate = store.predicateForEvents(withStart: Date(timeIntervalSince1970: from / 1000),
                end: Date(timeIntervalSince1970: to / 1000), calendars: nil)
            var rows = [[String: Any]]()
            for event in store.events(matching: predicate) where event.status != .canceled {
                guard let key = event.eventIdentifier, let start = event.startDate, let end = event.endDate else { continue }
                var row: [String: Any] = [
                    "id": "ek:" + key + ":" + String(start.timeIntervalSince1970),
                    "calendar": "eventkit", "title": event.title ?? "", "location": event.location ?? "",
                    "description": "", "start": start.timeIntervalSince1970 * 1000, "end": end.timeIntervalSince1970 * 1000,
                    "allDay": event.isAllDay, "status": "CONFIRMED", "transparent": event.availability == .free,
                    "isOrganizer": false, "attendees": [String](), "selfStatus": NSNull(), "recurring": event.hasRecurrenceRules,
                    "agent": false, "nativeId": key,
                    // CalDAV 日历里的外部标识就是 UID：网页用它去掉和 Ardelva 日程重复的那一份
                    "uid": event.calendarItemExternalIdentifier ?? ""
                ]
                if event.isAllDay {
                    row["startDate"] = NoteTodo.today(start)
                    row["endDate"] = NoteTodo.today(end)
                }
                rows.append(row)
            }
            guard let data = try? JSONSerialization.data(withJSONObject: rows) else { return "[]" }
            return String(decoding: data, as: UTF8.self)
        }

        /// 记忆、定时任务：先给上次取到的内容，再换成新的（见 ScreenReads）
        private lazy var reads = ScreenReads { [weak self] in self?.page.call("changed", $0) }
        private func remote(_ method: String, _ path: String, send: @escaping () async -> CloudBridge.Reply) async -> CloudBridge.Reply {
            let api = CloudBridge.api
            let r = await reads.answer(method: method, path: path, owner: api.map { "\($0.base) \($0.token)" } ?? "") {
                let r = await send()
                return (r.status, r.body, r.base64)
            }
            return CloudBridge.Reply(status: r.status, body: r.body, base64: r.base64)
        }

        init(_ parent: WebScreenWebView) {
            self.parent = parent
            super.init()
            observer = NotificationCenter.default.addObserver(forName: .serverChanged, object: nil, queue: .main) { [weak self] n in
                guard let kind = n.object as? String else { return }
                // 本机页面的笔记来自设备上的笔记库：等同步下来（.localNotesChanged）再刷新
                Task { @MainActor in
                    guard let self, !(self.parent.local && kind == "notes") else { return }
                    self.page.call("changed", kind)
                }
            }
            localObserver = NotificationCenter.default.addObserver(forName: .localNotesChanged, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    guard let self, self.parent.local else { return }
                    self.page.call("changed", "notes")
                }
            }
        }
        private var localObserver: NSObjectProtocol?

        deinit {
            if let observer { NotificationCenter.default.removeObserver(observer) }
            if let localObserver { NotificationCenter.default.removeObserver(localObserver) }
        }

        func handle(_ type: String, _ body: [String: Any]) {
            switch type {
            case "api":
                guard let id = body["id"] as? Int else { return }
                let method = body["method"] as? String ?? "GET", path = body["path"] as? String ?? ""
                let text = body["body"] as? String, base64 = body["base64"] as? String
                let contentType = body["contentType"] as? String
                if parent.path == "/plan/calendar", method == "GET", path.hasPrefix("/notes/_system-events?") {
                    let result = Self.systemEvents(path)
                    page.call("apiReply", id, 200, result, false)
                    return
                }
                if parent.path.hasPrefix("/note-writing?"), method == "PUT", path.hasPrefix("/notes/blob?") {
                    guard let file = URLComponents(string: path)?.queryItems?.first(where: { $0.name == "path" })?.value,
                          let document = URLComponents(string: parent.path)?.queryItems?.first(where: { $0.name == "path" })?.value,
                          !file.split(separator: "/").contains(".."), !file.hasPrefix("/"),
                          NotePaths.parent(file) == NotePaths.parent(document),
                          (file as NSString).lastPathComponent.range(of: #"^fig-[a-f0-9]{8}-(en|zh|parallel)-[0-9]{2}\.svg$"#, options: .regularExpression) != nil,
                          !parent.notes.exists(file), let base64, let data = Data(base64Encoded: base64),
                          let svg = String(data: data, encoding: .utf8), svg.hasPrefix("<svg "), svg.hasSuffix("</svg>"),
                          !svg.contains("<script"), !svg.contains("href=") else {
                        page.call("apiReply", id, 400, "{}", false)
                        return
                    }
                    do {
                        try parent.notes.writeFromPage(file, svg)
                        let reply = try JSONSerialization.data(withJSONObject: ["note": ["id":file,"path":file,"kind":"file"]])
                        page.call("apiReply", id, 200, String(decoding: reply, as: UTF8.self), false)
                    } catch { page.call("apiReply", id, 500, "{}", false) }
                    return
                }
                let local = parent.local, settings = parent.store.settings, notes = parent.notes
                if body["stream"] as? Bool == true, !local || (parent.path.hasPrefix("/note-writing?") && path == "/ask") {
                    // 一行一个 JSON 的接口（翻译）：边收边交给网页
                    streams[id] = Task { [weak self, page] in
                        let r = await CloudBridge.stream(method: method, path: path, body: text,
                            onStart: { page.call("apiStart", id, $0) },
                            onLine: { page.call("apiChunk", id, $0) })
                        if let r { page.call("apiReply", id, r.status, r.body, r.base64) } else { page.call("apiEnd", id) }
                        self?.streams[id] = nil
                    }
                    return
                }
                PerfMarks.mark("screen.api \(path)")
                Task { [self, page] in
                    defer { PerfMarks.mark("screen.reply \(path)") }
                    let r = local
                        ? await LocalNotesAPI.answer(method: method, path: path, body: text, base64: base64, contentType: contentType, settings: settings, notes: notes)
                        : await remote(method, path) { await CloudBridge.send(method: method, path: path, body: text, base64: base64, contentType: contentType) }
                    page.call("apiReply", id, r.status, r.body, r.base64)
                }
            case "spaceFile":
                if (parent.path.hasPrefix("/spaces") || parent.path.hasPrefix("/org/") || parent.path == "/enterprise"), let raw = body["bytes"] as? String, let data = Data(base64Encoded: raw),
                   let name = body["name"] as? String { parent.onFile(data, name) }
            case "shareURL":
                if let raw = body["url"] as? String, let url = URL(string: raw),
                   url.scheme == "https" || url.scheme == "http",
                   ((["/l", "/l/"].contains(url.path) && url.fragment != nil) || (url.path.hasPrefix("/l/") && url.path.count > 3)) {
                    parent.onShare(url)
                }
            case "copy":
                UIPasteboard.general.string = body["text"] as? String
            case "paste":
                page.call("clipboardText", UIPasteboard.general.string ?? "")
            case "apiCancel":
                if let id = body["id"] as? Int { streams.removeValue(forKey: id)?.cancel() }
            case "libraryPreference":
                guard libraryPreferences != nil, let key = body["key"] as? String,
                      let value = body["value"] as? String else { return }
                parent.notes.library.updateSpaceNavigation(key, value: value)
            case "ask":
                if let p = parent.documentPath, body["path"] as? String == p { parent.onAsk(p) }
            case "shareFile":
                if let p = parent.documentPath, body["path"] as? String == p, parent.notes.exists(p) { parent.onShare(parent.notes.url(p)) }
            case "ready":
                PerfMarks.mark("screen.ready \(parent.path)")
                parent.onReady()
            case "nav":
                if let href = body["href"] as? String { parent.onNav(href, (body["line"] as? NSNumber)?.intValue) }
            default:
                _ = dictation.handle(type, body, page: page)
            }
        }
    }
}

/// 整屏网页（screen.html）的备用页：每一屏用一个新的网页（各屏有自己的数据和滚动位置，不混用），
/// 但新建一个网页要等网页进程起来、再加载几 MB 的脚本，进记忆、任务、统计时会先看到一阵空白。
/// 所以提前建好一个放着，打开时直接拿来用；拿走以后等这一屏显示出来再备下一个。
@MainActor
enum ScreenPool {
    private static var spare: EmbedPage?
    private static var memoryObserver: NSObjectProtocol?

    static func take() -> EmbedPage {
        let page = spare ?? EmbedPage(page: "screen.html", scrolls: true)
        spare = nil
        // 新建网页会挡一下主线程：等这一屏出来、转场动画结束以后再建
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(1500))
            warm()
        }
        return page
    }

    /// 打开 App 空闲以后建一个备用的（见 ArdelvaApp）
    static func warm() {
        if memoryObserver == nil {
            // 内存紧张时把备用的让出来（每个网页是一个单独的进程）
            memoryObserver = NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { _ in
                Task { @MainActor in spare = nil }
            }
        }
        if spare == nil { spare = EmbedPage(page: "screen.html", scrolls: true) }
    }
}

// MARK: - 各屏

/// 定时任务（网页的 /tasks）
struct ScheduledTasksView: View {
    var body: some View { WebScreenView(path: "/tasks", title: String(localized: "定时任务")) }
}

/// 运行统计（网页的 /stats）
struct RunStatsView: View {
    var body: some View { WebScreenView(path: "/stats", title: String(localized: "运行统计")) }
}

/// 技能（网页的 /skills）。标题由打开它的地方给
struct SkillsSettingsView: View {
    var body: some View { WebScreenView(path: "/skills") }
}

/// 品牌设置（网页设置页的「品牌」一节）
struct BrandSettingsView: View {
    var body: some View { WebScreenView(path: "/settings/brand", title: String(localized: "品牌")) }
}

/// 记忆（网页的 /memory）。右上角是这台设备上的记忆设置（MemorySettingsView）
struct MemoryView: View {
    var body: some View {
        WebScreenView(path: "/memory", title: String(localized: "记忆"))
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink { MemorySettingsView() } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("记忆设置")
                }
            }
    }
}

/// 只把已同步的云端标识交给分享页，笔记路径和未同步的草稿留在设备上。
struct ShareNoteSheet: View {
    let path: String
    let savedText: String
    @State private var source: String?
    @Environment(NotesStore.self) private var notes
    @State private var ready = false

    var body: some View {
        Group {
            if ready {
                ShareLinksSheet(kind: "note", source: source)
            } else {
                ProgressView().task {
                    await notes.sync()
                    while notes.isSyncing {
                        do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                    }
                    source = notes.shareSource(for: path, savedText: savedText)
                    ready = true
                }
            }
        }
    }
}

struct ShareLinksSheet: View {
    let kind: String
    let source: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if kind == "table", let source,
                   let encoded = source.addingPercentEncoding(withAllowedCharacters: .alphanumerics) {
                    WebScreenView(path: "/links?kind=table&source=\(encoded)")
                } else if let source, let id = UUID(uuidString: source) {
                    WebScreenView(path: "/links?kind=\(kind)&source=\(id.uuidString)")
                } else {
                    Text("请先同步笔记再分享").padding()
                }
            }
            .navigationTitle("链接分享")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
            }
        }
    }
}
