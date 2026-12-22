import Foundation

/// 本机修改日志也用于日后迁移。只有允许同步的个人库才有待上传的项目。
enum PersonalLibraryMode: Equatable {
    case unknown
    case local
    case awaitingLink(String)
    case sync

    func pendingSyncCount(_ count: Int, organization: String?) -> Int? {
        guard self == .sync, organization == nil, count > 0 else { return nil }
        return count
    }
}

/// A saved library is a preference, never a substitute for current membership.
struct LibraryMembership: Decodable {
    struct Organization: Decodable, Identifiable {
        let id: String
        let name: String
    }
    private let spacesEnabled: Bool?
    private let orgs: [Organization]
    var available: [Organization] { spacesEnabled == false ? [] : orgs }
    func selected(_ id: String?) -> Organization? { available.first { $0.id == id } }
}

/// Each split view owns its browsing location. Folder expansion is a separate,
/// account-scoped preference and never changes as a side effect of navigation.
enum LibraryPlace: Equatable {
    case root
    case personal(String)
    case room(id: String, folder: String)
    case network(path: String, title: String)

    /// The empty path is represented by the selected library's root, never a second landing page.
    static func personalFolder(_ path: String) -> Self {
        path.isEmpty ? .root : .personal(path)
    }

    func parent(in rooms: [LibraryRoom]) -> Self? {
        switch self {
        case .root, .network: return nil
        case .personal(let path):
            return .personalFolder(NotePaths.parent(path))
        case .room(let id, let folder):
            if !folder.isEmpty { return .room(id: id, folder: NotePaths.parent(folder)) }
            guard let parent = rooms.first(where: { $0.id == id })?.parent,
                  rooms.contains(where: { $0.id == parent }) else { return .root }
            return .room(id: parent, folder: "")
        }
    }
}

struct LibraryRoom: Decodable, Identifiable {
    let id: String
    let name: String
    let archived: Int
    let category: String?
    let parent: String?
    let owner: String?

    /// The catalog already excludes archived and inaccessible spaces. If a
    /// parent is unavailable its visible children belong at the root.
    static func children(of parent: String?, in rooms: [LibraryRoom]) -> [LibraryRoom] {
        if let parent { return rooms.filter { $0.parent == parent } }
        let ids = Set(rooms.map(\.id))
        return rooms.filter { room in
            guard let parent = room.parent else { return true }
            return !ids.contains(parent)
        }
    }
}

/// Ownership is held by the space. The document author can be a different person.
struct LibraryRoomContents: Decodable {
    private struct Person: Decodable { let id: String; let name: String }
    private enum CodingKeys: CodingKey { case owner, people, items }
    let items: [LibraryEntry]
    let ownerName: String?

    init(from decoder: Decoder) throws {
        let data = try decoder.container(keyedBy: CodingKeys.self)
        let owner = try data.decodeIfPresent(String.self, forKey: .owner)
        let people = try data.decodeIfPresent([Person].self, forKey: .people)
        ownerName = people?.first { $0.id == owner }?.name ?? owner
        items = try data.decode([LibraryEntry].self, forKey: .items).filter(\.isContent)
    }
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
    let modified: Date?
    let size: Int?
    let icon: String?

    var isReadme: Bool { home == true || (filename ?? title).split(separator: "/").last?.lowercased() == "readme.md" }
    var order: Int { isReadme ? 0 : directory == "departments" ? 1 : directory == "people" ? 2 : 3 }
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
    struct Folder {
        let name: String
        var count = 0
        var modified: Date?
    }
    var folders: [Folder] = []
    var files: [LibraryEntry] = []

    init(_ entries: [LibraryEntry], folder: String, tab: String) {
        let prefix = folder.isEmpty ? "" : folder + "/"
        var children: [String: Folder] = [:]
        for entry in entries where entry.isContent && entry.title.hasPrefix(prefix) {
            if tab != "tags" && (entry.format == "table") != (tab == "tables") { continue }
            let tail = entry.title.dropFirst(prefix.count)
            if let slash = tail.firstIndex(of: "/") {
                let name = String(tail[..<slash])
                var child = children[name] ?? Folder(name: name)
                child.count += 1
                // Implicit folders reflect only visible descendants in this tab.
                if let date = entry.modified, date > (child.modified ?? .distantPast) { child.modified = date }
                children[name] = child
            } else {
                files.append(entry)
            }
        }
        folders = children.values.sorted {
            $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
        files.sort {
            if $0.order != $1.order { return $0.order < $1.order }
            return $0.title.localizedStandardCompare($1.title) == .orderedAscending
        }
    }
}

/// Sort within a navigation group, retaining the library's order for ties.
/// Both sources already supply naturally sorted names, with README pinned separately.
struct LibraryFileSort {
    enum Column { case name, modified, size }
    private(set) var column: Column = .name
    private(set) var ascending = true

    mutating func select(_ next: Column) {
        ascending = column == next ? !ascending : next == .name
        column = next
    }

    func ordered<T>(_ rows: [T], modified: (T) -> Date?, size: (T) -> Int?) -> [T] {
        func before<Value: Comparable>(_ a: Value?, _ b: Value?) -> Bool {
            guard let a else { return false }
            guard let b else { return true }
            return ascending ? a < b : a > b
        }
        switch column {
        case .name: return ascending ? rows : Array(rows.reversed())
        case .modified: return rows.sorted { before(modified($0), modified($1)) }
        case .size: return rows.sorted { before(size($0), size($1)) }
        }
    }
}
