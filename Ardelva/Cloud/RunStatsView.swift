import SwiftUI
import Charts

/// 设置 > 云端 Agent > 运行统计（仅云端模式）
struct RunStatsView: View {
    @Environment(CloudSession.self) private var cloud
    @State private var days = 7
    @State private var stats: CloudStats?
    @State private var runs: [RunLog] = []
    @State private var loading = false
    @State private var errorText: String?

    var body: some View {
        List {
            Section {
                Picker("范围", selection: $days) {
                    Text("7 天").tag(7)
                    Text("30 天").tag(30)
                }
                .pickerStyle(.segmented)
            }
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red) }
            }
            if let t = stats?.totals {
                Section {
                    LabeledContent("运行次数", value: StatFormat.count(t.runs))
                    LabeledContent("成功率", value: StatFormat.ratio(t.ok, t.runs))
                    LabeledContent("出错", value: StatFormat.count(t.errors))
                    LabeledContent("输入 tokens", value: StatFormat.count(t.inputTokens))
                    LabeledContent("输出 tokens", value: StatFormat.count(t.outputTokens))
                    LabeledContent("缓存命中率", value: cacheRate(t))
                    LabeledContent("平均首字延迟", value: StatFormat.ms(t.avgFirstTokenMs))
                    LabeledContent("平均耗时", value: StatFormat.ms(t.avgDurationMs))
                    LabeledContent("工具调用", value: StatFormat.count(t.toolCalls))
                    LabeledContent("工具出错率", value: StatFormat.ratio(t.toolErrors, t.toolCalls))
                } header: {
                    Text("总计").appFont(.footnote)
                }
            }
            if let list = stats?.days, !list.isEmpty {
                Section {
                    Chart(list) { d in
                        BarMark(x: .value("日期", d.shortLabel), y: .value("成功", d.ok ?? 0))
                            .foregroundStyle(by: .value("结果", "成功"))
                        BarMark(x: .value("日期", d.shortLabel), y: .value("出错", d.errors ?? 0))
                            .foregroundStyle(by: .value("结果", "出错"))
                    }
                    .chartForegroundStyleScale(["成功": Color.green, "出错": Color.red])
                    .frame(height: 160)
                    .padding(.vertical, 4)
                    ForEach(Array(list.reversed())) { d in
                        VStack(alignment: .leading, spacing: 2) {
                            HStack {
                                Text(d.date)
                                Spacer()
                                Text("\(StatFormat.count(d.runs)) 次").foregroundStyle(.secondary)
                            }
                            Text("tokens 入 \(StatFormat.count(d.inputTokens)) · 出 \(StatFormat.count(d.outputTokens)) · 缓存 \(StatFormat.ratio(d.cacheReadTokens, d.inputTokens)) · 首字 \(StatFormat.ms(d.avgFirstTokenMs)) · 平均 \(StatFormat.ms(d.avgDurationMs))")
                                .appFont(.caption).foregroundStyle(.secondary)
                        }
                    }
                } header: {
                    Text("每天").appFont(.footnote)
                }
            }
            if let tools = stats?.topTools, !tools.isEmpty {
                Section {
                    ForEach(tools) { tool in
                        HStack {
                            Text(tool.name).appFont(.callout, .mono)
                            Spacer()
                            VStack(alignment: .trailing, spacing: 2) {
                                Text("\(StatFormat.count(tool.count)) 次")
                                Text("出错 \(StatFormat.count(tool.errors)) · 平均 \(StatFormat.ms(tool.avgMs))")
                                    .appFont(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                } header: {
                    Text("常用工具").appFont(.footnote)
                }
            }
            Section {
                if runs.isEmpty && !loading {
                    Text("还没有运行记录").foregroundStyle(.secondary)
                }
                ForEach(runs) { r in
                    NavigationLink { RunDetailView(runID: r.id, summary: r) } label: { RunRow(run: r) }
                }
            } header: {
                Text("最近运行").appFont(.footnote)
            } footer: {
                Text("缓存命中率 = 命中缓存的输入 tokens ÷ 全部输入 tokens，只有服务商在用量里返回缓存命中数时才有意义（vLLM 需开启前缀缓存）。").appFont(.footnote)
            }
        }
        .overlay { if loading && stats == nil && errorText == nil { ProgressView() } }
        .navigationTitle("运行统计")
        .refreshable { await load() }
        .task(id: days) { await load() }
    }

    private func cacheRate(_ t: CloudTotals) -> String {
        if let r = t.cacheHitRate { return StatFormat.percent(r) }
        return StatFormat.ratio(t.cacheReadTokens, t.inputTokens)
    }

    private func load() async {
        guard cloud.isActive else {
            errorText = "运行统计需要开启云端模式。"
            return
        }
        loading = true
        defer { loading = false }
        do {
            stats = try await cloud.fetchStats(days: days)
            runs = try await cloud.fetchRuns(limit: 50)
            errorText = nil
        } catch {
            errorText = "加载失败：\(error.localizedDescription)"
        }
    }
}

private struct RunRow: View {
    let run: RunLog
    @Environment(AppStore.self) private var store

    private var title: String {
        if let id = run.conversationID, let c = store.conversation(id) { return c.title }
        return run.trigger == "scheduled" ? "定时任务" : "对话"
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: run.statusIcon)
                .foregroundStyle(color)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    if run.trigger == "scheduled" { Text("⏰") }
                    Text(title).lineLimit(1)
                }
                Text(subtitle).appFont(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
        }
    }

    private var subtitle: String {
        var parts: [String] = []
        if let d = run.startedAt { parts.append(d.formatted(date: .abbreviated, time: .shortened)) }
        parts.append(run.statusText)
        if let ms = run.durationMs { parts.append(StatFormat.ms(ms)) }
        if let s = run.steps { parts.append("\(Int(s)) 步") }
        if run.inputTokens != nil || run.outputTokens != nil {
            parts.append("tokens \(StatFormat.count(run.inputTokens))/\(StatFormat.count(run.outputTokens))")
        }
        if let m = run.model, !m.isEmpty { parts.append(m) }
        return parts.joined(separator: " · ")
    }

    private var color: Color {
        switch run.status {
        case "ok"?: return .green
        case "running"?: return .blue
        case "cancelled"?, "max_steps"?: return .orange
        default: return .red
        }
    }
}

/// 一次运行的详情：每一步的首字延迟、耗时、tokens、停止原因、工具
struct RunDetailView: View {
    let runID: String
    let summary: RunLog
    @Environment(CloudSession.self) private var cloud
    @State private var run: RunLog?
    @State private var errorText: String?

    private var shown: RunLog { run ?? summary }

    static func stepTitle(_ step: RunStepDetail, fallback: Int) -> String {
        let n = step.index.map { Int($0) } ?? fallback
        return "第 \(n) 步"
    }

    var body: some View {
        List {
            Section {
                LabeledContent("状态", value: shown.statusText)
                LabeledContent("触发", value: shown.trigger == "scheduled" ? "定时任务" : "用户")
                if let m = shown.model, !m.isEmpty { LabeledContent("模型", value: m) }
                if let d = shown.startedAt {
                    LabeledContent("开始", value: d.formatted(date: .abbreviated, time: .standard))
                }
                LabeledContent("总耗时", value: StatFormat.ms(shown.durationMs))
                LabeledContent("步数", value: StatFormat.count(shown.steps))
                LabeledContent("首字延迟", value: StatFormat.ms(shown.firstTokenMs))
                LabeledContent("模型耗时", value: StatFormat.ms(shown.llmMs))
                LabeledContent("工具耗时", value: StatFormat.ms(shown.toolMs))
                LabeledContent("输入 tokens", value: StatFormat.count(shown.inputTokens))
                LabeledContent("缓存命中", value: "\(StatFormat.count(shown.cacheReadTokens))（\(StatFormat.ratio(shown.cacheReadTokens, shown.inputTokens))）")
                LabeledContent("输出 tokens", value: StatFormat.count(shown.outputTokens))
                if let e = shown.error, !e.isEmpty {
                    Text(e).appFont(.footnote).foregroundStyle(.red).textSelection(.enabled)
                }
                if let id = shown.conversationID {
                    Button("打开对话", systemImage: "bubble.left") { cloud.showConversation(id) }
                }
            } header: {
                Text("概况").appFont(.footnote)
            }
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red) }
            }
            let steps = shown.stepDetails ?? []
            ForEach(Array(steps.enumerated()), id: \.offset) { i, step in
                Section(header: Text(Self.stepTitle(step, fallback: i + 1))) {
                    LabeledContent("首字延迟", value: StatFormat.ms(step.firstTokenMs))
                    LabeledContent("耗时", value: StatFormat.ms(step.durationMs))
                    LabeledContent("tokens", value: "入 \(StatFormat.count(step.inputTokens)) · 出 \(StatFormat.count(step.outputTokens))")
                    LabeledContent("缓存命中", value: "\(StatFormat.count(step.cacheReadTokens))（\(StatFormat.ratio(step.cacheReadTokens, step.inputTokens))）")
                    if let r = step.stopReason, !r.isEmpty { LabeledContent("停止原因", value: r) }
                    ForEach(Array((step.tools ?? []).enumerated()), id: \.offset) { _, tool in
                        let failed = tool.isError?.value ?? false
                        HStack {
                            Label(tool.name, systemImage: failed ? "xmark.octagon" : "wrench.and.screwdriver")
                                .appFont(.callout, .mono)
                                .foregroundStyle(failed ? Color.red : Color.primary)
                            Spacer()
                            Text("\(tool.location == "client" ? "手机" : "服务器") · \(StatFormat.ms(tool.durationMs))")
                                .appFont(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .navigationTitle("运行详情")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            do { run = try await cloud.fetchRun(runID) } catch { errorText = "加载详情失败：\(error.localizedDescription)" }
        }
    }
}
