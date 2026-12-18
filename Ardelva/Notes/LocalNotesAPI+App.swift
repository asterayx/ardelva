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
                MainActor.assumeIsolated { (notes?.items ?? []).map { File(path: $0.path, isDir: $0.isDir, size: $0.size, modified: $0.modified, created: $0.created) } }
            },
            read: { [weak notes] path in
                MainActor.assumeIsolated { notes.flatMap { $0.exists(path) ? $0.read(path) : nil } }
            },
            write: { [weak notes] path, content in
                try MainActor.assumeIsolated { try notes?.writeFromPage(path, content) }
            },
            remove: { [weak notes] path in
                try MainActor.assumeIsolated {
                    guard let notes else { throw CocoaError(.fileNoSuchFile) }
                    try notes.delete(path)
                }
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
    /// - 往今天手帐里写的（快速添加待办等）先选定一个写入端；请求发出后即使超时也不在另一端重写
    /// - 其余的（日程、助理）是服务器上才有的，转给服务器
    @MainActor static func answer(method: String, path: String, body: String?, base64: String?, contentType: String?,
                                  settings: AppSettings, notes: NotesStore) async -> CloudBridge.Reply {
        guard handles(method: method, path: path) else {
            return await CloudBridge.send(method: method, path: path, body: body, base64: base64, contentType: contentType)
        }
        if prefersServer(method: method, path: path), let api = CloudBridge.api {
            // 只在发出写请求前选择目的地。离线时无法确认策略，用设备上的笔记库。
            let remote: Bool
            do {
                let local = try await DeviceLibrary.scope(api)
                let replica = try await DeviceLibrary.replica(api)
                remote = local == nil && replica == nil
            }
            catch is URLError { remote = false }
            catch {
                return CloudBridge.Reply(status: (error as? CloudError)?.statusCode ?? 503,
                                         body: CloudBridge.error(error.localizedDescription))
            }
            guard let current = CloudBridge.api, current.base == api.base, current.token == api.token else {
                return CloudBridge.Reply(status: 401, body: CloudBridge.error(String(localized: "登录身份已更新")))
            }
            if remote {
                let r = await CloudBridge.send(method: method, path: path, body: body, base64: nil)
                // 502 也可能是服务器已提交但回包丢失。交给同步核对，保留错误让界面知道结果未确认。
                if r.status < 300 { await notes.sync() }
                else if r.status == 502 { notes.scheduleSync() }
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
