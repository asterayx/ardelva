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
                     headers: [String: String] = [:],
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
        #if DEBUG
        let metrics: URLSessionTaskDelegate? = path.hasPrefix("/speech/") ? NetworkLog(label: path) : nil
        #else
        let metrics: URLSessionTaskDelegate? = nil
        #endif
        do {
            let out: Data
            do {
                out = try await api.raw(method, path, body: data, contentType: type, headers: headers, timeout: 120, delegate: metrics)
            } catch let e as URLError where e.code == .networkConnectionLost && path.hasPrefix("/speech/") {
                // 复用的连接已经断了（日志里常见：HTTP/3 连接在空闲时断掉，上传写到 512 KB 就卡住）。
                // 系统这时已经换一条连接，马上重试一次（识别请求重复发没有副作用）
                out = try await api.raw(method, path, body: data, contentType: type, headers: headers, timeout: 120, delegate: metrics)
            }
            if let text = String(data: out, encoding: .utf8) { return Reply(status: 200, body: text) }
            return Reply(status: 200, body: out.base64EncodedString(), base64: true)
        } catch CloudError.http(let code, let msg) {
            return Reply(status: code, body: error(msg.isEmpty ? String(localized: "服务器返回 HTTP \(code)") : msg))
        } catch {
            return Reply(status: 502, body: self.error(error.localizedDescription))
        }
    }

    /// 流式转发（翻译等一行一个 JSON 的接口）：服务器开始回答时 onStart(状态码)，之后每收到一行 onLine（带换行），
    /// 网页那边边收边显示（见 apiBridge.ts）。开始之前出错（没连云端、服务器返回错误）返回 Reply，照常用 apiReply 回答；
    /// 开始之后断了，网页收到结束，自己提示连接中断
    static func stream(method: String, path: String, body: String?,
                       onStart: @escaping @MainActor (Int) -> Void, onLine: @escaping @MainActor (String) -> Void,
                       offline: String = String(localized: "这一页的数据在云端服务器上，连接云端后才能使用")) async -> Reply? {
        guard let api else { return Reply(status: 503, body: error(offline)) }
        var started = false
        do {
            var req = try api.authorizedRequest(method, path, contentType: "application/json")
            req.httpBody = body.map { Data($0.utf8) }
            req.setValue("application/x-ndjson", forHTTPHeaderField: "Accept")
            // 两次收到数据之间最多等这么久（长文翻译一段要几十秒）
            req.timeoutInterval = 300
            let (bytes, resp) = try await URLSession.shared.bytes(for: req)
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(code) else {
                var data = Data()
                for try await b in bytes { data.append(b) }
                let text = String(decoding: data, as: UTF8.self)
                return Reply(status: code, body: text.isEmpty ? error(String(localized: "服务器返回 HTTP \(code)")) : text)
            }
            started = true
            await onStart(code)
            for try await line in bytes.lines { await onLine(line + "\n") }
            return nil
        } catch {
            if started || error is CancellationError || Task.isCancelled { return nil }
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

#if DEBUG
/// 调试日志：识别请求实际走的协议（h3 = HTTP/3、h2）、是否复用连接、是否经过代理，用来查上传中断
final class NetworkLog: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let label: String
    init(label: String) { self.label = label }
    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        for t in metrics.transactionMetrics {
            let start = t.fetchStartDate ?? metrics.taskInterval.start
            let took = (t.responseEndDate ?? Date()).timeIntervalSince(start)
            print("[Ardelva 网络] \(label) 协议 \(t.networkProtocolName ?? "?") 复用连接 \(t.isReusedConnection) 代理 \(t.isProxyConnection) "
                + "发出 \(t.countOfRequestBodyBytesSent) 字节 收到 \(t.countOfResponseBodyBytesReceived) 字节 用了 \(String(format: "%.1f", took)) 秒"
                + (t.response == nil ? "（没有回应）" : ""))
        }
    }
}
#endif
