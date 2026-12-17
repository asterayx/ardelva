import Foundation
import Observation

@MainActor
@Observable
final class AppStore {
    var providers: [Provider] = []
    var selectedProviderID: UUID?
    var conversations: [Conversation] = [] { didSet { conversationsChanged = true } }
    /// 对话有没有改过、还没写进文件（设置等别的东西保存时，不用把所有对话再编码一遍）
    @ObservationIgnored private var conversationsChanged = false
    /// 对话文件读完了没有（很大的文件在后台读）；没读完之前不写对话文件，免得拿空的盖掉
    @ObservationIgnored private var conversationsLoaded = false
    @ObservationIgnored private var conversationsGeneration = 0
    /// 这次启动以后已经按服务器的对话列表对过一遍（见 serverListApplied）。对过以后，文件里多出来的对话是服务器上已经删掉的
    @ObservationIgnored private var serverListSeen = false
    var customTools: [CustomToolDef] = []
    var memories: [Memory] = []
    var settings = AppSettings()
    var mcpServers: [MCPServer] = []
    /// 语音识别、网页搜索等服务，每类可保存多个
    var services: [ServiceConfig] = []
    /// 每类当前使用的服务：category.rawValue → id
    var activeServiceIDs: [String: UUID] = [:]

    /// 正在流式输出的回复：收到的文字先放在这里，不直接写进 conversations。
    /// conversations 每改一次，读它的界面（侧栏、对话列表、每个对话页）都要重算；流式输出一秒改二十次，
    /// 这些界面跟着白算。放在单独的属性里，只有正在显示这条回复的对话页会刷新。
    /// 完整消息到达（或者整个对话重新取回）时清掉对应的一项。
    private(set) var liveReplies: [UUID: LiveReply] = [:]
    struct LiveReply: Equatable {
        var text: String
        var reasoning: String?
    }

    // 以下不保存：界面跳转用
    /// 设置后对话列表会打开这个对话（分享扩展、快捷指令进来时用）
    var openConversationID: UUID?
    /// 当前选中的 Tab
    var selectedTab: AppTab = .chats
    /// 设置后对话页回到对话列表（iPad 侧栏的「全部对话…」）
    var showConversationList = false
    /// 正在显示的对话（聊天页出现时设置），用来决定刷新哪个对话、是否需要跳转去确认
    var visibleConversationID: UUID?
    /// 保存后同步配置；用户删除对话时同步删除服务端的对话
    @ObservationIgnored var didSave: (@MainActor () -> Void)?
    @ObservationIgnored var didDeleteConversation: (@MainActor (UUID) -> Void)?
    /// 旧版本「本机模式」的对话：只为一次性迁移成笔记（见 LocalModeMigration），迁移完就清空
    @ObservationIgnored private(set) var legacyLocalConversations: [Conversation] = []

    private struct Persisted: Codable {
        var providers: [Provider]
        var selectedProviderID: UUID?
        /// 旧版本本机模式的对话（迁移完是空的）
        var conversations: [Conversation]
        var customTools: [CustomToolDef]
        var memories: [Memory]
        var settings: AppSettings
        var mcpServers: [MCPServer]?   // 可选：兼容旧版本数据
        var services: [ServiceConfig]?
        var activeServiceIDs: [String: UUID]?
        /// 旧版本把服务器上对话的本机缓存也放在这个文件里；现在单独存在 conversationsURL，这里只为读旧文件
        var cloudConversations: [Conversation]?
    }

    /// 放在 App Group 共享容器里，分享 / 翻译扩展可以读取服务商配置
    private static var fileURL: URL { AppGroup.stateURL }
    /// 服务器上对话的本机缓存，单独一个文件：对话多了以后有几兆到几十兆，
    /// 不让它拖慢启动（设置要先读出来）和每一次保存设置
    private static var conversationsURL: URL { fileURL.deletingLastPathComponent().appendingPathComponent("conversations.json") }
    /// 对话文件不超过这么大就在启动时直接读（几毫秒），更大的放到后台读
    private static let inlineLoadLimit = 1_000_000

    init() {
        AppGroup.migrateFromDocuments()
        load()
        let seedDefaults = Keychain.account == nil
        if seedDefaults && providers.isEmpty {
            let p = Provider.presets[0]
            providers = [p]
            selectedProviderID = p.id
        }
        // 默认服务：语音识别、向量化、重排用 tg.ardelva.ai（与默认模型同一台服务器），
        // 网页提取、地图、朗读用免费的本机 / 系统服务。与服务端 defaultConfig() 保持一致
        for c in [ServiceCategory.speech, .extract, .maps, .embedding, .rerank, .tts] where seedDefaults && servicesOf(c).isEmpty {
            services.append(ServiceConfig.presets(for: c)[0])
        }
        // 旧版本的密钥搬到共享钥匙串组，扩展才能用
        Keychain.migrateToShared(keys: providers.map(\.keychainKey) + services.map(\.keychainKey)
                                 + customTools.map(\.keychainKey) + mcpServers.map(\.keychainKey)
                                 + ["cloud.token"])   // 云端登录令牌：扩展里的翻译、问答走服务器时要用
    }

    var translateProvider: Provider? {
        providers.first { $0.id == settings.translateProviderID } ?? currentProvider
    }

    // MARK: 持久化

    private func load() {
        let url = Self.fileURL
        // 新装的 App 没有状态文件：对话也算读完了（之后同步到的照常保存）
        guard let data = try? Data(contentsOf: url) else { conversationsLoaded = true; return }
        do {
            let s = try JSONDecoder().decode(Persisted.self, from: data)
            providers = s.providers
            selectedProviderID = s.selectedProviderID
            legacyLocalConversations = s.conversations
            customTools = s.customTools
            memories = s.memories
            settings = s.settings
            mcpServers = s.mcpServers ?? []
            services = s.services ?? []
            activeServiceIDs = s.activeServiceIDs ?? [:]
            if let old = s.cloudConversations {
                // 旧版本：对话在同一个文件里。直接用，下次保存时分开存
                conversations = old
                conversationsLoaded = true
                conversationsChanged = true
            } else {
                loadConversations()
            }
        } catch {
            // 数据结构变化导致解码失败时，先备份旧文件，避免直接覆盖丢数据
            let backup = url.deletingLastPathComponent()
                .appendingPathComponent("state.broken-\(Int(Date().timeIntervalSince1970)).json")
            try? FileManager.default.copyItem(at: url, to: backup)
            loadConversations()
        }
    }

    /// done：写完以后调用（在写文件的队列上）。进后台时用它结束向系统要的后台时间
    func save(wait: Bool = false, then done: (@Sendable () -> Void)? = nil) {
        let s = Persisted(providers: providers, selectedProviderID: selectedProviderID,
                          conversations: legacyLocalConversations, customTools: customTools,
                          memories: memories, settings: settings, mcpServers: mcpServers,
                          services: services, activeServiceIDs: activeServiceIDs,
                          cloudConversations: nil)
        // 对话只在改过、而且文件已经读完时才写
        let chats: [Conversation]? = conversationsLoaded && conversationsChanged ? conversations : nil
        if chats != nil { conversationsChanged = false }
        // 编码、写文件放到后台（对话多了以后要几十毫秒，在主线程上会卡输入）；串行队列保证按顺序写
        let url = Self.fileURL, chatsURL = Self.conversationsURL
        let write = {
            // 先写对话：从旧版本升级时，状态文件里的对话要等新文件写好了才去掉
            var chatsSaved = true
            if let chats {
                if let d = try? JSONEncoder().encode(chats) {
                    chatsSaved = (try? d.write(to: chatsURL, options: .atomic)) != nil
                } else { chatsSaved = false }
            }
            if chatsSaved || FileManager.default.fileExists(atPath: chatsURL.path), let d = try? JSONEncoder().encode(s) {
                try? d.write(to: url, options: .atomic)
            }
            done?()
        }
        if wait { Self.writeQueue.sync(execute: write) } else { Self.writeQueue.async(execute: write) }
        didSave?()
    }

    /// 读对话文件。小文件直接读；大文件放到后台读，读完合进来（这期间从服务器同步到的对话保留）
    private func loadConversations() {
        let url = Self.conversationsURL
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
        guard size > Self.inlineLoadLimit else {
            if let d = try? Data(contentsOf: url), let list = try? JSONDecoder().decode([Conversation].self, from: d) {
                conversations = list
            }
            conversationsLoaded = true
            conversationsChanged = false
            return
        }
        let generation = conversationsGeneration
        Task.detached(priority: .userInitiated) { [weak self] in
            let list = (try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode([Conversation].self, from: $0) } ?? []
            await self?.adoptLoadedConversations(list, generation: generation)
        }
    }

    private func adoptLoadedConversations(_ loaded: [Conversation], generation: Int) {
        // 读的过程中退出登录了：不要了
        guard generation == conversationsGeneration, !conversationsLoaded else { return }
        let merged = Self.merge(loaded: loaded, current: conversations, serverListSeen: serverListSeen)
        conversations = merged
        conversationsLoaded = true
        // 合出来的和文件里的不一样就要写回去：包括服务器说一个都没有、文件里的全去掉了的情况
        //（不写的话下次离线启动，删掉的对话又从文件里出来）
        conversationsChanged = Self.needsSave(loaded: loaded, merged: merged)
    }

    /// 已经按服务器的对话列表更新过现有的对话（CloudSession.syncConversations）
    func serverListApplied() { serverListSeen = true }

    /// 文件里读出来的对话和读的过程中已经有的（刚从服务器同步到的）合在一起：
    /// 同一个对话以现有的为准，现有的还没有消息时用文件里的消息。
    /// 文件里有、现有的里面没有的：还没和服务器对过时留着（离线时照样看得到）；
    /// 已经对过（serverListSeen）就是服务器上删掉了的，不能再放回来，只留还没发出去的空对话
    nonisolated static func merge(loaded: [Conversation], current: [Conversation], serverListSeen: Bool = false) -> [Conversation] {
        let now = Dictionary(current.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var merged: [Conversation] = [], seen = Set<UUID>()
        for c in loaded where seen.insert(c.id).inserted {
            if var keep = now[c.id] {
                if keep.messages.isEmpty { keep.messages = c.messages }
                merged.append(keep)
            } else if !serverListSeen || c.messages.isEmpty {
                merged.append(c)
            }
        }
        for c in current where seen.insert(c.id).inserted { merged.append(c) }
        return merged
    }

    /// 后台读完、合并以后，对话文件要不要重写
    nonisolated static func needsSave(loaded: [Conversation], merged: [Conversation]) -> Bool { merged != loaded }

    private static let writeQueue = DispatchQueue(label: "ardelva.store.write", qos: .utility)

    /// 退出登录：清掉本机缓存的对话
    func clearCloudConversations() {
        // 文件还在后台读也不等了：读出来的不要，空的照样写进文件
        conversationsGeneration += 1
        serverListSeen = false
        conversationsLoaded = true
        conversations = []
        liveReplies = [:]
        openConversationID = nil
        save()
    }

    /// 旧版本的本机对话和记忆已经存成笔记：从状态文件里删掉
    func dropLegacyLocalData() {
        legacyLocalConversations = []
        memories = []
        save()
    }

    // MARK: 服务商

    var currentProvider: Provider? {
        providers.first { $0.id == selectedProviderID } ?? providers.first
    }

    func upsertProvider(_ p: Provider, apiKey: String) {
        if let i = providers.firstIndex(where: { $0.id == p.id }) { providers[i] = p }
        else { providers.append(p) }
        Keychain.set(apiKey, for: p.keychainKey)
        if selectedProviderID == nil || !providers.contains(where: { $0.id == selectedProviderID }) {
            selectedProviderID = p.id
        }
        save()
    }

    func deleteProvider(_ id: UUID) {
        if let p = providers.first(where: { $0.id == id }) { Keychain.delete(p.keychainKey) }
        providers.removeAll { $0.id == id }
        if selectedProviderID == id { selectedProviderID = providers.first?.id }
        save()
    }

    // MARK: 对话

    func newConversation() -> UUID {
        let c = Conversation()
        conversations.append(c)
        save()
        return c.id
    }

    func deleteConversation(_ id: UUID) {
        // 只删附件；生成的文件留在「导出」文件夹里，用户可能还要用
        conversation(id)?.messages.flatMap { $0.attachments ?? [] }.forEach(AttachmentStore.delete)
        conversations.removeAll { $0.id == id }
        didDeleteConversation?(id)
        save()
    }

    /// 服务端通知对话已删除：只删本机副本，不再通知服务端
    func removeConversationLocally(_ id: UUID) {
        conversation(id)?.messages.flatMap { $0.attachments ?? [] }.forEach(AttachmentStore.delete)
        conversations.removeAll { $0.id == id }
    }

    func conversation(_ id: UUID) -> Conversation? {
        conversations.first { $0.id == id }
    }

    /// 对话页显示用：流式输出中的回复换成最新收到的文字
    func liveConversation(_ id: UUID) -> Conversation? {
        guard var c = conversation(id) else { return nil }
        guard !liveReplies.isEmpty else { return c }
        for i in c.messages.indices {
            guard let live = liveReplies[c.messages[i].id] else { continue }
            c.messages[i].text = live.text
            c.messages[i].reasoning = live.reasoning
        }
        return c
    }

    func messages(_ convID: UUID) -> [ChatMessage] {
        liveConversation(convID)?.messages ?? []
    }

    /// 流式输出收到新的一段：在已有文字（上一次收到的，或者消息里存着的）后面接上
    func streamReply(_ msgID: UUID, in convID: UUID, _ change: (inout LiveReply) -> Void) {
        var live: LiveReply
        if let cur = liveReplies[msgID] { live = cur }
        else if let m = conversation(convID)?.messages.first(where: { $0.id == msgID }) { live = LiveReply(text: m.text, reasoning: m.reasoning) }
        else { return }
        let before = live
        change(&live)
        if live != before || liveReplies[msgID] == nil { liveReplies[msgID] = live }
    }

    /// 完整的消息到了：之后以 conversations 里的为准
    func endLiveReplies<S: Sequence>(_ ids: S) where S.Element == UUID {
        guard !liveReplies.isEmpty else { return }
        for id in ids where liveReplies[id] != nil { liveReplies[id] = nil }
    }

    func append(_ m: ChatMessage, to convID: UUID) {
        guard let i = conversations.firstIndex(where: { $0.id == convID }) else { return }
        conversations[i].messages.append(m)
        conversations[i].updatedAt = Date()
        if m.role == .user && (conversations[i].title == "新对话" || conversations[i].title == String(localized: "新对话")) {
            let t = m.text.trimmingCharacters(in: .whitespacesAndNewlines)
            conversations[i].title = t.isEmpty ? String(localized: "附件：\(m.attachments?.first?.filename ?? "")") : String(t.prefix(30))
        }
    }

    func update(_ msgID: UUID, in convID: UUID, _ change: (inout ChatMessage) -> Void) {
        guard let i = conversations.firstIndex(where: { $0.id == convID }),
              let j = conversations[i].messages.firstIndex(where: { $0.id == msgID }) else { return }
        change(&conversations[i].messages[j])
    }

    func removeMessage(_ msgID: UUID, in convID: UUID) {
        guard let i = conversations.firstIndex(where: { $0.id == convID }) else { return }
        conversations[i].messages.removeAll { $0.id == msgID }
        endLiveReplies([msgID])
    }

    // MARK: 自定义工具

    func upsertCustomTool(_ t: CustomToolDef, secret: String) {
        if let i = customTools.firstIndex(where: { $0.id == t.id }) { customTools[i] = t }
        else { customTools.append(t) }
        Keychain.set(secret, for: t.keychainKey)
        save()
    }

    func deleteCustomTool(_ id: UUID) {
        if let t = customTools.first(where: { $0.id == id }) { Keychain.delete(t.keychainKey) }
        customTools.removeAll { $0.id == id }
        save()
    }

    func setBuiltin(_ id: String, enabled: Bool) {
        settings.disabledBuiltins.removeAll { $0 == id }
        if !enabled { settings.disabledBuiltins.append(id) }
        save()
    }

    // MARK: MCP 服务器

    func upsertMCPServer(_ s: MCPServer, token: String) {
        var s = s
        // 预置的免费搜索：名称、地址固定，只能改 Key、开关、确认
        if let p = MCPServer.defaultSearchPresets.first(where: { $0.id == s.id }) {
            s.name = p.name; s.url = p.url; s.defaultSearch = true
        }
        if let i = mcpServers.firstIndex(where: { $0.id == s.id }) { mcpServers[i] = s }
        else { mcpServers.append(s) }
        Keychain.set(token, for: s.keychainKey)
        save()
    }

    func deleteMCPServer(_ id: UUID) {
        guard !MCPServer.defaultSearchPresets.contains(where: { $0.id == id }) else { return }   // 预置的不能删除
        if let s = mcpServers.first(where: { $0.id == id }) { Keychain.delete(s.keychainKey) }
        mcpServers.removeAll { $0.id == id }
        save()
    }

    // MARK: 语音识别 / 搜索等服务

    func servicesOf(_ c: ServiceCategory) -> [ServiceConfig] {
        services.filter { $0.kind.category == c }
    }

    func activeService(_ c: ServiceCategory) -> ServiceConfig? {
        let list = servicesOf(c)
        return list.first { $0.id == activeServiceIDs[c.rawValue] } ?? list.first
    }

    func setActiveService(_ s: ServiceConfig) {
        activeServiceIDs[s.kind.category.rawValue] = s.id
        save()
    }

    func upsertService(_ s: ServiceConfig, key: String) {
        if let i = services.firstIndex(where: { $0.id == s.id }) { services[i] = s }
        else { services.append(s) }
        Keychain.set(key, for: s.keychainKey)
        if activeServiceIDs[s.kind.category.rawValue] == nil { activeServiceIDs[s.kind.category.rawValue] = s.id }
        save()
    }

    func deleteService(_ id: UUID) {
        guard let s = services.first(where: { $0.id == id }) else { return }
        Keychain.delete(s.keychainKey)
        services.removeAll { $0.id == id }
        if activeServiceIDs[s.kind.category.rawValue] == id {
            activeServiceIDs[s.kind.category.rawValue] = servicesOf(s.kind.category).first?.id
        }
        save()
    }
}

enum AppTab: Hashable {
    case chats, notes, plan, translate, more
}
