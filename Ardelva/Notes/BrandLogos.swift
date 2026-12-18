import UIKit
import WebKit

// 品牌 Logo 的本机缓存（离线导出 PDF 用）：设置里的 LogoRef 带着内容哈希，哈希变了才从服务器重新下载
// （GET /api/brand/logo/<哈希>），存在 Application Support/BrandLogos/<哈希>.png。
// UIImage 画不了 SVG：SVG 的 Logo 下载时用一个看不见的 WKWebView 按 240 pt 高画出来、截图存成 PNG（透明背景），
// 之后离线导出直接用这张 PNG。画不出来时（比如 WebKit 出错）这个 Logo 在离线导出里就不放，服务器导出不受影响。

@MainActor
enum BrandLogos {
    private static var dir: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("BrandLogos", isDirectory: true)
    }

    private static func file(_ ref: BrandSettings.Logo) -> URL {
        dir.appendingPathComponent(ref.hash.lowercased().filter { $0.isHexDigit } + ".png")
    }

    /// 本机缓存的 Logo（没有下载过、或者 SVG 没画出来时为 nil）
    static func image(_ ref: BrandSettings.Logo?) -> UIImage? {
        guard let ref else { return nil }
        return UIImage(contentsOfFile: file(ref).path)
    }

    /// 组织 Logo 仅用于当前导出，不写入个人 Logo 缓存，避免跨账号复用或被个人同步清理。
    static func image(_ ref: BrandSettings.Logo, data: Data) async -> UIImage? {
        if ref.isSVG {
            guard let png = await SVGSnapshot.png(svg: data) else { return nil }
            return UIImage(data: png)
        }
        return UIImage(data: data)
    }

    private static var syncing = false

    /// 按设置里的 Logo 更新缓存：新的下载下来，设置里不再引用的删掉
    static func sync(_ brand: BrandSettings?, api: CloudAPI) async {
        guard !syncing else { return }
        syncing = true
        defer { syncing = false }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let refs = [brand?.logo.light, brand?.logo.dark].compactMap { $0 }
        for ref in refs where !FileManager.default.fileExists(atPath: file(ref).path) {
            await fetch(ref, api: api)
        }
        let keep = Set(refs.map { file($0).lastPathComponent })
        let have = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        for name in have where !keep.contains(name) {
            try? FileManager.default.removeItem(at: dir.appendingPathComponent(name))
        }
    }

    /// 下载一个 Logo、转成 PNG 存起来；上传后马上调用可以省一次下载（data 是刚上传的内容）
    static func store(_ ref: BrandSettings.Logo, data: Data) async {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let png: Data?
        if ref.isSVG {
            png = await SVGSnapshot.png(svg: data)
        } else {
            png = UIImage(data: data)?.pngData()
        }
        if let png { try? png.write(to: file(ref), options: .atomic) }
    }

    private static func fetch(_ ref: BrandSettings.Logo, api: CloudAPI) async {
        guard let data = try? await api.raw("GET", "/brand/logo/\(CloudAPI.segment(ref.hash))", timeout: 60) else { return }
        await store(ref, data: data)
    }
}

/// 用看不见的 WKWebView 把 SVG 画成 PNG（透明背景）
@MainActor
private final class SVGSnapshot: NSObject, WKNavigationDelegate {
    private var loaded: CheckedContinuation<Void, Never>?

    static func png(svg: Data, height: CGFloat = 240) async -> Data? {
        await SVGSnapshot().render(svg, height: height)
    }

    private func render(_ svg: Data, height: CGFloat) async -> Data? {
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 1200, height: height))
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.isUserInteractionEnabled = false
        web.navigationDelegate = self
        // 不在窗口里的 WebView 有时截出来是空白：临时放进窗口最底层（被界面盖住，看不见），画完就拿掉
        let window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
        web.alpha = 0.01
        window?.insertSubview(web, at: 0)
        defer { web.removeFromSuperview() }
        // 写死高度、宽度 auto：只有 viewBox 没写宽高的 SVG 也按比例画
        let html = """
        <!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>html,body{margin:0;padding:0;background:transparent}img{display:block;height:\(Int(height))px;width:auto;max-width:1200px}</style></head>
        <body><img id="logo" src="data:image/svg+xml;base64,\(svg.base64EncodedString())"></body></html>
        """
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            loaded = c
            web.loadHTMLString(html, baseURL: nil)
        }
        let script = "const i = document.getElementById('logo'); try { await i.decode(); } catch (e) { return 0; } return i.getBoundingClientRect().width;"
        let measured = (try? await web.callAsyncJavaScript(script, contentWorld: .page)) as? Double ?? 0
        guard measured > 0 else { return nil }
        let config = WKSnapshotConfiguration()
        config.rect = CGRect(x: 0, y: 0, width: min(CGFloat(measured), 1200), height: height)
        config.afterScreenUpdates = true
        let image: UIImage? = await withCheckedContinuation { c in
            web.takeSnapshot(with: config) { img, _ in c.resume(returning: img) }
        }
        return image?.pngData()
    }

    nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        Task { @MainActor in self.finish() }
    }

    nonisolated func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Task { @MainActor in self.finish() }
    }

    nonisolated func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        Task { @MainActor in self.finish() }
    }

    private func finish() {
        loaded?.resume()
        loaded = nil
    }
}
