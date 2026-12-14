import Foundation
import Observation

/// 服务器上的一次导出（和 server/src/notes/types.ts 的 PdfExport 一样）
struct PdfExport: Decodable, Equatable, Identifiable {
    enum Status: String, Decodable { case pending, running, done, error }
    var id: String
    var noteId: String
    var path: String
    var title: String
    var status: Status
    var error: String?
    var name: String?
    var size: Int?
    var created: Date
    var doneAt: Date?
    /// 生成之后笔记（或嵌入的页面、图片、品牌设置）改过
    var stale: Bool?

    var inProgress: Bool { status == .pending || status == .running }
    /// 生成好了、内容也没改过：直接分享这份
    var isCurrent: Bool { status == .done && stale != true }
}

private struct PdfExportResponse: Decodable { var job: PdfExport? }

/// 云端模式的导出 PDF：交给服务器在后台生成（不锁笔记、不用等，App 退到后台也照样生成），
/// 状态通过 pdf_export 事件推过来；发起导出的手机不在线时服务器推送通知，点开回到这篇笔记，在菜单里分享。
/// 这台手机发起的导出完成时，打开着的那篇笔记底部提示「分享」。
@MainActor @Observable
final class PdfExportStore {
    static let shared = PdfExportStore()

    /// 服务器笔记 id → 最近一次导出
    private(set) var jobs: [String: PdfExport] = [:]
    /// 这台手机发起、刚完成的导出（笔记页面据此提示）
    private(set) var finished: PdfExport?
    @ObservationIgnored private var mine: Set<String> = []

    /// 收到事件或接口返回
    func apply(_ job: PdfExport) {
        if let prev = jobs[job.noteId], prev.id != job.id, prev.created > job.created { return }
        jobs[job.noteId] = job
        if mine.contains(job.id), job.status == .done || job.status == .error {
            mine.remove(job.id)
            finished = job
        }
    }

    func clearFinished() { finished = nil }

    /// 提交导出：先把改动同步上去。云端模式以外、笔记还没上传时返回 nil；服务器没有沙盒时抛出 503
    /// force：内容没改也重新生成（比如改了品牌设置）
    func submit(path: String, notes: NotesStore, force: Bool = false) async throws -> PdfExport? {
        guard let api = notes.cloudAPI else { return nil }
        guard let source = try? await notes.confirmedSources(path) else { return nil }
        let id = source.id
        struct Body: Encodable { var id: String; var force: Bool?; var revisions: [String: Int] }
        guard let job = try await api.request("POST", "/notes/pdf-export", body: Body(id: id, force: force ? true : nil, revisions: source.revisions), as: PdfExportResponse.self, timeout: 30).job else { return nil }
        if job.inProgress { mine.insert(job.id) }
        apply(job)
        return job
    }

    /// 打开笔记时、回到前台时：最近一次导出（不在线期间完成的也能看到）
    func refresh(path: String, notes: NotesStore) async {
        guard let api = notes.cloudAPI, let id = notes.serverId(path) else { return }
        guard let r = try? await api.request("GET", "/notes/pdf-export?id=" + CloudAPI.segment(id), as: PdfExportResponse.self, timeout: 30) else { return }
        if let job = r.job { apply(job) } else { jobs[id] = nil }
    }

    /// 下载生成好的 PDF 到临时文件夹（分享用）
    func download(_ job: PdfExport, notes: NotesStore) async throws -> URL {
        guard let api = notes.cloudAPI else { throw CloudError.notConfigured }
        let data = try await api.raw("GET", "/notes/pdf-export/\(CloudAPI.segment(job.id))/file", timeout: 120)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("NotePDF", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(job.name ?? NotePaths.safeFileName(job.title) + ".pdf")
        try data.write(to: url, options: .atomic)
        return url
    }
}
