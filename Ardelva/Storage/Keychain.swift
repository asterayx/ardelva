import Foundation
import Security

/// API Key 和工具密钥只保存在钥匙串中，不写入普通文件。
/// 新写入的条目放在 App Group 对应的钥匙串访问组里，分享和翻译扩展也能读到。
enum Keychain {
    private static let service = "com.ardelva.app"

    #if DEBUG
    /// 只给界面测试用：本机签名（不带开发团队）的 Mac 测试包写不进钥匙串，登录会报「未能保存文件」。
    /// 走查在虚拟机里跑时由测试传 `ARDELVA_UITEST_KEYCHAIN=memory`，密钥只放在内存里，退出即丢。正式版（Release）没有这段。
    nonisolated(unsafe) private static var memory: [String: String]? =
        ProcessInfo.processInfo.environment["ARDELVA_UITEST_KEYCHAIN"] == "memory" ? [:] : nil
    #else
    private static let memory: [String: String]? = nil
    #endif

    private static let accountKey = "cloud.account.v1"
    static var account: CloudAccount? {
        guard let value = get(accountKey) else { return nil }
        return try? JSONDecoder().decode(CloudAccount.self, from: Data(value.utf8))
    }

    static func token(for server: String) -> String? {
        if let value = get(accountKey) {
            return (try? JSONDecoder().decode(CloudAccount.self, from: Data(value.utf8)))?.token(for: server)
        }
        return get("cloud.token") // Existing signed-in installations keep their session.
    }

    static func bind(_ identity: CloudAccount) throws {
        let encoded = try JSONEncoder().encode(identity)
        set(String(decoding: encoded, as: UTF8.self), for: accountKey)
        guard account == identity else { throw CocoaError(.fileWriteUnknown) }
        delete("cloud.token")
    }

    static func clearSession() {
        delete("cloud.token")
        delete(accountKey)
    }

    private static func scoped(_ key: String) -> String {
        // Reading the account record itself must not recurse.
        if key == accountKey || key == "cloud.token" { return key }
        return account?.scopedKey(key) ?? key
    }

    static func set(_ value: String, for key: String) {
        delete(key)
        guard !value.isEmpty, let data = value.data(using: .utf8) else { return }
        #if DEBUG
        // 先算出键：scoped 也要读 memory，写在下标里会同时读写同一个变量，运行时直接终止
        if memory != nil { let k = scoped(key); memory?[k] = value; return }
        #endif
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: scoped(key),
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        if AppGroup.isAvailable { query[kSecAttrAccessGroup as String] = AppGroup.id }
        if SecItemAdd(query as CFDictionary, nil) != errSecSuccess, query[kSecAttrAccessGroup as String] != nil {
            // 访问组不可用（签名配置不完整）时退回默认组
            query.removeValue(forKey: kSecAttrAccessGroup as String)
            SecItemAdd(query as CFDictionary, nil)
        }
    }

    /// 不指定访问组：会在本 App 能访问的所有组里查找，旧版本保存的条目也能读到
    static func get(_ key: String) -> String? {
        if let memory { return memory[scoped(key)] }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: scoped(key),
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func delete(_ key: String) {
        #if DEBUG
        if memory != nil { let k = scoped(key); memory?[k] = nil; return }
        #endif
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: scoped(key),
        ]
        SecItemDelete(query as CFDictionary)
    }

    /// 把旧版本存在默认访问组里的密钥重新写入共享组（只在主 App 里调用一次）
    static func migrateToShared(keys: [String]) {
        guard AppGroup.isAvailable else { return }
        let flag = "keychain.migrated.v2"
        guard !UserDefaults.standard.bool(forKey: flag) else { return }
        for k in keys { if let v = get(k) { set(v, for: k) } }
        UserDefaults.standard.set(true, forKey: flag)
    }
}
