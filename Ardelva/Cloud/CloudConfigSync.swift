import Foundation

/// 按账号同步配置：服务端是准，手机只提交「改动」（POST /api/config/ops），收到新配置后整体套用。
///
/// 做法：记住上次和服务端一致时的配置（base）。本机保存后，把当前配置和 base 比较得出改动；
/// 其他设备改了配置时（config_changed），先把本机还没提交的改动发上去，再套用服务端返回的结果。
/// 比较都在「规范化的 JSON」上做：同一份配置不论来自本机还是服务端，编码结果都一样。
struct SyncedConfig: Codable, Equatable {
    var providers: [JSONValue] = []
    var selectedProviderID: String?
    var settings: [String: JSONValue] = [:]
    var services: [JSONValue] = []
    var activeServiceIDs: [String: String] = [:]
    var customTools: [JSONValue] = []
    var mcpServers: [JSONValue] = []

    /// 只属于这台设备、不参与同步的设置
    static let deviceOnlySettings: Set<String> = ["cloudEnabled", "cloudURL", "timeZone", "ttsAutoRead", "memoryLastConsolidation"]

    static let collections = ["providers", "services", "customTools", "mcpServers"]

    var isEmpty: Bool { providers.isEmpty && services.isEmpty && customTools.isEmpty && mcpServers.isEmpty }

    func list(_ coll: String) -> [JSONValue] {
        switch coll {
        case "providers": return providers
        case "services": return services
        case "customTools": return customTools
        default: return mcpServers
        }
    }

    // MARK: 编码

    static func json<T: Encodable>(_ v: T) -> JSONValue? {
        guard let d = try? CloudAPI.encoder().encode(v) else { return nil }
        return try? CloudAPI.decoder().decode(JSONValue.self, from: d)
    }

    static func decode<T: Decodable>(_ v: JSONValue, as type: T.Type) -> T? {
        guard let d = try? CloudAPI.encoder().encode(v) else { return nil }
        return try? CloudAPI.decoder().decode(T.self, from: d)
    }

    static func settingsObject(_ s: AppSettings) -> [String: JSONValue] {
        guard case .object(var o)? = json(s) else { return [:] }
        for k in deviceOnlySettings { o.removeValue(forKey: k) }
        return o
    }

    /// 本机当前的配置
    @MainActor
    static func local(_ store: AppStore) -> SyncedConfig {
        SyncedConfig(
            providers: store.providers.compactMap { json($0) },
            selectedProviderID: store.selectedProviderID?.uuidString,
            settings: settingsObject(store.settings),
            services: store.services.compactMap { json($0) },
            activeServiceIDs: store.activeServiceIDs.mapValues(\.uuidString),
            customTools: store.customTools.compactMap { json($0) },
            mcpServers: store.mcpServers.compactMap { json($0) })
    }

    // MARK: 服务端 → 本机

    /// 服务端配置解码成本机类型（解不出来的条目跳过，比如更新版本加的新服务类型）
    struct Decoded {
        var providers: [Provider] = []
        var selectedProviderID: UUID?
        var settings: AppSettings?
        var services: [ServiceConfig] = []
        var activeServiceIDs: [String: UUID] = [:]
        var customTools: [CustomToolDef] = []
        var mcpServers: [MCPServer] = []

        /// 规范化：再用本机的编码器编一遍
        var canonical: SyncedConfig {
            SyncedConfig(
                providers: providers.compactMap { SyncedConfig.json($0) },
                selectedProviderID: selectedProviderID?.uuidString,
                settings: settings.map { SyncedConfig.settingsObject($0) } ?? [:],
                services: services.compactMap { SyncedConfig.json($0) },
                activeServiceIDs: activeServiceIDs.mapValues(\.uuidString),
                customTools: customTools.compactMap { SyncedConfig.json($0) },
                mcpServers: mcpServers.compactMap { SyncedConfig.json($0) })
        }
    }

    static func decodeServer(_ config: JSONValue?) -> Decoded {
        guard case .object(let o)? = config else { return Decoded() }
        func items<T: Decodable>(_ key: String, _ t: T.Type) -> [T] {
            guard case .array(let a)? = o[key] else { return [] }
            return a.compactMap { decode($0, as: T.self) }
        }
        var d = Decoded()
        d.providers = items("providers", Provider.self)
        d.services = items("services", ServiceConfig.self)
        d.customTools = items("customTools", CustomToolDef.self)
        d.mcpServers = items("mcpServers", MCPServer.self)
        if case .string(let s)? = o["selectedProviderID"] { d.selectedProviderID = UUID(uuidString: s) }
        if case .object(let a)? = o["activeServiceIDs"] {
            for (k, v) in a { if case .string(let s) = v, let id = UUID(uuidString: s) { d.activeServiceIDs[k] = id } }
        }
        if let s = o["settings"] { d.settings = decode(s, as: AppSettings.self) }
        return d
    }

    // MARK: 比较

    private static func id(_ v: JSONValue) -> String? {
        if case .object(let o) = v, case .string(let s)? = o["id"] { return s.uppercased() }
        return nil
    }

    private static func withoutID(_ v: JSONValue) -> JSONValue {
        guard case .object(var o) = v else { return v }
        o.removeValue(forKey: "id")
        return .object(o)
    }

    /// 本机（self）相对 base 的改动
    func ops(since base: SyncedConfig) -> [JSONValue] {
        var ops: [JSONValue] = []
        for coll in Self.collections {
            let mine = list(coll), theirs = base.list(coll)
            var old: [String: JSONValue] = [:]
            for v in theirs { if let i = Self.id(v) { old[i] = v } }
            let mineIDs = mine.compactMap(Self.id)
            for v in mine where Self.id(v) != nil && old[Self.id(v)!] != v {
                ops.append(.object(["op": .string("put"), "coll": .string(coll), "item": v]))
            }
            let keep = Set(mineIDs)
            for i in theirs.compactMap(Self.id) where !keep.contains(i) {
                ops.append(.object(["op": .string("delete"), "coll": .string(coll), "id": .string(i)]))
            }
            // 顺序：只比较两边都有的条目
            let common = Set(theirs.compactMap(Self.id)).intersection(keep)
            if mineIDs.filter(common.contains) != theirs.compactMap(Self.id).filter(common.contains) {
                ops.append(.object(["op": .string("move"), "coll": .string(coll), "ids": .array(mineIDs.map { .string($0) })]))
            }
        }
        if selectedProviderID != base.selectedProviderID {
            ops.append(.object(["op": .string("select"), "providerID": selectedProviderID.map { .string($0) } ?? .null]))
        }
        for k in Set(activeServiceIDs.keys).union(base.activeServiceIDs.keys) where activeServiceIDs[k] != base.activeServiceIDs[k] {
            ops.append(.object(["op": .string("active"), "category": .string(k), "serviceID": activeServiceIDs[k].map { .string($0) } ?? .null]))
        }
        var patch: [String: JSONValue] = [:]
        for k in Set(settings.keys).union(base.settings.keys) where settings[k] != base.settings[k] {
            patch[k] = settings[k] ?? .null
        }
        if !patch.isEmpty { ops.append(.object(["op": .string("settings"), "patch": .object(patch)])) }
        return ops
    }

    /// 第一次登录到一个已有配置的账号：以服务端为准，只把本机独有的条目加上去
    /// （内容相同、只是 id 不同的条目，比如两台设备各自自动添加的默认服务商，不重复添加）
    func mergeOps(into server: SyncedConfig) -> [JSONValue] {
        var ops: [JSONValue] = []
        for coll in Self.collections {
            let theirs = server.list(coll)
            let ids = Set(theirs.compactMap(Self.id))
            let bodies = Set(theirs.map(Self.withoutID))
            for v in list(coll) {
                guard let i = Self.id(v), !ids.contains(i), !bodies.contains(Self.withoutID(v)) else { continue }
                ops.append(.object(["op": .string("put"), "coll": .string(coll), "item": v]))
            }
        }
        return ops
    }
}

/// 每个条目的密钥在钥匙串里的 key（与服务端一致）
@MainActor
enum CloudSecrets {
    static func keys(_ store: AppStore) -> [String] {
        store.providers.map(\.keychainKey) + store.services.map(\.keychainKey)
            + store.customTools.map(\.keychainKey) + store.mcpServers.map(\.keychainKey)
    }
}
