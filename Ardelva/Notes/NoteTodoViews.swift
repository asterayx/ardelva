import SwiftUI
import UIKit
import UserNotifications

// 待办：汇总页（已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期）、日期选择、阅读模式里的 ```tasks 查询块、
// 日历订阅地址（云端模式）、本机到期提醒。和网页 web/ui/notes/Todos.tsx 一致。

// MARK: - 汇总页

struct TodosView: View {
    @Binding var path: [NotesRoute]
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @AppStorage("notes.todoClosed") private var closedRaw = "later,nodate"
    @AppStorage(TodoReminders.enabledKey) private var reminders = false
    @State private var errorText: String?
    @State private var editing: (NoteTodo.Task, NoteTodo.DateField)?
    @State private var showFeed = false

    private var today: String { NoteTodo.today() }
    private var closed: Set<String> { Set(closedRaw.split(separator: ",").map(String.init)) }

    var body: some View {
        let all = notes.allTasks(excluding: NoteTemplates.settings(store.settings).templateFolder)
        let today = self.today
        let open = all.filter { !$0.done && !$0.cancelled }
        let grouped = Dictionary(grouping: open.compactMap { t in NoteTodo.group(t, today: today).map { ($0, t) } }, by: \.0)
            .mapValues { $0.map(\.1).sorted(by: NoteTodo.compare) }
        let hidden = open.count - grouped.values.reduce(0) { $0 + $1.count }
        let doneToday = all.filter { $0.done && $0.doneDate == today }
        List {
            if grouped.isEmpty {
                Text("没有未完成的待办。在笔记里写「- [ ] 事项 📅 2026-12-10」，或者在待办后面输入 @明天 选日期，就会出现在这里。")
                    .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
            }
            ForEach(NoteTodo.Group.allCases, id: \.self) { g in
                if let list = grouped[g] { section(g.rawValue, g.label, list, color: g == .overdue ? .red : g == .today ? .orange : nil) }
            }
            if !doneToday.isEmpty { section("done", "今天完成", doneToday, color: nil) }
            if hidden > 0 {
                Text("另有 \(hidden) 条还没到开始日期（🛫）").appFont(.footnote).foregroundStyle(Theme.tertiaryInk)
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("待办")
        .refreshable { if cloud.isActive { await notes.sync() } else { notes.reload() } }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Toggle(isOn: $reminders) { Label("到期提醒（上午 9 点）", systemImage: "bell") }
                    if cloud.isActive {
                        Button("在日历里显示到期日…", systemImage: "calendar.badge.plus") { showFeed = true }
                    }
                } label: { Image(systemName: "ellipsis.circle") }
            }
        }
        .onChange(of: reminders) {
            if reminders { TodoReminders.requestAuthorization() }
            TodoReminders.reschedule(all)
        }
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            if let e = editing {
                let t = e.0, f = e.1
                TaskDateSheet(title: (NoteTodo.fieldName[f] ?? "到期") + "日期", date: t.date(f), canClear: t.date(f) != nil) { v in
                    act { try notes.setTaskDate(t, f, v) }
                }
            }
        }
        .sheet(isPresented: $showFeed) { TodoFeedSheet() }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
    }

    @ViewBuilder
    private func section(_ key: String, _ label: String, _ list: [NoteTodo.Task], color: Color?) -> some View {
        let isClosed = closed.contains(key)
        Section {
            if !isClosed {
                ForEach(list) { t in
                    TodoRow(task: t, today: today,
                            onToggle: { act { try notes.toggleTask(t) } },
                            onDate: { editing = (t, .due) },
                            onOpen: { open(t) })
                }
            }
        } header: {
            Button {
                var c = closed
                if c.contains(key) { c.remove(key) } else { c.insert(key) }
                closedRaw = c.sorted().joined(separator: ",")
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: isClosed ? "chevron.right" : "chevron.down").font(.caption2.weight(.semibold))
                    Text(label).foregroundStyle(color ?? Theme.secondaryInk)
                    Spacer()
                    Text("\(list.count)").foregroundStyle(Theme.tertiaryInk)
                }
            }
            .buttonStyle(.plain)
        }
    }

    private func open(_ t: NoteTodo.Task) {
        let text = notes.read(t.path)
        let lines = text.components(separatedBy: "\n")
        let line = t.line < lines.count && lines[t.line].hasPrefix(t.raw) ? t.line : (lines.firstIndex { $0.hasPrefix(t.raw) } ?? 0)
        notes.pendingOffset[t.path] = lines.prefix(line).reduce(0) { $0 + ($1 as NSString).length + 1 }
        path.append(.note(t.path))
    }

    private func act(_ f: () throws -> Void) {
        do { try f() } catch { errorText = error.localizedDescription }
    }
}

struct TodoRow: View {
    let task: NoteTodo.Task
    let today: String
    var onToggle: () -> Void
    var onDate: () -> Void
    var onOpen: () -> Void
    var showPath = true

    var body: some View {
        let t = task
        let finished = t.done || t.cancelled
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Button(action: onToggle) {
                Image(systemName: t.done ? "checkmark.circle.fill" : "circle")
                    .font(.title3)
                    .foregroundStyle(t.done ? Color.accentColor : Theme.tertiaryInk)
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(t.done ? "取消完成" : "完成")
            VStack(alignment: .leading, spacing: 4) {
                Text((t.priority.flatMap { NoteTodo.prioritySign[$0] }.map { $0 + " " } ?? "") + TodoRow.plain(t.text))
                    .appFont(.body)
                    .foregroundStyle(finished ? Theme.tertiaryInk : Theme.ink)
                    .strikethrough(finished)
                HStack(spacing: 8) {
                    if let d = t.due {
                        let late = !finished && d < today, now = !finished && d == today
                        Button(action: onDate) {
                            Text("📅 " + NoteTodo.relDate(d, today: today))
                                .font(.caption)
                                .padding(.horizontal, 6).padding(.vertical, 1)
                                .foregroundStyle(late ? Color.red : now ? Color.orange : Theme.secondaryInk)
                                .background((late ? Color.red : now ? Color.orange : Color.gray).opacity(0.12), in: RoundedRectangle(cornerRadius: 5))
                        }
                        .buttonStyle(.borderless)
                    }
                    if let s = t.scheduled { Text("⏳ " + NoteTodo.relDate(s, today: today)).font(.caption).foregroundStyle(Theme.tertiaryInk) }
                    if let r = t.recurrence { Label(r, systemImage: "repeat").font(.caption).foregroundStyle(Theme.tertiaryInk).lineLimit(1) }
                    if showPath { Text(NotePaths.baseName(t.path)).font(.caption).foregroundStyle(Theme.tertiaryInk).lineLimit(1) }
                }
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .onTapGesture(perform: onOpen)
        .swipeActions(edge: .leading) {
            Button { onDate() } label: { Label("到期日", systemImage: "calendar") }.tint(.orange)
        }
    }

    /// [[链接|别名]] 显示成文字
    static func plain(_ text: String) -> String {
        var s = text.replacingOccurrences(of: #"!?\[\[([^\]|]+)\|([^\]]+)\]\]"#, with: "$2", options: .regularExpression)
        s = s.replacingOccurrences(of: #"!?\[\[([^\]]+)\]\]"#, with: "$1", options: .regularExpression)
        return s.isEmpty ? "（空）" : s
    }
}

// MARK: - 选日期

/// SwiftUI 用：图形日历 + 快捷按钮（今天、明天、下周一）+ 去掉
struct TaskDateSheet: View {
    let title: String
    let date: String?
    let canClear: Bool
    let onPick: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var value = Date()

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                HStack {
                    ForEach(["今天", "明天", "周五", "下周一"], id: \.self) { w in
                        Button(w) {
                            if let d = NoteTodo.dateFromWord(w, today: NoteTodo.today()) { onPick(d); dismiss() }
                        }
                        .buttonStyle(.bordered)
                    }
                }
                DatePicker(title, selection: $value, displayedComponents: .date)
                    .datePickerStyle(.graphical)
                    .environment(\.locale, Locale(identifier: "zh_CN"))
                Spacer(minLength: 0)
            }
            .padding()
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("确定") { onPick(NoteTodo.today(value)); dismiss() }.bold() }
                if canClear {
                    ToolbarItem(placement: .bottomBar) { Button("去掉日期", role: .destructive) { onPick(nil); dismiss() } }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .onAppear { value = date.flatMap { NoteTodo.localDate($0) } ?? Date() }
    }
}

/// 编辑器（UIKit）里点日期标签、工具条「到期日」时弹出
final class TaskDatePickerController: UIHostingController<AnyView> {
    init(title: String, date: Date, canClear: Bool, onPick: @escaping (Date?) -> Void) {
        let d = NoteTodo.today(date)
        super.init(rootView: AnyView(EmptyView()))
        rootView = AnyView(TaskDateSheet(title: title, date: canClear ? d : nil, canClear: canClear) { v in
            onPick(v.flatMap { NoteTodo.localDate($0) })
        })
        if let sheet = sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            sheet.prefersGrabberVisible = true
        }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
}

// MARK: - 阅读模式里的 ```tasks 查询块

enum TodoQueryRender {
    private static let fence = try! NSRegularExpression(pattern: #"^```tasks[ \t]*\n([\s\S]*?)\n?^```[ \t]*$"#, options: [.anchorsMatchLines])

    /// 把 ```tasks 代码块换成查询结果（Markdown 列表）
    static func expand(_ text: String, tasks: () -> [NoteTodo.Task]) -> String {
        let ns = text as NSString
        let ms = fence.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !ms.isEmpty else { return text }
        let all = tasks()
        let today = NoteTodo.today()
        var out = "", last = 0
        for m in ms {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            out += render(NoteTodo.runQuery(all, ns.substring(with: m.range(at: 1)), today: today), today: today)
            last = m.range.location + m.range.length
        }
        return out + ns.substring(from: last)
    }

    static func render(_ r: (tasks: [NoteTodo.Task], total: Int, errors: [String]), today: String) -> String {
        var lines = ["> **待办查询** · \(r.total) 条" + (r.tasks.count < r.total ? "，显示 \(r.tasks.count) 条" : ""), ">"]
        if r.tasks.isEmpty { lines.append("> 没有符合条件的待办") }
        for t in r.tasks {
            var meta: [String] = []
            if let d = t.due {
                let s = "📅 " + NoteTodo.relDate(d, today: today)
                meta.append(!t.done && d < today ? "**\(s)**" : s)
            }
            if let s = t.scheduled { meta.append("⏳ " + NoteTodo.relDate(s, today: today)) }
            if let rr = t.recurrence { meta.append("🔁 " + rr) }
            let target = t.path.hasSuffix(".md") ? String(t.path.dropLast(3)) : t.path
            let enc = target.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
            meta.append("[\(NotePaths.baseName(t.path))](ardelva-note:\(enc))")
            let box = t.done ? "☑︎" : "☐"
            let prio = t.priority.flatMap { NoteTodo.prioritySign[$0] }.map { $0 + " " } ?? ""
            lines.append("> - \(box) \(prio)\(TodoRow.plain(t.text)) · " + meta.joined(separator: " · "))
        }
        if !r.errors.isEmpty { lines += [">", "> 看不懂的条件（已忽略）：" + r.errors.joined(separator: "；")] }
        return lines.joined(separator: "\n")
    }
}

// MARK: - 日历订阅（云端模式）

struct TodoFeedSheet: View {
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss
    @State private var url: String?
    @State private var loaded = false
    @State private var errorText: String?

    private struct Feed: Decodable { var url: String? }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("有到期日、没完成的待办会作为全天事件出现在日历里（只读，完成后自动消失）。")
                        .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
                }
                if let errorText { Text(errorText).foregroundStyle(.red).appFont(.footnote) }
                if !loaded {
                    ProgressView()
                } else if let url {
                    Section {
                        Text(url).font(.footnote.monospaced()).textSelection(.enabled)
                        if let w = URL(string: url.replacingOccurrences(of: "^https?:", with: "webcal:", options: .regularExpression)) {
                            Link(destination: w) { Label("在「日历」里订阅", systemImage: "calendar.badge.plus") }
                        }
                        Button { UIPasteboard.general.string = url } label: { Label("复制地址", systemImage: "doc.on.doc") }
                    } footer: {
                        Text("也可以在「设置 → 日历 → 账户 → 添加账户 → 其他 → 添加已订阅的日历」粘贴地址；Google 日历网页版在「其他日历 → 通过网址添加」。地址里带有密钥，泄露了就重新生成，旧地址立即失效。")
                    }
                    Section {
                        Button("重新生成地址", systemImage: "arrow.clockwise") { run("POST") }
                        Button("停用", systemImage: "xmark.circle", role: .destructive) { run("DELETE") }
                    }
                } else {
                    Button { run("POST") } label: { Label("生成订阅地址", systemImage: "calendar.badge.plus") }
                }
            }
            .navigationTitle("在日历里显示到期日")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            .task { await load("GET") }
        }
    }

    private func run(_ method: String) { Task { await load(method) } }

    private func load(_ method: String) async {
        guard let api = cloud.api else { errorText = "没有连接服务器"; loaded = true; return }
        do {
            let r: Feed = try await api.request(method, "/notes/tasks/feed")
            url = r.url
            errorText = nil
        } catch {
            errorText = error.localizedDescription
        }
        loaded = true
    }
}

// MARK: - 到期提醒（本机通知）

enum TodoReminders {
    static let enabledKey = "notes.todoReminders"
    private static let prefix = "ardelva.todo."
    /// 提醒时间：到期那天上午 9 点；已经过了的不提醒
    static let hour = 9

    static func requestAuthorization() {
        Task { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) }
    }

    /// 按当前的待办重排提醒（关掉时全部取消）。最多排 50 条最近的
    static func reschedule(_ tasks: [NoteTodo.Task]) {
        let center = UNUserNotificationCenter.current()
        let enabled = UserDefaults.standard.bool(forKey: enabledKey)
        center.getPendingNotificationRequests { reqs in
            center.removePendingNotificationRequests(withIdentifiers: reqs.map(\.identifier).filter { $0.hasPrefix(prefix) })
            guard enabled else { return }
            let now = Date()
            let upcoming = tasks.filter { !$0.done && !$0.cancelled && $0.due != nil }
                .compactMap { t -> (NoteTodo.Task, Date)? in
                    guard let d = t.due.flatMap({ NoteTodo.localDate($0) }),
                          let at = Calendar.current.date(bySettingHour: hour, minute: 0, second: 0, of: d), at > now else { return nil }
                    return (t, at)
                }
                .sorted { $0.1 < $1.1 }
                .prefix(50)
            for (t, at) in upcoming {
                let c = UNMutableNotificationContent()
                c.title = "今天到期：" + TodoRow.plain(t.text)
                c.body = NotePaths.baseName(t.path) + (t.recurrence.map { " · 🔁 \($0)" } ?? "")
                c.sound = .default
                c.userInfo = ["notePath": t.path]
                let comps = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: at)
                let id = prefix + String(NotesStore.sha256(Data("\(t.path)\n\(t.text)\n\(t.due ?? "")".utf8)).prefix(24))
                center.add(UNNotificationRequest(identifier: id, content: c, trigger: UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)))
            }
        }
    }
}
