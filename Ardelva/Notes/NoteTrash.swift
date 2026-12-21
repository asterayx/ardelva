import SwiftUI

// 回收站和历史版本（登录云端时可用）：删掉的笔记在服务器回收站里保留一段时间（笔记设置里改天数），可以恢复或彻底删除；
// 每篇笔记保留最近 50 个版本，可以查看和恢复。接口见 server/PROTOCOL.md 的 /api/notes/trash 和 /api/notes/revisions。

struct CloudTrashItem: Decodable, Identifiable, Hashable {
    var id: String
    var path: String
    var kind: String
    var size: Int
    var deletedAt: Double
}

struct CloudTrashEntry: Decodable, Identifiable, Hashable {
    var id: String
    var path: String
    var kind: String
    var deletedAt: Double
    /// nil = 一直保留
    var expiresAt: Double?
    var count: Int
    var size: Int
    var items: [CloudTrashItem]

    var name: String { NotePaths.baseName(path) }
    var deletedDate: Date { Date(timeIntervalSince1970: deletedAt / 1000) }
    var leftText: String {
        guard let e = expiresAt else { return String(localized: "一直保留") }
        let d = Int(ceil((e / 1000 - Date().timeIntervalSince1970) / 86_400))
        return d <= 1 ? String(localized: "今天到期") : String(localized: "还剩 \(d) 天")
    }
    var icon: String { kind == "dir" ? "folder" : kind == "md" ? "doc.text" : "paperclip" }
}

private struct CloudTrashList: Decodable { var days: Int; var entries: [CloudTrashEntry] }
private struct TrashIDs: Encodable { var ids: [String] }
private struct TrashContent: Decodable { var path: String; var content: String }
private struct Restored: Decodable { var restored: [CloudNoteMeta] }
private struct Purged: Decodable { var purged: Int }

struct NoteTrashSheet: View {
    @Environment(NotesStore.self) private var notes
    @Environment(\.dismiss) private var dismiss
    @State private var days = 30
    @State private var entries: [CloudTrashEntry]?
    @State private var errorText: String?
    @State private var busy = false
    @State private var confirmEmpty = false
    @State private var confirmPurge: CloudTrashEntry?
    /// 恢复的是一篇笔记时打开它
    var onOpen: (String) -> Void

    var body: some View {
        NavigationStack {
            Group {
                if notes.cloudAPI == nil {
                    ContentUnavailableView("回收站需要登录云端", systemImage: "icloud.slash", description: Text("只在本机的笔记删除后不能恢复。"))
                } else if let entries, entries.isEmpty {
                    ContentUnavailableView("回收站是空的", systemImage: "trash", description: Text(days < 0 ? String(localized: "删掉的笔记会在这里保留到你清空为止。") : String(localized: "删掉的笔记会在这里保留 \(days) 天。")))
                } else if let entries {
                    List { Group {
                        Section {
                            ForEach(entries) { e in
                                NavigationLink(value: e) { row(e) }
                                    .swipeActions(edge: .leading) {
                                        Button { restore(e) } label: { Label("恢复", systemImage: "arrow.uturn.backward") }.tint(.accentColor)
                                    }
                                    .swipeActions(edge: .trailing) {
                                        Button(role: .destructive) { confirmPurge = e } label: { Label("彻底删除", systemImage: "trash") }
                                    }
                            }
                        } footer: {
                            Text(days < 0 ? String(localized: "删掉的笔记、附件和文件夹一直保留，直到你清空。") : String(localized: "删掉的笔记、附件和文件夹保留 \(days) 天，过期自动彻底删除。天数在 笔记设置 里改。"))
                        }
                    }.listRowBackground(Theme.surface)
                    }.canvasBackground()
                    .navigationDestination(for: CloudTrashEntry.self) { e in
                        TrashEntryView(entry: e, onRestore: { restore(e) }, onPurge: { confirmPurge = e })
                    }
                } else {
                    ProgressView()
                }
            }
            .navigationTitle("回收站")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
                if entries?.isEmpty == false {
                    ToolbarItem(placement: .cancellationAction) { Button("清空", role: .destructive) { confirmEmpty = true }.disabled(busy) }
                }
            }
            .confirmationDialog("清空回收站？", isPresented: $confirmEmpty, titleVisibility: .visible) {
                Button("清空", role: .destructive) { run { try await $0.perform("DELETE", "/notes/trash") } }
            } message: { Text("里面的内容会被彻底删除，找不回来。") }
            .confirmationDialog("彻底删除「\(confirmPurge?.name ?? "")」？", isPresented: Binding(get: { confirmPurge != nil }, set: { if !$0 { confirmPurge = nil } }), titleVisibility: .visible) {
                Button("彻底删除", role: .destructive) {
                    if let e = confirmPurge { run { try await $0.perform("POST", "/notes/trash/purge", body: TrashIDs(ids: [e.id])) } }
                    confirmPurge = nil
                }
            } message: { Text("彻底删除后就找不回来了，历史版本也一起删除。") }
            .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
            .task { await load() }
            .refreshable { await load() }
        }
    }

    private func row(_ e: CloudTrashEntry) -> some View {
        HStack(spacing: 10) {
            Image(systemName: e.icon).foregroundStyle(.secondary).frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(e.name.replacingOccurrences(of: ".md", with: "")).lineLimit(1)
                Text(e.kind == "dir" ? String(localized: "\(e.path) · \(e.count) 个文件") : e.path).appFont(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 2) {
                Text(e.deletedDate, style: .date).appFont(.caption2).foregroundStyle(.secondary)
                Text(e.leftText).appFont(.caption2).foregroundStyle(.secondary)
            }
        }
    }

    private func load() async {
        guard let api = notes.cloudAPI else { return }
        do {
            let r: CloudTrashList = try await api.request("GET", "/notes/trash")
            days = r.days
            entries = r.entries
        } catch { errorText = error.localizedDescription }
    }

    private func restore(_ e: CloudTrashEntry) {
        guard let api = notes.cloudAPI else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let r: Restored = try await api.request("POST", "/notes/trash/restore", body: TrashIDs(ids: [e.id]))
                await notes.sync()
                await load()
                // 只恢复了一篇笔记：直接打开
                if r.restored.count == 1, let n = r.restored.first, n.kind == "md" {
                    dismiss()
                    onOpen(n.path)
                }
            } catch { errorText = error.localizedDescription }
        }
    }

    private func run(_ f: @escaping (CloudAPI) async throws -> Void) {
        guard let api = notes.cloudAPI else { return }
        busy = true
        Task {
            defer { busy = false }
            do { try await f(api); await load() } catch { errorText = error.localizedDescription }
        }
    }
}

private struct TrashEntryView: View {
    let entry: CloudTrashEntry
    var onRestore: () -> Void
    var onPurge: () -> Void
    @Environment(NotesStore.self) private var notes
    @Environment(\.dismiss) private var dismiss
    @State private var content: String?

    var body: some View {
        Group {
            if entry.kind == "md" {
                ScrollView {
                    Text(content ?? "…").font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading).padding()
                }
            } else if entry.kind == "dir" {
                List(entry.items) { i in Group {
                    Label(String(i.path.dropFirst(min(i.path.count, entry.path.count + 1))), systemImage: i.kind == "dir" ? "folder" : i.kind == "md" ? "doc.text" : "paperclip")
                }.listRowBackground(Theme.surface)
                }.canvasBackground()
            } else {
                ContentUnavailableView(entry.name, systemImage: "paperclip", description: Text("附件 · \(ByteCountFormatter.string(fromByteCount: Int64(entry.size), countStyle: .file))。恢复后可以打开。"))
            }
        }
        .navigationTitle(entry.name.replacingOccurrences(of: ".md", with: ""))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .bottomBar) { Button("彻底删除", role: .destructive) { dismiss(); onPurge() } }
            ToolbarItem(placement: .bottomBar) { Button("恢复") { dismiss(); onRestore() }.bold() }
        }
        .task {
            guard entry.kind == "md", let id = entry.items.first?.id, let api = notes.cloudAPI else { return }
            var q = URLComponents()
            q.queryItems = [URLQueryItem(name: "id", value: id)]
            let r: TrashContent? = try? await api.request("GET", "/notes/trash/file?" + (q.percentEncodedQuery ?? ""))
            content = r?.content ?? String(localized: "（读不到内容）")
        }
    }
}

// MARK: 历史版本

private struct CloudRevision: Decodable, Identifiable, Hashable {
    var rev: Int
    var mtime: Double
    var device: String?
    var size: Int
    var id: Int { rev }
    var date: Date { Date(timeIntervalSince1970: mtime / 1000) }
}
private struct CloudRevisionContent: Decodable { var rev: Int; var content: String }

struct NoteHistorySheet: View {
    let path: String
    /// 恢复：把这一版的内容写回笔记
    var onRestore: (String) -> Void
    @Environment(NotesStore.self) private var notes
    @Environment(\.dismiss) private var dismiss
    @State private var revs: [CloudRevision]?
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            Group {
                if notes.cloudAPI == nil {
                    ContentUnavailableView("历史版本需要登录云端", systemImage: "icloud.slash")
                } else if notes.serverId(for: path) == nil {
                    ContentUnavailableView("还没有同步过", systemImage: "clock.arrow.circlepath", description: Text("这篇笔记同步到服务器后就有历史版本了。"))
                } else if let revs {
                    List(revs) { r in Group {
                        NavigationLink(value: r) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(r.date, format: .dateTime.month().day().hour().minute()) + Text(r.rev == revs.first?.rev ? String(localized: "（最新）") : "")
                                Text("\(r.device ?? String(localized: "未知设备")) · \(ByteCountFormatter.string(fromByteCount: Int64(r.size), countStyle: .file))").appFont(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }.listRowBackground(Theme.surface)
                    }.canvasBackground()
                    .navigationDestination(for: CloudRevision.self) { r in
                        RevisionView(id: notes.serverId(for: path) ?? "", rev: r) { text in dismiss(); onRestore(text) }
                    }
                } else {
                    ProgressView()
                }
            }
            .navigationTitle("历史版本")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
            .task {
                guard let api = notes.cloudAPI, let id = notes.serverId(for: path) else { return }
                do {
                    let r: [CloudRevision] = try await api.request("GET", "/notes/revisions?id=\(id)")
                    revs = r.sorted { $0.rev > $1.rev }
                } catch { errorText = error.localizedDescription }
            }
        }
    }
}

private struct RevisionView: View {
    let id: String
    let rev: CloudRevision
    var onRestore: (String) -> Void
    @Environment(NotesStore.self) private var notes
    @State private var content: String?

    var body: some View {
        ScrollView {
            Text(content ?? "…").font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading).padding()
        }
        .navigationTitle(Text(rev.date, format: .dateTime.month().day().hour().minute()))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("恢复这个版本") { if let content { onRestore(content) } }.disabled(content == nil)
            }
        }
        .task {
            guard let api = notes.cloudAPI else { return }
            let r: CloudRevisionContent? = try? await api.request("GET", "/notes/revisions?id=\(id)&rev=\(rev.rev)")
            content = r?.content ?? String(localized: "（读不到这个版本）")
        }
    }
}
