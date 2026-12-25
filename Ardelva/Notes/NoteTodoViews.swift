import SwiftUI
import UIKit
import UserNotifications

// 待办：汇总页（已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期）、日期选择、阅读模式里的 ```tasks 查询块、
// 本机到期提醒。汇总页在「计划」标签页里（待办；今天只看近期的），到期日也显示在「计划 → 日历」（Views/CalendarViews.swift）。和网页 web/ui/notes/Todos.tsx 一致。

// MARK: - 汇总页

struct TodosView: View {
    @Binding var path: [NotesRoute]
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @AppStorage(TodoReminders.enabledKey) private var reminders = false

    @State private var planEnabled = false
    @State private var permissionDenied = false

    var mail = false
    @State private var selected: String?
    @State private var selection = ""
    @State private var assistant = false

    private func list(wide: Bool) -> some View {
        WebScreenView(path: mail ? "/plan/mail" : "/plan/todo", local: true, onOpenNote: { target in
            guard wide else { path.append(.note(target)); return }
            selected = target
            selection = ""
            if let offset = notes.pendingOffset[target] {
                let text = notes.read(target) as NSString
                if offset < text.length {
                    let line = text.substring(with: text.lineRange(for: NSRange(location: offset, length: 0)))
                    if let task = NoteTodo.parseLine(line.trimmingCharacters(in: .newlines)) {
                        selection = TodoRow.plain(task.text)
                    }
                }
            }
        })
    }

    var body: some View {
        GeometryReader { proxy in
            let wide = proxy.size.width >= 760
            HStack(spacing: 0) {
                list(wide: wide)
                if wide, let selected, notes.exists(selected) {
                    Divider()
                    VStack(spacing: 0) {
                        HStack {
                            Button { path.append(.note(selected)) } label: {
                                Label(NotePaths.baseName(selected), systemImage: "arrow.up.right.square").lineLimit(1)
                            }
                            Spacer()
                            Button { assistant.toggle() } label: { Label("助理", systemImage: "sparkles") }
                        }.padding()
                        Divider()
                        let _ = notes.contentVersion[selected]
                        let source = notes.read(selected)
                        ScrollView {
                            MarkdownView((source as NSString).substring(from: NoteProperties.split(source)?.end ?? 0))
                                .frame(maxWidth: .infinity, alignment: .leading).padding()
                        }.id(selected)
                        if assistant {
                            Divider()
                            NoteAgentSheet(path: selected, selection: selection, text: source, onClose: { assistant = false })
                                .id(selected + selection).frame(height: proxy.size.height * 0.5)
                        }
                    }.frame(width: proxy.size.width * 0.54)
                }
            }
        }
            .planTitle(mail ? "邮件" : "待办")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        if notes.deviceOnly && !mail {
                            Toggle(isOn: Binding(get: { planEnabled }, set: { value in
                                let account = notes.accountKey
                                Task { @MainActor in
                                    let allowed = value ? (try? await UNUserNotificationCenter.current()
                                        .requestAuthorization(options: [.alert, .sound])) == true : false
                                    guard notes.accountKey == account, notes.deviceOnly, cloud.isSignedIn else { return }
                                    permissionDenied = value && !allowed
                                    planEnabled = allowed
                                    DevicePlanAlerts.setEnabled(allowed, account: account)
                                    DevicePlanAlerts.refresh(notes, store: store, cloud: cloud)
                                }
                            })) { Label("本机日程与跟进提醒", systemImage: "bell.badge") }
                            if permissionDenied {
                                Button("通知未授权，打开设置") {
                                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                                }
                            }
                        }
                        Toggle(isOn: $reminders) { Label("到期提醒（上午 9 点）", systemImage: "bell") }
                    } label: { Image(systemName: "ellipsis.circle") }
                }
            }
            .task(id: notes.accountKey) {
                planEnabled = DevicePlanAlerts.enabled(notes.accountKey)
                let settings = await UNUserNotificationCenter.current().notificationSettings()
                permissionDenied = settings.authorizationStatus == .denied
            }
            .onChange(of: reminders) {
                if reminders { TodoReminders.requestAuthorization() }
                TodoReminders.reschedule(notes.allTasks(excluding: NoteTemplates.settings(store.settings).templateFolder))
                // 两种提醒共用 iOS 的 64 条上限：到期提醒开关变了，本机日程提醒要按新的配额重排
                DevicePlanAlerts.refresh(notes, store: store, cloud: cloud)
            }
    }
}

/// 待办分组（放在 List 里）。only 为空时是全部分组（「计划 → 待办」）；「计划 → 今天」只给 已过期 / 今天 / 明天，不能折叠
struct TodoSections: View {
    @Binding var path: [NotesRoute]
    var only: Set<NoteTodo.Group>?
    @AppStorage("planTab") private var tab = PlanTab.today
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @AppStorage("notes.todoClosed") private var closedRaw = "later,nodate"
    @State private var errorText: String?
    @State private var editing: (NoteTodo.Task, NoteTodo.DateField)?

    private var today: String { NoteTodo.today() }
    private var closed: Set<String> { only == nil ? Set(closedRaw.split(separator: ",").map(String.init)) : [] }

    var body: some View {
        let all = notes.allTasks(excluding: NoteTemplates.settings(store.settings).templateFolder)
        let today = self.today
        let open = all.filter { !$0.done && !$0.cancelled }
        let grouped = Dictionary(grouping: open.compactMap { t in NoteTodo.group(t, today: today).map { ($0, t) } }, by: \.0)
            .mapValues { $0.map(\.1).sorted(by: NoteTodo.compare) }
        let shown = grouped.filter { only?.contains($0.key) ?? true }
        let rest = grouped.filter { !(only?.contains($0.key) ?? true) }.values.reduce(0) { $0 + $1.count }
        let hidden = open.count - grouped.values.reduce(0) { $0 + $1.count }
        let doneToday = all.filter { $0.done && $0.doneDate == today }
        Group {
            if shown.isEmpty {
                Section {
                    Group {
                        if only != nil && rest > 0 {
                            Text("今天和明天没有要办的事。之后还有 [\(rest) 条](ardelva://plan/todo)。")
                                .environment(\.openURL, OpenURLAction { _ in
                                    tab = .todo
                                    return .handled
                                })
                        } else {
                            Text(only == nil
                                 ? String(localized: "暂无待办。在笔记里写「- [ ] 交报价单」即可添加。")
                                 : String(localized: "今天和明天没有要办的事。"))
                        }
                    }
                    .appFont(.subheadline).foregroundStyle(Theme.secondaryInk)
                } header: {
                    if only != nil { Text("待办") }
                }
            }
            ForEach(NoteTodo.Group.allCases, id: \.self) { g in
                if let list = shown[g] { section(g.rawValue, only == nil ? g.label : String(localized: "待办 · \(g.label)"), list, color: g == .overdue ? Theme.danger : g == .today ? Theme.warn : nil) }
            }
            if !doneToday.isEmpty { section("done", only == nil ? String(localized: "今天完成") : String(localized: "待办 · 今天完成"), doneToday, color: nil) }
            if only == nil, hidden > 0 {
                Text("另有 \(hidden) 条还没到开始日期（🛫）").appFont(.footnote).foregroundStyle(Theme.tertiaryInk)
            }
        }
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            if let e = editing {
                let t = e.0, f = e.1
                TaskDateSheet(title: NoteTodo.dateTitle(f), date: t.date(f), canClear: t.date(f) != nil) { v in
                    act { try notes.setTaskDate(t, f, v) }
                }
            }
        }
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
                            onOpen: { open(t) },
                            onSetDue: { v in act { try notes.setTaskDate(t, .due, v) } })
                        .tag(t.id)
                }
            }
        } header: {
            Button {
                guard only == nil else { return }
                var c = closed
                if c.contains(key) { c.remove(key) } else { c.insert(key) }
                closedRaw = c.sorted().joined(separator: ",")
            } label: {
                HStack(spacing: 4) {
                    if only == nil { Image(systemName: isClosed ? "chevron.right" : "chevron.down").appFont(.caption2, weight: .semibold) }
                    Text(label).foregroundStyle(color ?? Theme.secondaryInk)
                    Spacer()
                    Text("\(list.count)").foregroundStyle(Theme.tertiaryInk)
                }
            }
            .buttonStyle(.plain)
        }
    }

    private func open(_ t: NoteTodo.Task) {
        path.append(.note(notes.openTarget(t)))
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
    /// 直接改到期日（右键菜单、悬停按钮的「今天 / 明天 / 本周末 / 下周一 / 去掉日期」）；nil 时只能用 onDate 选日期
    var onSetDue: ((String?) -> Void)? = nil
    @Environment(\.horizontalSizeClass) private var hsize
    @State private var hovering = false

    /// Mac 上单击选中（键盘可以上下移、空格勾掉），双击打开所在笔记，和「提醒事项」一样；手机、iPad 点一下打开
    #if targetEnvironment(macCatalyst)
    static let openTaps = 2
    #else
    static let openTaps = 1
    #endif

    /// 改期的快捷选项：(显示, 日期)
    struct QuickDate: Hashable { let label: String; let date: String }
    static func quickDates(today: String) -> [QuickDate] {
        let words: [(String, String)] = [(String(localized: "今天"), "今天"), (String(localized: "明天"), "明天"),
                                         (String(localized: "本周末"), "周六"), (String(localized: "下周一"), "下周一")]
        return words.compactMap { w in NoteTodo.dateFromWord(w.1, today: today).map { QuickDate(label: w.0, date: $0) } }
    }

    /// 改期菜单的内容（右键菜单和悬停按钮共用）
    @ViewBuilder private var rescheduleItems: some View {
        if let onSetDue {
            ForEach(TodoRow.quickDates(today: today), id: \.label) { q in
                Button { onSetDue(q.date) } label: {
                    Text(verbatim: "\(q.label)  ·  \(NoteTodo.localDate(q.date)?.formatted(.dateTime.month().day().weekday(.abbreviated)) ?? q.date)")
                }
                .disabled(task.due == q.date)
            }
        }
        Button(action: onDate) { Label("选日期…", systemImage: "calendar") }
        if task.due != nil, let onSetDue {
            Button(role: .destructive) { onSetDue(nil) } label: { Label("去掉日期", systemImage: "calendar.badge.minus") }
        }
    }

    var body: some View {
        let t = task
        let finished = t.done || t.cancelled
        let inlineMail = hsize != .regular && NoteTodo.mailTarget(t.text, in: t.path) != nil
        let title = (t.priority.flatMap { NoteTodo.prioritySign[$0] }.map { $0 + " " } ?? "") + TodoRow.plain(t.text)
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Button(action: onToggle) {
                Image(systemName: t.done ? "checkmark.circle.fill" : "circle")
                    .appFont(.body)
                    .foregroundStyle(t.done ? Color.accentColor : Theme.tertiaryInk)
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(t.done ? String(localized: "取消完成") : String(localized: "完成"))
            VStack(alignment: .leading, spacing: 4) {
                let stamp = [t.due.map { "📅 " + NoteTodo.relDate($0, today: today) }, showPath ? NotePaths.baseName(t.path) : nil].compactMap { $0 }.joined(separator: "  ")
                (Text(title) + Text(inlineMail ? "  " + stamp : "").font(Typography.font(.caption)).foregroundColor(Theme.tertiaryInk))
                    // 比正文小一档（15），和内置网页的待办页一样大（embed.css）
                    .appFont(.subheadline)
                    .foregroundStyle(finished ? Theme.tertiaryInk : Theme.ink)
                    .strikethrough(finished)
                HStack(spacing: 8) {
                    if !inlineMail, let d = t.due {
                        let late = !finished && d < today, now = !finished && d == today
                        Button(action: onDate) {
                            Text("📅 " + NoteTodo.relDate(d, today: today))
                                .appFont(.caption)
                                .padding(.horizontal, 6).padding(.vertical, 1)
                                .foregroundStyle(late ? Theme.danger : now ? Theme.warn : Theme.secondaryInk)
                                .background((late ? Theme.danger : now ? Theme.warn : Color.gray).opacity(0.12), in: RoundedRectangle(cornerRadius: Theme.Radius.xs))
                        }
                        .buttonStyle(.borderless)
                    }
                    if let s = t.scheduled { Text("⏳ " + NoteTodo.relDate(s, today: today)).appFont(.caption).foregroundStyle(Theme.tertiaryInk) }
                    if let r = t.recurrence {
                        // 图标和文字挨着（Label 的间距太大，看着像两项），和内置网页的「⇄ 每周五」一样
                        HStack(spacing: 2) { Image(systemName: "repeat").imageScale(.small); Text(NoteTodo.recurrenceLabel(r)) }
                            .appFont(.caption).foregroundStyle(Theme.tertiaryInk).lineLimit(1)
                    }
                    if showPath && !inlineMail { Text(NotePaths.baseName(t.path)).appFont(.caption).foregroundStyle(Theme.tertiaryInk).lineLimit(1) }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture(count: TodoRow.openTaps, perform: onOpen)
            // 列表分隔线从标题那一列开始。不写的话系统会挑行里的某段文字对齐，带重复规则的行分隔线从「每周五」开始
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
            Spacer(minLength: 0)
            if hsize == .regular, onSetDue != nil, hovering, !finished {
                // 宽屏（iPad、Mac）鼠标移上来时右边出一个改期按钮
                Menu { rescheduleItems } label: {
                    Image(systemName: "calendar.badge.clock").foregroundStyle(Theme.secondaryInk)
                }
                .buttonStyle(.borderless)
                .fixedSize()
                .accessibilityLabel("改期")
            }
        }
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .contextMenu {
            Button(action: onToggle) {
                if t.done { Label("取消完成", systemImage: "circle") } else { Label("完成", systemImage: "checkmark.circle") }
            }
            Menu { rescheduleItems } label: { Label("改期", systemImage: "calendar.badge.clock") }
            Divider()
            Button(action: onOpen) { Label("打开所在笔记", systemImage: "doc.text") }
            Button { UIPasteboard.general.string = TodoRow.plain(t.text) } label: { Label("拷贝", systemImage: "doc.on.doc") }
        }
        .modifier(TaskDrag(text: TodoRow.plain(t.text), on: hsize == .regular))
        // 同「提醒事项」/ Things：右滑勾掉（滑到底直接完成），左滑改期（明天、选日期）
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button(action: onToggle) {
                if t.done { Label("取消完成", systemImage: "arrow.uturn.backward") } else { Label("完成", systemImage: "checkmark") }
            }
            .tint(Theme.ok)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(action: onDate) { Label("选日期", systemImage: "calendar") }.tint(Theme.warn)
            if let onSetDue, !finished, let tomorrow = NoteTodo.dateFromWord("明天", today: today), t.due != tomorrow {
                Button { onSetDue(tomorrow) } label: { Label("明天", systemImage: "sunrise") }.tint(Theme.action)
            }
        }
    }

    /// [[链接|别名]] 显示成文字
    static func plain(_ text: String) -> String {
        var s = text.replacingOccurrences(of: #"!?\[\[([^\]|]+)\|([^\]]+)\]\]"#, with: "$2", options: .regularExpression)
        s = s.replacingOccurrences(of: #"!?\[\[([^\]]+)\]\]"#, with: "$1", options: .regularExpression)
        return s.isEmpty ? String(localized: "（空）") : s
    }
}

/// 待办列表的键盘操作：↑↓ 选（List 自带），空格勾掉 / 取消，回车打开所在笔记（同「提醒事项」）
struct TaskKeys: ViewModifier {
    @Binding var selection: String?
    @Binding var path: [NotesRoute]
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @State private var errorText: String?

    func body(content: Content) -> some View {
        content
            .onKeyPress(keys: [.space, .return]) { press in
                guard let id = selection,
                      let t = notes.allTasks(excluding: NoteTemplates.settings(store.settings).templateFolder).first(where: { $0.id == id })
                else { return .ignored }
                if press.key == .space {
                    do { try notes.toggleTask(t) } catch { errorText = error.localizedDescription }
                } else {
                    path.append(.note(notes.openTarget(t)))
                }
                return .handled
            }
            .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
    }
}

/// 勾掉、改期后底下出一条提示，5 秒内可以「撤销」；完成时轻触反馈（同网页的提示条）
struct TaskUndoBar: ViewModifier {
    /// 打开了笔记就不显示（⌘Z 留给编辑器）
    var active = true
    @Environment(NotesStore.self) private var notes
    @State private var errorText: String?

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .bottom) {
                ZStack {
                    if active, let u = notes.lastTaskUndo {
                        HStack(spacing: 14) {
                            Text(u.message).appFont(.subheadline).foregroundStyle(.white).lineLimit(1)
                            Button {
                                do { try notes.undoTask(u) } catch { errorText = error.localizedDescription }
                            } label: {
                                Text("撤销").appFont(.subheadline, weight: FontWeight.semibold).foregroundStyle(Color.accentColor)
                            }
                            .buttonStyle(.plain)
                            .keyboardShortcut("z", modifiers: .command)
                        }
                        .padding(.horizontal, 18).padding(.vertical, 12)
                        .background(Capsule().fill(Color.black.opacity(0.86)))
                        .shadow(color: .black.opacity(0.18), radius: 10, y: 4)
                        .padding(.horizontal, 24).padding(.bottom, 18)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                        .id(u.id)
                    }
                }
                .animation(.snappy, value: notes.lastTaskUndo?.id)
            }
            .sensoryFeedback(trigger: notes.lastTaskUndo) { _, new in
                guard let new else { return nil }
                return new.completed ? .success : .selection
            }
            .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
                Button("好", role: .cancel) {}
            } message: { Text(errorText ?? "") }
    }
}

/// 灵感和计划共用识别、批量写入和日程确认。取消或权限失败后，重试原文只继续未保存的日程。
@MainActor @Observable
final class PlanCapture {
    struct Preview: Identifiable {
        let id = UUID()
        let draft: CalendarEventDraft
    }

    private var source: String?
    private var remaining: [CalendarEventDraft] = []
    private var saved = false
    var preview: Preview?
    var notice: String?

    func schedule(_ body: String, notes: NotesStore, settings: NoteTemplates.Settings,
                  allowLocal: Bool = false, validate: () async throws -> Bool) async throws {
        let session = notes.library.session
        let api = notes.cloudAPI
        func current() -> Bool {
            !Task.isCancelled && session == notes.library.session && api?.token == notes.cloudAPI?.token
        }
        if source != body {
            let plan: (tasks: [CalendarEventDraft.PlannedTask], events: [CalendarEventDraft])
            if let api {
                plan = try await CalendarEventDraft.inspirationPlan(api: api, store: EventKitService.shared.store, text: body)
            } else if allowLocal {
                if NoteTodo.hasClockTime(body) {
                    plan = ([], [.local(body)])
                } else {
                    let task = Self.parse(body, today: NoteTodo.today())
                    guard !task.text.isEmpty else { return }
                    plan = ([.init(text: task.text, due: task.due)], [])
                }
            } else {
                throw CloudError.notConfigured
            }
            guard current(), try await validate(), current() else { return }
            if !plan.tasks.isEmpty {
                try await notes.addPlannedTasks(plan.tasks, settings)
                guard current() else { return }
                notice = plan.tasks.count == 1 ? String(localized: "已添加待办") + " · " + plan.tasks[0].text
                    : String(localized: "已添加 \(plan.tasks.count) 条待办")
            }
            source = body
            remaining = plan.events
            if remaining.isEmpty { return }
        }
        guard let draft = remaining.first else { notice = String(localized: "已添加到计划"); return }
        preview = Preview(draft: draft)
    }

    func savedEvent(_ item: Preview) {
        guard preview?.id == item.id, !remaining.isEmpty else { return }
        remaining.removeFirst()
        saved = true
        notice = String(localized: "已添加日程")
    }

    func dismissed() {
        guard saved else { return }
        saved = false
        if let next = remaining.first { preview = Preview(draft: next) }
    }

    func finishInput(_ body: String) -> Bool {
        guard source == body, remaining.isEmpty else { return false }
        source = nil
        return true
    }

    /// 去掉末尾「@词」后的文字和解析出的日期；没写 @ 时句子里的「后天」「周五」也算（原文不动，同网页和服务器）
    static func parse(_ raw: String, today: String) -> (text: String, due: String?) {
        var words = raw.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: " ")
        if let last = words.last, last.hasPrefix("@"), let d = NoteTodo.dateFromWord(String(last.dropFirst()), today: today) {
            words.removeLast()
            return (words.joined(separator: " ").trimmingCharacters(in: .whitespaces), d)
        }
        let t = words.joined(separator: " ").trimmingCharacters(in: .whitespaces)
        return (t, NoteTodo.dueInText(t, today: today))
    }

}

struct PlanEventSheets: ViewModifier {
    @Bindable var capture: PlanCapture
    var onDismiss: () -> Void = {}

    func body(content: Content) -> some View {
        content.sheet(item: $capture.preview, onDismiss: {
            capture.dismissed()
            onDismiss()
        }) { item in
            // 日程建在 Ardelva 日历里（设备上的笔记库，同步到服务器）；连着系统日历时，系统日历通过 CalDAV 读到
            NavigationStack {
                WebScreenView(path: item.draft.occurrencePath, local: true, onSaved: { capture.savedEvent(item) })
            }
            .presentationBackground(Theme.canvas)
            #if targetEnvironment(macCatalyst)
            .frame(minWidth: 560, idealWidth: 600, minHeight: 680, idealHeight: 760)
            #endif
        }
    }
}

struct TaskQuickAdd: View {
    var autoFocus = false
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @State private var text = ""
    @State private var capture = PlanCapture()
    @State private var busy = false
    @State private var errorText: String?
    @FocusState private var focused: Bool

    static func bar(autoFocus: Bool = false) -> some View {
        TaskQuickAdd(autoFocus: autoFocus)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: Theme.Radius.lg).fill(Theme.card))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg).stroke(Theme.hairline, lineWidth: 0.5))
            .padding(.horizontal, 16).padding(.top, 10).padding(.bottom, 4)
    }

    private var input: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        HStack(spacing: 10) {
            if busy {
                ProgressView().controlSize(.small)
            } else {
                Button { Task { await add() } } label: {
                    Image(systemName: "plus.circle.fill").appFont(.title3)
                }
                .accessibilityLabel("新建待办或日程")
                .disabled(input.isEmpty)
            }
            TextField("添加待办或日程…", text: $text)
                .focused($focused)
                .submitLabel(.done)
                .onSubmit { Task { await add() } }
                .disabled(busy)
            if let notice = capture.notice {
                Text(notice).appFont(.caption).foregroundStyle(Theme.ok).lineLimit(1)
                    .task(id: notice) {
                        try? await Task.sleep(for: .seconds(3))
                        if !Task.isCancelled { capture.notice = nil }
                    }
            }
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
        .modifier(PlanEventSheets(capture: capture) {
            if capture.finishInput(input) { text = "" }
        })
        .onChange(of: notes.library.session) {
            capture = PlanCapture()
            text = ""
        }
        .task {
            guard autoFocus else { return }
            try? await Task.sleep(for: .milliseconds(350))
            focused = true
        }
    }

    private func add() async {
        let body = input
        guard !busy, !body.isEmpty else { return }
        busy = true
        defer { busy = false }
        do {
            try await capture.schedule(body, notes: notes, settings: NoteTemplates.settings(store.settings), allowLocal: true) {
                input == body
            }
            if capture.finishInput(body) { text = ""; focused = true }
        } catch {
            errorText = error.localizedDescription
        }
    }
}

/// 宽屏上待办可以拖到日历的时间格里排时间（CalendarViews 的 TimeGrid 接收文字）；手机上长按留给右键菜单
private struct TaskDrag: ViewModifier {
    let text: String
    let on: Bool
    func body(content: Content) -> some View {
        if on { content.draggable(text) } else { content }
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
                        Button(NoteTodo.displayWord(w)) {
                            if let d = NoteTodo.dateFromWord(w, today: NoteTodo.today()) { onPick(d); dismiss() }
                        }
                        .buttonStyle(.bordered)
                    }
                }
                DatePicker(title, selection: $value, displayedComponents: .date)
                    .datePickerStyle(.graphical)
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
        var lines = ["> " + (r.tasks.count < r.total ? String(localized: "**待办查询** · \(r.total) 条，显示 \(r.tasks.count) 条") : String(localized: "**待办查询** · \(r.total) 条")), ">"]
        if r.tasks.isEmpty { lines.append("> " + String(localized: "没有符合条件的待办")) }
        for t in r.tasks {
            var meta: [String] = []
            if let d = t.due {
                let s = "📅 " + NoteTodo.relDate(d, today: today)
                meta.append(!t.done && d < today ? "**\(s)**" : s)
            }
            if let s = t.scheduled { meta.append("⏳ " + NoteTodo.relDate(s, today: today)) }
            if let rr = t.recurrence { meta.append("🔁 " + NoteTodo.recurrenceLabel(rr)) }
            let target = t.path.hasSuffix(".md") ? String(t.path.dropLast(3)) : t.path
            let enc = target.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
            meta.append("[\(NotePaths.baseName(t.path))](ardelva-note:\(enc))")
            let box = t.done ? "☑︎" : "☐"
            let prio = t.priority.flatMap { NoteTodo.prioritySign[$0] }.map { $0 + " " } ?? ""
            lines.append("> - \(box) \(prio)\(TodoRow.plain(t.text)) · " + meta.joined(separator: " · "))
        }
        if !r.errors.isEmpty { lines += [">", "> " + String(localized: "看不懂的条件（已忽略）：") + r.errors.joined(separator: String(localized: "；"))] }
        return lines.joined(separator: "\n")
    }
}

extension NotesStore {
    /// 点待办要打开的笔记：带「详情」链接的（邮件待办）直接打开详情页，否则打开待办所在的笔记并把光标放到那一行
    func openTarget(_ t: NoteTodo.Task) -> String {
        if let target = NoteTodo.mailTarget(t.text, in: t.path),
           let p = markdownPaths.first(where: { NotePaths.key($0) == NotePaths.key(target + ".md") || NotePaths.key($0) == NotePaths.key(target) }) {
            return p
        }
        prepareOpen(t)
        return t.path
    }

    /// 打开待办所在的笔记前调用：光标放到那一行
    func prepareOpen(_ t: NoteTodo.Task) {
        let lines = read(t.path).components(separatedBy: "\n")
        let line = t.line < lines.count && lines[t.line].hasPrefix(t.raw) ? t.line : (lines.firstIndex { $0.hasPrefix(t.raw) } ?? 0)
        pendingOffset[t.path] = lines.prefix(line).reduce(0) { $0 + ($1 as NSString).length + 1 }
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
                c.title = String(localized: "今天到期：\(TodoRow.plain(t.text))")
                c.body = NotePaths.baseName(t.path) + (t.recurrence.map { " · 🔁 \(NoteTodo.recurrenceLabel($0))" } ?? "")
                c.sound = .default
                c.userInfo = ["notePath": t.path]
                let comps = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: at)
                let id = prefix + String(NotesStore.sha256(Data("\(t.path)\n\(t.text)\n\(t.due ?? "")".utf8)).prefix(24))
                center.add(UNNotificationRequest(identifier: id, content: c, trigger: UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)))
            }
        }
    }
}


// Device-only libraries never register their content with the server scheduler.
@MainActor
enum DevicePlanAlerts {
    private static let prefix = "ardelva.plan."
    private static var worker: Task<Void, Never>?
    private struct Item: Decodable { let key: String; let at: Double }
    /// 查询参数里可以原样出现的字符（「+」会被当成空格，要编码，例如 Etc/GMT+8）
    static let queryValue = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_./")

    private static func preference(_ account: String) -> String {
        prefix + NotesStore.sha256(Data(account.utf8))
    }

    static func enabled(_ account: String) -> Bool {
        !account.isEmpty && UserDefaults.standard.bool(forKey: preference(account))
    }

    static func setEnabled(_ value: Bool, account: String) {
        UserDefaults.standard.set(value, forKey: preference(account))
    }

    static func refresh(_ notes: NotesStore, store: AppStore, cloud: CloudSession) {
        let previous = worker
        previous?.cancel()
        // Serialize replacements so a late add cannot undo sign-out or cancellation.
        worker = Task { @MainActor in
            await previous?.value
            guard !Task.isCancelled else { return }
            let center = UNUserNotificationCenter.current()
            let account = notes.accountKey
            let active = notes.deviceOnly && cloud.isSignedIn && enabled(account)
            if active { try? await Task.sleep(for: .milliseconds(250)) }
            guard !Task.isCancelled else { return }
            let pending = await center.pendingNotificationRequests()
            let owned = Set(pending.map(\.identifier).filter { $0.hasPrefix(prefix) })
            let permission = await center.notificationSettings().authorizationStatus
            guard !Task.isCancelled else { return }
            guard active, notes.accountKey == account, notes.deviceOnly, cloud.isSignedIn,
                  permission == .authorized || permission == .provisional else {
                center.removePendingNotificationRequests(withIdentifiers: Array(owned))
                let delivered = await center.deliveredNotifications()
                center.removeDeliveredNotifications(withIdentifiers: delivered.map { $0.request.identifier }.filter { $0.hasPrefix(prefix) })
                return
            }
            let now = Int64(Date().timeIntervalSince1970 * 1000)
            // 带上现在的时区：长期运行的 JSContext 不一定跟着系统换时区
            let tz = TimeZone.autoupdatingCurrent.identifier.addingPercentEncoding(withAllowedCharacters: DevicePlanAlerts.queryValue) ?? ""
            let reply = LocalNotesAPI.request(method: "GET", path: "/notes/_plan-alerts?now=\(now)&tz=\(tz)",
                                              body: nil, settings: LocalNotesAPI.settings(store.settings))
            let items = (try? JSONDecoder().decode([Item].self, from: Data(reply.body.utf8))) ?? []
            // Reserve room for the existing 50 due-date notifications when they are enabled.
            let limit = UserDefaults.standard.bool(forKey: TodoReminders.enabledKey) ? 12 : 50
            let available = max(0, min(limit, 62 - pending.count + owned.count))
            let upcoming = items.prefix(available).map { item in
                (prefix + NotesStore.sha256(Data((account + "\n" + item.key).utf8)), Date(timeIntervalSince1970: item.at / 1000))
            }
            center.removePendingNotificationRequests(withIdentifiers: Array(owned.subtracting(upcoming.map { $0.0 })))
            for (id, date) in upcoming where !owned.contains(id) && date > Date() {
                guard !Task.isCancelled, notes.accountKey == account, cloud.isSignedIn, notes.deviceOnly else { return }
                let content = UNMutableNotificationContent()
                content.title = "Ardelva"
                content.body = String(localized: "日程或待办提醒")
                content.sound = .default
                var utc = Calendar(identifier: .gregorian)
                utc.timeZone = TimeZone(secondsFromGMT: 0)!
                let parts = utc.dateComponents([.timeZone, .year, .month, .day, .hour, .minute, .second], from: date)
                let trigger = UNCalendarNotificationTrigger(dateMatching: parts, repeats: false)
                try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: trigger))
            }
        }
    }
}

// MARK: 重复规则的显示

extension NoteTodo {
    nonisolated(unsafe) private static var recurrenceLabels: [String: String] = [:]
    private static let recurrenceLock = NSLock()

    /// 重复规则按界面语言显示：「every week on Friday」→「每周五」/「Every Friday」，认不出的原样显示。
    /// 规则由 todo.parseRecurrence 解析，文字和网页的 recurrenceLabel（server/web/lib/todo.ts）一致
    static func recurrenceLabel(_ src: String) -> String {
        if let hit = recurrenceLock.withLock({ recurrenceLabels[src] }) { return hit }
        let text = parseRecurrence(src).map(recurrenceText) ?? src
        recurrenceLock.withLock { recurrenceLabels[src] = text }
        return text
    }

    private static func recurrenceText(_ r: Recurrence) -> String {
        let n = r.interval
        let zh = AppLanguage.current == .zh
        var cal = Calendar(identifier: .gregorian)
        cal.locale = Locale(identifier: Bundle.main.preferredLocalizations.first ?? "zh-Hans")
        let names = zh ? ["日", "一", "二", "三", "四", "五", "六"] : cal.standaloneWeekdaySymbols
        let days = (r.weekdays ?? []).filter { (0..<names.count).contains($0) }.map { names[$0] }.joined(separator: zh ? "、" : ", ")
        let text: String
        switch r.unit {
        case .day: text = n == 1 ? String(localized: "每天") : String(localized: "每 \(n) 天")
        case .week:
            if r.weekdays?.isEmpty ?? true { text = n == 1 ? String(localized: "每周") : String(localized: "每 \(n) 周") }
            else if n == 1 && r.weekdays == [1, 2, 3, 4, 5] { text = String(localized: "工作日") }
            else { text = n == 1 ? String(localized: "每周\(days)") : String(localized: "每 \(n) 周的周\(days)") }
        case .month:
            switch r.monthDay {
            case .none: text = n == 1 ? String(localized: "每月") : String(localized: "每 \(n) 个月")
            case .some(-1): text = n == 1 ? String(localized: "每月最后一天") : String(localized: "每 \(n) 个月的最后一天")
            case .some(let d): text = n == 1 ? String(localized: "每月 \(d) 日") : String(localized: "每 \(n) 个月的 \(d) 日")
            }
        case .year: text = n == 1 ? String(localized: "每年") : String(localized: "每 \(n) 年")
        }
        return r.whenDone ? String(localized: "\(text)（从完成日算）") : text
    }
}
