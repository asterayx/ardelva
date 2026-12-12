import Foundation
import UIKit

/// 对话附件用系统的后台 URLSession 上传：锁屏、切到别的 App 以后系统接着传，传完在后台唤醒 App，
/// 等着结果的那次发送（CloudSession.send）从停下的地方继续，把消息发出去。
/// 之前用普通请求，App 一进后台连接就被系统掐断，发送失败。
/// App 在后台被系统回收（进程没了）时，等着的发送也没了：文件会传完，但那条消息要重新发
final class BackgroundUpload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let shared = BackgroundUpload()
    static let sessionID = (Bundle.main.bundleIdentifier ?? "ardelva") + ".attachment-upload"

    private let lock = NSLock()
    private var waiting: [Int: CheckedContinuation<(Data, Int), Error>] = [:]
    private var bodies: [Int: Data] = [:]
    /// 系统在后台传完、唤醒 App 时给的回调：事件处理完调用
    private var backgroundCompletion: (() -> Void)?
    private lazy var session: URLSession = {
        let c = URLSessionConfiguration.background(withIdentifier: Self.sessionID)
        c.sessionSendsLaunchEvents = true
        c.isDiscretionary = false
        c.allowsCellularAccess = true
        // 服务器解析扫描件可能要几十秒；一直传不上去（没网）时十分钟后报错，不无限等
        c.timeoutIntervalForRequest = 300
        c.timeoutIntervalForResource = 600
        return URLSession(configuration: c, delegate: self, delegateQueue: nil)
    }()

    /// 上传一个文件，返回响应体和状态码
    func upload(_ request: URLRequest, fromFile file: URL) async throws -> (Data, Int) {
        try await withCheckedThrowingContinuation { c in
            let task = session.uploadTask(with: request, fromFile: file)
            lock.lock()
            waiting[task.taskIdentifier] = c
            lock.unlock()
            task.resume()
        }
    }

    /// 系统在后台传完后唤醒 App（AppDelegate 转过来）：接上同一个后台会话，事件处理完调用 completion
    func handleBackgroundEvents(_ completion: @escaping () -> Void) {
        lock.lock()
        backgroundCompletion = completion
        lock.unlock()
        _ = session
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        bodies[dataTask.taskIdentifier, default: Data()].append(data)
        lock.unlock()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let body = bodies.removeValue(forKey: task.taskIdentifier) ?? Data()
        // 上一次运行留下的任务（App 被回收过）没有人等：不处理
        let c = waiting.removeValue(forKey: task.taskIdentifier)
        lock.unlock()
        if let error { c?.resume(throwing: error) }
        else { c?.resume(returning: (body, (task.response as? HTTPURLResponse)?.statusCode ?? 0)) }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        lock.lock()
        let done = backgroundCompletion
        backgroundCompletion = nil
        lock.unlock()
        // 等着结果的发送接下来还要把消息发出去，它自己会向系统要后台时间（BackgroundTime）
        DispatchQueue.main.async { done?() }
    }
}

/// 向系统要一段后台运行时间（约 30 秒）：进后台后正在做的事不会马上被挂起。到时间系统收回，这里不用管
@MainActor
final class BackgroundTime {
    private var id: UIBackgroundTaskIdentifier = .invalid

    init(_ name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            MainActor.assumeIsolated { self?.end() }
        }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

extension CloudAPI {
    /// 上传附件原文件（后台上传），服务器解析后返回附件。同 attach，只是文件由系统来传
    func attachFile(_ file: URL, filename: String, mimeType: String) async throws -> CloudAttachment {
        let name = filename.isEmpty ? "file" : filename
        var q = URLComponents()
        q.queryItems = [URLQueryItem(name: "filename", value: name)]
        let req = try authorizedRequest("POST", "/attachments?" + (q.percentEncodedQuery ?? ""), contentType: mimeType)
        let (data, code) = try await BackgroundUpload.shared.upload(req, fromFile: file)
        guard (200..<300).contains(code) else {
            struct ErrorBody: Decodable { var error: String? }
            let msg = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
                ?? String(data: data.prefix(300), encoding: .utf8) ?? ""
            throw CloudError.http(code, msg)
        }
        return try Self.decoder().decode(CloudAttachment.self, from: data)
    }
}
