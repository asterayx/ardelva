import SwiftUI
import CoreSpotlight
import UniformTypeIdentifiers
import WidgetKit
import os

/// 系统搜索（Spotlight）里能搜到笔记：只在设备上建索引，不经过任何服务器。
/// 默认不开，用户在设置里打开才建。索引只属于当前登录的账号：退出登录、登录失效、换账号、关掉开关时清空。
/// 记着每篇索引时的修改时间，只处理变了的
@MainActor
enum SpotlightIndex {
    static let enabledKey = "spotlight.enabled"
    static let domain = "notes"
    static var enabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    private static var task: Task<Void, Never>?
    /// 每清空一次加一。后台正在建索引的那一轮每交一批之前、之后都对一下：对不上就不再交，已经交的那批删掉
    private static let generation = OSAllocatedUnfairLock(initialState: 0)
    private static var stateURL: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("spotlight-index.json")
    }

    /// 索引是谁的、每篇索引时的修改时间
    private struct State: Codable {
        var account = ""
        var files: [String: Double] = [:]
    }

    /// 笔记变了以后过一会儿更新（连着改时只做最后一次）
    static func schedule(_ notes: NotesStore, cloud: CloudSession, after seconds: Double = 5) {
        task?.cancel()
        guard enabled, cloud.isSignedIn else { return }
        task = Task {
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, cloud.isSignedIn else { return }
            await update(notes)
        }
    }

    static func setEnabled(_ on: Bool, notes: NotesStore, cloud: CloudSession) {
        UserDefaults.standard.set(on, forKey: enabledKey)
        if on { schedule(notes, cloud: cloud, after: 0) } else { clear() }
    }

    /// 清空系统里的索引（退出登录、登录失效、换账号、关掉开关）。正在后台建的那一轮不会在这之后再写进去
    static func clear() {
        task?.cancel()
        task = nil
        generation.withLock { $0 += 1 }
        try? FileManager.default.removeItem(at: stateURL)
        CSSearchableIndex.default().deleteSearchableItems(withDomainIdentifiers: [domain]) { _ in }
    }

    private static func update(_ notes: NotesStore) async {
        guard enabled, CSSearchableIndex.isIndexingAvailable() else { return }
        let account = notes.accountKey
        guard !account.isEmpty else { return }
        // 索引是别的账号的（或者是没有账号标记的旧索引）：先清空再建
        let stored = (try? Data(contentsOf: stateURL)).flatMap { try? JSONDecoder().decode(State.self, from: $0) }
        if stored?.account != account { clear() }
        let files = notes.items.filter(\.isMarkdown).map { (path: $0.path, modified: $0.modified.timeIntervalSince1970, url: notes.url($0.path)) }
        let stateURL = stateURL, domain = domain, generation = generation
        let round = generation.withLock { $0 }
        await Task.detached(priority: .utility) {
            let live = { generation.withLock { $0 } == round }
            var state = (try? Data(contentsOf: stateURL)).flatMap { try? JSONDecoder().decode(State.self, from: $0) } ?? State()
            state.account = account
            let current = Set(files.map(\.path))
            let gone = state.files.keys.filter { !current.contains($0) }
            let changed = files.filter { state.files[$0.path] != $0.modified }
            guard !gone.isEmpty || !changed.isEmpty else { return }
            let index = CSSearchableIndex.default()
            if !gone.isEmpty, live() {
                try? await index.deleteSearchableItems(withIdentifiers: gone)
                gone.forEach { state.files[$0] = nil }
            }
            // 一批一批交给系统，中途出错时已经交的那些下次不用重来
            for start in stride(from: 0, to: changed.count, by: 100) {
                guard live() else { return }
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
                // 交这一批的时候被清空了（退出登录、关开关）：这一批是清空之后才写进去的，删掉
                guard live() else {
                    try? await index.deleteSearchableItems(withIdentifiers: batch.map(\.path))
                    return
                }
                batch.forEach { state.files[$0.path] = $0.modified }
            }
            guard live(), let data = try? JSONEncoder().encode(state) else { return }
            try? data.write(to: stateURL, options: .atomic)
            // 写清单和清空撞在一起：清单不留
            if !live() { try? FileManager.default.removeItem(at: stateURL) }
        }.value
    }

    /// 在系统搜索里点了一篇笔记
    static func open(_ activity: NSUserActivity) {
        guard enabled, let path = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String else { return }
        CloudPush.shared.openNote(path)
    }
}

/// 桌面小组件的数据：App 退到后台时把今天前后的待办写到 App Group（见 WidgetSnapshot），有变化就让小组件刷新。
/// 只在登录着的时候写；退出登录、登录失效时清空（小组件上不留上一个账号的待办）
@MainActor
enum WidgetFeed {
    static func clear() {
        if WidgetSnapshot().save() { WidgetCenter.shared.reloadAllTimelines() }
    }

    static func refresh(notes: NotesStore, store: AppStore, cloud: CloudSession) {
        guard cloud.isSignedIn, !notes.accountKey.isEmpty else { clear(); return }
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
        let snapshot = WidgetSnapshot(account: notes.accountKey, todos: tasks.map {
            WidgetSnapshot.Todo(id: $0.id, text: TodoRow.plain($0.text), due: $0.due, scheduled: $0.scheduled)
        })
        if snapshot.save() { WidgetCenter.shared.reloadAllTimelines() }
    }
}
