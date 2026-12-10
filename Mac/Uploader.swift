import Foundation
import Network

// 上传队列（磁盘）：录好的每一段先存在 ~/Library/Application Support/Ardelva Recorder/Queue，再按时间顺序上传，
// 断网、退出都不丢，下次打开接着传（和 iPhone 的 MeetingUploader 一样）。

@MainActor @Observable
final class Uploader {
    static let shared = Uploader()

    struct Meta: Codable, Sendable {
        var meetingId: String
        var session: String
        var track: String
        var seq: Int
        var at: Int64
        var start: Int64
        var duration: Int
    }

    /// 还没传上去的段数
    private(set) var pending = 0
    private(set) var lastError: String?
    @ObservationIgnored private var running = false
    @ObservationIgnored private let monitor = NWPathMonitor()
    let directory: URL

    private init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        directory = base.appendingPathComponent("Ardelva Recorder/Queue", isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        monitor.pathUpdateHandler = { p in
            if p.status == .satisfied { Task { @MainActor in Uploader.shared.kick() } }
        }
        monitor.start(queue: DispatchQueue(label: "ardelva.recorder.path"))
        pending = items().count
    }

    func enqueue(_ file: URL, _ meta: Meta) {
        Self.writeMeta(file, meta)
        enqueued()
    }

    /// 写上传信息（任何线程）：写好这个文件这一段就算进了队列，App 马上退出也不会丢
    nonisolated static func writeMeta(_ file: URL, _ meta: Meta) {
        if let d = try? JSONEncoder().encode(meta) { try? d.write(to: file.appendingPathExtension("json"), options: .atomic) }
    }

    /// 队列里多了一段（信息已经写好）：开始上传
    func enqueued() {
        pending = items().count
        kick()
    }

    /// 丢掉一段（整段静音）
    func discard(_ file: URL) { try? FileManager.default.removeItem(at: file) }

    func kick() {
        guard !running else { return }
        running = true
        Task {
            await run()
            running = false
        }
    }

    private func items() -> [(URL, Meta)] {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "m4a" }.compactMap { u -> (URL, Meta)? in
            guard let d = try? Data(contentsOf: u.appendingPathExtension("json")),
                  let m = try? JSONDecoder().decode(Meta.self, from: d) else { return nil }
            return (u, m)
        }
        .sorted { $0.1.at < $1.1.at }
    }

    private func remove(_ u: URL) {
        try? FileManager.default.removeItem(at: u)
        try? FileManager.default.removeItem(at: u.appendingPathExtension("json"))
    }

    private func run() async {
        var tries = 0
        while let item = items().first {
            let (file, m) = item
            guard let api = Account.shared.api else { lastError = String(localized: "没有登录，录音先存在这台 Mac 上"); return }
            guard let data = try? Data(contentsOf: file) else { remove(file); continue }
            var q = URLComponents()
            q.queryItems = [
                URLQueryItem(name: "session", value: m.session), URLQueryItem(name: "track", value: m.track),
                URLQueryItem(name: "seq", value: String(m.seq)), URLQueryItem(name: "at", value: String(m.at)),
                URLQueryItem(name: "start", value: String(m.start)), URLQueryItem(name: "duration", value: String(m.duration)),
            ]
            do {
                _ = try await api.raw("POST", "/meetings/\(API.segment(m.meetingId))/chunks?" + (q.percentEncodedQuery ?? ""),
                                      body: data, contentType: "audio/mp4", timeout: 120)
                remove(file)
                lastError = nil
                tries = 0
            } catch {
                if let code = (error as? API.Failure)?.statusCode, (400..<500).contains(code), code != 401, code != 408, code != 429 {
                    remove(file)   // 服务器不收（会议被删了等）：丢掉这段
                    lastError = error.localizedDescription
                } else {
                    tries += 1
                    lastError = (error as? API.Failure)?.statusCode == 401 ? String(localized: "登录已失效，请重新登录（录音先存在这台 Mac 上）") : String(localized: "上传失败，稍后自动重试")
                    if tries >= 6 { pending = items().count; scheduleRetry(); return }
                    try? await Task.sleep(for: .seconds(min(60, 3 * pow(2, Double(tries)))))
                }
            }
            pending = items().count
        }
        pending = 0
    }

    /// 连续失败后过 5 分钟再试（有网络变化时也会立刻试）
    private func scheduleRetry() {
        Task {
            try? await Task.sleep(for: .seconds(300))
            kick()
        }
    }
}
