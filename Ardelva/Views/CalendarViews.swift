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
        case new
        var id: String {
            switch self {
            case .view(let e): return "v-\(e.eventIdentifier ?? "")-\(e.startDate.timeIntervalSince1970)"
            case .new: return "new"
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
                    Button { sheet = .new } label: { Image(systemName: "plus") }
                        .accessibilityLabel("新建日程")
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
            case .new:
                EventEditSheet(store: model.store, day: model.day).ignoresSafeArea()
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

/// 系统的新建事件界面，默认放在系统设定的默认日历里
private struct EventEditSheet: UIViewControllerRepresentable {
    let store: EKEventStore
    let day: Date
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
