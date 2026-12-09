import SwiftUI

// 「计划」标签页（和网页一致）：顶部切换 今天 / 日历 / 待办。
// 今天：已过期、今天、明天的待办，下面是今天和之后 7 天的日程（云端模式会议点「记笔记」，也可以开「临时会议」）；
// 日历：手机上所有日历的日 / 列表视图，带待办到期日；待办：全部笔记的待办汇总。
// 待办和日程以前在笔记页右上角，现在都在这里；从这里打开的笔记在本页打开，返回回到计划。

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

    private var tabPicker: some View {
        Picker("计划", selection: $tab) {
            ForEach(PlanTab.allCases, id: \.self) { Text($0.label).tag($0) }
        }
        .pickerStyle(.segmented)
        .frame(width: 220)
    }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                switch tab {
                case .today: MeetingAgendaView(path: $path, showTodos: true)
                case .calendar: CalendarAgendaView()
                case .todo: TodosView(path: $path)
                }
            }
            #if targetEnvironment(macCatalyst)
            // Mac 上窗口的标题栏不显示导航栏中间（principal）的内容：切换条放在页面顶上
            .safeAreaInset(edge: .top, spacing: 0) {
                tabPicker.padding(.vertical, 8).frame(maxWidth: .infinity).background(.bar)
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
    }
}
