import AppKit
import Foundation

// Mac 上的 Ardelva App 点「录音」时先交给录音助手（能分出「我 / 对方」，App 自己只能录现场的一路）：
//   App 打开 ardelva-recorder://record?meeting=<会议 id>&t=<请求时间毫秒>
//   录音助手开始了回 ardelva://recorder?event=started&meeting=<id>；开始不了回 event=failed&reason=…，App 就自己录
//   这样开始的录音停止时（菜单栏点停止、合上盖子…）回 event=stopped，App 的录音条跟着变回来
//   App 上点「停止」打开 ardelva-recorder://stop?meeting=<id>
// 回话不把 App 切到前台（用户可能正在会议窗口里）。

@MainActor
enum AppHandoff {
    /// App 等回话最多 20 秒；录音助手这边超过 15 秒（比如第一次弹麦克风权限、用户很久才点）就不开始了，
    /// 免得 App 已经自己录上了、这边又录一份
    private static let staleAfter: TimeInterval = 15
    /// 开始录音后发现已经过了这么久，App 多半等不及了（它等 20 秒）
    private static let lateAfter: TimeInterval = 18
    /// 由 App 交过来、正在录的会议（停止时告诉 App）
    private(set) static var meetingID: String?

    static func handle(_ url: URL) async {
        guard url.scheme == "ardelva-recorder" else { return }
        let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let id = q.first { $0.name == "meeting" }?.value ?? ""
        switch url.host {
        case "record":
            let t = q.first { $0.name == "t" }?.value.flatMap(Double.init).map { Date(timeIntervalSince1970: $0 / 1000) } ?? Date()
            await record(id, requestedAt: t)
        case "stop":
            if Recorder.shared.isRecording, Recorder.shared.meeting?.id == id { Recorder.shared.stop() }
        default:
            break
        }
    }

    private static func record(_ id: String, requestedAt: Date) async {
        let r = Recorder.shared
        guard !id.isEmpty else { return reply("failed", id, reason: "no meeting") }
        guard Account.shared.signedIn, let api = Account.shared.api else { return reply("failed", id, reason: String(localized: "录音助手没有登录")) }
        if r.isRecording {
            // 已经在录这一场：当作开始了；在录别的会议：不抢
            if r.meeting?.id == id { meetingID = id; return reply("started", id) }
            return reply("failed", id, reason: String(localized: "录音助手正在录另一场会议"))
        }
        struct One: Decodable { var meeting: Meeting }
        // 录音助手登录的不是同一个账号或服务器时找不到这场会议
        guard let m = try? await api.get("/meetings/\(id)", as: One.self).meeting else {
            return reply("failed", id, reason: String(localized: "录音助手登录的账号里找不到这场会议"))
        }
        guard Date().timeIntervalSince(requestedAt) < staleAfter else { return reply("failed", id, reason: "timeout") }
        await r.start(meeting: m)
        // 开始前可能弹了麦克风权限、等了很久：App 那边已经超时自己录上了，这边就不录
        if r.isRecording, Date().timeIntervalSince(requestedAt) >= lateAfter {
            r.stop()
            return reply("failed", id, reason: "timeout")
        }
        if r.isRecording, r.meeting?.id == id {
            meetingID = id
            reply("started", id)
        } else {
            reply("failed", id, reason: r.error ?? "")
        }
    }

    /// 录音停了（Recorder.stopCapture 调用）：是 App 交过来的就告诉 App
    static func stopped(_ id: String?) {
        guard let id, id == meetingID else { return }
        meetingID = nil
        reply("stopped", id)
    }

    private static func reply(_ event: String, _ id: String, reason: String? = nil) {
        var c = URLComponents()
        c.scheme = "ardelva"
        c.host = "recorder"
        c.queryItems = [URLQueryItem(name: "event", value: event), URLQueryItem(name: "meeting", value: id)]
            + (reason.map { [URLQueryItem(name: "reason", value: $0)] } ?? [])
        guard let url = c.url else { return }
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = false
        NSWorkspace.shared.open(url, configuration: cfg) { _, _ in }
    }
}
