import QuickLook
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

// 笔记标签页：按文件夹浏览、搜索、新建；打开笔记进入实时预览编辑器，底部看反向链接。

/// 笔记右侧的助理栏（Mac、iPad 宽屏）：放在导航栈外面的 inspector 里，从窗口顶部到底部是完整的一栏，
/// 顶部标题栏在分隔线处分开（笔记的按钮留在左边）。笔记页打开助理时把面板交给它（owner 是那个笔记页），关掉时收回；
/// 用户在 inspector 上关掉（拖窄、系统手势）时调用笔记页给的 close，让笔记页的状态也跟着清掉
@Observable final class NoteSidePanel {
    private(set) var owner: UUID?
    private(set) var content: AnyView?
    @ObservationIgnored private var close: (() -> Void)?

    func show(owner: UUID, _ view: AnyView, close: @escaping () -> Void) {
        self.owner = owner
        content = view
        self.close = close
    }

    /// 只收回自己交出去的（别的笔记页的不动）
    func hide(owner: UUID) {
        guard self.owner == owner else { return }
        self.owner = nil
        content = nil
        close = nil
    }

    /// inspector 被关掉
    func dismiss() {
        let c = close
        owner = nil
        content = nil
        close = nil
        c?()
    }
}

/// 给一个装着笔记页的导航栈加上右侧助理栏（宽屏）。窄屏不用：助理照旧从底部弹出
struct NoteSidePanelHost: ViewModifier {
    @State private var side = NoteSidePanel()
    @Environment(\.horizontalSizeClass) private var hsize

    func body(content: Content) -> some View {
        content
            .inspector(isPresented: Binding(get: { hsize == .regular && side.content != nil },
                                            set: { if !$0 { side.dismiss() } })) {
                Group {
                    if let v = side.content { v } else { Color.clear }
                }
                .inspectorColumnWidth(min: 320, ideal: 380, max: 520)
            }
            .environment(side)
    }
}

enum NotesRoute: Hashable {
    case network(String, String)
    case folder(String)
    case note(String)
    /// 标签浏览：nil 为全部标签，否则是这个标签下的笔记
    case tags(String?)
    /// 全部待办
    case todos
    /// 日程（会议记笔记）
    case agenda
    /// 表格页（/tables 或 /tables/<id>）
    case tables(String)
    /// 模板管理
    case templates
    /// 技能管理
    case skills
}

/// 知识库导航栈里的各个页面（知识库和计划页共用）
struct NotesRouteView: View {
    let route: NotesRoute
    @Binding var path: [NotesRoute]

    var body: some View {
        switch route {
        case .network(let location, let title): WebScreenView(path: location, title: title)
        case .folder(let f): NotesFolderView(folder: f, path: $path)
        // 按路径区分：链接把栈从 [A] 换成 [B] 时导航栈会沿用同一位置的页面，不加 id 的话还显示着 A
        case .note(let p): NoteDetailView(path: p, nav: $path).id(p)
        case .tags(let t): TagsView(tag: t, path: $path)
        case .todos:
            VStack(spacing: 0) {
                TaskQuickAdd.bar()
                TodosView(path: $path)
            }
        case .agenda: MeetingAgendaView(path: $path)
        case .tables(let start):
            TablesView(start: start, onLeave: { path.removeAll() }).navigationTitle(String(localized: "表格")).navigationBarTitleDisplayMode(.inline)
        case .templates: TemplatesManagerView(open: { path.append(.note($0)) })
        case .skills: SkillsSettingsView().navigationTitle(String(localized: "技能"))
        }
    }
}

struct NotesHomeView: View {
    @Environment(LibraryWorkspace.self) private var workspace: LibraryWorkspace?
    @Environment(NotesStore.self) private var notes
    @Environment(\.horizontalSizeClass) private var hsize
    @State private var path: [NotesRoute] = []
    /// 宽屏（iPad、Mac，左边有侧栏）从侧栏、链接打开的笔记直接换掉导航栈最底下这一页：不经过文件夹列表、
    /// 没有推入动画（Mac 上把 [A] 换成 [B] 导航栈有时不跳，先退回再进又会闪一下列表）。返回靠侧栏
    @State private var root: String?
    /// 这一页正露在外面（手机上切到别的底部图标时还留着，但不算）
    @State private var visible = false

    var body: some View {
        NavigationStack(path: $path) {
            rootView
                .navigationDestination(for: NotesRoute.self) { NotesRouteView(route: $0, path: $path) }
        }
        .modifier(NoteSidePanelHost())
        .onChange(of: workspace?.request, initial: true) {
            guard let workspace, let place = workspace.request else { return }
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction) {
                root = nil
                path = []
                workspace.current = place
                workspace.request = nil
            }
        }
        .onChange(of: notes.openPath, initial: true) {
            guard let p = notes.openPath else { return }
            notes.openPath = nil
            workspace?.current = .root
            // 上一个附件的系统预览还开着：先关掉，不然盖住要打开的这一篇
            notes.previewRequest = nil
            notes.closePreviews &+= 1
            // 链接到 PDF / PPT（对话里的引用、ardelva://note?path=）：打开文档那一屏
            if NotePaths.isDocument(p) {
                path = [.network(NotePaths.documentScreen(p), NotePaths.fileName(p))]
                return
            }
            // 别的附件（用 Ardelva 打开、分享过来的 txt、图片、压缩包…）：打开它所在的文件夹，由文件夹页面弹出系统预览
            //（和在列表里点附件同一条路。从这里直接弹，预览上的按钮点不动，Mac 上导航还会停在半路）
            if !NotePaths.isMarkdown(p), notes.exists(p) {
                let dir = (p as NSString).deletingLastPathComponent
                var t = Transaction()
                t.disablesAnimations = true
                withTransaction(t) {
                    root = nil
                    if let workspace {
                        // 宽屏（iPad、Mac）：右边直接换成这个文件夹，不往导航栈里推
                        workspace.current = .personalFolder(dir)
                        path = []
                    } else {
                        path = dir.isEmpty ? [] : [.folder(dir)]
                    }
                }
                notes.previewRequest = p
                return
            }
            if hsize == .regular {
                var t = Transaction()
                t.disablesAnimations = true
                withTransaction(t) { root = p; path = [] }
            } else if path.last != .note(p) || notes.pendingJump[p] != nil {
                // 正停在这一篇（从别的页面切回来）：保持原样，返回还能回到上一篇。
                // 这一页还没露面（刚启动、从别的页面过来）：直接就是这篇笔记，不先画一遍列表再滑进来
                var t = Transaction()
                t.disablesAnimations = !visible
                withTransaction(t) { path = [.note(p)] }
            }
        }
        // iPad 侧栏点「知识库」：回到最外层
        .onChange(of: notes.showRoot, initial: true) {
            if notes.showRoot { workspace?.current = .root; root = nil; path = []; notes.showRoot = false }
        }
        // 笔记变了：重排待办的到期提醒（没打开提醒时什么都不做）；最底下那篇被删了、移走了就回到文件夹列表
        .onChange(of: notes.items) {
            rescheduleReminders()
            // 改名、移动了：跟到新位置；真的删掉了才回到列表
            if let r = root, !notes.exists(r) { root = notes.currentPath(r) }
        }
        .onDisappear { visible = false }
        .onAppear {
            visible = true
            rescheduleReminders()
            // 切到别的页面期间没了的笔记（没写字的空笔记离开时自动删掉）：回来时不再停在上面
            if path.contains(where: gone) { path.removeAll(where: gone) }
        }
        // 上次没传完的会议录音接着传
        .task { MeetingUploader.shared.kick() }
    }

    private func gone(_ r: NotesRoute) -> Bool {
        if case .note(let p) = r { return !notes.exists(p) && notes.currentPath(p) == nil }
        return false
    }

    @ViewBuilder private var rootView: some View {
        if let root {
            // 不用 .id(root) 重建：同一个笔记页、同一个编辑器原地换内容，不闪
            NoteDetailView(path: root, nav: $path, switchTo: root)
        } else {
            switch workspace?.current ?? .root {
            case .root: NotesFolderView(folder: "", path: $path)
            case .personal(let folder): NotesFolderView(folder: folder, path: $path).id(folder)
            case .room(let id, let folder): LibraryRoomPane(id: id, folder: folder).id([id, folder])
            case .network(let location, let title):
                WebScreenView(path: location, title: title)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            OpenLibraryWindow(document: .network(path: location, title: title))
                        }
                    }
            }
        }
    }

    @Environment(AppStore.self) private var store
    private func rescheduleReminders() {
        guard UserDefaults.standard.bool(forKey: TodoReminders.enabledKey) else { return }
        TodoReminders.reschedule(notes.allTasks(excluding: NoteTemplates.settings(store.settings).templateFolder))
    }
}

struct NotesFolderView: View {
    @Environment(LibraryWorkspace.self) private var workspace: LibraryWorkspace?
    let folder: String
    @Binding var path: [NotesRoute]
    @Environment(NotesStore.self) private var notes
    @Environment(CloudSession.self) private var cloud
    @State private var query = ""
    /// 上一次查到的结果和它对应的搜索词（见 searchResults）
    @State private var searchHits: [NotesStore.SearchHit] = []
    @State private var searchedQuery = ""
    @State private var prompt: NamePrompt?
    @State private var errorText: String?
    @State private var pickingDocs = false
    @State private var importStatus: String?
    @State private var confirmDelete: NotesStore.Item?
    /// 用系统预览打开的本机文件（恢复的草稿、附件）
    @State private var previewFile: URL?
    @State private var removeRecovery: URL?
    @State private var showQuickOpen = false
    @State private var pickTemplate = false
    @State private var showSettings = false
    @State private var showTrash = false
    /// 点了网页 / SVG 附件：全屏打开
    @State private var webPage: NoteDetailView.WebPage?
    /// 附件的反向链接：哪些页面引用了它
    @State private var backlinksOf: String?
    /// 选图标的文件夹
    @State private var folderIconFor: String?
    @Environment(AppStore.self) private var store
    private var sideTab: String { notes.library.tab }
    @Environment(\.scenePhase) private var phase
    @State private var mobileCatalog = LibraryCatalog()
    private var catalog: LibraryCatalog { workspace?.catalog ?? mobileCatalog }
    private var selectedOrg: String? {
        guard folder.isEmpty else { return nil }
        return catalog.selected(notes.library)?.id
    }
    struct NamePrompt: Identifiable {
        enum Kind { case note(template: String?), folder, rename(NotesStore.Item) }
        let id = UUID()
        var kind: Kind
        var value = ""
    }

    private var libraryList: some View {
        List { Group {
            if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                searchResults
            } else {
                libraryNotices
                browsingRows
            }
        }.listRowBackground(Theme.canvas)
        }
        .listStyle(.plain).canvasBackground()
        .environment(\.compactLibraryPath, $path)
        .overlay {
            if workspace == nil && folder.isEmpty && notes.items.isEmpty && query.isEmpty && cloud.api == nil {
                ContentUnavailableView {
                    Label("还没有笔记", systemImage: "note.text")
                } description: {
                    Text("用 Markdown 记录想法，[[双链]] 连接笔记。")
                        .appFont(.subheadline)
                }
                .allowsHitTesting(false)
            }
        }
        .task(id: [cloud.api?.token, notes.library.organization]) {
            guard workspace == nil, folder.isEmpty else { return }
            await mobileCatalog.load(cloud.api, preferred: notes.library.organization)
        }
        .onChange(of: phase) { _, state in
            if workspace == nil && folder.isEmpty && state == .active {
                Task { await mobileCatalog.load(cloud.api, preferred: notes.library.organization) }
            }
        }
        .onChange(of: workspace?.request) { _, place in
            if place == .root { query = "" }
        }
        .phoneSearchable(text: $query, prompt: "搜索笔记")
        .navigationTitle(folder.isEmpty ? String(localized: "知识库") : NotePaths.fileName(folder))
        .mainMenuButton(title: String(localized: "知识库"), folder.isEmpty)
        .refreshable {
            if folder.isEmpty { await catalog.load(cloud.api, preferred: notes.library.organization) }
            await notes.sync()
            await NoteSuggestionStore.shared.refresh()
        }
        .toolbar {
            if notes.isSyncing && !folder.isEmpty {
                ToolbarSpinner()
            }
            // 同手机网页：资料首页右上角一键打开今日手帐（iPad、Mac 在侧栏里）
            if folder.isEmpty && UIDevice.current.userInterfaceIdiom == .phone {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: openDaily) { Image(systemName: "calendar") }
                        .accessibilityLabel("今日手帐")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("新建页面", systemImage: "doc.badge.plus") { pickTemplate = true }
                    Button("新建表格", systemImage: "tablecells") { path.append(.tables(TablesView.createPath)) }
                } label: { Image(systemName: "plus") }
                .menuOrder(.fixed)
                .accessibilityLabel("新建")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("新建文件夹", systemImage: "folder.badge.plus") { prompt = NamePrompt(kind: .folder) }
                    if notes.cloudAPI != nil {
                        Button("导入文档…", systemImage: "square.and.arrow.down") { pickingDocs = true }
                    }
                    Button("快速打开", systemImage: "doc.text.magnifyingglass") { showQuickOpen = true }
                        .keyboardShortcut("o", modifiers: .command)
                    Divider()
                    Button("回收站", systemImage: "trash") { showTrash = true }
                    Button("笔记设置", systemImage: "gearshape") { showSettings = true }
                } label: { Image(systemName: "ellipsis.circle") }
                .accessibilityLabel("更多")
            }
        }
    }

    private var libraryActions: some View {
        libraryList
        .fileImporter(isPresented: $pickingDocs, allowedContentTypes: Self.docTypes, allowsMultipleSelection: true) { r in
            guard case .success(let urls) = r, !urls.isEmpty else { return }
            importDocs(urls)
        }
        // 把文件拖到文档列表上：Markdown 直接存进个人知识库并打开，别的文档交给服务器转成笔记
        .fileDrop(String(localized: "松开后存入个人知识库")) { urls in
            let markdown = urls.filter(ExternalNotes.accepts)
            let others = urls.filter { !ExternalNotes.accepts($0) }
            if !others.isEmpty { importDocs(others) }
            ExternalNotes.open(markdown, notes: notes, cloud: cloud)
        }
        .overlay(alignment: .bottom) {
            if let msg = importStatus {
                Text(msg).appFont(.footnote).padding(.horizontal, 14).padding(.vertical, 10)
                    .background(.regularMaterial, in: Capsule()).padding(.bottom, 24)
                    .onTapGesture { importStatus = nil }
            }
        }
        .quickLookPreview($previewFile)
        // 用链接打开的附件在这个文件夹里：页面出来以后用系统预览打开（见 NotesHomeView 的 openPath）
        .task(id: notes.previewRequest) {
            guard let p = notes.previewRequest, (p as NSString).deletingLastPathComponent == folder else { return }
            // 刚推进来的页面等动画走完再弹（同时弹，预览上的按钮会点不动）
            try? await Task.sleep(for: .milliseconds(450))
            guard !Task.isCancelled, notes.previewRequest == p else { return }
            notes.previewRequest = nil
            previewFile = notes.url(p)
        }
        .onChange(of: notes.closePreviews) { previewFile = nil }
        .onChange(of: notes.library.session) { _, _ in previewFile = nil; removeRecovery = nil }
        .confirmationDialog("永久删除这份本机恢复稿？", isPresented: Binding(
            get: { removeRecovery != nil }, set: { if !$0 { removeRecovery = nil } }
        ), titleVisibility: .visible, presenting: removeRecovery) { file in
            Button("删除恢复稿", role: .destructive) { act { try notes.discardRecovery(file) } }
            Button("取消", role: .cancel) {}
        }
        .alert(promptTitle, isPresented: Binding(get: { prompt != nil }, set: { if !$0 { prompt = nil } })) {
            TextField("名字", text: Binding(get: { prompt?.value ?? "" }, set: { prompt?.value = $0 }))
            Button("取消", role: .cancel) { prompt = nil }
            Button("确定") { submitPrompt() }
        }
        .confirmationDialog("删除「\(confirmDelete?.displayName ?? "")」？", isPresented: Binding(get: { confirmDelete != nil }, set: { if !$0 { confirmDelete = nil } }), titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                if let it = confirmDelete { act { try notes.delete(it.path) } }
                confirmDelete = nil
            }
        } message: {
            Text(deleteMessage)
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
    }

    var body: some View {
        libraryActions
        .sheet(item: Binding(get: { backlinksOf.map { BacklinkTarget(path: $0) } }, set: { backlinksOf = $0?.path })) { t in
            BacklinksSheet(path: t.path) { p in backlinksOf = nil; path.append(.note(p)) }
                .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showQuickOpen) {
            QuickOpenSheet { p in showQuickOpen = false; path.append(.note(p)) }
        }
        .sheet(isPresented: $pickTemplate) {
            NewPageSheet(parent: nil, initialFolder: folder, onDaily: openDaily) { p in path.append(.note(p)) }
        }
        .sheet(isPresented: $showSettings) { NoteSettingsSheet() }
        .sheet(isPresented: $showTrash) { NoteTrashSheet(onOpen: { p in path.append(.note(p)) }) }
        .sheet(isPresented: Binding(get: { folderIconFor != nil }, set: { if !$0 { folderIconFor = nil } })) {
            if let dir = folderIconFor {
                NoteIconPicker(name: NotePaths.fileName(dir), current: notes.folderIcon(dir)) { v in
                    Task { do { try await notes.setFolderIcon(dir, v) } catch { errorText = error.localizedDescription } }
                }
            }
        }
        .fullScreenCover(item: $webPage) { p in WebPreviewScreen(html: p.html, title: p.title) }
        .task {
            guard folder.isEmpty else { return }
            // 后台扫描：笔记多时扫一遍要一两秒，放主线程上会卡住界面
            await notes.reloadInBackground()
            notes.scheduleSync()
            await NoteSuggestionStore.shared.refresh()
            await notes.seedTemplatesIfNeeded(NoteTemplates.settings(store.settings))
        }
    }

    @ViewBuilder private var searchResults: some View {
        // 搜索要读全库正文：停手 0.25 秒后查一次并记下结果，不在每次重画（每敲一个字好几次）时都读一遍
        let hits = selectedOrg == nil ? searchHits : []
        LibrarySearchMatches(query: query, org: selectedOrg) { path.append(.tables($0)) }.id(selectedOrg)
            .task(id: query) {
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled else { return }
                let hits = await notes.search(query)
                guard !Task.isCancelled else { return }
                searchHits = hits
                searchedQuery = query
            }
        if selectedOrg == nil && hits.isEmpty && searchedQuery == query { Text("个人笔记中没有匹配项").foregroundStyle(Theme.tertiaryInk) }
        ForEach(hits) { h in
            Button { open(h.path) } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(NotePaths.baseName(h.path)).appFont(.body, weight: .medium).foregroundStyle(Theme.ink).lineLimit(1)
                    Text(h.path).appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                    if !h.snippet.isEmpty { Text(h.snippet).appFont(.footnote).foregroundStyle(Theme.secondaryInk).lineLimit(2) }
                }
            }
            .contextMenu { OpenLibraryWindow(document: .personal(h.path)) }
        }
    }

    @ViewBuilder private var personalSyncNotice: some View {
        let count = notes.pendingSyncCount(organization: selectedOrg)
        if count != nil || notes.syncFailure != nil {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 6) {
                    if let count {
                        DisclosureGroup {
                            ForEach(notes.pendingChanges.values.sorted { $0.path < $1.path }, id: \.generation) { item in
                                Label(item.path, systemImage: item.deleted ? "trash" : "doc")
                                    .textSelection(.enabled)
                            }
                        } label: {
                            Label("本机待同步 \(count) 项", systemImage: "icloud.and.arrow.up")
                        }
                    }
                    if let failure = notes.syncFailure {
                        Label("笔记同步失败：\(failure)", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(Theme.warn).textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if notes.isSyncing {
                    ProgressView().controlSize(.small)
                } else {
                    Button("重试") { Task { await notes.sync() } }.buttonStyle(.borderless)
                }
            }
            .appFont(.footnote)
        }
    }

    @ViewBuilder private var libraryNotices: some View {
        if folder.isEmpty, let n = notes.pendingMassDelete {
            // 本机一下子少了很多文件：问清楚再从服务器上删除
            VStack(alignment: .leading, spacing: 8) {
                Label("本机少了 \(n) 个文件，暂时没有从服务器上删除", systemImage: "exclamationmark.triangle")
                    .appFont(.footnote).foregroundStyle(Theme.warn)
                HStack(spacing: 12) {
                    Button("重新下载") { notes.restoreMissing() }
                    Button("也从服务器删除", role: .destructive) { notes.confirmMassDelete() }
                }
                .appFont(.footnote)
                .buttonStyle(.bordered)
            }
        }
        if folder.isEmpty, cloud.api != nil, selectedOrg == nil {
            personalSyncNotice
        }
        if folder.isEmpty && !notes.blockedPaths.isEmpty {
            DisclosureGroup("未能同步的文件") {
                ForEach(notes.blockedPaths, id: \.self) { path in
                    Text(path).textSelection(.enabled)
                }
            }.appFont(.footnote)
        }
        if folder.isEmpty && !notes.recoveryFiles.isEmpty {
            DisclosureGroup("已删除文件的本机恢复稿") {
                ForEach(notes.recoveryFiles, id: \.self) { file in
                    HStack {
                        Button(file.lastPathComponent) { previewFile = file }
                        Spacer()
                        Menu {
                            Button("预览") { previewFile = file }
                            Button("另存为新文件") {
                                act {
                                    let saved = try notes.restoreRecovery(file)
                                    if file.pathExtension.lowercased() == "md" { open(saved) }
                                    else { importStatus = saved }
                                }
                            }
                            ShareLink(item: file)
                            Button("删除恢复稿", role: .destructive) { removeRecovery = file }
                        } label: { Image(systemName: "ellipsis.circle") }
                        .accessibilityLabel("更多")
                    }
                    .buttonStyle(.borderless)
                }
            }
            .appFont(.footnote)
        }
        // 和上面「笔记同步失败：…」是同一句话时（都是连不上服务器）只留上面那一条
        if folder.isEmpty, let e = notes.syncError, e != notes.syncFailure {
            // 冲突时点一下打开副本对照；右边的 × 关掉提示
            HStack(alignment: .top, spacing: 8) {
                Button {
                    if let p = notes.syncConflictPath, notes.exists(p) { open(p) }
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Label(e, systemImage: "exclamationmark.triangle").appFont(.footnote).foregroundStyle(Theme.danger)
                        if notes.syncConflictPath.map(notes.exists) == true {
                            Text("点这里打开副本，把需要的内容合并回原文后删掉副本").appFont(.caption).foregroundStyle(Theme.secondaryInk)
                        }
                    }
                }
                .buttonStyle(.plain)
                Spacer(minLength: 0)
                Button {
                    notes.syncError = nil
                    notes.syncConflictPath = nil
                } label: { Image(systemName: "xmark").appFont(.footnote).foregroundStyle(Theme.tertiaryInk) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("关闭提示")
            }
        }
        if folder.isEmpty, let info = notes.syncInfo {
            HStack(alignment: .top, spacing: 8) {
                Button {
                    if let f = info.folder { UIApplication.shared.open(f) }
                } label: {
                    Label(info.text, systemImage: "info.circle").appFont(.footnote).foregroundStyle(Theme.secondaryInk)
                }
                .buttonStyle(.plain)
                Spacer(minLength: 0)
                Button { notes.syncInfo = nil } label: { Image(systemName: "xmark").appFont(.footnote).foregroundStyle(Theme.tertiaryInk) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("关闭提示")
            }
        }
        recordingBanner
    }

    @ViewBuilder private var recordingBanner: some View {
        if folder.isEmpty, let id = MeetingRecorder.shared.meetingID {
            let recorder = MeetingRecorder.shared
            let title: String = recorder.state == .interrupted
                ? String(localized: "录音被打断了 · \(recorder.title)")
                : String(localized: "录音中 · \(recorder.title)")
            Button {
                if let notePath = MeetingStore.shared.meetings.first(where: { $0.id == id })?.notePath {
                    open(notePath)
                }
            } label: {
                Label(title, systemImage: "record.circle")
                    .appFont(.subheadline).foregroundStyle(Theme.danger)
            }
        }
    }

    @ViewBuilder private var browsingRows: some View {
        if let workspace {
            libraryContents(workspace)
        } else {
            if folder.isEmpty {
                VStack(spacing: 8) {
                    LibraryPicker(catalog: catalog) { path.append($0) }
                    LibraryTabPicker()
                }
                .listRowSeparator(.hidden)
            }
            if folder.isEmpty && selectedOrg == nil && sideTab == "files" {
                NewPageSuggestionsSection(onOpen: open)
            }
            if let selectedOrg {
                OrganizationFolders(catalog: catalog, org: selectedOrg)
            } else if folder.isEmpty && sideTab == "tags" {
                PersonalLibraryTags(open: open) { item in
                    row(item, depth: 1).contextMenu { itemMenu(item) }
                }
            } else if folder.isEmpty && sideTab == "tables" {
                LibraryTables { path.append(.tables($0)) }
            } else {
                ForEach(treeRows, id: \.item.id) { r in
                    let it = r.item
                    row(it, depth: r.depth)
                        .swipeActions {
                            Button(role: .destructive) { confirmDelete = it } label: { Label("删除", systemImage: "trash") }
                            Button { prompt = NamePrompt(kind: .rename(it), value: it.displayName) } label: { Label("重命名", systemImage: "pencil") }
                                .tint(.gray)
                        }
                        .contextMenu { itemMenu(it) }
                }
                if folder.isEmpty {
                    PersonalUnfiled(excludeReadme: true) { item in
                        row(item, depth: 1).contextMenu { itemMenu(item) }
                    }
                }
            }
        }
    }

    @ViewBuilder private func libraryContents(_ workspace: LibraryWorkspace) -> some View {
        if !folder.isEmpty {
            Button {
                workspace.request = workspace.current.parent(in: catalog.rooms)
            } label: {
                Label(String(localized: "个人知识库") + " / " + folder, systemImage: "chevron.left")
                    .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
                    .lineLimit(1).truncationMode(.middle)
            }
            .listRowSeparator(.hidden)
        }
        let awaitingMembership = folder.isEmpty && cloud.api != nil && catalog.awaitingMembership(for: notes.library)
        if awaitingMembership || selectedOrg != nil {
            if catalog.failed.contains("") {
                Button("重试") { Task { await catalog.load(cloud.api, preferred: notes.library.organization) } }
            } else if awaitingMembership || catalog.org != selectedOrg {
                ProgressView()
            } else if catalog.rooms.isEmpty {
                Text("暂无可访问的空间")
            } else {
                LibraryFileHeader(enterprise: true)
                LibraryRoomRows(rooms: LibraryRoom.children(of: nil, in: catalog.rooms))
            }
        } else if folder.isEmpty && sideTab == "tags" {
            PersonalLibraryTags(open: open) { item in
                row(item, depth: 0).contextMenu { itemMenu(item) }
            }
        } else if folder.isEmpty && sideTab == "tables" {
            LibraryTables { path.append(.tables($0)) }
        } else {
            if folder.isEmpty { NewPageSuggestionsSection(onOpen: open) }
            let special = notes.specialKeys(NoteTemplates.settings(store.settings))
            let items = notes.children(of: folder).filter { !notes.isSpecial($0.path, keys: special) }
            if items.isEmpty {
                Text("还没有笔记").foregroundStyle(Theme.secondaryInk)
            } else {
                let sort = workspace.fileSort
                let folders = sort.ordered(items.filter(\.isDir), modified: { $0.modified }, size: { _ in nil })
                let files = sort.ordered(items.filter { !$0.isDir && !$0.isReadme }, modified: { $0.modified }, size: { $0.size })
                LibraryFileHeader()
                ForEach(items.filter(\.isReadme) + folders + files) { item in
                    personalFileRow(item, workspace: workspace)
                }
            }
        }
    }

    private func personalFileRow(_ item: NotesStore.Item, workspace: LibraryWorkspace) -> some View {
        let symbol = item.isDir ? "folder.fill" : item.isMarkdown ? "doc.text" :
            WebPreview.isWebFile(item.path) ? "globe" : NotePaths.isImage(item.path) ? "photo" : "paperclip"
        return Button {
            if item.isDir { workspace.request = .personal(item.path) }
            else if item.isMarkdown { open(item.path) }
            else { openAttachment(item) }
        } label: {
            LibraryFileRow(name: item.displayName, symbol: symbol,
                           icon: item.isDir ? notes.folderIcon(item.path) : notes.icon(item),
                           modified: item.modified == .distantPast ? nil : item.modified,
                           size: item.isDir ? nil : item.size,
                           suggestion: item.isMarkdown && NoteSuggestionStore.shared.count(forPath: item.path) > 0)
        }
        .buttonStyle(.plain)
        .overlay(alignment: .trailing) {
            if !item.isDir && !item.isMarkdown { moreButton(item) }
        }
        .contextMenu {
            if item.isDir, notes.cloudAPI != nil {
                Button("图标…", systemImage: "face.smiling") { folderIconFor = item.path }
            }
            itemMenu(item)
        }
    }

    /// 一项的操作：长按菜单和附件行右边的「⋯」共用
    @ViewBuilder private func itemMenu(_ it: NotesStore.Item) -> some View {
        if it.isMarkdown { OpenLibraryWindow(document: .personal(it.path)) }
        Button("重命名", systemImage: "pencil") { prompt = NamePrompt(kind: .rename(it), value: it.displayName) }
        Menu("移动到", systemImage: "folder") {
            Button("笔记（最外层）") { move(it, to: "") }
            ForEach(notes.folders.filter { $0 != it.path && !$0.hasPrefix(it.path + "/") }, id: \.self) { f in
                Button(f) { move(it, to: f) }
            }
        }
        if !it.isDir { ShareLink(item: notes.url(it.path)) { Label("分享", systemImage: "square.and.arrow.up") } }
        if !it.isDir { Button("反向链接", systemImage: "link") { backlinksOf = it.path } }
        if it.isMarkdown, notes.cloudAPI != nil { PinButton(note: it.path) }
        Button(it.isDir || it.isMarkdown ? String(localized: "删除") : String(localized: "删除附件"), systemImage: "trash", role: .destructive) { confirmDelete = it }
    }

    /// 附件行右边的「⋯」（附件点了是预览，分享、删除、移动不放在这里就不好找）
    private func moreButton(_ it: NotesStore.Item) -> some View {
        Menu { itemMenu(it) } label: {
            Image(systemName: "ellipsis.circle").foregroundStyle(Theme.tertiaryInk).frame(width: 32, height: 32)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel("更多操作")
    }

    /// 文件夹树：打开的文件夹（按 NotePaths.key 记，和 iPad 侧栏的文件树共用，重新打开 App 也保持）


    /// 当前文件夹下的内容按树展开成一行一行：打开的文件夹下面接着列出它的内容
    private var treeRows: [(item: NotesStore.Item, depth: Int)] {
        let open = SidebarNoteTree.decode(notes.library.openFolders)
        var out: [(item: NotesStore.Item, depth: Int)] = []
        let special = folder.isEmpty ? notes.specialKeys(NoteTemplates.settings(store.settings)) : []
        func walk(_ dir: String, _ depth: Int) {
            for it in notes.children(of: dir) where !notes.isSpecial(it.path, keys: special) {
                if dir.isEmpty && !it.isDir && !it.isReadme { continue }
                out.append((it, depth))
                if it.isDir, open.contains(NotePaths.key(it.path)) { walk(it.path, depth + 1) }
            }
        }
        walk(folder, 0)
        return out
    }

    private func toggleFolder(_ dir: String) {
        var open = SidebarNoteTree.decode(notes.library.openFolders)
        let k = NotePaths.key(dir)
        if open.contains(k) { open.remove(k) } else { open.insert(k) }
        withAnimation(.snappy) { notes.library.openFolders = SidebarNoteTree.encode(open) }
    }

    /// 一行：文件夹点了展开 / 收起（打开和关着的图标不同），笔记点了直接打开；右边没有「>」
    @ViewBuilder private func row(_ it: NotesStore.Item, depth: Int) -> some View {
        let indent = CGFloat(depth) * 22
        if it.isDir {
            let isOpen = SidebarNoteTree.decode(notes.library.openFolders).contains(NotePaths.key(it.path))
            Button { toggleFolder(it.path) } label: {
                HStack(spacing: 12) {
                    // 打开的：翻开的样子、强调色、名字加粗；收起的：灰色（同网页）。自己设了图标的显示图标
                    Group {
                        if let ic = notes.folderIcon(it.path) {
                            NoteIconView(icon: ic, font: .body)
                        } else {
                            FolderIcon(open: isOpen, size: 20)
                        }
                    }
                    .frame(width: 26)
                    Text(it.name).appFont(.body, weight: isOpen ? FontWeight.semibold : nil).foregroundStyle(Theme.ink).lineLimit(1).truncationMode(.tail)
                    Image(systemName: "chevron.right")
                        .appFont(.caption, weight: .semibold)
                        .foregroundStyle(Theme.tertiaryInk)
                        .rotationEffect(.degrees(isOpen ? 90 : 0))
                    Spacer(minLength: 0)
                }
                .padding(.leading, indent)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu {
                if notes.cloudAPI != nil {
                    Button("图标…", systemImage: "face.smiling") { folderIconFor = it.path }
                }
            }
            .accessibilityValue(isOpen ? String(localized: "已展开") : String(localized: "已收起"))
        } else if it.isMarkdown {
            Button { open(it.path) } label: {
                // 和对话列表一样：标题右边是短日期，第二行是正文开头（空笔记只有标题一行）
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        if let icon = notes.icon(it) { NoteIconView(icon: icon, font: .body) }
                        Text(it.displayName).appFont(.body, weight: .medium).foregroundStyle(Theme.ink).lineLimit(1).truncationMode(.tail)
                        // 这一页上有待确认的记忆建议
                        if NoteSuggestionStore.shared.count(forPath: it.path) > 0 {
                            Circle().fill(Color.accentColor).frame(width: 7, height: 7)
                                .accessibilityLabel(Text("有记忆建议"))
                        }
                        Spacer(minLength: 8)
                        // 标题再长也不把日期挤掉
                        Text(it.modified.listShortText)
                            .appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                            .fixedSize().layoutPriority(1)
                    }
                    // 模板的正文是 {{yesterday}}、{{cursor}} 这些变量：不当摘要显示，标明是模板
                    if case let tf = NotePaths.key(NoteTemplates.settings(store.settings).templateFolder), !tf.isEmpty, NotePaths.key(it.path).hasPrefix(tf + "/") {
                        Text("模板").appFont(.subheadline).foregroundStyle(Theme.secondaryInk).lineLimit(1)
                    } else if let ex = notes.excerpt(it), !ex.isEmpty {
                        Text(ex).appFont(.subheadline).foregroundStyle(Theme.secondaryInk).lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, indent)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else if WebPreview.isWebFile(it.path) {
            // 网页 / SVG：在 App 里打开（脚本能运行），长按可以分享
            HStack {
                Button { openAttachment(it) } label: {
                    Label(it.name, systemImage: "globe").appFont(.body).foregroundStyle(Theme.secondaryInk)
                        .lineLimit(1).truncationMode(.tail)
                }
                .buttonStyle(.borderless)
                Spacer(minLength: 8)
                moreButton(it).fixedSize().layoutPriority(1)
            }
            .padding(.leading, indent)
        } else {
            // 其他附件（图片、PDF、Office、音频、视频…）：点了用系统预览，「⋯」里可以分享
            HStack {
                Button { openAttachment(it) } label: {
                    Label(it.name, systemImage: NotePaths.isImage(it.path) ? "photo" : "paperclip")
                        .appFont(.body).foregroundStyle(Theme.secondaryInk)
                        .lineLimit(1).truncationMode(.tail)
                }
                .buttonStyle(.borderless)
                Spacer(minLength: 8)
                moreButton(it).fixedSize().layoutPriority(1)
            }
            .padding(.leading, indent)
        }
    }

    private var deleteMessage: String {
        guard let it = confirmDelete else { return "" }
        var m = it.isDir ? String(localized: "文件夹里的全部内容都会删除。") : it.isMarkdown ? "" : String(localized: "引用它的笔记里会显示成找不到。")
        m += String(localized: "其他设备上也会删除。删掉的内容放进回收站，可以恢复。")
        return m
    }

    private var promptTitle: String {
        switch prompt?.kind {
        case .note: return String(localized: "新建笔记")
        case .folder: return String(localized: "新建文件夹")
        case .rename: return String(localized: "重命名")
        case nil: return ""
        }
    }

    private func open(_ p: String) { path.append(.note(p)) }

    private func openAttachment(_ item: NotesStore.Item) {
        if WebPreview.isWebFile(item.path) {
            if let page = WebPreview.page(forFile: notes.url(item.path)) {
                webPage = NoteDetailView.WebPage(html: page, title: item.name)
            }
        } else if NotePaths.isDocument(item.path) {
            path.append(.network(NotePaths.documentScreen(item.path), item.name))
        } else {
            previewFile = notes.url(item.path)
        }
    }

    private func openDaily() {
        act {
            let r = try notes.openDaily(NoteTemplates.settings(store.settings))
            if let c = r.cursor { notes.pendingCursor[r.path] = c }
            self.open(r.path)
        }
    }

    private func move(_ it: NotesStore.Item, to dir: String) {
        act { try notes.move(it.path, to: NotePaths.join(dir, it.name)) }
    }

    private static let docTypes: [UTType] = [.data]

    /// 导入文档：一个个复制出来上传，服务器转成笔记；做完提示导入了多少
    private func importDocs(_ urls: [URL]) {
        let picked = urls.compactMap { u in MeetingBar.copyPicked(u).map { (tmp: $0, name: u.lastPathComponent) } }
        guard !picked.isEmpty else { errorText = String(localized: "读不了这个文件"); return }
        Task {
            var notesCount = 0, filesCount = 0, skipped = 0
            var failures: [String] = []
            var single: String?
            for (i, f) in picked.enumerated() {
                importStatus = picked.count > 1 ? String(localized: "正在导入 \(i + 1)/\(picked.count)：\(f.name)") : String(localized: "正在导入「\(f.name)」…")
                do {
                    let r = try await notes.importDocument(f.tmp, name: f.name, into: folder)
                    notesCount += r.notes.count; filesCount += r.files.count; skipped += r.skipped.count
                    single = picked.count == 1 && r.notes.count == 1 && r.files.isEmpty ? r.notes[0] : nil
                } catch { failures.append("\(f.name)：\(error.localizedDescription)") }
                try? FileManager.default.removeItem(at: f.tmp)
            }
            importStatus = nil
            if !failures.isEmpty { errorText = failures.joined(separator: "\n") }
            if let single, failures.isEmpty, skipped == 0 { open(single); return }
            if notesCount + filesCount > 0 {
                importStatus = skipped > 0
                    ? String(localized: "导入了 \(notesCount) 篇笔记、\(filesCount) 个文件，跳过 \(skipped) 个")
                    : String(localized: "导入了 \(notesCount) 篇笔记、\(filesCount) 个文件")
                try? await Task.sleep(for: .seconds(4))
                importStatus = nil
            }
        }
    }

    private func submitPrompt() {
        guard let p = prompt else { return }
        let v = p.value.trimmingCharacters(in: .whitespaces)
        prompt = nil
        guard !v.isEmpty else { return }
        act {
            switch p.kind {
            case .note(let template):
                let r = try notes.create(in: folder, title: v, template: template)
                if let c = r.cursor { notes.pendingCursor[r.path] = c }
                self.open(r.path)
            case .folder: try notes.mkdir(NotePaths.join(folder, NotePaths.safeFileName(v)))
            case .rename(let it):
                var name = NotePaths.safeFileName(v)
                if it.isMarkdown { name += ".md" }
                else if !it.isDir, !(it.name as NSString).pathExtension.isEmpty, (name as NSString).pathExtension.isEmpty {
                    name += "." + (it.name as NSString).pathExtension
                }
                try notes.move(it.path, to: NotePaths.join(NotePaths.parent(it.path), name))
            }
        }
    }

    private func act(_ f: () throws -> Void) {
        do { try f() } catch { errorText = error.localizedDescription }
    }
}

// MARK: - 笔记详情

/// 「恢复成默认模板」的确认框（单独拆出来，笔记页的修饰链太长时编译器检查不过来）
private struct ResetTemplateDialog: ViewModifier {
    var name: String?
    @Binding var isPresented: Bool
    var onReset: () -> Void

    func body(content: Content) -> some View {
        content.confirmationDialog("把「\(name ?? "")」模板恢复成默认？", isPresented: $isPresented, titleVisibility: .visible) {
            Button("恢复默认", action: onReset)
            Button("取消", role: .cancel) {}
        } message: { Text("你对这个模板的修改会被替换成默认内容；之后可以在历史版本里找回。") }
    }
}

/// 导出的 PDF：生成好后弹出系统分享面板（存到「文件」、发给别人、打印）
private struct PDFShare: Identifiable { let id = UUID(); let url: URL }

/// 在独立导航栈中定位，不改变编辑器的返回历史或知识库筛选条件。
private struct NotePathSheet: View {
    @Environment(NotesStore.self) private var notes
    @Environment(\.dismiss) private var dismiss
    let file: String
    let open: (String) -> Void

    private var levels: [String] {
        var paths = [""]
        for name in file.split(separator: "/") {
            paths.append(NotePaths.join(paths.last ?? "", String(name)))
        }
        return paths
    }

    var body: some View {
        NavigationStack {
            List(levels, id: \.self) { level in Group {
                NavigationLink(value: level) {
                    Label(level.isEmpty ? String(localized: "个人知识库") : NotePaths.fileName(level),
                          systemImage: level.isEmpty ? "books.vertical" : level == file ? "doc.text" : "folder")
                }
            }.listRowBackground(Theme.surface)
            }.canvasBackground()
            .navigationTitle("文件路径")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
            .navigationDestination(for: String.self) { level in
                let folder = level == file ? NotePaths.parent(file) : level
                let focus = levels.first { !$0.isEmpty && NotePaths.parent($0) == folder }
                ScrollViewReader { reader in
                    List(notes.children(of: folder)) { item in
                        Group {
                            if item.isDir {
                                NavigationLink(value: item.path) { Label(item.name, systemImage: "folder") }
                            } else if item.isMarkdown {
                                Button { open(item.path) } label: { Label(item.name, systemImage: "doc.text") }
                            } else {
                                ShareLink(item: notes.url(item.path)) { Label(item.name, systemImage: "paperclip") }
                            }
                        }
                        .listRowBackground(item.path == focus ? Color.accentColor.opacity(0.14) : Color.clear)
                        .id(item.path)
                    }.canvasBackground()
                    .onAppear { if let focus { reader.scrollTo(focus, anchor: .center) } }
                }
                .navigationTitle(folder.isEmpty ? String(localized: "个人知识库") : NotePaths.fileName(folder))
                .navigationBarTitleDisplayMode(.inline)
            }
        }
    }
}

struct NoteDetailView: View {
    @Environment(\.isDetachedLibraryWindow) private var detached
    @State var path: String
    @Binding var nav: [NotesRoute]
    /// 侧栏 / 最近打开换了一篇：在这个页面里原地换（不重建编辑器）
    var switchTo: String? = nil
    @Environment(NotesStore.self) private var notes
    @Environment(\.dismiss) private var dismiss
    /// 宽屏（Mac、iPad）：助理放在笔记右侧
    @Environment(\.horizontalSizeClass) private var hsize
    @State private var text = ""
    @State private var loaded = false
    @State private var reading = false
    @State private var showFilePath = false
    @State private var showBacklinks = false
    @State private var renaming: String?
    @State private var confirmReset = false
    @State private var pdf: PDFShare?
    /// 正在下载服务器生成好的 PDF（分享前）
    @State private var downloadingPDF = false
    /// 底部的提示：已提交后台导出
    @State private var pdfNotice: String?
    @State private var errorText: String?
    @State private var pickingAudio = false
    @State private var importingAudio = false
    @State private var saveTask: Task<Void, Never>?
    @State private var lastSaved = ""
    @State private var editorActions = WebNoteEditor.Actions()
    @State private var inspirationJob: Task<Void, Never>?
    @State private var scheduling = false
    @State private var capture = PlanCapture()
    @State private var reloadToken = 0
    @State private var showHistory = false
    @State private var showLinks = false
    @State private var photoItem: PhotosPickerItem?
    @State private var showPhotoPicker = false
    @State private var deleted = false
    @State private var jump: NoteJump?
    @State private var showOutline = false
    @State private var showQuickOpen = false
    @State private var showProps = false
    @State private var showIconPicker = false
    @State private var pickTemplate = false
    @State private var cursor = 0
    @State private var selection = NSRange(location: 0, length: 0)
    /// 助理刚写进笔记的内容：底部提示几秒，可以撤销
    @State private var aiEdit: NoteChange?
    struct NoteChange: Identifiable {
        let id = UUID()
        let before: String
        let after: String
        let summary: String
        let anchor: NoteAnchor
    }
    /// 嵌入的表格里点了「打开表格」：弹出表格页
    @State private var tablePage: TablePage?
    struct TablePage: Identifiable {
        let path: String
        var id: String { path }
    }
    /// 笔记里点了网页 / SVG 预览：全屏打开
    @State private var webPage: WebPage?
    /// 用系统预览打开的附件
    @State private var previewFile: URL?
    struct WebPage: Identifiable {
        let id = UUID()
        let html: String
        let title: String
    }
    @Environment(CloudSession.self) private var cloud
    @State private var consumedPrompt: UUID?
    @State private var applyingEdit: NoteChange?
    @State private var pendingEdit: PendingEdit?
    private struct PendingEdit {
        let session: UUID
        let path: String
        let request: AgentRequest
        let conversation: UUID
        let message: UUID
        let anchor: NoteAnchor
    }
    @State private var agent: AgentRequest?
    /// 宽屏时助理栏交给导航栈外面的 inspector（NoteSidePanelHost）；没有时（别处打开的笔记页）退回放在笔记右边
    @Environment(NoteSidePanel.self) private var side: NoteSidePanel?
    @State private var panelOwner = UUID()
    /// 面包屑：顺着「上级」往上的页面
    @State private var crumbs: [String] = []
    @State private var showChildren = false
    @State private var newPage: NewPageInit?
    @State private var showJots = false
    @State private var childCount = 0
    /// 上次算面包屑时的属性块
    @State private var lastFront = ""
    @Environment(AppStore.self) private var store

    struct NewPageInit: Identifiable {
        let id = UUID()
        let name: String
        let folder: String
        let lockFolder: Bool
    }

    struct AgentRequest: Identifiable {
        let id = UUID()
        let selection: String
        let text: String
        var prompt: String? = nil
        var output: String? = nil
        var anchor: NoteAnchor? = nil
        /// 手帐里一条的「转成页面 / 并入… / 写成博客」：助理面板先让你挑素材再发出
        var jot: JotAction? = nil
        var ordinary = false
    }

    /// 点 ✨（选中文字的菜单、键盘上方的工具条，或单独一行写「@ai 指令」回车）：打开助理，记下选区 / 光标，回答写回这里
    /// 和网页一样：点 ✨（anchored）才记下选中的文字或光标位置，回答写回那里；
    /// 从工具栏打开（网页的「打开助理侧栏」）不记位置，结果按页面类型默认（只回答，或用 note_edit 直接改这篇）
    private func openAgent(_ range: NSRange? = nil, instruction: String? = nil, anchored: Bool = true, snapshot: String? = nil) {
        save()
        let text = snapshot ?? self.text
        let ns = text as NSString
        let captured = NoteAnchor(doc: text, range: range ?? selection)
        let r = captured.range
        if let edit = pendingEdit, edit.path == path, instruction == nil,
           !anchored || (captured.range == edit.anchor.range && captured.original.utf16.elementsEqual(edit.anchor.original.utf16)) {
            agent = edit.request
            return
        }
        let a: NoteAnchor? = reading || !anchored ? nil : captured
        agent = AgentRequest(selection: reading || r.length == 0 ? "" : ns.substring(with: r), text: text, prompt: instruction, anchor: a)
    }

    /// 只接收服务器为本次指令标记的完整回答。错过推送时向服务器核实。
    private func finishEdit(_ edit: PendingEdit) async {
        let id = edit.conversation
        var tick = 0
        var failures = 0
        while !Task.isCancelled, pendingEdit?.message == edit.message, path == edit.path, notes.library.session == edit.session {
            let messages = store.conversation(id)?.messages ?? []
            if let reply = messages.first(where: {
                $0.noteEditFor == edit.message && $0.role == .assistant && !$0.isNote && !$0.isError && $0.toolCalls.isEmpty
            }) {
                pendingEdit = nil
                answered(reply.text, edit: edit)
                return
            }
            tick += 1
            if !cloud.isSending(id), tick % (cloud.isRunning(id) ? 32 : 4) == 0 {
                if let api = cloud.api,
                   let detail = try? await api.request("GET", "/conversations/" + id.uuidString, as: CloudConversationDetail.self) {
                    guard !Task.isCancelled, pendingEdit?.message == edit.message, path == edit.path, notes.library.session == edit.session else { return }
                    failures = 0
                    if let reply = detail.messages.first(where: {
                        $0.noteEditFor == edit.message && $0.role == .assistant && !$0.isNote && !$0.isError && $0.toolCalls.isEmpty
                    }) {
                        pendingEdit = nil
                        answered(reply.text, edit: edit)
                        return
                    }
                    if detail.run == nil { break }
                } else {
                    failures += 1
                    if failures >= 3 { break }
                }
            }
            try? await Task.sleep(for: .milliseconds(250))
        }
        guard !Task.isCancelled, pendingEdit?.message == edit.message, path == edit.path, notes.library.session == edit.session else { return }
        pendingEdit = nil
        errorText = String(localized: "未收到完整的修改结果，笔记未改动")
    }

    private func answered(_ raw: String, edit: PendingEdit) {
        let anchor = edit.anchor
        let doc = anchor.original
        let at = anchor.range
        let replacement = NoteAnchor.unwrap(raw)
        guard !replacement.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            errorText = String(localized: "未收到完整的修改结果，笔记未改动")
            return
        }
        guard !deleted, agent == nil || agent?.id == edit.request.id else {
            errorText = String(localized: "选区已改变，未自动写入，请查看助理回复")
            return
        }
        let after = NoteAnchor.place(doc, at: at, text: replacement)
        guard after != doc else {
            errorText = String(localized: "回答与原文相同，笔记未改动")
            return
        }
        let inserted = (after as NSString).substring(with: NSRange(location: at.location, length: after.utf16.count - doc.utf16.count + at.length))
        let change = NoteChange(before: doc, after: after, summary: at.length > 0 ? String(localized: "助理替换了选中的 \(at.length) 个字") : String(localized: "助理写到了第 \(anchor.line) 行"), anchor: anchor)
        applyingEdit = change
        reading = false
        jump = NoteJump(target: .noteEdit(doc, at, inserted, change.id), n: (jump?.n ?? 0) + 1)
        agent = nil
    }

    /// 随手记的一条交给助理（转成页面 / 并入 / 写成博客）
    private func jotAction(_ a: JotAction, _ item: String) {
        save()
        showJots = false
        agent = AgentRequest(selection: item, text: text, prompt: a.prompt(item, lang: notes.lang, blogFolder: NotePages.defaultFolder(templateContent: "---\ntype: 博客\n---\n", lang: notes.lang, exists: { notes.existsUnder($0) }) ?? "Blog"), output: "note", jot: a)
    }


    var body: some View {
        // 拆成两段：整条修饰链太长，编译器在合理时间内推不出类型
        lifecycle(pageWithAgent)
            .task(id: pendingEdit?.message) {
                if let edit = pendingEdit { await finishEdit(edit) }
            }
    }

    /// Mac 和 iPad 宽屏：助理在笔记右侧（和网页的助理侧栏一样），笔记照样能看、能改；iPhone 上是从底部弹出的面板
    private var sideAgent: Bool { hsize == .regular }

    private var pageWithAgent: some View {
        HStack(spacing: 0) {
            page
            // 没有 inspector 可用时（不在笔记首页、计划页的导航栈里）：放在笔记右边
            if sideAgent, side == nil, let a = agent {
                Divider().ignoresSafeArea(.container, edges: .bottom)
                agentView(a, onClose: { agent = nil })
                    .frame(width: 380)
                    .id(a.id)
            }
        }
        .onChange(of: agent?.id) { _, id in
            syncSidePanel()
        }
        .onChange(of: sideAgent) { syncSidePanel() }
        // 推入下一页时收起，回来时再放出来（agent 还在）
        .onAppear { syncSidePanel() }
        .onDisappear { side?.hide(owner: panelOwner) }
    }

    /// 宽屏、有助理请求时把助理栏交给 inspector，否则收回
    private func syncSidePanel() {
        guard let side else { return }
        if sideAgent, let a = agent {
            side.show(owner: panelOwner, AnyView(agentView(a, onClose: { agent = nil }).id(a.id))) { agent = nil }
        } else {
            side.hide(owner: panelOwner)
        }
    }

    /// 弹出的助理面板只在 iPhone（窄屏）上用
    private var agentSheet: Binding<AgentRequest?> {
        Binding(get: { sideAgent ? nil : agent }, set: { agent = $0 })
    }

    private func writingPath(_ source: String) -> String? {
        let fm = String(Self.frontmatter(source))
        guard !path.hasPrefix(NoteTemplates.settings(store.settings).templateFolder + "/"),
              fm.range(of: #"(?m)^writing: *(web|images|minutes|long) *$"#, options: .regularExpression) != nil else { return nil }
        var parts = URLComponents()
        parts.path = "/note-writing"
        parts.queryItems = [URLQueryItem(name: "path", value: path)]
        return parts.string
    }

    private func openWritingTemplate() {
        if writingPath(text) != nil, Self.frontmatter(text).contains("openAssistant: true") {
            openAgent(anchored: false)
        }
    }

    @ViewBuilder private func agentView(_ a: AgentRequest, onClose: (() -> Void)?) -> some View {
        if !a.ordinary, a.prompt == nil, a.selection.isEmpty, let route = writingPath(a.text) {
            VStack(spacing: 0) {
                HStack {
                    Label("助理", systemImage: "sparkles")
                    Spacer()
                    Button("文档问答") {
                        save()
                        agent = AgentRequest(selection: "", text: text, ordinary: true)
                    }
                    Button("关闭") { agent = nil }
                }.padding()
                WebScreenView(path: route, local: true)
            }
        } else {
        NoteAgentSheet(path: path, selection: a.selection, text: a.text, initialPrompt: a.prompt, initialOutput: a.output,
                       jot: a.jot, anchor: a.anchor,
                       resumeConversation: pendingEdit?.request.id == a.id ? pendingEdit?.conversation : nil,
                       beginEdit: { conversation, message in
                           guard let anchor = a.anchor, pendingEdit == nil, applyingEdit == nil, agent?.id == a.id else { return false }
                           pendingEdit = PendingEdit(session: notes.library.session, path: path, request: a, conversation: conversation, message: message, anchor: anchor)
                           return true
                       }, cancelEdit: { id in
                           if pendingEdit?.request.id == a.id, pendingEdit?.conversation == id { pendingEdit = nil }
                       }, consumePrompt: {
                           guard consumedPrompt != a.id else { return false }
                           consumedPrompt = a.id
                           return true
                       },
                       onClose: onClose, flushEdits: flushForCommand)
        }
    }

    private func flushForCommand() async throws {
        let session = notes.library.session
        if let editor = editorActions.editor {
            guard !editor.isDictating, try await editor.flushEdits() else {
                throw CloudError.http(409, String(localized: "请先保存原文"))
            }
        }
        guard session == notes.library.session, loaded, !deleted else { throw CloudError.notConfigured }
        save()
        guard lastSaved == text, notes.read(path) == text else {
            throw CloudError.http(409, String(localized: "请先保存原文"))
        }
    }

    private var page: some View {
        Group {
            // 网页端同一个编辑器（CodeMirror 实时预览）；阅读模式是同一个排版，只是不能编辑
            if loaded {
                WebNoteEditor(text: $text,
                              path: path,
                              notes: notes,
                              onOpenLink: openLink,
                              onPickImage: { showPhotoPicker = true },
                              reloadToken: reloadToken,
                              jump: jump,
                              queryContent: queryContent,
                              onOpenWeb: { html, title in webPage = WebPage(html: html, title: title) },
                              onTag: { t in save(); nav.append(.tags(t)) },
                              onSelection: { cursor = $0.location; selection = $0 },
                              onAI: { r, instruction, doc in openAgent(r, instruction: instruction, snapshot: doc) },
                              onEdit: { id, ok in
                                  guard let change = applyingEdit, change.id == id else { return }
                                  applyingEdit = nil
                                  if ok { aiEdit = change }
                                  else { errorText = String(localized: "选区已改变，未自动写入，请查看助理回复") }
                              },
                              onJot: { kind, item in if let a = JotAction(rawValue: kind) { jotAction(a, item) } },
                              onSaved: { saved in
                                  lastSaved = saved
                                  let f = String(Self.frontmatter(saved))
                                  if f != lastFront { refreshTree(); lastFront = f }
                              },
                              onNav: openTableLink,
                              readOnly: reading, actions: editorActions)
                    .ignoresSafeArea(.container, edges: .bottom)
            } else {
                // 还没读入（onAppear 之前）：Group 不能是空的，否则后面的标题、工具栏、onAppear 都挂不上，页面一直是黑的
                Color.clear
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            ConflictCopiesBar(path: path, notes: notes, currentText: { save(); return text },
                              applyToOpen: { new in
                                  reading = false
                                  jump = NoteJump(target: .apply(new), n: (jump?.n ?? 0) + 1)
                              },
                              openOriginal: { p in nav.append(.note(p)) })
            // 记忆建议（页面修改建议）：有账号时显示在页面顶上，点「定位」滚到要改的那一节
            if NoteSuggestionStore.shared.api != nil {
                NoteSuggestionsBar(path: path, text: text, save: { save() }, locate: { a in
                    reading = false
                    jump = NoteJump(target: .sub(a), n: (jump?.n ?? 0) + 1)
                })
            }
            if let m = MeetingStore.shared.meeting(forPath: path) {
                MeetingBar(meeting: m, path: path, currentText: { save(); return text },
                           onOpen: { p in save(); if p != path { nav.append(.note(p)) } },
                           onEnhanced: { old, new in
                               guard text == old else { errorText = String(localized: "整理期间笔记又改过了，请重新生成"); return }
                               reading = false
                               jump = NoteJump(target: .apply(new), n: (jump?.n ?? 0) + 1)
                           })
            } else if MeetingStore.shared.api != nil, isMeetingPage {
                // 会议类型的页面（比如从会议模板新建的）：还没开始会议记录时也能直接录音，点了再登记成会议
                HStack(spacing: 10) {
                    Button { startMeeting(record: true) } label: { Label("录音", systemImage: "mic.fill") }
                        .buttonStyle(.borderedProminent).controlSize(.small)
                        .disabled(MeetingRecorder.shared.meetingID != nil)
                    Text(importingAudio ? String(localized: "正在上传音频…") : String(localized: "录音、导入转写后可以「整理笔记」"))
                        .appFont(.caption).foregroundStyle(Theme.secondaryInk).lineLimit(1)
                    Spacer(minLength: 0)
                    Button { pickingAudio = true } label: { Image(systemName: "waveform.badge.plus") }
                        .accessibilityLabel("导入音频")
                        .disabled(importingAudio)
                        .fileImporter(isPresented: $pickingAudio, allowedContentTypes: MeetingBar.audioTypes) { r in
                            guard case .success(let url) = r else { return }
                            startMeeting(audio: url)
                        }
                }
                .padding(.horizontal, 16).padding(.vertical, 8)
                .background(.bar)
            }
        }
        .task(id: path) { await MeetingStore.shared.refresh() }
        .background(Theme.canvas)
        .navigationTitle(NotePaths.baseName(path))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            // 副标题可显示逻辑上级，点标题始终查看实际存放路径。
            ToolbarItem(placement: .principal) { titleCapsule }
            if NoteLang.isInspiration(path) {
                ToolbarItem(placement: .topBarTrailing) {
                    if scheduling {
                        Button(action: stopInspirationJob) { Image(systemName: "stop.circle") }
                            .accessibilityLabel("停止")
                    } else {
                        Button { runInspiration(.schedule) } label: { Image(systemName: "calendar.badge.plus") }
                            .accessibilityLabel("日程").disabled(!loaded || inspirationJob != nil)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) { translateButton.disabled(scheduling) }
            }
            if pdfJob?.inProgress == true || downloadingPDF {
                ToolbarSpinner(label: downloadingPDF ? String(localized: "正在下载 PDF…") : String(localized: "正在生成 PDF…"))
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { save(); reading.toggle() } label: { Image(systemName: reading ? "pencil" : "book") }
                    .accessibilityLabel(reading ? String(localized: "编辑") : String(localized: "阅读"))
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if !detached { OpenLibraryWindow(document: .personal(path)) }
                    Button("大纲", systemImage: "list.bullet.indent") { save(); showOutline = true }
                    if notes.cloudAPI != nil, !NoteJournal.items(text).isEmpty {
                        Button("处理随手记和随心聊", systemImage: "tray.full") { save(); showJots = true }
                    }
                    Button(childCount > 0 ? String(localized: "子页面（\(childCount)）") : String(localized: "子页面"), systemImage: "list.bullet.below.rectangle") { save(); showChildren = true }
                    Button("助理", systemImage: "sparkles") { openAgent(anchored: false) }
                    // 只在会议类型的页面上开会议记录：普通笔记录音会被整理成会议纪要（普通笔记用键盘上的听写）
                    if isMeetingPage, MeetingStore.shared.meeting(forPath: path) == nil, MeetingStore.shared.api != nil {
                        Button("开始会议记录", systemImage: "waveform") { startMeeting() }
                    }
                    Button("属性", systemImage: "list.bullet.rectangle") { save(); showProps = true }
                    Button("图标…", systemImage: "face.smiling") { save(); showIconPicker = true }
                    // 键盘上方的工具栏不再放附件按钮（WebNoteEditor.fillTools），从这里选图片，插在光标处
                    Button("插入图片", systemImage: "photo") { save(); showPhotoPicker = true }
                    Button("插入模板", systemImage: "doc.on.doc") { save(); pickTemplate = true }
                    Button("快速打开", systemImage: "doc.text.magnifyingglass") { save(); showQuickOpen = true }
                    Button("反向链接", systemImage: "link") { save(); showBacklinks = true }
                    if notes.cloudAPI != nil { PinButton(note: path) }
                    Button("复制全文", systemImage: "doc.on.clipboard") { save(); copyAll() }
                    if notes.cloudAPI != nil {
                        Button("链接分享", systemImage: "square.and.arrow.up") {
                            save()
                            guard text == lastSaved else { return }
                            showLinks = true
                        }
                        Button("历史版本", systemImage: "clock.arrow.circlepath") { save(); showHistory = true }
                    }
                    if defaultTemplate != nil {
                        Button("恢复成默认模板", systemImage: "arrow.counterclockwise") { save(); confirmReset = true }
                    }
                    Button("重命名", systemImage: "pencil") { renaming = NotePaths.baseName(path) }
                    Menu("移动到", systemImage: "folder") {
                        Button("笔记（最外层）") { moveTo("") }
                            .disabled(NotePaths.parent(path).isEmpty)
                        ForEach(notes.folders, id: \.self) { f in
                            Button(f) { moveTo(f) }
                                .disabled(NotePaths.key(f) == NotePaths.key(NotePaths.parent(path)))
                        }
                    }
                    pdfMenuItems
                    ShareLink(item: text) { Label("分享文字", systemImage: "square.and.arrow.up") }
                    ShareLink(item: notes.url(path)) { Label("分享文件", systemImage: "doc") }
                    Button("删除", systemImage: "trash", role: .destructive) {
                        saveTask?.cancel()
                        do { try notes.delete(path); deleted = true; dismiss() } catch { errorText = error.localizedDescription }
                    }
                } label: { Image(systemName: "ellipsis.circle") }
            }
        }
        .sheet(item: $newPage) { n in
            NewPageSheet(parent: path, initialName: n.name, initialFolder: n.folder, lockFolder: n.lockFolder) { p in
                refreshTree()
                nav.append(.note(p))
            }
        }
        .sheet(isPresented: $showJots) {
            JotItemsSheet(items: NoteJournal.items(text), onAction: jotAction)
                .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showChildren) {
            ChildPagesSheet(path: path) { p in showChildren = false; nav.append(.note(p)) }
                .presentationDetents([.medium, .large])
        }
        .sheet(item: agentSheet) { a in
            agentView(a, onClose: nil)
                .presentationDetents([.medium, .large])
                .presentationBackgroundInteraction(.enabled(upThrough: .medium))
        }
        .fullScreenCover(item: $webPage) { p in WebPreviewScreen(html: p.html, title: p.title) }
        .quickLookPreview($previewFile)
        .sheet(item: $tablePage) { p in TablesSheet(start: p.path) }
        .sheet(isPresented: $showIconPicker) {
            NoteIconPicker(name: NotePaths.baseName(path), current: NotePaths.iconProp(text)) { setIcon($0) }
        }
        .onReceive(NotificationCenter.default.publisher(for: .noteIconPicked)) { n in
            guard let c = n.object as? NoteIconChange, NotePaths.key(c.path) == NotePaths.key(path) else { return }
            setIcon(c.icon)
        }
        .sheet(isPresented: $showProps) {
            PropertiesSheet(text: text) { new in
                text = new
                reloadToken += 1
                save()
            }
        }
        .sheet(isPresented: $pickTemplate) {
            TemplatePickerSheet(title: String(localized: "插入模板")) { t in
                pickTemplate = false
                guard let t else { return }
                let rendered = NoteTemplates.render(notes.read(t), title: NotePaths.baseName(path), date: NoteTemplates.now())
                let r = NoteTemplates.insert(into: text, at: min(cursor, (text as NSString).length), rendered: rendered)
                reading = false
                text = r.text
                reloadToken += 1
                save()
                jump = NoteJump(target: .cursor(r.cursor), n: (jump?.n ?? 0) + 1)
            }
        }
        .sheet(isPresented: $showLinks) {
            ShareNoteSheet(path: path, savedText: lastSaved)
        }
        .sheet(isPresented: $showHistory) {
            NoteHistorySheet(path: path) { content in
                text = content
                reloadToken += 1
                save()
            }
        }
        .modifier(PlanEventSheets(capture: capture))
        .sheet(isPresented: $showOutline) {
            OutlineSheet(text: text) { from in
                showOutline = false
                reading = false
                jump = NoteJump(target: .offset(from), n: (jump?.n ?? 0) + 1)
            }
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showQuickOpen) {
            QuickOpenSheet { p in showQuickOpen = false; if p != path { nav.append(.note(p)) } }
        }
        .background {
            // iPad 外接键盘：⌘O 快速打开
            Button("") { save(); showQuickOpen = true }.keyboardShortcut("o", modifiers: .command).opacity(0).accessibilityHidden(true)
        }
        .sheet(isPresented: $showBacklinks) {
            BacklinksSheet(path: path) { p in showBacklinks = false; nav.append(.note(p)) }
                .presentationDetents([.medium, .large])
        }
        .sheet(item: $pdf) { s in ShareFileSheet(url: s.url).presentationDetents([.medium, .large]) }
        .task(id: path) { await PdfExportStore.shared.refresh(path: path, notes: notes) }
        // 回到前台（比如点了「PDF 已生成」的通知）：后台期间收不到事件，重新查一次
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in
            Task { await PdfExportStore.shared.refresh(path: path, notes: notes) }
        }
        .overlay(alignment: .bottom) { pdfBanner }
        .overlay(alignment: .bottom) {
            if let planNotice = capture.notice {
                Text(planNotice).appFont(.callout).padding(12).background(.regularMaterial, in: Capsule())
                    .padding().allowsHitTesting(false)
                    .task(id: planNotice) {
                        try? await Task.sleep(for: .seconds(3))
                        if !Task.isCancelled { capture.notice = nil }
                    }
            }
        }
        .modifier(ResetTemplateDialog(name: defaultTemplate?.name, isPresented: $confirmReset) {
            guard let t = defaultTemplate else { return }
            reading = false
            jump = NoteJump(target: .apply(t.content), n: (jump?.n ?? 0) + 1)
        })
        .alert("重命名", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("名字", text: Binding(get: { renaming ?? "" }, set: { renaming = $0 }))
            Button("取消", role: .cancel) { renaming = nil }
            Button("确定") { rename() }
        } message: { Text("其他笔记里指向它的 [[链接]] 会自动更新。") }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
        .photosPicker(isPresented: $showPhotoPicker, selection: $photoItem, matching: .images)
        .onChange(of: photoItem) { insertPhoto() }
    }

    /// 出现、消失、内容和路径变化时的处理
    private func lifecycle<V: View>(_ content: V) -> some View {
        content
        .onAppear {
            if !detached { notes.visiblePath = path }
            notes.touchRecent(path)
            takePending()
            refreshTree()
            guard !loaded else { return }
            text = notes.read(path)
            lastSaved = text
            loaded = true
            openWritingTemplate()
        }
        .onChange(of: switchTo) { _, p in if let p { switchNote(to: p) } }
        // 阅读状态按笔记记着（这次打开 App 期间）：切到别的页面再回来，这一页会重建，不能又变回编辑
        .onChange(of: reading) { _, on in
            guard !detached else { return }
            if on { notes.pendingReading.insert(path) } else { notes.pendingReading.remove(path) }
        }
        .onChange(of: text) { scheduleSave() }
        // 同步改写了这篇（别处的修改、合并结果）：没有未保存的修改时重新载入；
        // 有还没保存的修改时按行合并（合不了就先留着编辑器里的，不覆盖正在写的内容）
        .onChange(of: notes.contentVersion[path] ?? 0) {
            let fresh = notes.read(path)
            if fresh == text { lastSaved = fresh; return }
            if text == lastSaved { text = fresh; lastSaved = fresh; reloadToken += 1; return }
            if let m = NoteMerge.merge3(base: lastSaved, ours: fresh, theirs: text) {
                lastSaved = fresh
                if m != text { text = m; reloadToken += 1 }
            }
        }
        // 移动、重命名后侧栏跟着高亮新路径
        .onChange(of: path) { old, new in
            stopInspirationJob()
            capture = PlanCapture()
            if !detached && notes.visiblePath == old { notes.visiblePath = new }
        }
        .onDisappear {
            stopInspirationJob()
            editorActions.editor?.leave()
            save()
            if !detached && notes.visiblePath == path { notes.visiblePath = nil }
            if !detached { notes.leave(path) }
        }
    }

    @ViewBuilder private var translateButton: some View {
        if inspirationJob != nil && !scheduling {
            Button(action: stopInspirationJob) { Image(systemName: "stop.circle") }
                .accessibilityLabel("停止")
        } else {
            Menu {
                Section("译文将另存到同一文件夹，原文保留。") {
                    ForEach(TranslateLanguage.all) { target in
                        Button { runInspiration(.translate(target)) } label: {
                            if target == TranslateLanguage.find(store.settings.translateTarget) {
                                Label(target.name, systemImage: "checkmark")
                            } else {
                                Text(target.name)
                            }
                        }
                    }
                }
            } label: { Image(systemName: "character.bubble") }
            .accessibilityLabel("翻译")
            .disabled(!loaded)
        }
    }

    private func stopInspirationJob() {
        inspirationJob?.cancel()
        inspirationJob = nil
        scheduling = false
    }

    private enum InspirationAction { case schedule, translate(TranslateLanguage) }

    private func runInspiration(_ action: InspirationAction) {
        guard inspirationJob == nil, let editor = editorActions.editor else { return }
        let original = path, session = notes.library.session
        if case .schedule = action { scheduling = true }
        inspirationJob = Task { @MainActor in
            defer { if !Task.isCancelled { inspirationJob = nil; scheduling = false } }
            do {
                guard !editor.isDictating else { errorText = String(localized: "请先完成听写"); return }
                let saved = try await editor.flushEdits()
                guard !Task.isCancelled, session == notes.library.session, path == original else { return }
                guard saved, text == lastSaved else { errorText = String(localized: "请先保存原文"); return }
                let source = text
                let body = (source as NSString).substring(from: NoteProperties.split(source)?.end ?? 0)
                guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    errorText = String(localized: "请先输入内容"); return
                }
                if case .schedule = action {
                    try await capture.schedule(body, notes: notes, settings: NoteTemplates.settings(store.settings)) {
                        guard path == original else { return false }
                        guard !editor.isDictating, try await editor.flushEdits(), text == source else {
                            if !Task.isCancelled { errorText = String(localized: "原文有改动，请重新添加") }
                            return false
                        }
                        return path == original
                    }
                    return
                }
                guard case .translate(let target) = action else { return }
                let result = try await Translator.translateDocument(body, target: target,
                    providerID: store.settings.translateProviderID, progress: { _, _ in })
                guard !Task.isCancelled, session == notes.library.session, path == original else { return }
                guard !result.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    errorText = String(localized: "译文为空"); return
                }
                guard !editor.isDictating, try await editor.flushEdits(), text == source else {
                    if !Task.isCancelled { errorText = String(localized: "原文有改动，请重新翻译") }
                    return
                }
                guard !Task.isCancelled, session == notes.library.session, path == original else { return }
                let suffix = target.code == "auto" ? String(localized: "译文") : target.code
                let title = String(NotePaths.baseName(original).prefix(66)) + " - " + suffix
                let copy = try notes.create(in: NotePaths.parent(original), title: title, content: result)
                nav.append(.note(copy))
            } catch {
                if !Task.isCancelled { errorText = error.localizedDescription }
            }
        }
    }

    /// 打开时要跳到的位置（搜索结果、链接、光标）
    private func takePending() {
        guard !detached else { return }
        if notes.pendingReading.contains(path) { reading = true }
        if let sub = notes.pendingJump.removeValue(forKey: path) {
            reading = false
            jump = NoteJump(target: .sub(sub), n: (jump?.n ?? 0) + 1)
        }
        if let c = notes.pendingCursor.removeValue(forKey: path) {
            reading = false
            jump = NoteJump(target: .cursor(c), n: (jump?.n ?? 0) + 1)
        }
        if let o = notes.pendingOffset.removeValue(forKey: path) {
            reading = false
            jump = NoteJump(target: .offset(o), n: (jump?.n ?? 0) + 1)
        }
    }

    /// 原地换一篇：先存好这篇，路径和内容同一次更新里换掉，编辑器看到新路径就在同一个网页里打开
    private func switchNote(to p: String) {
        guard p != path else { return }
        save()
        saveTask?.cancel()
        if !detached { notes.leave(path) }
        let fresh = notes.read(p)
        var t = Transaction(); t.disablesAnimations = true
        withTransaction(t) {
            path = p
            text = fresh
            lastSaved = fresh
            deleted = false
            reading = false
            cursor = 0
            selection = NSRange(location: 0, length: 0)
            jump = nil
            // 上一篇的弹框、提示、助理面板、待确认的改动都不能带到新的一篇上
            agent = nil
            pendingEdit = nil
            applyingEdit = nil
            aiEdit = nil
            errorText = nil
            pdfNotice = nil
            pdf = nil
            webPage = nil
            renaming = nil
            newPage = nil
            showJots = false
            showChildren = false
            showProps = false
            showOutline = false
            showLinks = false
            showHistory = false
            showIconPicker = false
            pickTemplate = false
            confirmReset = false
        }
        notes.touchRecent(p)
        takePending()
        refreshTree()
        openWritingTemplate()
    }

    /// 给这篇笔记开会议记录（录音、转写稿、整理笔记）：先同步到服务器，再建会议
    /// 属性 type 是「会议」
    private var isMeetingPage: Bool {
        if case .s(let t)? = NotePages.props(text)["type"] { return NotePageType.canonicalType(t) == "会议" }
        return false
    }

    /// 登记成会议（建转写稿、写进属性）；record：登记后马上开始录音
    /// 登记成会议（建转写稿），然后录音或导入音频
    private func startMeeting(record: Bool = false, audio: URL? = nil) {
        save()
        let tmp = audio.flatMap(MeetingBar.copyPicked)
        if audio != nil && tmp == nil { errorText = String(localized: "读不了这个文件"); return }
        if tmp != nil { importingAudio = true }
        Task {
            defer { if let tmp { try? FileManager.default.removeItem(at: tmp); importingAudio = false } }
            do {
                try await flushForCommand()
                let session = notes.library.session
                let source = try await notes.confirmedSources(path)
                guard notes.library.session == session, let api = MeetingStore.shared.api, let rev = source.revisions[source.id] else { throw CancellationError() }
                let r = try await MeetingAPI.open(api, .init(noteId: source.id, expectedRev: rev))
                if let tmp, let audio { try await MeetingAPI.importAudio(api, r.meeting.id, file: tmp, name: audio.lastPathComponent) }
                guard session == notes.library.session, MeetingStore.shared.api?.token == api.token,
                      MeetingStore.shared.api?.base == api.base else { throw CancellationError() }
                MeetingStore.shared.upsert(r.meeting)
                if record { try await MeetingRecorder.shared.start(r.meeting, from: path) }
                await notes.sync()
            } catch { errorText = error.localizedDescription }
        }
    }

    private func scheduleSave() {
        saveTask?.cancel()
        saveTask = Task {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            save()
        }
    }

    /// 这篇是某个默认模板（模板文件夹里同名的那篇）时，它的默认内容
    private var defaultTemplate: (name: String, content: String)? {
        let s = NoteTemplates.settings(store.settings)
        return (NoteTemplates.defaults + NoteTemplates.defaultsEn).first { NotePaths.key(NoteTemplates.templatePath(s, $0.name)) == NotePaths.key(path) }
    }

    /// 复制全文：不含开头的属性块
    private func copyAll() {
        let body = (text as NSString).substring(from: min(NotePaths.bodyStart(text), (text as NSString).length))
        notes.copyDocument(String(body.drop(while: \.isWhitespace)), path: path)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
    }

    private func save() {
        saveTask?.cancel()
        guard loaded, !deleted, text != lastSaved else { return }
        do {
            try notes.write(path, text)
            lastSaved = text
            // 面包屑、子页面数只取决于属性（上级）：属性没变就不用扫一遍整个知识库
            if String(Self.frontmatter(text)) != lastFront { refreshTree() }
        } catch { errorText = String(localized: "保存失败：\(error.localizedDescription)") }
    }

    /// 面包屑和子页面数（属性「上级」决定父子关系）
    /// 笔记开头的属性块（--- … ---），没有时为空
    static func frontmatter(_ text: String) -> Substring {
        guard text.hasPrefix("---") else { return "" }
        let rest = text.dropFirst(3)
        guard let end = rest.range(of: "\n---") else { return "" }
        return text[text.startIndex..<end.upperBound]
    }

    private func refreshTree() {
        lastFront = String(Self.frontmatter(text))
        crumbs = notes.ancestors(of: path)
        // 子页面数要用全库的页面索引：第一次在后台读好，不卡打开笔记
        let s = NoteTemplates.settings(store.settings), p = path
        Task {
            await notes.warmPageIndex(s)
            guard p == path else { return }
            childCount = notes.childPages(of: p, s).count
        }
    }

    /// 阅读模式：```pages 查询块换成查询结果
    /// 编辑器里的查询块显示成结果：把这一块单独展开（和阅读模式同一套规则）
    private func queryContent(_ lang: String, _ body: String) -> String? {
        let src = "```\(lang)\n\(body)\n```"
        let s = NoteTemplates.settings(store.settings)
        let out: String
        switch lang {
        case "tasks": out = TodoQueryRender.expand(src) { notes.allTasks(excluding: s.templateFolder) }
        case "calendar": out = CalendarQueryRender.expand(src)
        case "pages":
            out = NotePages.expand(src, path: path, entries: { notes.pageIndex(s) }) { t in
                NotePages.Context(selfPath: path, selfProps: NotePages.props(t), today: NoteTodo.today(), exclude: [s.templateFolder])
            }
        default: return nil
        }
        // 没认出来（写法不对）：照原样显示代码
        return out == src ? nil : out
    }

    private var pagesExpanded: String {
        let s = NoteTemplates.settings(store.settings)
        return NotePages.expand(text, path: path, entries: { notes.pageIndex(s) }) { t in
            NotePages.Context(selfPath: path, selfProps: NotePages.props(t), today: NoteTodo.today(), exclude: [s.templateFolder])
        }
    }

    /// 顶部标题胶囊的第二行：上级页面，没有就是所在文件夹
    private var subtitle: String {
        if let p = crumbs.last { return NotePaths.baseName(p) }
        return NotePaths.parent(path)
    }

    private var titleCapsule: some View {
        Button { showFilePath = true } label: {
            TitleCapsule(title: NotePaths.baseName(path), subtitle: subtitle, showsPath: true)
        }
        .buttonStyle(.plain)
        .accessibilityHint("文件路径")
        .help(path)
        .sheet(isPresented: $showFilePath) {
            NotePathSheet(file: path) { target in
                showFilePath = false
                if target != path { save(); nav.append(.note(target)) }
            }
        }
    }

    /// 这篇笔记最近一次在服务器上的导出
    private var pdfJob: PdfExport? {
        notes.serverId(path).flatMap { PdfExportStore.shared.jobs[$0] }
    }

    /// 菜单里的导出项：生成中；生成好且没改过就是分享；改过了是重新导出，旁边留着分享上次那份
    @ViewBuilder
    private var pdfMenuItems: some View {
        if let job = pdfJob, job.inProgress {
            Button("正在生成 PDF…", systemImage: "hourglass") {}.disabled(true)
        } else if let job = pdfJob, job.isCurrent {
            #if targetEnvironment(macCatalyst)
            Button(String(localized: "打开 PDF（\(pdfTime(job))生成）"), systemImage: "doc.richtext") { Task { await sharePDF(job) } }
            Button("分享 PDF…", systemImage: "square.and.arrow.up") { Task { await sharePDF(job, share: true) } }
            #else
            Button(String(localized: "分享 PDF（\(pdfTime(job))生成）"), systemImage: "doc.richtext") { Task { await sharePDF(job) } }
            #endif
            Button("重新生成 PDF", systemImage: "arrow.clockwise") { exportPDF(force: true) }
        } else {
            Button("导出 PDF", systemImage: "doc.richtext") { save(); exportPDF() }
            if let job = pdfJob, job.status == .done {
                #if targetEnvironment(macCatalyst)
                Button(String(localized: "打开上次的 PDF（\(pdfTime(job))，之后改过）"), systemImage: "clock") { Task { await sharePDF(job) } }
                #else
                Button(String(localized: "分享上次的 PDF（\(pdfTime(job))，之后改过）"), systemImage: "clock") { Task { await sharePDF(job) } }
                #endif
            }
        }
    }

    private func pdfTime(_ job: PdfExport) -> String {
        let d = job.doneAt ?? job.created
        return Calendar.current.isDateInToday(d) ? d.formatted(date: .omitted, time: .shortened) : d.formatted(.dateTime.month().day().hour().minute())
    }

    /// 底部提示：已经交给服务器生成；这台手机发起的导出好了（点「分享」）或失败了
    @ViewBuilder
    private var pdfBanner: some View {
        let done = PdfExportStore.shared.finished.flatMap { $0.noteId == notes.serverId(path) ? $0 : nil }
        if let job = done {
            HStack(spacing: 12) {
                Text(job.status == .done ? String(localized: "PDF 已生成") : String(localized: "导出 PDF 失败：\(job.error ?? "")"))
                    .appFont(.subheadline).lineLimit(2)
                Spacer(minLength: 4)
                if job.status == .done {
                    #if targetEnvironment(macCatalyst)
                    Button("打开") { PdfExportStore.shared.clearFinished(); Task { await sharePDF(job) } }.bold()
                    #else
                    Button("分享") { PdfExportStore.shared.clearFinished(); Task { await sharePDF(job) } }.bold()
                    #endif
                } else {
                    Button("重试") { PdfExportStore.shared.clearFinished(); exportPDF() }.bold()
                }
                Button { PdfExportStore.shared.clearFinished() } label: { Image(systemName: "xmark") }
                    .accessibilityLabel(String(localized: "关闭"))
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Theme.Radius.xl))
            .padding(.horizontal, 16).padding(.bottom, 12)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        } else if let e = aiEdit {
            HStack(spacing: 12) {
                Text(e.summary).appFont(.subheadline).lineLimit(2)
                Spacer(minLength: 4)
                Button("撤销") {
                    aiEdit = nil
                    // 之后又改过的不动（用编辑器的撤销或历史版本）
                    let original = e.anchor.range
                    let range = NSRange(location: original.location, length: e.after.utf16.count - e.before.utf16.count + original.length)
                    jump = NoteJump(target: .noteEdit(e.after, range, e.anchor.text, e.id), n: (jump?.n ?? 0) + 1)
                }.bold()
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Theme.Radius.xl))
            .padding(.horizontal, 16).padding(.bottom, 12)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .task(id: e.id) {
                try? await Task.sleep(for: .seconds(6))
                if aiEdit?.id == e.id { aiEdit = nil }
            }
        } else if let pdfNotice {
            Text(pdfNotice)
                .appFont(.subheadline)
                .padding(.horizontal, 16).padding(.vertical, 12)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Theme.Radius.xl))
                .padding(.horizontal, 16).padding(.bottom, 12)
                .onTapGesture { self.pdfNotice = nil }
                .task(id: pdfNotice) {
                    try? await Task.sleep(for: .seconds(4))
                    self.pdfNotice = nil
                }
        }
    }

    /// 导出 PDF（A4，带页眉页脚）
    /// 云端模式交给服务器在后台生成（和网页一致；不锁笔记，好了会提示，菜单里也能分享）；
    /// 本机模式、离线、服务器没有启用沙盒时在手机上排版，然后弹出分享面板
    private func exportPDF(force: Bool = false) {
        save()
        Task {
            do {
                do { try await flushForCommand() }
                catch { errorText = error.localizedDescription; return }
                if let job = try await PdfExportStore.shared.submit(path: path, notes: notes, force: force) {
                    if job.isCurrent { await sharePDF(job) }
                    else { pdfNotice = String(localized: "正在后台生成 PDF，好了会提示；可以继续编辑或者离开") }
                    return
                }
            } catch let CloudError.http(code, msg) where code != 503 {
                errorText = String(localized: "导出 PDF 失败：\(msg)")
                return
            } catch {
                // 离线或服务器没有沙盒：退回手机上排版
            }
            await exportLocally()
        }
    }

    /// 改这篇的图标（写进属性 icon），和「属性」面板一样直接改内容
    private func setIcon(_ icon: String?) {
        let next = NotePaths.withIcon(text, icon)
        guard next != text else { return }
        text = next
        reloadToken += 1
        save()
    }

    /// 在手机上排版（很快，不用后台任务）
    private func exportLocally() async {
        let api = CloudBridge.api, settings = store.settings
        let exportPath = path, exportText = text
        do {
            let source = try await NoteBrandExport.resolve(settings, api: api)
            try Task.checkCancellation()
            // 读取期间切换账号、模板或文档时丢弃结果，不把旧账号的品牌交给新页面。
            guard CloudBridge.api?.base == api?.base, CloudBridge.api?.token == api?.token,
                  store.settings == settings, path == exportPath else { return }
            deliverPDF(try NotePDF.make(path: exportPath, text: exportText, notes: notes,
                                       brand: source.brand, logo: source.logo))
        } catch is CancellationError { }
        catch { errorText = String(localized: "导出 PDF 失败：\(error.localizedDescription)") }
    }

    /// 生成好的 PDF：Mac 上用系统默认程序（一般是「预览」）打开，手机上弹出分享面板
    private func deliverPDF(_ url: URL, share: Bool = false) {
        #if targetEnvironment(macCatalyst)
        if !share {
            UIApplication.shared.open(url) { ok in
                if !ok { Task { @MainActor in pdf = PDFShare(url: url) } }
            }
            return
        }
        #endif
        pdf = PDFShare(url: url)
    }

    /// 下载服务器生成好的 PDF：手机上弹出分享面板，Mac 上直接打开（share 时也弹分享面板）
    private func sharePDF(_ job: PdfExport, share: Bool = false) async {
        guard !downloadingPDF else { return }
        downloadingPDF = true
        defer { downloadingPDF = false }
        do { deliverPDF(try await PdfExportStore.shared.download(job, notes: notes), share: share) }
        catch {
            errorText = String(localized: "下载 PDF 失败：\(error.localizedDescription)")
            await PdfExportStore.shared.refresh(path: path, notes: notes)
        }
    }

    /// 移到别的文件夹：文件名不变，别的笔记里的 [[链接]] 照常能找到
    private func moveTo(_ dir: String) {
        save()
        let to = NotePaths.join(dir, NotePaths.fileName(path))
        guard NotePaths.key(to) != NotePaths.key(path) else { return }
        do {
            try notes.move(path, to: to)
            path = to
        } catch { errorText = error.localizedDescription }
    }

    private func rename() {
        guard let v = renaming?.trimmingCharacters(in: .whitespaces), !v.isEmpty else { renaming = nil; return }
        renaming = nil
        save()
        let to = NotePaths.join(NotePaths.parent(path), NotePaths.safeFileName(v) + ".md")
        do {
            try notes.move(path, to: to)
            path = to
        } catch { errorText = error.localizedDescription }
    }

    /// [[目标#子目标]]：子目标是「标题」或「^块ID」
    /// 嵌入的表格（```view 块）里的链接：/tables/<id>… 打开表格页，/notes/<服务器上的 id> 打开那篇笔记
    private func openTableLink(_ href: String) {
        if href.hasPrefix("/tables") {
            tablePage = TablePage(path: href)
        } else if href.hasPrefix("/notes/") {
            let id = String(href.dropFirst("/notes/".count)).removingPercentEncoding ?? ""
            if let p = notes.path(forServerId: id) {
                save()
                if p != path { nav.append(.note(p)) }
            } else {
                notes.scheduleSync(after: 0)
                errorText = String(localized: "这篇笔记还没同步到这台设备，稍后再试")
            }
        }
    }

    private func openLink(_ full: String) {
        save()
        let parts = full.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let target = parts[0].trimmingCharacters(in: .whitespaces)
        let sub = parts.count > 1 ? parts[1].trimmingCharacters(in: .whitespaces) : ""
        if target.isEmpty {
            if !sub.isEmpty {
                if NoteStructure.position(text, sub: sub) == nil { errorText = String(localized: "这篇里没有「\(sub)」"); return }
                reading = false
                jump = NoteJump(target: .sub(sub), n: (jump?.n ?? 0) + 1)
            }
            return
        }
        if let p = NotePaths.resolve(target, in: notes.markdownPaths, from: path) {
            if p == path {
                if !sub.isEmpty { reading = false; jump = NoteJump(target: .sub(sub), n: (jump?.n ?? 0) + 1) }
                return
            }
            if !sub.isEmpty { notes.pendingJump[p] = sub }
            nav.append(.note(p))
            return
        }
        if let f = notes.attachment(for: target) {
            // 网页 / SVG 在 App 里打开（脚本能运行）；其他附件用系统预览（离线可用，能分享、标注）
            if WebPreview.isWebFile(f.path), let page = WebPreview.page(forFile: notes.url(f.path)) { webPage = WebPage(html: page, title: f.name) }
            else if NotePaths.isDocument(f.path) { nav.append(.network(NotePaths.documentScreen(f.path), f.name)) }
            else { previewFile = notes.url(f.path) }
            return
        }
        // 不存在：弹出新建页面（写了文件夹就放那里，否则按模板类型或当前文件夹），上级默认是这篇
        guard let norm = NotePaths.normalize(target) else { return }
        let dir = NotePaths.parent(norm)
        newPage = NewPageInit(name: NotePaths.baseName(norm), folder: dir.isEmpty ? NotePaths.parent(path) : dir, lockFolder: !dir.isEmpty)
    }

    /// 图片引用 → 地址：网址原样；否则先按附件名找，再按相对这篇笔记的路径找
    private func imageURL(_ src: String) -> URL? {
        if let u = URL(string: src), let scheme = u.scheme?.lowercased() {
            return scheme == "http" || scheme == "https" ? u : nil
        }
        let raw = src.removingPercentEncoding ?? src
        guard NotePaths.isImage(raw) || (raw as NSString).pathExtension.lowercased() == "svg" else { return nil }
        if let f = notes.attachment(for: raw) { return notes.url(f.path) }
        if let p = NotePaths.normalize(NotePaths.join(NotePaths.parent(path), raw)), notes.items.contains(where: { $0.path == p }) {
            return notes.url(p)
        }
        return nil
    }

    /// 阅读模式里的嵌入：图片或网页 / SVG 附件

    /// ![[页面.html]] / ![[图.svg]] → 附件的文件地址（阅读模式里显示成网页预览）
    private func webURL(_ src: String) -> URL? {
        let raw = src.removingPercentEncoding ?? src
        guard WebPreview.isWebFile(raw), let f = notes.attachment(for: raw) else { return nil }
        return notes.url(f.path)
    }

    /// 编辑器里的 ![[页面.html]] / ![[图.svg]]：要显示的网页和标题
    private func webContent(_ target: String) -> (html: String, title: String)? {
        guard let u = webURL(target), let page = WebPreview.page(forFile: u) else { return nil }
        return (page, u.lastPathComponent)
    }

    /// 「[[目标#」补全用：目标笔记的内容
    private func linkedContent(_ target: String) -> (text: String, path: String, isSelf: Bool)? {
        if target.isEmpty { return (text, path, true) }
        guard let p = NotePaths.resolve(target, in: notes.markdownPaths, from: path) else { return nil }
        if p == path { return (text, path, true) }
        return (notes.read(p), p, false)
    }

    /// ![[笔记#标题]] 嵌入的内容：整篇（去掉属性）、某一节或某一段
    private func embedContent(_ target: String) -> (title: String, markdown: String)? {
        let parts = target.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let name = parts[0].trimmingCharacters(in: .whitespaces)
        let sub = parts.count > 1 ? parts[1] : nil
        guard !NotePaths.isImage(name), let src = linkedContent(name) else { return nil }
        if src.isSelf && sub == nil { return nil }   // 不嵌入自己整篇
        let title = NotePaths.baseName(src.path) + (sub.map { " › " + $0 } ?? "")
        guard let body = NoteStructure.extract(src.text, sub: sub) else { return (title, String(localized: "找不到「\(sub ?? "")」。")) }
        return (title, body)
    }

    private func insertPhoto() {
        guard let item = photoItem else { return }
        photoItem = nil
        Task {
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else { return }
                let jpeg = UIImage(data: data)?.jpegData(compressionQuality: 0.85) ?? data
                let name = try notes.saveAttachment(jpeg, preferredName: "\(notes.lang == .en ? "Image" : "图片") \(Date().formatted(.dateTime.year().month().day().hour().minute())).jpg", document: path)
                // 插在光标处（编辑器里插入，可以撤销）
                reading = false
                jump = NoteJump(target: .insert("![[\(name)]]\n"), n: (jump?.n ?? 0) + 1)
            } catch { errorText = String(localized: "插入图片失败：\(error.localizedDescription)") }
        }
    }

    /// 阅读模式：[[双链]] 变成可点的链接，![[图片]] 和相对路径的图片换成文件地址，去掉开头的属性
    /// 行尾的块 ID（阅读时不显示）
    private static let blockIdLine = try! NSRegularExpression(pattern: #"(?:^|[ \t])\^[A-Za-z0-9-]+[ \t]*$"#, options: [.anchorsMatchLines])
    private static let mdImage = try! NSRegularExpression(pattern: #"!\[([^\]\n]*)\]\(<?([^)\s>]+)>?\)"#)

    private static let calloutLine = try! NSRegularExpression(pattern: #"^(\s*>[ \t]?)\[!([A-Za-z-]+)\][+-]?[ \t]*(.*)$"#)
    private static let noteEmbedLine = try! NSRegularExpression(pattern: #"^\s*!\[\[([^\[\]\n|]+?)(?:\|[^\[\]\n]*)?\]\]\s*$"#)
    private static let highlightRe = try! NSRegularExpression(pattern: #"==(?=\S)(.+?)(?<=\S)=="#)
    private static let commentRe = try! NSRegularExpression(pattern: #"%%.*?%%"#)
    private static let footRefRe = try! NSRegularExpression(pattern: #"\[\^([^\]\s]+)\](?!:)"#)
    private static let footDefRe = try! NSRegularExpression(pattern: #"^\[\^([^\]\s]+)\]:[ \t]*(.*)$"#)

    private static func calloutIcon(_ type: String) -> String {
        switch type.lowercased() {
        case "tip", "hint", "important": return "💡"
        case "success", "check", "done": return "✅"
        case "question", "help", "faq": return "❓"
        case "warning", "caution", "attention": return "⚠️"
        case "failure", "fail", "missing", "danger", "error", "bug": return "⛔️"
        case "example": return "🧪"
        case "quote", "cite": return "❝"
        case "abstract", "summary", "tldr": return "📋"
        case "todo": return "☑️"
        default: return "ℹ️"
        }
    }

    private static func sub(_ re: NSRegularExpression, _ s: String, _ tpl: String) -> String {
        re.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: tpl)
    }

    /// 阅读模式的扩展语法：注释去掉、提示框、==高亮==、脚注挪到文末、嵌入笔记展开成引用（最多两层）
    static func expandExtensions(_ text: String, embed: (String) -> (title: String, markdown: String)?, depth: Int = 0) -> String {
        var out: [String] = []
        var notes: [(String, String)] = []
        var fence: String?
        var inComment = false
        for raw in text.components(separatedBy: "\n") {
            var line = raw
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let f = fence {
                if trimmed.hasPrefix(f) { fence = nil }
                out.append(line); continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") { fence = String(trimmed.prefix(3)); out.append(line); continue }
            // 注释
            if inComment {
                if let r = line.range(of: "%%") { inComment = false; line = String(line[r.upperBound...]); if line.trimmingCharacters(in: .whitespaces).isEmpty { continue } }
                else { continue }
            }
            line = sub(commentRe, line, "")
            if let r = line.range(of: "%%") { inComment = true; line = String(line[..<r.lowerBound]); if line.trimmingCharacters(in: .whitespaces).isEmpty { continue } }
            let lr = NSRange(location: 0, length: (line as NSString).length)
            // 脚注定义：挪到文末
            if let m = footDefRe.firstMatch(in: line, range: lr) {
                let ns = line as NSString
                notes.append((ns.substring(with: m.range(at: 1)), ns.substring(with: m.range(at: 2))))
                continue
            }
            // 嵌入笔记
            if depth < 2, line.contains("![["), let m = noteEmbedLine.firstMatch(in: line, range: lr) {
                let target = (line as NSString).substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespaces)
                if let c = embed(target) {
                    let inner = expandExtensions(c.markdown, embed: embed, depth: depth + 1)
                    out.append("> **\(c.title)**")
                    out.append(">")
                    out.append(contentsOf: inner.components(separatedBy: "\n").map { $0.isEmpty ? ">" : "> " + $0 })
                    out.append("")
                    continue
                }
            }
            // 提示框
            if let m = calloutLine.firstMatch(in: line, range: lr) {
                let ns = line as NSString
                let type = ns.substring(with: m.range(at: 2))
                var title = ns.substring(with: m.range(at: 3))
                if title.isEmpty { title = type.prefix(1).uppercased() + type.dropFirst().lowercased() }
                line = ns.substring(with: m.range(at: 1)) + "**\(calloutIcon(type)) \(title)**"
            }
            line = sub(highlightRe, line, "<mark>$1</mark>")
            line = sub(footRefRe, line, "<sup>[$1]</sup>")
            out.append(line)
        }
        if !notes.isEmpty {
            out.append(contentsOf: ["", "---", "", "**\(String(localized: "脚注"))**", ""])
            for (k, v) in notes { out.append("- **[\(k)]** \(v)") }
        }
        return out.joined(separator: "\n")
    }

    static func readable(_ text: String, imageURL: (String) -> URL? = { _ in nil }, embed: (String) -> (title: String, markdown: String)? = { _ in nil }) -> String {
        var t = Self.blockIdLine.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: "")
        if t.hasPrefix("---\n"), let end = t.range(of: "\n---", range: t.index(t.startIndex, offsetBy: 4)..<t.endIndex) {
            t = String(t[end.upperBound...]).trimmingCharacters(in: .newlines)
        }
        t = expandExtensions(t, embed: embed)
        // 段落后面缩进的待办 / 列表各占一行（不然 CommonMark 把它们当成段落的续行，挤成一行）
        t = NotePDF.listLines(t)
        let ns = t as NSString
        var out = ""
        var last = 0
        for m in NotePaths.wikiRegex.matches(in: t, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            let inner = ns.substring(with: m.range(at: 2))
            let parts = inner.split(separator: "|", maxSplits: 1).map(String.init)
            let target = parts[0].split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? parts[0]
            let label = parts.count > 1 ? parts[1] : parts[0].replacingOccurrences(of: "#^", with: " › ^").replacingOccurrences(of: "#", with: " › ")
            // 链接里保留「#标题」，点了跳过去
            let enc = parts[0].addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? parts[0]
            if ns.substring(with: m.range(at: 1)) == "!" {
                if let u = imageURL(target.trimmingCharacters(in: .whitespaces)) {
                    let alt = parts.count > 1 && Int(parts[1]) == nil ? parts[1] : ""
                    out += "![\(alt)](<\(u.absoluteString)>)"
                } else {
                    out += "[\(label)](ardelva-note:\(enc))"
                }
            } else {
                out += "[\(label)](ardelva-note:\(enc))"
            }
            last = m.range.location + m.range.length
        }
        out += ns.substring(from: last)
        // ![说明](相对路径) → 文件地址
        let o = out as NSString
        var result = ""
        last = 0
        for m in Self.mdImage.matches(in: out, range: NSRange(location: 0, length: o.length)) {
            let src = o.substring(with: m.range(at: 2))
            guard URL(string: src)?.scheme == nil, let u = imageURL(src) else { continue }
            result += o.substring(with: NSRange(location: last, length: m.range.location - last))
            result += "![\(o.substring(with: m.range(at: 1)))](<\(u.absoluteString)>)"
            last = m.range.location + m.range.length
        }
        return result + o.substring(from: last)
    }
}

/// 反向链接框要看的那一项（sheet(item:) 用）
struct BacklinkTarget: Identifiable { var path: String; var id: String { path } }

struct BacklinksSheet: View {
    let path: String
    var onOpen: (String) -> Void
    @Environment(NotesStore.self) private var notes
    /// 后台查出来的结果；nil 是还在查
    @State private var found: [NotesStore.Backlink]?

    var body: some View {
        NavigationStack {
            let links = found ?? []
            List { Group {
                if found == nil {
                    ProgressView().frame(maxWidth: .infinity)
                } else if links.isEmpty {
                    Text(path.lowercased().hasSuffix(".md")
                         ? String(localized: "还没有其他笔记链接到这里。在别的笔记里写 [[\(NotePaths.baseName(path))]] 就会出现在这里。")
                         : String(localized: "还没有笔记引用这个附件。在笔记里写 [[\((path as NSString).lastPathComponent)]] 或 ![[\((path as NSString).lastPathComponent)]] 就会出现在这里。"))
                        .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
                }
                ForEach(links) { b in
                    Button { onOpen(b.path) } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(NotePaths.baseName(b.path)).appFont(.body, weight: .medium).foregroundStyle(Theme.ink)
                            ForEach(b.lines, id: \.self) { Text($0).appFont(.footnote).foregroundStyle(Theme.secondaryInk).lineLimit(2) }
                        }
                    }
                }
            }.listRowBackground(Theme.surface)
            }.canvasBackground()
            .navigationTitle("反向链接")
            .navigationBarTitleDisplayMode(.inline)
            .task(id: path) { found = await notes.backlinks(to: path) }
        }
    }
}

// MARK: - 存为笔记

struct SaveToNoteSheet: View {
    let text: String
    /// 一起存进笔记「附件」并嵌入的生成文件（图表、网页…）
    var files: [OutputFile] = []
    /// 单个代码块 / 文件：附件（和预览截图）在保存时生成，text 只用来预览
    var clip: NoteClip? = nil
    let conversationTitle: String
    let conversationID: UUID?
    @Environment(NotesStore.self) private var notes
    @Environment(CloudSession.self) private var cloud
    @State private var busy = false
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var mode = 0
    @State private var title = ""
    @State private var folder = "AI 对话"
    @State private var target: String?
    @State private var filter = ""
    @State private var errorText: String?
    @State private var saved: String?
    /// 追加时附件叫什么（新建时用标题）
    @State private var clipName = ""

    var body: some View {
        NavigationStack {
            Form { Group {
                Picker("方式", selection: $mode) {
                    Text("新建笔记").tag(0)
                    Text("追加到已有").tag(1)
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                if mode == 0 {
                    Section("标题") { TextField("标题", text: $title) }
                    Section("文件夹") {
                        Picker("文件夹", selection: $folder) {
                            Text("最外层").tag("")
                            ForEach(Array(Set(notes.folders + [notes.folder(.aiChats)])).sorted(), id: \.self) { Text($0).tag($0) }
                        }
                    }
                } else {
                    if clip != nil {
                        Section("附件名称") { TextField("附件名称", text: $clipName) }
                    }
                    Section {
                        TextField("搜索笔记", text: $filter)
                        ForEach(notes.markdownPaths.filter { filter.isEmpty || $0.localizedCaseInsensitiveContains(filter) }.prefix(50), id: \.self) { p in
                            Button { target = p } label: {
                                HStack {
                                    VStack(alignment: .leading) {
                                        Text(NotePaths.baseName(p)).foregroundStyle(Theme.ink)
                                        Text(p).appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                                    }
                                    Spacer()
                                    if target == p { Image(systemName: "checkmark").foregroundStyle(.tint) }
                                }
                            }
                        }
                    }
                }
                Section {
                    Text(text).appFont(clip == nil ? .footnote : .caption).foregroundStyle(Theme.secondaryInk).lineLimit(6)
                    ForEach(files) { f in
                        Label(f.filename, systemImage: "paperclip").appFont(.footnote).foregroundStyle(Theme.secondaryInk)
                    }
                } header: { Text("内容预览") } footer: { if let clip { Text(clip.label) } }
            }.listRowBackground(Theme.surface)
            }.canvasBackground()
            .navigationTitle(clip == nil ? String(localized: "存为笔记") : String(localized: "存到笔记"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if busy { ProgressView() }
                    else { Button("保存") { save() }.disabled(mode == 0 ? title.trimmingCharacters(in: .whitespaces).isEmpty : target == nil) }
                }
            }
            .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
            .alert("已存为笔记", isPresented: Binding(get: { saved != nil }, set: { if !$0 { saved = nil; dismiss() } })) {
                Button("打开") {
                    if let s = saved { notes.openPath = s; store.selectedTab = .notes }
                    saved = nil
                    dismiss()
                }
                Button("好", role: .cancel) { saved = nil; dismiss() }
            } message: { Text("保存在「\(saved ?? "")」，也会进入助理的知识库。") }
            .onAppear {
                // 默认文件夹按笔记内容的语言（英文账号是 AI chats，已有「AI 对话」时接着用它）
                if folder == "AI 对话" { folder = notes.folder(.aiChats) }
                if let clip, title.isEmpty {
                    title = clip.defaultName
                    clipName = clip.defaultName
                }
                if title.isEmpty {
                    title = text.replacingOccurrences(of: #"^#+\s*"#, with: "", options: .regularExpression)
                        .split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }.map { String($0.prefix(40)) } ?? conversationTitle
                }
            }
        }
    }

    private func save() {
        busy = true
        Task { @MainActor in
            defer { busy = false }
            // 生成的文件复制进「附件」，正文后面写 ![[文件名]] 嵌入
            var body = text.trimmingCharacters(in: .whitespacesAndNewlines)
            do {
                if let clip {
                    body = try await clip.build(name: mode == 0 ? title : clipName, notes: notes, cloud: cloud)
                } else {
                    for name in await attachFiles() { body += "\n\n![[\(name)]]" }
                }
                if mode == 0 {
                    saved = try notes.saveFromChat(text: body, title: title.trimmingCharacters(in: .whitespaces), folder: folder,
                                                   conversationTitle: conversationTitle, conversationID: conversationID)
                } else if let target {
                    try notes.append(to: target, text: body, conversationTitle: conversationTitle)
                    saved = target
                }
            } catch { errorText = error.localizedDescription }
        }
    }

    /// 把生成的文件存进笔记附件（云端的先下载），返回附件名
    private func attachFiles() async -> [String] {
        var names: [String] = []
        for f in files {
            var url = f.url
            if !FileManager.default.fileExists(atPath: url.path), f.remoteKey != nil {
                do { url = try await cloud.download(f) } catch { continue }
            }
            guard let data = try? Data(contentsOf: url) else { continue }
            do {
                let name = try notes.saveAttachment(data, preferredName: f.filename)
                if !names.contains(name) { names.append(name) }
            } catch { continue }
        }
        return names
    }
}

// MARK: - 大纲

struct OutlineSheet: View {
    let text: String
    var onJump: (Int) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let hs = NoteStructure.parse(text).headings
        let minLevel = hs.map(\.level).min() ?? 1
        NavigationStack {
            List { Group {
                if hs.isEmpty {
                    Text("这篇还没有标题。用 # 开头的行写标题，就会出现在这里。").appFont(.footnote).foregroundStyle(Theme.tertiaryInk)
                }
                ForEach(Array(hs.enumerated()), id: \.offset) { _, h in
                    Button { onJump(h.from) } label: {
                        Text(h.text.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: ""))
                            .appFont(.body, weight: h.level <= minLevel ? .semibold : .regular)
                            .foregroundStyle(h.level <= minLevel ? Theme.ink : Theme.secondaryInk)
                            .lineLimit(2)
                            .padding(.leading, CGFloat(h.level - minLevel) * 16)
                    }
                }
            }.listRowBackground(Theme.canvas)
            }
            .listStyle(.plain).canvasBackground()
            .navigationTitle("大纲")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        }
    }
}

// MARK: - 快速打开

/// 模糊匹配打分（和网页的 fuzzyScore 一致）：连续命中、命中开头、命中词首分高；没命中返回 -1
func fuzzyScore(_ query: String, _ text: String) -> Int {
    let t = Array(text.lowercased())
    var total = 0
    for term in query.lowercased().split(whereSeparator: { $0.isWhitespace }) {
        let tl = text.lowercased()
        if let r = tl.range(of: term) {
            let at = tl.distance(from: tl.startIndex, to: r.lowerBound)
            total += 100 - min(at, 50) + (at == 0 ? 50 : 0) + term.count * 4
            continue
        }
        var i = 0, score = 0, last = -2
        for ch in term {
            guard let j = t[i...].firstIndex(of: ch) else { return -1 }
            score += j == last + 1 ? 6 : 1
            if j == 0 || " /_-（(".contains(t[j - 1]) { score += 4 }
            last = j
            i = j + 1
            if i > t.count { return -1 }
        }
        total += score
    }
    return total
}

struct QuickOpenSheet: View {
    var onOpen: (String) -> Void
    @Environment(NotesStore.self) private var notes
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var webPage: NoteDetailView.WebPage?
    @State private var previewFile: URL?
    private struct DocumentFile: Identifiable { let path: String; var id: String { path } }
    @State private var document: DocumentFile?
    @State private var errorText: String?
    @FocusState private var focused: Bool

    private struct Hit: Identifiable { var path: String; var title: String; var sub: String?; var id: String { path + (sub ?? "") } }

    private var hits: [Hit] {
        let q = query.trimmingCharacters(in: .whitespaces)
        let files = notes.items.filter { !$0.isDir }
        let recent = notes.recent
        let rank = Dictionary(recent.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        if q.isEmpty {
            let byRecent = files.sorted { a, b in
                let ra = rank[a.path], rb = rank[b.path]
                if ra != nil || rb != nil { return (ra ?? .max) < (rb ?? .max) }
                return a.modified > b.modified
            }
            return byRecent.prefix(60).map { Hit(path: $0.path, title: $0.displayName, sub: NotePaths.parent($0.path).isEmpty ? nil : $0.path) }
        }
        var scored: [(Hit, Int)] = []
        for f in files {
            var best = fuzzyScore(q, f.displayName) * 2
            var alias: String?
            if f.isMarkdown {
                for a in notes.aliases(f) { let s = fuzzyScore(q, a) * 2; if s > best { best = s; alias = a } }
            }
            best = max(best, fuzzyScore(q, f.path))
            guard best >= 0 else { continue }
            best += rank[f.path].map { 30 - min($0, 30) } ?? 0
            best += f.isMarkdown ? 5 : 0
            scored.append((Hit(path: f.path, title: alias ?? f.displayName, sub: alias.map { _ in String(localized: "别名 · \(f.path)") } ?? (NotePaths.parent(f.path).isEmpty ? nil : f.path)), best))
        }
        return scored.sorted { $0.1 > $1.1 }.prefix(60).map(\.0)
    }

    var body: some View {
        NavigationStack {
            List { Group {
                let q = query.trimmingCharacters(in: .whitespaces)
                ForEach(hits) { h in
                    Button { open(h.path) } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Label(h.title, systemImage: NotePaths.isMarkdown(h.path) ? "doc.text" : "paperclip").appFont(.body).foregroundStyle(Theme.ink)
                            if let s = h.sub { Text(s).appFont(.caption).foregroundStyle(Theme.tertiaryInk) }
                        }
                    }
                }
                if !q.isEmpty && !notes.markdownPaths.contains(where: { NotePaths.baseName($0).lowercased() == q.lowercased() }) {
                    Button { create(q) } label: { Label("新建「\(q)」", systemImage: "square.and.pencil") }
                }
            }.listRowBackground(Theme.canvas)
            }
            .listStyle(.plain).canvasBackground()
            .safeAreaInset(edge: .top) {
                TextField("查找或新建笔记…", text: $query)
                    .textFieldStyle(.roundedBorder)
                    .focused($focused)
                    .submitLabel(.go)
                    .onSubmit { if let h = hits.first { open(h.path) } else if !query.isEmpty { create(query) } }
                    .padding(.horizontal, 16).padding(.vertical, 8)
                    .background(.bar)
            }
            .fullScreenCover(item: $webPage, onDismiss: { dismiss() }) { p in WebPreviewScreen(html: p.html, title: p.title) }
            .quickLookPreview($previewFile)
            .onChange(of: previewFile) { old, new in if old != nil && new == nil { dismiss() } }
            .fullScreenCover(item: $document, onDismiss: { dismiss() }) { d in
                NavigationStack {
                    WebScreenView(path: NotePaths.documentScreen(d.path), title: NotePaths.baseName(d.path))
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { document = nil } } }
                }
            }
            .navigationTitle("快速打开")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } } }
            .onAppear { focused = true }
            .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
        }
    }

    private func open(_ p: String) {
        if NotePaths.isMarkdown(p) { onOpen(p) }
        else if WebPreview.isWebFile(p), let page = WebPreview.page(forFile: notes.url(p)) { webPage = NoteDetailView.WebPage(html: page, title: NotePaths.baseName(p)) }
        else if NotePaths.isDocument(p) { document = DocumentFile(path: p) }
        else { previewFile = notes.url(p) }
    }

    private func create(_ name: String) {
        guard let norm = NotePaths.normalize(name.trimmingCharacters(in: .whitespaces)) else { return }
        do {
            let p = try notes.create(in: NotePaths.parent(norm), title: NotePaths.baseName(norm), content: "# \(NotePaths.baseName(norm))\n\n")
            onOpen(p)
        } catch { errorText = error.localizedDescription }
    }
}

/// 打开原文或冲突副本时页面顶上的提示：有 N 个冲突副本，点「合并」预览后并回原文、删掉副本（网页 ui/notes/ConflictMerge.tsx 同一套）
struct ConflictCopiesBar: View {
    let path: String
    let notes: NotesStore
    /// 原文正开着时编辑器里的内容
    let currentText: () -> String
    /// 原文正开着：把合并结果写进编辑器（可以撤销）
    let applyToOpen: (String) -> Void
    /// 看的是副本：合并后打开原文
    let openOriginal: (String) -> Void
    @State private var preview: Preview?
    @State private var errorText: String?

    struct Preview: Identifiable {
        let id = UUID()
        let original: String
        let before: String
        let after: String
        let copies: [String]
    }

    private var original: String { NotePaths.conflictOriginal(path) ?? path }
    private var copies: [String] {
        let key = NotePaths.key(original)
        return notes.items.filter { $0.isMarkdown && NotePaths.conflictOriginal($0.path).map(NotePaths.key) == key }.map(\.path).sorted()
    }

    var body: some View {
        let copies = self.copies
        if !copies.isEmpty, notes.exists(original) {
            HStack(spacing: 10) {
                Image(systemName: "doc.on.doc").foregroundStyle(Theme.warn)
                Text(path == original ? String(localized: "这篇有 \(copies.count) 个冲突副本") : String(localized: "这是「\(NotePaths.baseName(original))」的冲突副本"))
                    .appFont(.caption).foregroundStyle(Theme.secondaryInk).lineLimit(2)
                Spacer(minLength: 0)
                Button("合并") { build(copies) }.buttonStyle(.bordered).controlSize(.small)
            }
            .padding(.horizontal, 16).padding(.vertical, 8)
            .background(.bar)
            .sheet(item: $preview) { p in sheet(p) }
            .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
        }
    }

    private func build(_ copies: [String]) {
        let before = path == original ? currentText() : notes.read(original)
        let after = NoteMerge.absorbCopies(before, copies.map { ($0, notes.read($0)) })
        preview = Preview(original: original, before: before, after: after, copies: copies)
    }

    private func sheet(_ p: Preview) -> some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text("同一处取写得最完整的版本，副本里多出来的内容补进原文，原文里有的不会删。下面是原文会有的改动；副本移进回收站，30 天内可以恢复。")
                        .appFont(.footnote).foregroundStyle(Theme.secondaryInk)
                    if p.before == p.after {
                        Text("副本里的内容原文都有了，直接删掉副本就行。").appFont(.subheadline)
                    } else {
                        let b = p.before.components(separatedBy: "\n")
                        ForEach(Array(NoteMerge.diff(b, p.after.components(separatedBy: "\n")).enumerated()), id: \.offset) { _, h in
                            VStack(alignment: .leading, spacing: 2) {
                                ForEach(Array(b[h.start..<h.end].enumerated()), id: \.offset) { _, l in
                                    Text("− " + l).strikethrough().foregroundStyle(Theme.danger)
                                }
                                ForEach(Array(h.lines.enumerated()), id: \.offset) { _, l in
                                    Text("+ " + l).foregroundStyle(Theme.ok)
                                }
                            }
                            .appFont(.footnote).frame(maxWidth: .infinity, alignment: .leading)
                            .padding(8).background(Theme.card, in: RoundedRectangle(cornerRadius: Theme.Radius.md))
                        }
                    }
                }
                .padding(16)
            }
            .navigationTitle("合并冲突副本")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { preview = nil } }
                ToolbarItem(placement: .confirmationAction) { Button("合并") { accept(p) } }
            }
        }
    }

    private func accept(_ p: Preview) {
        do {
            if path == p.original {
                guard currentText() == p.before else { errorText = String(localized: "原文在这期间改过了，请关掉再合并一次"); preview = nil; return }
                if p.after != p.before { applyToOpen(p.after) }
            } else if p.after != p.before {
                guard notes.read(p.original) == p.before else { errorText = String(localized: "原文在这期间改过了，请关掉再合并一次"); preview = nil; return }
                try notes.write(p.original, p.after)
            }
            for c in p.copies where c != path { try notes.delete(c) }
            preview = nil
            if path != p.original {
                try notes.delete(path)
                openOriginal(p.original)
            }
        } catch {
            errorText = error.localizedDescription
            preview = nil
        }
    }
}
