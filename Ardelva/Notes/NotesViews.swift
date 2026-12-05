import PhotosUI
import SwiftUI

// 笔记标签页：按文件夹浏览、搜索、新建；打开笔记进入实时预览编辑器，底部看反向链接。

enum NotesRoute: Hashable {
    case folder(String)
    case note(String)
}

struct NotesHomeView: View {
    @Environment(NotesStore.self) private var notes
    @State private var path: [NotesRoute] = []

    var body: some View {
        NavigationStack(path: $path) {
            NotesFolderView(folder: "", path: $path)
                .navigationDestination(for: NotesRoute.self) { r in
                    switch r {
                    case .folder(let f): NotesFolderView(folder: f, path: $path)
                    case .note(let p): NoteDetailView(path: p, nav: $path)
                    }
                }
        }
        .onChange(of: notes.openPath) {
            if let p = notes.openPath { path = [.note(p)]; notes.openPath = nil }
        }
    }
}

struct NotesFolderView: View {
    let folder: String
    @Binding var path: [NotesRoute]
    @Environment(NotesStore.self) private var notes
    @Environment(CloudSession.self) private var cloud
    @State private var query = ""
    @State private var prompt: NamePrompt?
    @State private var errorText: String?
    @State private var confirmDelete: NotesStore.Item?

    struct NamePrompt: Identifiable {
        enum Kind { case note, folder, rename(NotesStore.Item) }
        let id = UUID()
        var kind: Kind
        var value = ""
    }

    var body: some View {
        List {
            if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                let hits = notes.search(query)
                if hits.isEmpty { Text("没有找到").foregroundStyle(Theme.tertiaryInk) }
                ForEach(hits) { h in
                    Button { open(h.path) } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(NotePaths.baseName(h.path)).appFont(.body, weight: .medium).foregroundStyle(Theme.ink)
                            Text(h.path).appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                            if !h.snippet.isEmpty { Text(h.snippet).appFont(.footnote).foregroundStyle(Theme.secondaryInk).lineLimit(2) }
                        }
                    }
                }
            } else {
                if folder.isEmpty, cloud.isActive, let e = notes.syncError {
                    Label(e, systemImage: "exclamationmark.triangle").appFont(.footnote).foregroundStyle(.red)
                }
                ForEach(notes.children(of: folder)) { it in
                    row(it)
                        .swipeActions {
                            Button(role: .destructive) { confirmDelete = it } label: { Label("删除", systemImage: "trash") }
                            Button { prompt = NamePrompt(kind: .rename(it), value: it.displayName) } label: { Label("重命名", systemImage: "pencil") }
                                .tint(.gray)
                        }
                        .contextMenu {
                            Button("重命名", systemImage: "pencil") { prompt = NamePrompt(kind: .rename(it), value: it.displayName) }
                            Menu("移动到", systemImage: "folder") {
                                Button("笔记（最外层）") { move(it, to: "") }
                                ForEach(notes.folders.filter { $0 != it.path && !$0.hasPrefix(it.path + "/") }, id: \.self) { f in
                                    Button(f) { move(it, to: f) }
                                }
                            }
                            if it.isMarkdown { ShareLink(item: notes.url(it.path)) { Label("分享", systemImage: "square.and.arrow.up") } }
                            Button("删除", systemImage: "trash", role: .destructive) { confirmDelete = it }
                        }
                }
            }
        }
        .listStyle(.plain)
        .overlay {
            if folder.isEmpty && notes.items.isEmpty && query.isEmpty {
                ContentUnavailableView {
                    Label("还没有笔记", systemImage: "note.text")
                } description: {
                    Text("用 Markdown 记录想法，[[双链]] 连接笔记。\n对话里的回答长按可以「存为笔记」，助理也能读写你的笔记。\n\(cloud.isActive ? "笔记会和网页、其他设备同步。" : "文件在「文件」App > 我的 iPhone > Ardelva > 笔记。")")
                        .appFont(.subheadline)
                }
            }
        }
        .searchable(text: $query, prompt: "搜索笔记")
        .navigationTitle(folder.isEmpty ? "笔记" : NotePaths.fileName(folder))
        .refreshable {
            if cloud.isActive { await notes.sync() } else { notes.reload() }
        }
        .toolbar {
            if notes.isSyncing {
                ToolbarItem(placement: .topBarTrailing) { ProgressView() }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("新建笔记", systemImage: "square.and.pencil") { newNote() }
                    Button("新建文件夹", systemImage: "folder.badge.plus") { prompt = NamePrompt(kind: .folder) }
                } label: { Image(systemName: "plus") }
                .accessibilityLabel("新建")
            }
        }
        .alert(promptTitle, isPresented: Binding(get: { prompt != nil }, set: { if !$0 { prompt = nil } })) {
            TextField("名字", text: Binding(get: { prompt?.value ?? "" }, set: { prompt?.value = $0 }))
            Button("取消", role: .cancel) { prompt = nil }
            Button("确定") { submitPrompt() }
        }
        .confirmationDialog("删除「\(confirmDelete?.displayName ?? "")」？", isPresented: Binding(get: { confirmDelete != nil }, set: { if !$0 { confirmDelete = nil } }), titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                if let it = confirmDelete { act { try notes.delete(it.path) } }
                confirmDelete = nil
            }
        } message: {
            Text(cloud.isActive ? "其他设备上也会删除。" : (confirmDelete?.isDir == true ? "文件夹里的全部内容都会删除。" : ""))
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
        .task { if folder.isEmpty { notes.reload(); notes.scheduleSync() } }
    }

    @ViewBuilder private func row(_ it: NotesStore.Item) -> some View {
        if it.isDir {
            NavigationLink(value: NotesRoute.folder(it.path)) {
                Label(it.name, systemImage: "folder").appFont(.body)
            }
        } else if it.isMarkdown {
            NavigationLink(value: NotesRoute.note(it.path)) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(it.displayName).appFont(.body, weight: .medium).foregroundStyle(Theme.ink).lineLimit(1)
                    Text(it.modified.formatted(date: .abbreviated, time: .shortened)).appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                }
            }
        } else {
            ShareLink(item: notes.url(it.path)) {
                Label(it.name, systemImage: NotePaths.isImage(it.path) ? "photo" : "paperclip")
                    .appFont(.body).foregroundStyle(Theme.secondaryInk)
            }
        }
    }

    private var promptTitle: String {
        switch prompt?.kind {
        case .note: return "新建笔记"
        case .folder: return "新建文件夹"
        case .rename: return "重命名"
        case nil: return ""
        }
    }

    private func open(_ p: String) { path.append(.note(p)) }

    private func newNote() {
        act {
            let p = try notes.create(in: folder, title: "未命名")
            open(p)
        }
    }

    private func move(_ it: NotesStore.Item, to dir: String) {
        act { try notes.move(it.path, to: NotePaths.join(dir, it.name)) }
    }

    private func submitPrompt() {
        guard let p = prompt else { return }
        let v = p.value.trimmingCharacters(in: .whitespaces)
        prompt = nil
        guard !v.isEmpty else { return }
        act {
            switch p.kind {
            case .note: open(try notes.create(in: folder, title: v))
            case .folder: try notes.mkdir(NotePaths.join(folder, NotePaths.safeFileName(v)))
            case .rename(let it):
                var name = NotePaths.safeFileName(v)
                if it.isMarkdown { name += ".md" }
                else if !it.isDir, !(it.name as NSString).pathExtension.isEmpty, (name as NSString).pathExtension.isEmpty {
                    name += "." + (it.name as NSString).pathExtension
                }
                try notes.move(it.path, to: NotePaths.join(NotePaths.parent(it.path), name))
            }
        }
    }

    private func act(_ f: () throws -> Void) {
        do { try f() } catch { errorText = error.localizedDescription }
    }
}

// MARK: - 笔记详情

struct NoteDetailView: View {
    @State var path: String
    @Binding var nav: [NotesRoute]
    @Environment(NotesStore.self) private var notes
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var loaded = false
    @State private var reading = false
    @State private var showBacklinks = false
    @State private var renaming: String?
    @State private var errorText: String?
    @State private var saveTask: Task<Void, Never>?
    @State private var lastSaved = ""
    @State private var reloadToken = 0
    @State private var photoItem: PhotosPickerItem?
    @State private var showPhotoPicker = false
    @State private var deleted = false

    var body: some View {
        Group {
            if reading {
                ScrollView {
                    MarkdownView(Self.readable(text, imageURL: imageURL))
                        .padding(.horizontal, 20)
                        .padding(.vertical, 16)
                }
                .environment(\.openURL, OpenURLAction { url in
                    if url.scheme == "ardelva-note" {
                        let raw = String(url.absoluteString.dropFirst("ardelva-note:".count))
                        openLink(raw.removingPercentEncoding ?? raw)
                        return .handled
                    }
                    return .systemAction
                })
            } else if loaded {
                NoteTextEditor(text: $text,
                               names: { notes.markdownPaths.filter { $0 != path }.map(NotePaths.baseName) },
                               exists: { t in NotePaths.resolve(t, in: notes.markdownPaths, from: path) != nil || notes.attachment(for: t) != nil },
                               onOpenLink: openLink,
                               onPickImage: { showPhotoPicker = true },
                               imageURL: imageURL,
                               reloadToken: reloadToken)
                    .ignoresSafeArea(.container, edges: .bottom)
            }
        }
        .background(Color(.systemBackground))
        .navigationTitle(NotePaths.baseName(path))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { save(); reading.toggle() } label: { Image(systemName: reading ? "pencil" : "book") }
                    .accessibilityLabel(reading ? "编辑" : "阅读")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("反向链接", systemImage: "link") { save(); showBacklinks = true }
                    Button("重命名", systemImage: "pencil") { renaming = NotePaths.baseName(path) }
                    ShareLink(item: text) { Label("分享文字", systemImage: "square.and.arrow.up") }
                    ShareLink(item: notes.url(path)) { Label("分享文件", systemImage: "doc") }
                    Button("删除", systemImage: "trash", role: .destructive) {
                        saveTask?.cancel()
                        do { try notes.delete(path); deleted = true; dismiss() } catch { errorText = error.localizedDescription }
                    }
                } label: { Image(systemName: "ellipsis.circle") }
            }
        }
        .sheet(isPresented: $showBacklinks) {
            BacklinksSheet(path: path) { p in showBacklinks = false; nav.append(.note(p)) }
                .presentationDetents([.medium, .large])
        }
        .alert("重命名", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("名字", text: Binding(get: { renaming ?? "" }, set: { renaming = $0 }))
            Button("取消", role: .cancel) { renaming = nil }
            Button("确定") { rename() }
        } message: { Text("其他笔记里指向它的 [[链接]] 会自动更新。") }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
        .photosPicker(isPresented: $showPhotoPicker, selection: $photoItem, matching: .images)
        .onChange(of: photoItem) { insertPhoto() }
        .onAppear {
            guard !loaded else { return }
            text = notes.read(path)
            lastSaved = text
            loaded = true
        }
        .onChange(of: text) { scheduleSave() }
        // 同步改写了这篇（别处的修改、合并结果）：没有未保存的修改时重新载入
        .onChange(of: notes.contentVersion[path] ?? 0) {
            guard text == lastSaved else { return }
            let fresh = notes.read(path)
            if fresh != text { text = fresh; lastSaved = fresh; reloadToken += 1 }
        }
        .onDisappear { save() }
    }

    private func scheduleSave() {
        saveTask?.cancel()
        saveTask = Task {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            save()
        }
    }

    private func save() {
        saveTask?.cancel()
        guard loaded, !deleted, text != lastSaved else { return }
        do {
            try notes.write(path, text)
            lastSaved = text
        } catch { errorText = "保存失败：\(error.localizedDescription)" }
    }

    private func rename() {
        guard let v = renaming?.trimmingCharacters(in: .whitespaces), !v.isEmpty else { renaming = nil; return }
        renaming = nil
        save()
        let to = NotePaths.join(NotePaths.parent(path), NotePaths.safeFileName(v) + ".md")
        do {
            try notes.move(path, to: to)
            path = to
        } catch { errorText = error.localizedDescription }
    }

    private func openLink(_ target: String) {
        save()
        if let p = NotePaths.resolve(target, in: notes.markdownPaths, from: path) { nav.append(.note(p)); return }
        if let f = notes.attachment(for: target) { UIApplication.shared.open(notes.url(f.path)); return }
        // 不存在：新建（写了文件夹就建在那个文件夹里）
        guard let norm = NotePaths.normalize(target) else { return }
        do {
            let p = try notes.create(in: NotePaths.parent(norm), title: NotePaths.baseName(norm), content: "# \(NotePaths.baseName(norm))\n\n")
            nav.append(.note(p))
        } catch { errorText = error.localizedDescription }
    }

    /// 图片引用 → 地址：网址原样；否则先按附件名找，再按相对这篇笔记的路径找
    private func imageURL(_ src: String) -> URL? {
        if let u = URL(string: src), let scheme = u.scheme?.lowercased() {
            return scheme == "http" || scheme == "https" ? u : nil
        }
        let raw = src.removingPercentEncoding ?? src
        guard NotePaths.isImage(raw) else { return nil }
        if let f = notes.attachment(for: raw) { return notes.url(f.path) }
        if let p = NotePaths.normalize(NotePaths.join(NotePaths.parent(path), raw)), notes.items.contains(where: { $0.path == p }) {
            return notes.url(p)
        }
        return nil
    }

    private func insertPhoto() {
        guard let item = photoItem else { return }
        photoItem = nil
        Task {
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else { return }
                let jpeg = UIImage(data: data)?.jpegData(compressionQuality: 0.85) ?? data
                let name = try notes.saveAttachment(jpeg, preferredName: "图片 \(Date().formatted(.dateTime.year().month().day().hour().minute())).jpg")
                text += (text.hasSuffix("\n") || text.isEmpty ? "" : "\n") + "![[\(name)]]\n"
                reloadToken += 1
            } catch { errorText = "插入图片失败：\(error.localizedDescription)" }
        }
    }

    /// 阅读模式：[[双链]] 变成可点的链接，![[图片]] 和相对路径的图片换成文件地址，去掉开头的属性
    private static let mdImage = try! NSRegularExpression(pattern: #"!\[([^\]\n]*)\]\(<?([^)\s>]+)>?\)"#)

    static func readable(_ text: String, imageURL: (String) -> URL? = { _ in nil }) -> String {
        var t = text
        if t.hasPrefix("---\n"), let end = t.range(of: "\n---", range: t.index(t.startIndex, offsetBy: 4)..<t.endIndex) {
            t = String(t[end.upperBound...]).trimmingCharacters(in: .newlines)
        }
        let ns = t as NSString
        var out = ""
        var last = 0
        for m in NotePaths.wikiRegex.matches(in: t, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            let inner = ns.substring(with: m.range(at: 2))
            let parts = inner.split(separator: "|", maxSplits: 1).map(String.init)
            let target = parts[0].split(separator: "#").first.map(String.init) ?? parts[0]
            let label = parts.count > 1 ? parts[1] : parts[0]
            let enc = target.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? target
            if ns.substring(with: m.range(at: 1)) == "!" {
                if let u = imageURL(target.trimmingCharacters(in: .whitespaces)) {
                    let alt = parts.count > 1 && Int(parts[1]) == nil ? parts[1] : ""
                    out += "![\(alt)](<\(u.absoluteString)>)"
                } else {
                    out += "[\(label)](ardelva-note:\(enc))"
                }
            } else {
                out += "[\(label)](ardelva-note:\(enc))"
            }
            last = m.range.location + m.range.length
        }
        out += ns.substring(from: last)
        // ![说明](相对路径) → 文件地址
        let o = out as NSString
        var result = ""
        last = 0
        for m in Self.mdImage.matches(in: out, range: NSRange(location: 0, length: o.length)) {
            let src = o.substring(with: m.range(at: 2))
            guard URL(string: src)?.scheme == nil, let u = imageURL(src) else { continue }
            result += o.substring(with: NSRange(location: last, length: m.range.location - last))
            result += "![\(o.substring(with: m.range(at: 1)))](<\(u.absoluteString)>)"
            last = m.range.location + m.range.length
        }
        return result + o.substring(from: last)
    }
}

struct BacklinksSheet: View {
    let path: String
    var onOpen: (String) -> Void
    @Environment(NotesStore.self) private var notes

    var body: some View {
        NavigationStack {
            let links = notes.backlinks(to: path)
            List {
                if links.isEmpty {
                    Text("还没有其他笔记链接到这里。在别的笔记里写 [[\(NotePaths.baseName(path))]] 就会出现在这里。")
                        .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
                }
                ForEach(links) { b in
                    Button { onOpen(b.path) } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(NotePaths.baseName(b.path)).appFont(.body, weight: .medium).foregroundStyle(Theme.ink)
                            ForEach(b.lines, id: \.self) { Text($0).appFont(.footnote).foregroundStyle(Theme.secondaryInk).lineLimit(2) }
                        }
                    }
                }
            }
            .navigationTitle("反向链接")
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}

// MARK: - 存为笔记

struct SaveToNoteSheet: View {
    let text: String
    let conversationTitle: String
    let conversationID: UUID?
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var mode = 0
    @State private var title = ""
    @State private var folder = "AI 对话"
    @State private var target: String?
    @State private var filter = ""
    @State private var errorText: String?
    @State private var saved: String?

    var body: some View {
        NavigationStack {
            Form {
                Picker("方式", selection: $mode) {
                    Text("新建笔记").tag(0)
                    Text("追加到已有").tag(1)
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                if mode == 0 {
                    Section("标题") { TextField("标题", text: $title) }
                    Section("文件夹") {
                        Picker("文件夹", selection: $folder) {
                            Text("最外层").tag("")
                            ForEach(Array(Set(notes.folders + ["AI 对话"])).sorted(), id: \.self) { Text($0).tag($0) }
                        }
                    }
                } else {
                    Section {
                        TextField("搜索笔记", text: $filter)
                        ForEach(notes.markdownPaths.filter { filter.isEmpty || $0.localizedCaseInsensitiveContains(filter) }.prefix(50), id: \.self) { p in
                            Button { target = p } label: {
                                HStack {
                                    VStack(alignment: .leading) {
                                        Text(NotePaths.baseName(p)).foregroundStyle(Theme.ink)
                                        Text(p).appFont(.caption).foregroundStyle(Theme.tertiaryInk)
                                    }
                                    Spacer()
                                    if target == p { Image(systemName: "checkmark").foregroundStyle(.tint) }
                                }
                            }
                        }
                    }
                }
                Section("内容预览") {
                    Text(text).appFont(.footnote).foregroundStyle(Theme.secondaryInk).lineLimit(6)
                }
            }
            .navigationTitle("存为笔记")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { save() }.disabled(mode == 0 ? title.trimmingCharacters(in: .whitespaces).isEmpty : target == nil)
                }
            }
            .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
            .alert("已存为笔记", isPresented: Binding(get: { saved != nil }, set: { if !$0 { saved = nil; dismiss() } })) {
                Button("打开") {
                    if let s = saved { notes.openPath = s; store.selectedTab = .notes }
                    saved = nil
                    dismiss()
                }
                Button("好", role: .cancel) { saved = nil; dismiss() }
            } message: { Text("保存在「\(saved ?? "")」，也会进入助理的知识库。") }
            .onAppear {
                if title.isEmpty {
                    title = text.replacingOccurrences(of: #"^#+\s*"#, with: "", options: .regularExpression)
                        .split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }.map { String($0.prefix(40)) } ?? conversationTitle
                }
            }
        }
    }

    private func save() {
        do {
            if mode == 0 {
                saved = try notes.saveFromChat(text: text, title: title.trimmingCharacters(in: .whitespaces), folder: folder,
                                               conversationTitle: conversationTitle, conversationID: conversationID)
            } else if let target {
                try notes.append(to: target, text: text, conversationTitle: conversationTitle)
                saved = target
            }
        } catch { errorText = error.localizedDescription }
    }
}
