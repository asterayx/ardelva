import Foundation

// LocalNotesAPI 里和 App 的笔记库、设置、云端连接有关的部分（接口本身在 LocalNotesAPI.swift，只用 Foundation，Linux 上测）。

extension Notification.Name {
    /// 设备上的笔记库变了（保存、同步下来、别处改了文件后重新扫描）：离线可用的网页页面据此重新取数（见 WebScreenView）
    static let localNotesChanged = Notification.Name("ardelva.localNotesChanged")
}

extension LocalNotesAPI {
    /// 用 App 的笔记库回答（文件规则和 NotesStore 一样：隐藏文件不算、路径规范化；写入后安排同步、通知打开着的编辑器）
    @MainActor static func attach(_ notes: NotesStore) {
        vault = Vault(
            list: { [weak notes] in
                MainActor.assumeIsolated { (notes?.items ?? []).map { File(path: $0.path, isDir: $0.isDir, size: $0.size, modified: $0.modified) } }
            },
            read: { [weak notes] path in
                MainActor.assumeIsolated { notes.flatMap { $0.exists(path) ? $0.read(path) : nil } }
            },
            write: { [weak notes] path, content in
                try MainActor.assumeIsolated { try notes?.writeFromPage(path, content) }
            })
    }

    /// 账号设置里和笔记有关的几项（没设置的不放，规则那边用默认值）
    static func settings(_ s: AppSettings) -> [String: String] {
        var out: [String: String] = [:]
        out["notesTemplateFolder"] = s.notesTemplateFolder
        out["notesDailyFolder"] = s.notesDailyFolder
        out["notesDailyFormat"] = s.notesDailyFormat
        out["notesDailyTemplate"] = s.notesDailyTemplate
        out["language"] = s.language
        return out
    }

    /// 回答离线可用的网页页面的一个 /api 请求：
    /// - 本机能答的（笔记、待办、页面）用设备上的笔记库答，不联网
    /// - 往今天手帐里写的（快速添加待办等）连得上服务器时由服务器写，写完同步下来；连不上就在本机写
    /// - 其余的（日程、助理）是服务器上才有的，转给服务器
    @MainActor static func answer(method: String, path: String, body: String?, base64: String?, contentType: String?,
                                  settings: AppSettings, notes: NotesStore) async -> CloudBridge.Reply {
        guard handles(method: method, path: path) else {
            return await CloudBridge.send(method: method, path: path, body: body, base64: base64, contentType: contentType)
        }
        if prefersServer(method: method, path: path), let api = CloudBridge.api, (try? await DeviceLibrary.scope(api)) == nil {
            let r = await CloudBridge.send(method: method, path: path, body: body, base64: nil)
            // 502：没连上（断网、超时）。别的都是服务器的回答（包括「内容是空的」这类错误），原样给网页
            if r.status != 502 {
                if r.status < 300 { await notes.sync() }
                return r
            }
        }
        let r = request(method: method, path: path, body: body, settings: self.settings(settings))
        return CloudBridge.Reply(status: r.status, body: r.body)
    }
}

extension NotesStore {
    /// 网页页面（本机接口）写了一篇笔记：保存、安排同步，打开着这篇的编辑器重新载入
    func writeFromPage(_ path: String, _ content: String) throws {
        try write(path, content)
        contentChanged(path)
    }
}
