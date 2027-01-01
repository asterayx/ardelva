import Foundation

/// 只跟踪密钥是否存在。服务器不回传明文，本机刚保存的改动优先于在途的同步结果。
struct ConfigSecretState: Codable, Equatable {
    private var serverKeys: Set<String>?
    private(set) var pending: [String: Bool] = [:]

    func contains(_ key: String, local: @autoclosure () -> Bool) -> Bool {
        pending[key] ?? serverKeys?.contains(key) ?? local()
    }

    mutating func edited(_ key: String, present: Bool) {
        pending[key] = present
    }

    mutating func forget(_ key: String) {
        serverKeys?.remove(key)
        pending[key] = nil
    }

    mutating func receive(_ keys: [String]?, sent: [String: String]) {
        if let keys { serverKeys = Set(keys) }
        for (key, value) in sent where pending[key] == !value.isEmpty {
            pending[key] = nil
        }
    }
}
