import SwiftUI
import UIKit
import WebKit

// App 内置网页：和网页端同一套代码（server/web/embed，npm run embed:build 构建到 Resources/WebEmbed），
// 用 WKWebView 从 App 里离线加载（自定义地址 ardelva-embed://app/…，不联网）。
// - reader.html：只读的 Markdown（对话回复、修改预览）：react-markdown + KaTeX + Shiki，排版和网页完全一样
// 网页 → App 的消息走 webkit.messageHandlers.ardelva（{ type, ... }），App → 网页调 window.ardelva 上的方法。
enum WebEmbed {
    static let scheme = "ardelva-embed"

    static func url(_ page: String) -> URL { URL(string: "\(scheme)://app/\(page)")! }

    /// 构建产物所在的目录（Xcode 里是文件夹引用，保留目录结构）
    static let root: URL? = Bundle.main.url(forResource: "WebEmbed", withExtension: nil)

    /// 网页的显示设置：深浅色、正文字体、字号（和原生界面的设置一致）
    static func look(dark: Bool, reading: ReadingFont, latin: LatinSerif, size: CGFloat) -> [String: Any] {
        var l: [String: Any] = ["theme": dark ? "dark" : "light", "reading": reading == .sans ? "sans" : "serif", "fontSize": size]
        if let family = latin.family { l["serif"] = "\"\(family)\", \"Ardelva Serif SC\", serif" }
        return l
    }

    /// 网页用 URLSearchParams 拼的查询参数：空格编码成「+」，URLComponents 不会把它还原成空格
    /// （标题带空格的笔记、「图片 2026-…」这样的附件就会找不到），这里按表单编码解码
    static func query(_ query: String?) -> [String: String] {
        var out: [String: String] = [:]
        for pair in (query ?? "").split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1).map { String($0).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String($0) }
            if let k = kv.first, out[k] == nil { out[k] = kv.count > 1 ? kv[1] : "" }
        }
        return out
    }

    /// Swift 值 → JS 字面量（字符串、字典等）
    static func js(_ value: Any) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys]),
              let s = String(data: data, encoding: .utf8) else { return "null" }
        // JSON 里的 U+2028 / U+2029 在旧的 JS 里不能出现在字符串字面量中
        return s.replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }
}

/// 提供内置网页的文件：/fonts/… 是 App 自带的字体，/api/preview 是 HTML 预览的外壳页，
/// /file/… 交给 fileResolver（笔记里的图片、附件），其余是 WebEmbed 目录里的构建产物
final class EmbedSchemeHandler: NSObject, WKURLSchemeHandler {
    static let shared = EmbedSchemeHandler()

    /// 笔记里的本机文件（路径是 /file/ 后面的部分，已解码）
    @MainActor var fileResolver: ((String) -> URL?)?

    /// 编辑器和整屏网页共用：笔记库里的路径；文档那一屏用服务器上的 id（摘要、读书笔记按它存），也换成本机路径
    @MainActor static func resolver(_ notes: NotesStore) -> (String) -> URL? {
        { [weak notes] p in
            guard let notes else { return nil }
            if let path = notes.path(forServerId: p) { return notes.url(path) }
            guard let p = NotePaths.normalize(p) else { return nil }
            return notes.url(p)
        }
    }

    /// Range: bytes=a-b（文档预览分段读大文件，pdf.js 要求回 206）
    static func byteRange(_ header: String?, size: Int) -> Range<Int>? {
        guard let header, header.hasPrefix("bytes="), !header.contains(","), size > 0 else { return nil }
        let parts = header.dropFirst("bytes=".count).split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        if parts[0].isEmpty {
            guard let n = Int(parts[1]), n > 0 else { return nil }
            return max(0, size - n)..<size
        }
        guard let a = Int(parts[0]), a < size else { return nil }
        let b = parts[1].isEmpty ? size - 1 : min(Int(parts[1]) ?? -1, size - 1)
        return b >= a ? a..<(b + 1) : nil
    }

    /// 内置页面（阅读、编辑器）：只运行 App 自带的脚本，模型输出、笔记内容里混进来的脚本一律不执行（页面能调原生桥）
    private static let pageCSP = "script-src 'self' ardelva-embed: 'unsafe-eval' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'"
    /// 笔记里的附件原文件（SVG、HTML 等）：和内置页面同源，直接打开时不许运行脚本
    private static let fileCSP = "sandbox; default-src 'none'; img-src * data: blob:; style-src 'unsafe-inline' *; font-src * data:; media-src * data: blob:"

    private static let previewCSP = "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'"

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        let path = url.path
        var headers: [String: String] = ["Cache-Control": "no-cache"]
        var file: URL?
        if path.hasPrefix("/fonts/") {
            let name = String(path.dropFirst("/fonts/".count))
            if !name.contains("/") { file = Bundle.main.url(forResource: name, withExtension: nil) }
            headers["Cache-Control"] = "public, max-age=31536000, immutable"
        } else if path == "/api/preview" {
            file = WebEmbed.root?.appendingPathComponent("preview.html")
            headers["Content-Security-Policy"] = Self.previewCSP
        } else if path == "/api/notes/raw" {
            // 编辑器里的附件（图片、网页文件）：id 就是笔记库里的路径
            let id = WebEmbed.query(url.query(percentEncoded: true))["id"] ?? ""
            file = MainActor.assumeIsolated { fileResolver?(id) }
            headers["Content-Security-Policy"] = Self.fileCSP
        } else if path.hasPrefix("/file/") {
            file = MainActor.assumeIsolated { fileResolver?(String(path.dropFirst("/file/".count))) }
            headers["Content-Security-Policy"] = Self.fileCSP
        } else if path.hasPrefix("/chat-file/") {
            // .md 文件里引用的图：对话里生成、已经下载到设备上的那一份（/chat-file/<文件 id>/<文件名>）
            let parts = path.dropFirst("/chat-file/".count).split(separator: "/", maxSplits: 1).map(String.init)
            if parts.count == 2, let id = UUID(uuidString: parts[0]) { file = ExportStore.remoteURL(id: id, filename: parts[1]) }
            headers["Content-Security-Policy"] = Self.fileCSP
        } else if let root = WebEmbed.root, !path.contains("..") {
            file = root.appendingPathComponent(String(path.drop(while: { $0 == "/" })))
            if path.hasPrefix("/assets/") {
                headers["Cache-Control"] = "public, max-age=31536000, immutable"
            }
            let ext = file?.pathExtension.lowercased()
            if ext == "html" || ext == "htm" { headers["Content-Security-Policy"] = Self.pageCSP }
        }
        guard let file, let data = try? Data(contentsOf: file, options: .mappedIfSafe) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        headers["Content-Type"] = Self.mime(file.pathExtension)
        if path == "/api/notes/raw", let range = Self.byteRange(task.request.value(forHTTPHeaderField: "Range"), size: data.count) {
            headers["Accept-Ranges"] = "bytes"
            headers["Content-Range"] = "bytes \(range.lowerBound)-\(range.upperBound - 1)/\(data.count)"
            headers["Content-Length"] = String(range.count)
            task.didReceive(HTTPURLResponse(url: url, statusCode: 206, httpVersion: "HTTP/1.1", headerFields: headers)!)
            task.didReceive(data.subdata(in: range))
            task.didFinish()
            return
        }
        headers["Content-Length"] = String(data.count)
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

    static func mime(_ ext: String) -> String {
        switch ext.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "heic": return "image/heic"
        case "ttf": return "font/ttf"
        case "otf": return "font/otf"
        case "woff": return "font/woff"
        case "woff2": return "font/woff2"
        case "wasm": return "application/wasm"
        case "pdf": return "application/pdf"
        case "pptx": return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        case "ppt": return "application/vnd.ms-powerpoint"
        default: return "application/octet-stream"
        }
    }
}

/// WKUserContentController 会强引用消息处理者：中间隔一层弱引用，页面对象才能正常释放
private final class WeakMessageProxy: NSObject, WKScriptMessageHandler {
    weak var target: EmbedPage?
    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        MainActor.assumeIsolated { target?.received(message) }
    }
}

/// 内置网页用的 WKWebView：可以往系统的选中菜单（拷贝、粘贴那一排）里加东西（笔记编辑器加加粗、斜体……）
final class EmbedWebView: WKWebView {
    var editMenu: ((UIMenuBuilder) -> Void)?
    /// 没选中文字时的「拷贝」（⌘C）、不在输入框里的「粘贴」（⌘V）：WebKit 这时不接，系统也不把按键交给网页；
    /// 表格页用它拷贝、粘贴选中的格子
    var copyWithoutSelection: (() -> Void)?
    var pasteWithoutEditing: (() -> Void)?

    override func buildMenu(with builder: UIMenuBuilder) {
        super.buildMenu(with: builder)
        editMenu?(builder)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(copy(_:)), copyWithoutSelection != nil { return true }
        if action == #selector(paste(_:)), pasteWithoutEditing != nil, UIPasteboard.general.hasStrings { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        if let pasteWithoutEditing, !super.canPerformAction(#selector(paste(_:)), withSender: sender) {
            pasteWithoutEditing()
        } else {
            super.paste(sender)
        }
    }

    override func copy(_ sender: Any?) {
        if let copyWithoutSelection, !super.canPerformAction(#selector(copy(_:)), withSender: sender) {
            copyWithoutSelection()
        } else {
            super.copy(sender)
        }
    }
}

/// 一个加载好内置网页的 WKWebView。页面准备好之前的调用先记下来，准备好后按顺序执行；
/// 网页进程被系统回收后自动重新加载，并重放最近一次的设置和内容
@MainActor
final class EmbedPage: NSObject, WKNavigationDelegate, WKUIDelegate {
    private static let sharedProcessPool = WKProcessPool()

    let webView: WKWebView
    let page: String
    private(set) var ready = false
    /// 最近一次的各项调用（同名的只保留最新的）：准备好或重新加载后重放
    private var sticky: [(key: String, js: String)] = []
    var onMessage: ((String, [String: Any]) -> Void)?

    /// scrolls：网页自己滚动（编辑器整页）；否则高度由外面按内容定（对话回复）
    init(page: String, scrolls: Bool = false) {
        self.page = page
        PerfMarks.mark("embed.create \(page)")
        let cfg = WKWebViewConfiguration()
        cfg.processPool = Self.sharedProcessPool
        cfg.setURLSchemeHandler(EmbedSchemeHandler.shared, forURLScheme: WebEmbed.scheme)
        let proxy = WeakMessageProxy()
        cfg.userContentController.add(proxy, name: "ardelva")
        // 界面文字的语言跟着 App（网页按 localStorage 里的设置选语言）
        let lang = AppLanguage.current == .en ? "en" : "zh"
        cfg.userContentController.addUserScript(WKUserScript(source: "try{localStorage.setItem('ardelva.lang','\(lang)')}catch(e){}",
                                                             injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.dataDetectorTypes = []
        webView = EmbedWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 20), configuration: cfg)
        super.init()
        proxy.target = self
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = scrolls
        webView.scrollView.bounces = scrolls
        webView.scrollView.contentInsetAdjustmentBehavior = scrolls ? .automatic : .never
        if scrolls { webView.scrollView.keyboardDismissMode = .interactive }
        webView.allowsLinkPreview = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.load(URLRequest(url: WebEmbed.url(page)))
    }

    /// 调网页里的 window.ardelva.<fn>(args…)；sticky 的调用在重新加载后会重放
    func call(_ fn: String, _ args: Any..., sticky key: String? = nil) {
        let js = "window.ardelva&&window.ardelva.\(fn)(\(args.map(WebEmbed.js).joined(separator: ",")))"
        if let key {
            sticky.removeAll { $0.key == key }
            sticky.append((key, js))
        }
        if ready { webView.evaluateJavaScript(js, completionHandler: nil) }
    }

    /// 清除不再需要重放的 sticky 调用（例如放回池里时清掉旧笔记，避免空闲重载后在无宿主时重放）
    func clearSticky(_ keys: String...) {
        sticky.removeAll { keys.contains($0.key) }
    }

    /// 调用并取返回值（例如点按是否点到了按钮）
    func evaluate(_ fn: String, _ args: Any..., done: @escaping (Any?) -> Void) {
        guard ready else { done(nil); return }
        let js = "window.ardelva&&window.ardelva.\(fn)(\(args.map(WebEmbed.js).joined(separator: ",")))"
        webView.evaluateJavaScript(js) { r, _ in done(r) }
    }

    fileprivate func received(_ message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        if type == "ready" {
            ready = true
            PerfMarks.mark("embed.ready \(page)")
            for s in sticky { webView.evaluateJavaScript(s.js, completionHandler: nil) }
        }
        if type == "library" {
            guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.scheme == WebEmbed.scheme,
                  let id = body["id"] as? Int else { return }
            Task { @MainActor [weak self] in
                do {
                    let result = try await DeviceLibrary.bridge(body)
                    self?.call("apiReply", id, 200, result)
                } catch {
                    self?.call("apiReply", id, 409, #"{"error":"本地表格不可用或已在其他窗口更新，请重新打开"}"#)
                }
            }
            return
        }
        if let onMessage {
            onMessage(type, body)
        } else if type == "api", let id = body["id"] as? Int {
            // 网页已离开宿主（例如在复用池里）时不再让请求干等 60 秒超时
            call("apiReply", id, 503, #"{"error":"page detached"}"#)
        }
    }

    // 只加载内置网页（和它里面的预览外壳页）；别的地址交给系统打开
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if url.scheme == WebEmbed.scheme || url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" { return .allow }
        if action.navigationType == .linkActivated, ["http", "https", "mailto", "tel"].contains(url.scheme?.lowercased() ?? "") {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        return .cancel
    }

    // window.open（网页里「新窗口打开」的链接）：用系统浏览器打开
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, ["http", "https", "mailto", "tel"].contains(url.scheme?.lowercased() ?? "") {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        return nil
    }

    // 网页里的 prompt() / confirm()（例如表格页给视图改名）：用系统的提示框
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        guard let host = Self.presenter(webView) else { return nil }
        return await withCheckedContinuation { cont in
            let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            alert.addTextField { $0.text = defaultText }
            alert.addAction(UIAlertAction(title: String(localized: "取消"), style: .cancel) { _ in cont.resume(returning: nil) })
            alert.addAction(UIAlertAction(title: String(localized: "好"), style: .default) { [weak alert] _ in
                cont.resume(returning: alert?.textFields?.first?.text ?? "")
            })
            host.present(alert, animated: true)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        guard let host = Self.presenter(webView) else { return }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "好"), style: .default) { _ in cont.resume() })
            host.present(alert, animated: true)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        guard let host = Self.presenter(webView) else { return false }
        return await withCheckedContinuation { cont in
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "取消"), style: .cancel) { _ in cont.resume(returning: false) })
            alert.addAction(UIAlertAction(title: String(localized: "好"), style: .default) { _ in cont.resume(returning: true) })
            host.present(alert, animated: true)
        }
    }

    /// 弹提示框用的界面：网页所在窗口最上面的那个
    private static func presenter(_ webView: WKWebView) -> UIViewController? {
        var vc = webView.window?.rootViewController
        while let p = vc?.presentedViewController { vc = p }
        return vc
    }

    /// 调 async 函数并等它完成（例如离开编辑器前保存）
    func callAsync(_ body: String, done: @escaping () -> Void) {
        guard ready else { done(); return }
        webView.callAsyncJavaScript(body, arguments: [:], in: nil, in: .page) { _ in done() }
    }

    /// 键盘上方的工具栏：WKWebView 自己的输入视图（WKContentView）不让外面设 inputAccessoryView，
    /// 运行时给它换成一个子类，返回这里给的视图（同时去掉系统默认的「上一项 / 下一项 / 完成」栏）
    func setInputAccessory(_ view: UIView?) {
        guard let content = webView.scrollView.subviews.first(where: { String(describing: type(of: $0)).hasPrefix("WKContent") }) else { return }
        objc_setAssociatedObject(content, &EmbedPage.accessoryKey, view, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        let base: AnyClass = type(of: content)
        if NSStringFromClass(base).hasSuffix("_ArdelvaAccessory") { content.reloadInputViews(); return }
        let name = "\(NSStringFromClass(base))_ArdelvaAccessory"
        var cls: AnyClass? = NSClassFromString(name)
        if cls == nil, let made = objc_allocateClassPair(base, name, 0) {
            let block: @convention(block) (AnyObject) -> UIView? = { obj in
                objc_getAssociatedObject(obj, &EmbedPage.accessoryKey) as? UIView
            }
            class_addMethod(made, #selector(getter: UIResponder.inputAccessoryView), imp_implementationWithBlock(block), "@@:")
            objc_registerClassPair(made)
            cls = made
        }
        if let cls { object_setClass(content, cls) }
        content.reloadInputViews()
    }
    nonisolated(unsafe) static var accessoryKey: UInt8 = 0

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        reload()
    }

    /// 重新加载页面；准备好后重放最近的设置和内容
    func reload() {
        ready = false
        probe = nil
        loadStarted = Date()
        webView.load(URLRequest(url: WebEmbed.url(page)))
    }

    private var probe: UUID?
    private var loadStarted = Date()

    /// 网页进程可能被系统冻结或悄悄回收（Mac 上常见），这时收不到进程退出的回调，回复一直是空白：
    /// 显示出来时问一下网页，1.5 秒内没回应就重新加载
    func checkAlive() {
        guard ready else {
            // 加载卡住了（进程在加载中途被冻结）
            if Date().timeIntervalSince(loadStarted) > 5 { reload() }
            return
        }
        guard probe == nil else { return }
        let id = UUID()
        probe = id
        webView.evaluateJavaScript("window.ardelva ? 1 : 0") { [weak self] r, err in
            guard let self, self.probe == id else { return }
            self.probe = nil
            if err != nil || (r as? NSNumber)?.intValue != 1 { self.reload() }
        }
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(1.5))
            guard let self, self.probe == id else { return }
            self.reload()
        }
    }
}

/// 只读 Markdown 的网页：滚动列表里的回复不停地出现、消失，网页留着重复使用（建一个 WKWebView 要几十毫秒）
@MainActor
enum ReaderPool {
    private static var idle: [EmbedPage] = []

    static func take() -> EmbedPage {
        if let p = idle.popLast() { return p }
        return EmbedPage(page: "reader.html")
    }

    static func give(_ p: EmbedPage) {
        p.onMessage = nil
        p.webView.removeFromSuperview()
        guard idle.count < 8 else { return }
        p.call("render", "", sticky: "render")
        p.call("files", [Any](), sticky: "files")
        idle.append(p)
    }

    /// 打开 App 时先建好一个，第一条回复不用等网页加载（更多的用到时再建）
    static func warm() {
        if idle.isEmpty { idle.append(EmbedPage(page: "reader.html")) }
    }
}

/// 量好的高度按「内容 + 宽度」记下来：滚回来时直接用，列表不跳
@MainActor
enum ReaderHeights {
    private static var cache: [String: CGFloat] = [:]
    static func key(_ text: String, _ width: CGFloat) -> String { "\(text.hashValue)|\(Int(width))" }
    static func get(_ text: String, _ width: CGFloat) -> CGFloat? { cache[key(text, width)] }
    static func set(_ text: String, _ width: CGFloat, _ h: CGFloat) {
        if cache.count > 2000 { cache.removeAll() }
        cache[key(text, width)] = h
    }
}

/// 只读的 Markdown（网页同款排版）。高度随内容；长按菜单由外面的 SwiftUI 提供（网页本身不接收触摸），
/// 点按转给网页：点到链接、代码块的「复制」「预览」「全屏」等按钮时触发它
struct WebMarkdownView: UIViewRepresentable {
    let text: String
    @Binding var height: CGFloat
    /// 对话里的文件：正文里写到的文件名（链接、图片）对应到它们
    var files: [OutputFile] = []
    /// 变了说明又下载好了一张图，要重新告诉网页哪些图能显示
    var loadedImages = 0
    /// 点了指向某个文件的链接
    var onFile: (OutputFile) -> Void = { _ in }
    var onFullscreen: (String, String) -> Void = { _, _ in }
    var onLink: (URL) -> Void = { UIApplication.shared.open($0) }
    /// 回复里的图表点了「打开表格」（/tables/<id>?view=…）
    var onNav: (String) -> Void = { _ in }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicType
    @AppStorage(ReadingFont.storageKey) private var readingFont: ReadingFont = .serif
    @AppStorage(LatinSerif.storageKey) private var latinSerif: LatinSerif = .noto

    final class Host: UIView {
        let page: EmbedPage
        var contentHeight: CGFloat = 0
        var text = ""
        var look: [String: Any] = [:]
        var lookKey = ""
        var filesKey = "[]"
        var onHeight: ((CGFloat) -> Void)?
        var lastWidth: CGFloat = 0
        /// 网页里能横着滚的几块（宽表格），网页报上来的；手指在这些地方横向拖动时转给网页
        var wide: [CGRect] = []

        private var activeObserver: NSObjectProtocol?

        init(page: EmbedPage) {
            self.page = page
            super.init(frame: .zero)
            clipsToBounds = true
            // 手机、iPad：网页不接收触摸（长按菜单是原生的，点按转给网页）。
            // Mac：网页直接接收鼠标，可以拖选文字、右键拷贝
            page.webView.isUserInteractionEnabled = Self.directInput
            addSubview(page.webView)
            // App 回到前台时看看网页还活着没有
            activeObserver = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.window != nil else { return }
                    self.page.checkAlive()
                }
            }
        }
        required init?(coder: NSCoder) { fatalError() }

        deinit {
            if let activeObserver { NotificationCenter.default.removeObserver(activeObserver) }
        }

        #if targetEnvironment(macCatalyst)
        static let directInput = true
        #else
        static let directInput = false
        #endif

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { page.checkAlive() }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            // 网页高度至少和内容一样，宽度跟着外面
            page.webView.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(bounds.height, contentHeight, 1))
            if bounds.width != lastWidth, bounds.width > 0 {
                lastWidth = bounds.width
                if let h = ReaderHeights.get(text, bounds.width), h != contentHeight { onHeight?(h) }
            }
        }
    }

    @MainActor final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var parent: WebMarkdownView
        weak var host: Host?
        private var tablesObserver: NSObjectProtocol?

        init(_ parent: WebMarkdownView) {
            self.parent = parent
            super.init()
            // 服务器上的表格变了：回复里的图重新取数
            tablesObserver = NotificationCenter.default.addObserver(forName: .tablesChanged, object: nil, queue: .main) { [weak self] n in
                let id = n.object as? String
                Task { @MainActor in self?.host?.page.call("changed", id.map { $0 as Any } ?? NSNull()) }
            }
        }

        deinit {
            if let tablesObserver { NotificationCenter.default.removeObserver(tablesObserver) }
        }

        @objc func tapped(_ g: UITapGestureRecognizer) {
            guard let host else { return }
            let p = g.location(in: host)
            host.page.evaluate("tap", Double(p.x), Double(p.y)) { _ in }
        }

        /// 宽表格横着滚：网页收不到触摸，手指的横向移动一段一段转给网页，松手时把速度也给它
        @objc func panned(_ g: UIPanGestureRecognizer) {
            guard let host else { return }
            let p = g.location(in: host)
            switch g.state {
            case .changed:
                let dx = g.translation(in: host).x
                g.setTranslation(.zero, in: host)
                if dx != 0 { host.page.evaluate("pan", Double(p.x), Double(p.y), Double(dx)) { _ in } }
            case .ended:
                host.page.evaluate("fling", Double(p.x), Double(p.y), Double(g.velocity(in: host).x)) { _ in }
            default: break
            }
        }

        /// 只接管宽表格上的横向拖动；上下滑、别处的滑动都留给外面的列表
        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            guard let pan = g as? UIPanGestureRecognizer, let host else { return true }
            let v = pan.velocity(in: host), p = pan.location(in: host)
            return abs(v.x) > abs(v.y) && host.wide.contains { $0.contains(p) }
        }

        /// 外面列表的滚动等这个手势先判断完（不是横向就立刻让出去），否则两边抢
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            g is UIPanGestureRecognizer && other is UIPanGestureRecognizer && other.view is UIScrollView
        }

        func handle(_ type: String, _ body: [String: Any]) {
            guard let host else { return }
            switch type {
            case "wide":
                let rects = body["rects"] as? [[NSNumber]] ?? []
                host.wide = rects.filter { $0.count == 4 }.map {
                    CGRect(x: $0[0].doubleValue, y: $0[1].doubleValue, width: $0[2].doubleValue, height: $0[3].doubleValue)
                }
            case "height":
                guard let n = body["height"] as? NSNumber else { return }
                let h = CGFloat(truncating: n)
                guard host.bounds.width > 0 else { return }
                ReaderHeights.set(host.text, host.bounds.width, h)
                if abs(h - host.contentHeight) > 0.5 { setHeight(h) }
            case "link":
                guard let href = body["href"] as? String, let url = URL(string: href), url.scheme != nil else { return }
                parent.onLink(url)
            case "copy":
                UIPasteboard.general.string = body["text"] as? String
            case "api":
                // 回复里的 ```view 块取数：表格的请求带上登录信息转给服务器，别的不支持
                guard let id = body["id"] as? Int else { return }
                let path = body["path"] as? String ?? "", page = host.page
                guard TablesBridge.handles(path) else {
                    page.call("apiReply", id, 404, "{\"error\":\"not found\"}")
                    return
                }
                let method = body["method"] as? String ?? "GET", text = body["body"] as? String
                Task {
                    let (status, json) = await TablesBridge.forward(method: method, path: path, body: text, base64: nil)
                    page.call("apiReply", id, status, json)
                }
            case "nav":
                if let href = body["href"] as? String { parent.onNav(href) }
            case "file":
                if let id = body["id"] as? String, let f = parent.files.first(where: { $0.id.uuidString == id }) { parent.onFile(f) }
            case "fullscreen":
                parent.onFullscreen(body["html"] as? String ?? "", body["title"] as? String ?? "")
            default: break
            }
        }

        func setHeight(_ h: CGFloat) {
            guard let host else { return }
            host.contentHeight = h
            host.setNeedsLayout()
            // 可能在 SwiftUI 更新视图的过程中调用：改状态放到下一轮
            DispatchQueue.main.async { [weak self] in
                guard let self, abs(self.parent.height - h) > 0.5 else { return }
                self.parent.height = h
            }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> Host {
        let host = Host(page: ReaderPool.take())
        context.coordinator.host = host
        host.page.onMessage = { [weak coordinator = context.coordinator] type, body in coordinator?.handle(type, body) }
        host.onHeight = { [weak coordinator = context.coordinator] h in coordinator?.setHeight(h) }
        if !Host.directInput {
            let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped(_:)))
            tap.cancelsTouchesInView = false
            host.addGestureRecognizer(tap)
            let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.panned(_:)))
            pan.delegate = context.coordinator
            pan.maximumNumberOfTouches = 1
            host.addGestureRecognizer(pan)
        }
        host.setContentHuggingPriority(.defaultLow, for: .vertical)
        host.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        return host
    }

    func updateUIView(_ host: Host, context: Context) {
        context.coordinator.parent = self
        let look = WebEmbed.look(dark: colorScheme == .dark, reading: readingFont, latin: latinSerif,
                                 size: Typography.embedSize(dynamicType))
        let lookKey = WebEmbed.js(look)
        if lookKey != host.lookKey {
            host.lookKey = lookKey
            host.page.call("look", look, sticky: "look")
        }
        // ready：图片已经下载，能在正文里显示（只有图片需要看文件在不在）
        let list: [[String: Any]] = !text.contains("](") ? [] : files.map { f in
            ["id": f.id.uuidString, "filename": f.filename,
             "ready": f.remoteKey != nil && FileImagePreview.supports(f.fileExtension) && FileManager.default.fileExists(atPath: f.url.path)]
        }
        let filesKey = WebEmbed.js(list)
        if filesKey != host.filesKey {
            host.filesKey = filesKey
            host.page.call("files", list, sticky: "files")
        }
        if text != host.text {
            host.text = text
            if host.bounds.width > 0, let h = ReaderHeights.get(text, host.bounds.width) { context.coordinator.setHeight(h) }
            host.page.call("render", text, sticky: "render")
        }
    }

    static func dismantleUIView(_ host: Host, coordinator: Coordinator) {
        host.page.onMessage = nil
        ReaderPool.give(host.page)
    }
}
