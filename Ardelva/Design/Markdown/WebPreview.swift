import SwiftUI
import UIKit
import WebKit

/// 网页 / SVG 预览：对话里的 ```html / ```svg 代码块、生成的 .html 文件、笔记里嵌入的 ![[页面.html]]。
/// 用不保存数据的 WKWebView（nonPersistent），页面从 about:blank 加载：脚本、CDN 上的库能运行，
/// 但碰不到 App 的文件、钥匙串和登录信息；点页面里的链接用系统浏览器打开。
enum WebPreview {
    static func isHTMLFile(_ name: String) -> Bool { ["html", "htm"].contains((name as NSString).pathExtension.lowercased()) }
    static func isSVGFile(_ name: String) -> Bool { (name as NSString).pathExtension.lowercased() == "svg" }
    static func isWebFile(_ name: String) -> Bool { isHTMLFile(name) || isSVGFile(name) }

    private static let htmlStart = try! NSRegularExpression(pattern: #"^\s*(<!doctype html|<html[\s>])"#, options: [.caseInsensitive])
    private static let svgStart = try! NSRegularExpression(pattern: #"^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]"#, options: [.caseInsensitive])

    private static func starts(_ re: NSRegularExpression, _ code: String) -> Bool {
        re.firstMatch(in: code, range: NSRange(location: 0, length: min((code as NSString).length, 4000))) != nil
    }

    /// 代码块是一整个网页（或者语言标的是 html）
    static func isHTMLCode(language: String?, code: String) -> Bool {
        let l = language?.lowercased() ?? ""
        return ["html", "htm", "xhtml"].contains(l) || (l.isEmpty && starts(htmlStart, code))
    }

    /// 代码块是一张 SVG 图
    static func isSVGCode(language: String?, code: String) -> Bool {
        let l = language?.lowercased() ?? ""
        return (l == "svg" || l.isEmpty || l == "xml") && starts(svgStart, code)
    }

    /// SVG 包成一个居中的网页（当图片显示：<img> 里的 SVG 不运行脚本）
    static func svgPage(_ svg: String) -> String {
        let b64 = Data(svg.utf8).base64EncodedString()
        return """
        <!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>html,body{margin:0;height:100%;background:#fff}body{display:flex;align-items:center;justify-content:center}
        img{max-width:100%;max-height:100%;object-fit:contain}</style>
        <img src="data:image/svg+xml;base64,\(b64)">
        """
    }

    /// 文件内容 → 要显示的网页（SVG 包一层）
    static func page(forFile url: URL) -> String? {
        guard let data = try? Data(contentsOf: url), data.count <= 5_000_000 else { return nil }
        let text = String(decoding: data, as: UTF8.self)
        return isSVGFile(url.lastPathComponent) ? svgPage(text) : text
    }

    /// 预览用的 WKWebView 配置：不保存任何数据
    /// 预览页面是空白来源，读 localStorage / sessionStorage 可能直接报错，生成的页面常常因此整段脚本跑不起来：
    /// 换成只在内存里的版本（和服务器 /api/preview 外壳页一样）
    static let storageShim = #"(function(){function S(){var d=Object.create(null);return{getItem:function(k){k=String(k);return k in d?d[k]:null},setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[String(k)]},clear:function(){d=Object.create(null)},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}}["localStorage","sessionStorage"].forEach(function(n){try{window[n].length}catch(e){try{Object.defineProperty(window,n,{value:S(),configurable:true})}catch(_){}}})})();"#

    static func configuration(javaScript: Bool = true) -> WKWebViewConfiguration {
        let cfg = WKWebViewConfiguration()
        if javaScript {
            cfg.userContentController.addUserScript(WKUserScript(source: storageShim, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        cfg.websiteDataStore = .nonPersistent()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = javaScript
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        cfg.mediaTypesRequiringUserActionForPlayback = .all
        return cfg
    }
}

/// 显示一段 HTML 的网页视图
struct WebPreviewView: UIViewRepresentable {
    let html: String
    var scrollable = true

    func makeUIView(context: Context) -> WKWebView {
        let web = SizedWebView(frame: .zero, configuration: WebPreview.configuration())
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.isOpaque = false
        web.backgroundColor = .white
        web.scrollView.isScrollEnabled = scrollable
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        guard context.coordinator.loaded != html else { return }
        context.coordinator.loaded = html
        (web as? SizedWebView)?.load(html: html)
    }

    /// 等有了尺寸再加载：刚创建时视图是 0×0，页面脚本这时读到的 innerWidth / innerHeight 都是 0，
    /// three.js 之类按窗口大小建画布的页面就画在 0×0 的画布上（文字浮层还在，3D 区域一片空白）
    final class SizedWebView: WKWebView {
        private var pending: String?

        func load(html: String) {
            pending = html
            loadIfSized()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            loadIfSized()
        }

        private func loadIfSized() {
            guard let html = pending, bounds.width > 1, bounds.height > 1 else { return }
            pending = nil
            loadHTMLString(html, baseURL: nil)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var loaded: String?

        /// 页面里点的链接：网址交给系统浏览器，其余不跳转（页面本身、iframe 照常加载）
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if action.navigationType == .linkActivated, action.targetFrame?.isMainFrame != false {
                if let url = action.request.url, let s = url.scheme?.lowercased(), s == "http" || s == "https" { await UIApplication.shared.open(url) }
                return .cancel
            }
            return .allow
        }

        /// window.open / target=_blank：用系统浏览器打开
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = action.request.url, let s = url.scheme?.lowercased(), s == "http" || s == "https" { UIApplication.shared.open(url) }
            return nil
        }
    }
}

/// 全屏查看
struct WebPreviewScreen: View {
    let html: String
    let title: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            WebPreviewView(html: html)
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
                }
        }
    }
}

/// 对话、阅读模式里的网页预览卡片：上面是缩小的页面，点「全屏」放大
struct WebPreviewCard: View {
    let html: String
    let title: String
    var height: CGFloat = 360
    @State private var full = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(title)
                    .appFont(.caption, weight: .medium)
                    .foregroundStyle(Theme.tertiaryInk)
                    .lineLimit(1)
                Spacer()
                Button { full = true } label: {
                    Label("全屏", systemImage: "arrow.up.left.and.arrow.down.right")
                        .appFont(.caption)
                        .foregroundStyle(Theme.secondaryInk)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Theme.codeBackground)
            WebPreviewView(html: html)
                .frame(height: height)
        }
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
        .fullScreenCover(isPresented: $full) { WebPreviewScreen(html: html, title: title) }
    }
}

/// 回答里的 ```html / ```svg 代码块：可以在「代码」和「预览」之间切换，也可以全屏
struct MDWebCodeBlockView: View {
    let language: String?
    let code: String
    let svg: Bool
    let style: MDStyle
    @State private var preview = false
    @State private var full = false

    private var page: String { svg ? WebPreview.svgPage(code) : code }
    private var title: String { svg ? String(localized: "SVG 预览") : String(localized: "网页预览") }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Picker("", selection: $preview) {
                    Text(svg ? "SVG" : "HTML").tag(false)
                    Text("预览").tag(true)
                }
                .pickerStyle(.segmented)
                .fixedSize()
                Spacer()
                ClipToNoteButton(source: .code(code, language: language), font: style.font(scale: 0.75, family: .sans))
                Button { full = true } label: {
                    Label("全屏", systemImage: "arrow.up.left.and.arrow.down.right")
                        .font(style.font(scale: 0.75, family: .sans))
                        .foregroundStyle(Theme.secondaryInk)
                }
                .buttonStyle(.plain)
            }
            if preview {
                WebPreviewView(html: page)
                    .frame(height: svg ? 260 : 380)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
            } else {
                MDCodeBlockView(language: language, code: code, style: style, clippable: false)
            }
        }
        .fullScreenCover(isPresented: $full) { WebPreviewScreen(html: page, title: title) }
    }
}

/// 笔记编辑器里的网页预览：在屏幕外的 WKWebView 里打开页面，等它画好后截图（编辑器里只能放图片），
/// 截图上面加一条「网页预览 · 点按打开」，点了打开可以操作的全屏预览。按「内容 + 宽度 + 深浅色」缓存。
@MainActor
final class WebSnapshotRenderer: NSObject, WKNavigationDelegate {
    static let shared = WebSnapshotRenderer()

    private let cache = NSCache<NSString, UIImage>()
    private var failed = Set<String>()
    private var pending = Set<String>()
    private var chain: Task<Void, Never>?
    private var finished: CheckedContinuation<Void, Never>?

    private func key(_ html: String, width: CGFloat, dark: Bool) -> String { "\(Int(width))|\(dark ? "d" : "l")|\(html.hashValue)|\(html.count)" }

    func cached(_ html: String, width: CGFloat, dark: Bool) -> UIImage? { cache.object(forKey: key(html, width: width, dark: dark) as NSString) }

    /// 没画过就排队画，画好后发 MermaidRenderer.didRender（编辑器收到后重排）
    func request(_ html: String, title: String, width: CGFloat, dark: Bool) {
        let k = key(html, width: width, dark: dark)
        guard cache.object(forKey: k as NSString) == nil, !failed.contains(k), !pending.contains(k) else { return }
        pending.insert(k)
        let prev = chain
        chain = Task { @MainActor in
            await prev?.value
            let shot = await self.snapshot(html, width: width)
            self.pending.remove(k)
            if let img = Self.card(shot, title: title, width: width, dark: dark) {
                self.cache.setObject(img, forKey: k as NSString)
            } else {
                self.failed.insert(k)
            }
            NotificationCenter.default.post(name: MermaidRenderer.didRender, object: nil)
        }
    }

    /// 存到笔记用：按内容高度截整页（最高 1600），返回 2 倍分辨率的 PNG
    func png(_ html: String, width: CGFloat = 1024) async -> Data? {
        let prev = chain
        let job = Task { @MainActor () -> Data? in
            await prev?.value
            return await self.snapshot(html, width: width, fit: true)?.pngData()
        }
        chain = Task { _ = await job.value }
        return await job.value
    }

    /// 内容实际的高度（页面比窗口矮时不留大片空白）
    private static let contentHeightJS = "(function(){var b=document.body,m=0;if(b)for(var i=0;i<b.children.length;i++){var r=b.children[i].getBoundingClientRect();if(r.height)m=Math.max(m,r.bottom+scrollY)}return m?Math.ceil(m+16):document.documentElement.scrollHeight})()"

    private func snapshot(_ html: String, width: CGFloat, fit: Bool = false) async -> UIImage? {
        var height = fit ? 760 : Self.pageHeight(width)
        // 放在窗口最底层（被 App 的界面盖住）：放到屏幕外的话，动画和图表库可能不往下画
        let w = WKWebView(frame: CGRect(x: 0, y: 0, width: width, height: height), configuration: WebPreview.configuration())
        w.navigationDelegate = self
        w.isUserInteractionEnabled = false
        w.backgroundColor = .white
        // 截图需要在窗口里
        guard let win = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else { return nil }
        win.insertSubview(w, at: 0)
        defer { w.removeFromSuperview() }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            finished = c
            w.loadHTMLString(html, baseURL: nil)
        }
        await settle(w, limit: fit ? 8 : 5)   // 等脚本、外部库把图表画出来
        let cfg = WKSnapshotConfiguration()
        if fit {
            if let h = (try? await w.evaluateJavaScript(Self.contentHeightJS)) as? Double, h > 0 {
                height = min(1600, max(120, CGFloat(h)))
                w.frame.size.height = height
                try? await Task.sleep(for: .milliseconds(150))
            }
            cfg.snapshotWidth = NSNumber(value: Double(width * 2 / max(1, UIScreen.main.scale)))   // 存成 2 倍图，不管屏幕是几倍
        }
        cfg.rect = CGRect(x: 0, y: 0, width: width, height: height)
        return try? await w.takeSnapshot(configuration: cfg)
    }

    /// 页面和画布的指纹：连续两次一样就算画完了
    private static let signatureJS = "(function(){var s=document.body?document.body.innerHTML.length:0;var cs=document.querySelectorAll('canvas');for(var i=0;i<cs.length&&i<6;i++){try{s+=':'+cs[i].toDataURL().length}catch(e){s+=':x'}}return String(s)})()"

    /// 加载完先等 1.2 秒，再每 0.4 秒看一次有没有变化，连续两次没变（最多 limit 秒）就截
    private func settle(_ w: WKWebView, limit: Double) async {
        try? await Task.sleep(for: .milliseconds(1200))
        let start = Date()
        var last: String?
        var same = 0
        while Date().timeIntervalSince(start) < limit {
            let cur = (try? await w.evaluateJavaScript(Self.signatureJS)) as? String
            same = cur != nil && cur == last ? same + 1 : 0
            last = cur
            if same >= 2 { return }
            try? await Task.sleep(for: .milliseconds(400))
        }
    }

    nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        Task { @MainActor in self.finished?.resume(); self.finished = nil }
    }

    nonisolated func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Task { @MainActor in self.finished?.resume(); self.finished = nil }
    }

    nonisolated func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        Task { @MainActor in self.finished?.resume(); self.finished = nil }
    }

    static func pageHeight(_ width: CGFloat) -> CGFloat { min(420, max(200, width * 0.62)) }

    /// 截图 + 标题栏 + 圆角边框
    private static func card(_ shot: UIImage?, title: String, width: CGFloat, dark: Bool) -> UIImage? {
        guard let shot else { return nil }
        let bar: CGFloat = 30
        let size = CGSize(width: width, height: pageHeight(width) + bar)
        let fmt = UIGraphicsImageRendererFormat()
        fmt.scale = UIScreen.main.scale
        return UIGraphicsImageRenderer(size: size, format: fmt).image { _ in
            let rect = CGRect(origin: .zero, size: size).insetBy(dx: 0.5, dy: 0.5)
            let path = UIBezierPath(roundedRect: rect, cornerRadius: Theme.Radius.lg)
            path.addClip()
            (dark ? UIColor(white: 0.16, alpha: 1) : UIColor(white: 0.95, alpha: 1)).setFill()
            UIRectFill(CGRect(x: 0, y: 0, width: size.width, height: bar))
            let attrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 12, weight: .medium),
                .foregroundColor: dark ? UIColor(white: 0.7, alpha: 1) : UIColor(white: 0.4, alpha: 1),
            ]
            (String(localized: "\(title) · 点按打开") as NSString).draw(at: CGPoint(x: 12, y: 8), withAttributes: attrs)
            shot.draw(in: CGRect(x: 0, y: bar, width: size.width, height: size.height - bar))
            (dark ? UIColor(white: 0.3, alpha: 1) : UIColor(white: 0.82, alpha: 1)).setStroke()
            path.lineWidth = 1
            path.stroke()
        }
    }
}


/// 把 SVG 文件画成图片（句子中间的 ![](x.svg)）：屏幕外的网页按 SVG 自己的大小画，宽度不超过 maxWidth，背景透明
@MainActor
final class SVGRasterizer: NSObject, WKNavigationDelegate {
    static let shared = SVGRasterizer()
    private var chain: Task<Void, Never>?
    private var finished: CheckedContinuation<Void, Never>?

    /// 一次画一个（排队）
    func render(_ url: URL, maxWidth: CGFloat) async -> UIImage? {
        let prev = chain
        let job = Task { @MainActor () -> UIImage? in
            await prev?.value
            return await self.draw(url, maxWidth: maxWidth)
        }
        chain = Task { _ = await job.value }
        return await job.value
    }

    private func draw(_ url: URL, maxWidth: CGFloat) async -> UIImage? {
        guard let data = try? Data(contentsOf: url), !data.isEmpty,
              let win = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else { return nil }
        let html = """
        <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>html,body{margin:0;padding:0;background:transparent}img{display:block}</style></head>
        <body><img id="i" src="data:image/svg+xml;base64,\(data.base64EncodedString())"></body></html>
        """
        let w = WKWebView(frame: CGRect(x: 0, y: 0, width: maxWidth, height: 400))
        w.isOpaque = false
        w.backgroundColor = .clear
        w.scrollView.backgroundColor = .clear
        w.isUserInteractionEnabled = false
        w.navigationDelegate = self
        // 截图需要在窗口里：放在最底层，被 App 的界面盖住
        win.insertSubview(w, at: 0)
        defer { w.removeFromSuperview() }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            finished = c
            w.loadHTMLString(html, baseURL: nil)
        }
        // SVG 自己的大小；没写宽高时按 viewBox 的比例、宽度先给 maxWidth
        let js = "(function(){var i=document.getElementById('i');var r=i.getBoundingClientRect();return [i.naturalWidth||r.width,i.naturalHeight||r.height]})()"
        guard let size = (try? await w.evaluateJavaScript(js)) as? [NSNumber], size.count == 2 else { return nil }
        let nw = CGFloat(truncating: size[0]), nh = CGFloat(truncating: size[1])
        guard nw > 0, nh > 0 else { return nil }
        let width = min(maxWidth, nw)
        let height = ceil(nh * width / nw)
        _ = try? await w.evaluateJavaScript("document.getElementById('i').style.width='\(width)px';document.getElementById('i').style.height='\(height)px'")
        w.frame.size = CGSize(width: width, height: max(height, 1))
        try? await Task.sleep(for: .milliseconds(120))
        let cfg = WKSnapshotConfiguration()
        cfg.rect = CGRect(x: 0, y: 0, width: width, height: height)
        return try? await w.takeSnapshot(configuration: cfg)
    }

    nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        Task { @MainActor in self.finished?.resume(); self.finished = nil }
    }

    nonisolated func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Task { @MainActor in self.finished?.resume(); self.finished = nil }
    }

    nonisolated func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        Task { @MainActor in self.finished?.resume(); self.finished = nil }
    }
}
