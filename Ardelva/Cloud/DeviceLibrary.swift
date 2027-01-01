import Foundation
import CryptoKit

private let hexAlphabet: [UInt8] = Array("0123456789abcdef".utf8)

private func sha256Hex(_ data: Data) -> String {
    let digest = SHA256.hash(data: data)
    var out = [UInt8]()
    out.reserveCapacity(64)
    for byte in digest {
        out.append(hexAlphabet[Int(byte >> 4)])
        out.append(hexAlphabet[Int(byte & 0x0F)])
    }
    return String(decoding: out, as: UTF8.self)
}

/// Serializes local table page I/O, SHA-256 verification, and Base64 encoding off `@MainActor`.
private actor DeviceTableStore {
    struct State: Codable, Sendable {
        var revision = UUID().uuidString
        var replica: String?
        var account: String?
        var sqlite = ""
        var pages: [String]?
        var definitions: [String: String]?
        var catalog = #"{"tables":[]}"#
    }

    private func location(_ account: String) throws -> URL {
        let folder = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                 appropriateFor: nil, create: true)
            .appendingPathComponent("PersonalLibrary", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.appendingPathComponent(account + ".tables")
    }

    private func read(_ account: String) throws -> State {
        let url = try location(account)
        if !FileManager.default.fileExists(atPath: url.path) {
            let first = State()
            try JSONEncoder().encode(first).write(to: url, options: .atomic)
            return first
        }
        return try JSONDecoder().decode(State.self, from: Data(contentsOf: url))
    }

    private func objects(_ account: String) throws -> URL {
        let root = try location(account).appendingPathExtension("objects")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    private func persist(_ data: Data, suffix: String, in root: URL) throws -> String {
        let key = sha256Hex(data) + suffix
        let url = root.appendingPathComponent(key)
        if !FileManager.default.fileExists(atPath: url.path) {
            try data.write(to: url, options: .atomic)
        }
        return key
    }

    private func commit(_ data: Data, catalog: String, definitions: String,
                        state: inout State, account: String) throws {
        let root = try objects(account)
        let old = Set((state.pages ?? []) + Array((state.definitions ?? [:]).values))
        var pages: [String] = []
        pages.reserveCapacity((data.count + 16383) / 16384)
        for start in stride(from: 0, to: data.count, by: 16384) {
            let bytes = data.subdata(in: start..<min(data.count, start + 16384))
            pages.append(try persist(bytes, suffix: ".page", in: root))
        }
        let tables = try JSONDecoder().decode([String: String].self, from: Data(definitions.utf8))
        var documents: [String: String] = [:]
        for (id, text) in tables {
            documents[id] = try persist(Data(text.utf8), suffix: ".table.json", in: root)
        }
        state.pages = pages
        state.definitions = documents
        state.revision = UUID().uuidString
        state.sqlite = ""
        state.catalog = catalog
        try JSONEncoder().encode(state).write(to: location(account), options: .atomic)
        let current = Set(pages + Array(documents.values))
        for key in old.subtracting(current) where key.range(of: #"^[a-f0-9]{64}\.(page|table\.json)$"#, options: .regularExpression) != nil {
            try? FileManager.default.removeItem(at: root.appendingPathComponent(key))
        }
    }

    func hasDeviceTables(_ account: String) throws -> Bool {
        guard FileManager.default.fileExists(atPath: try location(account).path) else { return false }
        let state = try read(account)
        return state.pages?.isEmpty == false || !state.sqlite.isEmpty
    }

    func catalog(_ account: String) throws -> String {
        try read(account).catalog
    }

    func write(account: String, revision: String, sqliteBase64: String?, catalog: String?, definitions: String) throws {
        var state = try read(account)
        guard state.revision == revision, let bytes = sqliteBase64,
              let data = Data(base64Encoded: bytes), data.starts(with: Data("SQLite format 3".utf8)),
              let catalog else {
            throw CloudError.http(409, String(localized: "表格已更新，请刷新后重试"))
        }
        try commit(data, catalog: catalog, definitions: definitions, state: &state, account: account)
    }

    func snapshot(account: String, replica: String?) throws -> String {
        var state = try read(account)
        if let pages = state.pages {
            let root = try objects(account)
            var data = Data()
            data.reserveCapacity(pages.count * 16384)
            for key in pages {
                guard key.range(of: #"^[a-f0-9]{64}\.page$"#, options: .regularExpression) != nil else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                let bytes = try Data(contentsOf: root.appendingPathComponent(key))
                guard sha256Hex(bytes) + ".page" == key else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                data.append(bytes)
            }
            state.sqlite = data.base64EncodedString()
            state.pages = nil
            state.definitions = nil
        }
        state.account = account
        state.replica = replica
        return String(decoding: try JSONEncoder().encode(state), as: UTF8.self)
    }
}

/// Local tables are shared by the embedded editor, reader, and table views.
/// The atomic manifest commits a consistent set of immutable pages and table
/// definitions. Interrupted writes leave the previous revision readable.
@MainActor
enum DeviceLibrary {
    private struct Identity: Decodable { let userId: String; let personalStorage: String? }
    private static let store = DeviceTableStore()
    private static var cached: (key: String, scope: String?, replica: String?, expires: Date)?
    private static func hash(_ text: String) -> String {
        sha256Hex(Data(text.utf8))
    }

    static func scope(_ api: CloudAPI) async throws -> String? {
        let key = hash(api.base + "|" + api.token)
        if let cached, cached.key == key && cached.expires > Date() { return cached.scope }
        let me: Identity
        do { me = try await api.request("GET", "/me", as: Identity.self) }
        catch let error as URLError {
            // An expired policy may allow local access for this exact credential only.
            guard let cached, cached.key == key, cached.replica != nil,
                  [.notConnectedToInternet, .networkConnectionLost, .timedOut].contains(error.code) else { throw error }
            return cached.scope
        }
        guard !me.userId.isEmpty else { throw CloudError.notConfigured }
        let result = me.personalStorage == "local" ? hash(api.base + "|" + me.userId) : nil
        let replica = me.personalStorage == "sync" ? hash(api.base + "|" + me.userId) : nil
        cached = (key, result, replica, Date().addingTimeInterval(60))
        return result
    }

    static func replica(_ api: CloudAPI) async throws -> String? {
        _ = try await scope(api)
        guard let cached, cached.key == hash(api.base + "|" + api.token) else { throw CancellationError() }
        return cached.replica
    }

    static func linked(_ account: String) -> Bool {
        UserDefaults.standard.bool(forKey: "personal.sync." + account)
    }

    static func link(_ account: String) {
        UserDefaults.standard.set(true, forKey: "personal.sync." + account)
    }

    static func hasDeviceTables(_ account: String) async throws -> Bool {
        try await store.hasDeviceTables(account)
    }

    // Use the same embedded SQL engine for catch-up even when no table is open.
    // An editor write invalidates an in-flight snapshot via the manifest revision.
    private static var transfer: EmbedPage?
    private static var queued = false
    private static var retry: Task<Void, Never>?
    private static var attempt = 0

    static func scheduleTables() {
        if transfer != nil { queued = true; return }
        retry?.cancel()
        retry = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled, let api = CloudBridge.api,
                  let account = try? await replica(api), linked(account), !Task.isCancelled,
                  CloudBridge.api?.base == api.base, CloudBridge.api?.token == api.token else { return }
            let page = EmbedPage(page: "replica.html")
            transfer = page
            page.onMessage = { [weak page] type, body in
                guard let page, transfer === page else { return }
                if type == "ready" { page.call("sync", account) }
                if type == "finished" { finishTables(success: body["ok"] as? Bool == true) }
            }
            try? await Task.sleep(for: .seconds(150))
            if transfer === page { finishTables(success: false) }
        }
    }

    private static func finishTables(success: Bool) {
        transfer = nil
        retry?.cancel()
        attempt = success ? 0 : min(attempt + 1, 6)
        if queued {
            queued = false
            scheduleTables()
        } else if !success {
            retry = Task { @MainActor in
                try? await Task.sleep(for: .seconds(1 << attempt))
                if !Task.isCancelled { scheduleTables() }
            }
        }
    }

    static func notes(_ method: String, _ path: String, body: Data?) throws -> Data {
        guard LocalNotesAPI.handles(method: method, path: path) else {
            throw CloudError.http(409, String(localized: "此操作需要使用设备上的笔记库"))
        }
        let r = LocalNotesAPI.request(method: method, path: path,
                                      body: body.map { String(decoding: $0, as: UTF8.self) }, settings: [:])
        guard r.status < 300 else { throw CloudError.http(r.status, r.body) }
        return Data(r.body.utf8)
    }

    static func catalog(_ account: String) async throws -> String {
        try await store.catalog(account)
    }

    static func bridge(_ input: [String: Any]) async throws -> String {
        guard let api = CloudBridge.api else { throw CloudError.notConfigured }
        let local = try await scope(api)
        let replica = try await DeviceLibrary.replica(api)
        guard let account = local ?? replica else { return #"{"remote":true}"# }
        guard CloudBridge.api?.token == api.token, CloudBridge.api?.base == api.base else { throw CancellationError() }
        if let expected = input["account"] as? String, expected != account { throw CancellationError() }
        if let payload = input["replicate"] as? String {
            guard replica == account, linked(account), input["account"] as? String == account else { throw CancellationError() }
            let bytes = try await api.raw("POST", "/personal/tables", body: Data(payload.utf8))
            guard CloudBridge.api?.token == api.token, CloudBridge.api?.base == api.base else { throw CancellationError() }
            return String(decoding: bytes, as: UTF8.self)
        }
        if input["directory"] as? String == "personal" {
            let pages = try notes("GET", "/notes/pages", body: nil)
            return String(decoding: pages, as: UTF8.self)
        }
        if let revision = input["revision"] as? String {
            let sqliteBase64 = input["sqlite"] as? String
            let catalog = input["catalog"] as? String
            let definitions = input["definitions"] as? String ?? "{}"
            let replicated = (input["replicated"] as? String) == "1"
            try await store.write(account: account, revision: revision, sqliteBase64: sqliteBase64,
                                  catalog: catalog, definitions: definitions)
            guard CloudBridge.api?.token == api.token, CloudBridge.api?.base == api.base else { throw CancellationError() }
            NotificationCenter.default.post(name: .tablesChanged, object: nil)
            if replica != nil && linked(account) && !replicated { scheduleTables() }
            return "{}"
        }
        let activeReplica = replica != nil && linked(account) ? account : nil
        let encoded = try await store.snapshot(account: account, replica: activeReplica)
        guard CloudBridge.api?.token == api.token, CloudBridge.api?.base == api.base else { throw CancellationError() }
        return encoded
    }
}
