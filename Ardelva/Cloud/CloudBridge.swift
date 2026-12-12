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

    /// 给网页的回答：body 是文字（JSON）；图片等不是文字的内容用 base64（网页那边还原成二进制，见 apiBridge.ts）
    struct Reply {
        var status: Int
        var body: String
        var base64 = false
    }

    /// 转给服务器。contentType：上传文件时网页给的类型
    static func send(method: String, path: String, body: String?, base64: String?, contentType: String? = nil,
                     offline: String = String(localized: "这一页的数据在云端服务器上，连接云端后才能使用")) async -> Reply {
        guard let api else { return Reply(status: 503, body: error(offline)) }
        var data: Data?
        var type = "application/json"
        if let base64 {
            data = Data(base64Encoded: base64)
            type = contentType ?? "application/octet-stream"
        } else if let body {
            data = Data(body.utf8)
        }
        #if DEBUG
        // 听写的识别请求记下用了多久（灰字出不来时看是识别服务慢还是网络慢）
        let t0 = Date()
        defer {
            if path.hasPrefix("/speech/") {
                print("[Ardelva 识别] \(path) \(data?.count ?? 0) 字节，用了 \(String(format: "%.1f", Date().timeIntervalSince(t0))) 秒")
            }
        }
        #endif
        do {
            let out = try await api.raw(method, path, body: data, contentType: type, timeout: 120)
            if let text = String(data: out, encoding: .utf8) { return Reply(status: 200, body: text) }
            return Reply(status: 200, body: out.base64EncodedString(), base64: true)
        } catch CloudError.http(let code, let msg) {
            return Reply(status: code, body: error(msg.isEmpty ? String(localized: "服务器返回 HTTP \(code)") : msg))
        } catch {
            return Reply(status: 502, body: self.error(error.localizedDescription))
        }
    }

    /// 转给服务器，返回状态码和响应（JSON 文本）
    static func forward(method: String, path: String, body: String?, base64: String?,
                        offline: String = String(localized: "这一页的数据在云端服务器上，连接云端后才能使用")) async -> (Int, String) {
        let r = await send(method: method, path: path, body: body, base64: base64, offline: offline)
        return (r.status, r.base64 ? error(String(localized: "这里显示不了这种文件")) : r.body)
    }

    static func error(_ message: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: ["error": message])) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }
}
