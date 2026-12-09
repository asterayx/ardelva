import SwiftUI

// 「计划」标签页（和网页一致）：顶部切换 今天 / 日历 / 待办。
// 今天：已过期、今天、明天的待办，下面是今天和之后 7 天的日程（云端模式会议点「记笔记」，也可以开「临时会议」）；
// 日历：手机上所有日历的日 / 列表视图，带待办到期日；待办：全部笔记的待办汇总。
// 待办和日程以前在笔记页右上角，现在都在这里；从这里打开的笔记在本页打开，返回回到计划。

extension View {
    /// 计划页根页面（今天 / 日历 / 待办）的标题：Mac 上顶栏已经有这三个的切换，不再重复写标题
    func planTitle(_ title: LocalizedStringKey) -> some View {
        #if targetEnvironment(macCatalyst)
        navigationTitle("")
        #else
        navigationTitle(title)
        #endif
    }
}

enum PlanTab: String, CaseIterable {
    case today, calendar, todo
    var label: String {
        switch self {
        case .today: return String(localized: "今天")
        case .calendar: return String(localized: "日历")
        case .todo: return String(localized: "待办")
        }
    }
}

struct PlanView: View {
    @AppStorage("planTab") private var tab = PlanTab.today
    @State private var path: [NotesRoute] = []

    @AppStorage("calendarMode") private var calendarMode = CalendarMode.day
    @Environment(\.horizontalSizeClass) private var hsize
    /// 宽屏的日历页顶上有自己的 日 / 周 / 月 分段切换，这里不再循环
    private var cycles: Bool { hsize != .regular }

    /// 顶上的切换条：已经在「日历」时再点一次，按 日 → 周 → 月 循环（选中时标出当前是哪种）
    private var tabPicker: some View {
        HStack(spacing: 2) {
            ForEach(PlanTab.allCases, id: \.self) { t in
                let on = tab == t
                Button {
                    if on && t == .calendar && cycles { calendarMode = calendarMode.next } else { tab = t }
                } label: {
                    Group {
                        if t == .calendar && on && cycles { Text("\(t.label) · \(calendarMode.label)") } else { Text(t.label) }
                    }
                    .appFont(.subheadline, weight: on ? FontWeight.semibold : nil)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .background(Capsule().fill(on ? Color.primary.opacity(0.12) : .clear))
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityHint(t == .calendar && on && cycles ? String(localized: "再点一次切换日、周、月视图") : "")
            }
        }
        .padding(3)
        .background(Capsule().fill(Color.primary.opacity(0.06)))
        .animation(.snappy, value: tab)
    }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                switch tab {
                case .today:
                    if hsize == .regular { TodayWideView(path: $path) } else { MeetingAgendaView(path: $path, showTodos: true) }
                case .calendar: CalendarAgendaView()
                case .todo: TodosView(path: $path)
                }
            }
            #if targetEnvironment(macCatalyst)
            // Mac 上窗口的标题栏不显示导航栏中间（principal）的内容：切换条放在顶栏左边，
            // 页面自己不再写标题（见 planTitle），不用单独一行再写一遍当前是哪一页
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { tabPicker }
            }
            #else
            .toolbar {
                ToolbarItem(placement: .principal) { tabPicker }
            }
            #endif
            .navigationBarTitleDisplayMode(.inline)
            .mainMenuButton(title: nil)
            .navigationDestination(for: NotesRoute.self) { r in
                switch r {
                case .folder(let f): NotesFolderView(folder: f, path: $path)
                case .note(let p): NoteDetailView(path: p, nav: $path)
                case .tags(let t): TagsView(tag: t, path: $path)
                case .todos: TodosView(path: $path)
                case .agenda: MeetingAgendaView(path: $path)
                }
            }
        }
        .modifier(TaskUndoBar(active: path.isEmpty))
    }
}

/// 宽屏（iPad、Mac）的「今天」：左边今天和之后几天的日程（会议记笔记），右边近期待办和快速添加，同时看得到
private struct TodayWideView: View {
    @Binding var path: [NotesRoute]
    @State private var selection: String?

    var body: some View {
        HStack(spacing: 0) {
            MeetingAgendaView(path: $path, showTodos: true, listTodos: false)
                .frame(maxWidth: .infinity)
            Divider()
            VStack(spacing: 0) {
                TaskQuickAdd.bar(defaultToday: true)
                List(selection: $selection) {
                    TodoSections(path: $path, only: [.overdue, .today, .tomorrow])
                }
                .listStyle(.insetGrouped)
                .modifier(TaskKeys(selection: $selection, path: $path))
            }
            .background(Color(uiColor: .systemGroupedBackground))
            .frame(minWidth: 320, idealWidth: 400, maxWidth: 440)
        }
        .planTitle("今天")
    }
}
