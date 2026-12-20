import SwiftUI
import EventKit
import EventKitUI

// 日历页：读手机上的日历（iCloud，以及在「设置 → 日历 → 账户」里加过的 Google、飞书等），
// 查看、回复邀请、编辑都用系统自带的界面（EKEventViewController / EKEventEditViewController），
// 规则（邀请只能回复、重复事件选这一次还是以后所有）由系统处理。
// 服务器那边同步的日历（给网页和助理用）在网页的「设置 → 日历」里连接。
// 笔记里有到期日、没完成的待办也列在当天（可以直接勾掉，点一下打开所在笔记）。

/// 日历页的视图：日 / 周 / 月。在「计划」顶上再点一次「日历」按 日 → 周 → 月 → 日 循环（PlanView），记在本机
enum CalendarMode: String, CaseIterable {
    case day, week, month
    var label: String {
        switch self {
        case .day: return String(localized: "日")
        case .week: return String(localized: "周")
        case .month: return String(localized: "月")
        }
    }
    var next: CalendarMode {
        switch self {
        case .day: return .week
        case .week: return .month
        case .month: return .day
        }
    }
    /// 左右滑、左右箭头一次移动多少
    var step: (Calendar.Component, Int) {
        switch self {
        case .day: return (.day, 1)
        case .week: return (.day, 7)
        case .month: return (.month, 1)
        }
    }
}

extension Calendar {
    /// 周一开头（和日期条、月历一致）
    static var mondayFirst: Calendar {
        var c = Calendar.current
        c.firstWeekday = 2
        return c
    }
}

/// A library occurrence is a display value only. Never construct or save an EKEvent for it.
struct LibraryOccurrence: Decodable, Hashable, Identifiable {
    let id: String
    let start, end: Double
    let allDay, recurring: Bool
    let title, location, description: String

    var editor: String {
        var q = URLComponents()
        q.path = "/plan/occurrence"
        q.queryItems = [URLQueryItem(name: "id", value: id), URLQueryItem(name: "start", value: String(Int64(start)))]
        return q.string?.replacingOccurrences(of: "+", with: "%2B") ?? "/plan/calendar"
    }

    static func read(from: Date, to: Date, settings: [String: String] = [:]) -> [AgendaItem] {
        struct Reply: Decodable { let events: [LibraryOccurrence] }
        let path = "/notes/_events?from=\(Int64(from.timeIntervalSince1970 * 1000))&to=\(Int64(to.timeIntervalSince1970 * 1000))"
        let result = LocalNotesAPI.request(method: "GET", path: path, body: nil, settings: settings)
        guard result.status == 200, let reply = try? JSONDecoder().decode(Reply.self, from: Data(result.body.utf8)) else { return [] }
        return reply.events.map(AgendaItem.library)
    }
}

enum AgendaItem: Hashable {
    case system(EKEvent)
    case library(LibraryOccurrence)

    var systemEvent: EKEvent? { if case .system(let e) = self { return e }; return nil }
    var personal: LibraryOccurrence? { if case .library(let e) = self { return e }; return nil }
    var startDate: Date { systemEvent?.startDate ?? Date(timeIntervalSince1970: (personal?.start ?? 0) / 1000) }
    var endDate: Date { systemEvent?.endDate ?? Date(timeIntervalSince1970: (personal?.end ?? 0) / 1000) }
    var title: String? { systemEvent?.title ?? personal?.title }
    var displayTitle: String { systemEvent?.displayTitle ?? personal?.title ?? "" }
    var location: String? { systemEvent?.location ?? personal?.location }
    var notes: String? { systemEvent?.notes ?? personal?.description }
    var calendar: EKCalendar? { systemEvent?.calendar }
    var color: Color { systemEvent?.color ?? .accentColor }
    var declinedByMe: Bool { systemEvent?.declinedByMe ?? false }
    var isAllDay: Bool { systemEvent?.isAllDay ?? personal?.allDay ?? false }
    var hasRecurrenceRules: Bool { systemEvent?.hasRecurrenceRules ?? personal?.recurring ?? false }
    var attendees: [EKParticipant]? { systemEvent?.attendees }
}

@MainActor @Observable
final class CalendarAgendaModel {
    var status: EKAuthorizationStatus = EKEventStore.authorizationStatus(for: .event)
    var day: Date = Calendar.current.startOfDay(for: .now)
    var mode: CalendarMode = .day
    /// 当前视图范围内的事件（日：这一天；周：这一周；月：这个月）
    var events: [AgendaItem] = []
    var librarySettings: [String: String]?
    let store = EventKitService.shared.store
    @ObservationIgnored private var observer: NSObjectProtocol?

    var authorized: Bool { status == .fullAccess }

    /// 进页面时不主动弹系统的权限询问：先在页面上说明用途，用户点了「允许访问日历」再问（requestAccess）
    func start() async {
        status = EKEventStore.authorizationStatus(for: .event)
        if observer == nil {
            // 在别处（系统日历、同步）改了也跟着刷新
            observer = NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: store, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.reload() }
            }
        }
        reload()
    }

    /// 用户点了「允许访问日历」：这时才弹系统的询问
    func requestAccess() async {
        _ = try? await store.requestFullAccessToEvents()
        status = EKEventStore.authorizationStatus(for: .event)
        reload()
    }

    func reload() {
        status = EKEventStore.authorizationStatus(for: .event)
        let r = range
        var merged = librarySettings.map { LibraryOccurrence.read(from: r.start, to: r.end, settings: $0) } ?? []
        if authorized {
            let pred = store.predicateForEvents(withStart: r.start, end: r.end, calendars: nil)
            merged += store.events(matching: pred).map(AgendaItem.system)
        }
        events = merged.sorted { a, b in
            if a.isAllDay != b.isAllDay { return a.isAllDay }
            return a.startDate < b.startDate
        }
    }

    /// 当前视图的范围
    var range: DateInterval {
        let cal = Calendar.mondayFirst
        switch mode {
        case .day: return DateInterval(start: day, end: cal.date(byAdding: .day, value: 1, to: day) ?? day)
        case .week: return cal.dateInterval(of: .weekOfYear, for: day) ?? DateInterval(start: day, duration: 7 * 86400)
        case .month: return cal.dateInterval(of: .month, for: day) ?? DateInterval(start: day, duration: 31 * 86400)
        }
    }

    /// 范围里的每一天（周视图分组用）
    var daysInRange: [Date] {
        let cal = Calendar.current
        var out: [Date] = []
        var d = range.start
        while d < range.end {
            out.append(d)
            guard let n = cal.date(byAdding: .day, value: 1, to: d) else { break }
            d = n
        }
        return out
    }

    /// 某一天的事件（跨天的事件每天都算；全天的排前面）
    func events(on d: Date) -> [AgendaItem] {
        let start = Calendar.current.startOfDay(for: d)
        guard let end = Calendar.current.date(byAdding: .day, value: 1, to: start) else { return [] }
        return events.filter { $0.startDate < end && ($0.endDate > start || $0.startDate >= start) }
    }

    func select(_ d: Date) {
        day = Calendar.current.startOfDay(for: d)
        reload()
    }

    func setMode(_ m: CalendarMode) {
        guard m != mode else { return }
        mode = m
        reload()
    }

    /// 前一个 / 后一个（日、周、月）
    func shift(_ dir: Int) {
        let (unit, n) = mode.step
        if let d = Calendar.current.date(byAdding: unit, value: n * dir, to: day) { select(d) }
    }
}

struct CalendarAgendaView: View {
    @State private var model = CalendarAgendaModel()
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("calendarMode") private var mode = CalendarMode.day
    @State private var sheet: CalendarSheet?
    @Environment(NotesStore.self) private var notes
    @Environment(AppStore.self) private var store
    @State private var editingDue: NoteTodo.Task?
    @State private var errorText: String?
    @Environment(\.horizontalSizeClass) private var hsize
    /// 宽屏（iPad、Mac）：右边详情栏里的事件；手机上用弹出的详情页
    @State private var inspected: EKEvent?
    @State private var deleting: EKEvent?
    /// 手机日视图：时间网格（默认，同系统「日历」）还是列表
    @AppStorage("calendarDayGrid") private var dayGrid = true
    @FocusState private var keysFocused: Bool

    private var wide: Bool { hsize == .regular }

    /// 范围内到期、没完成的待办，按到期日分好
    private func duesByDay() -> [String: [NoteTodo.Task]] {
        let days = Set(model.daysInRange.map { NoteTodo.today($0) })
        let list = notes.allTasks(excluding: NoteTemplates.settings(store.settings).templateFolder)
            .filter { t in !t.done && !t.cancelled && t.due.map { days.contains($0) } == true }
            .sorted(by: NoteTodo.compare)
        return Dictionary(grouping: list) { $0.due ?? "" }
    }

    enum CalendarSheet: Identifiable {
        case view(EKEvent)
        case personal(String)
        /// 新建：空白，或带着内容（双击 / 拖进时间格）
        case new(CalendarEventDraft?)
        var id: String {
            switch self {
            case .personal(let path): return path
            case .view(let e): return "v-\(e.eventIdentifier ?? "")-\(e.startDate.timeIntervalSince1970)"
            case .new(let d): return d == nil ? "new" : "new-draft"
            }
        }
    }

    private func openCalendarSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) {
            UIApplication.shared.open(url)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            if !model.authorized {
                // 还没问过就在这里问（系统只让问一次）；问过被拒绝了只能去系统设置里开
                let ask = model.status == .notDetermined
                Button {
                    if ask { Task { await model.requestAccess() } } else { openCalendarSettings() }
                } label: {
                    HStack {
                        Label("系统日历未开启，内置日程仍可用", systemImage: "calendar.badge.exclamationmark")
                            .foregroundStyle(Theme.secondaryInk)
                        Spacer(minLength: 4)
                        Text(ask ? "允许访问日历" : "打开设置")
                    }
                    .appFont(.caption)
                    .padding(.horizontal)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
            }
            if wide { wideContent } else { content }
        }
        .planTitle("日历")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if !wide && model.mode == .day {
                    Button { dayGrid.toggle() } label: {
                        Image(systemName: dayGrid ? "list.bullet" : "calendar.day.timeline.left")
                    }
                    .accessibilityLabel(dayGrid ? String(localized: "列表") : String(localized: "时间网格"))
                }
                // 一句话新建在页面顶上的输入框（TaskQuickAdd）；这里直接打开空白的新建界面，自己填每一项。
                // 开了系统日历时先问建在哪里：Ardelva 里（笔记库）还是系统日历
                if model.authorized {
                    Menu {
                        Button("Ardelva 日程", systemImage: "note.text") { newLibraryEvent() }
                        Button("系统日历日程", systemImage: "calendar") { sheet = .new(nil) }
                    } label: { Image(systemName: "plus") }
                    .accessibilityLabel("新建日程")
                } else {
                    Button { newLibraryEvent() } label: { Image(systemName: "plus") }
                        .accessibilityLabel("新建日程")
                }
            }
        }
        .task {
            model.librarySettings = LocalNotesAPI.settings(store.settings)
            model.mode = mode
            await model.start()
        }
        .onReceive(NotificationCenter.default.publisher(for: .localNotesChanged)) { _ in
            model.librarySettings = LocalNotesAPI.settings(store.settings)
            model.reload()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                model.reload()
                if !model.authorized { inspected = nil; deleting = nil }
            }
        }
        .onChange(of: mode) { _, m in model.setMode(m) }
        .sheet(item: $editingDue) { t in
            TaskDateSheet(title: String(localized: "到期日期"), date: t.due, canClear: true) { v in
                act { try notes.setTaskDate(t, .due, v) }
            }
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
        .confirmationDialog("删除这个日程？", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { e in
            if e.hasRecurrenceRules {
                Button("只删除这一次", role: .destructive) { remove(e, span: .thisEvent) }
                Button("删除这一次和以后所有", role: .destructive) { remove(e, span: .futureEvents) }
            } else {
                Button("删除", role: .destructive) { remove(e, span: .thisEvent) }
            }
        } message: { e in Text(e.title ?? "") }
        .sheet(item: $sheet, onDismiss: { model.reload() }) { s in
            switch s {
            case .personal(let path):
                // 面板的底色和网页那一页一样（不然网页下面露出一条系统的白底）
                NavigationStack { WebScreenView(path: path, local: true) }
                    .presentationBackground(Theme.canvas)
                    #if targetEnvironment(macCatalyst)
                    // Mac 上默认的面板太小，表单挤成一团
                    .frame(minWidth: 560, idealWidth: 600, minHeight: 680, idealHeight: 760)
                    #endif
            case .view(let e):
                EventDetailSheet(event: e).ignoresSafeArea()
            case .new(let d):
                EventEditSheet(store: model.store, day: model.day, draft: d).ignoresSafeArea()
            }
        }
    }

    private var content: some View {
        let dues = duesByDay()
        return VStack(spacing: 0) {
            switch model.mode {
            case .day:
                WeekStrip(selected: model.day, onSelect: { model.select($0) }, onToday: { model.select(.now) })
                Divider()
                if dayGrid {
                    // 同系统「日历」：一天的时间网格，长按空白处在那个时间新建，长按日程预览 + 菜单
                    TimeGrid(days: [model.day], events: model.events, dues: dues, selected: nil,
                             onOpen: openEvent, onDelete: { deleting = $0.systemEvent },
                             onCreate: create(at:title:), onDay: { _ in }, task: taskChip, showHeader: false)
                        .id(NoteTodo.today(model.day))
                } else {
                    List { Group {
                        daySection(model.day, dues: dues[NoteTodo.today(model.day)] ?? [], header: false)
                    }.listRowBackground(Theme.canvas)
                    }
                    .listStyle(.plain).canvasBackground()
                    .refreshable { model.reload() }
                }
            case .week:
                PeriodHeader(title: weekTitle, onPrev: { model.shift(-1) }, onNext: { model.shift(1) }, onToday: { model.select(.now) })
                Divider()
                // 打开这一周、点「今天」时滚到选中的那一天（不然总是停在周一）
                ScrollViewReader { proxy in
                    List { Group {
                        ForEach(model.daysInRange, id: \.self) { d in
                            daySection(d, dues: dues[NoteTodo.today(d)] ?? [], header: true)
                        }
                    }.listRowBackground(Theme.canvas)
                    }
                    .listStyle(.plain).canvasBackground()
                    .refreshable { model.reload() }
                    .task(id: NoteTodo.today(model.day)) {
                        try? await Task.sleep(for: .milliseconds(80))
                        proxy.scrollTo(NoteTodo.today(model.day), anchor: .top)
                    }
                }
            case .month:
                PeriodHeader(title: model.day.formatted(.dateTime.year().month(.wide)),
                             onPrev: { model.shift(-1) }, onNext: { model.shift(1) }, onToday: { model.select(.now) })
                MonthGrid(month: model.range, selected: model.day,
                          dots: { dayDots($0, hasDue: dues[NoteTodo.today($0)] != nil) },
                          onSelect: { model.select($0) })
                Divider()
                List { Group {
                    daySection(model.day, dues: dues[NoteTodo.today(model.day)] ?? [], header: true)
                }.listRowBackground(Theme.canvas)
                }
                .listStyle(.plain).canvasBackground()
                .refreshable { model.reload() }
            }
        }
        .gesture(DragGesture(minimumDistance: 30).onEnded { g in
            // 左右滑换一天 / 一周 / 一个月
            guard abs(g.translation.width) > abs(g.translation.height) * 1.5 else { return }
            model.shift(g.translation.width < 0 ? 1 : -1)
        })
    }

    /// 月历一天下面的点：最多 3 个，按日历颜色（同一日历只算一个），有到期待办加一个橙点
    private func dayDots(_ d: Date, hasDue: Bool) -> [Color] {
        var out: [Color] = []
        var seen = Set<String>()
        for e in model.events(on: d) where out.count < 3 {
            let id: String = e.calendar?.calendarIdentifier ?? ""
            if seen.insert(id).inserted { out.append(e.color) }
        }
        if hasDue && out.count < 3 { out.append(Theme.warn) }
        return out
    }

    private var weekTitle: String {
        let r = model.range
        let last = Calendar.current.date(byAdding: .day, value: -1, to: r.end) ?? r.end
        return "\(r.start.formatted(.dateTime.month().day())) – \(last.formatted(.dateTime.month().day()))"
    }

    /// 一天的日程和到期待办。日视图：日程在上，「待办到期」单独一节；周、月视图：一天一节，标题是日期（点标题切到那一天的日视图）
    @ViewBuilder private func daySection(_ d: Date, dues: [NoteTodo.Task], header: Bool) -> some View {
        let events = model.events(on: d)
        if header {
            Section {
                if events.isEmpty && dues.isEmpty {
                    Text("没有日程").appFont(.subheadline).foregroundStyle(.secondary)
                }
                eventRows(events, day: d)
                dueRows(dues)
            } header: {
                Button {
                    model.select(d)
                    mode = .day
                } label: {
                    Text(d.formatted(.dateTime.month().day().weekday(.wide)))
                        .appFont(.subheadline, weight: Calendar.current.isDateInToday(d) ? FontWeight.semibold : nil)
                        .foregroundStyle(Calendar.current.isDateInToday(d) ? Color.accentColor : Color.primary)
                }
                .buttonStyle(.plain)
                .id(NoteTodo.today(d))
            }
        } else {
            if events.isEmpty && dues.isEmpty {
                Text("这一天没有日程").appFont(.subheadline).foregroundStyle(.secondary)
            }
            eventRows(events, day: d)
            if !dues.isEmpty {
                Section("待办到期") { dueRows(dues) }
            }
        }
    }

    private func eventRows(_ events: [AgendaItem], day: Date) -> some View {
        ForEach(events, id: \.self) { e in
            Button { openEvent(e) } label: { EventRow(event: e, day: day) }
                .buttonStyle(.plain)
                .contextMenu { EventMenu(event: e, onOpen: { openEvent(e) }, onDelete: { deleting = e.systemEvent }) } preview: { EventPreview(event: e) }
        }
    }

    private func dueRows(_ dues: [NoteTodo.Task]) -> some View {
        ForEach(dues) { t in
            TodoRow(task: t, today: NoteTodo.today(),
                    onToggle: { act { try notes.toggleTask(t) } },
                    onDate: { editingDue = t },
                    onOpen: { openTask(t) },
                    onSetDue: { v in act { try notes.setTaskDate(t, .due, v) } })
        }
    }

    /// 宽屏在右边详情栏打开，手机弹出系统的详情页
    /// 快捷键新建（⌘N、C）：开了系统日历建在系统日历里，没开就建在 Ardelva 里
    private func newEvent() {
        if model.authorized { sheet = .new(nil) } else { newLibraryEvent() }
    }

    /// 在 Ardelva（笔记库）里新建：默认是选中那天的 9 点
    private func newLibraryEvent() {
        let start = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: model.day) ?? model.day
        sheet = .personal("/plan/occurrence?start=\(Int64(start.timeIntervalSince1970 * 1000))")
    }

    private func openEvent(_ item: AgendaItem) {
        if let personal = item.personal { sheet = .personal(personal.editor); return }
        guard let e = item.systemEvent else { return }
        if wide { inspected = e } else { sheet = .view(e) }
    }

    private func remove(_ e: EKEvent, span: EKSpan) {
        do {
            try model.store.remove(e, span: span, commit: true)
            if inspected == e { inspected = nil }
            model.reload()
        } catch { errorText = error.localizedDescription }
    }

    /// 在某个时间新建（双击时间格、把待办拖进时间格）：一小时，标题是拖进来的文字，打开系统编辑界面确认
    private func create(at start: Date, title: String?) {
        let ms = start.timeIntervalSince1970 * 1000
        if !model.authorized {
            var url = URLComponents()
            url.path = "/plan/occurrence"
            url.queryItems = [URLQueryItem(name: "start", value: String(Int64(ms))), URLQueryItem(name: "title", value: title)]
            if let path = url.string { sheet = .personal(path.replacingOccurrences(of: "+", with: "%2B")) }
            return
        }
        sheet = .new(CalendarEventDraft(title: title, start: ms, end: ms + 3600 * 1000))
    }

    // MARK: 宽屏（iPad、Mac）：时间网格 / 铺满的月历，右边详情栏，快捷键同系统「日历」

    private var periodTitle: String {
        switch model.mode {
        case .day: return model.day.formatted(.dateTime.year().month(.wide).day().weekday(.wide))
        case .week: return weekTitle
        case .month: return model.day.formatted(.dateTime.year().month(.wide))
        }
    }

    private var wideHeader: some View {
        HStack(spacing: 10) {
            Text(periodTitle).appFont(.title3, weight: .semibold).lineLimit(1)
            Spacer(minLength: 8)
            HStack(spacing: 2) {
                Button { model.shift(-1) } label: { Image(systemName: "chevron.left").frame(width: 22, height: 18) }
                    .keyboardShortcut(.leftArrow, modifiers: .command)
                    .help(Text("上一个（K 或 ⌘←）"))
                Button("今天") { model.select(.now) }
                    .keyboardShortcut("t", modifiers: .command)
                    .help(Text("回到今天（T 或 ⌘T）"))
                Button { model.shift(1) } label: { Image(systemName: "chevron.right").frame(width: 22, height: 18) }
                    .keyboardShortcut(.rightArrow, modifiers: .command)
                    .help(Text("下一个（J 或 ⌘→）"))
            }
            .buttonStyle(.bordered)
            Picker("视图", selection: $mode) {
                ForEach(CalendarMode.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 168)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background {
            // ⌘1 / ⌘2 / ⌘3 切换 日 / 周 / 月，⌘N 新建（单字母快捷键见 wideContent）
            Group {
                Button("") { mode = .day }.keyboardShortcut("1", modifiers: .command)
                Button("") { mode = .week }.keyboardShortcut("2", modifiers: .command)
                Button("") { mode = .month }.keyboardShortcut("3", modifiers: .command)
                Button("") { newEvent() }.keyboardShortcut("n", modifiers: .command)
            }
            .opacity(0)
            .accessibilityHidden(true)
        }
    }

    private var wideContent: some View {
        let dues = duesByDay()
        return HStack(spacing: 0) {
            VStack(spacing: 0) {
                wideHeader
                Divider()
                switch model.mode {
                case .day, .week:
                    TimeGrid(days: model.daysInRange, events: model.events, dues: dues, selected: inspected.map(AgendaItem.system),
                             onOpen: openEvent, onDelete: { deleting = $0.systemEvent },
                             onCreate: create(at:title:),
                             onDay: { model.select($0); mode = .day },
                             task: taskChip)
                case .month:
                    MonthBoard(month: model.range, selected: model.day, inspected: inspected.map(AgendaItem.system),
                               events: { model.events(on: $0) }, dues: { dues[NoteTodo.today($0)] ?? [] },
                               onSelect: { model.select($0) },
                               onOpenDay: { model.select($0); mode = .day },
                               onOpen: openEvent, onDelete: { deleting = $0.systemEvent },
                               onCreate: { d in create(at: Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: d) ?? d, title: nil) },
                               onToggle: { t in act { try notes.toggleTask(t) } })
                }
            }
            if let e = inspected {
                Divider()
                EventInspector(event: e, onClose: { inspected = nil })
                    .id("\(e.eventIdentifier ?? "")-\(e.startDate.timeIntervalSince1970)")
                    .frame(width: 340)
                    .transition(.move(edge: .trailing))
            }
        }
        .animation(.snappy(duration: 0.2), value: inspected)
        .focusable()
        .focusEffectDisabled()
        .focused($keysFocused)
        .onAppear { keysFocused = true }
        .onKeyPress(.escape) {
            guard inspected != nil else { return .ignored }
            inspected = nil
            return .handled
        }
        // 单字母快捷键（同 Google 日历、网页版）：D / W / M 切视图，T 今天，J / K 后一个 / 前一个，C 新建。
        // 只在日历本身有焦点时生效，在输入框里打字不受影响
        .onKeyPress(characters: .letters, phases: .down) { press in
            guard press.modifiers.isEmpty || press.modifiers == .shift else { return .ignored }
            switch press.characters.lowercased() {
            case "d": mode = .day
            case "w": mode = .week
            case "m": mode = .month
            case "t": model.select(.now)
            case "j", "n": model.shift(1)
            case "k", "p": model.shift(-1)
            case "c": newEvent()
            default: return .ignored
            }
            return .handled
        }
    }

    /// 时间网格「全天」一行里的到期待办
    private func taskChip(_ t: NoteTodo.Task) -> TaskChip {
        TaskChip(task: t, onToggle: { act { try notes.toggleTask(t) } }, onOpen: { openTask(t) },
                 onSetDue: { v in act { try notes.setTaskDate(t, .due, v) } })
    }

    /// 到「笔记」标签页打开待办所在的笔记（邮件待办直接打开详情页）
    private func openTask(_ t: NoteTodo.Task) {
        notes.openPath = notes.openTarget(t)
        store.selectedTab = .notes
    }

    private func act(_ f: () throws -> Void) {
        do { try f() } catch { errorText = error.localizedDescription }
    }


}

/// 一周七天，点选；左右箭头换周
private struct WeekStrip: View {
    let selected: Date
    let onSelect: (Date) -> Void
    /// 双击日期回到今天
    let onToday: () -> Void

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
                    .accessibilityLabel(Text("上一段"))
                Spacer()
                Text(selected.formatted(.dateTime.year().month(.wide).day().weekday(.wide)))
                    .appFont(.subheadline, weight: .medium)
                    .contentShape(Rectangle())
                    .onTapGesture(count: 2, perform: onToday)
                    .accessibilityHint(Text("双击回到今天"))
                Spacer()
                Button { if let d = cal.date(byAdding: .day, value: 7, to: selected) { onSelect(d) } } label: { Image(systemName: "chevron.right") }
                    .accessibilityLabel(Text("下一段"))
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

/// 周、月视图顶上：左右箭头换一周 / 一个月，双击标题回到今天
private struct PeriodHeader: View {
    let title: String
    let onPrev: () -> Void
    let onNext: () -> Void
    let onToday: () -> Void

    var body: some View {
        HStack {
            Button(action: onPrev) { Image(systemName: "chevron.left") }
                .accessibilityLabel(Text("上一段"))
            Spacer()
            Text(title)
                .appFont(.subheadline, weight: .medium)
                .contentShape(Rectangle())
                .onTapGesture(count: 2, perform: onToday)
                .accessibilityHint(Text("双击回到今天"))
            Spacer()
            Button(action: onNext) { Image(systemName: "chevron.right") }
                .accessibilityLabel(Text("下一段"))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }
}

/// 月历：周一开头，日子下面最多 3 个日历颜色的小点（橙点是到期待办）；点一天在下面列出那天的日程
private struct MonthGrid: View {
    let month: DateInterval
    let selected: Date
    let dots: (Date) -> [Color]
    let onSelect: (Date) -> Void

    private var cells: [Date?] {
        let cal = Calendar.mondayFirst
        let lead = (cal.component(.weekday, from: month.start) - cal.firstWeekday + 7) % 7
        var out: [Date?] = Array(repeating: nil, count: lead)
        var d = month.start
        while d < month.end {
            out.append(d)
            guard let n = cal.date(byAdding: .day, value: 1, to: d) else { break }
            d = n
        }
        while out.count % 7 != 0 { out.append(nil) }
        return out
    }

    var body: some View {
        let cal = Calendar.current
        let cols = Array(repeating: GridItem(.flexible(), spacing: 0), count: 7)
        let heads = (0..<7).compactMap { cal.date(byAdding: .day, value: $0, to: Calendar.mondayFirst.dateInterval(of: .weekOfYear, for: month.start)?.start ?? month.start) }
        VStack(spacing: 4) {
            HStack(spacing: 0) {
                ForEach(heads, id: \.self) { d in
                    Text(d.formatted(.dateTime.weekday(.narrow))).appFont(.caption2).foregroundStyle(.secondary).frame(maxWidth: .infinity)
                }
            }
            LazyVGrid(columns: cols, spacing: 2) {
                ForEach(Array(cells.enumerated()), id: \.offset) { _, d in
                    if let d {
                        let isSel = cal.isDate(d, inSameDayAs: selected)
                        let isToday = cal.isDateInToday(d)
                        Button { onSelect(d) } label: {
                            VStack(spacing: 2) {
                                Text("\(cal.component(.day, from: d))")
                                    .appFont(.callout, weight: isSel ? .semibold : .regular)
                                    .frame(width: 32, height: 32)
                                    .background(Circle().fill(isSel ? Color.accentColor : .clear))
                                    .foregroundStyle(isSel ? Color.white : isToday ? Color.accentColor : Color.primary)
                                HStack(spacing: 2) {
                                    ForEach(Array(dots(d).enumerated()), id: \.offset) { _, c in
                                        Circle().fill(c).frame(width: 5, height: 5)
                                    }
                                }
                                .frame(height: 5)
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.plain)
                    } else {
                        Color.clear.frame(height: 38)
                    }
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.bottom, 6)
    }
}

// MARK: - 宽屏：时间网格、月历看板、详情栏

/// 事件里的视频会议链接（Zoom、Google Meet、Teams、腾讯会议、飞书、Webex），右键「加入会议」用
enum CalendarLinks {
    private static let pattern = #"https?://[^\s<>"']*(zoom\.us|zoom\.com\.cn|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|meeting\.tencent\.com|voovmeeting\.com|vc\.feishu\.cn|larksuite\.com|webex\.com)[^\s<>"']*"#

    static func meeting(_ e: EKEvent) -> URL? {
        if let u = e.url, find(u.absoluteString) != nil { return u }
        for text in [e.location, e.notes].compactMap({ $0 }) {
            if let u = find(text) { return u }
        }
        return nil
    }

    static func find(_ text: String) -> URL? {
        guard let r = text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) else { return nil }
        return URL(string: String(text[r]).trimmingCharacters(in: CharacterSet(charactersIn: ".,;)>]")))
    }
}

/// 事件的右键菜单（列表行、时间格、月历共用）
private struct EventMenu: View {
    let event: AgendaItem
    let onOpen: () -> Void
    let onDelete: () -> Void

    var body: some View {
        Button(action: onOpen) { Label("打开", systemImage: "info.circle") }
        if let source = event.systemEvent, let url = CalendarLinks.meeting(source) {
            Button { UIApplication.shared.open(url) } label: { Label("加入会议", systemImage: "video") }
        }
        Button { UIPasteboard.general.string = event.title ?? "" } label: { Label("拷贝标题", systemImage: "doc.on.doc") }
        if event.calendar?.allowsContentModifications == true {
            Divider()
            Button(role: .destructive, action: onDelete) { Label("删除", systemImage: "trash") }
        }
    }
}

private extension EKEvent {
    var displayTitle: String { title?.isEmpty == false ? title! : String(localized: "（无标题）") }
    var color: Color { calendar.map { Color(cgColor: $0.cgColor) } ?? .accentColor }
    /// 自己拒绝了的邀请（灰掉、划线）
    var declinedByMe: Bool {
        guard hasAttendees, organizer?.isCurrentUser == false,
              let me = attendees?.first(where: { $0.isCurrentUser }) else { return false }
        return me.participantStatus == .declined
    }
}

/// 时间网格「全天」一行、月历格子里的到期待办：圆圈勾掉，点文字打开所在笔记，可以拖到时间格里排时间
private struct TaskChip: View {
    let task: NoteTodo.Task
    let onToggle: () -> Void
    let onOpen: () -> Void
    let onSetDue: (String?) -> Void
    @State private var hovering = false

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onToggle) {
                Image(systemName: "circle").appFont(.caption2)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("完成")
            Text(TodoRow.plain(task.text)).lineLimit(1)
            Spacer(minLength: 0)
        }
        .appFont(.caption)
        .foregroundStyle(Theme.warn)
        .padding(.horizontal, 5).padding(.vertical, 2)
        .background(Theme.warn.opacity(hovering ? 0.22 : 0.12), in: RoundedRectangle(cornerRadius: Theme.Radius.xs))
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .onTapGesture(count: 2, perform: onOpen)
        .draggable(TodoRow.plain(task.text))
        .contextMenu {
            Button(action: onToggle) { Label("完成", systemImage: "checkmark.circle") }
            Menu {
                ForEach(TodoRow.quickDates(today: NoteTodo.today()), id: \.label) { q in
                    Button(q.label) { onSetDue(q.date) }.disabled(task.due == q.date)
                }
                Button(role: .destructive) { onSetDue(nil) } label: { Label("去掉日期", systemImage: "calendar.badge.minus") }
            } label: { Label("改期", systemImage: "calendar.badge.clock") }
            Divider()
            Button(action: onOpen) { Label("打开所在笔记", systemImage: "doc.text") }
        }
        .help(Text("双击打开所在笔记；拖到时间格里排进日程"))
    }
}

/// 日 / 周的时间网格（同系统「日历」）：上面一行全天事件和到期待办，下面 24 小时，事件按时间排开，
/// 重叠的并排；红线是现在。双击空白处在那个时间新建，把待办拖进来按它新建一小时的日程（排时间）
private struct TimeGrid: View {
    let days: [Date]
    let events: [AgendaItem]
    let dues: [String: [NoteTodo.Task]]
    let selected: AgendaItem?
    let onOpen: (AgendaItem) -> Void
    let onDelete: (AgendaItem) -> Void
    let onCreate: (Date, String?) -> Void
    let onDay: (Date) -> Void
    let task: (NoteTodo.Task) -> TaskChip
    /// 手机日视图上面已经有一周日期条，不再显示日期标题
    var showHeader = true

    static let hourHeight: CGFloat = 48
    static let gutter: CGFloat = 52

    private func dayEvents(_ d: Date) -> [AgendaItem] {
        let start = Calendar.current.startOfDay(for: d)
        let end = Calendar.current.date(byAdding: .day, value: 1, to: start) ?? start
        return events.filter { $0.startDate < end && $0.endDate > start }
    }

    private typealias AllDay = (events: [AgendaItem], dues: [NoteTodo.Task])

    var body: some View {
        let allDay: [AllDay] = days.map { d in (dayEvents(d).filter(\.isAllDay), dues[NoteTodo.today(d)] ?? []) }
        let hasAllDay = allDay.contains { !$0.events.isEmpty || !$0.dues.isEmpty }
        VStack(spacing: 0) {
            if showHeader { header }
            if hasAllDay {
                allDayRow(allDay)
                Divider()
            }
            hours
        }
    }

    /// 最上面一行：全天事件和到期待办
    private func allDayRow(_ allDay: [AllDay]) -> some View {
        let rows = allDay.map { $0.events.count + $0.dues.count }.max() ?? 0
        return HStack(alignment: .top, spacing: 0) {
            Text("全天").appFont(.caption2).foregroundStyle(Theme.tertiaryInk)
                .frame(width: Self.gutter, alignment: .trailing).padding(.trailing, 6).padding(.top, 4)
            ForEach(Array(allDay.enumerated()), id: \.offset) { _, cell in
                allDayCell(cell)
            }
        }
        .frame(height: min(100, CGFloat(rows) * 21 + 6))
    }

    private func allDayCell(_ cell: AllDay) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(cell.events, id: \.self) { e in
                    EventBlock(event: e, compact: true, selected: selected == e,
                               onOpen: { onOpen(e) }, onDelete: { onDelete(e) })
                }
                ForEach(cell.dues) { t in task(t) }
            }
            .padding(3)
        }
        .frame(maxWidth: .infinity)
        .overlay(alignment: .leading) { Rectangle().fill(Theme.hairline).frame(width: 0.5) }
    }

    /// 24 小时：左边时间刻度，右边每天一列
    private var hours: some View {
        ScrollViewReader { proxy in
            ScrollView {
                HStack(alignment: .top, spacing: 0) {
                    hourLabels
                    ForEach(days, id: \.self) { d in
                        DayColumn(day: d, events: dayEvents(d).filter { !$0.isAllDay }, selected: selected,
                                  onOpen: onOpen, onDelete: onDelete, onCreate: onCreate)
                    }
                }
                .background(alignment: .top) { hourLines }
                .frame(height: Self.hourHeight * 24)
            }
            .onAppear { proxy.scrollTo(max(0, Calendar.current.component(.hour, from: .now) - 2), anchor: .top) }
        }
    }

    private var hourLabels: some View {
        VStack(spacing: 0) {
            ForEach(0..<24, id: \.self) { h in
                Text(h == 0 ? "" : Self.hourLabel(h))
                    .appFont(.caption2).monospacedDigit().foregroundStyle(Theme.tertiaryInk)
                    .offset(y: -7)
                    .frame(width: Self.gutter, height: Self.hourHeight, alignment: .topTrailing)
                    .padding(.trailing, 6)
                    .id(h)
            }
        }
    }

    private var hourLines: some View {
        VStack(spacing: 0) {
            ForEach(0..<24, id: \.self) { _ in
                Rectangle().fill(Theme.hairline).frame(height: 0.5)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .padding(.leading, Self.gutter + 6)
            }
        }
    }

    private var header: some View {
        HStack(spacing: 0) {
            Color.clear.frame(width: Self.gutter + 6, height: 1)
            ForEach(days, id: \.self) { d in
                let today = Calendar.current.isDateInToday(d)
                Button { onDay(d) } label: {
                    HStack(spacing: 4) {
                        Text(d.formatted(.dateTime.weekday(.abbreviated))).foregroundStyle(Theme.secondaryInk)
                        Text("\(Calendar.current.component(.day, from: d))")
                            .fontWeight(.semibold)
                            .foregroundStyle(today ? Color.white : Theme.ink)
                            .padding(.horizontal, 6).padding(.vertical, 1)
                            .background(Capsule().fill(today ? Theme.danger : .clear))
                    }
                    .appFont(.subheadline)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(days.count == 1)
            }
        }
    }

    static func hourLabel(_ h: Int) -> String {
        let d = Calendar.current.date(bySettingHour: h, minute: 0, second: 0, of: .now) ?? .now
        return d.formatted(.dateTime.hour())
    }
}

/// 时间网格里的一天
private struct DayColumn: View {
    let day: Date
    let events: [AgendaItem]
    let selected: AgendaItem?
    let onOpen: (AgendaItem) -> Void
    let onDelete: (AgendaItem) -> Void
    let onCreate: (Date, String?) -> Void
    @State private var dropping = false
    @State private var pressed = false

    private var h: CGFloat { TimeGrid.hourHeight }

    struct Placed { let event: AgendaItem; let top: CGFloat; let height: CGFloat; let col: Int; let cols: Int }

    /// 重叠的事件分成几列并排（连在一起重叠的一组用同样的列数）
    private func layout() -> [Placed] {
        let start = Calendar.current.startOfDay(for: day)
        let end = Calendar.current.date(byAdding: .day, value: 1, to: start) ?? start
        typealias Item = (event: AgendaItem, start: Date, end: Date)
        let clipped: [Item] = events.map { (e: AgendaItem) -> Item in
            let s: Date = max(e.startDate, start)
            let x: Date = min(e.endDate, end)
            return (e, s, x)
        }
        // 先开始的在前；同时开始的长的在前
        let items: [Item] = clipped.sorted { (a: Item, b: Item) -> Bool in
            if a.start != b.start { return a.start < b.start }
            return a.end > b.end
        }
        var out: [Placed] = []
        var group: [(AgendaItem, Date, Date, Int)] = []
        var colEnds: [Date] = []
        var groupEnd = Date.distantPast
        func flush() {
            for (e, s, x, c) in group {
                let top = CGFloat(s.timeIntervalSince(start) / 3600) * h
                let height = max(CGFloat(x.timeIntervalSince(s) / 3600) * h, 18)
                out.append(Placed(event: e, top: top, height: height, col: c, cols: colEnds.count))
            }
            group = []; colEnds = []
        }
        for (e, s, x) in items {
            if s >= groupEnd { flush() }
            // 短的事件也按至少 20 分钟占位，免得文字压在一起
            let busyEnd = max(x, s.addingTimeInterval(20 * 60))
            if let c = colEnds.firstIndex(where: { $0 <= s }) {
                colEnds[c] = busyEnd
                group.append((e, s, x, c))
            } else {
                colEnds.append(busyEnd)
                group.append((e, s, x, colEnds.count - 1))
            }
            groupEnd = max(groupEnd, busyEnd)
        }
        flush()
        return out
    }

    /// 纵向位置 → 时间（按 15 分钟取整）
    private func time(at y: CGFloat) -> Date {
        let minutes = max(0, min(24 * 60 - 15, Int((y / h * 60 / 15).rounded(.down)) * 15))
        return Calendar.current.date(byAdding: .minute, value: minutes, to: Calendar.current.startOfDay(for: day)) ?? day
    }

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                backdrop
                eventBlocks(width: geo.size.width)
                if Calendar.current.isDateInToday(day) { nowLine }
            }
            .dropDestination(for: String.self) { items, p in
                guard let text = items.first?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return false }
                onCreate(time(at: p.y), text)
                return true
            } isTargeted: { dropping = $0 }
        }
        .frame(maxWidth: .infinity)
        .overlay(alignment: .leading) { Rectangle().fill(Theme.hairline).frame(width: 0.5) }
    }

    /// 空白处：双击新建（按半小时取整）；手机上长按新建（同系统「日历」，按 15 分钟取整）
    private var backdrop: some View {
        let fill: Color = dropping ? Color.accentColor.opacity(0.08) : Color.clear
        let press = LongPressGesture(minimumDuration: 0.45)
            .sequenced(before: DragGesture(minimumDistance: 0, coordinateSpace: .local))
            .onEnded { v in
                guard case .second(true, let drag?) = v else { return }
                pressed.toggle()
                onCreate(time(at: drag.startLocation.y), nil)
            }
        return Rectangle().fill(fill)
            .contentShape(Rectangle())
            .onTapGesture(count: 2, coordinateSpace: .local) { p in
                let t = time(at: p.y)
                let m = Calendar.current.component(.minute, from: t)
                onCreate(t.addingTimeInterval(TimeInterval(-(m % 30) * 60)), nil)
            }
            .gesture(press)
            .sensoryFeedback(.impact(weight: .medium), trigger: pressed)
    }

    private func eventBlocks(width w: CGFloat) -> some View {
        ForEach(Array(layout().enumerated()), id: \.offset) { _, p in
            placedBlock(p, width: w)
        }
    }

    private func placedBlock(_ p: Placed, width w: CGFloat) -> some View {
        let colW: CGFloat = (w - 4) / CGFloat(p.cols)
        let x: CGFloat = 2 + CGFloat(p.col) * colW
        return EventBlock(event: p.event, compact: p.height < 36, selected: selected == p.event,
                          onOpen: { onOpen(p.event) }, onDelete: { onDelete(p.event) })
            .frame(width: max(colW - 2, 10), height: p.height - 1)
            .offset(x: x, y: p.top)
    }

    /// 红线：现在
    private var nowLine: some View {
        TimelineView(.everyMinute) { ctx in
            let secs: TimeInterval = ctx.date.timeIntervalSince(Calendar.current.startOfDay(for: day))
            let y: CGFloat = CGFloat(secs / 3600) * h
            ZStack(alignment: .leading) {
                Rectangle().fill(Theme.danger).frame(height: 1.5)
                Circle().fill(Theme.danger).frame(width: 8, height: 8).offset(x: -4)
            }
            .offset(y: y - 0.75)
            .allowsHitTesting(false)
        }
    }
}

/// 时间格、月历里的一个事件块：日历颜色，鼠标移上去加深，单击在右边打开，右键菜单
private struct EventBlock: View {
    let event: AgendaItem
    var compact: Bool
    var selected: Bool
    let onOpen: () -> Void
    let onDelete: () -> Void
    @State private var hovering = false

    var body: some View {
        let c = event.color
        let declined = event.declinedByMe
        VStack(alignment: .leading, spacing: 1) {
            if compact {
                HStack(spacing: 4) {
                    if !event.isAllDay { Text(event.startDate.formatted(.dateTime.hour().minute())).monospacedDigit().foregroundStyle(c) }
                    Text(event.displayTitle).fontWeight(.medium).strikethrough(declined)
                }
                .lineLimit(1)
            } else {
                Text(event.displayTitle).fontWeight(.medium).strikethrough(declined).lineLimit(2)
                Text("\(event.startDate.formatted(.dateTime.hour().minute())) – \(event.endDate.formatted(.dateTime.hour().minute()))")
                    .monospacedDigit().foregroundStyle(Theme.secondaryInk).lineLimit(1)
                if let loc = event.location, !loc.isEmpty {
                    Text(loc).foregroundStyle(Theme.secondaryInk).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
        }
        .appFont(.caption)
        .foregroundStyle(declined ? Theme.tertiaryInk : Theme.ink)
        .padding(.horizontal, 5).padding(.vertical, compact ? 1 : 3)
        .frame(maxWidth: .infinity, maxHeight: compact && event.isAllDay ? nil : CGFloat.infinity, alignment: .topLeading)
        .background {
            RoundedRectangle(cornerRadius: Theme.Radius.xs).fill(selected ? c.opacity(0.45) : c.opacity(hovering ? 0.3 : 0.18))
        }
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: 4, bottomLeadingRadius: 4).fill(c).frame(width: 3)
        }
        .overlay { if selected { RoundedRectangle(cornerRadius: Theme.Radius.xs).stroke(c, lineWidth: 1) } }
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.xs))
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .onTapGesture(perform: onOpen)
        .contextMenu { EventMenu(event: event, onOpen: onOpen, onDelete: onDelete) } preview: { EventPreview(event: event) }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
    }
}

/// 铺满的月历（同系统「日历」的月视图）：格子里列出事件标题和到期待办，放不下的显示「还有 N 项」；
/// 单击选中、双击切到那一天的日视图，双击空白处新建
private struct MonthBoard: View {
    let month: DateInterval
    let selected: Date
    let inspected: AgendaItem?
    let events: (Date) -> [AgendaItem]
    let dues: (Date) -> [NoteTodo.Task]
    let onSelect: (Date) -> Void
    let onOpenDay: (Date) -> Void
    let onOpen: (AgendaItem) -> Void
    let onDelete: (AgendaItem) -> Void
    let onCreate: (Date) -> Void
    let onToggle: (NoteTodo.Task) -> Void

    private var cells: [Date?] {
        let cal = Calendar.mondayFirst
        let lead = (cal.component(.weekday, from: month.start) - cal.firstWeekday + 7) % 7
        var out: [Date?] = Array(repeating: nil, count: lead)
        var d = month.start
        while d < month.end {
            out.append(d)
            guard let n = cal.date(byAdding: .day, value: 1, to: d) else { break }
            d = n
        }
        while out.count % 7 != 0 { out.append(nil) }
        return out
    }

    var body: some View {
        let cells = self.cells
        let rows = cells.count / 7
        let heads = (0..<7).compactMap { Calendar.current.date(byAdding: .day, value: $0, to: Calendar.mondayFirst.dateInterval(of: .weekOfYear, for: month.start)?.start ?? month.start) }
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(heads, id: \.self) { d in
                    Text(d.formatted(.dateTime.weekday(.abbreviated))).appFont(.caption).foregroundStyle(Theme.secondaryInk)
                        .frame(maxWidth: .infinity, alignment: .trailing).padding(.trailing, 8).padding(.vertical, 4)
                }
            }
            Divider()
            GeometryReader { geo in
                let cellH = geo.size.height / CGFloat(max(rows, 1))
                // 日期一行约 24，每项约 17
                let fit = max(0, Int((cellH - 26) / 17))
                VStack(spacing: 0) {
                    ForEach(0..<rows, id: \.self) { r in
                        HStack(spacing: 0) {
                            ForEach(0..<7, id: \.self) { c in
                                cell(cells[r * 7 + c], fit: fit)
                                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                                    .overlay(alignment: .leading) { if c > 0 { Rectangle().fill(Theme.hairline).frame(width: 0.5) } }
                            }
                        }
                        .frame(height: cellH)
                        .overlay(alignment: .bottom) { Rectangle().fill(Theme.hairline).frame(height: 0.5) }
                    }
                }
            }
        }
    }

    @ViewBuilder private func cell(_ d: Date?, fit: Int) -> some View {
        if let d {
            let cal = Calendar.current
            let isSel = cal.isDate(d, inSameDayAs: selected)
            let isToday = cal.isDateInToday(d)
            let evs = events(d)
            let ts = dues(d)
            let total = evs.count + ts.count
            // 放不下时留一行给「还有 N 项」
            let room = total > fit ? max(0, fit - 1) : fit
            let shownEvents = Array(evs.prefix(room))
            let shownTasks = Array(ts.prefix(max(0, room - shownEvents.count)))
            VStack(alignment: .leading, spacing: 1) {
                HStack {
                    Spacer()
                    Text("\(cal.component(.day, from: d))")
                        .appFont(.callout, weight: isToday || isSel ? FontWeight.semibold : nil)
                        .foregroundStyle(isToday ? Color.white : Theme.ink)
                        .frame(minWidth: 24, minHeight: 24)
                        .background(Circle().fill(isToday ? Theme.danger : isSel ? Color.primary.opacity(0.1) : .clear))
                }
                ForEach(shownEvents, id: \.self) { e in
                    MonthItem(event: e, selected: inspected == e, onOpen: { onOpen(e) }, onDelete: { onDelete(e) })
                }
                ForEach(shownTasks) { t in
                    HStack(spacing: 3) {
                        Image(systemName: "circle").iconFont(.xxs).onTapGesture { onToggle(t) }
                        Text(TodoRow.plain(t.text)).lineLimit(1)
                    }
                    .appFont(.caption2)
                    .foregroundStyle(Theme.warn)
                    .draggable(TodoRow.plain(t.text))
                }
                if total > room {
                    Button { onOpenDay(d) } label: {
                        Text("还有 \(total - room) 项").appFont(.caption2, weight: .medium).foregroundStyle(Theme.secondaryInk)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(4)
            .background(isSel ? Color.accentColor.opacity(0.05) : Color.clear)
            .contentShape(Rectangle())
            .onTapGesture(count: 2) { onOpenDay(d) }
            .onTapGesture { onSelect(d) }
            .contextMenu {
                Button { onCreate(d) } label: { Label("新建日程", systemImage: "plus") }
                Button { onOpenDay(d) } label: { Label("查看这一天", systemImage: "calendar.day.timeline.left") }
            }
        } else {
            Color.primary.opacity(0.025)
        }
    }
}

/// 月历格子里的一个事件：日历颜色的小点 + 时间 + 标题（全天的整条上色）
private struct MonthItem: View {
    let event: AgendaItem
    let selected: Bool
    let onOpen: () -> Void
    let onDelete: () -> Void
    @State private var hovering = false

    var body: some View {
        let c = event.color
        HStack(spacing: 4) {
            if !event.isAllDay {
                Circle().fill(c).frame(width: 6, height: 6)
                Text(event.startDate.formatted(.dateTime.hour().minute())).monospacedDigit().foregroundStyle(Theme.secondaryInk)
            }
            Text(event.displayTitle).strikethrough(event.declinedByMe).lineLimit(1)
            Spacer(minLength: 0)
        }
        .appFont(.caption2)
        .foregroundStyle(Theme.ink)
        .padding(.horizontal, 3).padding(.vertical, 1)
        .background(RoundedRectangle(cornerRadius: 3).fill(
            event.isAllDay ? c.opacity(selected ? 0.45 : hovering ? 0.32 : 0.22)
            : selected ? c.opacity(0.3) : hovering ? Color.primary.opacity(0.06) : .clear))
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .onTapGesture(perform: onOpen)
        .contextMenu { EventMenu(event: event, onOpen: onOpen, onDelete: onDelete) }
    }
}

/// 宽屏右边的详情栏：系统的事件详情（可以回复邀请、编辑、删除），不用弹窗
private struct EventInspector: UIViewControllerRepresentable {
    let event: EKEvent
    let onClose: () -> Void

    func makeUIViewController(context: Context) -> UINavigationController {
        let vc = EKEventViewController()
        vc.event = event
        vc.allowsEditing = true
        vc.allowsCalendarPreview = true
        vc.delegate = context.coordinator
        let close = onClose
        vc.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { _ in close() })
        return UINavigationController(rootViewController: vc)
    }

    func updateUIViewController(_ vc: UINavigationController, context: Context) {
        context.coordinator.onClose = onClose
    }

    func makeCoordinator() -> Coordinator { Coordinator(onClose: onClose) }

    final class Coordinator: NSObject, EKEventViewDelegate {
        var onClose: () -> Void
        init(onClose: @escaping () -> Void) { self.onClose = onClose }
        func eventViewController(_ controller: EKEventViewController, didCompleteWith action: EKEventViewAction) {
            // 删除了、或者点了「完成」：收起
            onClose()
        }
    }
}

/// 长按日程时的预览（同系统「日历」）：标题、时间、地点、日历、参与人数、备注开头
private struct EventPreview: View {
    let event: AgendaItem

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                RoundedRectangle(cornerRadius: 2).fill(event.color).frame(width: 4)
                VStack(alignment: .leading, spacing: 4) {
                    Text(event.displayTitle).appFont(.headline).strikethrough(event.declinedByMe)
                    Text(timeText).appFont(.subheadline).foregroundStyle(.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            if let loc = event.location, !loc.isEmpty {
                Label(loc, systemImage: "mappin").appFont(.subheadline).lineLimit(2)
            }
            if event.systemEvent.flatMap(CalendarLinks.meeting) != nil {
                Label("视频会议", systemImage: "video").appFont(.subheadline)
            }
            HStack(spacing: 12) {
                Label(event.calendar?.title ?? "Ardelva", systemImage: "calendar")
                if let n = event.attendees?.count, n > 0 { Label("\(n) 人", systemImage: "person.2") }
                if event.hasRecurrenceRules { Image(systemName: "repeat") }
            }
            .appFont(.caption).foregroundStyle(.secondary)
            if let notes = event.notes?.trimmingCharacters(in: .whitespacesAndNewlines), !notes.isEmpty {
                Divider()
                Text(notes).appFont(.footnote).foregroundStyle(.secondary).lineLimit(4)
            }
        }
        .padding(16)
        .frame(width: 300, alignment: .leading)
    }

    private var timeText: String {
        if event.isAllDay { return event.startDate.formatted(.dateTime.month().day().weekday(.wide)) + " · " + String(localized: "全天") }
        let day = event.startDate.formatted(.dateTime.month().day().weekday(.abbreviated))
        return "\(day) \(event.startDate.formatted(.dateTime.hour().minute())) – \(event.endDate.formatted(.dateTime.hour().minute()))"
    }
}

struct EventRow: View {
    let event: AgendaItem
    let day: Date

    private var timeText: String {
        if event.isAllDay { return String(localized: "全天") }
        let f = Date.FormatStyle.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)
        let cal = Calendar.current
        // 跨天的事件：这一天之前开始的显示「…」
        let s = cal.isDate(event.startDate, inSameDayAs: day) ? event.startDate.formatted(f) : "…"
        let e = cal.isDate(event.endDate, inSameDayAs: day) ? event.endDate.formatted(f) : "…"
        return "\(s)\n\(e)"
    }

    /// 别人发来的邀请：自己的回复状态
    private var myStatus: EKParticipantStatus? {
        guard let event = event.systemEvent, event.hasAttendees, event.organizer?.isCurrentUser == false,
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
                .fixedSize(horizontal: true, vertical: true)
                .frame(minWidth: 44, alignment: .leading)
                .layoutPriority(1)
            RoundedRectangle(cornerRadius: 2)
                .fill(event.color)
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
                    Text(event.calendar?.title ?? "Ardelva")
                    if event.hasRecurrenceRules { Image(systemName: "repeat") }
                    if let s = inviteStatus { Text("邀请 · \(s)").foregroundStyle(unanswered ? Theme.warn : .secondary) }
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

    /// 云端模式：让助理按一句话填好（带上之后两周的忙碌时段，免得排到冲突的时间）
    static func assist(api: CloudAPI, store: EKEventStore, text: String) async throws -> CalendarEventDraft {
        struct Interval: Encodable { let start: Int64; let end: Int64 }
        struct Body: Encodable { let text: String; let busy: [Interval] }
        struct Reply: Decodable { let draft: CalendarEventDraft }
        let now = Date.now
        let pred = store.predicateForEvents(withStart: now.addingTimeInterval(-86400), end: now.addingTimeInterval(16 * 86400), calendars: nil)
        let intervals = store.events(matching: pred)
            .filter { !$0.isAllDay && $0.availability != .free && $0.status != .canceled }
            .prefix(500)
            .map { Interval(start: Int64($0.startDate.timeIntervalSince1970 * 1000), end: Int64($0.endDate.timeIntervalSince1970 * 1000)) }
        let r = try await api.request("POST", "/calendar/draft", body: Body(text: text, busy: Array(intervals)), as: Reply.self, timeout: 90)
        return r.draft
    }

    struct PlannedTask: Codable {
        let text: String
        let due: String?
    }
    private struct QuickReply: Decodable {
        let kind: String
        let due: String?
        let text: String?
        let draft: CalendarEventDraft?
        let tasks: [PlannedTask]?
        let events: [CalendarEventDraft]?
    }

    static func inspirationPlan(api: CloudAPI, store: EKEventStore, text: String) async throws
        -> (tasks: [PlannedTask], events: [CalendarEventDraft]) {
        let r = try await requestQuick(api: api, store: store, text: text)
        if r.kind == "batch", let tasks = r.tasks, let events = r.events, !tasks.isEmpty || !events.isEmpty {
            return (tasks, events)
        }
        if r.kind == "task", let item = r.text, !item.isEmpty { return ([PlannedTask(text: item, due: r.due)], []) }
        if r.kind == "event", let draft = r.draft { return ([], [draft]) }
        throw URLError(.cannotParseResponse)
    }

    private static func requestQuick(api: CloudAPI, store: EKEventStore, text: String) async throws -> QuickReply {
        struct Interval: Encodable { let start: Int64; let end: Int64 }
        struct Body: Encodable { let text: String; let busy: [Interval]; let classify = true; let inspiration = true }
        var intervals: [Interval] = []
        if EKEventStore.authorizationStatus(for: .event) == .fullAccess {
            let now = Date.now
            let pred = store.predicateForEvents(withStart: now.addingTimeInterval(-86400), end: now.addingTimeInterval(16 * 86400), calendars: nil)
            intervals = store.events(matching: pred)
                .filter { !$0.isAllDay && $0.availability != .free && $0.status != .canceled }
                .prefix(500)
                .map { Interval(start: Int64($0.startDate.timeIntervalSince1970 * 1000), end: Int64($0.endDate.timeIntervalSince1970 * 1000)) }
        }
        return try await api.request("POST", "/calendar/draft", body: Body(text: text, busy: intervals),
                                     as: QuickReply.self, timeout: 90)
    }

    /// 本机模式（没有助理）：按规则认出日期（今天 / 明天 / 后天 / @周五 等）和钟点，其余文字当标题，一小时，
    /// 打开系统新建界面让你补全
    static func local(_ text: String, now: Date = .now) -> CalendarEventDraft {
        var title = text
        let cal = Calendar.current
        var day = cal.startOfDay(for: now)
        let todayStr = NoteTodo.today(now)
        // 日期：@词 优先，其次句子里的「明天」「后天」「tomorrow」
        if let r = title.range(of: #"@(\S+)"#, options: .regularExpression),
           let d = NoteTodo.dateFromWord(String(title[r].dropFirst()), today: todayStr), let date = NoteTodo.localDate(d) {
            day = date
            title.removeSubrange(r)
        } else {
            for (w, n) in [("后天", 2), ("明天", 1), ("明早", 1), ("今天", 0), ("tomorrow", 1), ("today", 0)] {
                if let r = title.range(of: w, options: .caseInsensitive) {
                    day = cal.date(byAdding: .day, value: n, to: day) ?? day
                    title.removeSubrange(r)
                    break
                }
            }
        }
        // 钟点：15:30、3 点（半）、三点、3pm；下午 / 晚上 / pm 加 12 小时
        let lower = text.lowercased()
        let afternoon = ["下午", "晚上", "傍晚", "pm", "p.m."].contains { lower.contains($0) }
        var hour: Int?, minute = 0
        let nums: [Character: Int] = ["一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10]
        func chinese(_ s: Substring) -> Int? {
            if s == "十" { return 10 }
            if s.hasPrefix("十") { return 10 + (nums[s.last!] ?? 0) }
            if s.hasSuffix("十") { return (nums[s.first!] ?? 0) * 10 }
            if s.count == 3, s.dropFirst().first == "十" { return (nums[s.first!] ?? 0) * 10 + (nums[s.last!] ?? 0) }
            return s.count == 1 ? nums[s.first!] : nil
        }
        if let r = title.range(of: #"\d{1,2}\s*[:：]\s*\d{2}"#, options: .regularExpression) {
            let parts = title[r].split(whereSeparator: { $0 == ":" || $0 == "：" }).map { $0.trimmingCharacters(in: .whitespaces) }
            hour = Int(parts[0]); minute = Int(parts[1]) ?? 0
            title.removeSubrange(r)
        } else if let r = title.range(of: #"(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(点|點|时|時)(半|\d{1,2}\s*分?)?|\d{1,2}\s*(am|pm)"#, options: [.regularExpression, .caseInsensitive]) {
            let m = title[r]
            let digits = m.prefix { $0.isNumber }
            let head = m.prefix { nums[$0] != nil }
            hour = Int(String(digits)) ?? chinese(head)
            if m.hasSuffix("半") { minute = 30 }
            else if let mr = m.range(of: #"(点|點|时|時)\s*(\d{1,2})"#, options: .regularExpression),
                    let v = Int(m[mr].filter(\.isNumber)) { minute = v }
            title.removeSubrange(r)
        } else if lower.contains("noon") || text.contains("中午") {
            hour = 12
        }
        for w in ["上午", "下午", "晚上", "傍晚", "中午", "早上", "明早", "noon", " at ", "pm", "am"] {
            title = title.replacingOccurrences(of: w, with: " ", options: .caseInsensitive)
        }
        title = title.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        var d = CalendarEventDraft()
        d.title = title.isEmpty ? text : title
        if var h = hour {
            if afternoon && h < 12 { h += 12 }
            let start = cal.date(bySettingHour: min(h, 23), minute: min(minute, 59), second: 0, of: day) ?? day
            d.start = start.timeIntervalSince1970 * 1000
            d.end = d.start! + 3600 * 1000
        } else {
            let start = cal.date(bySettingHour: 9, minute: 0, second: 0, of: day) ?? day
            d.start = start.timeIntervalSince1970 * 1000
            d.end = d.start! + 3600 * 1000
        }
        return d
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

/// 系统的新建事件界面，默认放在系统设定的默认日历里；draft 是助理填好的内容
struct EventEditSheet: UIViewControllerRepresentable {
    let store: EKEventStore
    let day: Date
    var draft: CalendarEventDraft? = nil
    var onSaved: (() -> Void)? = nil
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

    func makeCoordinator() -> Coordinator {
        Coordinator { action in
            if action == .saved { onSaved?() }
            dismiss()
        }
    }

    final class Coordinator: NSObject, EKEventEditViewDelegate {
        let dismiss: (EKEventEditViewAction) -> Void
        init(dismiss: @escaping (EKEventEditViewAction) -> Void) { self.dismiss = dismiss }
        func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) { dismiss(action) }
    }
}
