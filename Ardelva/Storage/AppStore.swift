import Foundation
import Observation

@MainActor
@Observable
final class AppStore {
    var providers: [Provider] = []
    var selectedProviderID: UUID?
    var conversations: [Conversation] = []
    var customTools: [CustomToolDef] = []
    var memories: [Memory] = []
    var settings = AppSettings()
    var mcpServers: [MCPServer] = []
    /// 语音识别、网页搜索等服务，每类可保存多个
    var services: [ServiceConfig] = []
    /// 每类当前使用的服务：category.rawValue → id
    var activeServiceIDs: [String: UUID] = [:]

    // 以下不保存：界面跳转用
    /// 设置后对话列表会打开这个对话（分享扩展、快捷指令进来时用）
    var openConversationID: UUID?
    /// 当前选中的 Tab
    var selectedTab: AppTab = .chats
    /// 设置后对话页回到对话列表（iPad 侧栏的「全部对话…」）
    var showConversationList = false
    /// 正在显示的对话（聊天页出现时设置），云端模式用来决定刷新哪个对话、是否需要跳转去确认
    var visibleConversationID: UUID?
    /// 删除对话时通知记忆系统清理对应的知识库片段
    @ObservationIgnored var onDeleteConversation: ((UUID) -> Void)?
    /// 云端模式：保存后同步配置；用户删除对话时同步删除服务端的对话
    @ObservationIgnored var didSave: (@MainActor () -> Void)?
    @ObservationIgnored var didDeleteConversation: (@MainActor (UUID) -> Void)?
    /// 另一种模式下的对话：云端模式时这里是本机对话，本地模式时是云端对话的缓存
    @ObservationIgnored private var stashedConversations: [Conversation] = []

    private struct Persisted: Codable {
        var providers: [Provider]
        var selectedProviderID: UUID?
        var conversations: [Conversation]
        var customTools: [CustomToolDef]
        var memories: [Memory]
        var settings: AppSettings
        var mcpServers: [MCPServer]?   // 可选：兼容旧版本数据
        var services: [ServiceConfig]?
        var activeServiceIDs: [String: UUID]?
        /// 云端对话的本机缓存（conversations 始终是本机对话）
        var cloudConversations: [Conversation]?
    }

    /// 放在 App Group 共享容器里，分享 / 翻译扩展可以读取服务商配置
    private static var fileURL: URL { AppGroup.stateURL }

    init() {
        AppGroup.migrateFromDocuments()
        load()
        if providers.isEmpty {
            let p = Provider.presets[0]
            providers = [p]
            selectedProviderID = p.id
        }
        // 默认服务：语音识别、向量化、重排用 tg.asteraix.com（与默认模型同一台服务器），
        // 网页提取、地图、朗读用免费的本机 / 系统服务。与服务端 defaultConfig() 保持一致
        for c in [ServiceCategory.speech, .extract, .maps, .embedding, .rerank, .tts] where servicesOf(c).isEmpty {
            services.append(ServiceConfig.presets(for: c)[0])
        }
        // 预置的免费搜索 MCP（没有配置搜索服务时使用）。云端模式以服务端为准（私有化部署可能关掉了它们）
        if !settings.cloudMode { ensureDefaultSearchMCP() }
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
        guard let data = try? Data(contentsOf: url) else { return }
        do {
            let s = try JSONDecoder().decode(Persisted.self, from: data)
            providers = s.providers
            selectedProviderID = s.selectedProviderID
            if s.settings.cloudMode {
                conversations = s.cloudConversations ?? []
                stashedConversations = s.conversations
            } else {
                conversations = s.conversations
                stashedConversations = s.cloudConversations ?? []
            }
            customTools = s.customTools
            memories = s.memories
            settings = s.settings
            mcpServers = s.mcpServers ?? []
            services = s.services ?? []
            activeServiceIDs = s.activeServiceIDs ?? [:]
        } catch {
            // 数据结构变化导致解码失败时，先备份旧文件，避免直接覆盖丢数据
            let backup = url.deletingLastPathComponent()
                .appendingPathComponent("state.broken-\(Int(Date().timeIntervalSince1970)).json")
            try? FileManager.default.copyItem(at: url, to: backup)
        }
    }

    func save() {
        let cloud = settings.cloudMode
        let s = Persisted(providers: providers, selectedProviderID: selectedProviderID,
                          conversations: cloud ? stashedConversations : conversations, customTools: customTools,
                          memories: memories, settings: settings, mcpServers: mcpServers,
                          services: services, activeServiceIDs: activeServiceIDs,
                          cloudConversations: cloud ? conversations : stashedConversations)
        if let d = try? JSONEncoder().encode(s) {
            try? d.write(to: Self.fileURL, options: .atomic)
        }
        didSave?()
    }

    /// 退出云端账号：清掉本机缓存的云端对话（本机模式的对话不动）
    func clearCloudConversations() {
        if settings.cloudMode {
            conversations = []
            openConversationID = nil
        } else {
            stashedConversations = []
        }
        save()
    }

    /// 切换本地 / 云端模式：两边的对话列表分开保存，互不覆盖
    func setCloudMode(_ on: Bool) {
        guard settings.cloudMode != on else { return }
        let other = stashedConversations
        stashedConversations = conversations
        conversations = other
        openConversationID = nil
        settings.cloudEnabled = on
        if !on { ensureDefaultSearchMCP() }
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
        onDeleteConversation?(id)
        if settings.cloudMode { didDeleteConversation?(id) }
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

    func messages(_ convID: UUID) -> [ChatMessage] {
        conversation(convID)?.messages ?? []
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

    /// 补上预置的免费搜索 MCP，并恢复被改动的名称和地址（与服务端 normalizeDefaultSearchMCP 一致）
    func ensureDefaultSearchMCP() {
        for p in MCPServer.defaultSearchPresets {
            if let i = mcpServers.firstIndex(where: { $0.id == p.id }) {
                mcpServers[i].name = p.name
                mcpServers[i].url = p.url
                mcpServers[i].defaultSearch = true
            } else {
                mcpServers.append(p)
            }
        }
    }

    /// 没有配置搜索服务（也没关掉网页搜索）时，助理用预置的免费搜索 MCP
    var usesDefaultSearch: Bool {
        servicesOf(.search).isEmpty && !settings.disabledBuiltins.contains("search")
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

    // MARK: 记忆

    @discardableResult
    func addMemory(_ content: String) -> Memory {
        let m = Memory(content: content)
        memories.append(m)
        save()
        return m
    }

    func deleteMemory(_ id: String) -> Bool {
        let before = memories.count
        memories.removeAll { $0.id == id }
        save()
        return memories.count != before
    }
}

enum AppTab: Hashable {
    case chats, notes, plan, translate, more
}
