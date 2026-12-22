import Foundation

/// 本机的 /api/notes/…：App 里离线可用的网页页面（待办等，见 Views/WebScreenView.swift）照常请求 /api/notes/…，
/// 这里用设备上的笔记库回答。接口本身是服务器那份规则写的（server/core/local.ts，在 ArdelvaCore.js 里），
/// 这个文件只把笔记库（一个文件夹）和本机的时间、设置交给它。只用 Foundation：Linux 上也能编译、测试。
enum LocalNotesAPI {
    /// 笔记库里的一个文件或文件夹
    struct File {
        var path: String
        var isDir: Bool
        var size: Int
        var modified: Date
        var created: Date? = nil
    }

    /// 笔记库：路径相对笔记库、用 / 分隔
    struct Vault {
        var list: () -> [File]
        /// 不存在时返回 nil
        var read: (String) -> String?
        var write: (String, String) throws -> Void
        var remove: ((String) throws -> Void)? = nil

        /// 直接用一个文件夹（测试、没有 NotesStore 的地方）
        static func folder(_ root: URL) -> Vault {
            let fm = FileManager.default
            return Vault(
                list: {
                    let keys: [URLResourceKey] = [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey]
                    guard let e = fm.enumerator(at: root, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]) else { return [] }
                    let base = root.standardizedFileURL.path
                    var out: [File] = []
                    for case let u as URL in e {
                        let full = u.standardizedFileURL.path
                        guard full.hasPrefix(base) else { continue }
                        let rel = String(full.dropFirst(base.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/")).precomposedStringWithCanonicalMapping
                        guard !rel.isEmpty else { continue }
                        let v = try? u.resourceValues(forKeys: Set(keys))
                        out.append(File(path: rel, isDir: v?.isDirectory ?? false, size: v?.fileSize ?? 0, modified: v?.contentModificationDate ?? .distantPast))
                    }
                    return out
                },
                read: { try? String(contentsOf: root.appendingPathComponent($0), encoding: .utf8) },
                write: { path, content in
                    let u = root.appendingPathComponent(path)
                    try fm.createDirectory(at: u.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try Data(content.utf8).write(to: u, options: .atomic)
                },
                remove: { path in
                    let file = root.appendingPathComponent(path).standardizedFileURL
                    guard file.path.hasPrefix(root.standardizedFileURL.path + "/") else { throw CocoaError(.fileWriteNoPermission) }
                    try fm.removeItem(at: file)
                })
        }
    }

    /// 现在用的笔记库（App 启动时设成 NotesStore 的那个文件夹，见 LocalNotesAPI+App.swift）
    nonisolated(unsafe) static var vault: Vault? {
        didSet { revision = nil; invalidateVault(); install() }
    }

    // 目录切换后即使两个文件同名、同大小、同时间也不能复用上个账号的正文或待办。
    nonisolated(unsafe) static var revision: Int?
    nonisolated(unsafe) private static var generation = UUID().uuidString
    static func invalidateVault() {
        generation = UUID().uuidString
    }

    nonisolated(unsafe) private static var installed = false

    static func millis(_ date: Date) -> Int { Int((date.timeIntervalSince1970 * 1000).rounded()) }

    /// 把笔记库的读写登记给规则包（vault.list / vault.read / vault.write，对应 server/core/local.ts 的 hostVault）
    private static func install() {
        guard !installed else { return }
        installed = true
        struct NoVault: Error, CustomStringConvertible { var description: String { "notes folder is not available" } }
        JSCore.provide("vault.list") { _ in
            guard let v = vault else { throw NoVault() }
            return v.list().map { f -> [String: Any] in
                var row: [String: Any] = ["path": f.path, "dir": f.isDir, "size": f.size, "mtime": millis(f.modified)]
                // 和 mtime 一样用毫秒；没有创建时间时不传，规则包会退回 mtime
                if let created = f.created { row["created"] = millis(created) }
                return row
            }
        }
        JSCore.provide("vault.read") { args in
            guard let v = vault else { throw NoVault() }
            guard let path = args.first as? String else { return nil }
            return v.read(path)
        }
        JSCore.provide("vault.remove") { args in
            guard let remove = vault?.remove, let path = args.first as? String else { throw NoVault() }
            try remove(path)
            return nil
        }
        JSCore.provide("vault.write") { args in
            guard let v = vault else { throw NoVault() }
            guard args.count >= 2, let path = args[0] as? String, let content = args[1] as? String else { return nil }
            try v.write(path, content)
            return nil
        }
    }

    private struct Request: Encodable {
        var vaultGeneration: String
        var vaultRevision: Int?
        var method: String
        var path: String
        var body: String?
        var now: NoteTemplates.DateParts
        var settings: [String: String]
    }

    private struct Reply: Decodable {
        var status: Int
        var body: String
    }

    /// 回答一个请求。path 是 /api 后面的部分（带查询参数）；settings 是账号设置里和笔记有关的几项
    ///（notesTemplateFolder、notesDailyFolder、notesDailyFormat、notesDailyTemplate、language，没设置的不放）
    static func request(method: String, path: String, body: String?, settings: [String: String],
                        now: NoteTemplates.DateParts = NoteTemplates.now()) -> (status: Int, body: String) {
        let req = Request(vaultGeneration: generation, vaultRevision: revision, method: method, path: path, body: body, now: now, settings: settings)
        do {
            guard let r: Reply = try JSCore.tryCall("local.request", req) else { return (500, #"{"error":"no reply"}"#) }
            return (r.status, r.body)
        } catch {
            let data = (try? JSONSerialization.data(withJSONObject: ["error": "\(error)"])) ?? Data("{}".utf8)
            return (500, String(decoding: data, as: UTF8.self))
        }
    }

    /// 这个请求本机能不能回答（其余的是服务器上才有的东西）
    static func handles(method: String, path: String) -> Bool {
        let route = String(path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        switch (method.uppercased(), route) {
        case ("GET", "/notes"), ("GET", "/notes/_evidence"), ("GET", "/notes/file"), ("PUT", "/notes/file"), ("POST", "/notes/today"), ("POST", "/notes/journal"),
             ("GET", "/notes/pages"), ("GET", "/notes/types"), ("POST", "/notes/pages/query"),
             ("GET", "/notes/tasks"), ("POST", "/notes/tasks/add"), ("POST", "/notes/tasks/toggle"), ("POST", "/notes/tasks/date"), ("POST", "/notes/tasks/undo"), ("POST", "/notes/tasks/organize"),
             ("GET", "/notes/_events"), ("POST", "/notes/_events"), ("PATCH", "/notes/_events"), ("DELETE", "/notes/_events"):
            return true
        default:
            return false
        }
    }

    /// 这几个请求连得上服务器时由服务器做（往今天的手帐里写：本机副本可能还没同步到，两边各写一份会冲突；
    /// 服务器还能让模型判断「月底前」这样的日期），发请求前已离线时在本机做，之后同步上去
    static func prefersServer(method: String, path: String) -> Bool {
        let route = String(path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        return method.uppercased() == "POST" && ["/notes/today", "/notes/journal", "/notes/tasks/add"].contains(route)
    }
}
