import Foundation
import SwiftUI

// 页面查询、子页面里和笔记库、界面有关的部分（规则在 NotePages.swift，那个文件只用 Foundation，Linux 上也编译、测试）

extension NotesStore {
    /// 页面查询用的索引：全部 Markdown 笔记的类型、属性、链接、日期、开头一段
    /// 每篇按修改时间、大小缓存（取自扫描笔记库时的 Item，写文件、同步后都会重新扫描）：没改过的不再读文件、解析，也不再逐个查文件属性
    func pageIndex(_ s: NoteTemplates.Settings) -> [NotePages.Entry] {
        var seen = Set<String>()
        let out = items.filter(\.isMarkdown).map { it -> NotePages.Entry in
            seen.insert(it.path)
            let stamp = PageStamp(mtime: it.modified, size: Int64(it.size), dailyFolder: s.dailyFolder)
            if let hit = pageCache[it.path], hit.stamp == stamp { return hit.entry }
            let e = pageEntry(it, read(it.path), s)
            pageCache[it.path] = (stamp, e)
            return e
        }
        if pageCache.count > seen.count { pageCache = pageCache.filter { seen.contains($0.key) } }
        return out
    }

    /// 缓存里没有或已过期的页面在后台读好、解析好（第一次打开笔记要把全库读一遍，放在主线程上会卡几秒）。
    /// 之后 pageIndex 全部命中缓存，不再读文件
    func warmPageIndex(_ s: NoteTemplates.Settings) async {
        let todo = items.filter(\.isMarkdown).compactMap { it -> (Item, PageStamp)? in
            let stamp = PageStamp(mtime: it.modified, size: Int64(it.size), dailyFolder: s.dailyFolder)
            return pageCache[it.path]?.stamp == stamp ? nil : (it, stamp)
        }
        guard !todo.isEmpty else { return }
        let root = self.root, session = library.session
        let built = await Task.detached(priority: .userInitiated) {
            todo.map { it, stamp in
                (stamp, Self.pageEntry(it, (try? String(contentsOf: root.appendingPathComponent(it.path), encoding: .utf8)) ?? "", s, root: root))
            }
        }.value
        guard session == library.session else { return }
        for (stamp, e) in built { pageCache[e.path] = (stamp, e) }
    }

    struct PageStamp: Equatable { var mtime: Date; var size: Int64; var dailyFolder: String }

    func pageEntry(_ it: Item, _ content: String, _ s: NoteTemplates.Settings) -> NotePages.Entry {
        Self.pageEntry(it, content, s, root: root)
    }

    nonisolated static func pageEntry(_ it: Item, _ content: String, _ s: NoteTemplates.Settings, root: URL) -> NotePages.Entry {
        let props = NotePages.props(content)
        let pd = ["date", "日期", "start"].compactMap { k -> String? in
            if case .s(let v)? = props[k], v.range(of: "^\\d{4}-\\d{2}-\\d{2}", options: .regularExpression) != nil { return String(v.prefix(10)) }
            return nil
        }.first
        let created = (try? FileManager.default.attributesOfItem(atPath: root.appendingPathComponent(it.path).path)[.creationDate] as? Date) ?? it.modified
        let c = Calendar.current.dateComponents([.year, .month, .day], from: created)
        var type = ""
        if case .s(let t)? = props["type"] { type = NotePageType.canonicalType(t) }
        if type.isEmpty { type = Self.defaultType(it.path, s) }
        return NotePages.Entry(
            path: it.path, title: NotePaths.title(content, path: it.path), type: type, props: props,
            tags: NotePaths.tags(content),
            links: Array(Set(NotePaths.parseLinks(content).map { NotePaths.linkKey($0.target) }.filter { !$0.isEmpty })),
            date: pd ?? String(format: "%04d-%02d-%02d", c.year ?? 2000, c.month ?? 1, c.day ?? 1),
            mtime: it.modified, created: created, excerpt: NotePages.excerpt(content))
    }

    /// 没写 type 的页面：日记文件夹里（不含子文件夹）的是「手帐」
    nonisolated static func defaultType(_ path: String, _ s: NoteTemplates.Settings) -> String {
        let df = NotePaths.key(s.dailyFolder)
        guard !df.isEmpty else { return "" }
        let pk = NotePaths.key(path)
        return pk.hasPrefix(df + "/") && !pk.dropFirst(df.count + 1).contains("/") ? "手帐" : ""
    }

    /// 这篇的上级页面（路径）；没有或找不到为 nil
    func parentPath(of path: String) -> String? {
        guard let t = NotePages.parentTarget(NotePages.props(read(path))) else { return nil }
        return NotePaths.resolve(t, in: markdownPaths, from: path)
    }

    /// 顺着「上级」往上的页面（最上面的在前；防循环，最多 8 层）
    func ancestors(of path: String) -> [String] {
        var out: [String] = []
        var cur = path
        while out.count < 8, let p = parentPath(of: cur), p != path, !out.contains(p) {
            out.insert(p, at: 0)
            cur = p
        }
        return out
    }

    /// 上级是这篇的页面
    func childPages(of path: String, _ s: NoteTemplates.Settings) -> [NotePages.Entry] {
        let key = NotePaths.linkKey(path)
        return pageIndex(s).filter { $0.path != path && NotePages.parentKey($0) == key }
            .sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }
}

struct ChildPagesSheet: View {
    let path: String
    var onOpen: (String) -> Void
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var creating = false

    var body: some View {
        let s = NoteTemplates.settings(store.settings)
        let kids = notes.childPages(of: path, s)
        NavigationStack {
            List { Group {
                Section {
                    ForEach(kids) { e in
                        Button { onOpen(e.path) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(e.title).foregroundStyle(Theme.ink)
                                Text([NotePageType.typeName(e.type, AppLanguage.current == .en ? .en : .zh), e.date, e.excerpt].filter { !$0.isEmpty }.joined(separator: " · "))
                                    .appFont(.caption).foregroundStyle(Theme.secondaryInk).lineLimit(1)
                            }
                        }
                    }
                } footer: {
                    Text(kids.isEmpty ? String(localized: "还没有子页面。子页面的属性里写着「上级: \"[[\(NotePaths.baseName(path))]]\"」，和放在哪个文件夹无关。") : String(localized: "父子关系由子页面属性里的「上级」决定，和放在哪个文件夹无关。"))
                }
            }.listRowBackground(Theme.surface)
            }.canvasBackground()
            .navigationTitle("子页面")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button { creating = true } label: { Label("新建子页面", systemImage: "plus") }
                }
            }
            .sheet(isPresented: $creating) {
                NewPageSheet(parent: path, initialFolder: NotePaths.parent(path)) { p in
                    creating = false
                    onOpen(p)
                }
            }
        }
    }
}

/// 弹出框按内容的理想大小显示（iOS 18 起才有 presentationSizing）
struct FittedSheet: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) { content.presentationSizing(.fitted) } else { content }
    }
}

/// 新建页面：上面一排类型卡片（今日手帐 / 各模板类型 / 空白页），下面是名字、放在哪；从某篇点出来时可以写上「上级」。
/// 笔记页的「＋」、今天页的「＋」、子页面和缺失链接都用它（和网页的新建页面框一致）。
struct NewPageSheet: View {
    /// 从哪篇点出来的（写进「上级」）；nil = 不设上级
    var parent: String?
    var initialName = ""
    var initialFolder: String
    /// 链接里写了文件夹：换模板时不改放在哪
    var lockFolder = false
    /// 选了「今日手帐」卡片：打开（没有就新建）今天的手帐；nil = 不显示这张卡片
    var onDaily: (() -> Void)? = nil
    var onCreated: (String) -> Void
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var template = ""
    @State private var organization = ""
    @State private var sharedTemplates: [OrganizationDocument] = []
    @State private var saving = false
    @State private var savingTask: Task<Void, Never>?
    private struct TemplateBody: Decodable { let text: String; let title: String; let deleted: Int }

    @State private var folder = ""
    @State private var folderTouched = false
    /// 最近一次按模板自动填的「放在」：手动改成别的才算 folderTouched
    @State private var autoFolder = ""
    @State private var withParent = true
    @State private var errorText: String?
    @FocusState private var nameFocused: Bool

    private var canCreate: Bool { !saving && !name.trimmingCharacters(in: .whitespaces).isEmpty }

    var body: some View {
        let s = NoteTemplates.settings(store.settings)
        let tpls = notes.templates(s)
        NavigationStack {
            Form { Group {
                Section("类型") {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 72), spacing: 8)], spacing: 8) {
                        if let onDaily {
                            typeCard(String(localized: "今日手帐"), icon: "calendar", on: false) { dismiss(); onDaily() }
                        }
                        ForEach(cards(tpls, s), id: \.path) { t in
                            let n = Self.templateName(t.path, s)
                            typeCard(n, icon: Self.icons[NotePageType.canonicalType(n)] ?? "doc.text", on: template == t.path) { template = t.path }
                        }
                        typeCard(String(localized: "空白页"), icon: "doc", on: template.isEmpty) { template = "" }
                    }
                    .padding(.vertical, 4)
                }
                if !sharedTemplates.isEmpty {
                    Section("组织模板") {
                        Picker("组织模板", selection: Binding(get: {
                            template.hasPrefix("org:") ? template : ""
                        }, set: { template = $0 })) {
                            Text("选择模板").tag("")
                            ForEach(sharedTemplates) { doc in Text(doc.templateName).tag("org:" + doc.id) }
                        }
                    }
                }
                Section("名字") {
                    TextField("页面名字", text: $name)
                        .focused($nameFocused)
                        .submitLabel(.done)
                        .onSubmit { if canCreate { create(s) } }
                    if exists(s) { Text("这个文件夹里已经有同名页面，会自动加上编号。").appFont(.caption).foregroundStyle(Theme.warn) }
                }
                Section {
                    TextField("（最外层）", text: $folder)
                        .onChange(of: folder) { if folder != autoFolder { folderTouched = true } }
                } header: { Text("放在") } footer: { Text("默认放在模板类型的文件夹（人、组织、项目、会议、文档、博客等），否则和当前页面放在一起。") }
                if let parent {
                    Section {
                        Toggle("上级是「\(NotePaths.baseName(parent))」", isOn: $withParent)
                    }
                }
                if let errorText { Text(errorText).foregroundStyle(Theme.danger) }
                // 「新建」放在最下面：先选类型、填名字（必填），最后点它
                Section {
                    Button { create(s) } label: {
                        Text("新建").fontWeight(.semibold).frame(maxWidth: .infinity).padding(.vertical, 4)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!canCreate)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                } footer: {
                    if !canCreate { Text("填上页面名字后才能新建。") }
                }
            }.listRowBackground(Theme.surface)
            }.canvasBackground()
            .navigationTitle("新建页面")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                // 用 × 图标：Mac 上工具栏的圆形按钮放不下「取消」两个字，会显示成「C…」
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                        .accessibilityLabel("关闭")
                }
            }
            #if targetEnvironment(macCatalyst)
            // Mac 上默认的表单窗口太小，类型卡片和下面的输入框挤在一起、要滚动才看得到「新建」。
            // 只给理想大小、不给最小值：窗口小（或系统不支持按内容定大小）时弹出框比这小，
            // 写了最小值的表单会比弹出框大、居中后上下被裁掉，最上面的类型卡片看不到也滚不到（#110）
            .frame(idealWidth: 580, idealHeight: 760)
            .modifier(FittedSheet())
            #endif
            .onAppear {
                name = initialName
                autoFolder = initialFolder
                folder = initialFolder
                folderTouched = lockFolder
                nameFocused = initialName.isEmpty
            }
            .task(id: notes.cloudAPI?.token) {
                sharedTemplates = []
                guard let api = notes.cloudAPI else { return }
                await notes.seedTemplatesIfNeeded(s)
                guard let result = try? await OrganizationDocument.load(api, templates: true),
                      !Task.isCancelled, api.token == notes.cloudAPI?.token else { return }
                (organization, sharedTemplates) = result
            }
            .onDisappear { savingTask?.cancel() }
            .onChange(of: template) {
                guard !folderTouched else { return }
                let f = template.isEmpty || template.hasPrefix("org:") ? nil : NotePages.defaultFolder(templateContent: notes.read(template), lang: NoteLang(store.settings),
                                                                         exists: { notes.existsUnder($0) })
                autoFolder = f ?? initialFolder
                folder = autoFolder
            }
        }
    }

    /// 常用的类型在前，其余模板按名字排在后面；日记模板由「今日手帐」卡片代表
    private static let order = ["会议", "人", "组织", "项目", "文档", "博客"]
    private static let icons = ["会议": "person.2", "人": "person", "组织": "building.2", "项目": "folder", "文档": "doc.text",
                                "博客": "pencil.line", "回顾": "arrow.counterclockwise", "视图": "tablecells"]

    static func templateName(_ path: String, _ s: NoteTemplates.Settings) -> String {
        String(path.dropFirst(s.templateFolder.count + 1)).replacingOccurrences(of: ".md", with: "")
    }

    private func cards(_ tpls: [NotesStore.Item], _ s: NoteTemplates.Settings) -> [NotesStore.Item] {
        let daily = NotePaths.key(NoteTemplates.templatePath(s, s.dailyTemplate))
        func rank(_ t: NotesStore.Item) -> Int { Self.order.firstIndex(of: NotePageType.canonicalType(Self.templateName(t.path, s))) ?? Self.order.count }
        return tpls.filter { NotePaths.key($0.path) != daily }.sorted {
            rank($0) != rank($1) ? rank($0) < rank($1) : Self.templateName($0.path, s) < Self.templateName($1.path, s)
        }
    }

    private func typeCard(_ label: String, icon: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: icon).iconFont(.xl, weight: .light)
                Text(label).appFont(.caption).lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
            .foregroundStyle(on ? Color.accentColor : Theme.secondaryInk)
            .background(on ? Color.accentColor.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: Theme.Radius.lg))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg).strokeBorder(on ? Color.accentColor : Theme.secondaryInk.opacity(0.25), lineWidth: on ? 1 : 0.5))
            // 没选中的卡片背景是透明的，.plain 按钮只认图标、文字和细边框，点到空白处没反应（Mac 上尤其明显，#5）
            .contentShape(RoundedRectangle(cornerRadius: Theme.Radius.lg))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func exists(_ s: NoteTemplates.Settings) -> Bool {
        let n = NotePaths.safeFileName(name.trimmingCharacters(in: .whitespaces))
        return !n.isEmpty && notes.exists(NotePaths.join(cleanFolder, n + ".md"))
    }

    private var cleanFolder: String { folder.trimmingCharacters(in: CharacterSet(charactersIn: " /")) }

    private func create(_ s: NoteTemplates.Settings) {
        guard canCreate else { return }
        if template.hasPrefix("org:") {
            guard let doc = sharedTemplates.first(where: { "org:" + $0.id == template }),
                  let api = notes.cloudAPI else { return }
            saving = true
            savingTask = Task { @MainActor in
                defer { saving = false }
                do {
                    let path = "/o/" + organization + "/spaces/" + doc.space + "/item/" + doc.id
                    let body = try await api.request("GET", path, as: TemplateBody.self)
                    guard !Task.isCancelled, notes.cloudAPI?.token == api.token, template == "org:" + doc.id else { return }
                    guard body.deleted == 0, body.title.hasPrefix("模板/") else { throw CloudError.http(404, "文档不存在") }
                    save(s, source: body.text)
                } catch { errorText = error.localizedDescription }
            }
        } else {
            save(s, source: template.isEmpty ? nil : notes.read(template))
        }
    }

    private func save(_ s: NoteTemplates.Settings, source: String?) {
        let title = name.trimmingCharacters(in: .whitespaces)
        guard !title.isEmpty else { return }
        do {
            var text = "", cursor: Int?
            if let source { (text, cursor) = NoteTemplates.render(source, title: title, date: NoteTemplates.now()) }
            if let parent, withParent {
                let before = (text as NSString).length
                text = NotePages.withParent(text, name: NotePaths.baseName(parent), lang: s.lang)
                if let c = cursor { cursor = c + (text as NSString).length - before }
            }
            let p = try notes.create(in: cleanFolder, title: title, content: text)
            if let cursor { notes.pendingCursor[p] = cursor }
            dismiss()
            onCreated(p)
        } catch {
            errorText = error.localizedDescription
        }
    }
}
