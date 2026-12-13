import Foundation
import CryptoKit

/// Local tables are shared by the embedded editor, reader, and table views.
/// The atomic manifest commits a consistent set of immutable pages and table
/// definitions. Interrupted writes leave the previous revision readable.
@MainActor
enum DeviceLibrary {
    private struct Identity: Decodable { let userId: String; let personalStorage: String? }
    private struct State: Codable {
        var revision = UUID().uuidString
        var sqlite = ""
        var pages: [String]?
        var definitions: [String: String]?
        var catalog = #"{"tables":[]}"#
    }
    private static var cached: (key: String, scope: String?, expires: Date)?
    private static func hash(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    static func scope(_ api: CloudAPI) async throws -> String? {
        let key = hash(api.base + "|" + api.token)
        if let cached, cached.key == key && cached.expires > Date() { return cached.scope }
        let me = try await api.request("GET", "/me", as: Identity.self)
        guard !me.userId.isEmpty else { throw CloudError.notConfigured }
        let result = me.personalStorage == "local" ? hash(api.base + "|" + me.userId) : nil
        cached = (key, result, Date().addingTimeInterval(60))
        return result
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

    private static func location(_ account: String) throws -> URL {
        let folder = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                 appropriateFor: nil, create: true)
            .appendingPathComponent("PersonalLibrary", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.appendingPathComponent(account + ".tables")
    }

    private static func read(_ account: String) throws -> State {
        let url = try location(account)
        if !FileManager.default.fileExists(atPath: url.path) {
            let first = State()
            try JSONEncoder().encode(first).write(to: url, options: .atomic)
            return first
        }
        return try JSONDecoder().decode(State.self, from: Data(contentsOf: url))
    }

    private static func objects(_ account: String) throws -> URL {
        let root = try location(account).appendingPathExtension("objects")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    private static func persist(_ data: Data, suffix: String, in root: URL) throws -> String {
        let key = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() + suffix
        let url = root.appendingPathComponent(key)
        if !FileManager.default.fileExists(atPath: url.path) {
            try data.write(to: url, options: .atomic)
        }
        return key
    }

    private static func commit(_ data: Data, catalog: String, definitions: String,
                               state: inout State, account: String) throws {
        let root = try objects(account)
        let old = Set((state.pages ?? []) + Array((state.definitions ?? [:]).values))
        var pages: [String] = []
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

    static func catalog(_ account: String) throws -> String { try read(account).catalog }

    static func bridge(_ input: [String: Any]) async throws -> String {
        guard let api = CloudBridge.api else { throw CloudError.notConfigured }
        guard let account = try await scope(api) else { return #"{"remote":true}"# }
        guard CloudBridge.api?.token == api.token, CloudBridge.api?.base == api.base else { throw CancellationError() }
        if input["directory"] as? String == "personal" {
            let pages = try notes("GET", "/notes/pages", body: nil)
            return String(decoding: pages, as: UTF8.self)
        }
        var state = try read(account)
        if let revision = input["revision"] as? String {
            guard state.revision == revision, let bytes = input["sqlite"] as? String,
                  let data = Data(base64Encoded: bytes), data.starts(with: Data("SQLite format 3".utf8)),
                  let catalog = input["catalog"] as? String else {
                throw CloudError.http(409, String(localized: "表格已更新，请刷新后重试"))
            }
            try commit(data, catalog: catalog, definitions: input["definitions"] as? String ?? "{}",
                       state: &state, account: account)
            NotificationCenter.default.post(name: .tablesChanged, object: nil)
            return "{}"
        }
        if let pages = state.pages {
            let root = try objects(account)
            var data = Data()
            for key in pages {
                guard key.range(of: #"^[a-f0-9]{64}\.page$"#, options: .regularExpression) != nil else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                let bytes = try Data(contentsOf: root.appendingPathComponent(key))
                guard SHA256.hash(data: bytes).map({ String(format: "%02x", $0) }).joined() + ".page" == key else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                data.append(bytes)
            }
            state.sqlite = data.base64EncodedString()
            state.pages = nil
            state.definitions = nil
        }
        return String(decoding: try JSONEncoder().encode(state), as: UTF8.self)
    }
}
