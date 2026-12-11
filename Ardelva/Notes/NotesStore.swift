import CryptoKit
import Foundation
import Observation

/// 本地笔记库：App 文稿目录下的「笔记」文件夹（「文件」App > 我的 iPhone > Ardelva > 笔记 可见，也可以用别的编辑器改）。
///
/// 云端模式下和服务器双向同步（网页、其他设备）：
/// - 按 id 跟踪每个文件：上次同步时的路径、版本（rev）、内容哈希
/// - 拉取：GET /notes?since=<seq>，本地没改过的直接覆盖 / 移动 / 删除；本地也改了的留给上传时由服务器三方合并
/// - 上传：扫描文件夹，哈希变了的带 baseRev 上传；新文件带新 id 上传；消失的文件如果有同内容的新文件就当成改名，否则删除
/// - 冲突（两边改了同一处）：服务器上的版本留在原处，本机这次的内容另存为「冲突副本」，两份都在
@MainActor
@Observable
final class NotesStore {
    struct Item: Identifiable, Hashable {
        /// 相对「笔记」文件夹的路径
        var path: String
        var isDir: Bool
        var size: Int
        var modified: Date
        var id: String { path }
        var name: String { NotePaths.fileName(path) }
        var isMarkdown: Bool { !isDir && NotePaths.isMarkdown(path) }
        var displayName: String { isMarkdown ? NotePaths.baseName(path) : name }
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

    private struct SyncState: Codable {
        var seq = 0
        var entries: [String: Entry] = [:]
        /// 同步状态属于哪个服务器 / 账号（换了就从头同步）
        var account = ""
    }

    @ObservationIgnored weak var cloud: CloudSession?
    /// 笔记内容的语言（账号的 language，App 启动和切换语言时设置）：新写进笔记的默认内容、默认文件夹名用它（见 NoteLang）
    @ObservationIgnored var lang: NoteLang = .zh

    /// 文件夹里的全部条目（按路径排序）
    private(set) var items: [Item] = []
    /// 笔记内容被同步改写时加一（打开的编辑器据此重新载入）
    private(set) var contentVersion: [String: Int] = [:]
    private(set) var isSyncing = false
    /// 要打开的笔记（存为笔记后点「打开」）
    var openPath: String?
    /// 设置后知识库回到最外层（iPad 侧栏点「知识库」）
    var showRoot = false
    /// 正在显示的笔记（详情页出现时设置），iPad 侧栏用来高亮文件树里的这一篇
    var visiblePath: String?
    /// 「最近打开」存在 UserDefaults 里，改动时加一，让侧栏跟着刷新
    private(set) var recentVersion = 0
    private(set) var lastSync: Date?
    var syncError: String?
    /// 上次同步冲突时另存的副本（提示可以点开它，对照后合并、删除）
    var syncConflictPath: String?
    /// 本机一下子少了很多文件（文件夹被清空、被别的 App 移走等）：先不在服务器上删除，等用户确认
    var pendingMassDelete: Int?
    @ObservationIgnored private var allowMassDelete = false

    @ObservationIgnored private var state = SyncState()
    /// 最近改名 / 移动过的路径（旧 → 新）：打开着的页面据此跟到新位置，不退回列表
    @ObservationIgnored private(set) var movedPaths: [String: String] = [:]

    /// 旧路径现在在哪里（连续改名时一路跟过去）
    func currentPath(_ old: String) -> String? {
        var p = old
        var seen = Set<String>()
        while let n = movedPaths[p], !seen.contains(p) { seen.insert(p); p = n }
        return p == old ? nil : (exists(p) ? p : nil)
    }
    @ObservationIgnored private var again = false
    @ObservationIgnored private var syncTask: Task<Void, Never>?
    @ObservationIgnored private var hashCache: [String: (size: Int, mtime: Date, hash: String)] = [:]

    let root: URL
    private let stateURL: URL
    private let fm = FileManager.default

    init() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        root = docs.appendingPathComponent("笔记", isDirectory: true)
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        stateURL = support.appendingPathComponent("notes-sync.json")
        try? fm.createDirectory(at: root, withIntermediateDirectories: true)
        if let d = try? Data(contentsOf: stateURL), let s = try? JSONDecoder().decode(SyncState.self, from: d) { state = s }
        refreshFolderIcons()
        reload()
    }

    // MARK: 本地文件

    func url(_ path: String) -> URL { root.appendingPathComponent(path) }

    /// 重新扫描文件夹
    func reload() {
        items = scan().values.sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
        NotificationCenter.default.post(name: .localNotesChanged, object: nil)
    }

    private func scan() -> [String: Item] {
        var out: [String: Item] = [:]
        let keys: [URLResourceKey] = [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey]
        guard let e = fm.enumerator(at: root, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return out }
        let base = root.standardizedFileURL.path
        for case let u as URL in e {
            let full = u.standardizedFileURL.path
            guard full.hasPrefix(base) else { continue }
            let rel = String(full.dropFirst(base.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/")).precomposedStringWithCanonicalMapping
            guard let path = NotePaths.normalize(rel) else { continue }
            let v = try? u.resourceValues(forKeys: Set(keys))
            out[path] = Item(path: path, isDir: v?.isDirectory ?? false, size: v?.fileSize ?? 0, modified: v?.contentModificationDate ?? .distantPast)
        }
        return out
    }

    var markdownPaths: [String] { items.filter(\.isMarkdown).map(\.path) }

    // MARK: 别名、最近打开、跳转

    @ObservationIgnored private var aliasCache: [String: (Date, [String])] = [:]
    /// 打开笔记后要跳到的「标题」或「^块ID」（按路径，打开时取走）
    @ObservationIgnored var pendingJump: [String: String] = [:]

    /// frontmatter 里的别名（按修改时间缓存，只读文件开头）
    func aliases(_ path: String) -> [String] {
        guard let it = items.first(where: { $0.path == path }), it.isMarkdown else { return [] }
        if let c = aliasCache[path], c.0 == it.modified { return c.1 }
        var list: [String] = []
        if let h = try? FileHandle(forReadingFrom: url(path)) {
            defer { try? h.close() }
            if let d = try? h.read(upToCount: 4096) { list = NotePaths.aliases(String(decoding: d, as: UTF8.self)) }
        }
        aliasCache[path] = (it.modified, list)
        return list
    }

    @ObservationIgnored private var iconCache: [String: (Date, String?)] = [:]

    /// frontmatter 的 icon（emoji 或内置图标名；按修改时间缓存，只读文件开头）
    func icon(_ it: Item) -> String? {
        guard it.isMarkdown else { return nil }
        if let c = iconCache[it.path], c.0 == it.modified { return c.1 }
        var v: String?
        if let h = try? FileHandle(forReadingFrom: url(it.path)) {
            defer { try? h.close() }
            if let d = try? h.read(upToCount: 4096) { v = NotePaths.iconProp(String(decoding: d, as: UTF8.self)) }
        }
        iconCache[it.path] = (it.modified, v)
        return v
    }

    /// 按路径找（最近打开的列表用）
    func icon(path: String) -> String? {
        items.first(where: { $0.path == path }).flatMap { icon($0) }
    }

    private static let recentKey = "notes.recent"
    /// 最近打开的笔记路径（最新的在前）。云端模式下合并了服务器的「最近打开」（按账号同步，别的设备、网页打开的也在里面）
    var recent: [String] {
        _ = recentVersion
        return UserDefaults.standard.stringArray(forKey: Self.recentKey) ?? []
    }
    func touchRecent(_ path: String) {
        let list = [path] + recent.filter { $0 != path }
        UserDefaults.standard.set(Array(list.prefix(60)), forKey: Self.recentKey)
        recentVersion += 1
        // 云端模式：记到服务器（按路径，服务器换成笔记 id；刚新建、还没同步上去的笔记会 404，忽略）
        guard let api = cloudAPI else { return }
        Task {
            struct B: Encodable { var kind = "note"; var path: String }
            if let r = try? await api.request("POST", "/recent", body: B(path: path), as: RecentList.self) { self.applyRecent(r.items) }
        }
    }

    /// 服务器上的「最近打开」（GET /api/recent；见 server/src/protocol.ts 的 RecentItem）
    struct RecentItem: Decodable {
        var kind: String
        var id: String
        var ts: Double?
        var path: String?
    }
    struct RecentList: Decodable { var items: [RecentItem] }
    /// WebSocket 的 recent_changed 事件
    struct RecentChangedEvent: Decodable { var items: [RecentItem] }

    /// 连上服务器时拉取
    func refreshRecent() async {
        guard let api = cloudAPI else { return }
        if let r = try? await api.request("GET", "/recent", as: RecentList.self) { applyRecent(r.items) }
    }

    /// 用服务器的列表重排本地的最近打开：服务器上的在前（笔记 id 按同步状态对应到本地路径），只在本机记过的接在后面
    func applyRecent(_ items: [RecentItem]) {
        guard cloud?.api != nil else { return }
        var paths: [String] = []
        var seen = Set<String>()
        for it in items where it.kind == "note" {
            let candidates = [state.entries[it.id.uppercased()]?.path, it.path].compactMap { $0 }
            guard let p = candidates.first(where: { exists($0) }) else { continue }
            if seen.insert(NotePaths.key(p)).inserted { paths.append(p) }
        }
        for p in recent where !seen.contains(NotePaths.key(p)) {
            seen.insert(NotePaths.key(p))
            paths.append(p)
        }
        UserDefaults.standard.set(Array(paths.prefix(60)), forKey: Self.recentKey)
        recentVersion += 1
    }

    // MARK: 标签

    @ObservationIgnored private var tagCache: [String: (Date, [String])] = [:]

    /// 一篇笔记的标签（按修改时间缓存）
    func tags(_ path: String) -> [String] {
        guard let it = items.first(where: { $0.path == path }), it.isMarkdown else { return [] }
        if let c = tagCache[path], c.0 == it.modified { return c.1 }
        let list = NotePaths.tags(read(path))
        tagCache[path] = (it.modified, list)
        return list
    }

    /// 全部标签和用到的篇数（「项目/甲」也算「项目」一篇）
    func allTags() -> [String: Int] {
        var count: [String: Int] = [:]
        var display: [String: String] = [:]
        for p in markdownPaths {
            var seen = Set<String>()
            for t in tags(p) {
                let parts = t.split(separator: "/").map(String.init)
                for i in parts.indices {
                    let full = parts[...i].joined(separator: "/")
                    let k = full.lowercased()
                    if display[k] == nil { display[k] = full }
                    if seen.insert(k).inserted { count[k, default: 0] += 1 }
                }
            }
        }
        return Dictionary(uniqueKeysWithValues: count.map { (display[$0.key]!, $0.value) })
    }

    /// 带这个标签（或下级标签）的笔记，最近修改的在前
    func notes(withTag tag: String) -> [Item] {
        let t = tag.lowercased()
        return items.filter { $0.isMarkdown && tags($0.path).contains { $0.lowercased() == t || $0.lowercased().hasPrefix(t + "/") } }
            .sorted { $0.modified > $1.modified }
    }

    // MARK: 模板和日记

    func templates(_ s: NoteTemplates.Settings) -> [Item] {
        let prefix = NotePaths.key(s.templateFolder) + "/"
        return items.filter { $0.isMarkdown && NotePaths.key($0.path).hasPrefix(prefix) }
            .sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
    }

    /// 用模板新建笔记，返回路径和 {{cursor}} 的位置
    func create(in folder: String, title: String, template: String?) throws -> (path: String, cursor: Int?) {
        guard let template else { return (try create(in: folder, title: title), nil) }
        let r = NoteTemplates.render(read(template), title: title, date: NoteTemplates.now())
        return (try create(in: folder, title: title, content: r.text), r.cursor)
    }

    /// 今天的日记：有就返回路径，没有就按日记模板新建
    func openDaily(_ s: NoteTemplates.Settings) throws -> (path: String, cursor: Int?) {
        let d = NoteTemplates.now()
        guard let path = NotePaths.normalize(NoteTemplates.dailyPath(s, d)) else { throw NotesError.badPath }
        if let hit = items.first(where: { NotePaths.key($0.path) == NotePaths.key(path) }) { return (hit.path, nil) }
        let tpl = NoteTemplates.templatePath(s, s.dailyTemplate)
        var text = "", cursor: Int?
        if exists(tpl) { (text, cursor) = NoteTemplates.render(read(tpl), title: NotePaths.baseName(path), date: d) }
        try write(path, text)
        return (path, cursor)
    }

    /// 首页用的今日手帐：(路径, 关联对话用的 id)。由服务器建（和网页同一篇，id 是服务器的笔记 id）
    func today(_ s: NoteTemplates.Settings) async throws -> MessageContext.NoteRef {
        guard let api = cloudAPI else { throw CloudError.notConfigured }
        struct R: Decodable { var note: CloudNoteMeta }
        let r: R = try await api.request("POST", "/notes/today")
        if !exists(r.note.path) { await sync() }
        return .init(id: r.note.id, path: r.note.path)
    }

    /// 首页说的话记进今天手帐的「随心聊」，返回记到的那篇
    func jot(_ text: String, _ s: NoteTemplates.Settings) async throws -> MessageContext.NoteRef {
        guard let api = cloudAPI else { throw CloudError.notConfigured }
        struct B: Encodable { var text: String }
        struct R: Decodable { var note: CloudNoteMeta }
        let r: R = try await api.request("POST", "/notes/journal", body: B(text: text))
        scheduleSync()
        return .init(id: r.note.id, path: r.note.path)
    }

    /// 手帐里能当素材的一条：首页说的那句话（id 是那条用户消息）、所在对话、已经写成的页面（→ [[页面]]）
    struct JotChat: Decodable, Identifiable, Hashable {
        var id: String
        var convId: String
        var title: String
        var time: String?
        var text: String
        var links: [String]
    }

    /// 这篇手帐里能当素材的随心聊条目（写成博客、转成页面、并入前挑）。id 是服务器的笔记 id
    func journalChats(noteId: String) async throws -> [JotChat] {
        guard let api = cloudAPI else { throw CloudError.notConfigured }
        struct R: Decodable { var items: [JotChat] }
        let q = noteId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+?"))) ?? noteId
        let r: R = try await api.request("GET", "/notes/journal/chats?id=\(q)")
        return r.items
    }

    /// 快速添加的待办记进今天手帐的「随手记」（「- [ ] 事项 📅 日期」），返回记到的那篇
    /// 返回写进去的那一行的到期日（规则认不出的日期由服务器问模型，所以要看服务器写了什么）；
    /// due 和服务器都没认出日期时用 defaultDue（今天页：今天）
    func addTask(_ text: String, due: String?, defaultDue: String? = nil, _ s: NoteTemplates.Settings) async throws -> String? {
        guard let api = cloudAPI else { throw CloudError.notConfigured }
        // 由服务器写（同网页），避免本机副本还没同步到今天手帐时写出冲突
        struct B: Encodable { var text: String; var due: String?; var defaultDue: String? }
        struct R: Decodable { var line: String }
        let r: R = try await api.request("POST", "/notes/tasks/add", body: B(text: text, due: due, defaultDue: defaultDue), timeout: 30)
        scheduleSync()
        return r.line.range(of: #"📅 \d{4}-\d{2}-\d{2}$"#, options: .regularExpression).map { String(r.line[$0].suffix(10)) }
    }

    /// 新建笔记后光标放到哪里（按路径，打开时取走）
    @ObservationIgnored var pendingCursor: [String: Int] = [:]
    /// 打开后滚到哪里（UTF-16 偏移；从待办列表打开时用）
    @ObservationIgnored var pendingOffset: [String: Int] = [:]

    /// 放进默认模板：由服务器放（服务器记着放过哪些，新加的默认模板会补上一次）
    func seedTemplatesIfNeeded(_ s: NoteTemplates.Settings) async {
        guard let api = cloud?.api else { return }
        // v6：服务器把过时的默认模板（待办、会议记录、读书笔记、周回顾、文章）移进回收站，补上新的默认模板，
        // 日记模板补上「随心聊」一节，再调用一次
        let key = "notes.templatesSeeded.v6." + api.base
        guard !UserDefaults.standard.bool(forKey: key) else { return }
        await sync()
        do {
            try await api.perform("POST", "/notes/seed-templates")
            UserDefaults.standard.set(true, forKey: key)
            await sync()
        } catch {}
    }

    // MARK: 待办

    @ObservationIgnored private var taskCache: [String: (Date, [NoteTodo.Task])] = [:]

    /// 全部笔记里的待办（模板文件夹除外），按修改时间缓存
    func allTasks(excluding templateFolder: String) -> [NoteTodo.Task] {
        let prefix = NotePaths.key(templateFolder) + "/"
        var out: [NoteTodo.Task] = []
        for it in items where it.isMarkdown && !NotePaths.key(it.path).hasPrefix(prefix) {
            let list: [NoteTodo.Task]
            if let c = taskCache[it.path], c.0 == it.modified { list = c.1 } else {
                list = NoteTodo.parse(read(it.path)).map { var t = $0; t.path = it.path; return t }
                taskCache[it.path] = (it.modified, list)
            }
            out += list
        }
        return out
    }

    /// 找到这条待办现在在哪一行：行号对得上就用，挪了就按原文找；找不到说明在别处改过了
    private func taskLine(_ text: String, _ t: NoteTodo.Task) throws -> Int {
        let lines = text.components(separatedBy: "\n").map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
        if t.line < lines.count, lines[t.line] == t.raw { return t.line }
        if let i = lines.firstIndex(of: t.raw) { return i }
        throw NotesError.taskMoved
    }

    /// 勾选 / 取消勾选（重复的在上面生成下一次）
    func toggleTask(_ t: NoteTodo.Task) throws {
        let text = read(t.path)
        guard let r = NoteTodo.toggle(text, line: try taskLine(text, t), today: NoteTodo.today()) else { throw NotesError.taskMoved }
        try write(t.path, r.text)
        bump(t.path)
        let name = TodoRow.plain(t.text)
        remember(TaskUndo(path: t.path, before: text, after: r.text,
                          message: t.done ? String(localized: "已取消完成：\(name)") : String(localized: "已完成：\(name)"),
                          completed: !t.done))
    }

    func setTaskDate(_ t: NoteTodo.Task, _ field: NoteTodo.DateField, _ value: String?) throws {
        let text = read(t.path)
        guard let r = NoteTodo.setDateInNote(text, line: try taskLine(text, t), field, value) else { throw NotesError.taskMoved }
        try write(t.path, r)
        bump(t.path)
        remember(TaskUndo(path: t.path, before: text, after: r,
                          message: value.map { String(localized: "已改到 \(NoteTodo.relDate($0, today: NoteTodo.today()))") } ?? String(localized: "已去掉日期"),
                          completed: false))
    }

    /// 最近一次待办改动（勾掉、改期），「计划」页底下的提示条可以撤销
    struct TaskUndo: Identifiable, Equatable {
        let id = UUID()
        let path: String
        let before: String
        let after: String
        let message: String
        let completed: Bool
    }
    var lastTaskUndo: TaskUndo?

    private func remember(_ u: TaskUndo) {
        lastTaskUndo = u
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(5))
            if self?.lastTaskUndo?.id == u.id { self?.lastTaskUndo = nil }
        }
    }

    /// 撤销：笔记还是改完时的样子才恢复（之后又改过就不动，免得盖掉别的修改）
    func undoTask(_ u: TaskUndo) throws {
        if lastTaskUndo?.id == u.id { lastTaskUndo = nil }
        guard read(u.path) == u.after else { throw NotesError.taskMoved }
        try write(u.path, u.before)
        bump(u.path)
    }

    /// 给另一篇笔记第 line 行所在的段落加上块 ID（[[笔记#^ 补全时用）
    func addBlockId(_ path: String, line: Int, id: String) {
        let text = read(path)
        guard let r = NoteStructure.ensureBlockId(text, line: line, id: id), r.text != text else { return }
        try? write(path, r.text)
        bump(path)
    }

    func children(of folder: String) -> [Item] {
        items.filter { NotePaths.parent($0.path) == folder }
            .sorted { a, b in a.isDir != b.isDir ? a.isDir : a.name.localizedStandardCompare(b.name) == .orderedAscending }
    }

    var folders: [String] { items.filter(\.isDir).map(\.path) }

    func exists(_ path: String) -> Bool { items.contains { NotePaths.key($0.path) == NotePaths.key(path) } }

    func read(_ path: String) -> String {
        (try? String(contentsOf: url(path), encoding: .utf8)) ?? ""
    }

    /// 保存一篇笔记（编辑器自动保存、存为笔记）。之后安排同步
    func write(_ path: String, _ content: String, sync: Bool = true) throws {
        let u = url(path)
        try fm.createDirectory(at: u.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(content.utf8).write(to: u, options: .atomic)
        reload()
        if sync { scheduleSync(after: 2) }
    }

    /// 在 folder 下新建笔记，名字重复时加 2、3…，返回路径
    @discardableResult
    func create(in folder: String, title: String, content: String = "") throws -> String {
        let name = NotePaths.safeFileName(title)
        var path = NotePaths.join(folder, name + ".md")
        var i = 2
        while exists(path) { path = NotePaths.join(folder, "\(name) \(i).md"); i += 1 }
        try write(path, content)
        return path
    }

    func mkdir(_ path: String) throws {
        guard let p = NotePaths.normalize(path) else { throw NotesError.badPath }
        try fm.createDirectory(at: url(p), withIntermediateDirectories: true)
        reload()
        scheduleSync(after: 1)
    }

    /// 改名 / 移动。笔记改名后，其他笔记里指向它的 [[链接]] 一并更新
    func move(_ from: String, to rawTo: String) throws {
        guard let to = NotePaths.normalize(rawTo) else { throw NotesError.badPath }
        guard NotePaths.key(from) != NotePaths.key(to) || from != to else { return }
        if exists(to) && NotePaths.key(from) != NotePaths.key(to) { throw NotesError.exists(to) }
        let isDir = items.first { $0.path == from }?.isDir ?? false
        let moved: [(String, String)] = isDir
            ? items.filter { $0.isMarkdown && $0.path.hasPrefix(from + "/") }.map { ($0.path, to + $0.path.dropFirst(from.count)) }
            : (NotePaths.isMarkdown(from) ? [(from, to)] : [])
        try fm.createDirectory(at: url(to).deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.moveItem(at: url(from), to: url(to))
        movedPaths[from] = to
        for (o, n) in moved { movedPaths[o] = n }
        reload()
        for (o, n) in moved { try? relink(old: o, new: n) }
        scheduleSync(after: 1)
    }

    private func relink(old: String, new: String) throws {
        for p in markdownPaths where p != new {
            let text = read(p)
            guard text.contains("[["), let out = NotePaths.rewriteLinks(text, old: old, new: new) else { continue }
            try write(p, out, sync: false)
            bump(p)
        }
    }

    /// 服务器上这篇笔记的 id（同步过才有；历史版本用）
    func serverId(for path: String) -> String? {
        let k = NotePaths.key(path)
        return state.entries.first { NotePaths.key($0.value.path) == k }?.key
    }

    /// 服务器 id 对应的本机路径（同步过、文件还在才有）。记忆镜像核对工作知识的来源用
    func localPath(serverId id: String) -> String? {
        guard let e = state.entries[id] ?? state.entries[id.uppercased()], exists(e.path) else { return nil }
        return e.path
    }

    /// 对话关联的笔记现在在哪：先按服务器 id 找（改过名也能找到），再按路径
    func localPath(for subject: ConversationSubject) -> String? {
        // 表格页里开始的对话关联的是表格，不是笔记
        guard subject.kind != "table" else { return nil }
        if let e = state.entries[subject.id], exists(e.path) { return e.path }
        return exists(subject.path) ? subject.path : nil
    }

    /// 服务器接口（回收站、历史版本用）；没登录时为 nil
    var cloudAPI: CloudAPI? { cloud?.api }

    /// 服务器上的笔记 id 对应的本地路径（表格里关联的笔记等；还没同步下来时为 nil）
    func path(forServerId id: String) -> String? {
        state.entries[id.uppercased()]?.path
    }

    /// 一篇笔记在服务器上的 id（还没同步上去时为 nil）
    func serverId(_ path: String) -> String? {
        state.entries.values.first(where: { $0.path == path })?.id
    }

    func delete(_ path: String) throws {
        try fm.removeItem(at: url(path))
        reload()
        scheduleSync(after: 1)
    }

    /// 存附件（粘贴 / 选择的图片），返回文件名（用于 ![[名字]]）
    func saveAttachment(_ data: Data, preferredName: String) throws -> String {
        let ext = (preferredName as NSString).pathExtension.lowercased()
        let stem = NotePaths.safeFileName((preferredName as NSString).deletingPathExtension, fallback: lang == .en ? "Image" : "图片")
        var name = ext.isEmpty ? stem : "\(stem).\(ext)"
        // 同名、同内容的附件已经有了：直接用它（同一个生成的文件存两次不重复）
        if let same = items.first(where: { !$0.isDir && $0.name.lowercased() == name.lowercased() }),
           (try? Data(contentsOf: url(same.path))) == data {
            return same.name
        }
        if items.contains(where: { $0.name.lowercased() == name.lowercased() }) {
            name = "\(stem)-\(String(Int(Date().timeIntervalSince1970), radix: 36))" + (ext.isEmpty ? "" : ".\(ext)")
        }
        let dir = folder(.attachments)
        let path = "\(dir)/\(name)"
        try fm.createDirectory(at: url(dir), withIntermediateDirectories: true)
        try data.write(to: url(path), options: .atomic)
        reload()
        scheduleSync(after: 1)
        return name
    }

    /// 按 [[链接]] 的写法找附件
    func attachment(for target: String) -> Item? {
        let k = target.lowercased()
        let files = items.filter { !$0.isDir && !$0.isMarkdown }
        return files.first { $0.path.lowercased() == k } ?? files.first { $0.name.lowercased() == NotePaths.fileName(k) }
    }

    private func bump(_ path: String) { contentVersion[path, default: 0] += 1 }
    /// 这篇笔记的内容在编辑器以外被改了（网页页面经本机接口写的）：打开着的编辑器重新载入
    func contentChanged(_ path: String) { bump(path) }

    // MARK: 链接、搜索

    struct Backlink: Identifiable {
        var path: String
        var lines: [String]
        var id: String { path }
    }

    /// 哪些笔记链接到了 path
    func backlinks(to path: String) -> [Backlink] {
        let paths = markdownPaths
        let key = NotePaths.linkKey(path)
        // 附件：按全部附件的路径解析链接（[[x.html]]、![[图.png]]）
        let isNote = path.lowercased().hasSuffix(".md")
        let targets = isNote ? paths : items.filter { !$0.isDir && !$0.isMarkdown }.map(\.path)
        var out: [Backlink] = []
        for p in paths where p != path {
            let text = read(p)
            guard text.contains("[[") else { continue }
            let hits = NotePaths.parseLinks(text).filter { NotePaths.linkKey($0.target) == key && NotePaths.resolve($0.target, in: targets, from: p) == path }
            guard !hits.isEmpty else { continue }
            let lines = text.split(separator: "\n").map(String.init).filter { l in hits.contains { l.contains($0.target) } }
            out.append(Backlink(path: p, lines: Array(lines.map { $0.trimmingCharacters(in: .whitespaces) }.prefix(3))))
        }
        return out
    }

    struct SearchHit: Identifiable {
        var path: String
        var snippet: String
        var id: String { path }
    }

    func search(_ query: String) -> [SearchHit] {
        let words = query.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !words.isEmpty else { return [] }
        var out: [(SearchHit, Int)] = []
        for it in items where !it.isDir {
            let text = it.isMarkdown ? read(it.path) : ""
            let hay = (it.path + "\n" + text).lowercased()
            guard words.allSatisfy({ hay.contains($0) }) else { continue }
            let score = words.reduce(0) { $0 + (it.path.lowercased().contains($1) ? 10 : 1) }
            var snippet = String(text.prefix(100))
            if let r = text.range(of: words[0], options: .caseInsensitive) {
                let start = text.index(r.lowerBound, offsetBy: -30, limitedBy: text.startIndex) ?? text.startIndex
                let end = text.index(r.upperBound, offsetBy: 70, limitedBy: text.endIndex) ?? text.endIndex
                snippet = (start > text.startIndex ? "…" : "") + text[start..<end]
            }
            out.append((SearchHit(path: it.path, snippet: snippet.replacingOccurrences(of: "\n", with: " ")), score))
        }
        return out.sorted { $0.1 > $1.1 }.map(\.0).prefix(50).map { $0 }
    }

    // MARK: 存为笔记（对话 → Markdown）

    /// 新建一篇来自对话的笔记，返回路径
    func saveFromChat(text: String, title: String, folder: String, conversationTitle: String, conversationID: UUID?) throws -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd HH:mm"
        let date = f.string(from: Date())
        let en = lang == .en
        let source = en ? "Conversation “\(conversationTitle)”" : "对话「\(conversationTitle)」"
        var head = "---\ntitle: \(NotePaths.yamlString(title))\ncreated: \(date)\nsource: \(NotePaths.yamlString(source))\n"
        if let conversationID { head += "conversation: \(conversationID.uuidString)\n" }
        head += en ? "tags: [ai-chat]\n---\n\n" : "tags: [AI对话]\n---\n\n"
        let folder = NotePaths.normalize(folder) ?? ""
        return try create(in: folder, title: title, content: "\(head)# \(title)\n\n\(text.trimmingCharacters(in: .whitespacesAndNewlines))\n")
    }

    /// 追加到已有笔记末尾
    func append(to path: String, text: String, conversationTitle: String) throws {
        var cur = read(path)
        if !cur.isEmpty && !cur.hasSuffix("\n") { cur += "\n" }
        let date = Date().formatted(date: .numeric, time: .shortened)
        let from = lang == .en ? "From the conversation “\(conversationTitle)” " : "来自对话「\(conversationTitle)」"
        cur += (cur.isEmpty ? "" : "\n") + "---\n\n> \(from)· \(date)\n\n\(text.trimmingCharacters(in: .whitespacesAndNewlines))\n"
        try write(path, cur)
        bump(path)
    }

    // MARK: 同步

    func scheduleSync(after seconds: Double = 0) {
        guard cloud?.api != nil else { return }
        // 只取消还在等待的那次；已经开始的同步不能取消：上传到一半取消时服务器可能已经收下了，
        // 本机却没记下新的版本号，下次上传就会把自己上一版当成别处的修改（冲突副本、同一句话出现好几个版本）。
        // 正在同步时再调用 sync() 会让它做完这一轮再来一轮
        syncTask?.cancel()
        syncTask = Task { [weak self] in
            if seconds > 0 { try? await Task.sleep(for: .seconds(seconds)) }
            guard !Task.isCancelled else { return }
            Task { await self?.sync() }
        }
    }

    /// 连续同步失败的次数（决定下次重试等多久）
    private var failStreak = 0

    struct ImportResult: Decodable {
        struct Skipped: Decodable { var name: String; var reason: String }
        var notes: [String]
        var files: [String]
        var root: String
        var skipped: [Skipped]
    }

    /// 导入文档（.md、.docx 或装着它们的 .zip）到 folder：服务器转成笔记，导入完同步下来
    func importDocument(_ file: URL, name: String, into folder: String) async throws -> ImportResult {
        guard let api = cloudAPI else { throw CloudError.notConfigured }
        var q = URLComponents()
        q.queryItems = [URLQueryItem(name: "name", value: name), URLQueryItem(name: "folder", value: folder)]
        var req = try api.authorizedRequest("POST", "/notes/import?" + (q.percentEncodedQuery ?? ""), contentType: "application/octet-stream")
        req.timeoutInterval = 600
        let (data, resp) = try await URLSession.shared.upload(for: req, fromFile: file)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            struct ErrorBody: Decodable { var error: String? }
            throw CloudError.http(code, (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error ?? (code == 413 ? String(localized: "文件太大") : ""))
        }
        let r = try JSONDecoder().decode(ImportResult.self, from: data)
        await sync()
        return r
    }

    func sync() async {
        guard let cloud, let api = cloud.api else { return }
        if isSyncing { again = true; return }
        isSyncing = true
        defer { isSyncing = false }
        // 换了服务器或账号：从头同步。上一个账号的笔记不能传到新账号里：整个文件夹挪到一边留作备份，
        // 新账号的笔记重新下载。第一次同步（以前没登录过）时本机已有的笔记照常上传
        let account = api.base + "|" + (cloud.token.split(separator: "~").first.map(String.init) ?? "")
        if state.account != account {
            if !state.account.isEmpty { setAsidePreviousAccount() }
            state = SyncState(seq: 0, entries: [:], account: account)
            hashCache = [:]
            pendingMassDelete = nil
        }
        repeat {
            again = false
            do {
                try await pull(api)
                try await push(api)
                failStreak = 0
                lastSync = Date()
            } catch is CancellationError {
                break
            } catch {
                // 网络同步失败：不在界面上提示，记进统计，过一会儿自动再试
                SyncFailures.shared.record(.notes, error)
                failStreak += 1
                scheduleSync(after: SyncFailures.backoff(failStreak))
                break
            }
            saveState()
        } while again
        saveState()
        reload()
    }

    /// 上一个账号的笔记挪到「文稿/笔记（上一个账号 日期）」，不同步、不删除
    private func setAsidePreviousAccount() {
        guard let names = try? fm.contentsOfDirectory(atPath: root.path), !names.filter({ !$0.hasPrefix(".") }).isEmpty else { return }
        let stamp = Date().formatted(.iso8601.year().month().day().dateSeparator(.dash))
        let base = root.deletingLastPathComponent()
        var dest = base.appendingPathComponent(String(localized: "笔记（上一个账号 \(stamp)）"), isDirectory: true)
        var n = 2
        while fm.fileExists(atPath: dest.path) {
            dest = base.appendingPathComponent(String(localized: "笔记（上一个账号 \(stamp)）") + " \(n)", isDirectory: true)
            n += 1
        }
        do {
            try fm.moveItem(at: root, to: dest)
            try fm.createDirectory(at: root, withIntermediateDirectories: true)
            syncError = String(localized: "换了账号：上一个账号的笔记已移到「文件」App 里的「\(dest.lastPathComponent)」")
        } catch {
            syncError = String(localized: "换了账号，但没能把上一个账号的笔记移开：\(error.localizedDescription)")
        }
        reload()
    }

    /// 确认把本机删掉的那些文件也从服务器上删除（进回收站，30 天内可恢复）
    func confirmMassDelete() {
        allowMassDelete = true
        pendingMassDelete = nil
        scheduleSync()
    }

    /// 不删除：从服务器重新下载本机少了的文件
    func restoreMissing() {
        pendingMassDelete = nil
        state.seq = 0
        saveState()
        scheduleSync()
    }

    private func saveState() {
        if let d = try? JSONEncoder().encode(state) { try? d.write(to: stateURL, options: .atomic) }
        refreshFolderIcons()
    }

    /// 文件夹路径（NotePaths.key）→ 图标，从同步状态里取
    private(set) var folderIcons: [String: String] = [:]

    private func refreshFolderIcons() {
        var out: [String: String] = [:]
        for e in state.entries.values where e.kind == "dir" {
            if let ic = e.icon, !ic.isEmpty { out[NotePaths.key(e.path)] = ic }
        }
        if out != folderIcons { folderIcons = out }
    }

    func folderIcon(_ path: String) -> String? { folderIcons[NotePaths.key(path)] }

    /// 设置 / 去掉文件夹图标（只有云端模式：存在服务器上，改名、移动时跟着走，各设备同步）
    func setFolderIcon(_ path: String, _ icon: String?) async throws {
        guard let api = cloudAPI else { throw CloudError.notConfigured }
        struct B: Encodable { var path: String; var icon: String? }
        struct R: Decodable { var note: CloudNoteMeta }
        let r: R = try await api.request("POST", "/notes/folder-icon", body: B(path: path, icon: icon))
        try? fm.createDirectory(at: url(r.note.path), withIntermediateDirectories: true)
        setEntry(r.note)
        saveState()
    }

    private func hash(_ path: String, _ item: Item) -> String? {
        if let c = hashCache[path], c.size == item.size, c.mtime == item.modified { return c.hash }
        guard let d = try? Data(contentsOf: url(path)) else { return nil }
        let h = Self.sha256(d)
        hashCache[path] = (item.size, item.modified, h)
        return h
    }

    static func sha256(_ d: Data) -> String { SHA256.hash(data: d).map { String(format: "%02x", $0) }.joined() }

    private func setEntry(_ m: CloudNoteMeta) {
        state.entries[m.id] = Entry(id: m.id, path: m.path, kind: m.kind, rev: m.rev, hash: m.hash, icon: m.kind == "dir" ? m.icon : nil)
    }

    private func writeLocal(_ path: String, data: Data) throws {
        let u = url(path)
        try fm.createDirectory(at: u.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: u, options: .atomic)
        hashCache[path] = nil
        bump(path)
    }

    // MARK: 拉取

    private func pull(_ api: CloudAPI) async throws {
        let ch: CloudNoteChanges = try await api.request("GET", "/notes?since=\(state.seq)")
        var local = scan()
        for m in ch.changes {
            try Task.checkCancellation()
            let e = state.entries[m.id]
            if m.deleted {
                guard let e else { continue }
                if let it = local[e.path] {
                    if it.isDir {
                        if (try? fm.contentsOfDirectory(atPath: url(e.path).path))?.isEmpty == true { try? fm.removeItem(at: url(e.path)) }
                    } else if hash(e.path, it) == e.hash {
                        try? fm.removeItem(at: url(e.path))   // 本机没改过：跟着删除
                        local[e.path] = nil
                    }
                    // 本机改过：保留，之后当作新笔记上传
                }
                state.entries[m.id] = nil
                continue
            }
            // 别处改了名 / 移动：本机文件跟着移动
            if let e, e.path != m.path, local[e.path] != nil, local[m.path] == nil {
                try? fm.createDirectory(at: url(m.path).deletingLastPathComponent(), withIntermediateDirectories: true)
                if (try? fm.moveItem(at: url(e.path), to: url(m.path))) != nil {
                    movedPaths[e.path] = m.path
                    local[m.path] = local[e.path].map { var x = $0; x.path = m.path; return x }
                    local[e.path] = nil
                    hashCache[e.path] = nil
                    state.entries[m.id]?.path = m.path
                }
            }
            if m.kind == "dir" {
                try? fm.createDirectory(at: url(m.path), withIntermediateDirectories: true)
                setEntry(m)
                continue
            }
            let cur = state.entries[m.id]
            if let cur, cur.rev == m.rev, cur.path == m.path, local[m.path] != nil { continue }
            let it = local[m.path]
            let localHash = it.flatMap { hash(m.path, $0) }
            let unchanged = it == nil || localHash == m.hash || (cur != nil && localHash == cur!.hash)
            if unchanged {
                if localHash != m.hash {
                    // 下载期间本机又改了（或新建了）这个文件：不覆盖，留给上传时三方合并
                    guard try await download(m, api, expectLocal: localHash) else { continue }
                }
                setEntry(m)
            } else if cur == nil {
                // 本机同一路径有一个没同步过的文件，内容不一样：上传时由服务器合并或另存副本
            }
            // 否则本机也改了：保留旧的 rev，上传时服务器做三方合并
        }
        state.seq = ch.seq
    }

    /// 下载并写到本机。expectLocal：开始下载时本机文件的哈希（nil = 没有这个文件）；写入前本机已经变了就不写，返回 false
    @discardableResult
    private func download(_ m: CloudNoteMeta, _ api: CloudAPI, expectLocal: String?? = .none) async throws -> Bool {
        let data: Data
        if m.kind == "md" {
            struct R: Decodable { var content: String? }
            let r: R = try await api.request("GET", "/notes/file?id=\(m.id)")
            data = Data((r.content ?? "").utf8)
        } else {
            data = try await api.raw("GET", "/notes/raw?id=\(m.id)&download=1", timeout: 300)
        }
        if case .some(let expected) = expectLocal {
            let now = (try? Data(contentsOf: url(m.path))).map(Self.sha256)
            if now != expected { return false }
        }
        try writeLocal(m.path, data: data)
        return true
    }

    // MARK: 上传

    private struct MoveResult: Decodable { var moved: [CloudNoteMeta]; var relinked: [CloudNoteMeta] }
    private struct DeleteResult: Decodable { var deleted: [CloudNoteMeta] }
    private struct BlobResult: Decodable { var note: CloudNoteMeta }

    private func push(_ api: CloudAPI) async throws {
        let local = scan()
        var hashes: [String: String] = [:]
        for (p, it) in local where !it.isDir {
            if let h = hash(p, it) { hashes[p] = h }
        }
        let trackedKeys = Set(state.entries.values.map { NotePaths.key($0.path) })
        var newFiles = local.values.filter { !trackedKeys.contains(NotePaths.key($0.path)) }
        let localKeys = Set(local.keys.map(NotePaths.key))
        let missing = state.entries.values.filter { !localKeys.contains(NotePaths.key($0.path)) }

        // 一下子少了很多（超过 20 个且超过一半）：多半不是用户一个个删的，先不在服务器上删除，等确认
        let removals = missing.filter { e in e.kind == "dir" || !newFiles.contains(where: { !$0.isDir && hashes[$0.path] == e.hash }) }
        let mass = removals.count >= 20 && removals.count * 2 > state.entries.count
        if mass && !allowMassDelete {
            pendingMassDelete = removals.count
        }
        let holdDeletes = mass && !allowMassDelete
        if !mass { pendingMassDelete = nil }
        defer { if !holdDeletes { allowMassDelete = false } }

        // 消失的文件：有内容相同的新文件 → 改名；否则删除
        for e in missing {
            try Task.checkCancellation()
            if e.kind != "dir", let i = newFiles.firstIndex(where: { !$0.isDir && hashes[$0.path] == e.hash }) {
                let to = newFiles[i].path
                newFiles.remove(at: i)
                struct Body: Encodable { var id: String; var to: String }
                let r: MoveResult = try await api.request("POST", "/notes/move", body: Body(id: e.id, to: to))
                for m in r.moved { setEntry(m) }
                if !r.relinked.isEmpty { again = true }   // 服务器改了别的笔记里的链接，再拉一次
                continue
            }
            if holdDeletes { continue }
            do {
                let q = e.kind == "dir" ? "id=\(e.id)" : "id=\(e.id)&baseRev=\(e.rev)"
                let _: DeleteResult = try await api.request("DELETE", "/notes/file?\(q)")
                state.entries[e.id] = nil
            } catch let err as CloudError where err.statusCode == 409 {
                // 别处刚改过：不删，取回最新内容
                struct R: Decodable { var note: CloudNoteMeta; var content: String? }
                let r: R = try await api.request("GET", "/notes/file?id=\(e.id)")
                if r.note.kind == "md" { try writeLocal(r.note.path, data: Data((r.content ?? "").utf8)) } else { try await download(r.note, api) }
                setEntry(r.note)
            } catch let err as CloudError where err.statusCode == 404 {
                state.entries[e.id] = nil
            }
        }

        // 改过的文件
        var byPath: [String: Entry] = [:]
        for e in state.entries.values { byPath[NotePaths.key(e.path)] = e }
        for (p, it) in local where !it.isDir {
            guard let e = byPath[NotePaths.key(p)], let h = hashes[p], h != e.hash else { continue }
            try Task.checkCancellation()
            if e.kind == "md" { try await uploadMarkdown(p, id: e.id, baseRev: e.rev, sentHash: h, api) }
            else { try await uploadFile(p, id: e.id, api) }
        }

        // 新文件、新的空文件夹
        for it in newFiles.sorted(by: { $0.path < $1.path }) {
            try Task.checkCancellation()
            if it.isDir {
                let empty = (try? fm.contentsOfDirectory(atPath: url(it.path).path))?.isEmpty ?? false
                guard empty else { continue }
                struct Body: Encodable { var path: String }
                let r: BlobResult = try await api.request("POST", "/notes/dir", body: Body(path: it.path))
                setEntry(r.note)
            } else if it.isMarkdown {
                guard let h = hashes[it.path] else { continue }
                try await uploadMarkdown(it.path, id: UUID().uuidString, baseRev: 0, sentHash: h, api)
            } else {
                try await uploadFile(it.path, id: nil, api)
            }
        }
    }

    private func uploadMarkdown(_ path: String, id: String, baseRev: Int, sentHash: String, _ api: CloudAPI) async throws {
        guard let data = try? Data(contentsOf: url(path)) else { return }
        guard data.count <= NotePaths.maxNoteBytes else { syncError = String(localized: "「\(path)」超过 1 MB，没有同步"); return }
        guard let content = String(data: data, encoding: .utf8) else { syncError = String(localized: "「\(path)」不是 UTF-8 文本，没有同步"); return }
        let r: CloudNoteSaveResult = try await api.request("PUT", "/notes/file",
            body: CloudNoteSaveBody(id: id, path: path, baseRev: baseRev, content: content, mtime: Date().timeIntervalSince1970 * 1000))
        // 上传期间本机又改了：先不覆盖，保留旧的 baseRev，下次上传时再合并
        let changedMeanwhile = (try? Data(contentsOf: url(path))).map { Self.sha256($0) } != sentHash
        if changedMeanwhile {
            if r.content == nil && r.conflict == nil {
                setEntry(r.note)
            } else if r.conflict == nil, let merged = r.content, r.note.path == path,
                      let now = try? String(contentsOf: url(path), encoding: .utf8),
                      let m = NoteMerge.merge3(base: content, ours: merged, theirs: now) {
                // 服务器把这次上传和别处的修改合并了，而本机又接着改了：把本机的新修改合进服务器的结果，
                // 版本号跟上服务器，下次只上传新修改。以前这里留着旧版本号，下次上传会把自己的修改当成冲突，
                // 原文换成服务器的版本，刚写的内容被挪进冲突副本，看起来像被改回去了
                try writeLocal(path, data: Data(m.utf8))
                setEntry(r.note)
            }
            again = true
            return
        }
        if let c = r.content, r.note.path == path || r.conflict != nil {
            try writeLocal(r.note.path, data: Data(c.utf8))   // 合并后的内容，或冲突时服务器上的版本
        }
        setEntry(r.note)
        if let cf = r.conflict {
            try writeLocal(cf.path, data: Data(content.utf8))
            setEntry(cf)
            syncConflictPath = cf.path
            syncError = String(localized: "「\(NotePaths.baseName(path))」在别处也改了同一处，你的版本另存为「\(NotePaths.baseName(cf.path))」")
        }
    }

    private func uploadFile(_ path: String, id: String?, _ api: CloudAPI) async throws {
        guard let data = try? Data(contentsOf: url(path)) else { return }
        guard data.count <= NotePaths.maxAttachmentBytes else { syncError = String(localized: "「\(path)」超过 20 MB，没有同步"); return }
        var q = URLComponents()
        q.queryItems = [URLQueryItem(name: "path", value: path)] + (id.map { [URLQueryItem(name: "id", value: $0)] } ?? [])
        let type = NotePaths.isImage(path) ? "image/\((path as NSString).pathExtension.lowercased().replacingOccurrences(of: "jpg", with: "jpeg"))" : "application/octet-stream"
        let d = try await api.raw("PUT", "/notes/blob?" + (q.percentEncodedQuery ?? ""), body: data, contentType: type, timeout: 300)
        setEntry(try CloudAPI.decoder().decode(BlobResult.self, from: d).note)
    }
}

enum NotesError: LocalizedError {
    case badPath
    case exists(String)
    case taskMoved
    var errorDescription: String? {
        switch self {
        case .taskMoved: return String(localized: "这条待办在别处被改过了，刷新后再试")
        case .badPath: return String(localized: "名字不合法：不能以 . 开头，不能包含 / \\ : * ? \" < > | 等字符")
        case .exists(let p): return String(localized: "「\(NotePaths.fileName(p))」已经存在")
        }
    }
}

// MARK: - 按行的三方合并（和服务器 src/notes/merge.ts 同一套规则）

enum NoteMerge {
    /// 一处改动：把 base 的 [start, end) 行换成 lines
    struct Hunk { var start: Int; var end: Int; var lines: [String] }

    /// Myers 差分，返回 a → b 的改动
    static func diff(_ a: [String], _ b: [String]) -> [Hunk] {
        let n = a.count, m = b.count, mx = n + m
        var v = [Int](repeating: 0, count: 2 * mx + 2)
        var trace: [[Int]] = []
        var found = false
        var d = 0
        while d <= mx && !found {
            trace.append(v)
            var k = -d
            while k <= d {
                var x = (k == -d || (k != d && v[k - 1 + mx] < v[k + 1 + mx])) ? v[k + 1 + mx] : v[k - 1 + mx] + 1
                var y = x - k
                while x < n && y < m && a[x] == b[y] { x += 1; y += 1 }
                v[k + mx] = x
                if x >= n && y >= m { found = true; break }
                k += 2
            }
            d += 1
        }
        // 回溯出对齐的行对
        var pairs: [(Int, Int)] = []
        var x = n, y = m
        var dd = trace.count - 1
        while dd >= 0 && (x > 0 || y > 0) {
            let vv = trace[dd]
            let k = x - y
            let prevK = (k == -dd || (k != dd && vv[k - 1 + mx] < vv[k + 1 + mx])) ? k + 1 : k - 1
            let px = vv[prevK + mx], py = px - prevK
            while x > px && y > py { pairs.append((x - 1, y - 1)); x -= 1; y -= 1 }
            if dd > 0 { x = px; y = py }
            dd -= 1
        }
        while x > 0 && y > 0 { pairs.append((x - 1, y - 1)); x -= 1; y -= 1 }
        pairs.reverse()
        var hunks: [Hunk] = []
        var ai = 0, bi = 0
        for (pa, pb) in pairs + [(n, m)] {
            if pa > ai || pb > bi { hunks.append(Hunk(start: ai, end: pa, lines: Array(b[bi..<pb]))) }
            ai = pa + 1; bi = pb + 1
        }
        return hunks
    }

    /// 三方合并：两边的改动不重叠时返回合并结果，重叠或紧挨着（两边只在同一处插入新行除外）返回 nil
    static func merge3(base: String, ours: String, theirs: String) -> String? {
        if ours == theirs { return ours }
        if base == ours { return theirs }
        if base == theirs { return ours }
        let b = base.components(separatedBy: "\n")
        let ha = diff(b, ours.components(separatedBy: "\n"))
        let hb = diff(b, theirs.components(separatedBy: "\n"))
        var out: [String] = []
        var pos = 0, i = 0, j = 0
        func touches(_ x: Hunk, _ y: Hunk) -> Bool { x.start <= y.end && y.start <= x.end }
        while i < ha.count || j < hb.count {
            let x = i < ha.count ? ha[i] : nil, y = j < hb.count ? hb[j] : nil
            let h: Hunk
            if let x, let y, touches(x, y) {
                if x.start == y.start && x.end == y.end && x.lines == y.lines { h = x; i += 1; j += 1 }
                else if x.start == x.end && y.start == y.end && x.start == y.start && !versionsOfSameText(x.lines, y.lines) {
                    h = Hunk(start: x.start, end: x.end, lines: insertBoth(x.lines, y.lines)); i += 1; j += 1
                } else { return nil }
            } else if let x, y == nil || x.start < y!.start { h = x; i += 1 }
            else { h = y!; j += 1 }
            out += b[pos..<h.start]
            out += h.lines
            pos = h.end
        }
        out += b[pos...]
        return out.joined(separator: "\n")
    }

    /// 两边插入的行像是同一段话的不同版本（一行是另一行的开头）：不能都留下，按冲突处理
    private static func versionsOfSameText(_ a: [String], _ b: [String]) -> Bool {
        let xs = a.map { $0.trimmingCharacters(in: .whitespaces) }.filter { $0.count >= 2 }
        let ys = b.map { $0.trimmingCharacters(in: .whitespaces) }.filter { $0.count >= 2 }
        return xs.contains { x in ys.contains { y in x.hasPrefix(y) || y.hasPrefix(x) } }
    }

    /// 同一处两边各插入的行：一份是另一份的开头时取长的，否则先 a 后 b（中间的空行不重复）
    private static func insertBoth(_ a: [String], _ b: [String]) -> [String] {
        func starts(_ x: [String], _ y: [String]) -> Bool { y.count <= x.count && Array(x.prefix(y.count)) == y }
        if starts(a, b) { return a }
        if starts(b, a) { return b }
        var a2 = a
        while let last = a2.last, last.trimmingCharacters(in: .whitespaces).isEmpty, let first = b.first, first.trimmingCharacters(in: .whitespaces).isEmpty { a2.removeLast() }
        return a2 + b
    }
}

// MARK: - 合并冲突副本（和服务器 src/notes/merge.ts 的 absorbCopy 同一套规则）

extension NoteMerge {
    private static func trim(_ s: String) -> String { s.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// 把一份冲突副本并回原文：副本多出来的行补进来（只是原文某行写到一半的不补）；同一处不一样时取写得完整的那份，
    /// 分不出来就两份都留（原文在前）；副本里删掉的行原文照留
    static func absorbCopy(_ original: String, _ copy: String) -> String {
        let o = original.components(separatedBy: "\n")
        func norm(_ l: [String]) -> String {
            l.map(trim).filter { !$0.isEmpty }.joined(separator: " ").replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        }
        func partial(_ line: String, _ others: [String]) -> Bool {
            let x = trim(line)
            return !x.isEmpty && others.contains { trim($0).hasPrefix(x) }
        }
        var out: [String] = []
        var pos = 0
        for h in diff(o, copy.components(separatedBy: "\n")) {
            out += o[pos..<h.start]
            let mine = Array(o[h.start..<h.end])
            let near = mine + Array(o[max(0, h.start - 1)..<h.start]) + Array(o[h.end..<min(o.count, h.end + 1)])
            let theirs = h.lines.filter { trim($0).isEmpty || !partial($0, near) }
            if !theirs.contains(where: { !trim($0).isEmpty }) { out += mine }
            else if !mine.contains(where: { !trim($0).isEmpty }) { out += mine + theirs }
            else {
                let a = norm(mine), b = norm(h.lines)
                if b.hasPrefix(a) || b.contains(a) { out += h.lines }
                else if a.hasPrefix(b) || a.contains(b) { out += mine }
                else { out += mine + theirs }
            }
            pos = h.end
        }
        out += o[pos...]
        return out.joined(separator: "\n")
    }

    /// 按副本名里的时间从早到晚依次并回原文
    static func absorbCopies(_ original: String, _ copies: [(path: String, content: String)]) -> String {
        copies.sorted { $0.path < $1.path }.reduce(original) { absorbCopy($0, $1.content) }
    }
}

extension NotePaths {
    /// 冲突副本的原文路径（「名字（冲突副本 设备 MM-DD HHmm）.md」→「名字.md」），不是冲突副本时为 nil
    static func conflictOriginal(_ p: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: "^(.*)（冲突副本 [^（）]*）(\\.[^./]+)$"),
              let m = re.firstMatch(in: p, range: NSRange(location: 0, length: (p as NSString).length)) else { return nil }
        let ns = p as NSString
        return ns.substring(with: m.range(at: 1)) + ns.substring(with: m.range(at: 2))
    }
}
