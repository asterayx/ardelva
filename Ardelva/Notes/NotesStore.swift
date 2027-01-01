import CryptoKit
import Foundation
import Observation

/// Both library surfaces use the same local preferences, scoped to the signed-in account.
@MainActor @Observable
final class LibraryNavigation {
    let session = UUID()
    fileprivate let key: String
    private var values: [String: String] {
        didSet { UserDefaults.standard.set(values, forKey: key) }
    }
    init(account: String) {
        let digest = Data(SHA256.hash(data: Data(account.utf8))).base64EncodedString()
        let storageKey = "library.navigation." + digest
        key = storageKey
        values = UserDefaults.standard.dictionary(forKey: storageKey) as? [String: String] ?? [:]
    }
    var tab: String {
        get { values["tab"] ?? "files" }
        set { values["tab"] = newValue }
    }
    var organization: String? {
        get { values["organization"] }
        set { values["organization"] = newValue }
    }
    var openFolders: String {
        get { values["personal.folders"] ?? "" }
        set { values["personal.folders"] = newValue }
    }
    // Share only enterprise expansion state with the embedded library view.
    var spaceNavigation: [String: String] {
        values.filter { $0.key == "tab" || $0.key.hasPrefix("space/") }
    }
    func updateSpaceNavigation(_ id: String, value: String) {
        guard (id == "tab" && ["files", "tables", "tags"].contains(value)) ||
              (id.hasPrefix("space/") && id.count <= 600 && ["0", "1"].contains(value)) else { return }
        if values[id] != value { values[id] = value }
    }
    func expanded(_ id: String, initial: Bool = false) -> Bool {
        values[id].map { $0 == "1" } ?? initial
    }
    func toggle(_ id: String, initial: Bool = false) {
        values[id] = expanded(id, initial: initial) ? "0" : "1"
    }
}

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
        var created: Date? = nil
        var id: String { path }
        var name: String { NotePaths.fileName(path) }
        var isMarkdown: Bool { !isDir && NotePaths.isMarkdown(path) }
        var isReadme: Bool { !isDir && name.lowercased() == "readme.md" }
        static func navigationOrder(_ a: Item, _ b: Item) -> Bool {
            if a.isReadme != b.isReadme { return a.isReadme }
            if a.isDir != b.isDir { return a.isDir }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
        var displayName: String { isMarkdown ? NotePaths.baseName(path) : name }
    }

    /// 同步状态里的一项：上次和服务器一致时的样子
    typealias Entry = NoteSync.Entry

    private struct SyncState: Codable {
        var seq = 0
        var entries: [String: Entry] = [:]
        /// 同步状态属于哪个服务器 / 账号（换了就从头同步）
        var account = ""
        /// 已开始隔离旧目录，未完成前禁止使用旧清单同步。
        var switching: Bool? = nil
        var pending: NoteSync.Pending? = nil
        var lastAudit: Date? = nil
    }

    @ObservationIgnored weak var cloud: CloudSession?
    /// 笔记内容的语言（账号的 language，App 启动和切换语言时设置）：新写进笔记的默认内容、默认文件夹名用它（见 NoteLang）
    @ObservationIgnored var lang: NoteLang = .zh

    /// 文件夹里的全部条目（按路径排序）
    private(set) var items: [Item] = []
    /// 笔记内容被同步改写时加一（打开的编辑器据此重新载入）
    private(set) var contentVersion: [String: Int] = [:]
    private(set) var isSyncing = false
    private var libraryMode = PersonalLibraryMode.unknown
    var deviceOnly: Bool { libraryMode == .local }
    var migrationAccount: String? {
        guard case .awaitingLink(let account) = libraryMode else { return nil }
        return account
    }
    func pendingSyncCount(organization: String?) -> Int? {
        libraryMode.pendingSyncCount(pendingCount, organization: organization)
    }

    func linkPersonalLibrary() async throws {
        guard let account = migrationAccount, let api = cloud?.api,
              try await DeviceLibrary.replica(api) == account, cloud?.api?.token == api.token else { return }
        DeviceLibrary.link(account)
        DeviceLibrary.scheduleTables()
        libraryMode = .sync
        await sync()
        NotificationCenter.default.post(name: .tablesChanged, object: nil)
    }
    /// 要打开的笔记（存为笔记后点「打开」）
    var openPath: String?
    /// 用链接打开的附件（不是笔记、不是 PDF/PPT）：它所在文件夹的页面出现后用系统预览打开（NotesFolderView）
    var previewRequest: String?
    /// 用链接打开了别的：开着的附件预览都关掉，不挡住新打开的
    var closePreviews = 0
    /// 设置后知识库回到最外层（iPad 侧栏点「知识库」）
    var showRoot = false
    /// 正在显示的笔记（详情页出现时设置），iPad 侧栏用来高亮文件树里的这一篇
    var visiblePath: String?
    /// 「最近打开」存在 UserDefaults 里，改动时加一，让侧栏跟着刷新
    private(set) var recentVersion = 0
    private(set) var lastSync: Date?
    private(set) var blockedPaths: [String] = []
    private(set) var recoveryFiles: [URL] = []
    private(set) var pendingChanges: [String: NoteSync.Pending.Mutation] = [:]
    private var pendingCount: Int { pendingChanges.count }
    private(set) var syncFailure: String?
    var syncError: String?
    /// 不是出错、只是告诉用户一声（例如换了账号，上一个账号的笔记挪到了哪里）；folder：点一下在「文件」/访达里打开
    var syncInfo: (text: String, folder: URL?)?
    /// 上次同步冲突时另存的副本（提示可以点开它，对照后合并、删除）
    var syncConflictPath: String?
    /// 本机一下子少了很多文件（文件夹被清空、被别的 App 移走等）：先不在服务器上删除，等用户确认
    var pendingMassDelete: Int?
    @ObservationIgnored private var allowMassDelete = false

    private(set) var library = LibraryNavigation(account: "")
    @ObservationIgnored private var state = SyncState() { didSet { idIndex = nil } }
    /// 路径（NotePaths.key）→ 服务器 id。笔记列表每一行都要问，不能每次把同步记录扫一遍
    @ObservationIgnored private var idIndex: [String: String]?
    /// 这个笔记库是哪个账号的（服务器 + 用户）；还没登录过是空的。系统搜索的索引、小组件的数据按它区分
    var accountKey: String { state.account }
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

    let root: URL
    /// 正文的后台索引：搜索、反向链接、全部标签都走它，不在主线程读全库
    @ObservationIgnored let index: NoteIndex
    /// 同步用的文件读写（规则在 server/core/sync.ts，见 NoteSync）
    @ObservationIgnored private var syncFiles: NoteSync.Files
    private let stateURL: URL
    private let fm = FileManager.default

    init() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        root = docs.appendingPathComponent("笔记", isDirectory: true)
        index = NoteIndex(root: root)
        syncFiles = NoteSync.Files.folder(root, sha256: NotesStore.sha256)
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        stateURL = support.appendingPathComponent("notes-sync.json")
        try? fm.createDirectory(at: root, withIntermediateDirectories: true)
        if let d = try? Data(contentsOf: stateURL), let s = try? JSONDecoder().decode(SyncState.self, from: d) { state = s }
        library = LibraryNavigation(account: state.account)
        restorePins()
        refreshFolderIcons()
        reload()
    }

    // MARK: 本地文件

    func url(_ path: String) -> URL { root.appendingPathComponent(path) }

    /// 重新扫描文件夹
    func reload() {
        scanGeneration += 1
        setItems(Self.scan(root))
    }

    /// 同上，在后台扫描（同步完以后用：笔记多时扫一遍要一会儿，不卡界面）。
    /// 扫描期间主线程上又重新扫过（新建、改名了笔记）就不用这次的结果，免得盖掉更新的
    func reloadInBackground() async {
        scanGeneration += 1
        let gen = scanGeneration, root = self.root
        let found = await Task.detached(priority: .userInitiated) { Self.scan(root) }.value
        guard gen == scanGeneration else { return }
        setItems(found)
    }
    /// 文件增删/重命名/全量重载时递增；单篇自动保存只改 modified/size 时不变，避免编辑器每 0.8s 重传全库元数据
    private(set) var structureGeneration = 0
    @ObservationIgnored private var scanGeneration = 0

    @ObservationIgnored private var scannedSession: UUID?
    private func setItems(_ found: [String: Item]) {
        let recovery = url(".ardelva-recovery")
        recoveryFiles = Self.scan(recovery).values.filter { !$0.isDir }
            .map { recovery.appendingPathComponent($0.path) }.sorted { $0.path < $1.path }
        pendingChanges = state.pending?.items ?? [:]
        // 每次进知识库、每次同步完都会重扫：什么都没变就到这里为止，不重排、不让所有页面跟着刷新。
        // 换了账号（session 变了）时缓存都清过，照常走一遍
        if scannedSession == library.session, found.count == items.count, items.allSatisfy({ found[$0.path] == $0 }) { return }
        scannedSession = library.session
        items = found.values.sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
        structureGeneration &+= 1
        childIndex = nil
        keyIndex = nil
        LocalNotesAPI.revision = scanGeneration
        NotificationCenter.default.post(name: .localNotesChanged, object: nil)
        refreshTagIndex()
    }

    /// 只更新刚写过的这一项（编辑器每次自动保存都会走到这里，笔记多时重扫整个文件夹要一秒多）。
    /// 是新文件、或者对不上已有的条目（大小写不同等）时退回整个重扫
    private func refreshItem(_ path: String, taskOnly: Bool, updatedTasks: [NoteTodo.Task]?) {
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey, .creationDateKey]
        guard let p = NotePaths.normalize(path.precomposedStringWithCanonicalMapping),
              let i = items.firstIndex(where: { $0.path == p }),
              let v = try? url(p).resourceValues(forKeys: keys), v.isDirectory != true
        else { reload(); return }
        scanGeneration += 1
        items[i] = Item(path: p, isDir: false, size: v.fileSize ?? 0, modified: v.contentModificationDate ?? .distantPast, created: v.creationDate)
        childIndex = nil
        // Install the derived rows only after the atomic write, before any
        // observer reads the new revision. Also invalidate same-timestamp edits.
        if let updatedTasks { taskCache[p] = (items[i].modified, updatedTasks) }
        else { taskCache.removeValue(forKey: p) }
        LocalNotesAPI.revision = scanGeneration
        NotificationCenter.default.post(name: .localNotesChanged, object: nil, userInfo: ["taskOnly": taskOnly])
        refreshTagIndex()
    }

    nonisolated private static func scan(_ root: URL) -> [String: Item] {
        let fm = FileManager.default
        var out: [String: Item] = [:]
        let keys: [URLResourceKey] = [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey, .creationDateKey]
        guard let e = fm.enumerator(at: root, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return out }
        let base = root.standardizedFileURL.path
        for case let u as URL in e {
            let full = u.standardizedFileURL.path
            guard full.hasPrefix(base) else { continue }
            let rel = String(full.dropFirst(base.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/")).precomposedStringWithCanonicalMapping
            guard let path = NotePaths.normalize(rel) else { continue }
            let v = try? u.resourceValues(forKeys: Set(keys))
            out[path] = Item(path: path, isDir: v?.isDirectory ?? false, size: v?.fileSize ?? 0, modified: v?.contentModificationDate ?? .distantPast, created: v?.creationDate)
        }
        return out
    }

    var markdownPaths: [String] { items.filter(\.isMarkdown).map(\.path) }

    // MARK: 别名、最近打开、跳转

    @ObservationIgnored private var aliasCache: [String: (Date, [String])] = [:]
    /// 打开笔记后要跳到的「标题」或「^块ID」（按路径，打开时取走）
    @ObservationIgnored var pendingJump: [String: String] = [:]

    /// 后台读完一批别名时加一（编辑器据此把新的笔记清单交给网页）
    private(set) var aliasVersion = 0
    @ObservationIgnored private var aliasWarming = false

    /// frontmatter 里的别名（按修改时间缓存，只读文件开头）
    func aliases(_ path: String) -> [String] {
        guard let it = items.first(where: { $0.path == path }) else { return [] }
        return aliases(it)
    }

    func aliases(_ it: Item) -> [String] {
        guard it.isMarkdown else { return [] }
        if let c = cachedAliases(it) { return c }
        let list = Self.readAliases(url(it.path))
        aliasCache[it.path] = (it.modified, list)
        return list
    }

    /// 只看缓存，不读文件（每次打开笔记都要给网页全部笔记的清单，不能在主线程上挨个读文件）；
    /// 缓存里没有的在后台读（warmAliases），读完 aliasVersion 加一
    func cachedAliases(_ it: Item) -> [String]? {
        guard it.isMarkdown else { return [] }
        if let c = aliasCache[it.path], c.0 == it.modified { return c.1 }
        warmAliases()
        return nil
    }

    private func warmAliases() {
        guard !aliasWarming else { return }
        let todo = items.filter { $0.isMarkdown && aliasCache[$0.path]?.0 != $0.modified }.map { ($0.path, $0.modified) }
        guard !todo.isEmpty else { return }
        aliasWarming = true
        let root = self.root, session = library.session
        Task.detached(priority: .utility) {
            let read = todo.map { ($0.0, $0.1, NotesStore.readAliases(root.appendingPathComponent($0.0))) }
            await MainActor.run { [weak self] in
                guard let self, session == self.library.session else { return }
                for (path, modified, list) in read { self.aliasCache[path] = (modified, list) }
                self.aliasWarming = false
                if read.contains(where: { !$0.2.isEmpty }) { self.aliasVersion += 1 }
            }
        }
    }

    nonisolated private static func readAliases(_ url: URL) -> [String] {
        guard let h = try? FileHandle(forReadingFrom: url) else { return [] }
        defer { try? h.close() }
        guard let d = try? h.read(upToCount: 4096) else { return [] }
        return NotePaths.aliases(String(decoding: d, as: UTF8.self))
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

    private var recentKey: String { library.key + ".recent" }
    /// 最近打开的笔记路径（最新的在前）。云端模式下合并了服务器的「最近打开」（按账号同步，别的设备、网页打开的也在里面）
    var recent: [String] {
        _ = recentVersion
        return UserDefaults.standard.stringArray(forKey: recentKey) ?? []
    }
    func touchRecent(_ path: String) {
        let list = [path] + recent.filter { $0 != path }
        UserDefaults.standard.set(Array(list.prefix(60)), forKey: recentKey)
        recentVersion += 1
        guard let api = cloudAPI, !deviceOnly, migrationAccount == nil else { return }
        let session = library.session
        Task {
            guard session == library.session else { return }
            if serverId(for: path) == nil {
                guard (try? await syncForCommand()) != nil, serverId(for: path) != nil else { return }
            }
            guard api.token == cloudAPI?.token, api.base == cloudAPI?.base else { return }
            struct B: Encodable { var kind = "note"; var path: String }
            if let r = try? await api.request("POST", "/recent", body: B(path: path), as: RecentList.self),
               session == library.session { self.applyRecent(r.items) }
        }
    }

    /// 服务器上的「最近打开」（GET /api/recent；见 server/src/protocol.ts 的 RecentItem）。置顶（/api/pins）也是这个样子
    struct RecentItem: Codable, Hashable {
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
        let session = library.session
        if let r = try? await api.request("GET", "/recent", as: RecentList.self), session == library.session { applyRecent(r.items) }
    }

    /// 服务器的「最近打开」原样（笔记和对话混在一起，按打开时间）：手机主菜单的「最近」用它
    private(set) var serverRecent: [RecentItem] = []

    /// 笔记在本机的路径（服务器给的 id 按同步状态对应，找不到就用服务器给的路径）
    func localPath(_ it: RecentItem) -> String? {
        guard it.kind == "note" else { return nil }
        return [state.entries[it.id.uppercased()]?.path, it.path].compactMap { $0 }.first(where: { exists($0) })
    }

    // MARK: 置顶（GET/POST /api/pins，按账号同步；变化时推送 pins_changed）

    private var pinsKey: String { library.key + ".pins" }
    private(set) var pins: [RecentItem] = []
    private func restorePins() {
        pins = UserDefaults.standard.data(forKey: pinsKey).flatMap {
            try? JSONDecoder().decode([RecentItem].self, from: $0)
        } ?? []
    }

    private func setPins(_ items: [RecentItem]) {
        pins = items
        if let d = try? JSONEncoder().encode(items) { UserDefaults.standard.set(d, forKey: pinsKey) }
    }

    func isPinned(note path: String) -> Bool {
        pins.contains { localPath($0).map { NotePaths.key($0) == NotePaths.key(path) } == true }
    }

    func isPinned(conversation id: UUID) -> Bool {
        pins.contains { $0.kind == "conv" && $0.id.uppercased() == id.uuidString.uppercased() }
    }

    /// 置顶失败的提示（PinErrorAlert 显示）
    var pinError: String?

    func refreshPins() async {
        guard let api = cloudAPI else { return }
        let session = library.session
        if let r = try? await api.request("GET", "/pins", as: RecentList.self), session == library.session { setPins(r.items) }
    }

    /// WebSocket 的 pins_changed 事件
    func applyPins(_ items: [RecentItem]) { setPins(items) }

    /// 置顶或取消置顶一篇笔记（按路径）或一个对话；先改本机，服务器返回后以它为准，失败时改回去
    func setPinned(note path: String? = nil, conversation id: UUID? = nil, _ pinned: Bool) async throws {
        guard let api = cloudAPI else { throw CloudError.notConfigured }
        struct B: Encodable { var kind: String; var id: String?; var path: String?; var pinned: Bool }
        let session = library.session
        if let path, serverId(for: path) == nil {
            _ = try await syncForCommand()
            guard serverId(for: path) != nil else { throw CloudError.notConfigured }
        }
        let before = pins
        let body: B
        if let path {
            body = B(kind: "note", id: nil, path: path, pinned: pinned)
            if pinned, !isPinned(note: path) { setPins(pins + [RecentItem(kind: "note", id: "", ts: nil, path: path)]) }
            if !pinned { setPins(pins.filter { localPath($0).map { NotePaths.key($0) != NotePaths.key(path) } ?? true }) }
        } else if let id {
            body = B(kind: "conv", id: id.uuidString, path: nil, pinned: pinned)
            if pinned, !isPinned(conversation: id) { setPins(pins + [RecentItem(kind: "conv", id: id.uuidString, ts: nil, path: nil)]) }
            if !pinned { setPins(pins.filter { !($0.kind == "conv" && $0.id.uppercased() == id.uuidString.uppercased()) }) }
        } else { return }
        do {
            let r = try await api.request("POST", "/pins", body: body, as: RecentList.self)
            if session == library.session { setPins(r.items) }
        } catch {
            if session == library.session { setPins(before) }
            throw error
        }
    }

    /// 用服务器的列表重排本地的最近打开：服务器上的在前（笔记 id 按同步状态对应到本地路径），只在本机记过的接在后面
    func applyRecent(_ items: [RecentItem]) {
        guard cloud?.api != nil else { return }
        if serverRecent != items { serverRecent = items }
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
        // 打开一篇笔记后服务器会把同样的列表再发回来：没变就不刷新界面
        let list = Array(paths.prefix(60))
        guard list != recent else { return }
        UserDefaults.standard.set(list, forKey: recentKey)
        recentVersion += 1
    }

    // MARK: 标签

    /// 索引要用的文件清单
    var indexFiles: [NoteIndex.File] {
        items.filter { !$0.isDir }.map { NoteIndex.File(path: $0.path, isMarkdown: $0.isMarkdown, modified: $0.modified) }
    }

    /// 文件夹有变化后在后台重算每篇笔记的标签（只重读改过的那几篇），算完再交给界面
    private func refreshTagIndex() {
        let files = indexFiles, index = self.index
        tagTask?.cancel()
        tagTask = Task { [weak self] in
            let tags = await index.tags(in: files)
            guard !Task.isCancelled else { return }
            self?.tagIndex = tags
        }
    }
    @ObservationIgnored private var tagTask: Task<Void, Never>?
    /// 每篇笔记的标签（后台算好的；「全部标签」和「某个标签下的笔记」用它，不逐篇读盘）
    private(set) var tagIndex: [String: [String]] = [:]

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
        for (_, list) in tagIndex {
            var seen = Set<String>()
            for t in list {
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
        return items.filter { $0.isMarkdown && (tagIndex[$0.path] ?? []).contains { $0.lowercased() == t || $0.lowercased().hasPrefix(t + "/") } }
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
        if let hit = item(matching: path) { return (hit.path, nil) }
        let tpl = NoteTemplates.templatePath(s, s.dailyTemplate)
        var text = "", cursor: Int?
        if exists(tpl) { (text, cursor) = NoteTemplates.render(read(tpl), title: NotePaths.baseName(path), date: d) }
        try write(path, text)
        return (path, cursor)
    }

    /// 首页用的今日手帐：(路径, 关联对话用的 id)。由服务器建（和网页同一篇，id 是服务器的笔记 id）
    func today(_ s: NoteTemplates.Settings) async throws -> MessageContext.NoteRef {
        let api = try await syncForCommand()
        struct R: Decodable { var note: CloudNoteMeta }
        let r: R = try await api.request("POST", "/notes/today")
        if !exists(r.note.path) { await sync() }
        return .init(id: r.note.id, path: r.note.path)
    }

    /// 首页说的话记进今天手帐的「随心聊」，返回记到的那篇
    func jot(_ text: String, _ s: NoteTemplates.Settings) async throws -> MessageContext.NoteRef {
        let api = try await syncForCommand()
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

    /// 和内嵌待办页共用同一次本机写入。writeFromPage 负责刷新编辑器、安排同步。
    private func commitTasks<B: Encodable>(_ body: B, settings s: NoteTemplates.Settings) throws -> String {
        guard cloudAPI != nil, state.switching != true else { throw CloudError.notConfigured }
        let result = LocalNotesAPI.request(method: "POST", path: "/notes/tasks/add",
            body: String(decoding: try JSONEncoder().encode(body), as: UTF8.self),
            settings: ["language": s.lang.rawValue, "notesTemplateFolder": s.templateFolder,
                       "notesDailyFolder": s.dailyFolder, "notesDailyFormat": s.dailyFormat,
                       "notesDailyTemplate": s.dailyTemplate])
        let reply = try JSONSerialization.jsonObject(with: Data(result.body.utf8)) as? [String: Any]
        guard result.status == 200, let line = reply?["line"] as? String else {
            throw CloudError.http(result.status, reply?["error"] as? String ?? String(localized: "未保存"))
        }
        return line
    }

    func addTask(_ text: String, due: String?, defaultDue: String? = nil, _ s: NoteTemplates.Settings) async throws -> String? {
        struct Body: Encodable { var text: String; var due: String?; var defaultDue: String? }
        let line = try commitTasks(Body(text: text, due: due, defaultDue: defaultDue), settings: s)
        return line.range(of: #"📅 \d{4}-\d{2}-\d{2}$"#, options: .regularExpression).map { String(line[$0].suffix(10)) }
    }

    func addPlannedTasks(_ items: [CalendarEventDraft.PlannedTask], _ s: NoteTemplates.Settings) async throws {
        struct Body: Encodable { let items: [CalendarEventDraft.PlannedTask] }
        _ = try commitTasks(Body(items: items), settings: s)
    }

    /// 新建笔记后光标放到哪里（按路径，打开时取走）
    @ObservationIgnored var pendingCursor: [String: Int] = [:]
    /// 点「灵感」新建的笔记：第一次离开时还是空的就删掉，不留一堆只有时间的空笔记（和网页一样）
    @ObservationIgnored var discardIfEmpty: Set<String> = []
    /// 这几篇打开时是阅读状态：刚从外面导入的文件，和这次打开 App 期间切到阅读的（页面重建后接着是阅读，见 NoteDetailView）
    @ObservationIgnored var pendingReading: Set<String> = []
    /// 打开后滚到哪里（UTF-16 偏移；从待办列表打开时用）
    @ObservationIgnored var pendingOffset: [String: Int] = [:]

    // A device-only library never sends personal templates to the organization.
    /// restore：用户点了「补回默认模板」，以前放过又删掉的也重新放一份；返回这次放了几个（只在本机笔记库里算）
    @discardableResult
    func seedTemplatesIfNeeded(_ s: NoteTemplates.Settings, restore: Bool = false) async -> Int {
        guard let api = cloud?.api else { return 0 }
        var added = 0
        do {
            let scope = try await DeviceLibrary.scope(api)
            guard api.token == cloud?.api?.token else { return 0 }
            if let scope {
                let key = "library.templates." + scope
                let previous = UserDefaults.standard.stringArray(forKey: key) ?? []
                var done = Set(previous)
                for entry in NoteTemplates.defaultSet(s.lang) where restore || !done.contains(entry.name) {
                    let path = NoteTemplates.templatePath(s, entry.name)
                    if !exists(path) && !fm.fileExists(atPath: url(path).path) {
                        try write(path, entry.content, sync: false)
                        added += 1
                    }
                    done.insert(entry.name)
                }
                if done.count != previous.count { UserDefaults.standard.set(Array(done), forKey: key) }
            } else {
                let digest = Data(SHA256.hash(data: Data(state.account.utf8))).base64EncodedString()
                let key = "notes.templatesSeeded.v7." + digest
                guard !UserDefaults.standard.bool(forKey: key) else { return 0 }
                try await api.perform("POST", "/notes/seed-templates")
                guard api.token == cloud?.api?.token else { return 0 }
                UserDefaults.standard.set(true, forKey: key)
                await sync()
            }
        } catch { if !Self.isCancelled(error) { syncError = error.localizedDescription } }
        return added
    }

    /// 请求被取消（切账号、页面关掉、App 退到后台）不是出错，不显示成红色提示
    static func isCancelled(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    // MARK: 待办

    @ObservationIgnored private var taskCache: [String: (Date, [NoteTodo.Task])] = [:]

    /// 全部笔记里的待办（模板文件夹除外，没写内容的空条目不算），按修改时间缓存
    func allTasks(excluding templateFolder: String) -> [NoteTodo.Task] {
        let prefix = NotePaths.key(templateFolder) + "/"
        var out: [NoteTodo.Task] = []
        for it in items where it.isMarkdown && !NotePaths.key(it.path).hasPrefix(prefix) {
            let list: [NoteTodo.Task]
            if let c = taskCache[it.path], c.0 == it.modified { list = c.1 } else {
                list = NoteTodo.listed(read(it.path)).map { var t = $0; t.path = it.path; return t }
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
        let line = try taskLine(text, t)
        guard let r = NoteTodo.toggle(text, line: line, today: NoteTodo.today()) else { throw NotesError.taskMoved }
        var rows: [NoteTodo.Task]?
        if let cached = taskCache[t.path], cached.0 == items.first(where: { $0.path == t.path })?.modified,
           cached.0 == (try? url(t.path).resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate {
            rows = NoteTodo.afterToggle(cached.1, task: t, line: line, change: r)
        }
        try saveContent(t.path, r.text, sync: true, taskOnly: true, updatedTasks: rows)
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
        try saveContent(u.path, u.before, sync: true, taskOnly: true)
        bump(u.path)
    }

    /// 给另一篇笔记第 line 行所在的段落加上块 ID（[[笔记#^ 补全时用）
    func addBlockId(_ path: String, line: Int, id: String) {
        let text = read(path)
        guard let r = NoteStructure.ensureBlockId(text, line: line, id: id), r.text != text else { return }
        try? write(path, r.text)
        bump(path)
    }

    /// 一个文件夹下的（文件夹在前，按名字排）。按上级文件夹分好组缓存起来，笔记列表变了才重算
    func children(of folder: String) -> [Item] {
        let all = items   // 读一下，界面才会在列表变了时刷新
        if childIndex == nil {
            childIndex = Dictionary(grouping: all) { NotePaths.parent($0.path) }.mapValues {
                $0.sorted(by: Item.navigationOrder)
            }
        }
        return childIndex?[folder] ?? []
    }
    @ObservationIgnored private var childIndex: [String: [Item]]?
    /// pageIndex 的缓存（NotePages.swift）
    @ObservationIgnored var pageCache: [String: (stamp: PageStamp, entry: NotePages.Entry)] = [:]
    /// 文档列表第二行的摘要（按修改时间、大小缓存；没算过的在后台读文件，算好后刷新列表）
    @ObservationIgnored private var excerptMemo: [String: (mtime: Date, size: Int64, text: String)] = [:]
    @ObservationIgnored private var excerptPending = Set<String>()
    @ObservationIgnored private var excerptBumpScheduled = false
    /// 后台算好一批摘要后加一，读到它的列表行跟着刷新
    private var excerptVersion = 0

    /// 一篇笔记的摘要（正文开头）；还没算好时返回 nil 并在后台算
    func excerpt(_ it: Item) -> String? {
        _ = excerptVersion
        let size = Int64(it.size)
        if let hit = pageCache[it.path], hit.stamp.mtime == it.modified, hit.stamp.size == size { return hit.entry.excerpt }
        if let m = excerptMemo[it.path], m.mtime == it.modified, m.size == size { return m.text }
        guard !excerptPending.contains(it.path) else { return excerptMemo[it.path]?.text }
        excerptPending.insert(it.path)
        let path = it.path, file = url(it.path), mtime = it.modified, session = library.session
        Task.detached(priority: .utility) { [weak self] in
            let text = NotePages.excerpt((try? String(contentsOf: file, encoding: .utf8)) ?? "")
            await self?.excerptReady(path, session: session, mtime: mtime, size: size, text: text)
        }
        // 改过的笔记先显示旧摘要，免得一闪
        return excerptMemo[it.path]?.text
    }

    private func excerptReady(_ path: String, session: UUID, mtime: Date, size: Int64, text: String) {
        guard session == library.session else { return }
        excerptPending.remove(path)
        excerptMemo[path] = (mtime, size, text)
        // 一屏几十行几乎同时算好：合成一次刷新
        guard !excerptBumpScheduled else { return }
        excerptBumpScheduled = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(50))
            guard let self else { return }
            self.excerptBumpScheduled = false
            self.excerptVersion += 1
        }
    }

    var folders: [String] { items.filter(\.isDir).map(\.path) }

    func exists(_ path: String) -> Bool { item(matching: path) != nil }

    /// 按路径找（不分大小写）。整库的路径只规范化一次：以前每次都把全库重算一遍，
    /// 网页接口第一次读全库时（每篇问一次）是笔记数的平方，196 篇就卡住主线程近 1 秒
    private func item(matching path: String) -> Item? {
        let all = items   // 读一下，界面才会在列表变了时刷新
        if keyIndex == nil {
            keyIndex = Dictionary(all.enumerated().map { (NotePaths.key($1.path), $0) }, uniquingKeysWith: { a, _ in a })
        }
        return keyIndex?[NotePaths.key(path)].map { all[$0] }
    }
    @ObservationIgnored private var keyIndex: [String: Int]?

    func read(_ path: String) -> String {
        (try? String(contentsOf: url(path), encoding: .utf8)) ?? ""
    }

    /// 保存一篇笔记（编辑器自动保存、存为笔记）。之后安排同步
    private func mutate(_ path: String, to: String? = nil, delete: Bool = false, _ action: () throws -> Void) throws {
        guard state.switching != true else { throw CloudError.notConfigured }
        guard !state.account.isEmpty else { return try action() }
        let before = state.pending
        var pending = before ?? NoteSync.Pending()
        pending.record(path, to: to, delete: delete, entries: state.entries)
        var next = state
        next.pending = pending
        try JSONEncoder().encode(next).write(to: stateURL, options: .atomic)
        state = next
        pendingChanges = pending.items
        do { try action() }
        catch {
            state.pending = before
            saveState()
            throw error
        }
        if isSyncing { again = true }
    }

    func restoreRecovery(_ file: URL) throws -> String {
        guard recoveryFiles.contains(file) else { throw CocoaError(.fileNoSuchFile) }
        let name = file.deletingPathExtension().lastPathComponent + "-" + String(UUID().uuidString.prefix(8))
        if file.pathExtension.lowercased() == "md" {
            return try create(in: "", title: String(name), content: String(contentsOf: file, encoding: .utf8))
        }
        let saved = try saveAttachment(Data(contentsOf: file), preferredName: String(name) + "." + file.pathExtension)
        return NotePaths.join(folder(.attachments), saved)
    }

    func discardRecovery(_ file: URL) throws {
        guard recoveryFiles.contains(file) else { throw CocoaError(.fileNoSuchFile) }
        try fm.removeItem(at: file)
        recoveryFiles.removeAll { $0 == file }
    }

    /// Preserve a late editor save independently of the main sync journal.
    func recoverEdit(_ path: String, content: String) throws {
        let draft = url(".ardelva-recovery/" + UUID().uuidString + "/" + path)
        try fm.createDirectory(at: draft.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(content.utf8).write(to: draft, options: .atomic)
        recoveryFiles.append(draft)
    }

    func write(_ path: String, _ content: String, sync: Bool = true) throws {
        try saveContent(path, content, sync: sync, taskOnly: false)
    }

    private func saveContent(_ path: String, _ content: String, sync: Bool, taskOnly: Bool, updatedTasks: [NoteTodo.Task]? = nil) throws {
        let u = url(path)
        try fm.createDirectory(at: u.deletingLastPathComponent(), withIntermediateDirectories: true)
        try mutate(path) { try Data(content.utf8).write(to: u, options: .atomic) }
        refreshItem(path, taskOnly: taskOnly, updatedTasks: updatedTasks)
        if sync { scheduleSync(after: 2) }
    }

    func createInspiration() throws -> String {
        let folder = lang.localName(.inspiration, exists: exists)
        let path = try create(in: folder, title: NoteLang.inspirationTitle())
        pendingCursor[path] = 0
        discardIfEmpty.insert(path)
        return path
    }

    /// 离开一篇笔记时调用：是刚点「灵感」建的、而且还是空的，就删掉
    func leave(_ path: String) {
        guard discardIfEmpty.remove(path) != nil, exists(path),
              read(path).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        try? delete(path)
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

    /// 用 Ardelva 打开外面的 Markdown 文件（「文件」、访达、别的 App 里选「用 Ardelva 打开」，或者拖进窗口）：
    /// 存进个人库的根目录，返回笔记路径
    func importMarkdownFile(_ url: URL) throws -> String {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let data = try Data(contentsOf: url)
        guard let text = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .utf16) else { throw CocoaError(.fileReadInapplicableStringEncoding) }
        return try importMarkdown(title: url.deletingPathExtension().lastPathComponent, text: text)
    }

    /// 外面来的别的文件（用 Ardelva 打开、分享过来的 PDF、图片、压缩包…）：原样存进个人库的「附件」，返回路径。
    /// 同名同内容的已经有了就直接用那一个（同一个文件又打开一次不多存一份）
    func importAttachmentFile(_ url: URL, name: String? = nil) throws -> String {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        guard size <= NotePaths.maxAttachmentBytes else { throw NotesError.fileTooBig }
        let saved = try saveAttachment(Data(contentsOf: url), preferredName: name ?? url.lastPathComponent)
        return NotePaths.join(folder(.attachments), saved)
    }

    /// 外面来的一篇 Markdown（用 Ardelva 打开的文件、分享过来的文件）存进个人库的根目录，返回笔记路径。
    /// 同名而且内容一样的笔记已经有了（同一个文件又打开一次）就直接用那一篇，不再多存一份。
    /// 打开时先是阅读状态（别人发来的文件多半是先看，不会一碰就改动）
    func importMarkdown(title: String, text: String) throws -> String {
        // 原文一个字不少地存；超过单篇上限的不存（不截断），告诉用户原因
        guard text.utf8.count <= NotePaths.maxNoteBytes else { throw NotesError.tooBig }
        let same = NotePaths.join("", NotePaths.safeFileName(title) + ".md")
        let path = exists(same) && read(same) == text ? same : try create(in: "", title: title, content: text)
        // 这一篇正开着（同一个文件又打开一次）：不动它现在的状态
        if visiblePath != path { pendingReading.insert(path) }
        return path
    }

    func mkdir(_ path: String) throws {
        guard let p = NotePaths.normalize(path) else { throw NotesError.badPath }
        try mutate(p) { try fm.createDirectory(at: url(p), withIntermediateDirectories: true) }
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
        try mutate(from, to: to) { try fm.moveItem(at: url(from), to: url(to)) }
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
        if idIndex == nil {
            idIndex = Dictionary(state.entries.map { (NotePaths.key($0.value.path), $0.key) }, uniquingKeysWith: { a, _ in a })
        }
        return idIndex?[NotePaths.key(path)]
    }

    /// 依赖个人库现状的服务端命令，先让本机提交得到确认。
    private func syncForCommand() async throws -> CloudAPI {
        guard let api = cloudAPI else { throw CloudError.notConfigured }
        let session = library.session, previous = completedRounds
        await sync()
        while isSyncing { try await Task.sleep(for: .milliseconds(80)) }
        try Task.checkCancellation()
        guard session == library.session, api.token == cloudAPI?.token, api.base == cloudAPI?.base,
              completedRounds != previous, failStreak == 0, migrationAccount == nil,
              !deviceOnly, pendingMassDelete == nil else {
            throw CloudError.http(409, String(localized: "文件尚未同步或已变化，请核对后重试"))
        }
        return api
    }

    /// 等待当前同步和排队的下一轮结束，确认每份输入仍是点按时的内容。
    func confirmedSources(_ path: String, attachments: [String] = []) async throws -> (id: String, files: [String], revisions: [String: Int]) {
        let pending = CloudError.http(409, String(localized: "文件尚未同步或已变化，请核对后重试"))
        let sources = try ([path] + attachments).map { name -> (String, String) in
            guard let hash = syncFiles.hash(name) else { throw pending }
            return (name, hash)
        }
        _ = try await syncForCommand()
        let ids = try sources.map { source -> String in
            let (name, hash) = source
            guard let id = serverId(for: name), let entry = state.entries[id],
                  entry.path == name, entry.hash == hash, syncFiles.hash(name) == hash else { throw pending }
            return id
        }
        let versions = state.entries.filter { ids.contains($0.key) }.mapValues(\.rev)
        return (ids[0], Array(ids.dropFirst()), versions)
    }

    /// 分享前核对用户刚刚保存的版本。同步失败或产生冲突时，不能用旧版本代替。
    func shareSource(for path: String, savedText: String) -> String? {
        guard let id = serverId(for: path), let entry = state.entries[id],
              entry.hash == Self.sha256(Data(savedText.utf8)) else { return nil }
        return id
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
        try mutate(path, delete: true) { try fm.removeItem(at: url(path)) }
        reload()
        scheduleSync(after: 1)
        let folder = NotePaths.parent(path)
        guard NotePaths.isMarkdown(path), !folder.isEmpty else { return }
        for language in [NoteLang.zh, .en] {
            let list = NotePaths.join(folder, language.name(.mailTodo) + ".md")
            guard exists(list) else { continue }
            let before = read(list)
            if let after: String = JSCore.call("todo.finishMailTasks", list, before, path, NoteTodo.today()), after != before {
                try write(list, after)
                bump(list)
            }
        }
    }

    // Keep clipboard ownership in memory and invalidate it on account changes.
    var documentCopy: (session: UUID, change: Int, path: String, hash: String)?

    func attachmentOwners(_ path: String) -> [String] {
        // Before first sync there may be no server id yet.
        [serverId(for: path), Self.sha256(Data(NotePaths.key(path).utf8))].compactMap { $0 }
    }

    /// 存附件（粘贴 / 选择的图片），返回文件名（用于 ![[名字]]）
    func saveAttachment(_ data: Data, preferredName: String, document: String? = nil) throws -> String {
        let ext = (preferredName as NSString).pathExtension.lowercased()
        let stem = NotePaths.safeFileName((preferredName as NSString).deletingPathExtension, fallback: lang == .en ? "Image" : "图片")
        var name = ext.isEmpty ? stem : "\(stem).\(ext)"
        // 同名、同内容的附件已经有了：直接用它（同一个生成的文件存两次不重复）
        if document == nil, let same = items.first(where: { !$0.isDir && $0.name.lowercased() == name.lowercased() }),
           (try? Data(contentsOf: url(same.path))) == data {
            return same.name
        }
        if items.contains(where: { $0.name.lowercased() == name.lowercased() }) {
            name = "\(stem)-\(UUID().uuidString.prefix(10))" + (ext.isEmpty ? "" : ".\(ext)")
        }
        var dir = folder(.attachments)
        if let document, let owner = attachmentOwners(document).first { dir += "/" + owner }
        let path = "\(dir)/\(name)"
        try fm.createDirectory(at: url(dir), withIntermediateDirectories: true)
        try mutate(path) { try data.write(to: url(path), options: .atomic) }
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

    typealias Backlink = NoteIndex.Backlink
    typealias SearchHit = NoteIndex.SearchHit

    /// 哪些笔记链接到了 path（在后台查）
    func backlinks(to path: String) async -> [Backlink] {
        await index.backlinks(to: path, in: indexFiles)
    }

    /// 搜索路径和正文（在后台查；调用的任务被取消时提前结束，返回空）
    func search(_ query: String) async -> [SearchHit] {
        await index.search(query, in: indexFiles)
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

    private var completedRounds = 0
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
        if try await DeviceLibrary.scope(api) != nil {
            guard name.lowercased().hasSuffix(".md"), let path = NotePaths.normalize(folder.isEmpty ? name : folder + "/" + name),
                  !exists(path) else { throw CloudError.http(409, String(localized: "请导入名称不重复的 Markdown 文件")) }
            try write(path, String(contentsOf: file, encoding: .utf8))
            return ImportResult(notes: [path], files: [], root: folder, skipped: [])
        }
        _ = try await syncForCommand()
        guard cloudAPI?.token == api.token, cloudAPI?.base == api.base else { throw CloudError.notConfigured }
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
        // 已经有一轮同步在跑时 sync() 只是排队、马上返回：等它把导入的笔记取回来，
        // 否则调用方接着打开的是一篇本机还没有的笔记（空白页，文件夹里也看不到）
        while isSyncing && !Task.isCancelled { try? await Task.sleep(for: .milliseconds(80)) }
        return r
    }

    /// 登录之前完成本机目录切换，避免新账号短暂看到旧笔记。
    func prepareSignIn(_ api: CloudAPI, userID: String) throws {
        try prepareAccount(api, userID: userID)
    }

    private func prepareAccount(_ api: CloudAPI, userID: String?) throws {
        // 换了服务器或账号：从头同步。上一个账号的笔记不能传到新账号里：整个文件夹挪到一边留作备份，
        // 新账号的笔记重新下载。第一次同步（以前没登录过）时本机已有的笔记照常上传
        let digest = Data(SHA256.hash(data: Data(api.token.utf8))).base64EncodedString()
        let (account, fixedToken) = CloudAccount.noteIdentity(server: api.base, token: api.token, userID: userID, digest: digest)
        if state.account != account || state.switching == true {
            defer {
                LocalNotesAPI.invalidateVault()
                blockedPaths = []
                recoveryFiles = []
                lastSync = nil
                failStreak = 0
                syncFailure = nil
                libraryMode = .unknown
                pendingChanges = state.pending?.items ?? [:]
                library = LibraryNavigation(account: state.account)
                aliasWarming = false
                aliasCache.removeAll()
                taskCache.removeAll()
                pageCache.removeAll()
                tagCache.removeAll()
                tagIndex = [:]
                Task { [index] in await index.reset() }
                iconCache.removeAll()
                excerptMemo.removeAll()
                excerptPending.removeAll()
                pendingJump.removeAll()
                pendingCursor.removeAll()
                discardIfEmpty.removeAll()
                pendingOffset.removeAll()
                serverRecent = []
                recentVersion += 1
                restorePins()
            }
            // 旧状态损坏或临时不可读时，不能把整库当成首次登录时的待上传文件。
            if state.account.isEmpty && fm.fileExists(atPath: stateURL.path) {
                state = try JSONDecoder().decode(SyncState.self, from: Data(contentsOf: stateURL))
            }
            if let fixedToken, state.account == fixedToken && state.switching != true {
                var migrated = state
                migrated.account = account
                try JSONEncoder().encode(migrated).write(to: stateURL, options: .atomic)
                state = migrated
            }
            if state.account != account || state.switching == true {
                let next = SyncState(seq: 0, entries: [:], account: account)
                if !state.account.isEmpty {
                    // 若在移开目录之后、写入新状态之前崩溃，下次无论登录哪个账号都先隔离目录。
                    // 不能让旧的同步清单把空目录当成用户删除了全部笔记。
                    var switching = state
                    switching.switching = true
                    try JSONEncoder().encode(switching).write(to: stateURL, options: .atomic)
                    state = switching
                    try setAsidePreviousAccount()
                    openPath = nil
                    visiblePath = nil
                    contentVersion.removeAll()
                    showRoot = true
                }
                try JSONEncoder().encode(next).write(to: stateURL, options: .atomic)
                state = next
                syncFiles = NoteSync.Files.folder(root, sha256: NotesStore.sha256)
                movedPaths.removeAll()
                refreshFolderIcons()
                pendingMassDelete = nil
                allowMassDelete = false
            }
        }
    }

    private func retrySync(_ error: Error) {
        SyncFailures.shared.record(.notes, error)
        failStreak += 1
        if !Self.isCancelled(error) { syncFailure = error.localizedDescription }
        scheduleSync(after: SyncFailures.backoff(failStreak))
    }

    func sync() async {
        guard let cloud, let api = cloud.api else { return }
        if isSyncing { again = true; return }
        isSyncing = true
        defer { isSyncing = false }
        do {
            let bound = Keychain.account
            try prepareAccount(api, userID: bound?.token(for: api.base) == api.token ? bound?.userID : nil)
            // Discover policy before constructing the sync transport, including
            // on a fresh install. An unavailable policy must never trigger uploads.
            let local = try await DeviceLibrary.scope(api) != nil
            let replica = try await DeviceLibrary.replica(api)
            guard cloud.api?.base == api.base, cloud.api?.token == api.token else { return }
            if local {
                syncFailure = nil
                libraryMode = .local
                syncError = nil
                return
            }
            if let account = replica, !DeviceLibrary.linked(account) {
                let hasTables = try await DeviceLibrary.hasDeviceTables(account)
                if hasTables || (state.entries.isEmpty && !Self.scan(root).isEmpty) {
                    syncFailure = nil
                    libraryMode = .awaitingLink(account)
                    return
                }
                DeviceLibrary.link(account)
                DeviceLibrary.scheduleTables()
            }
            libraryMode = .sync
        } catch {
            guard cloud.isCurrent(api) else { return }
            retrySync(error)
            return
        }
        repeat {
            again = false
            let r: NoteSync.Outcome
            let sent = state.pending ?? NoteSync.Pending()
            let audit = Date().timeIntervalSince(state.lastAudit ?? .distantPast) >= 86400
            do {
                let snapshot = NoteSync.State(seq: audit ? 0 : state.seq, entries: state.entries, identities: sent.identities)
                r = try await NoteSync.run(files: syncFiles, state: snapshot,
                                           allowMassDelete: allowMassDelete, transport: Self.transport(api))
            } catch {
                // 规则包本身出了问题（不该发生）：当作一次失败，状态不动
                guard cloud.isCurrent(api) else { return }
                retrySync(error)
                break
            }
            guard cloud.api?.base == api.base, cloud.api?.token == api.token else {
                scheduleSync(after: 0.2)
                return
            }
            let previous = state.entries
            apply(r)
            if pendingMassDelete == nil {
                state.pending?.acknowledge(sent, previous: previous, result: r, files: syncFiles)
                if audit && r.cancelled != true && r.error == nil { state.lastAudit = Date() }
            }
            guard saveState() else {
                failStreak += 1
                scheduleSync(after: SyncFailures.backoff(failStreak))
                break
            }
            if r.cancelled == true {
                scheduleSync(after: SyncFailures.backoff(failStreak))
                break
            }
            if let e = r.error {
                if let underlying = r.underlying { retrySync(underlying) }
                else if let status = e.status { retrySync(CloudError.http(status, e.message)) }
                else { retrySync(e) }
                break
            }
            syncFailure = nil
            failStreak = 0
            completedRounds += 1
            blockedPaths = r.notices.filter { ["noteTooBig", "fileTooBig", "notText"].contains($0.kind) }.map(\.path)
            if pendingMassDelete == nil && pendingCount == 0 && blockedPaths.isEmpty && r.notices.isEmpty {
                lastSync = Date()
            }
        } while again
        // 扫描期间到达的服务器通知不能被正在结束的这一轮吞掉。
        again = false
        await reloadInBackground()
        if again { scheduleSync() }
    }

    /// 一次同步的结果记到界面上：新的同步状态、改写了哪些文件、要提示用户的事
    private func apply(_ r: NoteSync.Outcome) {
        state.seq = r.state.seq
        state.entries = r.state.entries
        allowMassDelete = r.allowMassDelete
        if r.massDeleteKnown { pendingMassDelete = r.pendingMassDelete }
        for (old, new) in r.moved { movedPaths[old] = new }
        for p in r.written { bump(p) }
        if let c = r.conflictPath { syncConflictPath = c }
        for n in r.notices {
            switch n.kind {
            case "noteTooBig": syncError = String(localized: "「\(n.path)」超过 1 MB，没有同步")
            case "notText": syncError = String(localized: "「\(n.path)」不是 UTF-8 文本，没有同步")
            case "fileTooBig": syncError = String(localized: "「\(n.path)」超过 50 MiB，没有同步")
            case "conflict":
                syncError = String(localized: "「\(NotePaths.baseName(n.path))」在别处也改了同一处，你的版本另存为「\(NotePaths.baseName(n.copy ?? ""))」")
            default: break
            }
        }
    }

    /// 同步规则要发的请求，带上登录信息发给服务器。服务器的回答（包括 4xx）原样交回去，没连上才抛错
    private static func transport(_ api: CloudAPI) -> NoteSync.Transport {
        @Sendable func send(_ method: String, _ path: String, _ body: Data?, _ type: String, _ timeout: TimeInterval) async throws -> (status: Int, body: Data) {
            do {
                return (200, try await api.raw(method, path, body: body, contentType: type, timeout: timeout))
            } catch CloudError.http(let code, let msg) {
                return (code, (try? JSONSerialization.data(withJSONObject: ["error": msg])) ?? Data("{}".utf8))
            }
        }
        return NoteSync.Transport(
            json: { method, path, body in try await send(method, path, body.map { Data($0.utf8) }, "application/json", 60) },
            download: { path in try await send("GET", path, nil, "application/json", 300) },
            upload: { path, data, type in try await send("PUT", path, data, type, 300) })
    }

    /// 上一个账号的笔记挪到「文稿/笔记（上一个账号 日期）」，不同步、不删除
    private func setAsidePreviousAccount() throws {
        let stamp = Date().formatted(.iso8601.year().month().day().dateSeparator(.dash))
        let base = root.deletingLastPathComponent()
        var dest = base.appendingPathComponent(String(localized: "笔记（上一个账号 \(stamp)）"), isDirectory: true)
        var n = 2
        while fm.fileExists(atPath: dest.path) {
            dest = base.appendingPathComponent(String(localized: "笔记（上一个账号 \(stamp)）") + " \(n)", isDirectory: true)
            n += 1
        }
        if try NoteSync.prepareFolder(root, backup: dest) {
            #if targetEnvironment(macCatalyst)
            syncInfo = (String(localized: "换了账号：上一个账号的笔记已移到「\(dest.lastPathComponent)」文件夹，点这里在访达中打开"), dest)
            #else
            syncInfo = (String(localized: "换了账号：上一个账号的笔记已移到「文件」App 里的「\(dest.lastPathComponent)」"), nil)
            #endif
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
        let s = NoteSync.forgetMissing(files: syncFiles, state: NoteSync.State(seq: state.seq, entries: state.entries))
        state.seq = s.seq
        state.entries = s.entries
        saveState()
        scheduleSync()
    }

    @discardableResult
    private func saveState() -> Bool {
        do {
            try JSONEncoder().encode(state).write(to: stateURL, options: .atomic)
            pendingChanges = state.pending?.items ?? [:]
            refreshFolderIcons()
            return true
        } catch {
            syncError = error.localizedDescription
            SyncFailures.shared.record(.notes, error)
            return false
        }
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
        let api = try await syncForCommand()
        struct B: Encodable { var path: String; var icon: String? }
        struct R: Decodable { var note: CloudNoteMeta }
        let _: R = try await api.request("POST", "/notes/folder-icon", body: B(path: path, icon: icon))
        guard api.token == cloudAPI?.token, api.base == cloudAPI?.base else { return }
        await sync()
    }

    static func sha256(_ d: Data) -> String { SHA256.hash(data: d).map { String(format: "%02x", $0) }.joined() }

}

enum NotesError: LocalizedError {
    case badPath
    case exists(String)
    case taskMoved
    case tooBig
    case fileTooBig
    var errorDescription: String? {
        switch self {
        case .tooBig: return String(localized: "笔记超过 1 MB，请拆成几篇")
        case .fileTooBig: return String(localized: "文件超过 50 MB，不能存进知识库")
        case .taskMoved: return String(localized: "这条待办在别处被改过了，刷新后再试")
        case .badPath: return String(localized: "名字不合法：不能以 . 开头，不能包含 / \\ : * ? \" < > | 等字符")
        case .exists(let p): return String(localized: "「\(NotePaths.fileName(p))」已经存在")
        }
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
