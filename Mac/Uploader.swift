import Foundation
import Network

// 上传队列（磁盘）：录好的每一段先存在 ~/Library/Application Support/Ardelva Recorder/Queue，再按时间顺序上传，
// 断网、退出都不丢，下次打开接着传（和 iPhone 的 MeetingUploader 一样）。

@MainActor @Observable
final class Uploader {
    static let shared = Uploader()

    struct Meta: Codable, Sendable {
        let owner: String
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
        enqueued(saved: Self.writeMeta(file, meta))
    }

    /// 写上传信息（任何线程）：写好这个文件这一段就算进了队列，App 马上退出也不会丢
    nonisolated static func writeMeta(_ file: URL, _ meta: Meta) -> Bool {
        do {
            try JSONEncoder().encode(meta).write(to: file.appendingPathExtension("json"), options: .atomic)
            return true
        } catch { return false }
    }

    /// 队列里多了一段（信息已经写好）：开始上传
    func enqueued(saved: Bool) {
        guard saved else { lastError = String(localized: "无法保存上传信息，录音已留在本机"); return }
        kick()
    }

    /// 丢掉一段（整段静音）
    func discard(_ file: URL) { try? FileManager.default.removeItem(at: file) }

    private var rescan = false
    private var retryScheduled = false

    func kick() {
        guard !running else { rescan = true; return }
        running = true
        Task {
            _ = await Account.shared.verifyRecordingOwner()
            repeat {
                rescan = false
                await run()
            } while rescan
            running = false
        }
    }

    private func items() -> [(URL, Meta)] {
        guard let owner = Account.shared.recordingOwner else { return [] }
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "m4a" }.compactMap { u -> (URL, Meta)? in
            guard let d = try? Data(contentsOf: u.appendingPathExtension("json")),
                  let m = try? JSONDecoder().decode(Meta.self, from: d), m.owner == owner else { return nil }
            return (u, m)
        }
        .sorted { $0.1.at < $1.1.at }
    }

    private func remove(_ u: URL) {
        try? FileManager.default.removeItem(at: u)
        try? FileManager.default.removeItem(at: u.appendingPathExtension("json"))
    }

    private func run() async {
        let batch = items()
        pending = batch.count
        var unreadable = false
        for (file, m) in batch {
            var tries = 0
            while true {
                guard let api = Account.shared.api, m.owner == Account.shared.recordingOwner else { lastError = String(localized: "没有登录，录音先存在这台 Mac 上"); return }
                guard let data = try? Data(contentsOf: file) else {
                    // A locked or damaged file must not block the rest of this batch.
                    unreadable = true
                    break
                }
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
                } catch {
                    if let code = (error as? API.Failure)?.statusCode, (400..<500).contains(code), code != 401, code != 408, code != 429 {
                        let failed = directory.appendingPathComponent("failed", isDirectory: true)
                        do {
                            try FileManager.default.createDirectory(at: failed, withIntermediateDirectories: true)
                            let target = failed.appendingPathComponent(file.lastPathComponent)
                            try FileManager.default.moveItem(at: file, to: target)
                            try FileManager.default.moveItem(at: file.appendingPathExtension("json"), to: target.appendingPathExtension("json"))
                        } catch { lastError = error.localizedDescription; return }
                        lastError = error.localizedDescription
                    } else {
                        tries += 1
                        lastError = (error as? API.Failure)?.statusCode == 401 ? String(localized: "登录已失效，请重新登录（录音先存在这台 Mac 上）") : String(localized: "上传失败，稍后自动重试")
                        if tries >= 6 { scheduleRetry(); return }
                        try? await Task.sleep(for: .seconds(min(60, 3 * pow(2, Double(tries)))))
                        continue
                    }
                }
                pending -= 1
                break
            }
        }
        if unreadable {
            lastError = String(localized: "暂时无法读取录音")
            scheduleRetry()
        }
    }

    /// 连续失败后过 5 分钟再试（有网络变化时也会立刻试）
    private func scheduleRetry() {
        guard !retryScheduled else { return }
        retryScheduled = true
        Task {
            try? await Task.sleep(for: .seconds(300))
            retryScheduled = false
            kick()
        }
    }
}
