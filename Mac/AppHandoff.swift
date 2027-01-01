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
            // 从哪篇笔记交过来的：之后点「会议笔记」回到那篇
            if let r = q.first(where: { $0.name == "return" })?.value, notePath(from: r) != nil, !id.isEmpty {
                var all = UserDefaults.standard.dictionary(forKey: returnKey) as? [String: String] ?? [:]
                all[id] = r
                if all.count > 50 { all = Dictionary(uniqueKeysWithValues: all.suffix(50).map { ($0.key, $0.value) }) }
                UserDefaults.standard.set(all, forKey: returnKey)
            }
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
        guard Account.shared.matches(api) else { return reply("failed", id, reason: "account changed") }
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

    private static let returnKey = "handoffReturn"

    // MARK: 打开会议笔记

    private static func notePath(from link: String) -> String? {
        guard let c = URLComponents(string: link), c.scheme == "ardelva", c.host == "note",
              let path = c.queryItems?.first(where: { $0.name == "path" })?.value, !path.isEmpty else { return nil }
        return path
    }

    /// App 交过来录的回到当时那篇。旧版 App 也注册了 ardelva://，却不处理 note，和没装 App 一样走网页。
    static func openNote(_ m: Meeting, inBrowser: Bool = false) {
        guard let path = m.notePath else { return }
        let web = Account.shared.webURL("/notes/\(API.segment(m.noteId))")
        Task { @MainActor in
            let workspace = NSWorkspace.shared
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            if !inBrowser, let app = workspace.urlForApplication(withBundleIdentifier: "com.ardelva.app"),
               Bundle(url: app)?.object(forInfoDictionaryKey: "ArdelvaSupportsNoteLinks") as? Bool == true {
                let saved = UserDefaults.standard.dictionary(forKey: returnKey)?[m.id] as? String
                var c = URLComponents()
                c.scheme = "ardelva"
                c.host = "note"
                c.queryItems = [URLQueryItem(name: "path", value: saved.flatMap(notePath(from:)) ?? path)]
                // 指定刚检查过的 App，等待系统确认打开成功。启动失败时仍能在网页里看。
                if let url = c.url,
                   (try? await workspace.open([url], withApplicationAt: app, configuration: config)) != nil { return }
            }
            do {
                guard let web else { throw URLError(.badURL) }
                _ = try await workspace.open(web, configuration: config)
            } catch {
                NSApp.activate()
                NSAlert(error: error).runModal()
            }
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
