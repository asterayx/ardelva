import SwiftUI
import UIKit
import WebKit

// 整屏用网页的页面：记忆、定时任务、运行统计、技能、品牌设置。就是网页端的同一个页面（server/web/embed/screen.tsx，
// 内置网页 screen.html，见 Design/Markdown/WebEmbed.swift），界面和网页完全一样，原生只留导航栏。
// 数据在服务器上：网页的 /api/… 请求由 CloudBridge 带上登录信息转给服务器；服务器推来的变化（.serverChanged）告诉网页重新取数；
// 网页里点了对话、笔记由这里打开。自动测试在 server/test/screens-e2e.mjs（浏览器 + 本机服务器，不需要 Mac）。

struct WebScreenView: View {
    /// 哪一屏：/memory、/tasks、/stats、/skills、/settings/brand（server/web/embed/screen.tsx 的 SCREENS）
    let path: String
    var title: String?
    @Environment(AppStore.self) private var store
    @Environment(NotesStore.self) private var notes
    @State private var errorText: String?

    var body: some View {
        WebScreenWebView(path: path, onNav: open)
            .ignoresSafeArea(.container, edges: .bottom)
            .modifier(ScreenTitle(title: title))
            .alert(String(localized: "打不开"), isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
    }

    private struct ScreenTitle: ViewModifier {
        let title: String?
        func body(content: Content) -> some View {
            if let title { content.navigationTitle(title).navigationBarTitleDisplayMode(.inline) } else { content }
        }
    }

    /// 网页里点了这一屏以外的地方：对话（/c/<id>）、笔记（/notes/<服务器上的 id>）
    private func open(_ href: String) {
        let bare = String(href.split(whereSeparator: { $0 == "?" || $0 == "#" }).first ?? "")
        if bare.hasPrefix("/c/") {
            guard let id = UUID(uuidString: String(bare.dropFirst("/c/".count))) else { return }
            store.selectedTab = .chats
            store.openConversationID = id
        } else if bare.hasPrefix("/notes/") {
            let id = String(bare.dropFirst("/notes/".count)).removingPercentEncoding ?? ""
            guard let p = notes.path(forServerId: id) else {
                notes.scheduleSync(after: 0)
                errorText = String(localized: "这篇笔记还没同步到这台设备，稍后再试")
                return
            }
            notes.openPath = p
            store.selectedTab = .notes
        }
    }
}

/// 加载 screen.html 的 WKWebView，整页由网页自己滚动
struct WebScreenWebView: UIViewRepresentable {
    let path: String
    var onNav: (String) -> Void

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
                                 size: Typography.scaledSize(.body, dynamicType))
        let key = WebEmbed.js(look)
        if key != c.lookKey {
            c.lookKey = key
            c.page.call("look", look, sticky: "look")
        }
        if c.started != path {
            c.started = path
            c.page.call("go", path, sticky: "go")
        }
    }

    @MainActor final class Coordinator: NSObject {
        var parent: WebScreenWebView
        let page = EmbedPage(page: "screen.html", scrolls: true)
        var lookKey = ""
        var started: String?
        private var observer: NSObjectProtocol?

        init(_ parent: WebScreenWebView) {
            self.parent = parent
            super.init()
            observer = NotificationCenter.default.addObserver(forName: .serverChanged, object: nil, queue: .main) { [weak self] n in
                guard let kind = n.object as? String else { return }
                Task { @MainActor in self?.page.call("changed", kind) }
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
                let contentType = body["contentType"] as? String
                Task { [page] in
                    let r = await CloudBridge.send(method: method, path: path, body: text, base64: base64, contentType: contentType)
                    page.call("apiReply", id, r.status, r.body, r.base64)
                }
            case "nav":
                if let href = body["href"] as? String { parent.onNav(href) }
            default: break
            }
        }
    }
}

// MARK: - 各屏

/// 定时任务（网页的 /tasks）
struct ScheduledTasksView: View {
    var body: some View { WebScreenView(path: "/tasks", title: String(localized: "定时任务")) }
}

/// 运行统计（网页的 /stats）
struct RunStatsView: View {
    var body: some View { WebScreenView(path: "/stats", title: String(localized: "运行统计")) }
}

/// 技能（网页的 /skills）。标题由打开它的地方给
struct SkillsSettingsView: View {
    var body: some View { WebScreenView(path: "/skills") }
}

/// 品牌设置（网页设置页的「品牌」一节）
struct BrandSettingsView: View {
    var body: some View { WebScreenView(path: "/settings/brand", title: String(localized: "品牌")) }
}

/// 记忆（网页的 /memory）。右上角是这台设备上的记忆设置（MemorySettingsView）
struct MemoryView: View {
    var body: some View {
        WebScreenView(path: "/memory", title: String(localized: "记忆"))
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink { MemorySettingsView() } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("记忆设置")
                }
            }
    }
}
