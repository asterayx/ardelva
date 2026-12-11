import Foundation

// 内置网页（表格页、记忆、定时任务等整屏用网页的页面）发出的 /api/… 请求经过这里，带上登录信息转给云端服务器。
// 没连云端（本机模式）时返回提示。测试里顶替这一层的是 server/test/embed/host.mjs 的 forwardApi。

extension Notification.Name {
    /// 服务器上的数据变了（WebSocket 的 memory_changed、tasks_changed 等），object 是哪一类（String：memory、tasks、config、notes…），
    /// 整屏的网页据此重新取数（见 WebScreenView）
    static let serverChanged = Notification.Name("ardelva.serverChanged")
}

enum CloudBridge {
    static var api: CloudAPI? {
        guard let s = ServerAssist.current() else { return nil }
        return CloudAPI(base: s.base, token: s.token)
    }

    /// 转给服务器，返回状态码和响应（JSON 文本）
    static func forward(method: String, path: String, body: String?, base64: String?,
                        offline: String = String(localized: "这一页的数据在云端服务器上，连接云端后才能使用")) async -> (Int, String) {
        guard let api else { return (503, error(offline)) }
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

    static func error(_ message: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: ["error": message])) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }
}
