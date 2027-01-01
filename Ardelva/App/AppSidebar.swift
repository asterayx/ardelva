import SwiftUI
import UniformTypeIdentifiers

// iPad / 宽窗口（水平尺寸类为 regular，且不是手机）：和网页一样用左侧栏代替标签栏（见 server/web/ui/Sidebar.tsx），样子学 Claude 桌面版：
// 标题栏上是后退 / 前进（⌘[ / ⌘]）；最上面三个图标切换知识库、助理、计划，点知识库直接进入当前库的文件根目录，下面的列表也换成那块的：
// 知识库是新建页面、新建表格、今日手帐、文件树、表格、模板、技能；助理是新对话、全部对话和最近的对话；计划是今天、日历、待办。
// 打开不属于三块的页面（记忆、定时任务等）时停在原来那块。最下面是灵感、记忆、定时任务、运行统计，左下角是账号和设置。
// 置顶的笔记、对话（按账号同步）列在那块的最上面。
// 手机上底部是知识库、助理、团队、计划四个图标，左上角的菜单按钮滑出主菜单：置顶、工具、最近（见 PhoneMenuRoot）。store.selectedTab 照常是「当前在哪」：推送、链接、完成提示改它时侧栏跟着切换，侧栏切换时也写回它。
// 标题一律单行、末尾省略，右边的按钮不会被长标题挤走。

/// 侧栏里的去处（详情栏显示哪个页面）
enum SidebarItem: String, Hashable {
    case chats, notes, team, plan, tables, templates, skills, memory, tasks, stats, tools, settings

    /// 对应的标签页（「更多」里的几项都算 .more；表格、模板、技能在知识库下面）
    var tab: AppTab {
        switch self {
        case .chats: return .chats
        case .notes, .tables, .templates, .skills: return .notes
        case .team: return .team
        case .plan: return .plan
        case .memory, .tasks, .stats, .tools, .settings: return .more
        }
    }

    /// 属于知识库（侧栏里「知识库」那一行跟着高亮）
    var inKnowledge: Bool { tab == .notes }

    init(tab: AppTab) {
        switch tab {
        case .chats: self = .chats
        case .notes: self = .notes
        case .team: self = .team
        case .plan: self = .plan
        case .more: self = .settings
        }
    }
}

/// 侧栏顶上的四块（与网页端 资料 / 助理 / 团队 / 计划 一致）
enum SidebarMode: String, CaseIterable {
    case notes, chats, team, plan

    var title: String {
        switch self {
        case .notes: return String(localized: "知识库")
        case .chats: return String(localized: "助理")
        case .team: return String(localized: "团队")
        case .plan: return String(localized: "计划")
        }
    }

    var icon: String {
        switch self {
        // 侧栏用系统的实心图标；手机底部（PhoneTabBar）用和网页一样的线条图标
        case .notes: return "rectangle.stack.fill"
        case .chats: return "bubble.left.and.bubble.right.fill"
        case .team: return "person.3.fill"
        case .plan: return "list.bullet.clipboard.fill"
        }
    }

    /// 页面属于哪一块；翻译、记忆、设置等不属于任何一块
    init?(item: SidebarItem) {
        switch item.tab {
        case .notes: self = .notes
        case .chats: self = .chats
        case .team: self = .team
        case .plan: self = .plan
        default: return nil
        }
    }
}

/// 后退 / 前进记的一步
enum NavPlace: Equatable {
    case page(SidebarItem)
    case library(LibraryPlace)
    case note(String)
    case conversation(UUID)

    /// 刚切到某个页面马上又打开了里面的笔记 / 对话：算同一步
    func refines(_ item: SidebarItem) -> Bool {
        switch self {
        case .note, .library: return item == .notes
        case .conversation: return item == .chats
        case .page: return false
        }
    }
}

/// 后退 / 前进（同浏览器）：侧栏换页面、打开笔记、打开对话时记一步；后退 / 前进时跳过去，跳的过程中引起的变化不再记
@MainActor @Observable final class NavHistory {
    private(set) var entries: [NavPlace] = []
    private(set) var index = -1
    @ObservationIgnored private var lastPush = Date.distantPast
    @ObservationIgnored private var quietUntil = Date.distantPast

    var canBack: Bool { index > 0 }
    var canForward: Bool { index >= 0 && index < entries.count - 1 }

    func record(_ p: NavPlace) {
        let now = Date()
        guard now >= quietUntil else { return }
        if index >= 0, entries[index] == p { return }
        // 对话页进来就自动打开一个对话，「对话页」和里面的对话是同一个地方：不管隔了多久都并成一步，
        // 否则（比如启动慢，自动打开晚于 0.8 秒）后退到「对话页」界面什么都不变，按钮像是坏的（#51）
        if index >= 0, case .page(let item) = entries[index], p.refines(item),
           item == .chats || now.timeIntervalSince(lastPush) < 0.8 {
            entries[index] = p
            lastPush = now
            return
        }
        if index + 1 < entries.count { entries.removeSubrange((index + 1)...) }
        entries.append(p)
        if entries.count > 100 { entries.removeFirst(entries.count - 100) }
        index = entries.count - 1
        lastPush = now
    }

    /// 往前 / 往后走一步，返回要去的地方
    func step(_ d: Int) -> NavPlace? {
        let i = index + d
        guard entries.indices.contains(i) else { return nil }
        index = i
        quietUntil = Date().addingTimeInterval(0.8)
        return entries[i]
    }
}

extension NavHistory {
    /// 后退（-1）/ 前进（1）：跳到记下的地方
    func go(_ d: Int, navigate: (SidebarItem) -> Void, store: AppStore, notes: NotesStore, workspace: LibraryWorkspace) {
        guard let p = step(d) else { return }
        switch p {
        case .page(let item):
            navigate(item)
            if item == .notes { notes.showRoot = true }
        case .library(let place):
            navigate(.notes)
            workspace.request = place
        case .note(let path):
            navigate(.notes)
            notes.openPath = notes.currentPath(path) ?? path
        case .conversation(let id):
            navigate(.chats)
            store.openConversationID = id
        }
    }
}

/// 记后退 / 前进：换页面、打开笔记、打开对话时各记一步（宽屏侧栏；手机上没有后退 / 前进）
struct NavHistoryTracking: ViewModifier {
    let history: NavHistory
    let selection: SidebarItem
    @Environment(AppStore.self) private var store
    @Environment(NotesStore.self) private var notes

    func body(content: Content) -> some View {
        content
            .onChange(of: selection, initial: true) { _, item in history.record(.page(item)) }
            .onChange(of: notes.visiblePath) { _, p in
                if selection == .notes, let p { history.record(.note(p)) }
            }
            .onChange(of: store.visibleConversationID) { _, id in
                if selection == .chats, let id { history.record(.conversation(id)) }
            }
    }
}

/// 后退 / 前进两个按钮（宽屏侧栏的标题栏上）
struct NavHistoryButtons: View {
    let history: NavHistory
    var size: CGFloat = 0
    let go: (Int) -> Void

    var body: some View {
        button(-1, icon: "chevron.left", label: String(localized: "后退"), enabled: history.canBack)
        button(1, icon: "chevron.right", label: String(localized: "前进"), enabled: history.canForward)
    }

    @ViewBuilder private func button(_ d: Int, icon: String, label: String, enabled: Bool) -> some View {
        Button { go(d) } label: {
            if size > 0 {
                Image(systemName: icon)
                    .appFont(.body, weight: .medium)
                    .foregroundStyle(Theme.ink)
                    .frame(width: size, height: size)
                    .contentShape(Rectangle())
            } else {
                // 标题栏里：和旁边系统的侧栏开关一个样子，同样粗细、同样颜色的图标，不带底；
                // 没有可退 / 可进的历史时只是变淡
                Image(systemName: icon)
                    .appFont(.body)
                    .foregroundStyle(.primary)
                    .opacity(enabled ? 1 : 0.4)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .help(label)
        .accessibilityLabel(label)
    }
}

/// 标题栏里的等待图标（同步、导入、生成 PDF…）。它不是按钮：去掉系统给工具栏项加的玻璃底，
/// 不然又窄又高的圆底套在转圈外面（Mac 上尤其明显），和后退 / 前进按钮当初是同一个问题
struct ToolbarSpinner: ToolbarContent {
    var label: String? = nil

    var body: some ToolbarContent {
        if #available(iOS 26.0, *) {
            ToolbarItem(placement: .topBarTrailing) { spinner }
                .sharedBackgroundVisibility(.hidden)
        } else {
            ToolbarItem(placement: .topBarTrailing) { spinner }
        }
    }

    private var spinner: some View {
        ProgressView().controlSize(.small)
            .accessibilityLabel(label ?? String(localized: "正在同步…"))
    }
}

/// 侧栏顶上的后退 / 前进。Mac 上系统的侧栏开关是标题栏里一个不带底的图标，
/// 这两个按钮也去掉系统给工具栏按钮加的玻璃圆底，三个图标才是一个样子；iPad 上系统的开关有圆底，保持默认
struct NavHistoryToolbar: ToolbarContent {
    let history: NavHistory
    let go: (Int) -> Void

    var body: some ToolbarContent {
        #if targetEnvironment(macCatalyst)
        if #available(iOS 26.0, *) {
            // 一个 ToolbarItem 里放两个按钮时系统只显示第一个（前进不见了），要包成一个横排
            ToolbarItem(placement: .topBarTrailing) {
                HStack(spacing: 0) { NavHistoryButtons(history: history, go: go) }
            }
            .sharedBackgroundVisibility(.hidden)
        } else {
            group
        }
        #else
        group
        #endif
    }

    private var group: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            NavHistoryButtons(history: history, go: go)
        }
    }
}

/// 打开 App（被系统清掉或关掉后重新启动）时先显示什么：回到上次的位置（默认）/ 今日手帐 / 新对话。
/// 从后台回来时什么都不动，页面本来就还在
enum StartPage: String {
    case last, journal, newChat
    static let storageKey = "startPage"

    /// 以前的「上次的对话」（chat）也算回到上次的位置
    static func resolved() -> StartPage {
        StartPage(rawValue: UserDefaults.standard.string(forKey: storageKey) ?? "") ?? .last
    }

    /// 这次启动已经处理过（多个窗口、窗口重建时不再跳）
    @MainActor static var handled = false

    /// 启动时一开始显示哪个页面（选了回到上次的位置时就是上次那个，免得先闪一下对话页）
    @MainActor static func initialItem(_ fallback: SidebarItem) -> SidebarItem {
        guard !handled, resolved() == .last else { return fallback }
        return LastPlace.item ?? fallback
    }

    /// 打开 App 时按设置跳过去。从推送、分享、链接进来要打开别的东西时不跳，回到它们要去的那块
    @MainActor static func open(store: AppStore, notes: NotesStore, workspace: LibraryWorkspace? = nil,
                                navigate: (SidebarItem) -> Void) {
        guard !handled else { return }
        handled = true
        if notes.openPath != nil { navigate(.notes); return }
        if store.openConversationID != nil { navigate(.chats); return }
        switch resolved() {
        case .journal:
            guard let r = try? notes.openDaily(NoteTemplates.settings(store.settings)) else { navigate(.notes); return }
            if let c = r.cursor { notes.pendingCursor[r.path] = c }
            navigate(.notes)
            notes.openPath = r.path
        case .newChat:
            navigate(.chats)
            store.openConversationID = UUID()
        case .last:
            let item = LastPlace.item ?? .chats
            navigate(item)
            guard item == .notes else { return }
            // 宽屏默认回到当前库的文件根目录。明确选择「回到上次的位置」时仍恢复笔记。
            if let workspace, UserDefaults.standard.string(forKey: storageKey) != StartPage.last.rawValue {
                workspace.openFiles(in: notes.library)
            } else if let p = LastPlace.note, let cur = notes.currentPath(p) ?? (notes.exists(p) ? p : nil) {
                notes.openPath = cur
            }
        }
    }
}

/// 上次停在哪（启动页选「回到上次的位置」时用）：哪个页面、知识库里开着哪篇。
/// 对话页自己记着上次的对话、是不是停在列表（ConversationsView），点「助理」也回到那里
enum LastPlace {
    static let itemKey = "lastPlace.item"
    static let noteKey = "lastPlace.note"
    static let chatListKey = "lastPlace.chatList"

    static var item: SidebarItem? { UserDefaults.standard.string(forKey: itemKey).flatMap(SidebarItem.init(rawValue:)) }
    /// 停在知识库时开着的笔记；nil 是在全部文档
    static var note: String? { UserDefaults.standard.string(forKey: noteKey).flatMap { $0.isEmpty ? nil : $0 } }

    static func save(_ item: SidebarItem) { UserDefaults.standard.set(item.rawValue, forKey: itemKey) }
    static func save(note: String?) { UserDefaults.standard.set(note ?? "", forKey: noteKey) }
}

/// 记下上次停在哪：换页面时记页面，在知识库里换笔记时记笔记（两种根视图共用）
struct LastPlaceTracking: ViewModifier {
    let selection: SidebarItem
    @Environment(NotesStore.self) private var notes

    func body(content: Content) -> some View {
        content
            .onChange(of: selection) { _, item in LastPlace.save(item) }
            .onChange(of: notes.visiblePath) { _, p in
                // 离开知识库时笔记页消失、visiblePath 变成 nil，那时 selection 已经换了，不会把记下的笔记清掉
                if selection == .notes { LastPlace.save(note: p) }
            }
    }
}

// MARK: - 分栏

struct SidebarRootView: View {
    @Environment(AppStore.self) private var store
    @Environment(NotesStore.self) private var notesStore
    @State private var selection: SidebarItem
    @State private var columns: NavigationSplitViewVisibility = .all
    @State private var history = NavHistory()
    @State private var workspace = LibraryWorkspace()
    @State private var quickOpen = false
    @State private var newPage = false
    @State private var newTable = false
    @State private var importing = false
    @Environment(CloudSession.self) private var cloud
    @Environment(\.scenePhase) private var phase

    init(initial: AppTab) {
        _selection = State(initialValue: StartPage.initialItem(SidebarItem(tab: initial)))
    }

    var body: some View {
        NavigationSplitView(columnVisibility: $columns) {
            AppSidebar(selection: selection, navigate: navigate)
                .navigationSplitViewColumnWidth(min: 240, ideal: 292, max: 420)
                .toolbar { NavHistoryToolbar(history: history, go: go) }
        } detail: {
            SidebarDetail(item: selection, navigate: navigate)
                .id(selection)
        }
        .navigationSplitViewStyle(.balanced)
        .environment(workspace)
        .teamWebLifecycle(cloud.api)
        // 菜单栏的命令由最前面的窗口执行
        .focusedSceneValue(\.appCommands, AppCommandHandler(run: run))
        .sheet(isPresented: $quickOpen) {
            QuickOpenSheet { p in quickOpen = false; navigate(.notes); notesStore.openPath = p }
        }
        .sheet(isPresented: $newTable) { TablesSheet(start: TablesView.createPath) }
        .sheet(isPresented: $newPage) {
            NewPageSheet(parent: nil, initialFolder: "", onDaily: openDaily) { p in navigate(.notes); notesStore.openPath = p }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [ItemTypes.markdown, .plainText], allowsMultipleSelection: true) { r in
            guard case .success(let urls) = r else { return }
            ExternalNotes.open(urls, notes: notesStore, cloud: cloud)
        }
        // 把 Markdown 文件拖到侧栏等没有自己接文件的地方：存进个人知识库并打开
        .fileDrop(String(localized: "松开后存入个人知识库")) { urls in
            if urls.contains(where: ExternalNotes.accepts) { ExternalNotes.open(urls, notes: notesStore, cloud: cloud) }
            else { cloud.report(String(localized: "拖进来的文件里没有 Markdown 文件")) }
        }
        .task(id: [cloud.api?.token, notesStore.library.organization]) {
            await workspace.catalog.load(cloud.api, preferred: notesStore.library.organization)
        }
        .onChange(of: phase) { _, state in
            if state == .active { Task { await workspace.catalog.load(cloud.api, preferred: notesStore.library.organization) } }
        }
        .onChange(of: workspace.request) { _, place in
            guard let place else { return }
            if selection != .notes { navigate(.notes) }
            history.record(place == .root ? .page(.notes) : .library(place))
        }
        .onChange(of: notesStore.library.session) {
            workspace.request = nil
            workspace.current = .root
            history = NavHistory()
        }
        // 推送、链接、完成提示等改了 selectedTab：侧栏跟着切换（「更多」里的几项之间切换不受影响）
        .onChange(of: store.selectedTab) { _, tab in
            if selection.tab != tab { selection = SidebarItem(tab: tab) }
        }
        // 表格、模板、技能页里打开了一篇笔记（它们和笔记同属知识库，selectedTab 不变）：换到笔记页
        .onChange(of: notesStore.showRoot) { _, show in
            if show, selection == .tables { selection = .notes }
        }
        .onChange(of: notesStore.openPath) { _, p in
            if p != nil, selection != .notes, selection.inKnowledge { selection = .notes }
        }
        .modifier(NavHistoryTracking(history: history, selection: selection))
        .modifier(LastPlaceTracking(selection: selection))
        .modifier(PinErrorAlert())
        .onAppear { StartPage.open(store: store, notes: notesStore, workspace: workspace, navigate: navigate) }
    }

    private func navigate(_ item: SidebarItem) {
        selection = item
        if store.selectedTab != item.tab { store.selectedTab = item.tab }
    }

    private func go(_ d: Int) {
        history.go(d, navigate: navigate, store: store, notes: notesStore, workspace: workspace)
    }

    /// 菜单栏的命令（快捷键 ⌘[ ⌘] ⇧⌘N ⌘, 等也是从菜单来，见 AppCommands）
    private func run(_ command: AppCommand) {
        switch command {
        case .newChat:
            navigate(.chats)
            store.openConversationID = UUID()
        case .newPage: newPage = true
        case .newTable: newTable = true
        case .daily: openDaily()
        case .importFile: importing = true
        case .quickOpen: quickOpen = true
        case .back: go(-1)
        case .forward: go(1)
        case .settings: navigate(.settings)
        case .go(.notes): workspace.openFiles(in: notesStore.library)
        case .go(let item): navigate(item)
        }
    }

    private func openDaily() {
        guard let r = try? notesStore.openDaily(NoteTemplates.settings(store.settings)) else { return }
        if let c = r.cursor { notesStore.pendingCursor[r.path] = c }
        navigate(.notes)
        notesStore.openPath = r.path
    }
}

/// 详情栏：各个页面自己带导航栈（和标签页里的一样）
struct SidebarDetail: View {
    let item: SidebarItem
    var navigate: (SidebarItem) -> Void = { _ in }
    @Environment(NotesStore.self) private var notes
    /// 侧栏「表格」下面点的那张表（/tables 或 /tables/<id>）
    @AppStorage(SidebarTables.pathKey) private var tablesPath = "/tables"

    var body: some View {
        switch item {
        case .chats: ConversationsView()
        case .notes: NotesHomeView()
        case .team: TeamWebView()
        case .plan: PlanView()
        case .tables: NavigationStack { TablesView(start: tablesPath, onLeave: { navigate(.notes) }).mainMenuButton(title: String(localized: "表格")) }
        case .templates:
            NavigationStack {
                TemplatesManagerView(open: { p in navigate(.notes); notes.openPath = p })
                    .mainMenuButton(title: String(localized: "模板"))
            }
        case .skills: NavigationStack { SkillsSettingsView().navigationTitle(String(localized: "技能")).mainMenuButton(title: String(localized: "技能")) }
        case .memory: NavigationStack { MemoryView().mainMenuButton(title: String(localized: "记忆")) }
        case .tasks: NavigationStack { ScheduledTasksView().mainMenuButton(title: String(localized: "定时任务")) }
        case .stats: NavigationStack { RunStatsView().mainMenuButton(title: String(localized: "运行统计")) }
        case .tools: NavigationStack { ToolsView().mainMenuButton(title: String(localized: "工具")) }
        case .settings: SettingsRoot()
        }
    }
}

// MARK: - 侧栏

struct AppSidebar: View {
    @Environment(LibraryWorkspace.self) private var workspace
    let selection: SidebarItem
    let navigate: (SidebarItem) -> Void
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(CloudSession.self) private var cloud
    @Environment(NotesStore.self) private var notes
    @Environment(RunWatch.self) private var watch
    /// 停在哪一块（打开翻译、记忆等不属于三块的页面时侧栏还是这块）
    @AppStorage("sidebar.mode") private var storedMode = SidebarMode.notes
    @State private var libraryQuery = ""
    @AppStorage("sidebar.recentOpen") private var recentOpen = true
    @State private var showMoreRecent = false
    @AppStorage("planTab") private var planTab = PlanTab.today
    @State private var newPage = false
    @State private var newTable = false
    @State private var errorText: String?
    @State private var deletingConversations: [UUID]?

    private var mode: SidebarMode { SidebarMode(item: selection) ?? storedMode }

    /// 文件树里高亮的笔记：只在知识库页面时高亮
    private var activeNote: String? { selection == .notes ? notes.visiblePath : nil }

    var body: some View {
        List {
            recentSection
            switch mode {
            case .notes: notesList
            case .chats: chatsList
            case .team: teamList
            case .plan: planList
            }
            Section {
                SidebarNavRow(String(localized: "灵感"), icon: "lightbulb", active: activeNote.map(NoteLang.isInspiration) == true) {
                    do { openNote(try notes.createInspiration()) }
                    catch { errorText = error.localizedDescription }
                }
                SidebarNavRow(String(localized: "记忆"), icon: "brain.head.profile", active: selection == .memory,
                              action: { navigate(.memory) })
                SidebarNavRow(String(localized: "定时任务"), icon: "alarm", active: selection == .tasks,
                              action: { navigate(.tasks) })
                SidebarNavRow(String(localized: "运行统计"), icon: "chart.bar", active: selection == .stats,
                              action: { navigate(.stats) })
            }
        }
        .listStyle(.sidebar)
        .safeAreaInset(edge: .top, spacing: 0) {
            SidebarModeSwitch(mode: mode, running: runner.busyConversationIDs.count, pick: pick)
        }
        .confirmDeleteConversations($deletingConversations) { ids in
            // 删的是正在看的对话：换成新对话
            if selection == .chats, let a = store.visibleConversationID, ids.contains(a) { openConversation(UUID()) }
        }
        // 账号和设置固定在左下角，不随列表滚动
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                TeamCallBar(selection: selection) { navigate(.team) }
                SidebarAccountBar(active: selection == .settings) { pane in
                    UserDefaults.standard.set(pane.rawValue, forKey: SettingsPane.storageKey)
                    navigate(.settings)
                }
            }
        }
        .environment(\.defaultMinListRowHeight, 28)
        .navigationTitle("Ardelva")
        .task(id: cloud.api?.token) { await notes.seedTemplatesIfNeeded(NoteTemplates.settings(store.settings)) }
        .sheet(isPresented: $newTable) { TablesSheet(start: TablesView.createPath) }
        .sheet(isPresented: $newPage) {
            NewPageSheet(parent: nil, initialFolder: "", onDaily: openDaily) { p in openNote(p) }
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
        .onChange(of: workspace.request) { _, place in
            if place == .root { libraryQuery = "" }
        }
        // 打开了哪块的页面（链接、推送、后退……）：侧栏停在那块
        .onChange(of: selection, initial: true) { _, item in
            if let m = SidebarMode(item: item), m != storedMode { storedMode = m }
        }
    }

    // MARK: 三块的列表

    private var recentSection: some View {
        let limit = 5
        return Section {
            Button {
                recentOpen.toggle()
                showMoreRecent = false
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: recentOpen ? "chevron.down" : "chevron.right")
                    Text("最近打开")
                }
                .appFont(.footnote)
                .foregroundStyle(Theme.secondaryInk)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .compactSidebarRow()
            if recentOpen {
                let list = PinnedEntry.recent(notes: notes, store: store)
                if list.isEmpty {
                    Text("打开过的笔记和对话会列在这里")
                        .appFont(.footnote)
                        .foregroundStyle(Theme.tertiaryInk)
                }
                ForEach(list.prefix(showMoreRecent ? list.count : limit)) { entry in
                    switch entry {
                    case .note(let path):
                        SidebarNoteLink(path: path, active: activeNote.map { NotePaths.key($0) == NotePaths.key(path) } == true) { openNote(path) }
                    case .conversation(let c):
                        SidebarConversationRow(conversation: c, running: runner.isBusy(in: c.id), unread: watch.unread.contains(c.id),
                                               active: selection == .chats && c.id == store.visibleConversationID, showIcon: true) { openConversation(c.id) }
                            .compactSidebarRow()
                            .contextMenu { conversationMenu(c.id) }
                    }
                }
                if list.count > limit {
                    Button(showMoreRecent ? String(localized: "收起") : String(localized: "更多")) { showMoreRecent.toggle() }
                        .buttonStyle(.plain)
                        .appFont(.footnote)
                        .foregroundStyle(Theme.secondaryInk)
                        .compactSidebarRow()
                }
            }
        } footer: {
            // 不用 Divider：侧栏的分区页脚里它会被排成一小段竖线
            Rectangle().fill(Theme.hairline).frame(height: 1).frame(maxWidth: .infinity)
        }
    }

    @ViewBuilder private var notesList: some View {
        Section {
            SidebarNavRow(String(localized: "新建页面"), icon: "plus", active: false, action: { newPage = true })
            SidebarNavRow(String(localized: "新建表格"), icon: "tablecells", active: false, action: { newTable = true })
            SidebarNavRow(String(localized: "今日手帐"), icon: "calendar", active: false, action: openDaily)
        }
        let pinnedNotes = PinnedEntry.pinned(notes: notes, store: store).compactMap { e -> String? in
            if case .note(let p) = e { return p } else { return nil }
        }
        if !pinnedNotes.isEmpty {
            Section {
                ForEach(pinnedNotes, id: \.self) { p in
                    SidebarNoteLink(path: p, active: activeNote.map { NotePaths.key($0) == NotePaths.key(p) } == true) { openNote(p) }
                }
            } header: {
                Text("已置顶")
            }
        }
        Section {
            let org = workspace.catalog.selected(notes.library)?.id
            SidebarFilterField(text: $libraryQuery)
                .compactSidebarRow()
            LibraryPicker(catalog: workspace.catalog) { route in
                switch route {
                case .templates: navigate(.templates)
                case .skills: navigate(.skills)
                default: break
                }
            }.compactSidebarRow()
            if !libraryQuery.trimmingCharacters(in: .whitespaces).isEmpty {
                if org == nil {
                    SidebarNoteTree(activePath: activeNote, open: openNote, query: libraryQuery)
                }
                LibrarySearchMatches(query: libraryQuery, org: org) { path in
                    UserDefaults.standard.set(path, forKey: SidebarTables.pathKey)
                    navigate(.tables)
                }.id(org)
            } else {
                LibraryTabPicker().compactSidebarRow()
                if let org {
                    OrganizationFolders(catalog: workspace.catalog, org: org).compactSidebarRow()
                } else {
                    switch notes.library.tab {
                    case "tables":
                        SidebarTables(active: selection == .tables, navigate: navigate)
                    case "tags":
                        PersonalLibraryTags(open: openNote) { item in
                            if item.isMarkdown {
                                SidebarNoteLink(path: item.path, active: activeNote == item.path) { openNote(item.path) }
                            } else {
                                ShareLink(item: notes.url(item.path)) { Label(item.name, systemImage: "paperclip") }
                            }
                        }
                    default:
                        SidebarNoteTree(activePath: activeNote, open: openNote)
                    }
                }
            }
        } header: {
            Text("知识库")
        }
    }

    @ViewBuilder private var chatsList: some View {
        Section {
            SidebarNavRow(String(localized: "新对话"), icon: "square.and.pencil", active: false, action: newConversation)
            SidebarNavRow(String(localized: "全部对话"), icon: "list.bullet", active: false, action: showAllConversations)
        }
        let pinned = PinnedEntry.pinned(notes: notes, store: store).compactMap { e -> Conversation? in
            if case .conversation(let c) = e { return c } else { return nil }
        }
        if !pinned.isEmpty {
            Section {
                ForEach(pinned) { c in
                    SidebarConversationRow(conversation: c, running: runner.isBusy(in: c.id), unread: watch.unread.contains(c.id),
                                           active: selection == .chats && c.id == store.visibleConversationID) { openConversation(c.id) }
                        .contextMenu { conversationMenu(c.id) }
                }
            } header: {
                Text("已置顶")
            }
        }
        Section {
            SidebarConversations(activeID: selection == .chats ? store.visibleConversationID : nil,
                                 open: openConversation, showAll: showAllConversations, deleting: $deletingConversations)
        }
    }

    @ViewBuilder private var planList: some View {
        Section {
            ForEach(PlanTab.allCases, id: \.self) { t in
                SidebarNavRow(t.label, icon: t.sidebarIcon, active: selection == .plan && planTab == t, action: {
                    planTab = t
                    navigate(.plan)
                })
            }
        }
    }

    @ViewBuilder private func conversationMenu(_ id: UUID) -> some View {
        PinButton(conversation: id)
        Button("删除", systemImage: "trash", role: .destructive) { deletingConversations = [id] }
    }

    @ViewBuilder private var teamList: some View {
        Section {
            SidebarNavRow(String(localized: "消息"), icon: "bubble.left.and.text.bubble.right", active: selection == .team) {
                store.teamPath = "/team"
                navigate(.team)
            }
        }
    }

    // MARK: 动作

    /// 顶部「知识库」始终打开当前库的文件根目录。
    private func pick(_ m: SidebarMode) {
        storedMode = m
        switch m {
        case .notes:
            workspace.openFiles(in: notes.library)
        case .chats:
            // 对话页打开时会进上次的对话
            if selection != .chats { navigate(.chats) }
        case .team:
            navigate(.team)
        case .plan:
            navigate(.plan)
        }
    }

    private func newConversation() {
        openConversation(UUID())
    }

    /// 宽屏的对话页把打开的对话直接放在导航栈最底下（ConversationsView.root），不是推入，
    /// 所以从别的页面切过来时可以同一次更新里打开，不会先闪一下对话列表
    private func openConversation(_ id: UUID) {
        navigate(.chats)
        store.openConversationID = id
    }

    private func showAllConversations() {
        navigate(.chats)
        store.showConversationList = true
    }

    private func openNote(_ path: String) {
        navigate(.notes)
        notes.openPath = path
    }

    private func openDaily() {
        do {
            let r = try notes.openDaily(NoteTemplates.settings(store.settings))
            if let c = r.cursor { notes.pendingCursor[r.path] = c }
            openNote(r.path)
        } catch {
            errorText = error.localizedDescription
        }
    }


}

extension PlanTab {
    var sidebarIcon: String {
        switch self {
        case .today: return "sun.max"
        case .calendar: return "calendar"
        case .todo: return "checklist"
        case .mail: return "envelope"
        }
    }
}

/// 侧栏顶上三个图标（知识库、助理、计划）：选中的那个有底色；助理有对话在运行时带个小绿点
private struct SidebarModeSwitch: View {
    let mode: SidebarMode
    let running: Int
    var height: CGFloat = 30
    let pick: (SidebarMode) -> Void

    var body: some View {
        HStack(spacing: 2) {
            ForEach(SidebarMode.allCases, id: \.self) { m in
                let on = m == mode
                Button { pick(m) } label: {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) {
                            Image(systemName: m.icon)
                            Text(m.title).appFont(.caption, weight: .medium)
                        }.fixedSize()
                        Image(systemName: m.icon)
                    }
                        .appFont(.subheadline)
                        .foregroundStyle(on ? Theme.action : Theme.secondaryInk)
                        .overlay(alignment: .topTrailing) {
                            if m == .chats, running > 0 {
                                Circle().fill(Theme.ok).frame(width: 6, height: 6).offset(x: 5, y: -3)
                            }
                            if m == .team { TeamUnreadBadge().offset(x: 9, y: -7) }
                        }
                        .frame(maxWidth: .infinity, minHeight: height)
                        .background {
                            if on {
                                RoundedRectangle(cornerRadius: Theme.Radius.sm, style: .continuous)
                                    .fill(Theme.surface)
                                    .shadow(color: .black.opacity(0.08), radius: 1, y: 1)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(m.title)
                .accessibilityLabel(m.title)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(3)
        .background(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).fill(Color.primary.opacity(0.06)))
        .padding(.horizontal, 12)
        .padding(.top, 4)
        .padding(.bottom, 6)
    }
}

// MARK: - 左下角：账号和设置

/// 本地提交随 App 构建固定。只向当前账号的服务器读取公开版本，不携带登录令牌。
private struct SidebarVersions: View {
    @Environment(CloudSession.self) private var cloud
    @Environment(\.scenePhase) private var phase
    @State private var server: (base: String, hash: String)?
    private struct Version: Decodable { let hash: String }

    var body: some View {
        let base = cloud.api?.base
        Grid(alignment: .leading, horizontalSpacing: 6, verticalSpacing: 2) {
            GridRow {
                Text("本地")
                Text(verbatim: SettingsView.localCommit ?? SettingsView.versionNumber)
            }
            GridRow {
                Text("服务器")
                Text(verbatim: server?.base == base ? (server?.hash ?? "—") : "—")
            }
        }
        .appFont(.caption2)
        .monospacedDigit()
        .foregroundStyle(Theme.tertiaryInk)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .accessibilityElement(children: .combine)
        .task(id: phase == .active ? base : nil) {
            guard phase == .active else { return }
            guard let base, let url = URL(string: base + "/version.json") else { server = nil; return }
            let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
            let result = try? await URLSession.shared.data(for: request)
            guard !Task.isCancelled, cloud.api?.base == base else { return }
            guard let (data, response) = result, (response as? HTTPURLResponse)?.statusCode == 200,
                  let version = try? JSONDecoder().decode(Version.self, from: data),
                  let hash = SettingsView.shortCommit(version.hash) else { server = nil; return }
            server = (base, hash)
        }
    }
}

/// 侧栏最下面固定一行：头像、账号名、服务器。点了弹出账号菜单（同 Claude）：
/// 账号、设置、语言、服务器与账号、版本、退出登录
private struct SidebarAccountBar: View {
    var active: Bool
    let open: (SettingsPane) -> Void
    @Environment(CloudSession.self) private var cloud
    @Environment(AppStore.self) private var store
    @Environment(NotesStore.self) private var notes
    /// 上次取到的账号名和邮箱，打开 App 时先显示它，不闪「…」
    @AppStorage("sidebar.accountName") private var name = ""
    @AppStorage("sidebar.accountEmail") private var email = ""
    @State private var confirmSignOut = false
    @State private var restart = false

    private var signedIn: Bool { cloud.isSignedIn }

    private var label: String {
        name.isEmpty ? String(localized: "云端账号") : name
    }

    /// 第二行：服务器地址（云端版或私有化部署）
    private var serverText: String {
        let u = store.settings.cloudURL ?? ""
        return URL(string: u)?.host ?? u
    }

    var body: some View {
        Menu { menu } label: { bar }
            .menuIndicator(.hidden)
            .buttonStyle(.plain)
            .padding(.horizontal, 8).padding(.vertical, 8)
            .background(.bar)
            .overlay(alignment: .top) { Divider() }
            .accessibilityLabel(String(localized: "账号菜单"))
            .accessibilityValue(label)
            .task(id: cloud.isSignedIn) { await load() }
            .confirmationDialog("退出登录？", isPresented: $confirmSignOut, titleVisibility: .visible) {
                Button("退出登录", role: .destructive) {
                    Task {
                        await cloud.signOut()
                        name = ""
                        email = ""
                    }
                }
            } message: {
                Text("这台设备上的云端对话缓存会删除，笔记和设置留在服务器上，重新登录就回来。")
            }
            .alert("重新打开 App 后切换语言", isPresented: $restart) {
                Button("好", role: .cancel) {}
            } message: {
                Text("退出 Ardelva 再打开就是新的语言。")
            }
    }

    private var bar: some View {
        HStack(spacing: 10) {
            avatar
            VStack(alignment: .leading, spacing: 0) {
                Text(label)
                    .appFont(.footnote, weight: .medium)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(verbatim: serverText)
                    .appFont(.caption2)
                    .foregroundStyle(Theme.tertiaryInk)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            SidebarVersions().fixedSize()
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).fill(active ? Color.primary.opacity(0.1) : .clear))
        .contentShape(Rectangle())
    }

    private var avatar: some View {
        Text(String(label.prefix(1)).uppercased())
            .appFont(.footnote, weight: .semibold)
            .foregroundStyle(.white)
            .frame(width: 28, height: 28)
            .background(Circle().fill(Color.accentColor.gradient))
    }

    @ViewBuilder private var menu: some View {
        if signedIn, !email.isEmpty {
            // 菜单最上面一行灰字显示登录的邮箱（同 Claude）
            Text(email)
            Divider()
        }
        Button { open(.general) } label: { Label("设置", systemImage: "gearshape") }
        // 直接列出两种语言（当前的打勾）：Picker 放在子菜单里 Mac 上会再套一层「语言 >」
        Menu {
            ForEach(AppLanguage.allCases) { l in
                Button {
                    if l != LanguageSection.current(store) { restart = LanguageSection.choose(l, store: store, notes: notes) }
                } label: {
                    if l == LanguageSection.current(store) {
                        Label { Text(verbatim: l.label) } icon: { Image(systemName: "checkmark") }
                    } else {
                        Text(verbatim: l.label)
                    }
                }
            }
        } label: { Label("语言", systemImage: "globe") }
        Button { open(.account) } label: { Label("服务器与账号", systemImage: "person.crop.circle") }
        Button { open(.about) } label: { Label("关于 Ardelva", systemImage: "info.circle") }
        if signedIn {
            Divider()
            Button(role: .destructive) { confirmSignOut = true } label: {
                Label("退出登录", systemImage: "rectangle.portrait.and.arrow.right")
            }
        }
    }

    private func load() async {
        guard let api = cloud.api,
              let me = try? await api.request("GET", "/me", as: CloudMe.self, timeout: 15) else { return }
        // 和网页一样：名字、邮箱、账号 ID 依次取第一个有的（令牌登录的账号没有名字和邮箱）
        name = [me.name, me.email, me.userId].compactMap { $0?.isEmpty == false ? $0 : nil }.first ?? ""
        email = me.email ?? ""
    }
}

// MARK: - 行

/// 宽屏侧栏：悬停和选中用不同的底色，避免移过其他行时丢失当前位置。
private struct SidebarHighlight: ViewModifier {
    let active: Bool
    @State private var hovering = false

    func body(content: Content) -> some View {
        content
            .onHover { hovering = $0 }
            .listRowBackground(
                RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous)
                    .fill(active ? Theme.actionBackground : Color.primary.opacity(hovering ? 0.06 : 0))
                    .padding(.horizontal, 8)
            )
    }
}

/// 主要去处的一行：点名字进页面；可选双击（例如展开 / 收起下面的列表）；右边的按钮固定宽度，不被长标题挤走
struct SidebarNavRow<Trailing: View>: View {
    let title: String
    let icon: String
    let active: Bool
    var badge = 0
    var onDoubleTap: (() -> Void)?
    let action: () -> Void
    let trailing: Trailing

    init(_ title: String, icon: String, active: Bool, badge: Int = 0, onDoubleTap: (() -> Void)? = nil,
         action: @escaping () -> Void, @ViewBuilder trailing: () -> Trailing) {
        self.title = title
        self.icon = icon
        self.active = active
        self.badge = badge
        self.onDoubleTap = onDoubleTap
        self.action = action
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: 4) {
            Button(action: action) { label }
                .buttonStyle(.plain)
                .simultaneousGesture(TapGesture(count: 2).onEnded { onDoubleTap?() })
            HStack(spacing: 2) { trailing }
                .fixedSize()
                .layoutPriority(1)
        }
        .modifier(SidebarHighlight(active: active))
    }

    private var label: some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .frame(width: 22)
                .foregroundStyle(active ? Color.accentColor : Theme.secondaryInk)
            Text(title)
                .appFont(.body, weight: active ? FontWeight.semibold : nil)
                .foregroundStyle(Theme.ink)
                .lineLimit(1)
                .truncationMode(.tail)
            if badge > 0 {
                SidebarRunningBadge(count: badge)
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

extension SidebarNavRow where Trailing == EmptyView {
    init(_ title: String, icon: String, active: Bool, action: @escaping () -> Void) {
        self.init(title, icon: icon, active: active, action: action, trailing: { EmptyView() })
    }
}

/// 「助理」旁边：几个对话在运行
private struct SidebarRunningBadge: View {
    let count: Int

    var body: some View {
        HStack(spacing: 3) {
            Circle().fill(Theme.ok).frame(width: 6, height: 6)
            Text("\(count)").appFont(.caption2).foregroundStyle(Theme.secondaryInk)
        }
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(String(localized: "\(count) 个对话在运行"))
    }
}

/// 标题行右边的小按钮（新对话、新建页面）
struct SidebarIconButton: View {
    let icon: String
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .appFont(.subheadline)
                .foregroundStyle(Theme.secondaryInk)
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(label)
    }
}

// MARK: - 助理下面：最近的对话

/// 最近的对话（按天分组：今天 / 昨天 / 更早），正在运行的带转圈，跑完没看的带未读点；最后一行进全部对话
private struct SidebarConversations: View {
    var activeID: UUID?
    let open: (UUID) -> Void
    let showAll: () -> Void
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(RunWatch.self) private var watch
    @Environment(NotesStore.self) private var notes
    /// 右键「删除」的对话：确认框挂在整个侧栏上（AppSidebar），不挂在每一行上
    @Binding var deleting: [UUID]?

    /// 侧栏里列出的对话个数（其余的在对话列表里）
    static let limit = 20

    private enum Entry: Identifiable {
        case header(String)
        case conversation(Conversation)
        var id: String {
            switch self {
            case .header(let s): return "h:" + s
            case .conversation(let c): return c.id.uuidString
            }
        }
    }

    private var entries: [Entry] {
        let recent = store.conversations.filter { !notes.isPinned(conversation: $0.id) }
            .sorted { $0.updatedAt > $1.updatedAt }.prefix(Self.limit)
        var out: [Entry] = []
        var last: String?
        for c in recent {
            let g = Self.dayGroup(c.updatedAt)
            if g != last { out.append(.header(g)); last = g }
            out.append(.conversation(c))
        }
        return out
    }

    static func dayGroup(_ date: Date) -> String {
        let cal = Calendar.current
        if cal.isDateInToday(date) { return String(localized: "今天") }
        if cal.isDateInYesterday(date) { return String(localized: "昨天") }
        return String(localized: "更早")
    }

    var body: some View {
        if store.conversations.isEmpty {
            Text("还没有对话")
                .appFont(.footnote)
                .foregroundStyle(Theme.tertiaryInk)
                .padding(.leading, 18)
                .listRowBackground(Color.clear)
        }
        ForEach(entries) { e in
            switch e {
            case .header(let label):
                Text(label)
                    .appFont(.caption)
                    .foregroundStyle(Theme.tertiaryInk)
                    .padding(.leading, 32)
                    .padding(.top, 4)
                    .listRowBackground(Color.clear)
                    .accessibilityAddTraits(.isHeader)
            case .conversation(let c):
                SidebarConversationRow(conversation: c, running: runner.isBusy(in: c.id),
                                       unread: watch.unread.contains(c.id), active: c.id == activeID) { open(c.id) }
                    .contextMenu {
                        PinButton(conversation: c.id)
                        Button("删除", systemImage: "trash", role: .destructive) { deleting = [c.id] }
                    }
            }
        }
        if !store.conversations.isEmpty {
            Button(action: showAll) {
                Text("全部对话…")
                    .appFont(.footnote)
                    .foregroundStyle(Theme.secondaryInk)
                    .lineLimit(1)
                    .padding(.leading, 32)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .listRowBackground(Color.clear)
        }
    }
}

private struct SidebarConversationRow: View {
    let conversation: Conversation
    let running: Bool
    let unread: Bool
    let active: Bool
    var showIcon = false
    let action: () -> Void

    private var title: String { conversation.title.isEmpty ? String(localized: "新对话") : conversation.title }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                // 和笔记混排时（最近打开）图标占的宽度、缩进都跟笔记那一行对齐
                indicator.frame(width: showIcon ? 22 : 14, height: 14)
                Text(title)
                    .appFont(.subheadline, weight: active ? FontWeight.medium : nil)
                    .foregroundStyle(active ? Theme.ink : Theme.secondaryInk)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if conversation.startedInNote, let s = conversation.subject {
                    Image(systemName: "doc.text")
                        .appFont(.caption)
                        .foregroundStyle(Theme.tertiaryInk)
                        .fixedSize()
                        .accessibilityLabel(NotePaths.baseName(s.path))
                }
            }
            .padding(.leading, showIcon ? 0 : 18)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(Text(title))
        .modifier(SidebarHighlight(active: active))
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    @ViewBuilder private var indicator: some View {
        if running {
            ProgressView().controlSize(.mini).accessibilityLabel("正在运行")
        } else if unread {
            Circle().fill(Color.accentColor).frame(width: 7, height: 7).accessibilityLabel("有新回复")
        } else if showIcon {
            Image(systemName: "bubble.left").foregroundStyle(Theme.secondaryInk)
        } else {
            Color.clear
        }
    }
}

// MARK: - 知识库下面：文件树

/// 知识库的文件树（文件夹和笔记），上面一个按名字筛选的输入框；筛选时只留名字匹配的和它们所在的文件夹（全部展开）
struct SidebarNoteTree: View {
    @Environment(LibraryWorkspace.self) private var workspace
    var activePath: String?
    let open: (String) -> Void
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    var query = ""
    /// 展开的文件夹（NotePaths.key，换行分隔）

    static func decode(_ raw: String) -> Set<String> { Set(raw.split(separator: "\n").map(String.init)) }
    static func encode(_ set: Set<String>) -> String { set.sorted().joined(separator: "\n") }

    @State private var pages = SidebarPages()

    private enum Row: Identifiable {
        case item(NotesStore.Item, depth: Int, isOpen: Bool)
        case more(folder: String, depth: Int, remaining: Int)

        var id: String {
            switch self {
            case .item(let item, _, _): return "item:" + item.path
            case .more(let folder, _, _): return "more:" + folder
            }
        }
    }

    private var rows: [Row] {
        // 模板、技能文件夹不在「文档」里（各有管理页）
        let special = notes.specialKeys(NoteTemplates.settings(store.settings))
        let visible = notes.items.filter { ($0.isDir || $0.isMarkdown) && !notes.isSpecial($0.path, keys: special) }
        let byParent = Dictionary(grouping: visible) { NotePaths.parent($0.path) }
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        var keep: Set<String>?
        if !q.isEmpty {
            var s = Set<String>()
            for it in visible where it.displayName.lowercased().contains(q) {
                s.insert(it.path)
                var p = NotePaths.parent(it.path)
                while !p.isEmpty { s.insert(p); p = NotePaths.parent(p) }
            }
            keep = s
        }
        let opened = Self.decode(notes.library.openFolders)
        var reveal: Set<String> = []
        var path = activePath ?? ""
        while !path.isEmpty {
            reveal.insert(NotePaths.key(path))
            path = NotePaths.parent(path)
        }
        var out: [Row] = []
        func walk(_ folder: String, _ depth: Int) {
            let kids = (byParent[folder] ?? []).filter { keep?.contains($0.path) ?? (!folder.isEmpty || $0.isDir || $0.isReadme) }
                .sorted(by: NotesStore.Item.navigationOrder)
            let page = pages.page(kids, in: folder) { !reveal.isEmpty && reveal.contains(NotePaths.key($0.path)) }
            for it in page.items {
                let isOpen = it.isDir && (keep != nil || opened.contains(NotePaths.key(it.path)))
                out.append(.item(it, depth: depth, isOpen: isOpen))
                if isOpen { walk(it.path, depth + 1) }
            }
            if page.remaining > 0 { out.append(.more(folder: folder, depth: depth, remaining: page.remaining)) }
        }
        walk("", 0)
        return out
    }

    var body: some View {

        let list = rows
        if list.isEmpty {
            Text(query.isEmpty ? String(localized: "未归档的文件可在「标签」中查看") : String(localized: "没有找到"))
                .appFont(.footnote)
                .foregroundStyle(Theme.tertiaryInk)
                .padding(.leading, 32)
                .listRowBackground(Color.clear)
        }
        let activeKey = activePath.map(NotePaths.key)
        ForEach(list) { row in
            switch row {
            case .item(let item, let depth, let isOpen):
                SidebarTreeRow(item: item, depth: depth, isOpen: isOpen,
                               active: item.isDir ? workspace.current == .personal(item.path) : activeKey == NotePaths.key(item.path)) {
                    if item.isDir { toggle(item.path) } else { open(item.path) }
                }
            case .more(let folder, let depth, let remaining):
                Button { pages.more(in: folder) } label: {
                    Text("显示更多（剩余 \(remaining) 项）")
                        .appFont(.footnote)
                        .foregroundStyle(Color.accentColor)
                        .padding(.leading, CGFloat(depth) * 14)
                        .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .compactSidebarRow()
            }
        }
    }

    private func toggle(_ path: String) {
        guard query.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        var s = Self.decode(notes.library.openFolders)
        let k = NotePaths.key(path)
        if s.contains(k) { s.remove(k) } else { s.insert(k) }
        notes.library.openFolders = Self.encode(s)
    }
}

extension View {
    /// 文件树和「最近打开」这种长列表：行与行挨得近一些（默认上下边距太大，一屏看不了几行）
    func compactSidebarRow() -> some View {
        listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 12))
    }
}

private struct SidebarFilterField: View {
    @Binding var text: String
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .appFont(.caption)
                .foregroundStyle(Theme.tertiaryInk)
            TextField(String(localized: "按名字筛选"), text: $text)
                .appFont(.subheadline)
                .textFieldStyle(.plain)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
                .focused($focused)
                .onKeyPress(.escape) {
                    if text.isEmpty { focused = false } else { text = "" }
                    return .handled
                }
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.tertiaryInk)
                }
                .buttonStyle(.borderless)
                .fixedSize()
                .accessibilityLabel("清除")
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: Theme.Radius.sm, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: Theme.Radius.sm, style: .continuous)
                .strokeBorder(focused ? Color.accentColor : Theme.hairline, lineWidth: focused ? 1.5 : 0.5)
                .allowsHitTesting(false)
        }
        .frame(minHeight: 30)
        .listRowBackground(Color.clear)
    }
}

/// 文件树的一行：文件夹点了展开 / 收起，笔记点了打开
/// 知识库下面的分组标题（「文档」「表格」）
struct SidebarGroupLabel: View {
    let title: String
    init(_ title: String) { self.title = title }
    var body: some View {
        Text(title)
            .appFont(.caption, weight: .medium)
            .foregroundStyle(Theme.tertiaryInk)
            .padding(.leading, 14)
            .padding(.top, 4)
            .listRowBackground(Color.clear)
            .compactSidebarRow()
            .accessibilityAddTraits(.isHeader)
    }
}

/// 知识库下面的一行（表格、模板、技能）：和文件树的行一样缩进和大小
struct SidebarSubRow: View {
    let title: String
    let icon: String
    let active: Bool
    let action: () -> Void
    init(_ title: String, icon: String, active: Bool, action: @escaping () -> Void) {
        self.title = title; self.icon = icon; self.active = active; self.action = action
    }
    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .appFont(.footnote)
                    .foregroundStyle(active ? Color.accentColor : Theme.tertiaryInk)
                    .frame(width: 18)
                Text(title)
                    .appFont(.subheadline, weight: active ? FontWeight.medium : nil)
                    .foregroundStyle(active ? Theme.ink : Theme.secondaryInk)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(SidebarHighlight(active: active))
        .compactSidebarRow()
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

/// 知识库下面的「表格」：全部表格，点一张打开表格页（直接到那张表）
struct SidebarTables: View {
    static let pathKey = "sidebar.tablesPath"
    let active: Bool
    let navigate: (SidebarItem) -> Void
    @AppStorage(SidebarTables.pathKey) private var tablesPath = "/tables"
    private var store: TableListStore { .shared }

    var body: some View {
        SidebarGroupLabel(String(localized: "表格"))
            .task { await store.refresh() }
        if store.loaded && store.tables.isEmpty {
            SidebarSubRow(String(localized: "还没有表格"), icon: "tablecells", active: false) { open("/tables") }
        }
        ForEach(store.books) { t in
            SidebarSubRow(t.name, icon: "tablecells", active: active && tablesPath == "/tables/\(t.id)") { open("/tables/\(t.id)") }
        }
    }

    private func open(_ path: String) {
        tablesPath = path
        navigate(.tables)
    }
}

private struct SidebarTreeRow: View {
    @Environment(LibraryWorkspace.self) private var workspace
    let item: NotesStore.Item
    let depth: Int
    let isOpen: Bool
    let active: Bool
    let action: () -> Void
    @Environment(NotesStore.self) private var notes
    @State private var pickIcon = false
    @State private var iconError: String?

    var body: some View {
        HStack(spacing: 3) {
            if item.isDir {
                LibraryDisclosure(expanded: isOpen, title: item.name, toggle: action)
            } else {
                Color.clear.frame(width: 18, height: 18)
            }
            Button {
                if item.isDir { workspace.request = .personal(item.path) }
                else { action() }
            } label: {
                HStack(spacing: 6) {
                // 打开的文件夹：翻开的样子、强调色，名字加深；收起的是灰色（同网页）
                if item.isDir, let ic = notes.folderIcon(item.path) {
                    // 自己设了图标的文件夹：显示图标，打开与否看箭头和名字
                    NoteIconView(icon: ic).frame(width: 18)
                } else if item.isDir {
                    FolderIcon(open: isOpen, size: 16)
                        .frame(width: 18)
                } else {
                    NoteIconView(icon: notes.icon(item), fallback: item.isMarkdown ? "doc.text" : "paperclip")
                        .frame(width: 18)
                }
                Text(item.displayName)
                    .appFont(.subheadline, weight: active || (item.isDir && isOpen) ? FontWeight.medium : nil)
                    .foregroundStyle(active || (item.isDir && isOpen) ? Theme.ink : Theme.secondaryInk)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                // 这一页上有待确认的记忆建议
                if item.isMarkdown, NoteSuggestionStore.shared.count(forPath: item.path) > 0 {
                    Circle().fill(Color.accentColor).frame(width: 6, height: 6)
                        .accessibilityLabel(Text("有记忆建议"))
                }
            }
                .frame(minHeight: 24)
                .contentShape(Rectangle())
            }
        }
        .padding(.leading, CGFloat(depth) * 14)
        .buttonStyle(.plain)
        .contextMenu {
            if item.isMarkdown { OpenLibraryWindow(document: .personal(item.path)) }
            // 文件夹图标存在服务器上，只有云端模式能设
            if item.isMarkdown || (item.isDir && notes.cloudAPI != nil) {
                Button("图标…", systemImage: "face.smiling") { pickIcon = true }
            }
        }
        .sheet(isPresented: $pickIcon) {
            NoteIconPicker(name: item.displayName, current: item.isDir ? notes.folderIcon(item.path) : notes.icon(item)) { v in
                if item.isDir {
                    Task { do { try await notes.setFolderIcon(item.path, v) } catch { iconError = error.localizedDescription } }
                } else {
                    do { try notes.setIcon(item.path, v) } catch { iconError = error.localizedDescription }
                }
            }
        }
        .alert(String(localized: "设置图标失败"), isPresented: Binding(get: { iconError != nil }, set: { if !$0 { iconError = nil } })) {
            Button("好") { iconError = nil }
        } message: { Text(iconError ?? "") }
        .compactSidebarRow()
        .help(Text(item.path))
        .modifier(SidebarHighlight(active: active))
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityValue(item.isDir ? (isOpen ? String(localized: "已展开") : String(localized: "已收起")) : "")
    }
}

// MARK: - 最近打开

/// 侧栏里一篇笔记（最近打开、置顶）：图标和名字，右键可以置顶 / 取消置顶
private struct SidebarNoteLink: View {
    let path: String
    let active: Bool
    let open: () -> Void
    @Environment(NotesStore.self) private var notes

    var body: some View {
        Button(action: open) {
            HStack(spacing: 8) {
                NoteIconView(icon: notes.icon(path: path))
                    .frame(width: 22)
                Text(NotePaths.baseName(path))
                    .appFont(.subheadline, weight: active ? FontWeight.medium : nil)
                    .foregroundStyle(active ? Theme.ink : Theme.secondaryInk)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .compactSidebarRow()
        .modifier(SidebarHighlight(active: active))
        .accessibilityHint(path)
        .contextMenu {
            OpenLibraryWindow(document: .personal(path))
            PinButton(note: path)
        }
    }
}

/// 置顶失败（例如满了）的提示：挂在整个窗口上（菜单项点完菜单就收起了，挂不了提示框）
struct PinErrorAlert: ViewModifier {
    @Environment(NotesStore.self) private var notes

    func body(content: Content) -> some View {
        content.alert("出错了", isPresented: Binding(get: { notes.pinError != nil }, set: { if !$0 { notes.pinError = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(notes.pinError ?? "") }
    }
}

/// 「置顶」/「取消置顶」菜单项（笔记按路径，对话按 id）。按账号同步：先改本机，服务器失败时改回去并提示
struct PinButton: View {
    var note: String?
    var conversation: UUID?
    @Environment(NotesStore.self) private var notes

    private var pinned: Bool {
        if let note { return notes.isPinned(note: note) }
        if let conversation { return notes.isPinned(conversation: conversation) }
        return false
    }

    /// 置顶跟着账号存在服务器上：本机模式（没连云端）不显示
    var body: some View {
        if notes.cloudAPI != nil { button }
    }

    private var button: some View {
        let on = pinned
        return Button(on ? LocalizedStringKey("取消置顶") : LocalizedStringKey("置顶"), systemImage: on ? "pin.slash" : "pin") {
            Task {
                do { try await notes.setPinned(note: note, conversation: conversation, !on) }
                catch { notes.pinError = error.localizedDescription }
            }
        }
    }
}

// MARK: - 手机：左上角菜单滑出主菜单（和网页手机版、Claude iOS 一致）

/// 打开主菜单的动作。只有手机上有（iPad 的侧栏一直在，不需要按钮）
struct MainMenuAction {
    let open: () -> Void
}

private struct MainMenuKey: EnvironmentKey {
    static let defaultValue: MainMenuAction? = nil
}

extension EnvironmentValues {
    var mainMenu: MainMenuAction? {
        get { self[MainMenuKey.self] }
        set { self[MainMenuKey.self] = newValue }
    }
}

/// 顶栏中间的磨砂胶囊标题（和 Claude App 一样）：上面标题，下面可选一行小字
struct TitleCapsule: View {
    let title: String
    var subtitle: String = ""
    var showsPath = false

    var body: some View {
        let label = VStack(spacing: 1) {
            HStack(spacing: 4) {
                Text(title).appFont(.subheadline, weight: .semibold).foregroundStyle(Theme.ink)
                if showsPath { Image(systemName: "chevron.down").appFont(.caption2).foregroundStyle(.secondary) }
            }
            if !subtitle.isEmpty {
                Text(subtitle)
                    .appFont(.caption2)
                    .foregroundStyle(Theme.secondaryInk)
            }
        }
        .lineLimit(1)
        .truncationMode(.tail)
        .padding(.horizontal, 18)
        .padding(.vertical, subtitle.isEmpty ? 10 : 5)
        .frame(maxWidth: 230)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        if #available(iOS 26.0, *) {
            label.glassEffect(.regular, in: Capsule())
        } else {
            label.background(.regularMaterial, in: Capsule())
        }
    }
}

private struct MainMenuButton: ViewModifier {
    let title: String?
    let enabled: Bool
    @Environment(\.mainMenu) private var menu

    /// 按钮上的 Ardelva 图标，按用到的大小只画一次。原图是 476 点的渐变矢量图：直接放进导航栏，
    /// 系统每次更新导航栏都按原尺寸重画一遍，切一次页面要多花几十毫秒
    private static let mark: UIImage = {
        let size = CGSize(width: 26, height: 26)
        return UIGraphicsImageRenderer(size: size).image { _ in
            UIImage(named: "ArdelvaSymbol")?.draw(in: CGRect(origin: .zero, size: size))
        }.withRenderingMode(.alwaysOriginal)
    }()

    func body(content: Content) -> some View {
        if enabled, let menu {
            content
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let title {
                    ToolbarItem(placement: .principal) { TitleCapsule(title: title) }
                }
                ToolbarItem(placement: .topBarLeading) {
                    Button { menu.open() } label: {
                        Image(uiImage: Self.mark)
                    }
                        .accessibilityLabel("主菜单")
                }
            }
        } else {
            content
        }
    }
}

extension View {
    /// 各页面导航栈的根页面加上这个：手机上左上角出现菜单按钮
    /// title：手机上标题放进顶栏中间的磨砂胶囊（nil 表示页面自己在中间放了东西，比如计划页的分段选择）
    func mainMenuButton(title: String?, _ enabled: Bool = true) -> some View { modifier(MainMenuButton(title: title, enabled: enabled)) }
}

extension EnvironmentValues {
    /// 手机底部的图标栏盖住页面底部多少（iPad、Mac 和键盘弹出时是 0）
    @Entry var phoneBarOverlap: CGFloat = 0
}

/// 手机的根：页面在上面，主菜单在下面；点左上角的 Ardelva 图标，页面整体右移露出主菜单（和 Claude iOS 一样）
struct PhoneMenuRoot: View {
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @Environment(NotesStore.self) private var notesStore
    @State private var selection: SidebarItem
    @State private var open = false
    @State private var keyboard = false
    /// 底部那一块（搜索框 + 四个图标）现在有多高
    @State private var barHeight: CGFloat = 0
    /// 当前页面的搜索框（phoneSearchable 登记进来）：和底部四个图标画在同一块里
    @State private var search = PhoneSearchHost()
    @GestureState private var drag: CGFloat = 0

    init(initial: AppTab) {
        _selection = State(initialValue: StartPage.initialItem(SidebarItem(tab: initial)))
    }

    var body: some View {
        // 外层不忽略安全区，才量得到状态栏和主屏指示条的高度（忽略了安全区的 GeometryReader 量出来是 0）
        GeometryReader { safe in
        let insets = safe.safeAreaInsets
        GeometryReader { geo in
            let width = min(geo.size.width * 0.82, 360)
            // 打开时可以往左拖回去
            let shift = open ? max(0, width + min(0, drag)) : 0
            let progress = shift / max(1, width)
            ZStack(alignment: .topLeading) {
                // 收起时移除整个菜单，避免后台排序、键盘焦点和读屏访问隐藏的按钮。
                if open {
                    PhoneMainMenu(selection: selection, close: close, navigate: navigate)
                        .padding(.top, insets.top)
                        .padding(.bottom, insets.bottom)
                        .frame(width: width)
                        .opacity(0.4 + 0.6 * progress)
                        .transition(.opacity)
                        .accessibilityAction(.escape) { close() }
                }

                PhonePages(selection: selection, navigate: navigate)
                    // 换了账号：上个账号的页面不留
                    .id(notesStore.library.session)
                    .environment(\.mainMenu, MainMenuAction { showMenu() })
                    .environment(search)
                    // 页面在自己的导航栈里只避开了主屏指示条，没有避开底部这一块：把盖住的高度告诉页面，
                    // 固定在底部的内容（对话的输入框）自己让出来
                    .environment(\.phoneBarOverlap, max(0, barHeight - insets.bottom))
                    // 底部导航在键盘弹出时让开。
                    // 列表的搜索框也画在这里、紧挨在四个图标上面：页面在自己的导航栈里再加一层底部安全区时，
                    // 外面这一层的高度没有算进去，搜索框会被四个图标压住一截；放在同一个竖排里就不会叠在一起
                    .safeAreaInset(edge: .bottom, spacing: 0) {
                        VStack(spacing: 0) {
                            if let e = search.entry {
                                PhoneSearchField(text: e.text, prompt: e.prompt).id(e.id)
                            }
                            TeamCallBar(selection: selection) { navigate(.team) }
                            if !keyboard {
                                PhoneTabBar(selection: selection, bottomInset: insets.bottom, navigate: navigate)
                            }
                        }
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { barHeight = $0 }
                    }
                    .frame(width: geo.size.width, height: geo.size.height)
                    .background(Theme.canvas.ignoresSafeArea())
                    .clipShape(RoundedRectangle(cornerRadius: 28 * progress, style: .continuous))
                    .shadow(color: .black.opacity(0.18 * progress), radius: 16)
                    .disabled(open)
                    .accessibilityHidden(open)
                    .overlay {
                        if open {
                            // 盖住页面：点一下或往左拖关上菜单
                            Color.black.opacity(0.12 * progress)
                                .clipShape(RoundedRectangle(cornerRadius: 28 * progress, style: .continuous))
                                .contentShape(Rectangle())
                                .onTapGesture { close() }
                                .gesture(DragGesture(minimumDistance: 8)
                                    .updating($drag) { v, s, _ in s = v.translation.width }
                                    .onEnded { v in
                                        if v.translation.width < -width / 4 || v.predictedEndTranslation.width < -width / 2 { close() }
                                    })
                                .accessibilityHidden(true)
                        }
                    }
                    .offset(x: shift)
            }
            .animation(.snappy, value: drag == 0)
        }
        // 铺满整个屏幕（页面自己照常避开安全区）：不然圆角裁剪停在底部安全区上沿，浮在底部的搜索框被切掉一截
        .ignoresSafeArea(.container)
        }
        // 推送、链接、完成提示等改了 selectedTab：跟着切换
        .onChange(of: store.selectedTab) { _, tab in
            if selection.tab != tab { selection = SidebarItem(tab: tab) }
        }
        // 表格、模板、技能页里打开了一篇笔记（它们和笔记同属知识库，selectedTab 不变）：换到笔记页
        .onChange(of: notesStore.showRoot) { _, show in
            if show, selection == .tables { selection = .notes }
        }
        .onChange(of: notesStore.openPath) { _, p in
            if p != nil, selection != .notes, selection.inKnowledge { selection = .notes }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboard = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboard = false }
        .modifier(LastPlaceTracking(selection: selection))
        .modifier(PinErrorAlert())
        .teamWebLifecycle(cloud.api)
        .onAppear { StartPage.open(store: store, notes: notesStore, navigate: navigate) }
    }

    private func showMenu() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        withAnimation(.snappy) { open = true }
    }

    private func close() {
        withAnimation(.snappy) { open = false }
    }

    private func navigate(_ item: SidebarItem) {
        selection = item
        if store.selectedTab != item.tab { store.selectedTab = item.tab }
        close()
    }
}

/// 手机上的各个页面。底部四个图标的页面第一次打开后就留着：来回切换不重新搭页面、不重新载入编辑器，停在原来的位置
///（以前每点一次图标都把旧页面整个拆掉、新页面从头搭，要卡 0.1–0.2 秒）。
/// 用系统的标签容器（不显示它自己的标签栏）：只有正在看的那一页算「出现」，切走、切回时照常有 onDisappear、onAppear，
/// 登记「正在看哪篇笔记、哪个对话」的地方不用改。记忆、设置等从主菜单打开的页面离开就拆掉
private struct PhonePages: View {
    let selection: SidebarItem
    let navigate: (SidebarItem) -> Void
    private static let kept: [SidebarItem] = [.notes, .chats, .team, .plan]

    var body: some View {
        let shown = Self.kept.contains(selection)
        TabView(selection: .constant(shown ? selection : .settings)) {
            ForEach(Self.kept, id: \.self) { item in
                SidebarDetail(item: item, navigate: navigate)
                    .toolbar(.hidden, for: .tabBar)
                    .tag(item)
            }
            Group {
                if shown { Color.clear } else { SidebarDetail(item: selection, navigate: navigate).id(selection) }
            }
            .toolbar(.hidden, for: .tabBar)
            .tag(SidebarItem.settings)
        }
    }
}

/// 手机底部导航（图标、位置、含义和网页手机版 MobileTabs 一致）：知识库、助理、团队、计划。
/// 前三个点一下回到那块上次停的地方，已经在那块时回到那块的首页（全部文档、全部对话）；
/// 计划的图标是写着今天几号的日历，点了总是到计划首页（今天）
private struct PhoneTabBar: View {
    let selection: SidebarItem
    /// 屏幕底部的安全区（有主屏指示条的手机才有）
    let bottomInset: CGFloat
    let navigate: (SidebarItem) -> Void
    @Environment(AppStore.self) private var store
    @Environment(NotesStore.self) private var notes
    @Environment(AgentRunner.self) private var runner
    @AppStorage("sidebar.lastNote") private var lastNote = ""
    @AppStorage("planTab") private var planTab = PlanTab.today
    /// 知识库那一页这次打开过、还留在原处：切回来直接露出它（列表就还是列表），不用按 lastNote 重新打开
    @State private var libraryKept = false

    /// 今天的日记的路径（不新建）
    private var todayPath: String? {
        NotePaths.normalize(NoteTemplates.dailyPath(NoteTemplates.settings(store.settings), NoteTemplates.now()))
    }

    private var onToday: Bool {
        guard selection == .notes, let v = notes.visiblePath, let t = todayPath else { return false }
        return NotePaths.key(v) == NotePaths.key(t)
    }

    var body: some View {
        // 位置同 Claude 手机版：左右各留一成，四个图标的中心在屏宽的 1/5、2/5、3/5、4/5
        GeometryReader { geo in
            let slot = geo.size.width / 5
            HStack(spacing: 0) {
                tab("知识库", slot, active: selection.inKnowledge, action: openKnowledge) { Image("TabNotes") }
                tab("助理", slot, active: selection == .chats, running: !runner.busyConversationIDs.isEmpty) {
                    if selection == .chats { store.showConversationList = true } else { navigate(.chats) }
                } icon: { Image("TabChats") }
                tab("团队", slot, active: selection == .team) {
                    // 已经在团队：回到消息列表
                    if selection == .team { store.teamPath = "/team" } else { navigate(.team) }
                } icon: { Image("TabTeam") }
                .overlay(alignment: .top) { TeamUnreadBadge().offset(x: 13, y: 4).allowsHitTesting(false) }
                tab("计划", slot, active: selection == .plan) {
                    planTab = .today
                    store.planHome += 1
                    navigate(.plan)
                } icon: { TodayGlyph() }
            }
            .frame(maxWidth: .infinity)
        }
        .frame(height: 46)
        .padding(.top, 6)
        // 这一块画到屏幕最下沿，主屏指示条的高度要自己让出来；离底边的距离同 Claude（比安全区低 4 点）
        .padding(.bottom, max(3, bottomInset - 4))
        .background(Theme.surface)
        .overlay(alignment: .top) { Divider() }
        // 记下知识库停在哪篇（宽屏侧栏也用这个）
        .onChange(of: notes.visiblePath, initial: true) { _, p in
            guard selection == .notes else { return }
            // 停在今日手帐时不算：从手帐点「知识库」要去别处
            libraryKept = !onToday
            if let p, !onToday { lastNote = p }
        }
        .onChange(of: notes.library.session) { libraryKept = false }
    }

    private func tab(_ title: LocalizedStringKey, _ slot: CGFloat, active: Bool, running: Bool = false,
                     action: @escaping () -> Void, @ViewBuilder icon: () -> some View) -> some View {
        Button(action: action) {
            icon()
                .frame(width: min(68, slot * 0.84), height: 43)
                .background(active ? Theme.actionBackground : Color.clear, in: Capsule())
                .overlay {
                    if running { Circle().fill(Theme.action).frame(width: 7, height: 7).offset(x: 13, y: -9) }
                }
                .foregroundStyle(active ? Theme.action : Theme.secondaryInk)
                .animation(.easeOut(duration: 0.2), value: active)
                .frame(width: slot, height: 46)
                .contentShape(Rectangle())
        }
        .buttonStyle(PhoneTabPress())
        .accessibilityLabel(title)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func openKnowledge() {
        if selection.inKnowledge && !onToday {
            notes.showRoot = true
            navigate(.notes)
        } else if libraryKept && !selection.inKnowledge {
            navigate(.notes)
        } else if !lastNote.isEmpty, let p = notes.currentPath(lastNote) ?? (notes.exists(lastNote) ? lastNote : nil),
                  todayPath.map({ NotePaths.key($0) != NotePaths.key(p) }) ?? true {
            navigate(.notes)
            notes.openPath = p
        } else {
            // 上次停的就是今日手帐（或已经删了）：回到全部文档
            notes.showRoot = true
            navigate(.notes)
        }
    }
}

extension View {
    /// 列表的搜索框。手机上自己画一个浮在底部四个图标上面（同 Claude 手机版输入框的位置）：
    /// 系统的搜索框在 iOS 26 上浮在屏幕最底下，会被四个图标压住。iPad 照系统的
    /// active：这一页是不是导航栈最上面的一页（知道的话传进来；推进下一页后搜索框一定收起，不只靠 onDisappear）
    func phoneSearchable(text: Binding<String>, prompt: LocalizedStringKey, active: Bool = true) -> some View {
        modifier(PhoneSearchable(text: text, prompt: prompt, active: active))
    }
}

/// 手机上当前页面的搜索框：页面出现时登记，PhoneMenuRoot 把它画在底部四个图标的正上方
@Observable
final class PhoneSearchHost {
    struct Entry {
        let id: UUID
        let text: Binding<String>
        let prompt: LocalizedStringKey
    }
    var entry: Entry?
}

private struct PhoneSearchable: ViewModifier {
    @Binding var text: String
    let prompt: LocalizedStringKey
    var active = true
    @Environment(PhoneSearchHost.self) private var host: PhoneSearchHost?
    @State private var id = UUID()
    @State private var visible = false

    func body(content: Content) -> some View {
        if UIDevice.current.userInterfaceIdiom != .phone {
            content.searchable(text: $text, prompt: prompt)
        } else if let host {
            // 推进下一页（打开一篇笔记、一个对话）时这一页消失，搜索框跟着收起；退回来时再登记。
            // 退回来时这一页的 onAppear 可能比上一页的 onDisappear 先到，所以只撤掉自己登记的那个
            // 只靠 onAppear / onDisappear 不够：从对话列表点进一个对话后，列表的 onDisappear 有时不来（或者 onAppear 又来一次），
            // 搜索框留在对话页底部、把输入框盖住。知道自己是不是最上面一页的列表（active）按它为准
            content
                .onAppear { visible = true; sync(host) }
                .onDisappear { visible = false; sync(host) }
                .onChange(of: active) { sync(host) }
        } else {
            // 不在 PhoneMenuRoot 里（没有底部四个图标）：直接放在页面底部
            content.safeAreaInset(edge: .bottom, spacing: 0) { PhoneSearchField(text: $text, prompt: prompt) }
        }
    }
}

extension PhoneSearchable {
    /// 这一页露在外面（出现了、而且是最上面一页）就登记搜索框，否则撤掉自己登记的那个
    fileprivate func sync(_ host: PhoneSearchHost) {
        if visible && active {
            if host.entry?.id != id { host.entry = .init(id: id, text: $text, prompt: prompt) }
        } else if host.entry?.id == id {
            host.entry = nil
        }
    }
}

struct PhoneSearchField: View {
    @Binding var text: String
    let prompt: LocalizedStringKey
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .iconFont(.lg, weight: .medium)
                    .foregroundStyle(Theme.secondaryInk)
                TextField(prompt, text: $text)
                    .appFont(.body)
                    .focused($focused)
                    .submitLabel(.search)
                    .autocorrectionDisabled()
                if !text.isEmpty {
                    Button { text = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.tertiaryInk)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("清除")
                }
            }
            .padding(.horizontal, 18)
            .frame(height: 52)
            .background(Capsule().fill(Theme.card))
            .overlay(Capsule().strokeBorder(Color.primary.opacity(0.1), lineWidth: 0.5))
            .contentShape(Capsule())
            .onTapGesture { focused = true }
            if focused {
                Button("取消") { text = ""; focused = false }
                    .appFont(.body)
                    .foregroundStyle(Theme.ink)
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .animation(.snappy(duration: 0.2), value: focused)
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 6)
        // 列表仍可滚过底部安全区，整块搜索区都要遮住背后的行。
        .background(Theme.canvas, ignoresSafeAreaEdges: [])
    }
}

/// 底栏按下时图标微微缩小
private struct PhoneTabPress: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.92 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 「计划」的图标：日历上写着今天几号（和网页 MobileTabs 的 TodayIcon 同一个图形，24×24 画布）
private struct TodayGlyph: View {
    @State private var day = Calendar.current.component(.day, from: Date())

    private struct Outline: Shape {
        func path(in rect: CGRect) -> Path {
            var p = Path(roundedRect: CGRect(x: 3.5, y: 4.5, width: 17, height: 16), cornerRadius: 3.5) // 图形尺寸
            for (from, to) in [((3.5, 9.0), (20.5, 9.0)), ((8.0, 2.75), (8.0, 6.25)), ((16.0, 2.75), (16.0, 6.25))] {
                p.move(to: CGPoint(x: from.0, y: from.1))
                p.addLine(to: CGPoint(x: to.0, y: to.1))
            }
            return p.applying(CGAffineTransform(scaleX: rect.width / 24, y: rect.height / 24))
        }
    }

    var body: some View {
        Outline()
            .stroke(style: StrokeStyle(lineWidth: 1.6 * 22 / 24, lineCap: .round, lineJoin: .round))
            .overlay {
                Text(verbatim: "\(day)")
                    .iconFont(.xxs, weight: .bold)
                    .monospacedDigit()
                    .dynamicTypeSize(.large) // 数字是图形的一部分，不跟随系统字号放大
                    .offset(y: 2.4)
            }
            .frame(width: 22, height: 22)
            // App 一直开着：过了零点换成新的日期
            .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged).receive(on: DispatchQueue.main)) { _ in
                day = Calendar.current.component(.day, from: Date())
            }
    }
}

/// 置顶、最近里的一项：笔记（本机路径）或对话
enum PinnedEntry: Hashable, Identifiable {
    case note(String)
    case conversation(Conversation)

    var id: String {
        switch self {
        case .note(let p): return "n:" + NotePaths.key(p)
        case .conversation(let c): return "c:" + c.id.uuidString
        }
    }

    static func == (a: PinnedEntry, b: PinnedEntry) -> Bool { a.id == b.id }
    func hash(into h: inout Hasher) { h.combine(id) }

    /// 服务器的一项对应到本机（笔记已删、对话不在本机的跳过）
    @MainActor static func resolve(_ it: NotesStore.RecentItem, notes: NotesStore, store: AppStore) -> PinnedEntry? {
        if it.kind == "note" { return notes.localPath(it).map { .note($0) } }
        if it.kind == "conv", let id = UUID(uuidString: it.id), let c = store.conversation(id) { return .conversation(c) }
        return nil
    }

    /// 最近：服务器的「最近打开」（笔记和对话混在一起，按打开时间）；本机模式时是最近打开的笔记接最近的对话。手机菜单排除已置顶的
    @MainActor static func recent(notes: NotesStore, store: AppStore, excluding pinned: Set<String> = []) -> [PinnedEntry] {
        var seen = pinned
        var list: [PinnedEntry] = []
        if !notes.serverRecent.isEmpty {
            list = notes.serverRecent.compactMap { PinnedEntry.resolve($0, notes: notes, store: store) }
        } else {
            let byKey = Dictionary(notes.items.map { (NotePaths.key($0.path), $0) }, uniquingKeysWith: { a, _ in a })
            let recentNotes: [String] = notes.recent.filter { NotePaths.isMarkdown($0) }.compactMap { byKey[NotePaths.key($0)]?.path }
            let recentConversations: [Conversation] = store.conversations.sorted { $0.updatedAt > $1.updatedAt }
            list = recentNotes.prefix(15).map { PinnedEntry.note($0) } + recentConversations.prefix(15).map { PinnedEntry.conversation($0) }
        }
        return Array(list.filter { seen.insert($0.id).inserted }.prefix(30))
    }

    @MainActor static func pinned(notes: NotesStore, store: AppStore) -> [PinnedEntry] {
        var seen = Set<String>()
        return notes.pins.compactMap { resolve($0, notes: notes, store: store) }.filter { seen.insert($0.id).inserted }
    }
}

/// 手机主菜单（同 Claude 手机版、网页手机版 MobileMenu）：顶上是 Ardelva 和快速打开；
/// 下面是置顶的笔记和对话、一排工具（灵感、记忆、定时任务、运行统计）、最近打开的笔记和对话（按打开时间混在一起）。
/// 最下面左边设置，右边「新建」。知识库、助理、团队、计划在页面底部的四个图标上
private struct PhoneMainMenu: View {
    let selection: SidebarItem
    let close: () -> Void
    let navigate: (SidebarItem) -> Void
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(NotesStore.self) private var notes
    @Environment(RunWatch.self) private var watch
    @State private var showSearch = false
    @State private var newPage = false
    @State private var newTable = false
    @State private var showNewTask = false
    @State private var errorText: String?
    /// 工具按钮的图标占一样高（各个 SF 符号高矮不同，否则下面的名字对不齐）
    @ScaledMetric(relativeTo: .title3) private var toolIconHeight: CGFloat = 26

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                Text("Ardelva").appFont(.title, .serif, weight: .semibold).foregroundStyle(Theme.ink)
                    .lineLimit(1).minimumScaleFactor(0.7)
                Spacer(minLength: 0)
                Button { showSearch = true } label: {
                    Image(systemName: "magnifyingglass")
                        .appFont(.title3)
                        .foregroundStyle(Theme.ink)
                        .frame(width: 44, height: 44)
                        .background(Circle().fill(Color.primary.opacity(0.08)))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("快速打开")
                Button(action: close) {
                    Image(systemName: "xmark")
                        .foregroundStyle(Theme.ink)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
                .accessibilityLabel("关闭主菜单")
            }
            .padding(.leading, 20).padding(.trailing, 12).padding(.vertical, 8)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    let pinned = PinnedEntry.pinned(notes: notes, store: store)
                    if !pinned.isEmpty {
                        sectionLabel("已置顶")
                        ForEach(pinned) { entryButton($0) }
                    }

                    toolStrip
                        .padding(.vertical, 10)

                    sectionLabel("最近")
                    let list = PinnedEntry.recent(notes: notes, store: store, excluding: Set(pinned.map(\.id)))
                    if list.isEmpty {
                        Text("打开过的笔记和对话会列在这里")
                            .appFont(.footnote).foregroundStyle(Theme.tertiaryInk)
                            .padding(.horizontal, 20)
                    }
                    ForEach(list) { entryButton($0) }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 90)
            }
            .scrollIndicators(.hidden)
        }
        .overlay(alignment: .bottom) { bottomBar }
        .background(Theme.canvas)
        .sheet(isPresented: $showSearch) {
            QuickOpenSheet { p in showSearch = false; openNote(p) }
        }
        .sheet(isPresented: $newTable) { TablesSheet(start: TablesView.createPath) }
        .sheet(isPresented: $newPage) {
            NewPageSheet(parent: nil, initialFolder: "", onDaily: openDaily) { p in openNote(p) }
        }
        .sheet(isPresented: $showNewTask) {
            NavigationStack {
                VStack(spacing: 0) {
                    TaskQuickAdd.bar(autoFocus: true)
                    Spacer(minLength: 0)
                }
                .navigationTitle("新建待办或日程")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { showNewTask = false } } }
            }
            .presentationDetents([.height(220)])
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
    }

    /// 灵感、记忆、定时任务、运行统计：与移动 Web 一样始终等宽排成一行
    private var toolStrip: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 0), spacing: 4), count: 4)) {
            tool("灵感", icon: "lightbulb", item: .notes) {
                do { openNote(try notes.createInspiration()) }
                catch { errorText = error.localizedDescription }
            }
            tool("记忆", icon: "brain", item: .memory)
            tool("定时任务", icon: "alarm", item: .tasks)
            tool("运行统计", icon: "chart.bar", item: .stats)
        }
    }

    private func tool(_ title: LocalizedStringKey, icon: String, item: SidebarItem, action: (() -> Void)? = nil) -> some View {
        let active = selection == item && (action == nil || notes.visiblePath.map(NoteLang.isInspiration) == true)
        return Button {
            if let action { action() } else { navigate(item) }
        } label: {
            VStack(spacing: 4) {
                Image(systemName: icon).appFont(.title3).foregroundStyle(Theme.ink)
                    .frame(height: toolIconHeight)
                Text(title).appFont(.caption).foregroundStyle(Theme.secondaryInk).multilineTextAlignment(.center)
                    .lineLimit(2).minimumScaleFactor(0.8)
            }
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 58)
            .background(RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous).fill(Color.primary.opacity(active ? 0.12 : 0.05)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func sectionLabel(_ title: LocalizedStringKey) -> some View {
        Text(title)
            .appFont(.subheadline)
            .foregroundStyle(Theme.tertiaryInk)
            .padding(.horizontal, 20)
            .padding(.top, 8).padding(.bottom, 6)
            .accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder private func entryButton(_ e: PinnedEntry) -> some View {
        switch e {
        case .note(let p):
            let active = selection == .notes && notes.visiblePath.map { NotePaths.key($0) == NotePaths.key(p) } == true
            recentButton(title: NotePaths.baseName(p), icon: "doc.text", active: active, running: false, unread: false) { openNote(p) }
        case .conversation(let c):
            let active = selection == .chats && store.visibleConversationID == c.id
            recentButton(title: c.title.isEmpty ? String(localized: "新对话") : c.title, icon: "bubble.left", active: active,
                         running: runner.isBusy(in: c.id), unread: watch.unread.contains(c.id)) {
                navigate(.chats)
                store.openConversationID = c.id
            }
        }
    }

    /// 「新建」菜单：对话、页面、表格、待办或日程（助理判断是哪种）
    private var newMenu: some View {
        Menu {
            Button { showNewTask = true } label: { Label("新建待办或日程", systemImage: "checklist") }
            Button { newPage = true } label: { Label("新建页面", systemImage: "doc.badge.plus") }
            Button { newTable = true } label: { Label("新建表格", systemImage: "tablecells") }
            Button {
                navigate(.chats)
                store.openConversationID = UUID()
            } label: { Label("新对话", systemImage: "square.and.pencil") }
        } label: {
            // 「新建」单独一个键：英文是 New（别处的「新建」按钮是 Create）
            Label(String(localized: "新建（菜单）", defaultValue: "新建"), systemImage: "plus")
                .appFont(.body, weight: .medium)
                .padding(.horizontal, 22).frame(height: 52)
                .foregroundStyle(Theme.canvas)
                .background(Capsule().fill(Theme.ink))
        }
        .menuOrder(.fixed)
    }

    private func openDaily() {
        do {
            let r = try notes.openDaily(NoteTemplates.settings(store.settings))
            if let c = r.cursor { notes.pendingCursor[r.path] = c }
            openNote(r.path)
        } catch {
            errorText = error.localizedDescription
        }
    }

    // 最下面：左边设置，右边「新建」（对话、页面、日程）
    private var bottomBar: some View {
        HStack {
            Button { navigate(.settings) } label: {
                Image(systemName: "gearshape")
                    .appFont(.title3)
                    .foregroundStyle(Theme.ink)
                    .frame(width: 52, height: 52)
                    .background(Circle().fill(.regularMaterial))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("设置")
            SidebarVersions().padding(.leading, 6)
            Spacer(minLength: 8)
            newMenu
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 8)
        // 按钮上方一小段渐隐；按钮这一条连同底部安全区是实底，列表不会从按钮下面漏出来
        .background(alignment: .top) {
            LinearGradient(colors: [Theme.canvas.opacity(0), Theme.canvas], startPoint: .top, endPoint: .bottom)
                .frame(height: 44)
                .offset(y: -44)
                .allowsHitTesting(false)
        }
        .background(Theme.canvas.ignoresSafeArea(edges: .bottom))
    }

    private func recentButton(title: String, icon: String, active: Bool, running: Bool, unread: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                Image(systemName: icon)
                    .appFont(.title3)
                    .frame(width: 28)
                    .foregroundStyle(Theme.secondaryInk)
                // 列表行用正文字号（系统标准 17，和「设置」「邮件」的列表一样）
                Text(title)
                    .appFont(.body)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
                if running {
                    ProgressView().controlSize(.small).accessibilityLabel("正在运行")
                } else if unread {
                    Circle().fill(Color.accentColor).frame(width: 8, height: 8).accessibilityLabel("有新回复")
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 12)
            .background(RoundedRectangle(cornerRadius: Theme.Radius.xxl, style: .continuous).fill(active ? Color.primary.opacity(0.1) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func openNote(_ path: String) {
        navigate(.notes)
        notes.openPath = path
    }
}
