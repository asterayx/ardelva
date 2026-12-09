import Foundation

// 表格（server/src/tables）只存在服务器上。App 里的表格页和笔记里嵌入的表格都是网页端的同一套代码（内置网页），
// 网页发出的 /api/tables/… 请求经过这里，带上登录信息转给云端服务器。没连云端（本机模式）时返回提示。

extension Notification.Name {
    /// 服务器上的表格变了（WebSocket 的 tables_changed），object 是表格 id（String，可能没有）
    static let tablesChanged = Notification.Name("ardelva.tablesChanged")
}

enum TablesBridge {
    /// 这个请求（/api 后面的路径）是不是表格的
    static func handles(_ path: String) -> Bool {
        path == "/tables" || path.hasPrefix("/tables/") || path.hasPrefix("/tables?")
    }

    static var api: CloudAPI? {
        guard let s = ServerAssist.current() else { return nil }
        return CloudAPI(base: s.base, token: s.token)
    }

    /// 转给服务器，返回状态码和响应（JSON 文本）
    static func forward(method: String, path: String, body: String?, base64: String?) async -> (Int, String) {
        guard let api else {
            return (503, error(String(localized: "表格存在云端服务器上，连接云端后才能使用")))
        }
        var data: Data?
        var type = "application/json"
        if let base64 {
            data = Data(base64Encoded: base64)
            type = "application/octet-stream"
        } else if let body {
            data = Data(body.utf8)
        }
        do {
            let out = try await api.raw(method, path, body: data, contentType: type, timeout: 120)
            return (200, String(decoding: out, as: UTF8.self))
        } catch CloudError.http(let code, let msg) {
            return (code, error(msg.isEmpty ? String(localized: "服务器返回 HTTP \(code)") : msg))
        } catch {
            return (502, self.error(error.localizedDescription))
        }
    }

    /// 下载导出的文件（CSV / Excel）到临时目录，返回文件地址
    static func download(path: String, filename: String) async throws -> URL {
        guard let api else { throw CloudError.notConfigured }
        let data = try await api.raw("GET", path, timeout: 120)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("table-export-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(filename)
        try data.write(to: url)
        return url
    }

    private static func error(_ message: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: ["error": message])) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }
}
