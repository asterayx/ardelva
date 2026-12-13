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

// MARK: - 表格清单（侧栏和知识库首页用）

/// 云端的表格清单：GET /api/tables，表格变了（.tablesChanged）重新取
@MainActor @Observable
final class TableListStore {
    static let shared = TableListStore()
    struct Entry: Decodable, Identifiable, Hashable { var id: String; var name: String }
    private struct List: Decodable { var tables: [Entry] }

    private(set) var tables: [Entry] = []
    private(set) var loaded = false
    private var observer: NSObjectProtocol?
    private var loading = false

    private init() {
        observer = NotificationCenter.default.addObserver(forName: .tablesChanged, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in await self?.refresh() }
        }
    }

    func refresh() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        let (status, json) = await TablesBridge.forward(method: "GET", path: "/tables", body: nil, base64: nil)
        guard status == 200, let data = json.data(using: .utf8), let list = try? JSONDecoder().decode(List.self, from: data) else { return }
        tables = list.tables
        loaded = true
    }
}

// MARK: - 知识库首页上方的入口（手机上没有侧栏，从这里进）

struct LibraryTabPicker: View {
    @Environment(NotesStore.self) private var notes
    var body: some View {
        Picker("显示", selection: Binding(get: { notes.library.tab }, set: { notes.library.tab = $0 })) {
            Text("文件").tag("files")
            Text("表格").tag("tables")
            Text("标签").tag("tags")
        }.pickerStyle(.segmented)
    }
}

struct PersonalLibraryButton: View {
    @Environment(NotesStore.self) private var notes
    var body: some View {
        Button { notes.library.toggle("personal", initial: true) } label: {
            LibraryFolderLabel(name: String(localized: "个人知识库"), source: notes.deviceOnly ? "本机" : "网络",
                               expanded: notes.library.expanded("personal", initial: true))
        }.buttonStyle(.plain)
    }
}

struct PersonalLibraryTags<LooseRow: View>: View {
    @Environment(NotesStore.self) private var notes
    let open: (String) -> Void
    @ViewBuilder var looseRow: (NotesStore.Item) -> LooseRow

    var body: some View {
        let loose = notes.children(of: "").filter { !$0.isDir }
        if !loose.isEmpty {
            Button { notes.library.toggle("personal/unfiled") } label: {
                Label("未归档", systemImage: "number")
            }.buttonStyle(.plain)
            if notes.library.expanded("personal/unfiled") { ForEach(loose) { item in looseRow(item) } }
        }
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
    var body: some View {
        Button { open("/tables") } label: { Label("表格", systemImage: "tablecells") }
            .task { await tables.refresh() }
        ForEach(tables.tables) { table in
            Button { open("/tables/" + table.id) } label: { Label(table.name, systemImage: "tablecells") }
        }
    }
}

struct KnowledgeShortcuts: View {
    let go: (NotesRoute) -> Void
    var body: some View {
        HStack(spacing: 20) {
            Button { go(.templates) } label: { Label("模板", systemImage: "rectangle.3.group") }
            Button { go(.skills) } label: { Label("技能", systemImage: "puzzlepiece.extension") }
        }.buttonStyle(.borderless).font(.subheadline)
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
        List {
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
        }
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
                    .padding(.horizontal, 7).padding(.vertical, 3)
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
                    await notes.seedTemplatesIfNeeded(settings)
                    return
                }
                let r = try await api.request("POST", "/notes/seed-templates", as: R.self)
                await notes.sync()
                notice = r.seeded.isEmpty ? String(localized: "默认模板都在，没有要补的") : String(localized: "已补回 \(r.seeded.count) 个默认模板")
            } catch { errorText = error.localizedDescription }
        }
    }
}

/// Device and network folders use the same disclosure control on iOS and Mac.
struct LibraryFolderLabel: View {
    let name: String
    let source: String
    let expanded: Bool
    var body: some View {
        HStack(spacing: 7) {
            Image(systemName: "chevron.right").font(.caption2)
                .rotationEffect(.degrees(expanded ? 90 : 0)).foregroundStyle(.secondary)
            Image(systemName: expanded ? "folder.fill" : "folder").foregroundStyle(.secondary)
                .overlay(alignment: .bottomTrailing) {
                    if !source.isEmpty {
                        Image(systemName: source == "网络" ? "cloud.fill" : "internaldrive.fill")
                            .font(.system(size: 9, weight: .medium))
                            .padding(1).background(.background, in: Capsule())
                            .offset(x: 4, y: 3)
                    }
                }
            Text(name).lineLimit(1)
            Spacer(minLength: 4)
        }.contentShape(Rectangle())
            .accessibilityElement(children: .combine)
            .accessibilityValue(Text(source))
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
    let openTable: (String) -> Void
    @Environment(CloudSession.self) private var cloud
    @State private var org = ""
    @State private var entries: [OrganizationDocument] = []
    @State private var selected: OrganizationDocument?
    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        VStack(alignment: .leading, spacing: 10) {
        ForEach(TableListStore.shared.tables.filter { $0.name.localizedCaseInsensitiveContains(q) }) { table in
            Button { openTable("/tables/"+table.id) } label: { Label(table.name, systemImage: "tablecells") }
        }
        ForEach(entries.filter { ($0.room + "/" + $0.filename).localizedCaseInsensitiveContains(q) }) { entry in
            Button { selected = entry } label: {
                Label(entry.room + " / " + entry.filename, systemImage: entry.kind == "table" ? "tablecells" : "doc.text")
            }
        }
        }
        .task(id: cloud.api?.token) {
            entries = []
            await TableListStore.shared.refresh()
            guard let api = cloud.api, let result = try? await OrganizationDocument.load(api, templates: false),
                  !Task.isCancelled, api.token == cloud.api?.token else { return }
            (org, entries) = result
        }
        .sheet(item: $selected) { doc in
            NavigationStack {
                WebScreenView(path: "/spaces?org="+org+"&space="+doc.space+"&item="+doc.id, title: doc.title)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { selected = nil } } }
            }
        }
    }
}

struct OrganizationFolders: View {
    private struct Membership: Decodable {
        struct Org: Decodable { let id: String; let role: String }
        let single: Bool?
        let orgs: [Org]
    }
    private struct SpaceList: Decodable {
        struct Space: Decodable, Identifiable { let id: String; let name: String; let archived: Int; let category: String?; let parent: String? }
        let spaces: [Space]
    }
    private struct Contents: Decodable {
        struct Entry: Decodable, Identifiable {
            let id: String
            let filename: String?
            let title: String
            let format: String?
            let deleted: Int
            let home: Bool?
            let directory: String?
            let tags: [String]?
            var order: Int { directory == "departments" ? 0 : directory == "people" ? 1 : 2 }
            var symbol: String {
                if directory == "departments" { return "building.2" }
                if directory == "people" { return "person.2" }
                return format == "table" ? "tablecells" : format == "attachment" ? "paperclip" : "doc.text"
            }
        }
        let items: [Entry]
    }
    private struct Destination: Identifiable { let id: String; let title: String }
    @Environment(CloudSession.self) private var cloud
    @Environment(\.scenePhase) private var phase
    @State private var org: Membership.Org?
    @State private var rooms: [SpaceList.Space] = []
    @Environment(NotesStore.self) private var notes
    @State private var contents: [String: [Contents.Entry]] = [:]
    @State private var target: Destination?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let org {
                let root = "org/" + org.id
                let expanded = notes.library.expanded(root, initial: true)
                HStack {
                    Button { notes.library.toggle(root, initial: true) } label: {
                        LibraryFolderLabel(name: String(localized: "企业知识库"), source: "网络", expanded: expanded)
                    }
                    Button { target = Destination(id: "/spaces?org="+org.id, title: "企业知识库") } label: {
                        Image(systemName: "arrow.up.right").accessibilityLabel("企业知识库")
                    }
                }
                if expanded {
                    VStack(alignment: .leading, spacing: 10) {
                        KnowledgeShortcuts { route in
                            switch route {
                            case .templates:
                                target = Destination(id: "/spaces?org="+org.id+"&tab=templates", title: "企业模板")
                            case .skills:
                                target = Destination(id: "/spaces?org="+org.id+"&tab=skills", title: "企业技能")
                            default: break
                            }
                        }
                        ForEach(rooms.filter { room in !rooms.contains { $0.id == room.parent } }) { room in
                            branch(room, org: org.id)
                        }
                    }.padding(.leading, 16)
                }
            }
        }
        .font(.subheadline).buttonStyle(.plain)
        .task(id: cloud.api?.token) { await load() }
        .onChange(of: phase) { _, phase in
            if phase == .active { Task { await load() } }
        }
        .sheet(item: $target, onDismiss: { Task { await load() } }) { item in
            NavigationStack {
                WebScreenView(path: item.id, title: item.title)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { target = nil } } }
            }
        }
    }

    private func branch(_ room: SpaceList.Space, org: String) -> AnyView {
        let key = "space/" + org + "/" + room.id
        let path = "/spaces?org=" + org + "&space=" + room.id
        let expanded = notes.library.expanded(key)
        let items = (contents[room.id] ?? []).filter { !$0.title.hasPrefix("模板/") && !$0.title.hasPrefix("技能/") }
        return AnyView(VStack(alignment: .leading, spacing: 8) {
            HStack {
                Button { notes.library.toggle(key) } label: {
                    LibraryFolderLabel(name: room.name, source: "网络", expanded: expanded)
                }
                Button { target = Destination(id: path, title: room.name) } label: {
                    Image(systemName: "arrow.up.right").accessibilityLabel("空间概览")
                }
            }
            if expanded {
                VStack(alignment: .leading, spacing: 8) {
                    if notes.library.tab == "files" {
                        entries(items.filter { $0.home == true }, path: path)
                    }
                    if notes.library.tab != "tags" {
                        entries(items.filter { $0.directory != nil && ($0.format == "table") == (notes.library.tab == "tables") }, path: path)
                    }
                    ForEach(rooms.filter { $0.parent == room.id }) { child in
                        branch(child, org: org)
                    }
                    if notes.library.tab == "tags" {
                        ForEach(Set(items.flatMap { $0.tags ?? [] }).sorted(), id: \.self) { tag in
                            let id = key + "/tag/" + tag
                            Button { notes.library.toggle(id) } label: { Label(tag, systemImage: "number") }
                            if notes.library.expanded(id) {
                                entries(items.filter { $0.tags?.contains(tag) == true }, path: path).padding(.leading, 16)
                            }
                        }
                    } else {
                        folders(items.filter { $0.home != true && $0.directory == nil && ($0.format == "table") == (notes.library.tab == "tables") },
                                path: path, key: key, prefix: "")
                    }
                }.padding(.leading, 16).task(id: key) {
                    guard let api = cloud.api else { return }
                    let result = try? await api.request("GET", "/o/"+org+"/spaces/"+room.id, as: Contents.self)
                    guard !Task.isCancelled, api.token == cloud.api?.token else { return }
                    contents[room.id] = result?.items.filter { $0.deleted == 0 }.sorted { $0.order < $1.order }
                }
            }
        })
    }

    private func folders(_ items: [Contents.Entry], path: String, key: String, prefix: String) -> AnyView {
        let names = items.compactMap { entry -> String? in
            let tail = entry.title.dropFirst(prefix.count)
            guard let slash = tail.firstIndex(of: "/") else { return nil }
            return String(tail[..<slash])
        }
        return AnyView(VStack(alignment: .leading, spacing: 8) {
            ForEach(Set(names).sorted(), id: \.self) { name in
                let next = prefix + name + "/"
                let id = key + "/dir/" + next
                Button { notes.library.toggle(id) } label: {
                    LibraryFolderLabel(name: name, source: "", expanded: notes.library.expanded(id))
                }
                if notes.library.expanded(id) {
                    folders(items.filter { $0.title.hasPrefix(next) }, path: path, key: key, prefix: next)
                        .padding(.leading, 16)
                }
            }
            entries(items.filter { !$0.title.dropFirst(prefix.count).contains("/") }, path: path)
        })
    }

    private func entries(_ items: [Contents.Entry], path: String) -> some View {
        ForEach(items) { entry in
            Button { target = Destination(id: path+"&item="+entry.id, title: entry.title) } label: {
                Label(((entry.filename ?? entry.title) as NSString).lastPathComponent, systemImage: entry.symbol).lineLimit(1)
            }
        }
    }

    private func load() async {
        org = nil
        contents.removeAll()
        rooms.removeAll()
        guard let api = cloud.api,
              let mine = try? await api.request("GET", "/orgs", as: Membership.self), mine.single == true,
              let first = mine.orgs.first,
              let library = try? await api.request("GET", "/o/"+first.id+"/spaces", as: SpaceList.self),
              !Task.isCancelled, api.token == cloud.api?.token else { return }
        org = first
        let order = ["common","department"]
        rooms = library.spaces.filter { $0.archived == 0 }.sorted {
            (order.firstIndex(of: $0.category ?? "") ?? 4) < (order.firstIndex(of: $1.category ?? "") ?? 4)
        }
    }
}
