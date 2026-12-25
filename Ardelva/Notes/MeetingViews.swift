import CryptoKit
import EventKit
import SwiftUI
import UniformTypeIdentifiers

// 会议笔记的界面：笔记页的「日程」（今天、明天、之后 7 天，点「记笔记」开始会议记录）、
// 会议笔记上方的录音条（录音、转写进度、转写稿、导入转写、整理笔记）。和网页 web/ui/notes/Meeting.tsx 对应。

/// 新建 / 打开会议后，等笔记同步到手机上再打开
@MainActor
func openMeetingNote(_ r: MeetingAPI.Opened, notes: NotesStore, open: (String) -> Void) async throws {
    MeetingStore.shared.upsert(r.meeting)
    guard let p = r.meeting.notePath else { throw MeetingRecorder.Failure(message: String(localized: "会议笔记不见了")) }
    for _ in 0..<20 {
        if notes.markdownPaths.contains(p) { break }
        await notes.sync()
        if notes.markdownPaths.contains(p) { break }
        try? await Task.sleep(for: .milliseconds(300))
    }
    guard notes.markdownPaths.contains(p) else { throw MeetingRecorder.Failure(message: String(localized: "会议笔记还没同步下来，下拉刷新后再试")) }
    if r.created { notes.pendingCursor[p] = (notes.read(p) as NSString).length }
    open(p)
}

// MARK: - 日程

/// 今天和之后 7 天的日程，会议点「记笔记」（云端）。showTodos：「计划 → 今天」在上面加已过期、今天、明天的待办，本机模式也能用（没有记笔记）
struct MeetingAgendaView: View {
    @Binding var path: [NotesRoute]
    var showTodos = false
    /// 今天页把待办列在日程上面；宽屏时待办在右边一栏（PlanView 的 TodayWideView），这里只列日程
    var listTodos = true
    @Environment(NotesStore.self) private var notes
    @Environment(CloudSession.self) private var cloud
    @State private var model = CalendarAgendaModel()
    @State private var days: [AgendaDay] = []
    @State private var selectedOccurrence: LibraryOccurrence?
    @Environment(AppStore.self) private var agendaStore
    @Environment(\.scenePhase) private var agendaPhase

    struct AgendaDay: Identifiable {
        let day: Date
        let events: [AgendaItem]
        var id: Date { day }
    }
    @State private var busy: String?
    @State private var errorText: String?
    private var meetings: MeetingStore { MeetingStore.shared }

    var body: some View {
        // 日历权限还没问过时也先把待办列出来（待办不需要日历），不用整页转圈等权限的结果
        list
        .modifier(AgendaTitle(today: showTodos))
        .navigationBarTitleDisplayMode(.inline)
        .task {
            await model.start()
            load()
            await meetings.refresh()
        }
        .onReceive(NotificationCenter.default.publisher(for: .EKEventStoreChanged)) { _ in load() }
        .onReceive(NotificationCenter.default.publisher(for: .localNotesChanged)) { change in
            if change.userInfo?["taskOnly"] as? Bool != true { load() }
        }
        .onChange(of: agendaPhase) { _, phase in if phase == .active { load() } }
        .sheet(item: $selectedOccurrence, onDismiss: { load() }) { occurrence in
            NavigationStack { WebScreenView(path: occurrence.editor, local: true) }
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? "") }
    }

    private var list: some View {
        List { Group {
            if showTodos && listTodos {
                TodoSections(path: $path, only: [.overdue, .today, .tomorrow])
            }
            Section {
                Button {
                    go("adhoc") { try await MeetingAPI.open($0, .init(title: "", start: Date().timeIntervalSince1970 * 1000)) }
                } label: {
                    Label("临时会议（不在日历里）", systemImage: "plus.circle").appFont(.subheadline)
                }
                .disabled(busy != nil)
            }
            if model.status == .notDetermined {
                // 不在进页面时弹系统的权限询问：点了这一行再问
                Button {
                    Task { await model.requestAccess(); load() }
                } label: {
                    Label("显示日历里的日程", systemImage: "calendar.badge.plus").appFont(.subheadline)
                }
            } else if !model.authorized {
                #if targetEnvironment(macCatalyst)
                Text("没有日历权限：在「系统设置 → 隐私与安全性 → 日历」里允许 Ardelva「完全访问」后，这里会列出最近的日程。")
                    .appFont(.footnote).foregroundStyle(Theme.secondaryInk)
                #else
                Text("没有日历权限：在「设置 > Ardelva > 日历」里允许「完全访问」后，这里会列出最近的日程。")
                    .appFont(.footnote).foregroundStyle(Theme.secondaryInk)
                #endif
            }
            ForEach(days) { d in
                Section(showTodos ? String(localized: "日程 · \(dayName(d.day))") : dayName(d.day)) {
                    if d.events.isEmpty { Text("没有日程").appFont(.footnote).foregroundStyle(Theme.tertiaryInk) }
                    ForEach(d.events, id: \.self) { item in
                        if let e = item.systemEvent { row(e) }
                        else if let occurrence = item.personal {
                            Button { selectedOccurrence = occurrence } label: {
                                EventRow(event: item, day: d.day)
                            }.buttonStyle(.plain)
                        }
                    }
                }
            }
        }.listRowBackground(Theme.surface)
        }.canvasBackground()
        .refreshable {
            load()
            await meetings.refresh()
            if showTodos { await notes.sync() }
        }
    }

    private func row(_ e: EKEvent) -> some View {
        let m = meetings.meeting(forEvent: e)
        let now = Date()
        let live = !e.isAllDay && e.startDate <= now.addingTimeInterval(300) && e.endDate > now
        let key = MeetingAPI.input(for: e).eventKey ?? ""
        return HStack(spacing: 10) {
            RoundedRectangle(cornerRadius: 2).fill(Color(cgColor: e.calendar?.cgColor ?? UIColor.systemBlue.cgColor)).frame(width: 3)
            VStack(alignment: .leading, spacing: 2) {
                Text(e.title ?? String(localized: "（无标题）")).appFont(.subheadline).foregroundStyle(e.isDeclined ? Theme.tertiaryInk : Theme.ink).lineLimit(1)
                Text(timeText(e) + (e.location.map { $0.isEmpty ? "" : " · \($0)" } ?? "") + (live ? " · " + String(localized: "正在进行") : ""))
                    .appFont(.caption).foregroundStyle(Theme.secondaryInk).lineLimit(1)
            }
            Spacer()
            if let m, let p = m.notePath {
                Button { path.append(.note(p)) } label: { Label("笔记", systemImage: "doc.text") }
                    .buttonStyle(.bordered).controlSize(.small)
            } else if busy == key {
                ProgressView()
            } else {
                let b = Button { go(key) { try await MeetingAPI.open($0, MeetingAPI.input(for: e)) } } label: { Label("记笔记", systemImage: "square.and.pencil") }
                    .controlSize(.small)
                    .disabled(busy != nil)
                if live { b.buttonStyle(.borderedProminent) } else { b.buttonStyle(.bordered) }
            }
        }
    }

    private func go(_ key: String, _ f: @escaping (CloudAPI) async throws -> MeetingAPI.Opened) {
        guard let api = cloud.api else { errorText = String(localized: "没有登录云端"); return }
        busy = key
        Task {
            defer { busy = nil }
            do {
                let r = try await f(api)
                try await openMeetingNote(r, notes: notes) { path.append(.note($0)) }
            } catch { errorText = error.localizedDescription }
        }
    }

    private func load() {
        model.status = EKEventStore.authorizationStatus(for: .event)
        let cal = Calendar.current
        let today = cal.startOfDay(for: .now)
        guard let end = cal.date(byAdding: .day, value: 8, to: today) else { return }
        var all = LibraryOccurrence.read(from: today, to: end, settings: LocalNotesAPI.settings(agendaStore.settings))
        if model.authorized {
            all += model.store.events(matching: model.store.predicateForEvents(withStart: today, end: end, calendars: nil))
                .filter { $0.status != .canceled }.map(AgendaItem.system)
        }
        var out: [AgendaDay] = []
        for i in 0..<8 {
            guard let d = cal.date(byAdding: .day, value: i, to: today), let next = cal.date(byAdding: .day, value: 1, to: d) else { continue }
            let items = all.filter { $0.isAllDay ? ($0.startDate < next && $0.endDate > d) : ($0.startDate >= d && $0.startDate < next) }
                .sorted { a, b in a.isAllDay != b.isAllDay ? a.isAllDay : a.startDate < b.startDate }
            if !items.isEmpty || i == 0 { out.append(AgendaDay(day: d, events: items)) }
        }
        days = out
    }

    private func dayName(_ d: Date) -> String {
        let cal = Calendar.current
        if cal.isDateInToday(d) { return String(localized: "今天") }
        if cal.isDateInTomorrow(d) { return String(localized: "明天") }
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate("MMMdEEE")
        return f.string(from: d)
    }

    private func timeText(_ e: EKEvent) -> String {
        if e.isAllDay { return String(localized: "全天") }
        return "\(e.startDate.formatted(date: .omitted, time: .shortened))–\(e.endDate.formatted(date: .omitted, time: .shortened))"
    }
}

private extension EKEvent {
    var isDeclined: Bool { attendees?.first(where: { $0.isCurrentUser })?.participantStatus == .declined }
}

// MARK: - 录音条

struct MeetingBar: View {
    let meeting: CloudMeeting
    /// 当前打开的是会议笔记还是转写稿
    let path: String
    let currentText: () -> String
    let onOpen: (String) -> Void
    let onEnhanced: (_ old: String, _ new: String) -> Void
    @Environment(NotesStore.self) private var notes
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var stats: CloudMeeting.Chunks?
    /// 这个会议单独设过的字幕开关（nil：跟着设置）；改过之后以这里为准，等服务器的列表刷新
    @State private var captionsChoice: Bool??
    @State private var imports: CloudMeeting.Imports?
    @State private var pickingAudio = false
    @State private var uploadingAudio = false
    @State private var errorText: String?
    @State private var importing = false
    @State private var pasting = false
    @State private var enhance: EnhanceRequest?
    private var rec: MeetingRecorder { MeetingRecorder.shared }
    private var uploader: MeetingUploader { MeetingUploader.shared }

    struct EnhanceRequest: Identifiable { let id = UUID(); let content: String }

    private var isTranscript: Bool { meeting.transcriptPath == path }
    private var mine: Bool { rec.isRecording(meeting.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 10) {
            if mine && rec.state == .recording {
                Button { rec.stop() } label: { barLabel("停止", systemImage: "stop.fill") }
                    .buttonStyle(.bordered).tint(Theme.danger).controlSize(.small)
                Circle().fill(Theme.danger).frame(width: 8, height: 8)
                TimelineView(.periodic(from: .now, by: 1)) { _ in
                    Text(meetingElapsed(Date().timeIntervalSince(rec.startedAt))).monospacedDigit().appFont(.subheadline, weight: .semibold)
                }
                Capsule().fill(Theme.hairline).frame(width: 44, height: 5)
                    .overlay(alignment: .leading) { Capsule().fill(Theme.ok).frame(width: 44 * CGFloat(rec.level), height: 5) }
            } else if mine && rec.state == .helper {
                // Mac：录音助手在录（菜单栏里也能停）
                Button { rec.stop() } label: { barLabel("停止", systemImage: "stop.fill") }
                    .buttonStyle(.bordered).tint(Theme.danger).controlSize(.small)
                Circle().fill(Theme.danger).frame(width: 8, height: 8)
                TimelineView(.periodic(from: .now, by: 1)) { _ in
                    Text(meetingElapsed(Date().timeIntervalSince(rec.startedAt))).monospacedDigit().appFont(.subheadline, weight: .semibold)
                }
                Text("录音助手在录：我 + 对方").appFont(.caption).foregroundStyle(Theme.secondaryInk).lineLimit(1)
            } else if mine && rec.state == .interrupted {
                Button { Task { await rec.resume() } } label: { Label("继续录音", systemImage: "mic.fill").lineLimit(1).fixedSize() }
                    .buttonStyle(.borderedProminent).controlSize(.small)
                Text("录音被打断了").appFont(.caption).foregroundStyle(Theme.warn)
            } else {
                Button { start() } label: { Label((stats?.done ?? 0) + (stats?.pending ?? 0) > 0 ? String(localized: "继续录音") : String(localized: "录音"), systemImage: "mic.fill").lineLimit(1).fixedSize() }
                    .buttonStyle(.borderedProminent).controlSize(.small)
                    .disabled(rec.state != .idle)
            }
            statusText
            Spacer(minLength: 0)
            Button { toggleCaptions() } label: {
                Image(systemName: captionsOn ? "captions.bubble.fill" : "captions.bubble").imageScale(.large)
            }
            .buttonStyle(.plain).foregroundStyle(captionsOn ? Theme.action : Theme.secondaryInk)
            .accessibilityLabel(captionsOn ? String(localized: "关闭实时字幕") : String(localized: "打开实时字幕"))
            .help(captionsOn ? String(localized: "关闭实时字幕") : String(localized: "打开实时字幕"))
            .accessibilityIdentifier("meeting.captions")
            Menu {
                if isTranscript {
                    if let p = meeting.notePath { Button("会议笔记", systemImage: "note.text") { onOpen(p) } }
                } else if let p = meeting.transcriptPath {
                    Button("转写稿", systemImage: "text.quote") { onOpen(p) }
                }
                Button("导入音频…", systemImage: "waveform.badge.plus") { pickingAudio = true }
                    .disabled(uploadingAudio)
                Button("导入转写文件…", systemImage: "square.and.arrow.down") { importing = true }
                Button("粘贴转写…", systemImage: "doc.on.clipboard") { pasting = true }
                if !isTranscript {
                    Divider()
                    Button("整理笔记", systemImage: "wand.and.stars") { enhance = EnhanceRequest(content: currentText()) }
                }
            } label: { Image(systemName: "ellipsis.circle").imageScale(.large) }
            if !isTranscript {
                // 带文字、用魔棒：只有 ✦ 的话和编辑栏里「助理」的图标一模一样，分不清（和网页的「整理笔记」按钮一致）
                Button { enhance = EnhanceRequest(content: currentText()) } label: { barLabel("整理笔记", systemImage: "wand.and.stars", compactWhenRecording: false) }
                    .buttonStyle(.bordered).controlSize(.small)
            }
        }
            // 实时字幕：定稿的黑字接着还在说的灰字（和灵感听写一样）；识别出错时显示原因
            if mine && rec.state == .recording && rec.captionsOn {
                if let e = rec.captionError {
                    Text("实时字幕：\(e)").appFont(.footnote).foregroundStyle(Theme.warn).lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else if !rec.caption.isEmpty || !rec.captionLive.isEmpty {
                    (Text(rec.caption).foregroundStyle(Theme.secondaryInk) + Text(rec.captionLive).foregroundStyle(Theme.tertiaryInk))
                        .appFont(.footnote).lineLimit(2).truncationMode(.head)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityLabel(String(localized: "实时字幕：\(rec.caption + rec.captionLive)"))
                }
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(mine ? Theme.danger.opacity(0.06) : Theme.card)
        .overlay(alignment: .bottom) { Divider() }
        .task(id: "\(meeting.id)-\(MeetingStore.shared.version)-\(uploader.pending)") { await refreshStats() }
        .task(id: mine || transcribing) {
            // 录音时、还有段在转写时每 10 秒刷新一次进度
            while (mine || transcribing) && !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                await refreshStats()
            }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: Self.importTypes) { r in
            guard case .success(let url) = r else { return }
            importFile(url)
        }
        .background {
            // 第二个文件选择器挂在背景上（同一个视图上挂两个 fileImporter 只有一个生效）
            Color.clear.fileImporter(isPresented: $pickingAudio, allowedContentTypes: Self.audioTypes) { r in
                guard case .success(let url) = r else { return }
                importAudio(url)
            }
        }
        .sheet(isPresented: $pasting) {
            PasteTranscriptSheet { text in try await importText(text) }
        }
        .sheet(item: $enhance) { req in
            MeetingEnhanceSheet(meeting: meeting, content: req.content) { new in onEnhanced(req.content, new) }
        }
        .alert("出错了", isPresented: Binding(get: { errorText != nil || rec.error != nil }, set: { if !$0 { errorText = nil; rec.error = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(errorText ?? rec.error ?? "") }
    }

    private static let importTypes: [UTType] = [.plainText, .text, .utf8PlainText]
        + ["vtt", "srt", "docx", "md"].compactMap { UTType(filenameExtension: $0) }

    static let audioTypes: [UTType] = [.audio, .movie]
        + ["m4a", "mp3", "wav", "aac", "ogg", "opus", "flac", "amr", "webm", "3gp"].compactMap { UTType(filenameExtension: $0) }

    @ViewBuilder private var statusText: some View {
        let c = stats ?? meeting.chunks
        let im = imports ?? meeting.imports
        let parts: [String] = [
            uploadingAudio ? String(localized: "正在上传音频…") : nil,
            (im?.pending ?? 0) > 0 ? String(localized: "正在切分音频") : nil,
            c.pending > 0 ? String(localized: "转写中 \(c.pending) 段") : nil,
            mine && uploader.pending > 0 ? String(localized: "待上传 \(uploader.pending) 段") : nil,
            c.done > 0 ? String(localized: "已转写 \(meetingElapsed(Double(c.recordedMs) / 1000))") : nil,
            c.failed > 0 ? String(localized: "\(c.failed) 段失败") : nil,
        ].compactMap { $0 }
        if (c.retryable ?? 0) > 0 && im?.failed.first == nil {
            Button {
                Task {
                    if let api = MeetingStore.shared.api {
                        do { try await MeetingAPI.retry(api, meeting.id) } catch { errorText = error.localizedDescription }
                    }
                    await refreshStats()
                }
            } label: { Text("重新转写").appFont(.caption) }
            .buttonStyle(.borderless)
        }
        if let f = im?.failed.first {
            Button {
                Task {
                    if let api = MeetingStore.shared.api { try? await MeetingAPI.clearAudioErrors(api, meeting.id) }
                    await refreshStats()
                }
            } label: {
                Label(String(localized: "「\(f.name)」没能导入：\(f.error)"), systemImage: "xmark.circle")
                    .appFont(.caption).foregroundStyle(Theme.warn).lineLimit(1)
            }.buttonStyle(.plain)
        } else if !parts.isEmpty {
            Text(parts.joined(separator: " · ")).appFont(.caption).foregroundStyle(c.failed > 0 ? Theme.warn : Theme.secondaryInk)
                .lineLimit(1).minimumScaleFactor(0.8)
        } else if let e = uploader.lastError, mine {
            Text(e).appFont(.caption).foregroundStyle(Theme.warn).lineLimit(1)
        }
    }

    /// 录音条上的按钮文字不折行。手机竖屏放不下时只留图标（读屏照样读出文字）：
    /// 「停止」只在录音时出现，录音时一行要放计时、音量，只留图标；「整理笔记」在录音时也只留图标
    @ViewBuilder private func barLabel(_ title: LocalizedStringKey, systemImage: String, compactWhenRecording: Bool = true) -> some View {
        let recording = mine && rec.state != .idle
        if sizeClass == .compact && (compactWhenRecording || recording) {
            Label(title, systemImage: systemImage).labelStyle(.iconOnly)
        } else {
            Label(title, systemImage: systemImage).lineLimit(1).fixedSize()
        }
    }

    private func start() {
        Task {
            do { try await rec.start(meeting, from: path) } catch { errorText = error.localizedDescription }
        }
    }

    /// 还有段在转写、音频在切分
    private var transcribing: Bool { (stats ?? meeting.chunks).pending > 0 || ((imports ?? meeting.imports)?.pending ?? 0) > 0 }

    /// 这个会议的实时字幕：录音中按实际开着的，否则这个会议单独设过就按它，没设过跟着设置（默认开）
    private var captionsOn: Bool {
        if mine && rec.state == .recording { return rec.captionsOn }
        return (captionsChoice ?? meeting.captions) ?? rec.liveCaptions
    }

    private func toggleCaptions() {
        let on = !captionsOn
        let choice: Bool? = on == rec.liveCaptions ? nil : on
        captionsChoice = .some(choice)
        if mine && rec.state == .recording { rec.setCaptions(on) }
        Task {
            guard let api = MeetingStore.shared.api else { return }
            do { MeetingStore.shared.upsert(try await MeetingAPI.setCaptions(api, meeting.id, choice)) } catch { errorText = error.localizedDescription }
        }
    }

    private func refreshStats() async {
        guard let api = MeetingStore.shared.api, let m = try? await MeetingAPI.get(api, meeting.id) else { return }
        stats = m.chunks
        imports = m.imports
    }

    private func importAudio(_ url: URL) {
        guard let tmp = MeetingBar.copyPicked(url) else { errorText = String(localized: "读不了这个文件"); return }
        uploadingAudio = true
        Task {
            defer { try? FileManager.default.removeItem(at: tmp); uploadingAudio = false }
            do {
                guard let api = MeetingStore.shared.api else { throw MeetingRecorder.Failure(message: String(localized: "没有登录云端")) }
                try await MeetingAPI.importAudio(api, meeting.id, file: tmp, name: url.lastPathComponent)
                await refreshStats()
            } catch { errorText = error.localizedDescription }
        }
    }

    /// 文件选择器给的地址只能在这一刻访问：先复制到临时目录，再从文件上传（用完删掉）
    static func copyPicked(_ url: URL) -> URL? {
        let ok = url.startAccessingSecurityScopedResource()
        defer { if ok { url.stopAccessingSecurityScopedResource() } }
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "-" + url.lastPathComponent)
        return (try? FileManager.default.copyItem(at: url, to: tmp)) != nil ? tmp : nil
    }

    private func importFile(_ url: URL) {
        let ok = url.startAccessingSecurityScopedResource()
        defer { if ok { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else { errorText = String(localized: "读不了这个文件"); return }
        let name = url.lastPathComponent
        Task {
            do {
                guard let api = MeetingStore.shared.api else { throw MeetingRecorder.Failure(message: String(localized: "没有登录云端")) }
                _ = try await MeetingAPI.importFile(api, meeting.id, data: data, name: name)
                await afterImport()
            } catch { errorText = error.localizedDescription }
        }
    }

    private func importText(_ text: String) async throws {
        guard let api = MeetingStore.shared.api else { throw MeetingRecorder.Failure(message: String(localized: "没有登录云端")) }
        _ = try await MeetingAPI.importText(api, meeting.id, text: text)
        await afterImport()
    }

    private func afterImport() async {
        await notes.sync()
        if let p = meeting.transcriptPath, p != path { onOpen(p) }
    }
}

// MARK: - 粘贴转写

struct PasteTranscriptSheet: View {
    let onImport: (String) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var busy = false
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                Text("把飞书妙记、腾讯会议、Zoom、Teams 导出的转写粘贴到这里，说话人和时间会尽量保留。")
                    .appFont(.footnote).foregroundStyle(Theme.secondaryInk)
                TextEditor(text: $text)
                    .appFont(.callout)
                    .padding(6)
                    .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: Theme.Radius.lg))
                if let e = errorText { Text(e).appFont(.footnote).foregroundStyle(Theme.danger) }
            }
            .padding(16)
            .navigationTitle("粘贴转写")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if busy { ProgressView() } else {
                        Button("导入") {
                            busy = true
                            Task {
                                do { try await onImport(text); dismiss() } catch { errorText = error.localizedDescription }
                                busy = false
                            }
                        }
                        .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .onAppear { if let s = UIPasteboard.general.string, text.isEmpty, s.count > 20 { text = s } }
        }
    }
}

// MARK: - 整理笔记

struct MeetingEnhanceSheet: View {
    let meeting: CloudMeeting
    /// 打开时笔记的内容（可能还没同步到服务器）
    let content: String
    let onAccept: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var phase: Phase = .running
    /// 进度：读了多少字转写稿（nil：还没报）、模型想了多少字、写出来的字、开始的时间
    @State private var readChars: Int?
    @State private var thinking = 0
    @State private var written = ""
    @State private var started = Date()
    /// 整理前在等什么（和网页一样）：停止录音、录音上传、转写
    @State private var waiting: Waiting?
    @State private var task: Task<Void, Never>?

    enum Waiting: Equatable { case stopping, upload(Int), pending(Int) }

    enum Phase { case running, error(String) }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                switch phase {
                case .running:
                    HStack(spacing: 10) {
                        ProgressView()
                        TimelineView(.periodic(from: .now, by: 1)) { _ in
                            Text("\(status) · \(meetingElapsed(Date().timeIntervalSince(started)))")
                                .appFont(.subheadline).foregroundStyle(Theme.secondaryInk).monospacedDigit()
                        }
                    }
                    // 正在写的最后几行
                    if !written.isEmpty {
                        Text(Self.tail(written)).appFont(.footnote).foregroundStyle(Theme.tertiaryInk)
                            .lineLimit(6).frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityHidden(true)
                    }
                    Spacer()
                case .error(let e):
                    Text(e).foregroundStyle(Theme.danger)
                    Button("重新生成", systemImage: "arrow.counterclockwise") { run() }
                    Spacer()
                }
            }
            .padding(16)
            .navigationTitle("整理笔记")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { task?.cancel(); if case .running = phase { clear() }; dismiss() } } }
            .onAppear { if task == nil { run(resume: true) } }
            .onDisappear { task?.cancel() }
        }
    }

    /// 和网页的 enhanceStatus 一样（server/web/ui/notes/Meeting.tsx）
    private var status: String {
        switch waiting {
        case .stopping: return String(localized: "正在停止录音…")
        case .upload(let n): return String(localized: "先等录音上传完（还有 \(n) 段）…")
        case .pending(let n): return String(localized: "先等最后 \(n) 段转写完…")
        case nil: break
        }
        if !written.isEmpty { return String(localized: "正在写纪要（\(written.count) 字）") }
        if thinking > 0 { return String(localized: "模型在思考（已想 \(thinking) 字）") }
        if let n = readChars { return n > 0 ? String(localized: "已读取转写稿（\(n) 字），等模型回应…") : String(localized: "没有转写稿，按笔记整理，等模型回应…") }
        return String(localized: "正在结合转写稿整理你的笔记…")
    }

    private static func tail(_ text: String) -> String {
        text.split(separator: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.suffix(3).joined(separator: "\n")
    }

    /// 服务器上最近一次整理的状态（整理在服务器后台做：锁屏、切走断开了也会做完，回来取结果）
    private struct EnhanceState: Decodable {
        struct Result: Decodable { var noteId: String; var sourceHash: String?; var content: String }
        var status: String
        var result: Result?
        var error: String?
    }

    private func state() async -> EnhanceState? {
        guard let api = MeetingStore.shared.api else { return nil }
        return try? await api.request("GET", "/meetings/\(CloudAPI.segment(meeting.id))/enhance", as: EnhanceState.self)
    }

    /// 已写入或主动取消后清除后台任务。
    private func clear() {
        guard let api = MeetingStore.shared.api else { return }
        let id = meeting.id
        Task { _ = try? await api.raw("DELETE", "/meetings/\(CloudAPI.segment(id))/enhance") }
    }

    private func matches(_ result: EnhanceState.Result) -> Bool {
        let hash = SHA256.hash(data: Data(content.utf8)).map { String(format: "%02x", $0) }.joined()
        return result.noteId == meeting.noteId && result.sourceHash == hash &&
            !result.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func apply(_ result: EnhanceState.Result) {
        guard !Task.isCancelled else { return }
        guard matches(result) else {
            phase = .error(String(localized: "整理期间笔记又改过了，请重新生成"))
            return
        }
        onAccept(result.content)
        clear()
        dismiss()
    }

    /// 只恢复用当前版本生成的结果。笔记已修改就发起新的整理。
    private func run(resume: Bool = false) {
        task?.cancel()
        phase = .running
        readChars = nil
        thinking = 0
        written = ""
        started = Date()
        let id = meeting.id, content = self.content
        task = Task {
            guard let server = ServerAssist.current() else { phase = .error(String(localized: "没有登录云端")); return }
            if resume, let s = await state(), s.status == "done", let result = s.result, matches(result) {
                apply(result)
                return
            }
            guard !Task.isCancelled else { return }
            // 还在录这个会议：先停掉，等最后几段上传、转写完再整理，纪要不会漏掉结尾
            await settle()
            waiting = nil
            guard !Task.isCancelled else { return }
            do {
                // 正在整理时服务器接上那一次，不重新开始
                let raw = try await server.meetingEnhance(id: id, content: content, onMeta: { m in
                    let step = m["step"] as? String
                    let transcript = m["transcriptChars"] as? Int ?? 0, n = m["chars"] as? Int ?? 0
                    await MainActor.run {
                        if step == "reading" { readChars = transcript }
                        if step == "thinking" { thinking = n }
                    }
                }) { d in
                    await MainActor.run { written += d }
                }
                guard !Task.isCancelled else { return }
                guard let result = try? JSONDecoder().decode(EnhanceState.Result.self, from: Data(raw.utf8)) else {
                    phase = .error(String(localized: "服务器返回的内容无法识别"))
                    return
                }
                apply(result)
            } catch {
                guard !Task.isCancelled else { return }
                // 连接断了（锁屏、切到别的 App、网络切换）：服务器还在整理，等它做完取结果
                await poll(fallback: error.localizedDescription)
            }
        }
    }

    /// 整理前：在录这个会议就先停掉；有没上传或还在转写的段就等它们（最多 3 分钟，之后用已有的转写稿整理）。和网页的 settle 一样
    private func settle() async {
        let rec = MeetingRecorder.shared, uploader = MeetingUploader.shared
        let recording = rec.isRecording(meeting.id)
        guard recording || uploader.pending > 0 || meeting.chunks.pending > 0 || (meeting.imports?.pending ?? 0) > 0 else { return }
        // Mac 的录音助手停下后自己传尾段：多等一会儿再看服务器
        let helper = rec.state == .helper && recording
        if recording { waiting = .stopping; rec.stop() }
        // 停下时最后一段写完文件后才排进上传队列（隔一下主线程）；录音助手停下后自己传尾段，多等一会儿
        if recording { try? await Task.sleep(for: .seconds(helper ? 4 : 1)) }
        let end = Date().addingTimeInterval(180)
        while !Task.isCancelled, Date() < end {
            var pending = 0
            if let api = MeetingStore.shared.api, let m = try? await MeetingAPI.get(api, meeting.id) { pending = m.chunks.pending + (m.imports?.pending ?? 0) }
            // 上传数在取完服务器之后再看：这期间刚传完的段已经算进服务器的「转写中」
            let upload = uploader.pending
            if upload == 0 && pending == 0 { return }
            waiting = upload > 0 ? .upload(upload) : .pending(pending)
            try? await Task.sleep(for: .seconds(2))
        }
    }

    private func poll(fallback: String) async {
        for _ in 0..<200 {
            guard !Task.isCancelled else { return }
            switch await state() {
            case let s? where s.status == "running":
                try? await Task.sleep(for: .seconds(3))
            case let s? where s.status == "done":
                if let result = s.result { apply(result) } else { phase = .error(fallback) }
                return
            case let s? where s.status == "failed":
                phase = .error(s.error ?? fallback)
                return
            case .some:
                phase = .error(fallback)
                return
            case nil:
                // 还没网：稍等再问
                try? await Task.sleep(for: .seconds(3))
            }
        }
        phase = .error(fallback)
    }
}

/// 计划 → 今天（showTodos）在 Mac 上不重复写标题（顶栏有切换），单独打开的「日程」照常有标题
private struct AgendaTitle: ViewModifier {
    let today: Bool
    func body(content: Content) -> some View {
        if today { content.planTitle("今天") } else { content.navigationTitle("日程") }
    }
}
