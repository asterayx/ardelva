import SwiftUI
import Charts

/// 设置 > 云端 Agent > 运行统计（仅云端模式）
struct RunStatsView: View {
    @Environment(CloudSession.self) private var cloud
    @State private var days = 7
    @State private var stats: CloudStats?
    @State private var runs: [RunLog] = []
    @State private var apiStats: [CloudApiServiceStats] = []
    @State private var sandbox: CloudSandboxStats?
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
                            .foregroundStyle(by: .value("结果", Self.okSeries))
                        BarMark(x: .value("日期", d.shortLabel), y: .value("出错", d.errors ?? 0))
                            .foregroundStyle(by: .value("结果", Self.errorSeries))
                    }
                    .chartForegroundStyleScale([Self.okSeries: Color.green, Self.errorSeries: Color.red])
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
            if let sb = sandbox, sb.runs > 0 {
                Section {
                    LabeledContent("运行次数", value: StatFormat.count(sb.runs))
                    LabeledContent("累计时长", value: StatFormat.ms(sb.totalMs))
                    LabeledContent("每次平均", value: StatFormat.ms(sb.avgMs))
                    LabeledContent("最长一次", value: StatFormat.ms(sb.maxMs))
                    LabeledContent("冷启动", value: sb.coldStarts > 0 ? String(localized: "\(StatFormat.count(sb.coldStarts)) 次 · 平均等待 \(StatFormat.ms(sb.avgColdStartMs))") : String(localized: "0 次"))
                    if sb.errors > 0 { LabeledContent("出错", value: StatFormat.count(sb.errors)) }
                    Chart(sb.days) { d in
                        BarMark(x: .value("日期", String(d.date.suffix(5))), y: .value("秒", d.totalMs / 1000))
                    }
                    .chartYAxisLabel("秒")
                    .frame(height: 120)
                    .padding(.vertical, 4)
                    NavigationLink("每次运行") { SandboxRunsView(runs: sb.recent) }
                } header: {
                    Text("代码沙盒").appFont(.footnote)
                } footer: {
                    Text("每次时长 = 准备容器、复制附件、运行 Python、取回文件的总时间；累计时长是它们相加。Cloudflare 按容器在线时间计费，容器在最后一次运行后还会空闲保留约 10 分钟，所以计费时长会更长。").appFont(.footnote)
                }
            }
            if !apiStats.isEmpty {
                Section {
                    ForEach(apiStats) { a in
                        NavigationLink {
                            ApiCallsView(title: a.service, kind: a.kind, service: a.service)
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack {
                                    Text(a.service).lineLimit(1)
                                    Spacer()
                                    Text("\(StatFormat.count(a.calls)) 次")
                                        .foregroundStyle((a.errors ?? 0) > 0 ? Color.orange : Color.secondary)
                                }
                                Text(apiSubtitle(a)).appFont(.caption).foregroundStyle(.secondary).lineLimit(2)
                            }
                        }
                    }
                    NavigationLink {
                        ApiCallsView(title: String(localized: "最近出错"), errorsOnly: true)
                    } label: {
                        Label("最近出错的调用", systemImage: "exclamationmark.triangle")
                    }
                } header: {
                    Text("外部 API 调用").appFont(.footnote)
                } footer: {
                    Text("服务器向模型服务商、向量/重排、搜索、网页提取、地图、MCP、自定义工具等发出的每一次请求，以及每次运行 Python 的 Cloudflare 沙盒（分冷启动 / 热启动，首字节 = 容器准备好的时间）。首字节 = 收到响应头的时间；P95 = 95% 的调用快于这个时间。手机上直接调用的服务（本机模式、语音识别、朗读）不在这里。").appFont(.footnote)
                }
            }
            // 本机的网络同步失败（界面上不提示，后台自动重试）
            Section {
                let f = SyncFailures.shared
                ForEach(SyncFailures.Kind.allCases, id: \.self) { k in
                    LabeledContent(k.label, value: StatFormat.count(Double(f.count(k))))
                }
                if let at = f.lastAt, let reason = f.lastReason {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("最近一次：\(at.formatted(date: .abbreviated, time: .shortened))").appFont(.footnote)
                        Text(reason).appFont(.caption).foregroundStyle(.secondary).lineLimit(3)
                    }
                }
                if f.total > 0 {
                    Button("清零", role: .destructive) { f.reset() }
                }
            } header: {
                Text("网络同步失败（本机）").appFont(.footnote)
            } footer: {
                Text("同步失败时不打扰你，会自动重试（5 秒起，最长每 5 分钟一次）。从 \(SyncFailures.shared.since.formatted(date: .abbreviated, time: .omitted)) 开始统计。").appFont(.footnote)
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

    /// 图例里的两个系列名
    private static let okSeries = String(localized: "成功")
    private static let errorSeries = String(localized: "出错")

    private func apiSubtitle(_ a: CloudApiServiceStats) -> String {
        var parts = [a.kindLabel]
        if let n = a.note, !n.isEmpty, n != a.service { parts.append(n) }
        if let m = a.model, !m.isEmpty { parts.append(m) }
        if (a.errors ?? 0) > 0 { parts.append(String(localized: "出错 \(StatFormat.count(a.errors))")) }
        parts.append(String(localized: "平均 \(StatFormat.ms(a.avgMs))"))
        parts.append("P95 \(StatFormat.ms(a.p95Ms))")
        parts.append(String(localized: "首字节 \(StatFormat.ms(a.avgTtfbMs))"))
        parts.append(a.usage)
        return parts.joined(separator: " · ")
    }

    private func cacheRate(_ t: CloudTotals) -> String {
        if t.cacheReported == false, (t.runs ?? 0) > 0 { return String(localized: "服务商没有返回") }
        if let r = t.cacheHitRate { return StatFormat.percent(r) }
        return StatFormat.ratio(t.cacheReadTokens, t.inputTokens)
    }

    private func load() async {
        guard cloud.isActive else {
            errorText = String(localized: "运行统计需要开启云端模式。")
            return
        }
        loading = true
        defer { loading = false }
        do {
            stats = try await cloud.fetchStats(days: days)
            runs = try await cloud.fetchRuns(limit: 50)
            apiStats = (try? await cloud.fetchApiSummary(days: days)) ?? []
            sandbox = try? await cloud.fetchSandboxStats(days: days)
            errorText = nil
        } catch {
            errorText = String(localized: "加载失败：\(error.localizedDescription)")
        }
    }
}

private struct RunRow: View {
    let run: RunLog
    @Environment(AppStore.self) private var store

    private var title: String {
        if let id = run.conversationID, let c = store.conversation(id) { return c.title }
        return run.trigger == "scheduled" ? String(localized: "定时任务") : String(localized: "对话")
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
        if let s = run.steps {
            let n = Int(s)
            parts.append(String(localized: "\(n) 步"))
        }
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

/// 代码沙盒的每次运行（最新在前）
struct SandboxRunsView: View {
    let runs: [CloudSandboxStats.Run]

    var body: some View {
        List(runs) { r in
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Image(systemName: r.ok ? "checkmark.circle" : "xmark.octagon").foregroundStyle(r.ok ? Color.green : Color.red)
                    Text(StatFormat.ms(r.durationMs)).appFont(.callout, .mono)
                    Spacer()
                    Text(r.date.formatted(date: .abbreviated, time: .standard)).appFont(.caption).foregroundStyle(.secondary)
                }
                Text(sandboxSummary(r))
                    .appFont(.caption).foregroundStyle(.secondary)
                if let e = r.error, !e.isEmpty {
                    Text(e).appFont(.caption).foregroundStyle(.red).lineLimit(3)
                }
            }
        }
        .navigationTitle("每次运行")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func sandboxSummary(_ r: CloudSandboxStats.Run) -> String {
        var parts: [String] = [r.purpose == "attachment" ? String(localized: "处理附件") : String(localized: "运行代码")]
        if r.cold == true { parts.append(String(localized: "冷启动")) } else if r.cold == false { parts.append(String(localized: "热启动")) }
        let prep = StatFormat.ms(r.prepMs)
        parts.append(String(localized: "容器准备 \(prep)"))
        parts.append(r.resultText)
        return parts.joined(separator: " · ")
    }
}

/// 最近的外部 API 调用（某个服务，或全部出错的）
struct ApiCallsView: View {
    let title: String
    var kind: String? = nil
    var service: String? = nil
    var errorsOnly = false
    @Environment(CloudSession.self) private var cloud
    @State private var calls: [CloudApiCall] = []
    @State private var loaded = false
    @State private var errorText: String?

    var body: some View {
        List {
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red) }
            }
            if loaded && calls.isEmpty {
                Text(errorsOnly ? String(localized: "最近没有出错的调用") : String(localized: "没有记录")).foregroundStyle(.secondary)
            }
            ForEach(calls) { c in
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Image(systemName: c.ok ? "checkmark.circle" : "xmark.octagon")
                            .foregroundStyle(c.ok ? Color.green : Color.red)
                        Text(c.status == 0 ? String(localized: "网络错误") : "\(c.status)").appFont(.callout, .mono)
                        if errorsOnly { Text(c.service).lineLimit(1) }
                        Spacer()
                        Text(c.date.formatted(date: .abbreviated, time: .standard))
                            .appFont(.caption).foregroundStyle(.secondary)
                    }
                    Text("\(c.method) \(c.host)\(c.path)")
                        .appFont(.caption, .mono).foregroundStyle(.secondary).lineLimit(2)
                    Text(detail(c)).appFont(.caption).foregroundStyle(.secondary)
                    if let e = c.error, !e.isEmpty {
                        Text(e).appFont(.caption).foregroundStyle(.red).lineLimit(4).textSelection(.enabled)
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
    }

    private func detail(_ c: CloudApiCall) -> String {
        var parts: [String] = []
        if let n = c.note, !n.isEmpty { parts.append(n) }
        if let m = c.model, !m.isEmpty { parts.append(m) }
        parts.append(String(localized: "首字节 \(StatFormat.ms(c.ttfbMs))"))
        parts.append(String(localized: "耗时 \(StatFormat.ms(c.durationMs))"))
        if c.inputTokens != nil || c.outputTokens != nil {
            parts.append("tokens \(StatFormat.count(c.inputTokens))/\(StatFormat.count(c.outputTokens))")
        }
        parts.append("↓ \(StatFormat.bytes(c.bytesIn))")
        if (c.bytesOut ?? 0) > 0 { parts.append("↑ \(StatFormat.bytes(c.bytesOut))") }
        return parts.joined(separator: " · ")
    }

    private func load() async {
        do {
            calls = try await cloud.fetchApiCalls(kind: kind, service: service, errorsOnly: errorsOnly)
            errorText = nil
        } catch {
            errorText = String(localized: "加载失败：\(error.localizedDescription)")
        }
        loaded = true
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
        return String(localized: "第 \(n) 步")
    }

    var body: some View {
        List {
            Section {
                LabeledContent("状态", value: shown.statusText)
                LabeledContent("触发", value: shown.trigger == "scheduled" ? String(localized: "定时任务") : String(localized: "用户"))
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
                LabeledContent("缓存命中", value: String(localized: "\(StatFormat.count(shown.cacheReadTokens))（\(StatFormat.ratio(shown.cacheReadTokens, shown.inputTokens))）"))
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
                    LabeledContent("tokens", value: String(localized: "入 \(StatFormat.count(step.inputTokens)) · 出 \(StatFormat.count(step.outputTokens))"))
                    LabeledContent("缓存命中", value: String(localized: "\(StatFormat.count(step.cacheReadTokens))（\(StatFormat.ratio(step.cacheReadTokens, step.inputTokens))）"))
                    if let r = step.stopReason, !r.isEmpty { LabeledContent("停止原因", value: r) }
                    ForEach(Array((step.tools ?? []).enumerated()), id: \.offset) { _, tool in
                        let failed = tool.isError?.value ?? false
                        HStack {
                            Label(tool.name, systemImage: failed ? "xmark.octagon" : "wrench.and.screwdriver")
                                .appFont(.callout, .mono)
                                .foregroundStyle(failed ? Color.red : Color.primary)
                            Spacer()
                            Text("\(tool.location == "client" ? String(localized: "手机") : String(localized: "服务器")) · \(StatFormat.ms(tool.durationMs))")
                                .appFont(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .navigationTitle("运行详情")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            do { run = try await cloud.fetchRun(runID) } catch { errorText = String(localized: "加载详情失败：\(error.localizedDescription)") }
        }
    }
}
