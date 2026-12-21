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
