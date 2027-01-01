import SwiftUI
import UIKit
import WebKit

// 「表格」：网页端的表格页（server/web/ui/Tables.tsx）原样放在 App 里（内置网页 tables.html，见 Design/Markdown/WebEmbed.swift），
// 网格、列设置、视图、导入和网页完全一样。数据在服务器上：网页的 /api/tables/… 请求由 TablesBridge 带上登录信息转给服务器。
// 跳到关联的笔记、导出文件、点 ✨ 打开助理（TableAgentSheet）由这里处理。只在云端模式下出现。

struct TablesView: View {
    static let createPath = "/tables?new=1"
    /// 打开时显示哪一页：/tables（全部表格）或 /tables/<id>?view=…
    var start = "/tables"
    /// 打开了别的页面（笔记）之后：从笔记里弹出的表格页要关掉
    var onLeave: () -> Void = {}
    @Environment(AppStore.self) private var store
    @Environment(NotesStore.self) private var notes
    @State private var exported: ExportedFile?
    @State private var errorText: String?
    /// 表格页里点了 ✨：打开助理面板（带上这张表）
    private struct SharedView: Identifiable { let id: String }
    @State private var sharedView: SharedView?
    @State private var agent: TableAgentTarget?

    struct ExportedFile: Identifiable {
        let url: URL
        var id: URL { url }
    }

    var body: some View {
        TablesWebView(start: start, onNav: open, onDownload: download, onAgent: { agent = $0 }, onShare: { sharedView = SharedView(id: $0) })
            .sheet(item: $sharedView) { ShareLinksSheet(kind: "table", source: $0.id) }
            .sheet(item: $exported) { ShareFileSheet(url: $0.url) }
            .sheet(item: $agent) { TableAgentSheet(target: $0) }
            .alert(String(localized: "导出失败"), isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
    }

    /// 表格页以外的地方：关联的笔记（/notes/<服务器上的 id>）
    private func open(_ href: String) {
        if href == "/notes?tab=tables" {
            notes.library.tab = "tables"
            notes.showRoot = true
            store.selectedTab = .notes
            onLeave()
            return
        }
        guard href.hasPrefix("/notes/") else { return }
        let id = String(href.dropFirst("/notes/".count)).removingPercentEncoding ?? ""
        guard let path = notes.path(forServerId: id) else {
            notes.scheduleSync(after: 0)
            errorText = String(localized: "这篇笔记还没同步到这台设备，稍后再试")
            return
        }
        notes.openPath = path
        store.selectedTab = .notes
        onLeave()
    }

    private func download(_ path: String, _ filename: String) {
        Task {
            do { exported = ExportedFile(url: try await TablesBridge.download(path: path, filename: filename)) }
            catch { errorText = error.localizedDescription }
        }
    }
}

/// 加载 tables.html 的 WKWebView。表格在网页里自己滚动，网页本身不滚动
struct TablesWebView: UIViewRepresentable {
    let start: String
    var onNav: (String) -> Void
    var onDownload: (String, String) -> Void
    var onAgent: (TableAgentTarget) -> Void = { _ in }
    var onShare: (String) -> Void = { _ in }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicType
    @AppStorage(ReadingFont.storageKey) private var readingFont: ReadingFont = .serif
    @AppStorage(LatinSerif.storageKey) private var latinSerif: LatinSerif = .noto

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let c = context.coordinator
        c.page.onMessage = { [weak c] type, body in c?.handle(type, body) }
        return c.page.webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let c = context.coordinator
        c.parent = self
        let look = WebEmbed.look(dark: colorScheme == .dark, reading: readingFont, latin: latinSerif,
                                 size: Typography.embedSize(dynamicType))
        let key = WebEmbed.js(look)
        if key != c.lookKey {
            c.lookKey = key
            c.page.call("look", look, sticky: "look")
        }
        if c.started != start {
            c.started = start
            c.page.call("go", start, sticky: "go")
        }
    }

    @MainActor final class Coordinator: NSObject {
        var parent: TablesWebView
        let page = EmbedPage(page: "tables.html", scrolls: true)
        var lookKey = ""
        var started: String?
        private var observer: NSObjectProtocol?

        init(_ parent: TablesWebView) {
            self.parent = parent
            super.init()
            (page.webView as? EmbedWebView)?.copyWithoutSelection = { [page] in page.call("copyCells") }
            (page.webView as? EmbedWebView)?.pasteWithoutEditing = { [page] in page.call("pasteCells", UIPasteboard.general.string ?? "") }
            observer = NotificationCenter.default.addObserver(forName: .tablesChanged, object: nil, queue: .main) { [weak self] n in
                let id = n.object as? String
                Task { @MainActor in self?.page.call("changed", id.map { $0 as Any } ?? NSNull()) }
            }
        }

        deinit {
            if let observer { NotificationCenter.default.removeObserver(observer) }
        }

        func handle(_ type: String, _ body: [String: Any]) {
            switch type {
            case "api":
                guard let id = body["id"] as? Int else { return }
                let method = body["method"] as? String ?? "GET", path = body["path"] as? String ?? ""
                let text = body["body"] as? String, base64 = body["base64"] as? String
                guard TablesBridge.handles(path) else {
                    page.call("apiReply", id, 404, "{\"error\":\"not found\"}")
                    return
                }
                Task { [page] in
                    let (status, json) = await TablesBridge.forward(method: method, path: path, body: text, base64: base64)
                    page.call("apiReply", id, status, json)
                }
            case "nav":
                if let href = body["href"] as? String { parent.onNav(href) }
            case "download":
                if let path = body["path"] as? String { parent.onDownload(path, body["filename"] as? String ?? "table.csv") }
            case "shareTable":
                if let source = body["source"] as? String { parent.onShare(source) }
            case "agent":
                if let t = TableAgentTarget(body) { parent.onAgent(t) }
            case "copy":
                UIPasteboard.general.string = body["text"] as? String
            case "paste":
                page.call("clipboardText", UIPasteboard.general.string ?? "")
            default: break
            }
        }
    }
}

/// 从新建菜单或笔记里的表格打开的表格页
struct TablesSheet: View {
    let start: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            TablesView(start: start, onLeave: { dismiss() })
                .navigationTitle(String(localized: "表格"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
                }
        }
    }
}
