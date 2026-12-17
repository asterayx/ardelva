import SwiftUI
import UIKit
import WebKit

/// Mermaid 图渲染成图片：App 里带着 mermaid.min.js（Resources），用一个看不见的 WKWebView 画出 SVG 再截图。
/// 不联网，一次画一张（排队），结果按「代码 + 深浅色」缓存。编辑器里用 cached 取，没有就 request，画好后发通知重排。
@MainActor
final class MermaidRenderer: NSObject, WKNavigationDelegate {
    static let shared = MermaidRenderer()
    static let didRender = Notification.Name("ardelva.mermaidRendered")

    private let cache = NSCache<NSString, UIImage>()
    private var failed = Set<String>()
    private var pending = Set<String>()
    private var webView: WKWebView?
    private var ready: CheckedContinuation<Void, Never>?
    private var loaded = false
    private var chain: Task<Void, Never>?

    private func key(_ code: String, dark: Bool) -> String { "\(dark ? "d" : "l")|\(code)" }

    func cached(_ code: String, dark: Bool) -> UIImage? { cache.object(forKey: key(code, dark: dark) as NSString) }
    func hasFailed(_ code: String, dark: Bool) -> Bool { failed.contains(key(code, dark: dark)) }

    /// 编辑器用：没画过就排队画，画好后发 didRender 通知
    func request(_ code: String, dark: Bool) {
        let k = key(code, dark: dark)
        guard cache.object(forKey: k as NSString) == nil, !failed.contains(k), !pending.contains(k) else { return }
        pending.insert(k)
        Task {
            _ = await render(code, dark: dark)
            pending.remove(k)
            NotificationCenter.default.post(name: Self.didRender, object: nil)
        }
    }

    /// 画一张图；代码有错或者画不出来返回 nil
    func render(_ code: String, dark: Bool) async -> UIImage? {
        let k = key(code, dark: dark)
        if let hit = cache.object(forKey: k as NSString) { return hit }
        if failed.contains(k) { return nil }
        // 排队：等前一张画完
        let prev = chain
        let task = Task<UIImage?, Never> { @MainActor in
            await prev?.value
            return await self.draw(code, dark: dark)
        }
        chain = Task { _ = await task.value }
        let img = await task.value
        if let img { cache.setObject(img, forKey: k as NSString) } else { failed.insert(k) }
        return img
    }

    private func prepare() async -> WKWebView? {
        if let w = webView, loaded { return w }
        guard let js = Bundle.main.url(forResource: "mermaid.min", withExtension: "js") else { return nil }
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        let w = WKWebView(frame: CGRect(x: -4000, y: 0, width: 800, height: 600), configuration: cfg)
        w.isOpaque = false
        w.backgroundColor = .clear
        w.scrollView.backgroundColor = .clear
        w.navigationDelegate = self
        w.alpha = 0.01
        w.isUserInteractionEnabled = false
        // 截图需要在窗口里（放在屏幕外）
        if let win = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first { win.addSubview(w) }
        webView = w
        let html = """
        <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>html,body{margin:0;padding:0;background:transparent}#box{display:inline-block;padding:4px}</style>
        <script src="\(js.lastPathComponent)"></script>
        <script>
        let n = 0;
        async function renderDiagram(code, dark) {
          mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default',
                               fontFamily: '-apple-system, "PingFang SC", sans-serif' });
          const { svg } = await mermaid.render('m' + (++n), code);
          const box = document.getElementById('box');
          box.innerHTML = svg;
          const el = box.querySelector('svg');
          el.style.maxWidth = 'none';
          const r = box.getBoundingClientRect();
          return [Math.ceil(r.width), Math.ceil(r.height)];
        }
        </script></head><body><div id="box"></div></body></html>
        """
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            ready = c
            w.loadHTMLString(html, baseURL: js.deletingLastPathComponent())
        }
        loaded = true
        return w
    }

    nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        Task { @MainActor in self.ready?.resume(); self.ready = nil }
    }

    nonisolated func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Task { @MainActor in self.ready?.resume(); self.ready = nil }
    }

    private func draw(_ code: String, dark: Bool) async -> UIImage? {
        guard let w = await prepare() else { return nil }
        do {
            let r = try await w.callAsyncJavaScript("return await renderDiagram(code, dark)", arguments: ["code": code, "dark": dark], contentWorld: .page)
            guard let size = r as? [NSNumber], size.count == 2 else { return nil }
            let width = CGFloat(truncating: size[0]), height = CGFloat(truncating: size[1])
            guard width > 1, height > 1, width < 6000, height < 12000 else { return nil }
            w.frame = CGRect(x: -4000 - width, y: 0, width: width, height: height)
            try? await Task.sleep(for: .milliseconds(60))
            let snap = WKSnapshotConfiguration()
            snap.rect = CGRect(x: 0, y: 0, width: width, height: height)
            return try await w.takeSnapshot(configuration: snap)
        } catch {
            return nil
        }
    }
}

/// 阅读模式 / 聊天里的 Mermaid 图
struct MermaidView: View {
    let code: String
    let style: MDStyle
    @Environment(\.colorScheme) private var scheme
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: image.size.width, maxHeight: 520)
                    .frame(maxWidth: .infinity)
                    .accessibilityLabel("Mermaid 图")
            } else if failed {
                MDCodeBlockView(language: "mermaid", code: code, style: style)
            } else {
                RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous)
                    .fill(Theme.codeBackground)
                    .frame(height: 120)
                    .overlay(ProgressView())
            }
        }
        .task(id: "\(scheme == .dark)|\(code)") {
            image = nil
            failed = false
            let img = await MermaidRenderer.shared.render(code, dark: scheme == .dark)
            if let img { image = img } else { failed = true }
        }
    }
}
