import Foundation

/// 设备上的笔记库和服务器的同步。「拉什么、传什么、哪些算改名、怎么合并、冲突了怎么办」是服务器那边写的同一份规则
///（server/core/sync.ts，在 ArdelvaCore.js 里，测试 server/test/note-sync.test.ts 对着真正的服务器逻辑跑）；
/// 这个文件只做两件事：读写笔记库里的文件、把规则要发的请求发出去。只用 Foundation：Linux 上也能编译、测试。
enum NoteSync {
    // Hold only around device file operations. Never hold across network I/O.
    static let fileLock = NSRecursiveLock()
    /// 切换账号前，先确保旧目录已移开，新目录确实为空。失败时调用方不能推进账号或发请求。
    @discardableResult
    static func prepareFolder(_ root: URL, backup: URL,
                              list: (URL) throws -> [String] = { try FileManager.default.contentsOfDirectory(atPath: $0.path) },
                              move: (URL, URL) throws -> Void = { try FileManager.default.moveItem(at: $0, to: $1) },
                              create: (URL) throws -> Void = { try FileManager.default.createDirectory(at: $0, withIntermediateDirectories: false) }) throws -> Bool {
        guard try !list(root).isEmpty else { return false }
        try move(root, backup)
        do {
            try create(root)
            guard try list(root).isEmpty else { throw CocoaError(.fileWriteFileExists) }
        } catch {
            // 新建失败且原路径仍为空缺时，尽量还原。还原失败也保留备份。
            if !FileManager.default.fileExists(atPath: root.path) { try? move(backup, root) }
            throw error
        }
        return true
    }

    /// 同步状态里的一项：上次和服务器一致时的样子
    struct Entry: Codable, Hashable {
        var id: String
        var path: String
        var kind: String
        var rev: Int
        var hash: String
        /// 文件夹图标（服务器上存的；笔记的图标在 frontmatter 里，不用这个）
        var icon: String?
    }

    struct State: Codable {
        var seq = 0
        var entries: [String: Entry] = [:]
        var identities: [String: String]? = nil
    }

    /// Local files hold the payload. Persist the ID before renaming a file or
    /// directory so that an edit before the next scan cannot sever its history.
    struct Pending: Codable {
        struct Mutation: Codable {
            var path: String
            var deleted: Bool
            var generation = UUID()
        }
        var items: [String: Mutation] = [:]
        var identities: [String: String] {
            var result: [String: String] = [:]
            for (id, op) in items where !op.deleted { result[op.path] = id }
            return result
        }
        mutating func record(_ path: String, to: String? = nil, delete: Bool = false, entries: [String: Entry]) {
            var paths = identities
            for (id, entry) in entries where items[id] == nil && paths[entry.path] == nil {
                paths[entry.path] = id
            }
            if paths[path] == nil && !delete { paths[path] = UUID().uuidString }
            for (old, id) in paths where old == path || ((delete || to != nil) && old.hasPrefix(path + "/")) {
                items[id] = Mutation(path: (to ?? path) + old.dropFirst(path.count), deleted: delete)
            }
        }

        /// 一轮可能只提交了前几项。中断时只认这一轮有新回执的 ID，
        /// 不能拿上轮的旧版本、同名文件或暂时读不到的文件当作成功。
        mutating func acknowledge(_ sent: Pending, previous: [String: Entry], result: Outcome, files: Files) {
            guard !sent.items.isEmpty, result.pendingMassDelete == nil else { return }
            let complete = result.error == nil && result.cancelled != true
            let entries = result.state.entries
            let byPath = Dictionary(entries.values.map { ($0.path, $0) }, uniquingKeysWith: { a, _ in a })
            for (id, op) in sent.items where items[id]?.generation == op.generation {
                if !complete {
                    guard let entry = entries[id], entry != previous[id], entry.path == op.path,
                          !op.deleted, entry.kind != "dir", files.hash(entry.path) == entry.hash else { continue }
                    items[id] = nil
                } else if op.deleted {
                    // 删除与别处的更新冲突或用户选择了重新下载时，服务器版本会重新落盘。
                    guard let entry = entries[id] else { items[id] = nil; continue }
                    if files.matches(entry) { items[id] = nil }
                } else if let entry = entries[id] ?? byPath[op.path] {
                    if files.matches(entry) { items[id] = nil }
                } else if !files.exists(op.path) {
                    items[id] = nil
                }
            }
        }
    }

    /// 笔记库里的文件。路径相对笔记库、用 / 分隔
    struct Files {
        var list: () -> [LocalNotesAPI.File]
        /// 不存在或是文件夹时为 nil
        var data: (String) -> Data?
        /// 内容的 SHA-256（十六进制小写）；不存在或是文件夹时为 nil
        var hash: (String) -> String?
        /// 写文件（上级文件夹不存在时建好）。给了时间就把文件的修改时间设成它（服务器记录的修改时间）
        var write: (String, Data, Date?) throws -> Void
        /// 删除文件或空文件夹
        var remove: (String) -> Void
        var move: (String, String) -> Bool
        var mkdir: (String) -> Void
        var isEmptyDir: (String) -> Bool
        var exists: (String) -> Bool
        var isDirectory: (String) -> Bool

        func matches(_ entry: Entry) -> Bool {
            entry.kind == "dir" ? isDirectory(entry.path) : hash(entry.path) == entry.hash
        }

        /// 一个文件夹。sha256 由外面给（App 里用 CryptoKit）；没变的文件（大小、修改时间相同）不重复算
        static func folder(_ root: URL, sha256: @escaping (Data) -> String) -> Files {
            let fm = FileManager.default
            final class Cache: @unchecked Sendable { var hashes: [String: (size: Int, mtime: Date, hash: String)] = [:] }
            let cache = Cache()
            func url(_ p: String) -> URL { root.appendingPathComponent(p) }
            func isDir(_ p: String) -> Bool {
                var d: ObjCBool = false
                return fm.fileExists(atPath: url(p).path, isDirectory: &d) && d.boolValue
            }
            return Files(
                list: {
                    let keys: [URLResourceKey] = [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey]
                    guard let e = fm.enumerator(at: root, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return [] }
                    let base = root.standardizedFileURL.path
                    var out: [LocalNotesAPI.File] = []
                    for case let u as URL in e {
                        let full = u.standardizedFileURL.path
                        guard full.hasPrefix(base) else { continue }
                        let rel = String(full.dropFirst(base.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/")).precomposedStringWithCanonicalMapping
                        guard !rel.isEmpty else { continue }
                        let v = try? u.resourceValues(forKeys: Set(keys))
                        out.append(.init(path: rel, isDir: v?.isDirectory ?? false, size: v?.fileSize ?? 0, modified: v?.contentModificationDate ?? .distantPast))
                    }
                    return out
                },
                data: { p in isDir(p) ? nil : try? Data(contentsOf: url(p)) },
                hash: { p in
                    NoteSync.fileLock.lock()
                    defer { NoteSync.fileLock.unlock() }
                    guard !isDir(p), let a = try? fm.attributesOfItem(atPath: url(p).path) else { return nil }
                    let size = (a[.size] as? NSNumber)?.intValue ?? -1
                    let mtime = a[.modificationDate] as? Date ?? .distantPast
                    if let c = cache.hashes[p], c.size == size, c.mtime == mtime { return c.hash }
                    guard let d = try? Data(contentsOf: url(p)) else { return nil }
                    let h = sha256(d)
                    // 读的时候文件可能正在被改：大小对不上就不记
                    if d.count == size { cache.hashes[p] = (size, mtime, h) }
                    return h
                },
                write: { p, d, modified in
                    NoteSync.fileLock.lock()
                    defer { NoteSync.fileLock.unlock() }
                    try fm.createDirectory(at: url(p).deletingLastPathComponent(), withIntermediateDirectories: true)
                    try d.write(to: url(p), options: .atomic)
                    // 「最近打开」等列表按文件的修改时间显示：用笔记真正改过的时间，不用下载的时间
                    if let modified { try? fm.setAttributes([.modificationDate: modified], ofItemAtPath: url(p).path) }
                    cache.hashes[p] = nil
                },
                remove: { p in
                    NoteSync.fileLock.lock()
                    defer { NoteSync.fileLock.unlock() }
                    if isDir(p), (try? fm.contentsOfDirectory(atPath: url(p).path))?.isEmpty != true { return }
                    try? fm.removeItem(at: url(p))
                    cache.hashes[p] = nil
                },
                move: { from, to in
                    NoteSync.fileLock.lock()
                    defer { NoteSync.fileLock.unlock() }
                    try? fm.createDirectory(at: url(to).deletingLastPathComponent(), withIntermediateDirectories: true)
                    guard (try? fm.moveItem(at: url(from), to: url(to))) != nil else { return false }
                    cache.hashes[from] = nil
                    return true
                },
                mkdir: { p in try? fm.createDirectory(at: url(p), withIntermediateDirectories: true) },
                isEmptyDir: { p in isDir(p) && (try? fm.contentsOfDirectory(atPath: url(p).path))?.isEmpty == true },
                exists: { fm.fileExists(atPath: url($0).path) }, isDirectory: isDir)
        }
    }

    /// 发请求。path 是 /api 后面的部分；服务器答了什么状态码都原样返回，只有没连上才抛错
    struct Transport {
        var json: @Sendable (_ method: String, _ path: String, _ body: String?) async throws -> (status: Int, body: Data)
        var download: @Sendable (_ path: String) async throws -> (status: Int, body: Data)
        var upload: @Sendable (_ path: String, _ body: Data, _ contentType: String) async throws -> (status: Int, body: Data)
    }

    /// 要告诉用户的事（文字由界面那一侧写）
    struct Notice: Decodable, Equatable {
        /// noteTooBig / notText / fileTooBig / conflict
        var kind: String
        var path: String
        /// 冲突时另存的副本
        var copy: String?
    }

    struct Failure: Decodable, Equatable, LocalizedError {
        var errorDescription: String? { message }
        /// 服务器的状态码；没连上时为 nil
        var status: Int?
        var message: String
    }

    struct Outcome: Decodable {
        var state: State
        var error: Failure?
        var cancelled: Bool?
        var notices: [Notice]
        /// 跟着服务器移动了的文件（旧路径 → 新路径）
        var moved: [String: String]
        /// 内容被同步改写了的文件
        var written: [String]
        var conflictPath: String?
        /// 本机一下子少了很多文件、先没在服务器上删除：少了几个（nil = 没有这回事）。massDeleteKnown 为 false 时这次没走到那一步
        var pendingMassDelete: Int?
        var massDeleteKnown: Bool
        var allowMassDelete: Bool
        /// 没连上时的原始错误（URLError 等）
        var underlying: (any Error)?

        private enum Keys: String, CodingKey { case state, error, cancelled, notices, moved, written, conflictPath, pendingMassDelete, allowMassDelete }

        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            state = try c.decode(State.self, forKey: .state)
            error = try c.decodeIfPresent(Failure.self, forKey: .error)
            cancelled = try c.decodeIfPresent(Bool.self, forKey: .cancelled)
            notices = try c.decode([Notice].self, forKey: .notices)
            moved = try c.decode([String: String].self, forKey: .moved)
            written = try c.decode([String].self, forKey: .written)
            conflictPath = try c.decodeIfPresent(String.self, forKey: .conflictPath)
            massDeleteKnown = c.contains(.pendingMassDelete)
            pendingMassDelete = try c.decodeIfPresent(Int.self, forKey: .pendingMassDelete)
            allowMassDelete = try c.decode(Bool.self, forKey: .allowMassDelete)
        }
    }

    private struct Start: Encodable { var state: State; var allowMassDelete: Bool }

    private struct Request: Decodable {
        var kind: String
        var method: String?
        var path: String
        var body: String?
        var to: String?
        var check: Bool?
        var expect: String?
        var from: String?
        var contentType: String?
        var mtime: Double?
    }

    private struct Reply: Encodable {
        var status: Int?
        var body: String?
        var written: Bool?
        var error: String?
        var cancelled: Bool?
    }

    private struct Step: Decodable { var request: Request?; var done: Outcome? }

    struct EngineError: Error, CustomStringConvertible { var description: String }

    nonisolated(unsafe) private static var current: Files?
    nonisolated(unsafe) private static var installed = false

    /// 把笔记库的读写登记给规则包（sync.*，对应 server/core/sync.ts 的 hostFiles）
    private static func install() {
        guard !installed else { return }
        installed = true
        struct NoFiles: Error, CustomStringConvertible { var description: String { "notes folder is not available" } }
        func files() throws -> Files {
            guard let f = current else { throw NoFiles() }
            return f
        }
        func path(_ args: [Any], _ i: Int = 0) -> String { args.count > i ? args[i] as? String ?? "" : "" }
        /// 毫秒时间戳；没给或是 null 时为 nil
        func date(_ args: [Any], _ i: Int) -> Date? {
            guard args.count > i, let ms = (args[i] as? NSNumber)?.doubleValue, ms > 0 else { return nil }
            return Date(timeIntervalSince1970: ms / 1000)
        }
        JSCore.provide("sync.list") { _ in
            try files().list().map { f -> [String: Any] in ["path": f.path, "dir": f.isDir, "size": f.size] }
        }
        JSCore.provide("sync.hash") { a in try files().hash(path(a)) }
        JSCore.provide("sync.read") { a in try files().data(path(a)).flatMap { String(data: $0, encoding: .utf8) } }
        JSCore.provide("sync.write") { a in try files().write(path(a), Data(path(a, 1).utf8), date(a, 2)); return nil }
        JSCore.provide("sync.remove") { a in try files().remove(path(a)); return nil }
        JSCore.provide("sync.move") { a in try files().move(path(a), path(a, 1)) }
        JSCore.provide("sync.mkdir") { a in try files().mkdir(path(a)); return nil }
        JSCore.provide("sync.isEmptyDir") { a in try files().isEmptyDir(path(a)) }
    }

    /// 同步一次。任何情况下都返回走到哪一步时的状态（出错、取消时也要存下来：已经传上去的不能忘）。
    /// 同一时间只能有一次在跑（调用方保证）
    /// 不在主线程上跑（列出、核对整个笔记库很花时间），规则用单独的引擎 JSCore.background
    static func run(files: Files, state: State, allowMassDelete: Bool, transport: Transport) async throws -> Outcome {
        install()
        current = files
        var underlying: (any Error)?
        let core = JSCore.background
        var step: Step? = try core.tryInvoke("sync.start", Start(state: state, allowMassDelete: allowMassDelete))
        while true {
            guard let s = step else { throw EngineError(description: "sync: no reply") }
            if var done = s.done {
                done.underlying = underlying
                return done
            }
            guard let req = s.request else { throw EngineError(description: "sync: bad step") }
            var reply = Reply()
            if Task.isCancelled {
                reply.cancelled = true
            } else {
                do {
                    switch req.kind {
                    case "json":
                        let r = try await transport.json(req.method ?? "GET", req.path, req.body)
                        reply = Reply(status: r.status, body: String(decoding: r.body, as: UTF8.self))
                    case "download":
                        let r = try await transport.download(req.path)
                        if !(200..<300).contains(r.status) {
                            reply = Reply(status: r.status, body: String(decoding: r.body, as: UTF8.self))
                        } else if req.check == true, files.hash(req.to ?? "") != req.expect {
                            reply = Reply(status: r.status, written: false)   // 下载期间本机改了这个文件：不覆盖
                        } else {
                            try files.write(req.to ?? "", r.body, req.mtime.map { Date(timeIntervalSince1970: $0 / 1000) })
                            reply = Reply(status: r.status, written: true)
                        }
                    case "upload":
                        guard let data = files.data(req.from ?? "") else { throw EngineError(description: "file is gone: \(req.from ?? "")") }
                        let r = try await transport.upload(req.path, data, req.contentType ?? "application/octet-stream")
                        reply = Reply(status: r.status, body: String(decoding: r.body, as: UTF8.self))
                    default:
                        throw EngineError(description: "sync: unknown request \(req.kind)")
                    }
                } catch is CancellationError {
                    reply = Reply(cancelled: true)
                } catch let e as URLError where e.code == .cancelled {
                    reply = Reply(cancelled: true)
                } catch {
                    underlying = error
                    reply = Reply(error: error.localizedDescription)
                }
            }
            step = try core.tryInvoke("sync.resume", reply)
        }
    }

    /// 「不删除，把本机少了的文件重新下载」：忘掉这些文件的同步记录、从头拉取
    @MainActor static func forgetMissing(files: Files, state: State) -> State {
        install()
        current = files
        return JSCore.call("sync.forgetMissing", state) ?? State(seq: 0, entries: state.entries)
    }
}
