import SwiftUI

/// Each split view owns its browsing location. Folder expansion is a separate,
/// account-scoped preference and never changes as a side effect of navigation.
enum LibraryPlace: Equatable {
    case home
    case personal(String)
    case room(id: String, folder: String)
    case network(path: String, title: String)
}

@MainActor @Observable
final class LibraryWorkspace {
    var current: LibraryPlace = .home
    var request: LibraryPlace?
    let catalog = LibraryCatalog()
}

struct LibraryRoom: Decodable, Identifiable {
    let id: String
    let name: String
    let archived: Int
    let category: String?
    let parent: String?
}

struct LibraryEntry: Decodable, Identifiable {
    let id: String
    let filename: String?
    let title: String
    let format: String?
    let deleted: Int
    let home: Bool?
    let directory: String?
    let tags: [String]?
    let modified: Double?

    var order: Int { home == true ? 0 : directory == "departments" ? 1 : directory == "people" ? 2 : 3 }
    var symbol: String {
        if home == true { return "house" }
        if directory == "departments" { return "building.2" }
        if directory == "people" { return "person.2" }
        return format == "table" ? "tablecells" : format == "attachment" ? "paperclip" : "doc.text"
    }
    var displayName: String { NotePaths.baseName(title) }
    var isContent: Bool {
        deleted == 0 && !title.hasPrefix("模板/") && !title.hasPrefix("技能/")
    }
}

/// A single level, including implicit folders. A folder named "产品" must
/// never include documents from "产品研发".
struct LibraryLevel {
    var folders: [(name: String, count: Int)] = []
    var files: [LibraryEntry] = []

    init(_ entries: [LibraryEntry], folder: String, tab: String) {
        let prefix = folder.isEmpty ? "" : folder + "/"
        var counts: [String: Int] = [:]
        for entry in entries where entry.isContent && entry.title.hasPrefix(prefix) {
            if tab != "tags" && (entry.format == "table") != (tab == "tables") { continue }
            let tail = entry.title.dropFirst(prefix.count)
            if let slash = tail.firstIndex(of: "/") {
                counts[String(tail[..<slash]), default: 0] += 1
            } else {
                files.append(entry)
            }
        }
        folders = counts.map { (name: $0.key, count: $0.value) }.sorted {
            $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
        files.sort {
            if $0.order != $1.order { return $0.order < $1.order }
            return $0.title.localizedStandardCompare($1.title) == .orderedAscending
        }
    }
}

@MainActor @Observable
final class LibraryCatalog {
    private struct Membership: Decodable {
        struct Org: Decodable { let id: String }
        let single: Bool?
        let orgs: [Org]
    }
    private struct SpaceList: Decodable { let spaces: [LibraryRoom] }
    private struct Contents: Decodable { let items: [LibraryEntry] }

    private(set) var org: String?
    private(set) var rooms: [LibraryRoom] = []
    private(set) var contents: [String: [LibraryEntry]] = [:]
    private(set) var failed = Set<String>()
    private(set) var revision = 0
    @ObservationIgnored private var account: String?
    @ObservationIgnored private var loads: [String: Task<Void, Never>] = [:]

    func load(_ api: CloudAPI?) async {
        revision += 1
        let ticket = revision
        for task in loads.values { task.cancel() }
        loads.removeAll()
        if account != api?.token {
            rooms = []
            org = nil
            account = api?.token
        }
        contents.removeAll()
        failed.removeAll()
        guard let api else { return }
        do {
            let mine = try await api.request("GET", "/orgs", as: Membership.self)
            guard revision == ticket, !Task.isCancelled else { return }
            guard mine.single == true, let first = mine.orgs.first else {
                rooms = []
                org = nil
                return
            }
            let list = try await api.request("GET", "/o/" + first.id + "/spaces", as: SpaceList.self)
            guard revision == ticket, !Task.isCancelled else { return }
            org = first.id
            rooms = list.spaces.filter { $0.archived == 0 }.sorted {
                if ($0.category == "common") != ($1.category == "common") { return $0.category == "common" }
                return $0.name.localizedStandardCompare($1.name) == .orderedAscending
            }
        } catch {
            guard revision == ticket, !Task.isCancelled else { return }
            rooms = []
            org = nil
            failed.insert("")
        }
    }

    func loadRoom(_ id: String, api: CloudAPI?) async {
        guard let api, api.token == account, let org, contents[id] == nil,
              rooms.contains(where: { $0.id == id }) else { return }
        if let task = loads[id] { await task.value; return }
        let ticket = revision
        failed.remove(id)
        let task = Task { @MainActor in
            defer { if ticket == revision { loads[id] = nil } }
            do {
                let result = try await api.request("GET", "/o/" + org + "/spaces/" + id, as: Contents.self)
                guard ticket == revision, !Task.isCancelled else { return }
                contents[id] = result.items.filter(\.isContent)
            } catch {
                if ticket == revision && !Task.isCancelled { failed.insert(id) }
            }
        }
        loads[id] = task
        await task.value
    }
}

/// Scene values contain only a path and ephemeral session identifier. Restoring
/// a window must never resolve the previous account's path in a different vault.
struct LibraryWindow: Codable, Hashable {
    enum Document: Codable, Hashable {
        case personal(String)
        case network(path: String, title: String)
    }
    let document: Document
    let session: UUID
}

struct OpenLibraryWindow: View {
    let document: LibraryWindow.Document
    @Environment(NotesStore.self) private var notes
    @Environment(\.openWindow) private var openWindow
    @Environment(\.supportsMultipleWindows) private var supported

    var body: some View {
        if supported {
            Button("在新窗口中打开", systemImage: "macwindow.badge.plus") {
                openWindow(value: LibraryWindow(document: document, session: notes.library.session))
            }
        }
    }
}

struct LibraryDocumentWindow: View {
    let window: LibraryWindow?
    @Environment(NotesStore.self) private var notes
    @Environment(CloudSession.self) private var cloud
    @State private var path: [NotesRoute] = []

    var body: some View {
        if let window, cloud.isSignedIn, window.session == notes.library.session {
            NavigationStack(path: $path) {
                document(window.document)
                    .navigationDestination(for: NotesRoute.self) { NotesRouteView(route: $0, path: $path) }
            }
            .modifier(NoteSidePanelHost())
            .environment(\.isDetachedLibraryWindow, true)
        } else {
            ContentUnavailableView("无法打开此文档", systemImage: "doc.badge.ellipsis")
        }
    }

    @ViewBuilder private func document(_ value: LibraryWindow.Document) -> some View {
        switch value {
        case .personal(let file):
            if notes.exists(file) {
                NoteDetailView(path: file, nav: $path)
            } else {
                ContentUnavailableView("无法打开此文档", systemImage: "doc.badge.ellipsis")
            }
        case .network(let location, let title):
            WebScreenView(path: location, title: title)
        }
    }
}

private struct DetachedLibraryKey: EnvironmentKey {
    static let defaultValue = false
}
extension EnvironmentValues {
    var isDetachedLibraryWindow: Bool {
        get { self[DetachedLibraryKey.self] }
        set { self[DetachedLibraryKey.self] = newValue }
    }
}

struct LibraryGrid<Content: View>: View {
    @ViewBuilder var content: () -> Content
    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 190), spacing: 12)], spacing: 12, content: content)
            .padding(.vertical, 10)
            .listRowSeparator(.hidden)
    }
}

struct LibraryTile: View {
    @Environment(LibraryWorkspace.self) private var workspace
    let name: String
    let symbol: String
    let place: LibraryPlace
    var count: Int?
    var tone: Color = Theme.lake

    var body: some View {
        Button { workspace.request = place } label: {
            HStack(spacing: 10) {
                Image(systemName: symbol).shortcutIcon(tone)
                Text(name).appFont(.body, weight: .medium).lineLimit(1)
                Spacer(minLength: 0)
                if let count {
                    Text(count, format: .number).monospacedDigit().foregroundStyle(.secondary)
                }
            }
            .padding(14).shortcutTile()
        }
        .buttonStyle(.plain)
        .help(name)
    }
}

struct LibraryOverview: View {
    @Environment(LibraryWorkspace.self) private var workspace
    @Environment(NotesStore.self) private var notes
    var body: some View {
        LibraryGrid {
            LibraryTile(name: String(localized: "个人知识库"),
                        symbol: notes.deviceOnly ? "internaldrive" : "person",
                        place: .personal(""), tone: Theme.leaf)
            ForEach(workspace.catalog.rooms) { room in
                LibraryTile(name: room.name, symbol: "person.2", place: .room(id: room.id, folder: ""))
            }
        }
    }
}

struct LibraryRoomPane: View {
    let id: String
    let folder: String
    @Environment(CloudSession.self) private var cloud
    @Environment(NotesStore.self) private var notes
    @Environment(LibraryWorkspace.self) private var workspace
    private var catalog: LibraryCatalog { workspace.catalog }

    var body: some View {
        List {
            if let room = catalog.rooms.first(where: { $0.id == id }), let org = catalog.org {
                let url = "/spaces?org=" + org + "&space=" + id
                HStack {
                    Button {
                        workspace.request = folder.isEmpty ? .home : .room(id: id, folder: NotePaths.parent(folder))
                    } label: {
                        Label(folder.isEmpty ? String(localized: "知识库首页") : room.name + " / " + folder,
                              systemImage: "chevron.left").lineLimit(1).truncationMode(.middle)
                    }
                    Spacer()
                    NetworkLibraryLink(path: url, title: room.name) {
                        Label("空间概览", systemImage: "person.2")
                    }
                }
                .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
                .buttonStyle(.plain).listRowSeparator(.hidden)
                if let items = catalog.contents[id] {
                    contents(items, url: url)
                } else if catalog.failed.contains(id) {
                    Button("重试") { Task { await catalog.loadRoom(id, api: cloud.api) } }
                } else { ProgressView() }
            } else {
                Button("知识库首页") { workspace.request = .home }
            }
        }
        .listStyle(.plain)
        .navigationTitle(folder.isEmpty ? catalog.rooms.first(where: { $0.id == id })?.name ?? "" : NotePaths.fileName(folder))
        .task(id: catalog.revision) { await catalog.loadRoom(id, api: cloud.api) }
        .refreshable { await catalog.load(cloud.api) }
    }

    @ViewBuilder private func contents(_ items: [LibraryEntry], url: String) -> some View {
        if notes.library.tab == "tags" {
            let tags = Set(items.flatMap { $0.tags ?? [] }).sorted()
            ForEach(tags, id: \.self) { tag in
                Section("#" + tag) { files(items.filter { $0.tags?.contains(tag) == true }, url: url) }
            }
            if tags.isEmpty { Text("没有找到").foregroundStyle(.secondary) }
        } else {
            let level = LibraryLevel(items, folder: folder, tab: notes.library.tab)
            if !level.folders.isEmpty {
                LibraryGrid {
                    ForEach(level.folders, id: \.name) { sub in
                        LibraryTile(name: sub.name, symbol: "folder",
                                    place: .room(id: id, folder: NotePaths.join(folder, sub.name)), count: sub.count)
                    }
                }
            }
            files(level.files, url: url)
            if level.files.isEmpty && level.folders.isEmpty { Text("没有找到").foregroundStyle(.secondary) }
        }
    }

    private func files(_ entries: [LibraryEntry], url: String) -> some View {
        ForEach(entries) { entry in
            NetworkLibraryLink(path: url + "&item=" + entry.id, title: entry.displayName) {
                HStack(spacing: 12) {
                    Image(systemName: entry.symbol).foregroundStyle(Theme.action).frame(width: 20)
                    Text(entry.displayName).lineLimit(2)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 40).contentShape(Rectangle())
            }
        }
    }
}
