import SwiftUI

// 知识库的结构（和网页 server/web/ui/Sidebar.tsx、KnowledgeAdmin.tsx 一致）：
// 「文档」是文件树，「表格」是云端的表格，底部固定「模板」「技能」入口，各有自己的管理页。
// 模板和技能还是知识库里的普通文件夹（同步、历史版本、助理都照常用），只是不在「文档」文件树里列出。

extension NotesStore {
    /// 模板文件夹和技能文件夹（不在「文档」树里列出）
    func specialFolders(_ s: NoteTemplates.Settings) -> [String] {
        [s.templateFolder, folder(.skills)].filter { !$0.isEmpty }
    }

    /// 路径是不是在模板或技能文件夹里（或就是它）
    func isSpecial(_ path: String, _ s: NoteTemplates.Settings) -> Bool {
        isSpecial(path, keys: specialKeys(s))
    }

    /// 模板、技能文件夹（比较用的写法）。找技能文件夹要看一遍全部笔记：列表里逐项判断时先算好这个，
    /// 不然每一项都要看一遍全部笔记，笔记多了列表一刷新就卡一秒多
    func specialKeys(_ s: NoteTemplates.Settings) -> [String] {
        specialFolders(s).map(NotePaths.key)
    }

    func isSpecial(_ path: String, keys: [String]) -> Bool {
        guard !keys.isEmpty else { return false }
        let p = NotePaths.key(path)
        return keys.contains { p == $0 || p.hasPrefix($0 + "/") }
    }
}

// MARK: - 表格清单（侧栏和知识库根目录用）

/// 云端的表格清单：GET /api/tables，表格变了（.tablesChanged）重新取
@MainActor @Observable
final class TableListStore {
    static let shared = TableListStore()
    struct Entry: Decodable, Identifiable, Hashable {
        struct Membership: Decodable, Hashable { var id: String; var name: String; var position: Int; var folder: String? }
        var id: String
        var name: String
        var workbook: Membership?
    }
    var books: [Entry] {
        var seen = Set<String>()
        return tables.sorted { ($0.workbook?.position ?? 0) < ($1.workbook?.position ?? 0) }.compactMap { item in
            guard let book = item.workbook else { return item }
            guard seen.insert(book.id).inserted else { return nil }
            var first = item
            first.name = book.name
            return first
        }
    }
    private struct List: Decodable { var tables: [Entry] }

    private(set) var tables: [Entry] = []
    private(set) var loaded = false
    private var observer: NSObjectProtocol?
    private var loading = false
    private var refreshPending = false

    private init() {
        observer = NotificationCenter.default.addObserver(forName: .tablesChanged, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in await self?.refresh() }
        }
    }

    func refresh() async {
        if loading { refreshPending = true; return }
        loading = true
        defer { loading = false }
        repeat {
            refreshPending = false
            let (status, json) = await TablesBridge.forward(method: "GET", path: "/tables", body: nil, base64: nil)
            if !refreshPending, status == 200, let data = json.data(using: .utf8),
               let list = try? JSONDecoder().decode(List.self, from: data) {
                tables = list.tables
                loaded = true
            }
        } while refreshPending
    }
}

// MARK: - 知识库根目录上方的入口（手机上没有侧栏，从这里进）

struct LibraryTabPicker: View {
    @Environment(LibraryWorkspace.self) private var workspace: LibraryWorkspace?
    @Environment(NotesStore.self) private var notes
    var body: some View {
        Picker("显示", selection: Binding(get: { notes.library.tab }, set: { value in
            notes.library.tab = value
            if let workspace {
                switch workspace.current {
                case .room(let id, _): workspace.request = .room(id: id, folder: "")
                default: workspace.request = .root
                }
            }
        })) {
            Text("文件").tag("files")
            Text("表格").tag("tables")
            Text("标签").tag("tags")
        }.pickerStyle(.segmented)
    }
}

/// Shared by the compact library and the iPad / Catalyst sidebar.
struct LibraryPicker: View {
    @Environment(NotesStore.self) private var notes
    @Environment(CloudSession.self) private var cloud
    @Environment(LibraryWorkspace.self) private var workspace: LibraryWorkspace?
    let catalog: LibraryCatalog
    let go: (NotesRoute) -> Void

    @State private var showingPacks = false
    @State private var confirmingLink = false
    private var selection: LibraryMembership.Organization? { catalog.selected(notes.library) }
    private func title(_ org: LibraryMembership.Organization) -> String {
        catalog.organizations.count == 1 ? String(localized: "企业知识库") : org.name
    }
    private var personal: String { String(localized: "个人知识库") }
    private var name: String { selection.map { title($0) } ?? personal }

    private var status: (symbol: String, color: Color, label: String) {
        if selection != nil { return ("cloud", Theme.secondaryInk, "") }
        if notes.deviceOnly { return ("internaldrive", Theme.secondaryInk, String(localized: "本机")) }
        if notes.migrationAccount != nil { return ("icloud.and.arrow.up", Theme.warn, String(localized: "确认同步本机资料")) }
        if notes.pendingMassDelete != nil { return ("exclamationmark.icloud", Theme.warn, String(localized: "确认批量删除")) }
        if notes.isSyncing { return ("arrow.triangle.2.circlepath.icloud", Theme.action, String(localized: "正在同步")) }
        if notes.syncFailure != nil { return ("exclamationmark.icloud", Theme.danger, String(localized: "同步失败")) }
        if notes.pendingSyncCount(organization: nil) != nil || !notes.blockedPaths.isEmpty {
            return ("icloud.and.arrow.up", Theme.warn, String(localized: "待同步"))
        }
        if notes.lastSync != nil { return ("checkmark.icloud", Theme.ok, String(localized: "已同步")) }
        return ("cloud", Theme.secondaryInk, String(localized: "待同步"))
    }

    var body: some View {
        HStack(spacing: 3) {
            if catalog.organizations.isEmpty {
                heading
            } else {
                Menu {
                    Button { showingPacks = true } label: { Label("知识包", systemImage: "books.vertical") }
                    Picker("选择知识库", selection: Binding<String>(
                        get: { selection?.id ?? "" },
                        set: { value in
                            notes.library.organization = value.isEmpty ? nil : value
                            workspace?.openFiles(in: notes.library)
                        }
                    )) {
                        Text(personal).tag("")
                        ForEach(catalog.organizations) { org in Text(title(org)).tag(org.id) }
                    }
                } label: { heading }
                .menuIndicator(.hidden)
                .sheet(isPresented: $showingPacks) { ReadingPackShelf() }
                .accessibilityLabel("选择知识库")
                .accessibilityValue(Text(selection == nil ? name + "，" + status.label : name))
                .help(selection == nil ? status.label : name)
            }
            if selection == nil && notes.migrationAccount != nil {
                Button { confirmingLink = true } label: {
                    Label("确认同步本机资料", systemImage: "icloud.and.arrow.up")
                        .appFont(.footnote).foregroundStyle(Theme.warn)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .confirmationDialog("将本机文档、附件和表格与当前账号合并？共用账号请勿继续。", isPresented: $confirmingLink, titleVisibility: .visible) {
                    Button("确认同步本机资料") {
                        Task {
                            do { try await notes.linkPersonalLibrary() }
                            catch { if !NotesStore.isCancelled(error) { notes.syncError = error.localizedDescription } }
                        }
                    }
                }
            }
            if catalog.failed.contains("") {
                Button {
                    Task { await catalog.load(cloud.api, preferred: notes.library.organization) }
                } label: { Image(systemName: "arrow.clockwise").accessibilityLabel("重试") }
            }
            if let org = selection {
                let path = "/spaces?org=" + org.id
                NetworkLibraryLink(path: path, title: name) {
                    Image(systemName: "arrow.up.right").foregroundStyle(Theme.secondaryInk)
                        .frame(width: workspace == nil ? 38 : 26, height: workspace == nil ? 42 : 28)
                        .contentShape(Rectangle()).accessibilityLabel("空间概览").help("空间概览")
                }
                NetworkLibraryLink(path: path + "&tab=templates", title: String(localized: "企业模板")) {
                    LibraryShortcut(kind: .templates)
                }
                NetworkLibraryLink(path: path + "&tab=skills", title: String(localized: "企业技能")) {
                    LibraryShortcut(kind: .skills)
                }
            } else {
                Button { go(.templates) } label: { LibraryShortcut(kind: .templates) }
                Button { go(.skills) } label: { LibraryShortcut(kind: .skills) }
            }
        }.buttonStyle(.plain)
    }

    private var heading: some View {
        HStack(spacing: 6) {
            Image(systemName: status.symbol)
                .foregroundStyle(status.color)
                .frame(width: 22)
                .accessibilityLabel(Text(status.label))
                .help(status.label)
            Text(name).appFont(.subheadline, weight: .semibold).lineLimit(1)
                .minimumScaleFactor(0.85).foregroundStyle(Theme.ink)
            Spacer(minLength: 0)
            if !catalog.organizations.isEmpty {
                Image(systemName: "chevron.down").appFont(.caption2).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 8)
        .frame(maxWidth: .infinity, minHeight: workspace == nil ? 42 : 32)
        .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: Theme.Radius.lg))
        .contentShape(Rectangle())
    }
}

struct PersonalUnfiled<LooseRow: View>: View {
    var excludeReadme = false
    @Environment(NotesStore.self) private var notes
    @ViewBuilder var looseRow: (NotesStore.Item) -> LooseRow

    var body: some View {
        let loose = notes.children(of: "").filter { !$0.isDir && !(excludeReadme && $0.isReadme) }
        if !loose.isEmpty {
            Button { notes.library.toggle("personal/unfiled") } label: {
                Label("未归档", systemImage: "number")
            }.buttonStyle(.plain)
            if notes.library.expanded("personal/unfiled") { ForEach(loose) { item in looseRow(item) } }
        }
    }
}

struct PersonalLibraryTags<LooseRow: View>: View {
    @Environment(NotesStore.self) private var notes
    let open: (String) -> Void
    @ViewBuilder var looseRow: (NotesStore.Item) -> LooseRow

    var body: some View {
        PersonalUnfiled { item in looseRow(item) }
        ForEach(notes.allTags().keys.sorted(), id: \.self) { name in
            let key = "personal/tag/" + name
            Button { notes.library.toggle(key) } label: { Label(name, systemImage: "number") }
                .buttonStyle(.plain)
            if notes.library.expanded(key) { links(notes.notes(withTag: name)) }
        }
    }

    private func links(_ items: [NotesStore.Item]) -> some View {
        ForEach(items.filter { $0.isMarkdown }) { item in
            Button { open(item.path) } label: { Label(item.displayName, systemImage: "doc.text").lineLimit(1) }
                .padding(.leading, 16).buttonStyle(.plain)
        }
    }
}

struct LibraryTables: View {
    let open: (String) -> Void
    private var tables: TableListStore { .shared }
    @State private var folder = ""

    var body: some View {
        let books = tables.books
        let prefix = folder.isEmpty ? "" : folder + "/"
        let directories = Set(books.compactMap { book -> String? in
            guard let path = book.workbook?.folder, path.hasPrefix(prefix) else { return nil }
            return path.dropFirst(prefix.count).split(separator: "/").first.map { String($0) }
        })
        Button { open("/tables") } label: { Label("表格", systemImage: "tablecells") }
            .task { await tables.refresh() }
        if !folder.isEmpty {
            Button {
                folder = folder.split(separator: "/").dropLast().joined(separator: "/")
            } label: { Label(folder, systemImage: "chevron.left") }
        }
        ForEach(directories.sorted(), id: \.self) { name in
            Button { folder = prefix + name } label: { Label(name, systemImage: "folder") }
        }
        ForEach(books.filter { ($0.workbook?.folder ?? "") == folder }) { table in
            Button { open("/tables/" + table.id) } label: { Label(table.name, systemImage: "tablecells") }
        }
    }
}

struct LibraryShortcut: View {
    enum Kind { case templates, skills }
    let kind: Kind
    @Environment(LibraryWorkspace.self) private var workspace: LibraryWorkspace?

    var body: some View {
        let label = kind == .templates ? String(localized: "模板") : String(localized: "技能")
        let size: CGFloat = workspace == nil ? 42 : 28
        Image(systemName: kind == .templates ? "rectangle.3.group" : "puzzlepiece.extension")
            .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
            .frame(width: size, height: size).contentShape(Rectangle())
            .accessibilityLabel(label).help(label)
    }
}

// MARK: - 模板管理

/// 模板：模板文件夹里的笔记。显示类型（属性 type）、默认放哪（属性「文件夹」）、哪个是日记模板；可以新建、删除、补回默认模板
struct TemplatesManagerView: View {
    /// 打开一篇模板（编辑）
    let open: (String) -> Void
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @State private var confirmDelete: NotesStore.Item?
    @State private var errorText: String?
    @State private var notice: String?
    @State private var showSettings = false
    @State private var busy = false

    private var settings: NoteTemplates.Settings { NoteTemplates.settings(store.settings) }

    var body: some View {
        let s = settings
        let list = notes.templates(s)
        List { Group {
            Section {
                ForEach(list) { it in
                    Button { open(it.path) } label: { row(it, s) }
                        .buttonStyle(.plain)
                        .swipeActions {
                            Button(role: .destructive) { confirmDelete = it } label: { Label("删除", systemImage: "trash") }
                        }
                        .contextMenu {
                            Button("编辑", systemImage: "pencil") { open(it.path) }
                            Button("删除", systemImage: "trash", role: .destructive) { confirmDelete = it }
                        }
                }
            } footer: {
                Text("新建页面时按类型选一个模板，内容照着它生成。模板就是知识库「\(s.templateFolder)」文件夹里的笔记：属性 type 是页面类型，「文件夹」是这类页面默认放在哪；正文可以用 {{title}}、{{date}}、{{cursor}} 等变量。模板不会出现在「文档」里。")
                    .appFont(.footnote)
            }
            if let notice {
                Section { Text(notice).appFont(.footnote).foregroundStyle(.secondary) }
            }
        }.listRowBackground(Theme.surface)
        }.canvasBackground()
        .overlay {
            if list.isEmpty {
                ContentUnavailableView {
                    Label("还没有模板", systemImage: "square.on.square.dashed")
                } description: {
                    Text("点右上角新建，或者从「⋯」补回默认模板。").appFont(.subheadline)
                }
            }
        }
        .navigationTitle(String(localized: "模板"))
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { create(s) } label: { Image(systemName: "plus") }
                    .accessibilityLabel("新建模板")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("补回默认模板", systemImage: "arrow.counterclockwise") { restore() }.disabled(busy)
                    Button("笔记设置", systemImage: "gearshape") { showSettings = true }
                } label: { Image(systemName: "ellipsis.circle") }
                .accessibilityLabel("更多")
            }
        }
        .sheet(isPresented: $showSettings) { NoteSettingsSheet() }
        .confirmationDialog("删除模板「\(confirmDelete?.displayName ?? "")」？", isPresented: Binding(get: { confirmDelete != nil }, set: { if !$0 { confirmDelete = nil } }), titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                if let it = confirmDelete {
                    do { try notes.delete(it.path) } catch { errorText = error.localizedDescription }
                }
                confirmDelete = nil
            }
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
    }

    private func row(_ it: NotesStore.Item, _ s: NoteTemplates.Settings) -> some View {
        let props = Self.props(notes.read(it.path))
        let daily = NotePaths.key(it.path) == NotePaths.key(NoteTemplates.templatePath(s, s.dailyTemplate))
        return HStack(spacing: 10) {
            NoteIconView(icon: notes.icon(it), fallback: "doc.text").frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(it.displayName).appFont(.body, weight: .medium).foregroundStyle(Theme.ink).lineLimit(1)
                Text(detail(props)).appFont(.caption).foregroundStyle(Theme.tertiaryInk).lineLimit(1)
            }
            Spacer(minLength: 4)
            if daily {
                Label("日记模板", systemImage: "calendar")
                    .appFont(.caption2)
                    .foregroundStyle(Theme.secondaryInk)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .overlay(Capsule().stroke(Theme.hairline))
            }
        }
        .contentShape(Rectangle())
    }

    private func detail(_ p: [String: String]) -> String {
        var parts: [String] = []
        if let t = p["type"], !t.isEmpty { parts.append(String(localized: "类型：\(t)")) } else { parts.append(String(localized: "没有设置类型")) }
        if let f = p["文件夹"] ?? p["folder"], !f.isEmpty { parts.append(String(localized: "放在「\(f)」")) }
        return parts.joined(separator: " · ")
    }

    /// 开头属性里的简单键值（type、文件夹）
    static func props(_ text: String) -> [String: String] {
        guard text.hasPrefix("---\n"), let end = text.range(of: "\n---", range: text.index(text.startIndex, offsetBy: 4)..<text.endIndex) else { return [:] }
        var out: [String: String] = [:]
        for line in text[text.index(text.startIndex, offsetBy: 4)..<end.lowerBound].split(separator: "\n") {
            guard let i = line.firstIndex(of: ":") else { continue }
            let k = line[..<i].trimmingCharacters(in: .whitespaces)
            let v = line[line.index(after: i)...].trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
            if !k.isEmpty { out[k] = v }
        }
        return out
    }

    private func create(_ s: NoteTemplates.Settings) {
        let base = String(localized: "新模板")
        var name = base, i = 2
        while notes.exists(NoteTemplates.templatePath(s, name)) { name = "\(base) \(i)"; i += 1 }
        do {
            let p = try notes.create(in: s.templateFolder, title: name, content: "---\ntype: \(name)\n---\n# {{title}}\n\n{{cursor}}\n")
            open(p)
        } catch { errorText = error.localizedDescription }
    }

    private func restore() {
        guard let api = cloud.api else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                struct R: Decodable { var seeded: [String] }
                await notes.sync()
                if try await DeviceLibrary.scope(api) != nil {
                    let n = await notes.seedTemplatesIfNeeded(settings, restore: true)
                    notice = n == 0 ? String(localized: "默认模板都在，没有要补的") : String(localized: "已补回 \(n) 个默认模板")
                    return
                }
                let r = try await api.request("POST", "/notes/seed-templates?restore=1", as: R.self)
                await notes.sync()
                notice = r.seeded.isEmpty ? String(localized: "默认模板都在，没有要补的") : String(localized: "已补回 \(r.seeded.count) 个默认模板")
            } catch { errorText = error.localizedDescription }
        }
    }
}

struct LibraryDisclosure: View {
    let expanded: Bool
    let title: String
    let toggle: () -> Void
    var body: some View {
        Button(action: toggle) {
            Image(systemName: "chevron.right")
                .appFont(.caption2, weight: .semibold)
                .rotationEffect(.degrees(expanded ? 90 : 0))
                .foregroundStyle(Theme.secondaryInk)
                .frame(width: 18, height: 24).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityValue(expanded ? String(localized: "已展开") : String(localized: "已收起"))
    }
}

struct LibraryFolderLabel: View {
    @Environment(LibraryWorkspace.self) private var workspace: LibraryWorkspace?
    let name: String
    let source: String
    let expanded: Bool
    let place: LibraryPlace
    let toggle: () -> Void

    var body: some View {
        HStack(spacing: 3) {
            if workspace != nil { LibraryDisclosure(expanded: expanded, title: name, toggle: toggle) }
            Button {
                if let workspace { workspace.request = place } else { toggle() }
            } label: {
                HStack(spacing: 8) {
                    if workspace == nil {
                        Image(systemName: "chevron.right").appFont(.caption2)
                            .rotationEffect(.degrees(expanded ? 90 : 0)).foregroundStyle(.secondary)
                    }
                    Image(systemName: expanded ? "folder.fill" : "folder")
                        .foregroundStyle(expanded ? Theme.action : Theme.secondaryInk)
                        .frame(width: 18)
                        .overlay(alignment: .bottomTrailing) {
                            if !source.isEmpty {
                                Image(systemName: source == "网络" ? "cloud.fill" : "internaldrive.fill")
                                    .iconFont(.xxs, weight: .medium)
                                    .padding(1).background(.background, in: Capsule())
                                    .offset(x: 4, y: 3)
                            }
                        }
                    Text(name).appFont(.subheadline, weight: source.isEmpty ? .regular : .semibold)
                        .foregroundStyle(Theme.ink).lineLimit(1)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: workspace == nil ? 34 : 24)
                .contentShape(Rectangle())
            }.accessibilityValue(Text(source))
        }
        .buttonStyle(.plain)
        .background(workspace?.current == place ? Theme.actionBackground : Color.clear,
                    in: RoundedRectangle(cornerRadius: Theme.Radius.sm))
    }
}

extension EnvironmentValues {
    @Entry var compactLibraryPath: Binding<[NotesRoute]>? = nil
}

/// A List row can contain the entire space tree. NavigationLinks in that
/// row share its tap, so each target needs its own plain button.
struct NetworkLibraryLink<Content: View>: View {
    @Environment(LibraryWorkspace.self) private var workspace: LibraryWorkspace?
    @Environment(\.compactLibraryPath) private var compactPath
    let path: String
    let title: String
    @ViewBuilder var label: () -> Content

    var body: some View {
        Button {
            if let workspace {
                workspace.request = .network(path: path, title: title)
            } else {
                compactPath?.wrappedValue = [.network(path, title)]
            }
        } label: { label() }
        .buttonStyle(.plain)
        .contextMenu { OpenLibraryWindow(document: .network(path: path, title: title)) }
    }
}

struct OrganizationDocument: Decodable, Identifiable {
    let id: String
    let title: String
    let room: String
    let space: String
    let filename: String
    let kind: String
    let tags: [String]?
    var templateName: String { String(title.dropFirst(3)).replacingOccurrences(of: ".md", with: "") }

    static func load(_ api: CloudAPI, templates: Bool) async throws -> (String, [OrganizationDocument]) {
        struct Membership: Decodable {
            struct Organization: Decodable { let id: String }
            let single: Bool?
            let orgs: [Organization]
        }
        let mine = try await api.request("GET", "/orgs", as: Membership.self)
        guard mine.single == true, let org = mine.orgs.first else { return ("", []) }
        let path = "/o/" + org.id + "/spaces/" + (templates ? "templates" : "names")
        return (org.id, try await api.request("GET", path, as: [OrganizationDocument].self))
    }
}

struct LibrarySearchMatches: View {
    let query: String
    let org: String?
    let openTable: (String) -> Void
    @Environment(CloudSession.self) private var cloud
    @State private var entries: [OrganizationDocument] = []

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        VStack(alignment: .leading, spacing: 10) {
            if let org {
                ForEach(entries.filter { ($0.room + "/" + $0.filename).localizedCaseInsensitiveContains(q) }) { entry in
                    NetworkLibraryLink(path: "/spaces?org="+org+"&space="+entry.space+"&item="+entry.id, title: NotePaths.baseName(entry.title)) {
                        Label(entry.room + " / " + entry.filename, systemImage: entry.kind == "table" ? "tablecells" : "doc.text")
                    }
                }
            } else {
                ForEach(TableListStore.shared.tables.filter { $0.name.localizedCaseInsensitiveContains(q) }) { table in
                    Button { openTable("/tables/"+table.id) } label: { Label(table.name, systemImage: "tablecells") }
                }
            }
        }
        .task(id: [cloud.api?.token, org]) {
            entries = []
            guard let org else { await TableListStore.shared.refresh(); return }
            guard let api = cloud.api,
                  let rows = try? await api.request("GET", "/o/" + org + "/spaces/names", as: [OrganizationDocument].self),
                  !Task.isCancelled, api.token == cloud.api?.token else { return }
            entries = rows
        }
    }
}

struct OrganizationFolders: View {
    @Environment(CloudSession.self) private var cloud
    @Environment(NotesStore.self) private var notes
    @Environment(LibraryWorkspace.self) private var workspace: LibraryWorkspace?
    let catalog: LibraryCatalog
    let org: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if catalog.org == org {
                if catalog.rooms.isEmpty { Text("暂无可访问的空间").foregroundStyle(.secondary) }
                ForEach(LibraryRoom.children(of: nil, in: catalog.rooms)) { room in
                    branch(room, org: org)
                }
            } else if !catalog.failed.contains("") {
                ProgressView().controlSize(.small)
            }
        }
        .appFont(.subheadline).buttonStyle(.plain)
    }

    private func branch(_ room: LibraryRoom, org: String) -> AnyView {
        let key = "space/" + org + "/" + room.id
        let path = "/spaces?org=" + org + "&space=" + room.id
        let expanded = notes.library.expanded(key)
        return AnyView(VStack(alignment: .leading, spacing: 2) {
            HStack {
                LibraryFolderLabel(name: room.name, source: "网络", expanded: expanded,
                                   place: .room(id: room.id, folder: "")) { notes.library.toggle(key) }
                if workspace == nil {
                    NetworkLibraryLink(path: path, title: room.name) {
                        Image(systemName: "arrow.up.right").foregroundStyle(.secondary)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                            .accessibilityLabel("空间概览").accessibilityValue(Text(room.name))
                    }
                }
            }
            if expanded {
                VStack(alignment: .leading, spacing: 2) {
                    if notes.library.tab == "tags" || catalog.contents[room.id] == nil {
                        ForEach(LibraryRoom.children(of: room.id, in: catalog.rooms)) { branch($0, org: org) }
                    }
                    if let items = catalog.contents[room.id]?.items {
                        if notes.library.tab == "tags" {
                            ForEach(Set(items.flatMap { $0.tags ?? [] }).sorted(), id: \.self) { tag in
                                let id = key + "/tag/" + tag
                                Button { notes.library.toggle(id) } label: { Label(tag, systemImage: "number") }
                                if notes.library.expanded(id) {
                                    entries(items.filter { $0.tags?.contains(tag) == true }, path: path)
                                }
                            }
                        } else {
                            folders(items, room: room, path: path, key: key, folder: "")
                        }
                    } else if catalog.failed.contains(room.id) {
                        Button("重试") { Task { await catalog.loadRoom(room.id, api: cloud.api) } }
                    } else { ProgressView().controlSize(.small) }
                }.padding(.leading, 14).task(id: catalog.revision) {
                    await catalog.loadRoom(room.id, api: cloud.api)
                }
            }
        })
    }

    private func folders(_ items: [LibraryEntry], room: LibraryRoom, path: String, key: String, folder: String) -> AnyView {
        let level = LibraryLevel(items, folder: folder, tab: notes.library.tab)
        var branches: [(id: String, name: String, space: LibraryRoom?)] = level.folders.map {
            ("folder/" + $0.name, $0.name, nil)
        }
        if folder.isEmpty {
            branches += LibraryRoom.children(of: room.id, in: catalog.rooms).map { ("space/" + $0.id, $0.name, $0) }
            branches.sort { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        }
        return AnyView(VStack(alignment: .leading, spacing: 2) {
            entries(level.files.filter { $0.order < 3 }, path: path)
            ForEach(branches, id: \.id) { sub in
                if let child = sub.space {
                    branch(child, org: org)
                } else {
                    let next = NotePaths.join(folder, sub.name)
                    let id = key + "/dir/" + next + "/"
                    LibraryFolderLabel(name: sub.name, source: "", expanded: notes.library.expanded(id),
                                       place: .room(id: room.id, folder: next)) { notes.library.toggle(id) }
                        .help(room.name + " / " + next)
                    if notes.library.expanded(id) {
                        folders(items.filter { $0.title.hasPrefix(next + "/") }, room: room,
                                path: path, key: key, folder: next)
                            .padding(.leading, 14)
                    }
                }
            }
            entries(level.files.filter { $0.order == 3 }, path: path)
        })
    }

    private func entries(_ items: [LibraryEntry], path: String) -> some View {
        ForEach(items) { entry in
            let url = path + "&item=" + entry.id
            let active = workspace?.current == .network(path: url, title: entry.displayName)
            NetworkLibraryLink(path: url, title: entry.displayName) {
                HStack(spacing: 8) {
                    Image(systemName: entry.symbol).frame(width: 16)
                    Text(entry.displayName).lineLimit(1)
                }
                .foregroundStyle(active ? Theme.action : Theme.secondaryInk)
                .padding(.leading, 35)
                .frame(maxWidth: .infinity, minHeight: workspace == nil ? 34 : 26, alignment: .leading)
                .background(active ? Theme.actionBackground : Color.clear, in: RoundedRectangle(cornerRadius: Theme.Radius.sm))
                .contentShape(Rectangle())
            }.help(entry.title)
        }
    }
}

// Membership, installed editions and entry IDs are resolved on the server on every presentation.
struct ReadingPackShelf: View {
    struct Entry: Decodable, Identifiable {
        let id: String
        let source: String
        let title: String
    }
    struct Pack: Decodable, Identifiable {
        let id: String
        let zh: String
        let name: String
        let example: String
        let entries: [Entry]
        var caption: String { Locale.preferredLanguages.first?.hasPrefix("zh") == true ? zh : name }
    }
    struct Library: Decodable {
        let org: String
        let space: String
        let packs: [Pack]
    }
    struct Reply: Decodable { let libraries: [Library] }

    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss
    @State private var reply: Reply?
    @State private var failure: String?
    @State private var chosen: Set<String> = []
    var choose: ((String, [String]) -> Void)? = nil

    private func apply(_ value: String) {
        let packs = reply?.libraries.flatMap { $0.packs } ?? []
        let labels = packs.flatMap { [$0.name, $0.zh, "P" + $0.id] }
        choose?(value, labels + ["personal", "public", "auto", "个人库", "公共库", "自动匹配"])
        dismiss()
    }

    var body: some View {
        NavigationStack {
            List {
                if choose != nil {
                    Section {
                        Button("个人知识库") { apply("@personal") }
                        if reply?.libraries.isEmpty == false {
                            Button("公共知识包") { apply("@public") }
                            Button("自动匹配") { apply("@auto") }
                        }
                        Button("清除范围") { apply("") }
                    } footer: {
                        Text("仅本条消息生效。公共范围按组织策略检索，不自动查找个人笔记。自动匹配根据问题关键词选择已安装的包。")
                    }
                }
                if let failure {
                    Text(failure).foregroundStyle(Theme.danger)
                } else if let reply {
                    if reply.libraries.isEmpty { Text("暂无可访问的知识包，请确认组织成员资格和安装状态。") }
                    ForEach(reply.libraries, id: \.org) { library in
                        ForEach(library.packs) { pack in
                            Section {
                                if choose != nil {
                                    Button {
                                        if !chosen.insert(pack.caption).inserted { chosen.remove(pack.caption) }
                                    } label: {
                                        Label(pack.caption, systemImage: chosen.contains(pack.caption) ? "checkmark.circle.fill" : "circle")
                                    }
                                }
                                ForEach(pack.entries) { entry in
                                    NavigationLink {
                                        WebScreenView(path: "/spaces?org=\(library.org)&space=\(library.space)&item=\(entry.id)", title: pack.caption)
                                    } label: {
                                        Label(entry.source + " · " + String(localized: "阅读"), systemImage: "book")
                                    }
                                }
                            } header: { Text(pack.id + " · " + pack.caption) }
                              footer: { if pack.caption == pack.zh { Text(pack.example) } }
                        }
                    }
                } else { ProgressView() }
            }
            .navigationTitle("知识包")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                if choose != nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("使用所选知识包") { apply(chosen.sorted().map { "@" + $0 }.joined(separator: " ")) }
                            .disabled(chosen.isEmpty)
                    }
                }
            }
            .task(id: cloud.api?.token) {
                reply = nil
                failure = nil
                chosen.removeAll()
                guard let api = cloud.api else { failure = String(localized: "请先连接服务器"); return }
                do {
                    let result = try await api.request("GET", "/skills/knowledge", as: Reply.self)
                    if !Task.isCancelled && cloud.api?.token == api.token { reply = result }
                } catch { if !Task.isCancelled { failure = error.localizedDescription } }
            }
        }
    }
}
