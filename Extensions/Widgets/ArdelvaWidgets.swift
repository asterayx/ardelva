import SwiftUI
import WidgetKit

/// 桌面小组件：今天的待办、几个常用入口。数据是主 App 写在 App Group 里的一小份（WidgetSnapshot），小组件自己不联网
@main
struct ArdelvaWidgets: WidgetBundle {
    var body: some Widget {
        TodayTodosWidget()
        QuickActionsWidget()
    }
}

// MARK: 今天的待办

struct TodosEntry: TimelineEntry {
    let date: Date
    let overdue: [WidgetSnapshot.Todo]
    let today: [WidgetSnapshot.Todo]
    var all: [WidgetSnapshot.Todo] { overdue + today }
}

struct TodosProvider: TimelineProvider {
    func placeholder(in context: Context) -> TodosEntry {
        TodosEntry(date: .now, overdue: [], today: [
            .init(id: "1", text: String(localized: "整理会议纪要")), .init(id: "2", text: String(localized: "回复报价")),
        ])
    }

    private func entry(at date: Date) -> TodosEntry {
        let due = WidgetSnapshot.load().due(on: WidgetSnapshot.day(date))
        return TodosEntry(date: date, overdue: due.overdue, today: due.today)
    }

    func getSnapshot(in context: Context, completion: @escaping (TodosEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : entry(at: .now))
    }

    /// 现在一份，过了零点再算一份（到期日是明天的变成今天的）
    func getTimeline(in context: Context, completion: @escaping (Timeline<TodosEntry>) -> Void) {
        let now = Date()
        let midnight = Calendar.current.nextDate(after: now, matching: DateComponents(hour: 0, minute: 0, second: 5), matchingPolicy: .nextTime) ?? now.addingTimeInterval(86_400)
        completion(Timeline(entries: [entry(at: now), entry(at: midnight)], policy: .after(midnight.addingTimeInterval(60))))
    }
}

struct TodayTodosWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "TodayTodos", provider: TodosProvider()) { entry in
            TodosWidgetView(entry: entry)
                .containerBackground(.background, for: .widget)
                .widgetURL(URL(string: "ardelva://plan"))
        }
        .configurationDisplayName("今天的待办")
        .description("已过期和今天要做的待办。")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular])
    }
}

struct TodosWidgetView: View {
    let entry: TodosEntry
    @Environment(\.widgetFamily) private var family

    private var limit: Int { family == .systemSmall ? 3 : 4 }

    var body: some View {
        if family == .accessoryRectangular { lockScreen } else { list }
    }

    /// 锁屏上谁都看得到：只显示有几项，不显示待办的内容
    private var lockScreen: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("今天").font(.headline)
            if entry.all.isEmpty {
                Text("今天没有要做的").font(.subheadline).foregroundStyle(.secondary)
            } else {
                Text("\(entry.all.count) 项待办").font(.subheadline)
                if !entry.overdue.isEmpty { Text("其中 \(entry.overdue.count) 项已过期").font(.caption).foregroundStyle(.secondary) }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var list: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Text("今天").font(.headline)
                Spacer(minLength: 0)
                if !entry.all.isEmpty {
                    Text("\(entry.all.count)").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                }
            }
            if entry.all.isEmpty {
                Text("今天没有要做的").font(.subheadline).foregroundStyle(.secondary)
                Spacer(minLength: 0)
            } else {
                ForEach(entry.all.prefix(limit)) { t in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "circle").font(.caption2)
                            .foregroundStyle(entry.overdue.contains(t) ? StatusColor.danger : Color.secondary)
                        Text(t.text).font(.subheadline).lineLimit(1).privacySensitive()
                    }
                }
                if entry.all.count > limit {
                    Text("还有 \(entry.all.count - limit) 项").font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

// MARK: 常用入口

struct ActionsEntry: TimelineEntry { let date: Date }

struct ActionsProvider: TimelineProvider {
    func placeholder(in context: Context) -> ActionsEntry { ActionsEntry(date: .now) }
    func getSnapshot(in context: Context, completion: @escaping (ActionsEntry) -> Void) { completion(ActionsEntry(date: .now)) }
    func getTimeline(in context: Context, completion: @escaping (Timeline<ActionsEntry>) -> Void) {
        completion(Timeline(entries: [ActionsEntry(date: .now)], policy: .never))
    }
}

struct QuickActionsWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "QuickActions", provider: ActionsProvider()) { _ in
            HStack(spacing: 10) {
                action("新对话", "square.and.pencil", "ardelva://new-chat")
                action("今日手帐", "book", "ardelva://daily")
                action("灵感", "lightbulb", "ardelva://inspiration")
            }
            .containerBackground(.background, for: .widget)
        }
        .configurationDisplayName("常用入口")
        .description("新对话、今日手帐、记一条灵感。")
        .supportedFamilies([.systemMedium])
    }

    private func action(_ title: LocalizedStringKey, _ icon: String, _ url: String) -> some View {
        Link(destination: URL(string: url)!) {
            VStack(spacing: 8) {
                Image(systemName: icon).font(.title2)
                Text(title).font(.footnote.weight(.medium)).lineLimit(1).minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 14))
        }
    }
}
