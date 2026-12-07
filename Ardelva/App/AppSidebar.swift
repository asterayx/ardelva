import SwiftUI

// iPad / 宽窗口（水平尺寸类为 regular，且不是手机）：和网页一样用左侧栏代替标签栏（见 server/web/ui/Sidebar.tsx）。
// 上面是主要去处：「助理」「知识库」旁边有折叠箭头，展开后在下面列出最近的对话 / 知识库文件树；点名字照常进那个页面，
// 双击名字或点箭头展开 / 收起（一次只展开一组），展开状态记在本机。再下面是「最近打开」的笔记（可收起），最下面是记忆、工具和设置。
// 手机上用左上角的菜单按钮滑出同一个侧栏（见 PhoneMenuRoot）。store.selectedTab 照常是「当前在哪」：推送、链接、完成提示改它时侧栏跟着切换，侧栏切换时也写回它。
// 标题一律单行、末尾省略，右边的按钮不会被长标题挤走。

/// 侧栏里的去处（详情栏显示哪个页面）
enum SidebarItem: String, Hashable {
    case chats, notes, plan, translate, memory, tasks, stats, tools, settings

    /// 对应的标签页（「更多」里的几项都算 .more）
    var tab: AppTab {
        switch self {
        case .chats: return .chats
        case .notes: return .notes
        case .plan: return .plan
        case .translate: return .translate
        case .memory, .tasks, .stats, .tools, .settings: return .more
        }
    }

    init(tab: AppTab) {
        switch tab {
        case .chats: self = .chats
        case .notes: self = .notes
        case .plan: self = .plan
        case .translate: self = .translate
        case .more: self = .settings
        }
    }
}

/// 「助理」「知识库」下面展开哪一组（手风琴：一次只展开一组）
enum SidebarSection: String {
    case conv, notes, closed
}

// MARK: - 分栏

struct SidebarRootView: View {
    @Environment(AppStore.self) private var store
    @State private var selection: SidebarItem
    @State private var columns: NavigationSplitViewVisibility = .all

    init(initial: AppTab) {
        _selection = State(initialValue: SidebarItem(tab: initial))
    }

    var body: some View {
        NavigationSplitView(columnVisibility: $columns) {
            AppSidebar(selection: selection, navigate: navigate)
                .navigationSplitViewColumnWidth(min: 220, ideal: 280, max: 420)
        } detail: {
            SidebarDetail(item: selection)
                .id(selection)
        }
        .navigationSplitViewStyle(.balanced)
        // 推送、链接、完成提示等改了 selectedTab：侧栏跟着切换（「更多」里的几项之间切换不受影响）
        .onChange(of: store.selectedTab) { _, tab in
            if selection.tab != tab { selection = SidebarItem(tab: tab) }
        }
    }

    private func navigate(_ item: SidebarItem) {
        selection = item
        if store.selectedTab != item.tab { store.selectedTab = item.tab }
    }
}

/// 详情栏：各个页面自己带导航栈（和标签页里的一样）
struct SidebarDetail: View {
    let item: SidebarItem

    var body: some View {
        switch item {
        case .chats: ConversationsView()
        case .notes: NotesHomeView()
        case .plan: PlanView()
        case .translate: NavigationStack { TranslateView().mainMenuButton() }
        case .memory: NavigationStack { MemoryView().mainMenuButton() }
        case .tasks: NavigationStack { ScheduledTasksView().mainMenuButton() }
        case .stats: NavigationStack { RunStatsView().mainMenuButton() }
        case .tools: NavigationStack { ToolsView().mainMenuButton() }
        case .settings: NavigationStack { SettingsView().mainMenuButton() }
        }
    }
}

// MARK: - 侧栏

struct AppSidebar: View {
    let selection: SidebarItem
    let navigate: (SidebarItem) -> Void
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(CloudSession.self) private var cloud
    @Environment(NotesStore.self) private var notes
    @AppStorage("sidebar.expanded") private var expanded: SidebarSection = .conv
    @AppStorage("sidebar.recentOpen") private var recentOpen = true
    @AppStorage(SidebarNoteTree.openFoldersKey) private var openFolders = ""
    @State private var newPage = false
    @State private var errorText: String?

    /// 文件树里高亮的笔记：只在知识库页面时高亮
    private var activeNote: String? { selection == .notes ? notes.visiblePath : nil }

    var body: some View {
        List {
            Section {
                chatsRow
                if expanded == .conv {
                    SidebarConversations(activeID: selection == .chats ? store.visibleConversationID : nil,
                                         open: openConversation, showAll: showAllConversations)
                }
                notesRow
                if expanded == .notes {
                    SidebarNoteTree(activePath: activeNote, open: openNote)
                }
                SidebarNavRow(String(localized: "计划"), icon: "calendar.badge.checkmark", active: selection == .plan,
                              action: { navigate(.plan) })
                SidebarNavRow(String(localized: "翻译"), icon: "character.bubble", active: selection == .translate,
                              action: { navigate(.translate) })
            }
            SidebarRecentSection(isExpanded: $recentOpen, activePath: activeNote, open: openNote)
            Section {
                SidebarNavRow(String(localized: "记忆"), icon: "brain.head.profile", active: selection == .memory,
                              action: { navigate(.memory) })
                if cloud.isActive {
                    SidebarNavRow(String(localized: "定时任务"), icon: "alarm", active: selection == .tasks,
                                  action: { navigate(.tasks) })
                    SidebarNavRow(String(localized: "运行统计"), icon: "chart.bar", active: selection == .stats,
                                  action: { navigate(.stats) })
                }
                SidebarNavRow(String(localized: "工具"), icon: "wrench.and.screwdriver", active: selection == .tools,
                              action: { navigate(.tools) })
                SidebarNavRow(String(localized: "设置"), icon: "gearshape", active: selection == .settings,
                              action: { navigate(.settings) })
            }
        }
        .listStyle(.sidebar)
        .navigationTitle("Ardelva")
        .sheet(isPresented: $newPage) {
            NewPageSheet(parent: nil, initialFolder: "", onDaily: openDaily) { p in openNote(p) }
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
        // 打开了一篇笔记（侧栏、链接、推送、别的页面）：文件树展开到它所在的文件夹
        .onChange(of: notes.visiblePath, initial: true) { _, p in reveal(p) }
    }

    // MARK: 两组的标题行

    private var chatsRow: some View {
        let running = runner.busyConversationIDs.count
        return SidebarNavRow(String(localized: "助理"), icon: "bubble.left.and.bubble.right", active: selection == .chats,
                             badge: running, onDoubleTap: { toggle(.conv) }, action: { navigate(.chats) }) {
            SidebarIconButton(icon: "square.and.pencil", label: String(localized: "新对话"), action: newConversation)
            SidebarChevron(open: expanded == .conv) { toggle(.conv) }
        }
    }

    private var notesRow: some View {
        SidebarNavRow(String(localized: "知识库"), icon: "note.text", active: selection == .notes,
                      onDoubleTap: { toggle(.notes) }, action: openNotesRoot) {
            SidebarIconButton(icon: "plus", label: String(localized: "新建页面"), action: { newPage = true })
            SidebarChevron(open: expanded == .notes) { toggle(.notes) }
        }
    }

    // MARK: 动作

    /// 展开一组时收起另一组
    private func toggle(_ s: SidebarSection) {
        withAnimation(.snappy) { expanded = expanded == s ? .closed : s }
    }

    private func newConversation() {
        navigate(.chats)
        store.openConversationID = UUID()
    }

    private func openConversation(_ id: UUID) {
        navigate(.chats)
        store.openConversationID = id
    }

    private func showAllConversations() {
        navigate(.chats)
        store.showConversationList = true
    }

    private func openNotesRoot() {
        navigate(.notes)
        notes.showRoot = true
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

    private func reveal(_ path: String?) {
        guard let path else { return }
        var open = SidebarNoteTree.decode(openFolders)
        var dir = NotePaths.parent(path)
        var changed = false
        while !dir.isEmpty {
            if open.insert(NotePaths.key(dir)).inserted { changed = true }
            dir = NotePaths.parent(dir)
        }
        if changed { openFolders = SidebarNoteTree.encode(open) }
    }
}

// MARK: - 行

/// 选中行的底色
struct SidebarHighlight: View {
    var active: Bool

    var body: some View {
        RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(active ? Color.primary.opacity(0.1) : Color.clear)
            .padding(.horizontal, 8)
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
        .listRowBackground(SidebarHighlight(active: active))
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
            Circle().fill(Color.green).frame(width: 6, height: 6)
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
                .font(.subheadline)
                .foregroundStyle(Theme.secondaryInk)
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(label)
    }
}

/// 折叠箭头
struct SidebarChevron: View {
    let open: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.tertiaryInk)
                .rotationEffect(.degrees(open ? 90 : 0))
                .frame(width: 24, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(open ? String(localized: "收起") : String(localized: "展开"))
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
        let recent = store.conversations.sorted { $0.updatedAt > $1.updatedAt }.prefix(Self.limit)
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
                .padding(.leading, 32)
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
    let action: () -> Void

    private var title: String { conversation.title.isEmpty ? String(localized: "新对话") : conversation.title }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                indicator.frame(width: 14, height: 14)
                Text(title)
                    .appFont(.subheadline, weight: active ? FontWeight.medium : nil)
                    .foregroundStyle(active ? Theme.ink : Theme.secondaryInk)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if conversation.startedInNote, let s = conversation.subject {
                    Image(systemName: "doc.text")
                        .font(.caption)
                        .foregroundStyle(Theme.tertiaryInk)
                        .fixedSize()
                        .accessibilityLabel(NotePaths.baseName(s.path))
                }
            }
            .padding(.leading, 18)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(SidebarHighlight(active: active))
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    @ViewBuilder private var indicator: some View {
        if running {
            ProgressView().controlSize(.mini).accessibilityLabel("正在运行")
        } else if unread {
            Circle().fill(Color.accentColor).frame(width: 7, height: 7).accessibilityLabel("有新回复")
        } else {
            Color.clear
        }
    }
}

// MARK: - 知识库下面：文件树

/// 知识库的文件树（文件夹和笔记），上面一个按名字筛选的输入框；筛选时只留名字匹配的和它们所在的文件夹（全部展开）
struct SidebarNoteTree: View {
    var activePath: String?
    let open: (String) -> Void
    @Environment(NotesStore.self) private var notes
    @State private var query = ""
    /// 展开的文件夹（NotePaths.key，换行分隔）
    @AppStorage(Self.openFoldersKey) private var openFolders = ""

    static let openFoldersKey = "sidebar.openFolders"
    static func decode(_ raw: String) -> Set<String> { Set(raw.split(separator: "\n").map(String.init)) }
    static func encode(_ set: Set<String>) -> String { set.sorted().joined(separator: "\n") }

    fileprivate struct Row: Identifiable {
        let item: NotesStore.Item
        let depth: Int
        let isOpen: Bool
        var id: String { item.path }
    }

    private var rows: [Row] {
        let visible = notes.items.filter { $0.isDir || $0.isMarkdown }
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
        let opened = Self.decode(openFolders)
        var out: [Row] = []
        func walk(_ folder: String, _ depth: Int) {
            let kids = (byParent[folder] ?? []).sorted { a, b in
                a.isDir != b.isDir ? a.isDir : a.name.localizedStandardCompare(b.name) == .orderedAscending
            }
            for it in kids {
                if let keep, !keep.contains(it.path) { continue }
                let isOpen = it.isDir && (keep != nil || opened.contains(NotePaths.key(it.path)))
                out.append(Row(item: it, depth: depth, isOpen: isOpen))
                if isOpen { walk(it.path, depth + 1) }
            }
        }
        walk("", 0)
        return out
    }

    var body: some View {
        SidebarFilterField(text: $query)
        let list = rows
        if list.isEmpty {
            Text(query.isEmpty ? String(localized: "还没有笔记") : String(localized: "没有找到"))
                .appFont(.footnote)
                .foregroundStyle(Theme.tertiaryInk)
                .padding(.leading, 32)
                .listRowBackground(Color.clear)
        }
        ForEach(list) { r in
            SidebarTreeRow(item: r.item, depth: r.depth, isOpen: r.isOpen,
                           active: !r.item.isDir && activePath.map { NotePaths.key($0) == NotePaths.key(r.item.path) } == true) {
                if r.item.isDir { toggle(r.item.path) } else { open(r.item.path) }
            }
        }
    }

    private func toggle(_ path: String) {
        guard query.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        var s = Self.decode(openFolders)
        let k = NotePaths.key(path)
        if s.contains(k) { s.remove(k) } else { s.insert(k) }
        openFolders = Self.encode(s)
    }
}

private struct SidebarFilterField: View {
    @Binding var text: String

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(Theme.tertiaryInk)
            TextField(String(localized: "按名字筛选"), text: $text)
                .appFont(.subheadline)
                .textFieldStyle(.plain)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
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
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(Theme.hairline, lineWidth: 0.5))
        .padding(.leading, 18)
        .listRowBackground(Color.clear)
    }
}

/// 文件树的一行：文件夹点了展开 / 收起，笔记点了打开
private struct SidebarTreeRow: View {
    let item: NotesStore.Item
    let depth: Int
    let isOpen: Bool
    let active: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Group {
                    if item.isDir {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.tertiaryInk)
                            .rotationEffect(.degrees(isOpen ? 90 : 0))
                    } else {
                        Color.clear
                    }
                }
                .frame(width: 10, height: 10)
                Image(systemName: item.isDir ? "folder" : "doc.text")
                    .font(.subheadline)
                    .foregroundStyle(Theme.tertiaryInk)
                    .frame(width: 18)
                Text(item.displayName)
                    .appFont(.subheadline, weight: active ? FontWeight.medium : nil)
                    .foregroundStyle(active ? Theme.ink : Theme.secondaryInk)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                // 这一页上有待确认的记忆建议
                if item.isMarkdown, NoteSuggestionStore.shared.count(forPath: item.path) > 0 {
                    Circle().fill(Color.accentColor).frame(width: 6, height: 6)
                        .accessibilityLabel(Text("有记忆建议"))
                }
            }
            .padding(.leading, 14 + CGFloat(depth) * 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(SidebarHighlight(active: active))
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityValue(item.isDir ? (isOpen ? String(localized: "已展开") : String(localized: "已收起")) : "")
    }
}

// MARK: - 最近打开

/// 最近打开的笔记（NotesStore.recent：云端模式合并了服务器的「最近打开」），可收起
private struct SidebarRecentSection: View {
    @Binding var isExpanded: Bool
    var activePath: String?
    let open: (String) -> Void
    @Environment(NotesStore.self) private var notes

    static let limit = 10

    private var paths: [String] {
        Array(notes.recent.lazy.filter { NotePaths.isMarkdown($0) && notes.exists($0) }.prefix(Self.limit))
    }

    var body: some View {
        Section(isExpanded: $isExpanded) {
            let list = paths
            if list.isEmpty {
                Text("打开过的笔记会列在这里")
                    .appFont(.footnote)
                    .foregroundStyle(Theme.tertiaryInk)
                    .listRowBackground(Color.clear)
            }
            ForEach(list, id: \.self) { p in
                let active = activePath.map { NotePaths.key($0) == NotePaths.key(p) } == true
                Button { open(p) } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "doc.text")
                            .font(.subheadline)
                            .foregroundStyle(Theme.tertiaryInk)
                            .frame(width: 22)
                        Text(NotePaths.baseName(p))
                            .appFont(.subheadline, weight: active ? FontWeight.medium : nil)
                            .foregroundStyle(active ? Theme.ink : Theme.secondaryInk)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .listRowBackground(SidebarHighlight(active: active))
                .accessibilityHint(p)
            }
        } header: {
            Text("最近打开")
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

private struct MainMenuButton: ViewModifier {
    let enabled: Bool
    @Environment(\.mainMenu) private var menu

    func body(content: Content) -> some View {
        if enabled, let menu {
            content.toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { menu.open() } label: { Image(systemName: "line.3.horizontal") }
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
    func mainMenuButton(_ enabled: Bool = true) -> some View { modifier(MainMenuButton(enabled: enabled)) }
}

struct PhoneMenuRoot: View {
    @Environment(AppStore.self) private var store
    @State private var selection: SidebarItem
    @State private var open = false
    @GestureState private var drag: CGFloat = 0

    init(initial: AppTab) {
        _selection = State(initialValue: SidebarItem(tab: initial))
    }

    var body: some View {
        GeometryReader { geo in
            let width = min(320, geo.size.width * 0.85)
            // 拖动关闭：只允许往左拖
            let shift = open ? min(0, drag) : -width
            let progress = max(0, min(1, (width + shift) / width))
            ZStack(alignment: .leading) {
                SidebarDetail(item: selection)
                    .id(selection)
                    .environment(\.mainMenu, MainMenuAction { withAnimation(.snappy) { open = true } })
                    .accessibilityHidden(open)

                Color.black.opacity(0.35 * progress)
                    .ignoresSafeArea()
                    .allowsHitTesting(open)
                    .onTapGesture { close() }

                // 一直挂着（只是移到屏幕外），侧栏里的弹窗、展开状态不会丢
                NavigationStack {
                    AppSidebar(selection: selection, navigate: navigate)
                }
                .frame(width: width)
                .background(Color(.systemBackground))
                .shadow(color: .black.opacity(0.15 * progress), radius: 12)
                .offset(x: shift)
                .accessibilityHidden(!open)
                .gesture(
                    DragGesture(minimumDistance: 12)
                        .updating($drag) { v, s, _ in s = v.translation.width }
                        .onEnded { v in if v.translation.width < -width / 3 || v.predictedEndTranslation.width < -width / 2 { close() } }
                )
            }
            .animation(.snappy, value: drag == 0)
        }
        // 推送、链接、完成提示等改了 selectedTab：跟着切换
        .onChange(of: store.selectedTab) { _, tab in
            if selection.tab != tab { selection = SidebarItem(tab: tab) }
        }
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
