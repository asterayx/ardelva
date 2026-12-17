import SwiftUI
import CoreSpotlight
import UniformTypeIdentifiers
import WidgetKit

/// 系统搜索（Spotlight）里能搜到笔记：只在设备上建索引，不经过任何服务器。
/// 记着每篇索引时的修改时间，只处理变了的；关掉开关时把索引清空
@MainActor
enum SpotlightIndex {
    static let enabledKey = "spotlight.enabled"
    static let domain = "notes"
    static var enabled: Bool { UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? true }

    private static var task: Task<Void, Never>?
    private static var stateURL: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("spotlight-index.json")
    }

    /// 笔记变了以后过一会儿更新（连着改时只做最后一次）
    static func schedule(_ notes: NotesStore, after seconds: Double = 5) {
        task?.cancel()
        task = Task {
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled else { return }
            await update(notes)
        }
    }

    static func setEnabled(_ on: Bool, notes: NotesStore) {
        UserDefaults.standard.set(on, forKey: enabledKey)
        if on { schedule(notes, after: 0); return }
        task?.cancel()
        try? FileManager.default.removeItem(at: stateURL)
        CSSearchableIndex.default().deleteSearchableItems(withDomainIdentifiers: [domain]) { _ in }
    }

    private static func update(_ notes: NotesStore) async {
        guard enabled, CSSearchableIndex.isIndexingAvailable() else { return }
        let files = notes.items.filter(\.isMarkdown).map { (path: $0.path, modified: $0.modified.timeIntervalSince1970, url: notes.url($0.path)) }
        let stateURL = stateURL, domain = domain
        await Task.detached(priority: .utility) {
            var known = (try? Data(contentsOf: stateURL)).flatMap { try? JSONDecoder().decode([String: Double].self, from: $0) } ?? [:]
            let current = Set(files.map(\.path))
            let gone = known.keys.filter { !current.contains($0) }
            let changed = files.filter { known[$0.path] != $0.modified }
            guard !gone.isEmpty || !changed.isEmpty else { return }
            let index = CSSearchableIndex.default()
            if !gone.isEmpty {
                try? await index.deleteSearchableItems(withIdentifiers: gone)
                gone.forEach { known[$0] = nil }
            }
            // 一批一批交给系统，中途被取消或出错时已经交的那些下次不用重来
            for start in stride(from: 0, to: changed.count, by: 100) {
                if Task.isCancelled { break }
                let batch = changed[start..<min(start + 100, changed.count)]
                let items = batch.map { f -> CSSearchableItem in
                    let text = (try? String(contentsOf: f.url, encoding: .utf8)) ?? ""
                    let body = String((text as NSString).substring(from: NotePaths.bodyStart(text)).prefix(4000))
                    let a = CSSearchableItemAttributeSet(contentType: .text)
                    a.title = NotePaths.baseName(f.path)
                    a.contentDescription = NotePages.excerpt(String(body.prefix(600)), 200)
                    a.textContent = body
                    a.contentModificationDate = Date(timeIntervalSince1970: f.modified)
                    return CSSearchableItem(uniqueIdentifier: f.path, domainIdentifier: domain, attributeSet: a)
                }
                do { try await index.indexSearchableItems(items) } catch { break }
                batch.forEach { known[$0.path] = $0.modified }
            }
            if let data = try? JSONEncoder().encode(known) { try? data.write(to: stateURL, options: .atomic) }
        }.value
    }

    /// 在系统搜索里点了一篇笔记
    static func open(_ activity: NSUserActivity) {
        guard let path = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String else { return }
        CloudPush.shared.openNote(path)
    }
}

/// 桌面小组件的数据：App 退到后台时把今天前后的待办写到 App Group（见 WidgetSnapshot），有变化就让小组件刷新
@MainActor
enum WidgetFeed {
    static func refresh(notes: NotesStore, store: AppStore) {
        let today = NoteTodo.today()
        let horizon = NoteTodo.addDays(today, 7)
        let tasks = notes.allTasks(excluding: NoteTemplates.settings(store.settings).templateFolder)
            .filter { t in
                guard NoteTodo.group(t, today: today) != nil else { return false }
                // 一周内到期的、安排的日子已经到了的；邮件待办不放到桌面上
                guard (t.due.map { $0 <= horizon } ?? false) || (t.scheduled.map { $0 <= horizon } ?? false) else { return false }
                return NoteTodo.mailTarget(t.text, in: t.path) == nil
            }
            .sorted(by: NoteTodo.compare)
            .prefix(40)
        let snapshot = WidgetSnapshot(todos: tasks.map {
            WidgetSnapshot.Todo(id: $0.id, text: TodoRow.plain($0.text), due: $0.due, scheduled: $0.scheduled)
        })
        if snapshot.save() { WidgetCenter.shared.reloadAllTimelines() }
    }
}
