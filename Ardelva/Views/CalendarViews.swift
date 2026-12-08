import SwiftUI
import EventKit
import EventKitUI

// 日历页：读手机上的日历（iCloud，以及在「设置 → 日历 → 账户」里加过的 Google、飞书等），
// 查看、回复邀请、编辑都用系统自带的界面（EKEventViewController / EKEventEditViewController），
// 规则（邀请只能回复、重复事件选这一次还是以后所有）由系统处理。
// 服务器那边同步的日历（给网页和助理用）在网页的「设置 → 日历」里连接。
// 笔记里有到期日、没完成的待办也列在当天（可以直接勾掉，点一下打开所在笔记）。

@MainActor @Observable
final class CalendarAgendaModel {
    var status: EKAuthorizationStatus = EKEventStore.authorizationStatus(for: .event)
    var day: Date = Calendar.current.startOfDay(for: .now)
    var events: [EKEvent] = []
    let store = EventKitService.shared.store
    @ObservationIgnored private var observer: NSObjectProtocol?

    var authorized: Bool { status == .fullAccess }

    func start() async {
        if status == .notDetermined {
            _ = try? await store.requestFullAccessToEvents()
            status = EKEventStore.authorizationStatus(for: .event)
        }
        if observer == nil {
            // 在别处（系统日历、同步）改了也跟着刷新
            observer = NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: store, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.reload() }
            }
        }
        reload()
    }

    func reload() {
        guard authorized else { events = []; return }
        let cal = Calendar.current
        guard let end = cal.date(byAdding: .day, value: 1, to: day) else { return }
        let pred = store.predicateForEvents(withStart: day, end: end, calendars: nil)
        events = store.events(matching: pred).sorted { a, b in
            if a.isAllDay != b.isAllDay { return a.isAllDay }
            return a.startDate < b.startDate
        }
    }

    func select(_ d: Date) {
        day = Calendar.current.startOfDay(for: d)
        reload()
    }
}

struct CalendarAgendaView: View {
    @State private var model = CalendarAgendaModel()
    @State private var sheet: CalendarSheet?
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @State private var editingDue: NoteTodo.Task?
    @State private var errorText: String?

    /// 这一天到期、没完成的待办
    private var dues: [NoteTodo.Task] {
        let day = NoteTodo.today(model.day)
        return notes.allTasks(excluding: NoteTemplates.settings(store.settings).templateFolder)
            .filter { !$0.done && !$0.cancelled && $0.due == day }
            .sorted(by: NoteTodo.compare)
    }

    enum CalendarSheet: Identifiable {
        case view(EKEvent)
        /// 新建：手动填写，或带着助理填好的内容
        case new(CalendarEventDraft?)
        /// 用一句话描述，让助理填写
        case assist
        var id: String {
            switch self {
            case .view(let e): return "v-\(e.eventIdentifier ?? "")-\(e.startDate.timeIntervalSince1970)"
            case .new(let d): return d == nil ? "new" : "new-draft"
            case .assist: return "assist"
            }
        }
    }

    var body: some View {
        Group {
            switch model.status {
            case .fullAccess:
                content
            case .notDetermined:
                ProgressView()
            default:
                denied
            }
        }
        .navigationTitle("日历")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if model.authorized {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button("今天") { model.select(.now) }
                    if notes.cloudAPI != nil {
                        Menu {
                            Button { sheet = .assist } label: { Label("助理填写", systemImage: "sparkles") }
                            Button { sheet = .new(nil) } label: { Label("手动填写", systemImage: "square.and.pencil") }
                        } label: { Image(systemName: "plus") }
                            .accessibilityLabel("新建日程")
                    } else {
                        Button { sheet = .new(nil) } label: { Image(systemName: "plus") }
                            .accessibilityLabel("新建日程")
                    }
                }
            }
        }
        .task { await model.start() }
        .sheet(item: $editingDue) { t in
            TaskDateSheet(title: String(localized: "到期日期"), date: t.due, canClear: true) { v in
                act { try notes.setTaskDate(t, .due, v) }
            }
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
        .sheet(item: $sheet, onDismiss: { model.reload() }) { s in
            switch s {
            case .view(let e):
                EventDetailSheet(event: e).ignoresSafeArea()
            case .new(let d):
                EventEditSheet(store: model.store, day: model.day, draft: d).ignoresSafeArea()
            case .assist:
                if let api = notes.cloudAPI {
                    EventAssistSheet(api: api, store: model.store) { sheet = .new($0) }
                }
            }
        }
    }

    private var content: some View {
        VStack(spacing: 0) {
            WeekStrip(selected: model.day) { model.select($0) }
            Divider()
            List {
                let dues = self.dues
                if model.events.isEmpty && dues.isEmpty {
                    Text("这一天没有日程").appFont(.subheadline).foregroundStyle(.secondary)
                }
                ForEach(model.events, id: \.self) { e in
                    Button { sheet = .view(e) } label: { EventRow(event: e, day: model.day) }
                        .buttonStyle(.plain)
                }
                if !dues.isEmpty {
                    Section("待办到期") {
                        ForEach(dues) { t in
                            TodoRow(task: t, today: NoteTodo.today(),
                                    onToggle: { act { try notes.toggleTask(t) } },
                                    onDate: { editingDue = t },
                                    onOpen: { openTask(t) })
                        }
                    }
                }
            }
            .listStyle(.plain)
            .refreshable { model.reload() }
        }
        .gesture(DragGesture(minimumDistance: 30).onEnded { g in
            // 左右滑换一天
            guard abs(g.translation.width) > abs(g.translation.height) * 1.5 else { return }
            let step = g.translation.width < 0 ? 1 : -1
            if let d = Calendar.current.date(byAdding: .day, value: step, to: model.day) { model.select(d) }
        })
    }

    /// 到「笔记」标签页打开待办所在的笔记
    private func openTask(_ t: NoteTodo.Task) {
        notes.prepareOpen(t)
        notes.openPath = t.path
        store.selectedTab = .notes
    }

    private func act(_ f: () throws -> Void) {
        do { try f() } catch { errorText = error.localizedDescription }
    }

    private var denied: some View {
        VStack(spacing: 14) {
            Image(systemName: "calendar.badge.exclamationmark").font(.system(size: 40)).foregroundStyle(.secondary)
            Text("没有日历权限").appFont(.headline)
            Text("到 设置 > 隐私与安全性 > 日历 里允许 Ardelva「完全访问」，这里就能看到手机上的所有日历。")
                .appFont(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button("打开设置") {
                if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            }
            .buttonStyle(.borderedProminent)
        }
        .padding(32)
    }
}

/// 一周七天，点选；左右箭头换周
private struct WeekStrip: View {
    let selected: Date
    let onSelect: (Date) -> Void

    private var weekStart: Date {
        var cal = Calendar.current
        cal.firstWeekday = 2
        return cal.dateInterval(of: .weekOfYear, for: selected)?.start ?? selected
    }

    var body: some View {
        let cal = Calendar.current
        let days = (0..<7).compactMap { cal.date(byAdding: .day, value: $0, to: weekStart) }
        VStack(spacing: 6) {
            HStack {
                Button { if let d = cal.date(byAdding: .day, value: -7, to: selected) { onSelect(d) } } label: { Image(systemName: "chevron.left") }
                Spacer()
                Text(selected.formatted(.dateTime.year().month(.wide).day().weekday(.wide)))
                    .appFont(.subheadline, weight: .medium)
                Spacer()
                Button { if let d = cal.date(byAdding: .day, value: 7, to: selected) { onSelect(d) } } label: { Image(systemName: "chevron.right") }
            }
            .padding(.horizontal, 16)
            HStack(spacing: 0) {
                ForEach(days, id: \.self) { d in
                    let isSel = cal.isDate(d, inSameDayAs: selected)
                    let isToday = cal.isDateInToday(d)
                    Button { onSelect(d) } label: {
                        VStack(spacing: 3) {
                            Text(Self.weekday(d)).appFont(.caption2).foregroundStyle(.secondary)
                            Text("\(cal.component(.day, from: d))")
                                .appFont(.callout, weight: isSel ? .semibold : .regular)
                                .frame(width: 32, height: 32)
                                .background(Circle().fill(isSel ? Color.accentColor : .clear))
                                .foregroundStyle(isSel ? Color.white : isToday ? Color.accentColor : Color.primary)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
        }
        .padding(.vertical, 8)
    }

    static func weekday(_ d: Date) -> String {
        d.formatted(.dateTime.weekday(.narrow))
    }
}

private struct EventRow: View {
    let event: EKEvent
    let day: Date

    private var timeText: String {
        if event.isAllDay { return String(localized: "全天") }
        let f = Date.FormatStyle.dateTime.hour(.twoDigits(amPM: .omitted)).minute()
        let cal = Calendar.current
        // 跨天的事件：这一天之前开始的显示「…」
        let s = cal.isDate(event.startDate, inSameDayAs: day) ? event.startDate.formatted(f) : "…"
        let e = cal.isDate(event.endDate, inSameDayAs: day) ? event.endDate.formatted(f) : "…"
        return "\(s)\n\(e)"
    }

    /// 别人发来的邀请：自己的回复状态
    private var myStatus: EKParticipantStatus? {
        guard event.hasAttendees, event.organizer?.isCurrentUser == false,
              let me = event.attendees?.first(where: { $0.isCurrentUser }) else { return nil }
        return me.participantStatus
    }

    private var inviteStatus: String? {
        guard let status = myStatus else { return nil }
        switch status {
        case .accepted: return String(localized: "已接受")
        case .declined: return String(localized: "已拒绝")
        case .tentative: return String(localized: "待定")
        default: return String(localized: "未回复")
        }
    }

    private var declined: Bool { myStatus == .declined }
    private var unanswered: Bool {
        guard let status = myStatus else { return false }
        return status != .accepted && status != .declined && status != .tentative
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Text(timeText)
                .appFont(.caption).monospacedDigit().foregroundStyle(.secondary)
                .frame(width: 44, alignment: .leading)
            RoundedRectangle(cornerRadius: 2)
                .fill(Color(cgColor: event.calendar.cgColor))
                .frame(width: 4)
            VStack(alignment: .leading, spacing: 3) {
                Text(event.title?.isEmpty == false ? event.title! : String(localized: "（无标题）"))
                    .appFont(.body, weight: .medium)
                    .strikethrough(declined)
                    .foregroundStyle(declined ? .secondary : .primary)
                if let loc = event.location, !loc.isEmpty {
                    Label(loc, systemImage: "mappin").appFont(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                HStack(spacing: 6) {
                    Text(event.calendar.title)
                    if event.hasRecurrenceRules { Image(systemName: "repeat") }
                    if let s = inviteStatus { Text("邀请 · \(s)").foregroundStyle(unanswered ? Color.orange : .secondary) }
                }
                .appFont(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }
}

/// 系统的事件详情：邀请可以直接回复，可编辑的日历能点「编辑」
private struct EventDetailSheet: UIViewControllerRepresentable {
    let event: EKEvent
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UINavigationController {
        let vc = EKEventViewController()
        vc.event = event
        vc.allowsEditing = true
        vc.allowsCalendarPreview = true
        vc.delegate = context.coordinator
        return UINavigationController(rootViewController: vc)
    }

    func updateUIViewController(_ vc: UINavigationController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(dismiss: { dismiss() }) }

    final class Coordinator: NSObject, EKEventViewDelegate {
        let dismiss: () -> Void
        init(dismiss: @escaping () -> Void) { self.dismiss = dismiss }
        func eventViewController(_ controller: EKEventViewController, didCompleteWith action: EKEventViewAction) { dismiss() }
    }
}

/// 助理按一句话描述填好的新建日程（POST /calendar/draft）；时间是毫秒，全天时 endDate 不含
struct CalendarEventDraft: Decodable {
    var title: String?
    var allDay: Bool?
    var start: Double?
    var end: Double?
    var startDate: String?
    var endDate: String?
    var location: String?
    var description: String?
    var attendees: [String]?
    var note: String?

    /// 备注：说明加上参与人（系统编辑界面不能直接加邀请人，写进备注让用户自己加）
    var notes: String {
        var parts: [String] = []
        if let d = description?.trimmingCharacters(in: .whitespacesAndNewlines), !d.isEmpty { parts.append(d) }
        if let a = attendees, !a.isEmpty { parts.append(String(localized: "参与人：\(a.joined(separator: "、"))")) }
        if let n = note?.trimmingCharacters(in: .whitespacesAndNewlines), !n.isEmpty { parts.append(n) }
        return parts.joined(separator: "\n")
    }

    /// 把内容填进新建的事件
    func apply(to e: EKEvent) {
        if let t = title, !t.isEmpty { e.title = t }
        if let l = location, !l.isEmpty { e.location = l }
        if !notes.isEmpty { e.notes = notes }
        if allDay == true, let s = startDate.flatMap(Self.day), let x = endDate.flatMap(Self.day) {
            e.isAllDay = true
            e.startDate = s
            e.endDate = max(s, Calendar.current.date(byAdding: .day, value: -1, to: x) ?? s)
        } else if let s = start, let x = end {
            e.isAllDay = false
            e.startDate = Date(timeIntervalSince1970: s / 1000)
            e.endDate = Date(timeIntervalSince1970: x / 1000)
        }
    }

    private static func day(_ s: String) -> Date? {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        f.dateFormat = "yyyy-MM-dd"
        return f.date(from: s)
    }
}

/// 新建日程时让助理填写：一句话描述 → 服务器按时间、工作时间和忙闲推出时间地点 → 打开系统编辑界面检查后保存。
/// 手机上的日历不一定都同步到了服务器，所以把接下来半个月本机日历的忙碌时段一起发过去。
private struct EventAssistSheet: View {
    let api: CloudAPI
    let store: EKEventStore
    let onDraft: (CalendarEventDraft) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var busy = false
    @State private var errorText: String?
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("例如：下周二下午三点和张三评审方案，一小时，3 楼会议室", text: $text, axis: .vertical)
                        .lineLimit(3...6)
                        .focused($focused)
                        .disabled(busy)
                } footer: {
                    Text("助理会参考你的日历和工作时间填好时间、地点，再打开编辑界面让你检查后保存。")
                }
                if let errorText {
                    Section { Text(errorText).foregroundStyle(.red) }
                }
            }
            .navigationTitle("助理填写")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if busy {
                        ProgressView()
                    } else {
                        Button("填写") { Task { await run() } }.disabled(trimmed.isEmpty)
                    }
                }
            }
            .onAppear { focused = true }
        }
        .presentationDetents([.medium, .large])
    }

    private func run() async {
        struct Interval: Encodable { let start: Int64; let end: Int64 }
        struct Body: Encodable { let text: String; let busy: [Interval] }
        struct Reply: Decodable { let draft: CalendarEventDraft }
        busy = true
        errorText = nil
        defer { busy = false }
        let now = Date.now
        let pred = store.predicateForEvents(withStart: now.addingTimeInterval(-86400), end: now.addingTimeInterval(16 * 86400), calendars: nil)
        let intervals = store.events(matching: pred)
            .filter { !$0.isAllDay && $0.availability != .free && $0.status != .canceled }
            .prefix(500)
            .map { Interval(start: Int64($0.startDate.timeIntervalSince1970 * 1000), end: Int64($0.endDate.timeIntervalSince1970 * 1000)) }
        do {
            let r = try await api.request("POST", "/calendar/draft", body: Body(text: trimmed, busy: Array(intervals)), as: Reply.self, timeout: 90)
            onDraft(r.draft)
        } catch {
            errorText = error.localizedDescription
        }
    }
}

/// 系统的新建事件界面，默认放在系统设定的默认日历里；draft 是助理填好的内容
private struct EventEditSheet: UIViewControllerRepresentable {
    let store: EKEventStore
    let day: Date
    var draft: CalendarEventDraft? = nil
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> EKEventEditViewController {
        let vc = EKEventEditViewController()
        vc.eventStore = store
        let e = EKEvent(eventStore: store)
        let cal = Calendar.current
        let start: Date
        if cal.isDateInToday(day) {
            // 下一个整半点
            let t = Date.now.timeIntervalSinceReferenceDate
            start = Date(timeIntervalSinceReferenceDate: (t / 1800).rounded(.up) * 1800)
        } else {
            start = cal.date(bySettingHour: 9, minute: 0, second: 0, of: day) ?? day
        }
        e.startDate = start
        e.endDate = start.addingTimeInterval(3600)
        e.calendar = store.defaultCalendarForNewEvents
        draft?.apply(to: e)
        vc.event = e
        vc.editViewDelegate = context.coordinator
        return vc
    }

    func updateUIViewController(_ vc: EKEventEditViewController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(dismiss: { dismiss() }) }

    final class Coordinator: NSObject, EKEventEditViewDelegate {
        let dismiss: () -> Void
        init(dismiss: @escaping () -> Void) { self.dismiss = dismiss }
        func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) { dismiss() }
    }
}
