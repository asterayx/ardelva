import AppKit
import ServiceManagement
import SwiftUI

// 菜单栏面板：登录 → 今天的日程（点「录音」）或临时会议 → 录音中显示两路音量、时长、停止。

struct MenuView: View {
    @Environment(Account.self) private var account
    @Environment(Recorder.self) private var recorder
    @Environment(Uploader.self) private var uploader
    @State private var store = MeetingStore.shared
    @State private var watcher = MeetingWatcher.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Image(systemName: "waveform").foregroundStyle(.tint)
                Text("Ardelva 录音助手").font(.headline)
                Spacer()
                if let n = account.userName { Text(n).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            }
            if !account.signedIn {
                LoginView()
            } else if recorder.isRecording {
                RecordingView()
            } else {
                StartView()
            }
            if let e = recorder.error {
                Text(e).font(.caption).foregroundStyle(StatusColor.danger).fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)  // 可以选中复制，发给我们定位问题
            }
            if recorder.isRecording, let n = recorder.notice {
                Text(n).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Divider()
            FooterView()
        }
        .padding(14)
        .frame(width: 340)
        .environment(store)
        .environment(watcher)
        .onAppear { if account.signedIn { Task { await store.refresh() } } }
    }
}

// MARK: - 登录

private struct LoginView: View {
    @Environment(Account.self) private var account
    @State private var base = ""
    @State private var token = ""
    @State private var useToken = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("登录后，在 Mac 上开会时录下的声音会转写进会议笔记。").font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            TextField("服务器地址", text: $base).textFieldStyle(.roundedBorder)
            if useToken {
                SecureField("访问令牌", text: $token).textFieldStyle(.roundedBorder)
                Button("用令牌登录") { Task { await account.login(base: base, token: token) } }
                    .disabled(account.busy || token.isEmpty)
            } else {
                Button { Task { await account.login(base: base) } } label: { Text("登录").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent).disabled(account.busy)
            }
            Button(useToken ? String(localized: "用账号登录") : String(localized: "私有化部署：用访问令牌登录")) { useToken.toggle() }
                .buttonStyle(.link).font(.caption)
            if let e = account.error { Text(e).font(.caption).foregroundStyle(StatusColor.danger).fixedSize(horizontal: false, vertical: true) }
        }
        .onAppear { base = account.base }
    }
}

// MARK: - 开始

private struct StartView: View {
    @Environment(Recorder.self) private var recorder
    @Environment(MeetingStore.self) private var store
    @State private var title = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // 这台 Mac 上已经在用 App 或网页录：还能在这里开始（比如想分出「我 / 对方」），但先说清楚会重复
            if let here = MeetingWatcher.recordingHere() {
                Label(String(localized: "这台 Mac 上的\(here)正在录音，再在这里录一份，转写稿里会出现重复的内容。"), systemImage: "exclamationmark.circle")
                    .font(.caption).foregroundStyle(StatusColor.warn).fixedSize(horizontal: false, vertical: true)
            }
            if !store.events.isEmpty {
                Text("日程").font(.caption).foregroundStyle(.secondary)
                ForEach(store.events.prefix(6)) { e in
                    EventRow(event: e, meeting: store.meeting(for: e), current: store.current?.id == e.id)
                }
            }
            Text("临时会议").font(.caption).foregroundStyle(.secondary)
            HStack {
                TextField(Recorder.defaultTitle(nil), text: $title).textFieldStyle(.roundedBorder)
                    .onSubmit { Task { await recorder.start(title: title) } }
                Button("录音") { Task { await recorder.start(title: title) } }
                    .disabled(recorder.busy)
            }
            let others = store.recent.filter { m in !store.events.contains { "cal:\($0.meetingKey ?? $0.id)" == m.eventKey } }
            if !others.isEmpty {
                Text("最近的会议").font(.caption).foregroundStyle(.secondary)
                ForEach(others.prefix(3)) { m in RecentMeetingRow(meeting: m) }
            }
            if let e = store.error { Text(e).font(.caption).foregroundStyle(StatusColor.danger) }
        }
    }
}

/// 最近的一场会议：刚录过的突出「接着录」；已经结束一阵的显示时间和时长，主按钮是「纪要」，「接着录」收进 ⋯ 菜单
private struct RecentMeetingRow: View {
    let meeting: Meeting
    @Environment(Recorder.self) private var recorder

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 2) {
                Text(meeting.title).lineLimit(1)
                Text(detail).font(.caption).foregroundStyle(meeting.chunks.failed > 0 ? StatusColor.danger : .secondary).lineLimit(1)
            }
            Spacer()
            if meeting.recentlyRecorded {
                NoteLink(meeting: meeting)
                Button("接着录") { resume() }.disabled(recorder.busy)
            } else {
                if meeting.notePath != nil {
                    Button("纪要") { AppHandoff.openNote(meeting) }.help("打开会议笔记")
                }
                Menu {
                    if meeting.notePath != nil {
                        Button("在浏览器中打开会议笔记", systemImage: "safari") { AppHandoff.openNote(meeting, inBrowser: true) }
                    }
                    Button("接着录这场会议", systemImage: "record.circle") { resume() }.disabled(recorder.busy)
                } label: { Image(systemName: "ellipsis") }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                    .help("更多")
            }
        }
        .font(.callout)
    }

    private func resume() { Task { await recorder.start(meeting: meeting) } }

    /// 「今天 17:22 · 32 分钟」「12月8日 · 1 小时 5 分钟 · 转写中」
    private var detail: String {
        var parts: [String] = []
        if let d = meeting.lastActivity {
            if Calendar.current.isDateInToday(d) { parts.append(String(localized: "今天 \(d.formatted(date: .omitted, time: .shortened))")) }
            else if Calendar.current.isDateInYesterday(d) { parts.append(String(localized: "昨天 \(d.formatted(date: .omitted, time: .shortened))")) }
            else { parts.append(d.formatted(.dateTime.month().day())) }
        }
        let mins = meeting.chunks.recordedMs / 60000
        if mins >= 60 { parts.append(String(localized: "\(mins / 60) 小时 \(mins % 60) 分钟")) }
        else if meeting.chunks.recordedMs > 0 { parts.append(String(localized: "\(max(mins, 1)) 分钟")) }
        if meeting.chunks.failed > 0 { parts.append(String(localized: "\(meeting.chunks.failed) 段转写失败")) }
        else if meeting.chunks.pending > 0 { parts.append(String(localized: "转写中")) }
        return parts.joined(separator: " · ")
    }
}

private struct EventRow: View {
    let event: CalEvent
    let meeting: Meeting?
    let current: Bool
    @Environment(Recorder.self) private var recorder

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 2) {
                Text(event.title.isEmpty ? String(localized: "（无标题）") : event.title).lineLimit(1).fontWeight(current ? .semibold : .regular)
                Text(timeText).font(.caption).foregroundStyle(current ? StatusColor.action : .secondary)
            }
            Spacer()
            if let meeting { NoteLink(meeting: meeting) }
            Button(meeting == nil ? String(localized: "录音") : String(localized: "接着录")) { Task { await recorder.start(event: event) } }
                .disabled(recorder.busy)
        }
        .font(.callout)
    }

    private var timeText: String {
        let start = event.startDate.formatted(date: .omitted, time: .shortened)
        let end = event.endDate.formatted(date: .omitted, time: .shortened)
        let day = Calendar.current.isDateInToday(event.startDate) ? start : String(localized: "明天 \(start)")
        let range = day + "–" + end
        return current ? String(localized: "正在进行 · \(range)") : range
    }
}

/// 打开会议笔记（App 交过来录的回到那篇；App 不支持或打不开时用网页）
private struct NoteLink: View {
    let meeting: Meeting

    var body: some View {
        if meeting.notePath != nil {
            Button { AppHandoff.openNote(meeting) } label: { Image(systemName: "doc.text") }
                .buttonStyle(.borderless).help("打开会议笔记")
        }
    }
}

// MARK: - 录音中

private struct RecordingView: View {
    @Environment(Recorder.self) private var recorder

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Circle().fill(StatusColor.danger).frame(width: 8, height: 8)
                Text(recorder.meeting?.title ?? "").fontWeight(.semibold).lineLimit(1)
                Spacer()
                Text(recorder.elapsedText).monospacedDigit().foregroundStyle(.secondary)
            }
            Meter(label: recorder.withSystem ? String(localized: "我") : String(localized: "现场"), level: recorder.micLevel)
            if recorder.withSystem { Meter(label: String(localized: "对方"), level: recorder.systemLevel) }
            if recorder.systemSilent {
                VStack(alignment: .leading, spacing: 4) {
                    Text("还没收到电脑播放的声音。会议里已经有人说话的话，请在「系统设置 → 隐私与安全性 → 屏幕与系统录音」的「仅系统录音」里打开 Ardelva 录音助手，然后停止再重新开始录音。")
                        .font(.caption).foregroundStyle(StatusColor.warn).fixedSize(horizontal: false, vertical: true)
                    Button("打开系统设置") { Recorder.openPrivacySettings() }.buttonStyle(.link).font(.caption)
                }
            }
            if !recorder.withSystem {
                Text("这次只录麦克风：会议声音请外放，或者用网页 / iPhone 录。").font(.caption).foregroundStyle(.secondary)
            }
            HStack {
                if let m = recorder.meeting { NoteLink(meeting: m) }
                Spacer()
                Button(role: .destructive) { recorder.stop() } label: { Label("停止录音", systemImage: "stop.fill") }
                    .buttonStyle(.borderedProminent).tint(StatusColor.danger)
            }
        }
    }
}

private struct Meter: View {
    let label: String
    let level: Float

    var body: some View {
        HStack(spacing: 8) {
            Text(label).font(.caption).foregroundStyle(.secondary).frame(width: 44, alignment: .leading)
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(.quaternary)
                    Capsule().fill(StatusColor.action).frame(width: max(4, g.size.width * CGFloat(level)))
                }
            }
            .frame(height: 6)
            .animation(.linear(duration: 0.1), value: level)
        }
    }
}

// MARK: - 底部

private struct FooterView: View {
    @Environment(Account.self) private var account
    @Environment(Recorder.self) private var recorder
    @Environment(Uploader.self) private var uploader
    @Environment(MeetingWatcher.self) private var watcher
    @State private var launchAtLogin = SMAppService.mainApp.status == .enabled

    var body: some View {
        @Bindable var recorder = recorder
        @Bindable var watcher = watcher
        VStack(alignment: .leading, spacing: 6) {
            if uploader.pending > 0 || uploader.lastError != nil {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.up.circle")
                    if uploader.pending > 0 { Text("还有 \(uploader.pending) 段在上传") }
                    if let e = uploader.lastError { Text(e).foregroundStyle(StatusColor.warn).lineLimit(2) }
                }
                .font(.caption)
            }
            Toggle("回声消除（用外放开会时打开）", isOn: $recorder.echoCancellation).disabled(recorder.isRecording)
            Toggle("检测到会议时提醒录音", isOn: $watcher.enabled)
            Toggle("登录 Mac 时自动打开", isOn: $launchAtLogin)
                .onChange(of: launchAtLogin) {
                    do {
                        if launchAtLogin { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
                    } catch {
                        recorder.error = String(localized: "设置开机打开失败：\(error.localizedDescription)")
                    }
                }
            HStack {
                if account.signedIn {
                    Button("退出登录") { Task { await account.logout() } }.disabled(recorder.isRecording)
                }
                Spacer()
                Button("退出") { NSApp.terminate(nil) }
            }
            .buttonStyle(.link)
        }
        .toggleStyle(.checkbox)
        .font(.callout)
    }
}
