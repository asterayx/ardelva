import SwiftUI
import UIKit
import WebKit

extension NotesStore {
    func copyDocument(_ text: String, path: String) {
        UIPasteboard.general.string = text
        documentCopy = (library.session, UIPasteboard.general.changeCount, path, Self.sha256(Data(text.utf8)))
    }
}

/// 编辑器跳转：到「标题 / ^块ID」或某个位置（UTF-16 偏移）
struct NoteJump: Equatable {
    /// cursor：把光标放到这里并开始编辑（新建自模板时 {{cursor}} 的位置）
    /// apply：助理写回的改动接受后，整篇换成新内容（只替换变了的部分，可以撤销，选中改过的地方）
    /// insert：在光标处插入文字（插入的图片等）
    enum Target: Equatable { case sub(String), offset(Int), cursor(Int), apply(String), insert(String), noteEdit(String, NSRange, String, UUID) }
    var target: Target
    var n: Int
}

/// 笔记编辑器：网页端同一个 CodeMirror 6 实时预览编辑器（App 内置网页 editor.html，见 Design/Markdown/WebEmbed.swift）。
/// 排版、列表、表格、嵌入、补全和网页完全一样；笔记的读写、附件、查询块由这里用本机的笔记库回答（网页里的 /api/… 请求转到 App）。
/// 编辑器停止输入 0.8 秒后自动保存：写进文件，同时更新 text（助理、属性等原生功能读它）。
/// 原生这边改了内容（属性、历史版本、模板、同步）时让 reloadToken 加一：编辑器换成新内容（可以撤销）
struct WebNoteEditor: UIViewRepresentable {
    @Binding var text: String
    let path: String
    let notes: NotesStore
    var onOpenLink: (String) -> Void
    var onPickImage: () -> Void
    var reloadToken: Int
    var jump: NoteJump? = nil
    /// 查询块（tasks / calendar / pages）的结果，Markdown；nil 表示照原样显示代码
    var queryContent: (String, String) -> String? = { _, _ in nil }
    var onOpenWeb: (String, String) -> Void = { _, _ in }
    var onTag: (String) -> Void = { _ in }
    var onSelection: (NSRange) -> Void = { _ in }
    var onAI: (NSRange, String?, String) -> Void = { _, _, _ in }
    var onEdit: (UUID, Bool) -> Void = { _, _ in }
    /// 手帐里一条的「转成页面 / 并入… / 写成博客」：(哪一种, 这一条的文字)；助理面板先让你挑素材
    var onJot: ((String, String) -> Void)? = nil
    /// 编辑器自己把这篇写进了文件（原生这边不用再存一遍）
    var onSaved: (String) -> Void = { _ in }
    /// 嵌入的表格（```view 块）里点「打开表格」、关联的行或笔记：/tables/<id>… 或 /notes/<服务器上的 id>
    var onNav: (String) -> Void = { _ in }
    var readOnly = false
    var actions: Actions?

    /// 取当前编辑器最后一次输入，不能依赖 0.8 秒自动保存的快照。
    @MainActor final class Actions {
        weak var editor: Coordinator?
    }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicType
    @AppStorage(ReadingFont.storageKey) private var readingFont: ReadingFont = .serif
    @AppStorage(LatinSerif.storageKey) private var latinSerif: LatinSerif = .noto

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let c = context.coordinator
        EmbedSchemeHandler.shared.fileResolver = EmbedSchemeHandler.resolver(notes)
        c.page.onMessage = { [weak c] type, body in c?.handle(type, body) }
        // 池里拿出的备用网页可能在后台被系统冻结或回收：显示时检查存活，无回应自动重载
        c.page.checkAlive()
        #if targetEnvironment(macCatalyst)
        // Mac 没有屏幕键盘，键盘上方那一排出不来：编辑栏（含听写）由网页画在顶上
        c.page.call("bar", true, sticky: "bar")
        #else
        c.page.setInputAccessory(c.makeAccessory())
        #endif
        (c.page.webView as? EmbedWebView)?.editMenu = { [weak c] b in c?.buildEditMenu(b) }
        // 阅读模式连续双击选中后弹出的「拷贝」菜单
        let menu = UIEditMenuInteraction(delegate: c)
        c.page.webView.addInteraction(menu)
        c.editMenu = menu
        return c.page.webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let c = context.coordinator
        c.parent = self
        actions?.editor = c
        let look = WebEmbed.look(dark: colorScheme == .dark, reading: readingFont, latin: latinSerif,
                                 size: Typography.embedSize(dynamicType))
        let lookKey = WebEmbed.js(look)
        if lookKey != c.lookKey {
            c.lookKey = lookKey
            c.page.call("look", look, sticky: "look")
        }
        var hasher = Hasher()
        hasher.combine(notes.structureGeneration)
        hasher.combine(notes.aliasVersion)
        let sig = hasher.finalize()
        if c.opened != path {
            // 打开（或换了一篇）
            let first = c.opened == nil
            c.opened = path
            c.editSession = notes.library.session
            c.baselines.removeAll()
            c.remember(path, text: text, rev: c.rev + 1)
            c.rev += 1
            c.webText = text
            c.lastReload = reloadToken
            c.lastReadOnly = readOnly
            c.notesSig = sig
            c.lastJump = jump?.n
            // 第一次打开先藏起来，排好版（网页发来 loaded）再淡入；之后换篇时网页在后台排好新的一篇再换下旧的，不用藏
            if first { c.hideUntilLoaded() }
            let list = c.metas()
            var o: [String: Any] = ["note": c.meta(path), "notes": list, "readOnly": readOnly]
            if let j = jump, case .sub(let sub) = j.target { o["jump"] = sub }
            c.page.call("open", o, sticky: "open")
            c.page.call("notes", list, sticky: "notes")
            if let j = jump { if case .sub = j.target {} else { c.perform(j.target) } }
            return
        }
        if sig != c.notesSig {
            c.notesSig = sig
            c.page.call("notes", c.metas(), sticky: "notes")
        }
        if reloadToken != c.lastReload {
            c.lastReload = reloadToken
            if text != c.webText {
                // 网页编辑器里可能还有没存下来的输入（800 ms 后才存）：把 旧→新 的修改套到它当前的内容上，不整篇替换
                let end = Coordinator.changedEnd(old: c.webText, new: text)
                let base = c.webText
                c.webText = text
                c.rev += 1
                c.remember(path, text: text, rev: c.rev)
                c.page.call("cmd", "rebase", base, text, end, c.rev)
            }
        }
        if readOnly != c.lastReadOnly {
            c.lastReadOnly = readOnly
            c.page.call("readOnly", readOnly)
        }
        if let j = jump, j.n != c.lastJump {
            c.lastJump = j.n
            c.perform(j.target)
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        // 先清掉 sticky 里的 open/notes，防止等待 saveNow 期间网页重载重放旧笔记
        coordinator.page.clearSticky("open", "notes")
        // 等网页存完再放回池里给下一篇用
        coordinator.leave { [coordinator] in
            coordinator.page.onMessage = nil
            coordinator.page.setInputAccessory(nil)
            (coordinator.page.webView as? EmbedWebView)?.editMenu = nil
            if let m = coordinator.editMenu { coordinator.page.webView.removeInteraction(m) }
            coordinator.page.webView.alpha = 1
            EditorPool.give(coordinator.page)
        }
    }

    @MainActor final class Coordinator: NSObject, UIEditMenuInteractionDelegate {
        var parent: WebNoteEditor

        /// 离开这篇（切到别的页面、推进下一页、关掉）：停掉听写（还没插进去的不要了），把还没保存的修改马上存下来。
        /// 手机上切换底部图标时编辑器留着不拆，网页自己的 0.8 秒自动保存在看不见时可能被系统暂停，不能等它
        func leave(done: @escaping () -> Void = {}) {
            dictation.stop()
            page.call("dictationCancel")
            page.callAsync("return await window.ardelva.saveNow()", done: done)
        }
        /// 从池里拿一个已经加载好的编辑器网页：换一篇笔记时不用等网页加载（几百毫秒的空白、文字再跳出来）
        let page = EditorPool.take()
        /// 听写的实时识别连接（App 转发）
        let dictation = EmbedDictation()
        var opened: String?
        var lookKey = ""
        var notesSig = 0
        var lastReload = 0
        var lastReadOnly = false
        var lastJump: Int?
        /// 正在编辑的这篇的版本号（编辑器保存一次加一）
        var rev = 0
        /// 编辑器最后一次存下来的内容（和 text 不一样说明是原生这边改的）
        var webText = ""
        var editSession: UUID?
        struct Baseline {
            let revision: Int
            let text: String
            let inode: UInt64?
        }
        var baselines: [String: Baseline] = [:]

        func inode(_ path: String) -> UInt64? {
            let attrs = try? FileManager.default.attributesOfItem(atPath: parent.notes.url(path).path)
            return (attrs?[.systemFileNumber] as? NSNumber)?.uint64Value
        }

        func remember(_ path: String, text: String, rev: Int) {
            baselines[path] = Baseline(revision: rev, text: text, inode: inode(path))
        }
        var selection = NSRange(location: 0, length: 0)
        /// 页面上看得到选中的文字（右键菜单的格式项看它：编辑器记的选区有时没跟上）
        var domSelected = false
        weak var editMenu: UIEditMenuInteraction?
        /// hideUntilLoaded 的序号：显示过了、或又换了一篇时，之前的兜底计时作废
        var shownToken = 0
        /// 阅读模式里双击选中的文字和范围
        var picked: (text: String, range: NSRange)?

        private var tablesObserver: NSObjectProtocol?
        private var activeObserver: NSObjectProtocol?

        init(_ parent: WebNoteEditor) {
            self.parent = parent
            super.init()
            // 服务器上的表格变了：嵌入的表格重新取
            tablesObserver = NotificationCenter.default.addObserver(forName: .tablesChanged, object: nil, queue: .main) { [weak self] n in
                let id = n.object as? String
                Task { @MainActor in self?.page.call("tablesChanged", id.map { $0 as Any } ?? NSNull()) }
            }
            // App 回到前台时看看编辑器网页进程是否被系统冻结或回收
            activeObserver = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.page.webView.window != nil else { return }
                    self.page.checkAlive()
                }
            }
        }

        deinit {
            if let tablesObserver { NotificationCenter.default.removeObserver(tablesObserver) }
            if let activeObserver { NotificationCenter.default.removeObserver(activeObserver) }
        }

        // MARK: 笔记清单（网页里的 NoteMeta）

        func meta(_ path: String) -> [String: Any] {
            let it = parent.notes.items.first { $0.path == path }
            return meta(path: path, item: it)
        }

        func meta(path: String, item: NotesStore.Item?) -> [String: Any] {
            let md = item.map { !$0.isDir && $0.isMarkdown } ?? NotePaths.isMarkdown(path)
            let kind = item?.isDir == true ? "dir" : md ? "md" : "file"
            let mtime = item?.modified ?? Date()
            var m: [String: Any] = [
                "id": path, "path": path, "kind": kind,
                "rev": path == parent.path ? rev : max(1, Int(mtime.timeIntervalSince1970)),
                "seq": 1, "hash": "", "size": item?.size ?? 0, "mtime": Int(mtime.timeIntervalSince1970 * 1000),
                "deleted": false, "title": md ? NotePaths.baseName(path) : NotePaths.fileName(path), "tags": [String](),
            ]
            if md, let item {
                // 只用缓存：没读过的在后台读，读完（aliasVersion 变了）再把清单交给网页一次
                if let a = parent.notes.cachedAliases(item), !a.isEmpty { m["aliases"] = a }
            }
            return m
        }

        func metas() -> [[String: Any]] {
            var list = parent.notes.items.map { meta(path: $0.path, item: $0) }
            if !parent.notes.items.contains(where: { $0.path == parent.path }) { list.append(meta(path: parent.path, item: nil)) }
            return list
        }

        // MARK: 网页发来的消息

        func hideUntilLoaded() {
            PerfMarks.mark("note.load")
            let web = page.webView
            web.alpha = 0
            let n = (shownToken &+ 1)
            shownToken = n
            // 万一网页没发 loaded（读不到笔记等），过一会儿也要显示出来
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                guard let self, self.shownToken == n else { return }
                self.reveal()
            }
        }

        func reveal() {
            shownToken &+= 1
            let web = page.webView
            guard web.alpha < 1 else { return }
            PerfMarks.mark("note.shown")
            UIView.animate(withDuration: 0.12) { web.alpha = 1 }
        }

        func handle(_ type: String, _ body: [String: Any]) {
            switch type {
            case "loaded":
                PerfMarks.mark("note.loaded")
                reveal()
                loadTools()
            case "pickImage":
                parent.onPickImage()
            case "api":
                guard let id = body["id"] as? Int else { return }
                let path = body["path"] as? String ?? ""
                if dictation.forwardSpeech(body, page: page) { return }
                if TablesBridge.handles(path) {
                    // 嵌入的表格：转给服务器（表格只在服务器上）
                    let method = body["method"] as? String ?? "GET", text = body["body"] as? String
                    Task { [page] in
                        let (status, json) = await TablesBridge.forward(method: method, path: path, body: text, base64: nil)
                        page.call("apiReply", id, status, json)
                    }
                    return
                }
                let (status, json) = api(method: body["method"] as? String ?? "GET", path: body["path"] as? String ?? "",
                                         body: body["body"] as? String, base64: body["base64"] as? String)
                page.call("apiReply", id, status, json)
            case "selection":
                let from = body["from"] as? Int ?? 0, to = body["to"] as? Int ?? 0
                selection = NSRange(location: min(from, to), length: abs(to - from))
                parent.onSelection(selection)
            case "ai":
                let from = body["from"] as? Int ?? 0, to = body["to"] as? Int ?? 0
                ask(NSRange(location: min(from, to), length: abs(to - from)), body["instruction"] as? String)
            case "agent":
                // 页面里的按钮（随手记「转成页面」等）：交给助理，带上那段文字
                let sel = body["selection"] as? String ?? ""
                if let kind = body["jot"] as? String, !sel.isEmpty, let onJot = parent.onJot {
                    onJot(kind, sel)
                    return
                }
                let r = sel.isEmpty ? selection : (parent.text as NSString).range(of: sel)
                ask(r.location == NSNotFound ? selection : r, body["prompt"] as? String)
            case "open":
                if let t = body["target"] as? String { parent.onOpenLink(t) }
            case "nav":
                if let h = body["href"] as? String { parent.onNav(h) }
            case "link":
                guard let href = body["href"] as? String, !href.isEmpty else { return }
                if let u = URL(string: href), let s = u.scheme?.lowercased(), ["http", "https", "mailto", "tel"].contains(s) {
                    UIApplication.shared.open(u)
                } else {
                    parent.onOpenLink(href.removingPercentEncoding ?? href)
                }
            case "tag":
                if let t = body["tag"] as? String { parent.onTag(t) }
            case "fullscreen":
                parent.onOpenWeb(body["html"] as? String ?? "", body["title"] as? String ?? "")
            case "copyDocument":
                if let text = body["text"] as? String, editSession == parent.notes.library.session {
                    parent.notes.copyDocument(text, path: parent.path)
                }
            case "copy":
                UIPasteboard.general.string = body["text"] as? String
            case "domSelected":
                domSelected = body["on"] as? Bool == true
            case "dictating":
                setDictating(body["on"] as? Bool == true, busy: body["busy"] as? Bool == true)
            case "selected":
                // 连续双击扩选：在选区上方弹出原生菜单（编辑时第一次双击是系统自己选词，它会弹自己的菜单）
                if body["readOnly"] as? Bool == false, (body["level"] as? Int ?? 0) == 0 { return }
                let text = body["text"] as? String ?? ""
                let from = body["from"] as? Int ?? 0, to = body["to"] as? Int ?? 0
                guard !text.isEmpty, let menu = editMenu else { return }
                picked = (text, NSRange(location: from, length: max(0, to - from)))
                parent.onSelection(picked!.range)
                let top = CGFloat(truncating: body["top"] as? NSNumber ?? 0)
                let x = CGFloat(truncating: body["x"] as? NSNumber ?? 0)
                // 网页里的坐标从可见区域顶上算起（导航栏下面）
                let y = top + page.webView.scrollView.adjustedContentInset.top
                menu.dismissMenu()
                menu.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: CGPoint(x: x, y: y)))
            default:
                _ = dictation.handle(type, body, page: page)
            }
        }

        // MARK: 网页里的 /api/… 请求，用本机笔记库回答

        private func json(_ v: Any) -> String {
            guard let d = try? JSONSerialization.data(withJSONObject: v, options: [.fragmentsAllowed]) else { return "{}" }
            return String(decoding: d, as: UTF8.self)
        }

        private func api(method: String, path raw: String, body: String?, base64: String?) -> (Int, String) {
            let comps = URLComponents(string: "x://h" + raw)
            let route = comps?.path ?? raw
            let params = WebEmbed.query(comps?.percentEncodedQuery)
            let q: (String) -> String? = { params[$0] }
            let input = body.flatMap { $0.data(using: .utf8) }.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any] ?? [:]
            let notes = parent.notes
            switch (method, route) {
            case ("GET", "/notes"):
                return (200, json(["seq": 1, "changes": metas()]))
            case ("GET", "/notes/file"):
                guard let id = q("id").flatMap(NotePaths.normalize) else { return (400, json(["error": "bad id"])) }
                if id == parent.path { return (200, json(["note": meta(id), "content": webText])) }
                guard notes.exists(id) else { return (404, json(["error": String(localized: "笔记不存在")])) }
                let text = notes.read(id), info = meta(id)
                remember(id, text: text, rev: info["rev"] as? Int ?? 0)
                return (200, json(["note": info, "content": text]))
            case ("PUT", "/notes/file"):
                let content = input["content"] as? String ?? ""
                guard let id = (input["id"] as? String ?? input["path"] as? String).flatMap(NotePaths.normalize) else { return (400, json(["error": "bad id"])) }
                guard editSession == notes.library.session else { return (409, json(["error": String(localized: "登录身份已更新")])) }
                NoteSync.fileLock.lock()
                defer { NoteSync.fileLock.unlock() }
                do {
                    let expected = input["baseRev"] as? Int
                    let current = inode(id)
                    let valid: Bool
                    if let base = baselines[id] {
                        valid = base.revision == expected && current != nil && base.inode == current
                            && (try? Data(contentsOf: notes.url(id))) == Data(base.text.utf8)
                    } else {
                        valid = input["id"] == nil && expected == 0 && current == nil
                    }
                    guard valid else {
                        try notes.recoverEdit(id, content: content)
                        return (409, json(["error": String(localized: "文件已变化，本机修改已另存为恢复稿")]))
                    }
                    if id == parent.path {
                        // 编辑器存了：写文件，更新原生这边的内容
                        try notes.write(id, content)
                        rev += 1
                        webText = content
                        parent.onSaved(content)
                        if parent.text != content { parent.text = content }
                    } else {
                        try notes.write(id, content)
                    }
                    let info = meta(id)
                    remember(id, text: content, rev: info["rev"] as? Int ?? 0)
                    return (200, json(["note": info]))
                } catch {
                    return (500, json(["error": String(localized: "保存失败：\(error.localizedDescription)")]))
                }
            case ("POST", "/notes/copy-source"):
                guard let info = notes.documentCopy, info.session == notes.library.session,
                      info.change == UIPasteboard.general.changeCount,
                      let text = input["text"] as? String, NotesStore.sha256(Data(text.utf8)) == info.hash,
                      notes.exists(info.path), info.path != parent.path else { return (200, "{}") }
                return (200, json(["id": info.path, "owners": notes.attachmentOwners(info.path)]))
            case ("POST", "/notes/attach"):
                guard editSession == notes.library.session, q("document") == parent.path else { return (409, json(["error": "文件已变化"])) }
                guard let b = base64, let data = Data(base64Encoded: b) else { return (400, json(["error": "no file"])) }
                do {
                    let name = try notes.saveAttachment(data, preferredName: q("filename") ?? "image.png", document: parent.path)
                    return (200, json(["name": name]))
                } catch {
                    return (500, json(["error": error.localizedDescription]))
                }
            case ("POST", "/embed/query"):
                let lang = input["lang"] as? String ?? ""
                let source = input["source"] as? String ?? ""
                let md: Any = parent.queryContent(lang, source) ?? NSNull()
                return (200, json(["markdown": md]))
            case ("GET", "/notes/tasks"):
                return (200, json(["today": NoteTodo.today(), "tasks": [Any]()]))
            case ("GET", "/notes/suggestions"):
                return (200, json(["counts": [String: Any](), "newPages": [Any]()]))
            case ("GET", _) where route.hasSuffix("/suggestions"):
                // 页面修改建议在原生的提示条里显示
                return (200, json(["suggestions": [Any]()]))
            default:
                return (404, json(["error": "not found"]))
            }
        }

        func editMenuInteraction(_ interaction: UIEditMenuInteraction, menuFor configuration: UIEditMenuConfiguration, suggestedActions: [UIMenuElement]) -> UIMenu? {
            guard let p = picked else { return nil }
            return UIMenu(children: [
                UIAction(title: String(localized: "拷贝"), image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
                    guard let self else { return }
                    if NSMaxRange(p.range) == (self.webText as NSString).length,
                       p.range.location <= NotePaths.bodyStart(self.webText) {
                        self.parent.notes.copyDocument(p.text, path: self.parent.path)
                    } else {
                        UIPasteboard.general.string = p.text
                    }
                },
                UIAction(title: String(localized: "问助理"), image: UIImage(systemName: "sparkles")) { [weak self] _ in self?.ask(p.range, nil) },
            ])
        }

        // MARK: 原生这边的命令

        // 自动保存有延迟，选区必须对应编辑器此刻的正文。
        func ask(_ range: NSRange, _ prompt: String?) {
            let path = parent.path
            page.evaluate("cmd", "text") { [weak self] result in
                guard let self, parent.path == path, let doc = result as? String else { return }
                parent.onAI(range, prompt, doc)
            }
        }

        func perform(_ target: NoteJump.Target) {
            switch target {
            case .sub(let sub): page.call("jump", sub)
            case .offset(let o): page.call("cmd", "jumpTo", o)
            case .cursor(let o): page.call("cmd", "cursor", max(o, NotePaths.bodyStart(parent.text)))
            case .noteEdit(let original, let range, let insert, let id):
                let path = parent.path
                let edit: [String: Any] = ["path": path, "original": original, "from": range.location,
                                           "to": range.upperBound, "insert": insert]
                page.evaluate("cmd", "noteEdit", edit) { [weak self] result in
                    guard let self, parent.path == path else { return }
                    parent.onEdit(id, (result as? Bool) == true)
                }
            case .apply(let new): page.call("cmd", "replaceAll", new, Self.changedEnd(old: webText, new: new))
            case .insert(let s): page.call("cmd", "insert", s)
            }
        }

        /// 新内容里改过的地方的末尾（换内容后光标放这里）
        static func changedEnd(old: String, new: String) -> Int {
            let a = Array(old.utf16), b = Array(new.utf16)
            var p = 0
            while p < a.count, p < b.count, a[p] == b[p] { p += 1 }
            var s = 0
            while s < a.count - p, s < b.count - p, a[a.count - 1 - s] == b[b.count - 1 - s] { s += 1 }
            return b.count - s
        }

        // MARK: 键盘上方的工具栏、选中文字的菜单

        /// 网页给的按钮清单（server/web/ui/notes/tools.ts，和网页的编辑栏、选中格式条同一份）。各个编辑器网页都一样，要一次就够
        struct ToolSpec {
            struct Tool { var id: String; var label: String; var sf: String; var group: String; var menu: [String]? }
            struct Mark { var id: String; var label: String; var sf: String }
            var bar: [Tool]
            var selection: [Mark]

            init?(_ v: Any?) {
                guard let d = v as? [String: Any], let bar = d["bar"] as? [[String: Any]], let sel = d["selection"] as? [[String: Any]] else { return nil }
                self.bar = bar.compactMap { t in
                    guard let id = t["id"] as? String else { return nil }
                    return Tool(id: id, label: t["label"] as? String ?? id, sf: t["sf"] as? String ?? "circle",
                                group: t["group"] as? String ?? "main", menu: t["menu"] as? [String])
                }
                self.selection = sel.compactMap { t in
                    guard let id = t["id"] as? String else { return nil }
                    return Mark(id: id, label: t["label"] as? String ?? id, sf: t["sf"] as? String ?? "circle")
                }
            }
        }
        static var toolSpec: ToolSpec?

        /// 听写按钮：听写时换成红色的停止；点了停止、还在识别整理时是灰色的麦克风，不能点
        private weak var dictateButton: UIButton?
        var isDictating: Bool { dictating || dictateBusy }

        func flushEdits() async throws -> Bool {
            let saved = try await page.webView.callAsyncJavaScript("return await window.ardelva.saveNow()", contentWorld: .page)
            return saved as? Bool == true
        }

        private var dictating = false
        private var dictateBusy = false

        func setDictating(_ on: Bool, busy: Bool = false) {
            dictating = on
            dictateBusy = busy
            guard let b = dictateButton else { return }
            b.setImage(UIImage(systemName: on ? "stop.circle.fill" : "mic"), for: .normal)
            b.tintColor = on ? .systemRed : busy ? UIColor(Theme.tertiaryInk) : UIColor(Theme.ink)
            b.isEnabled = !busy
            b.accessibilityLabel = on ? String(localized: "结束听写") : busy ? String(localized: "正在识别和整理…") : String(localized: "听写")
        }

        /// 工具栏里放网页按钮的两组（左边可以左右滑，右边固定：撤销 / 重做、助理、听写）
        private weak var mainTools: UIStackView?
        private weak var histTools: UIStackView?

        func makeAccessory() -> UIView {
            let bar = UIInputView(frame: CGRect(x: 0, y: 0, width: 320, height: 44), inputViewStyle: .keyboard)
            bar.allowsSelfSizing = true
            let tools = UIStackView()
            tools.axis = .horizontal
            tools.spacing = 6
            let toolScroll = UIScrollView()
            toolScroll.showsHorizontalScrollIndicator = false
            toolScroll.addSubview(tools)
            tools.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                tools.leadingAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.leadingAnchor, constant: 6),
                tools.trailingAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.trailingAnchor, constant: -6),
                tools.topAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.topAnchor),
                tools.bottomAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.bottomAnchor),
                tools.heightAnchor.constraint(equalTo: toolScroll.frameLayoutGuide.heightAnchor),
            ])
            let hist = UIStackView()
            hist.axis = .horizontal
            hist.spacing = 6
            // 右边固定：撤销 / 重做（一个按钮，点了选）、助理、听写、收起键盘
            // （iPhone 的键盘没有收起键，编辑器在网页里自己滚动，往下拖也收不了）
            let row = UIStackView(arrangedSubviews: [toolScroll, hist])
            row.axis = .horizontal
            row.spacing = 4
            row.translatesAutoresizingMaskIntoConstraints = false
            bar.addSubview(row)
            NSLayoutConstraint.activate([
                row.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
                row.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -6),
                row.topAnchor.constraint(equalTo: bar.topAnchor),
                row.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
                row.heightAnchor.constraint(equalToConstant: 44),
            ])
            mainTools = tools
            histTools = hist
            if let spec = Self.toolSpec { fillTools(spec) }
            return bar
        }

        private static func button(_ icon: String, _ label: String, menu: UIMenu? = nil, _ run: (() -> Void)? = nil) -> UIButton {
            let b: UIButton
            if let menu {
                b = UIButton(type: .system)
                b.setImage(UIImage(systemName: icon), for: .normal)
                b.menu = menu
                b.showsMenuAsPrimaryAction = true
            } else {
                b = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: icon)) { _ in run?() })
            }
            b.accessibilityLabel = label
            b.tintColor = UIColor(Theme.ink)
            // 38 宽、间隔 6：左边一组去掉了附件，按钮之间松一些；右边固定四个（撤销、助理、听写、收起键盘），左边露出 5 个，其余左右滑
            b.widthAnchor.constraint(equalToConstant: 38).isActive = true
            return b
        }

        /// 网页打开了一篇（loaded）：还没有按钮清单就向网页要
        func loadTools() {
            if let spec = Self.toolSpec {
                if mainTools?.arrangedSubviews.isEmpty == true { fillTools(spec) }
                return
            }
            page.evaluate("tools") { [weak self] v in
                guard let spec = ToolSpec(v) else { return }
                Self.toolSpec = spec
                self?.fillTools(spec)
            }
        }

        private func fillTools(_ spec: ToolSpec) {
            guard let mainTools, let histTools else { return }
            for v in mainTools.arrangedSubviews + histTools.arrangedSubviews { v.removeFromSuperview() }
            // 撤销、重做合成一个按钮，点了弹出两项
            let history = spec.bar.filter { $0.id == "undo" || $0.id == "redo" }
            if !history.isEmpty {
                let menu = UIMenu(children: history.map { t in
                    UIAction(title: t.label, image: UIImage(systemName: t.sf)) { [weak self] _ in self?.page.call("tool", t.id) }
                })
                let b = Self.button(history[0].sf, history.map(\.label).joined(separator: " / "), menu: menu)
                b.preferredMenuElementOrder = .fixed
                histTools.addArrangedSubview(b)
            }
            var dictate: UIButton?
            // 附件不放在键盘上方（清单是和网页编辑栏共用的，网页上还有）：这一行在手机上太挤，插入图片用页面右上角菜单里的「插入图片」（也可以直接粘贴）
            for t in spec.bar where t.id != "undo" && t.id != "redo" && t.id != "attach" {
                let b: UIButton
                if let items = t.menu {
                    // 标题：正文 / 一到三级，点了弹出菜单
                    let menu = UIMenu(children: items.enumerated().map { i, label in
                        UIAction(title: label) { [weak self] _ in self?.page.call("tool", t.id, i) }
                    })
                    b = Self.button(t.sf, t.label, menu: menu)
                } else if t.id == "ai" {
                    b = Self.button(t.sf, t.label) { [weak self] in
                        guard let self else { return }
                        self.ask(self.selection, nil)
                    }
                    b.tintColor = .tintColor
                } else {
                    b = Self.button(t.sf, t.label) { [weak self] in self?.page.call("tool", t.id) }
                    if t.id == "dictate" { dictateButton = b; setDictating(dictating, busy: dictateBusy); dictate = b; continue }
                }
                (t.group == "hist" ? histTools : mainTools).addArrangedSubview(b)
            }
            // 听写、收起键盘固定在最右边
            if let dictate { histTools.addArrangedSubview(dictate) }
            histTools.addArrangedSubview(Self.button("keyboard.chevron.compact.down", String(localized: "收起键盘")) { [weak self] in
                guard let web = self?.page.webView else { return }
                web.evaluateJavaScript("document.activeElement && document.activeElement.blur()")
                web.endEditing(true)
            })
        }

        /// 编辑时选中文字后系统弹出的菜单（拷贝、粘贴那一排）：后面接上和网页选中格式条一样的几项
        func buildEditMenu(_ builder: UIMenuBuilder) {
            guard builder.system == .context else { return }
            // 系统给网页编辑区的「BIU」格式菜单改的是网页的样式，不是 Markdown：去掉
            builder.remove(menu: .textStyle)
            builder.remove(menu: .format)
            #if targetEnvironment(macCatalyst)
            // Mac 的右键菜单只留剪切 / 拷贝 / 粘贴和我们的格式项：拼写和语法、替换、朗读、自动填充、从 iPhone 插入（连续互通相机）等都去掉
            let keep: Set<UIMenu.Identifier> = [.standardEdit]
            if let root = builder.menu(for: .root) {
                builder.replace(menu: .root, with: root.replacingChildren(root.children.filter { el in
                    guard let m = el as? UIMenu else { return false }
                    return keep.contains(m.identifier)
                }))
            }
            #endif
            guard !parent.readOnly, selection.length > 0, domSelected, let spec = Self.toolSpec else { return }
            let actions = spec.selection.map { m in
                UIAction(title: m.label, image: UIImage(systemName: m.sf)) { [weak self] _ in
                    guard let self else { return }
                    if m.id == "ai" { self.ask(self.selection, nil) } else { self.page.call("selTool", m.id) }
                }
            }
            builder.insertSibling(UIMenu(options: .displayInline, children: actions), afterMenu: .standardEdit)
        }
    }
}

/// 笔记编辑器的网页池：打开 App 时先建好一个；拿走一个就马上再备一个，用完（存好）放回来。
/// 网页端也是同一个编辑器换着打开不同的笔记（window.ardelva.open），所以用过的可以直接再用
@MainActor
enum EditorPool {
    private static var idle: [EmbedPage] = []

    static func take() -> EmbedPage {
        let p = idle.popLast() ?? EmbedPage(page: "editor.html", scrolls: true)
        started = true
        // 备用的等这一个加载好、排完版以后再建：同时加载两个会互相抢，正在打开的这篇反而慢，还多挡主线程一次
        Task { @MainActor in
            for _ in 0..<40 where !p.ready { try? await Task.sleep(for: .milliseconds(250)) }
            try? await Task.sleep(for: .seconds(1))
            warm()
        }
        return p
    }
    /// 这次启动已经建过编辑器（预建的、或打开笔记时建的）
    private(set) static var started = false

    static func give(_ p: EmbedPage) {
        p.onMessage = nil
        p.clearSticky("open", "notes")
        p.call("close")
        p.webView.removeFromSuperview()
        p.webView.scrollView.setContentOffset(.zero, animated: false)
        guard idle.count < 2 else { return }
        idle.append(p)
    }

    static func warm() {
        started = true
        if idle.isEmpty { idle.append(EmbedPage(page: "editor.html", scrolls: true)) }
    }

    /// 预建的编辑器网页加载好了吗（已经被拿去用了也算好了）
    static var warmReady: Bool { idle.first?.ready ?? true }
}
