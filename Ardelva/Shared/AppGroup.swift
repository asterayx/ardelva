import Foundation

/// 主 App、分享扩展、翻译扩展共用的 App Group 容器。
/// state.json 和附件都放在这里，扩展才能读到服务商配置、写入待处理内容。
enum AppGroup {
    static let id = "group.com.ardelva.app"

    /// App Group 未配置（例如签名时没勾选）时退回 App 自己的 Documents，主 App 仍能正常工作
    static var container: URL { groupContainer ?? FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0] }

    static var isAvailable: Bool { groupContainer != nil }

    /// 可用的 App Group 容器。Mac（Catalyst）上即使签名没带上这个 App Group，系统也会返回一个路径，
    /// 但沙盒不让写（附件存不进去，报「没有权限」），所以 Mac 上先试写一次，写不进去就当作没有
    private static let groupContainer: URL? = {
        #if canImport(Darwin)
        guard let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: id) else { return nil }
        #else
        // Linux（只跑逻辑测试）没有 App Group
        let url: URL? = nil
        guard let url else { return nil }
        #endif
        #if targetEnvironment(macCatalyst)
        let probe = url.appendingPathComponent(".write-test-\(UUID().uuidString)")
        do {
            try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
            try Data().write(to: probe)
            try? FileManager.default.removeItem(at: probe)
        } catch {
            return nil
        }
        #endif
        return url
    }()

    static var stateURL: URL { container.appendingPathComponent("state.json") }

    static func directory(_ name: String) -> URL {
        let d = container.appendingPathComponent(name, isDirectory: true)
        if !FileManager.default.fileExists(atPath: d.path) {
            try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        }
        return d
    }

    /// 旧版本把数据放在 App 的 Documents 里，第一次启动新版本时搬到共享容器（只在主 App 里调用）
    static func migrateFromDocuments() {
        guard isAvailable else { return }
        let fm = FileManager.default
        let docs = fm.urls(for: .documentDirectory, in: .userDomainMask)[0]
        for name in ["state.json", "attachments"] {
            let old = docs.appendingPathComponent(name)
            let new = container.appendingPathComponent(name)
            guard fm.fileExists(atPath: old.path) else { continue }
            if !fm.fileExists(atPath: new.path) {
                try? fm.moveItem(at: old, to: new)
            } else if name == "attachments", let items = try? fm.contentsOfDirectory(atPath: old.path) {
                // 两边都有附件目录时逐个搬过去
                for item in items {
                    try? fm.moveItem(at: old.appendingPathComponent(item), to: new.appendingPathComponent(item))
                }
                try? fm.removeItem(at: old)
            }
        }
    }
}

enum ToolError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let m): return m }
    }
}
