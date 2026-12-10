import Foundation
import SQLite3

/// 旧版本有「本机模式」：助理在手机上运行，对话存在 state.json 的 conversations 里，记忆存在 App Group 里的 memory.sqlite。
/// 现在 App 只作为服务器的客户端，升级后第一次登录时把这些数据存成笔记（笔记会同步到服务器），不丢数据：
/// - 每个本机对话一篇：「本机对话/<标题>.md」，内容和「导出对话」一样（## 我 / ## 助理）
/// - 本机记忆（memories 表、更早的 state.json 里的 memories、记忆镜像里没发出去的修改）合成一篇「本机对话/本机记忆.md」
/// 做完记在 UserDefaults 里，只做一次；然后从 state.json 里删掉旧的本机对话。memory.sqlite 本身不删。
@MainActor
enum LocalModeMigration {
    static let doneKey = "localMode.migratedToNotes.v1"
    static let folder = "本机对话"

    static func runIfNeeded(store: AppStore, notes: NotesStore) {
        guard !UserDefaults.standard.bool(forKey: doneKey) else { return }
        let conversations = store.legacyLocalConversations.filter { c in
            c.messages.contains { ($0.role == .user || $0.role == .assistant) && !$0.isNote && !$0.text.isEmpty }
        }
        let memoryLines = legacyMemoryLines(store)
        do {
            for c in conversations.sorted(by: { $0.createdAt < $1.createdAt }) {
                _ = try notes.create(in: folder, title: title(c), content: markdown(c))
            }
            if !memoryLines.isEmpty {
                _ = try notes.create(in: folder, title: "本机记忆", content: memoriesMarkdown(memoryLines))
            }
        } catch {
            // 写不进去（例如空间不够）：下次再试，旧数据先留着
            return
        }
        UserDefaults.standard.set(true, forKey: doneKey)
        if !store.legacyLocalConversations.isEmpty || !store.memories.isEmpty { store.dropLegacyLocalData() }
        if !conversations.isEmpty || !memoryLines.isEmpty {
            notes.reload()
            notes.scheduleSync(after: 2)
        }
    }

    // MARK: 对话

    private static func title(_ c: Conversation) -> String {
        let t = c.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? "对话 " + dateText(c.createdAt) : t
    }

    private static func dateText(_ d: Date) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd HH:mm"
        return f.string(from: d)
    }

    private static func markdown(_ c: Conversation) -> String {
        let body = c.messages
            .filter { ($0.role == .user || $0.role == .assistant) && !$0.isNote && !$0.text.isEmpty }
            .map { "## \($0.role == .user ? "我" : "助理")\n\n\($0.text)" }
            .joined(separator: "\n\n")
        return "# \(title(c))\n\n> 本机模式的对话 · \(dateText(c.createdAt)) – \(dateText(c.updatedAt))\n\n\(body)\n"
    }

    // MARK: 记忆

    private static func memoriesMarkdown(_ lines: [String]) -> String {
        "# 本机记忆\n\n> 旧版本本机模式里保存的记忆（\(dateText(Date())) 迁移）。需要的话可以让助理把它们记进记忆。\n\n"
            + lines.joined(separator: "\n") + "\n"
    }

    /// 本机记忆的每一条，一行一条
    static func legacyMemoryLines(_ store: AppStore) -> [String] {
        var out: [String] = []
        var seen = Set<String>()
        func add(_ s: String) {
            let t = s.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
            if !t.isEmpty, seen.insert(t).inserted { out.append(t) }
        }
        let url = AppGroup.container.appendingPathComponent("memory.sqlite")
        if FileManager.default.fileExists(atPath: url.path) {
            for (content, category) in readRows(url, "SELECT content, category FROM memories ORDER BY created") {
                let c = category ?? ""
                add("- " + (c.isEmpty ? "" : "[\(c)] ") + content)
            }
            // 记忆镜像里还没发给服务器的修改：原样保留 JSON
            for (body, _) in readRows(url, "SELECT body, target FROM mirror_ops ORDER BY seq") {
                add("- 未同步的修改：`\(body)`")
            }
        }
        for m in store.memories { add("- " + m.content) }
        return out
    }

    /// 打开（不新建；读写方式打开才能读到 WAL 里还没合并的内容），读出两列文字；表不存在时返回空
    private static func readRows(_ url: URL, _ sql: String) -> [(String, String?)] {
        var db: OpaquePointer?
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db else {
            sqlite3_close(db)
            return []
        }
        defer { sqlite3_close(db) }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return [] }
        defer { sqlite3_finalize(stmt) }
        var rows: [(String, String?)] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let a = sqlite3_column_text(stmt, 0) else { continue }
            let b = sqlite3_column_text(stmt, 1).map { String(cString: $0) }
            rows.append((String(cString: a), b))
        }
        return rows
    }
}
