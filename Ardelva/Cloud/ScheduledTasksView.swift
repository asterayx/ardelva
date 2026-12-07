import SwiftUI

/// 设置 > 云端 Agent > 定时任务（仅云端模式）
struct ScheduledTasksView: View {
    @Environment(CloudSession.self) private var cloud
    @State private var tasks: [ScheduledTask] = []
    @State private var loading = false
    @State private var loaded = false
    @State private var errorText: String?
    @State private var info: String?
    @State private var editing: TaskEditItem?

    var body: some View {
        List {
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red) }
            }
            if let info {
                Section { Text(info).appFont(.footnote).foregroundStyle(.secondary) }
            }
            Section {
                ForEach(tasks) { t in
                    TaskRow(task: t,
                            open: { if let id = t.conversationID { cloud.showConversation(id) } },
                            setEnabled: { on in Task { await setEnabled(t, on) } })
                        .swipeActions(edge: .trailing) {
                            Button("删除", role: .destructive) { Task { await delete(t) } }
                            Button("编辑") { editing = TaskEditItem(task: t) }.tint(.blue)
                        }
                        .swipeActions(edge: .leading) {
                            Button("立即运行") { Task { await runNow(t) } }.tint(.green)
                        }
                        .contextMenu {
                            Button("立即运行", systemImage: "play") { Task { await runNow(t) } }
                            Button("编辑", systemImage: "pencil") { editing = TaskEditItem(task: t) }
                            if t.conversationID != nil {
                                Button("打开对话", systemImage: "bubble.left") {
                                    if let id = t.conversationID { cloud.showConversation(id) }
                                }
                            }
                            Button("删除", systemImage: "trash", role: .destructive) { Task { await delete(t) } }
                        }
                }
            } footer: {
                Text("到点后服务器以你的身份把内容发到任务专用的对话里，完成后推送结果（手机不用开着）。轻点打开对话，左滑编辑或删除，右滑立即运行。也可以直接对助理说「每天早上 8 点给我汇总新闻」。").appFont(.footnote)
            }
        }
        .overlay {
            if loaded && tasks.isEmpty && errorText == nil {
                ContentUnavailableView("还没有定时任务", systemImage: "alarm",
                                       description: Text("点右上角 + 新建，或者让助理帮你安排"))
            } else if loading && !loaded {
                ProgressView()
            }
        }
        .navigationTitle("定时任务")
        .toolbar {
            Button { editing = TaskEditItem(task: nil) } label: { Image(systemName: "plus") }
                .accessibilityLabel("新建定时任务")
        }
        .sheet(item: $editing) { item in
            NavigationStack {
                TaskEditView(original: item.task) { saved in
                    if let i = tasks.firstIndex(where: { $0.id == saved.id }) { tasks[i] = saved } else { tasks.append(saved) }
                }
            }
        }
        .refreshable { await load() }
        .task { await load() }
        .onChange(of: cloud.tasksVersion) { Task { await load() } }
    }

    private func load() async {
        guard cloud.isActive else {
            errorText = String(localized: "定时任务需要开启云端模式。")
            return
        }
        loading = true
        defer { loading = false }
        do {
            let list = try await cloud.fetchTasks()
            tasks = list.sorted { a, b in
                (a.nextRunAt ?? .distantFuture) < (b.nextRunAt ?? .distantFuture)
            }
            errorText = nil
        } catch {
            errorText = String(localized: "加载失败：\(error.localizedDescription)")
        }
        loaded = true
    }

    private func setEnabled(_ t: ScheduledTask, _ on: Bool) async {
        do {
            let saved = try await cloud.updateTask(t.id, ScheduledTaskBody(enabled: on))
            if let i = tasks.firstIndex(where: { $0.id == t.id }) { tasks[i] = saved }
        } catch {
            errorText = String(localized: "修改失败：\(error.localizedDescription)")
        }
    }

    private func delete(_ t: ScheduledTask) async {
        do {
            try await cloud.deleteTask(t.id)
            tasks.removeAll { $0.id == t.id }
            info = String(localized: "已删除「\(t.title)」，它的对话仍然保留。")
        } catch {
            errorText = String(localized: "删除失败：\(error.localizedDescription)")
        }
    }

    private func runNow(_ t: ScheduledTask) async {
        do {
            try await cloud.runTaskNow(t.id)
            info = String(localized: "「\(t.title)」已开始运行，结果会出现在它的对话里。")
        } catch {
            errorText = String(localized: "运行失败：\(error.localizedDescription)")
        }
    }
}

struct TaskEditItem: Identifiable {
    let id = UUID()
    let task: ScheduledTask?
}

private struct TaskRow: View {
    let task: ScheduledTask
    let open: () -> Void
    let setEnabled: (Bool) -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(task.title.isEmpty ? String(localized: "未命名任务") : task.title)
                    .foregroundStyle(task.isEnabled ? Color.primary : Color.secondary)
                    .lineLimit(1).truncationMode(.tail)
                Text(task.schedule.description).appFont(.subheadline).foregroundStyle(.secondary)
                if task.isEnabled, let next = task.nextRunAt {
                    Text("下次：\(next.formatted(date: .abbreviated, time: .shortened))")
                        .appFont(.caption).foregroundStyle(.secondary)
                } else if !task.isEnabled {
                    Text("已暂停").appFont(.caption).foregroundStyle(.secondary)
                }
                if let s = task.lastStatusText {
                    let when = task.lastRunAt.map { " · " + $0.formatted(date: .abbreviated, time: .shortened) } ?? ""
                    Label("上次：\(s)\(when)", systemImage: statusIcon)
                        .appFont(.caption)
                        .foregroundStyle(statusColor)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture(perform: open)
            Toggle("启用", isOn: Binding(get: { task.isEnabled }, set: { setEnabled($0) }))
                .labelsHidden()
                .fixedSize()
        }
        .accessibilityElement(children: .combine)
    }

    private var statusIcon: String {
        switch task.lastStatus {
        case "ok"?: return "checkmark.circle"
        case "skipped"?: return "forward"
        default: return "xmark.octagon"
        }
    }

    private var statusColor: Color {
        switch task.lastStatus {
        case "ok"?: return .green
        case "skipped"?: return .orange
        default: return .red
        }
    }
}

// MARK: - 新建 / 编辑

private enum ScheduleKind: String, CaseIterable, Identifiable {
    case daily, monthly, interval, once
    var id: String { rawValue }
    var label: String {
        switch self {
        case .daily: return String(localized: "每天 / 每周")
        case .monthly: return String(localized: "每月")
        case .interval: return String(localized: "间隔")
        case .once: return String(localized: "一次")
        }
    }
}

struct TaskEditView: View {
    let original: ScheduledTask?
    let onSaved: (ScheduledTask) -> Void
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss

    @State private var title: String
    @State private var prompt: String
    @State private var kind: ScheduleKind
    @State private var time: Date
    @State private var weekdays: Set<Int>
    @State private var day: Int
    @State private var minutes: Int
    @State private var onceAt: Date
    @State private var notify: Bool
    @State private var enabled: Bool
    @State private var saving = false
    @State private var errorText: String?

    init(original: ScheduledTask?, onSaved: @escaping (ScheduledTask) -> Void) {
        self.original = original
        self.onSaved = onSaved
        _title = State(initialValue: original?.title ?? "")
        _prompt = State(initialValue: original?.prompt ?? "")
        _notify = State(initialValue: original?.notify ?? true)
        _enabled = State(initialValue: original?.isEnabled ?? true)
        var k = ScheduleKind.daily
        var t = TaskEditView.date(fromTime: "08:00")
        var w: Set<Int> = []
        var d = 1
        var m = 120
        var once = Date().addingTimeInterval(3600)
        if let s = original?.schedule {
            switch s {
            case .once(let at):
                k = .once
                once = at
            case .daily(let time, let days):
                k = .daily
                t = TaskEditView.date(fromTime: time)
                w = Set(days ?? [])
            case .monthly(let dd, let time):
                k = .monthly
                d = dd
                t = TaskEditView.date(fromTime: time)
            case .interval(let mm):
                k = .interval
                m = mm
            }
        }
        _kind = State(initialValue: k)
        _time = State(initialValue: t)
        _weekdays = State(initialValue: w)
        _day = State(initialValue: max(1, min(31, d)))
        _minutes = State(initialValue: max(30, m))
        _onceAt = State(initialValue: once)
    }

    var body: some View {
        Form {
            Section {
                TextField("标题，例如 早间新闻", text: $title)
                TextField("让助理做什么，例如 汇总今天的科技新闻，三条以内", text: $prompt, axis: .vertical)
                    .lineLimit(3...8)
            } header: {
                Text("任务").appFont(.footnote)
            } footer: {
                Text("到点后，这段内容会作为你的消息发给助理。").appFont(.footnote)
            }

            Section {
                Picker("重复", selection: $kind) {
                    ForEach(ScheduleKind.allCases) { Text($0.label).tag($0) }
                }
                switch kind {
                case .daily:
                    DatePicker("时间", selection: $time, displayedComponents: .hourAndMinute)
                    weekdayPicker
                case .monthly:
                    Stepper("每月 \(day) 日", value: $day, in: 1...31)
                    DatePicker("时间", selection: $time, displayedComponents: .hourAndMinute)
                case .interval:
                    Stepper(TaskSchedule.everyText(minutes: minutes), value: $minutes, in: 30...(7 * 1440), step: 30)
                case .once:
                    DatePicker("时间", selection: $onceAt, in: Date()..., displayedComponents: [.date, .hourAndMinute])
                }
                LabeledContent("预览", value: schedule.description)
            } header: {
                Text("时间").appFont(.footnote)
            }

            Section {
                Toggle("完成后推送结果", isOn: $notify)
                Toggle("启用", isOn: $enabled)
            }

            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red) }
            }
        }
        .navigationTitle(original == nil ? String(localized: "新建定时任务") : String(localized: "编辑定时任务"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                if saving {
                    ProgressView()
                } else {
                    Button("保存") { Task { await save() } }
                        .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }

    /// 周一到周日，都不选表示每天
    private var weekdayPicker: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                ForEach(1...7, id: \.self) { d in
                    let on = weekdays.contains(d)
                    Button {
                        if on { weekdays.remove(d) } else { weekdays.insert(d) }
                    } label: {
                        Text(TaskSchedule.weekdayInitial(d) ?? "")
                            .appFont(.subheadline)
                            .frame(maxWidth: .infinity, minHeight: 32)
                            .background(on ? Color.accentColor : Color(.secondarySystemBackground),
                                        in: RoundedRectangle(cornerRadius: 8))
                            .foregroundStyle(on ? Color.white : Color.primary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(TaskSchedule.weekdayName(d) ?? "")
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
            HStack {
                Button("工作日") { weekdays = [1, 2, 3, 4, 5] }
                Button("周末") { weekdays = [6, 7] }
                Button("每天") { weekdays = [] }
            }
            .buttonStyle(.borderless)
            .appFont(.caption)
            Text("都不选表示每天").appFont(.caption2).foregroundStyle(.secondary)
        }
        .padding(.vertical, 4)
    }

    private var schedule: TaskSchedule {
        switch kind {
        case .daily:
            let days = weekdays.count == 7 || weekdays.isEmpty ? nil : weekdays.sorted()
            return .daily(time: Self.timeString(time), weekdays: days)
        case .monthly:
            return .monthly(day: day, time: Self.timeString(time))
        case .interval:
            return .interval(minutes: max(30, minutes))
        case .once:
            return .once(at: onceAt)
        }
    }

    private func save() async {
        let p = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        var t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { t = String(p.prefix(20)) }
        saving = true
        defer { saving = false }
        let body = ScheduledTaskBody(title: t, prompt: p, schedule: schedule, notify: notify, enabled: enabled)
        do {
            let saved: ScheduledTask
            if let original {
                saved = try await cloud.updateTask(original.id, body)
            } else {
                saved = try await cloud.createTask(body)
            }
            onSaved(saved)
            dismiss()
        } catch {
            errorText = String(localized: "保存失败：\(error.localizedDescription)")
        }
    }

    static func timeString(_ d: Date) -> String {
        let c = Calendar.current.dateComponents([.hour, .minute], from: d)
        return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
    }

    static func date(fromTime s: String) -> Date {
        let parts = s.split(separator: ":").compactMap { Int($0) }
        let h = parts.first ?? 8
        let m = parts.count > 1 ? parts[1] : 0
        return Calendar.current.date(bySettingHour: max(0, min(23, h)), minute: max(0, min(59, m)), second: 0, of: Date()) ?? Date()
    }
}
