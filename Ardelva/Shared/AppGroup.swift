import Foundation

/// 主 App、分享扩展、翻译扩展共用的 App Group 容器。
/// state.json 和附件都放在这里，扩展才能读到服务商配置、写入待处理内容。
enum AppGroup {
    static let id = "group.com.ardelva.app"

    /// App Group 未配置（例如签名时没勾选）时退回 App 自己的 Documents，主 App 仍能正常工作
    static var container: URL {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: id)
            ?? FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    }

    static var isAvailable: Bool {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: id) != nil
    }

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
