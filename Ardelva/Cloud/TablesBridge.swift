import Foundation

// 企业部署的个人表格在内嵌页面计算，使用 DeviceLibrary 保存。其他部署沿用服务器表格。

extension Notification.Name {
    /// 服务器上的表格变了（WebSocket 的 tables_changed），object 是表格 id（String，可能没有）
    static let tablesChanged = Notification.Name("ardelva.tablesChanged")
}

enum TablesBridge {
    /// 这个请求（/api 后面的路径）是不是表格的
    static func handles(_ path: String) -> Bool {
        path == "/fx/usdcny" || path == "/tables" || path.hasPrefix("/tables/") || path.hasPrefix("/tables?")
    }

    static var api: CloudAPI? { CloudBridge.api }

    /// 转给服务器，返回状态码和响应（JSON 文本）
    static func forward(method: String, path: String, body: String?, base64: String?) async -> (Int, String) {
        if let api, path != "/fx/usdcny" {
            do {
                if method == "GET", path == "/tables", let account = try await DeviceLibrary.replica(api) {
                    await DeviceLibrary.scheduleTables()
                    return (200, try await DeviceLibrary.catalog(account))
                }
                if let account = try await DeviceLibrary.scope(api) {
                    if method == "GET" && path == "/tables" { return (200, try await DeviceLibrary.catalog(account)) }
                    return (403, #"{"error":"请在本机表格中打开"}"#)
                }
            } catch { return (503, "{}") }
        }
        return await CloudBridge.forward(method: method, path: path, body: body, base64: base64,
                                  offline: String(localized: "表格存在云端服务器上，连接云端后才能使用"))
    }

    /// 下载导出的文件（CSV / Excel）到临时目录，返回文件地址
    static func download(path: String, filename: String) async throws -> URL {
        guard let api else { throw CloudError.notConfigured }
        let data: Data
        if path.hasPrefix("device:"), let bytes = Data(base64Encoded: String(path.dropFirst(7))) {
            data = bytes
        } else {
            guard handles(path), try await DeviceLibrary.scope(api) == nil else { throw CloudError.notConfigured }
            data = try await api.raw("GET", path, timeout: 120)
        }
        guard !filename.contains("/"), filename != "..", filename != "." else { throw CloudError.badURL(filename) }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("table-export-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(filename)
        try data.write(to: url)
        return url
    }
}
