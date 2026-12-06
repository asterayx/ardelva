import SwiftUI
import WebKit
import PhotosUI
import UniformTypeIdentifiers
import QuickLook

// MARK: - 对话列表

struct ConversationListView: View {
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @State private var path: [UUID] = []

    private var sorted: [Conversation] {
        store.conversations.sorted { $0.updatedAt > $1.updatedAt }
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                ForEach(sorted) { c in
                    NavigationLink(value: c.id) { ConversationRow(conversation: c) }
                        .listRowInsets(EdgeInsets(top: 10, leading: 20, bottom: 10, trailing: 16))
                }
                .onDelete { offsets in
                    let ids = offsets.map { sorted[$0].id }
                    ids.forEach { store.deleteConversation($0) }
                }
            }
            .listStyle(.plain)
            .overlay {
                if store.conversations.isEmpty {
                    ContentUnavailableView {
                        Label {
                            Text("还没有对话").appFont(.title3, .serif, weight: .semibold)
                        } icon: {
                            Image("ArdelvaSymbol").resizable().scaledToFit().frame(width: 64, height: 64)
                        }
                    } description: {
                        Text("点右上角开始，让 Ardelva 帮你做事")
                            .appFont(.subheadline)
                            .foregroundStyle(Theme.secondaryInk)
                    }
                }
            }
            .navigationTitle("对话")
            .refreshable { if cloud.isActive { await cloud.syncConversations() } }
            .toolbar {
                Button { path.append(store.newConversation()) } label: {
                    Image(systemName: "square.and.pencil")
                }
                .accessibilityLabel("新对话")
            }
            .navigationDestination(for: UUID.self) { ChatView(conversationID: $0) }
        }
        // 分享扩展、快捷指令进来时直接打开对应对话
        .onChange(of: store.openConversationID, initial: true) {
            if let id = store.openConversationID {
                path = [id]
                store.openConversationID = nil
            }
        }
    }
}

private struct ConversationRow: View {
    let conversation: Conversation

    /// 最后一条有文字的消息（云端模式下未打开过的对话可能没有）
    private var preview: String? {
        conversation.messages.last { !$0.isNote && !$0.text.isEmpty && $0.role != .tool }?
            .text.replacingOccurrences(of: "\n", with: " ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if conversation.subject != nil {
                    Image(systemName: "doc.text").font(.caption).foregroundStyle(Theme.tertiaryInk)
                }
                Text(conversation.title)
                    .appFont(.body, weight: .medium)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Text(Self.shortDate(conversation.updatedAt))
                    .appFont(.caption)
                    .foregroundStyle(Theme.tertiaryInk)
            }
            if let preview {
                Text(preview)
                    .appFont(.subheadline)
                    .foregroundStyle(Theme.secondaryInk)
                    .lineLimit(1)
            }
        }
    }

    /// 今天显示时间，今年显示月日，更早显示年月日
    static func shortDate(_ date: Date) -> String {
        let cal = Calendar.current
        if cal.isDateInToday(date) { return date.formatted(.dateTime.hour().minute()) }
        if cal.isDateInYesterday(date) { return "昨天" }
        if cal.isDate(date, equalTo: .now, toGranularity: .year) { return date.formatted(.dateTime.month().day()) }
        return date.formatted(.dateTime.year().month().day())
    }
}

// MARK: - 聊天页

/// 别的页面借用聊天页时的设置（首页的今日手帐、笔记的助理）：标题、空白时的欢迎语、输入框上方的附加控件，发送由宿主处理
struct ChatHost {
    var title: String
    var welcomeTitle = "有什么可以帮你？"
    var welcomeText: String
    var placeholder: String
    /// 输入框上方（笔记助理放选中的文字、附件、结果去向）
    var accessory: AnyView?
    var onSend: (_ text: String, _ attachments: [Attachment], _ effort: String?) -> Void
}

struct ChatView: View {
    let conversationID: UUID
    var host: ChatHost?
    @Environment(NotesStore.self) private var notes

    init(conversationID: UUID, host: ChatHost? = nil) {
        self.conversationID = conversationID
        self.host = host
    }
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(MemoryManager.self) private var memory
    @Environment(CloudSession.self) private var cloud
    @Environment(TTSPlayer.self) private var tts
    @State private var input = ""
    /// 思考强度选择，记在本机，下次沿用
    @AppStorage("effortChoice") private var effortRaw = EffortChoice.auto.rawValue
    @State private var pending: [Attachment] = []
    @State private var savingNote: NoteDraft?
    /// 单个代码块 / 文件「存到笔记」
    @State private var clipping: NoteClip?
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showPhotoPicker = false
    @State private var showFileImporter = false
    @State private var errorText: String?
    /// 正在后台解析的附件数（Office 转换、PDF OCR 可能需要几秒）
    @State private var processing = 0
    @State private var translating: TranslateText?
    @State private var previewURL: URL?
    @State private var speech = SpeechInput()
    @State private var speechPrefix = ""
    /// 实时语音对话（全屏）
    @State private var showVoice = false
    @FocusState private var inputFocused: Bool

    private var conversation: Conversation? { store.conversation(conversationID) }
    private var isRunningHere: Bool { runner.isBusy(in: conversationID) }
    /// 云端模式任务进行中：发送的消息作为插话排队
    private var willQueue: Bool { runner.willQueue(in: conversationID) }
    private var hasDraft: Bool {
        !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pending.isEmpty
    }
    private var canSend: Bool {
        runner.canSend(in: conversationID) && processing == 0 && hasDraft
    }
    private var scrollKey: Int {
        let msgs = conversation?.messages ?? []
        return msgs.count &* 1_000_003 &+ (msgs.last?.text.count ?? 0) &+ (msgs.last?.reasoning?.count ?? 0)
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 22) {
                        if let host, (conversation?.messages ?? []).isEmpty, !isRunningHere {
                            hostWelcome(host)
                        }
                        ForEach(conversation?.messages ?? []) { m in
                            MessageRow(message: m,
                                       hint: m.role == .user ? cloud.hint(for: m.id) : nil,
                                       onTranslate: { translating = TranslateText(text: $0) },
                                       onExport: export,
                                       onPreview: { previewURL = $0 },
                                       onSpeak: { tts.speak($0) },
                                       onSaveNote: { savingNote = NoteDraft(text: $0 ?? conversationMarkdown(), files: $0 == nil ? allFiles() : turnFiles(of: m.id)) })
                                .id(m.id)
                        }
                        if isRunningHere {
                            WorkingIndicator(text: runner.statusText(in: conversationID))
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding(.horizontal, 20)
                    .padding(.top, 16)
                    .padding(.bottom, 12)
                    .environment(\.clipToNote, startClip)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: scrollKey) { proxy.scrollTo("bottom", anchor: .bottom) }
                .onAppear { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            composer
        }
        .background(Color(.systemBackground))
        .navigationTitle(host?.title ?? conversation?.title ?? "对话")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if tts.isSpeaking && !showVoice {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { tts.stop() } label: { Image(systemName: "speaker.slash") }
                        .accessibilityLabel("停止朗读")
                }
            }
            // 在笔记旁边开始的对话：回到那篇笔记
            if host == nil, let sub = conversation?.subject, let p = notes.localPath(for: sub) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { notes.openPath = p; store.selectedTab = .notes } label: { Image(systemName: "doc.text") }
                        .accessibilityLabel("打开「\(NotePaths.baseName(p))」")
                }
            }
            ToolbarItem(placement: .topBarTrailing) { providerMenu }
        }
        .sheet(item: $translating) { TranslateSheet(text: $0.text) }
        .sheet(item: $savingNote) { d in
            SaveToNoteSheet(text: d.text, files: d.files, conversationTitle: conversation?.title ?? "对话", conversationID: conversationID)
        }
        .sheet(item: $clipping) { c in
            SaveToNoteSheet(text: c.previewText, clip: c, conversationTitle: conversation?.title ?? "对话", conversationID: conversationID)
        }
        .quickLookPreview($previewURL)
        .sheet(item: approvalBinding) { req in
            ApprovalView(request: req) { ok in runner.answerApproval(ok) }
        }
        // 语音对话全屏显示；它打开时确认框由语音对话页自己弹出（见 VoiceModeView），这里不再弹
        .fullScreenCover(isPresented: $showVoice) {
            VoiceModeView(conversationID: conversationID)
        }
        .photosPicker(isPresented: $showPhotoPicker, selection: $photoItems, maxSelectionCount: 5, matching: .images)
        .onChange(of: photoItems) { loadPhotos() }
        .fileImporter(isPresented: $showFileImporter,
                      allowedContentTypes: [.pdf, .image, .text, .json, .commaSeparatedText, .sourceCode,
                                           .spreadsheet, .presentation] + AttachmentStore.officeTypes,
                      allowsMultipleSelection: true) { result in
            importFiles(result)
        }
        .onChange(of: speech.transcript) {
            if speech.isRecording || !speech.transcript.isEmpty { input = speechPrefix + speech.transcript }
        }
        .onAppear { store.visibleConversationID = conversationID }
        .onDisappear {
            if speech.isRecording { speech.stop() }
            if store.visibleConversationID == conversationID { store.visibleConversationID = nil }
        }
        // 云端模式：打开时从服务端加载完整消息
        .task(id: conversationID) { await cloud.openConversation(conversationID) }
    }

    private var approvalBinding: Binding<ApprovalRequest?> {
        Binding(get: { showVoice ? nil : runner.pendingApproval },
                set: { if $0 == nil { runner.answerApproval(false) } })
    }

    // MARK: 输入区

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let a = host?.accessory { a }
            if !pending.isEmpty || processing > 0 { pendingStrip }
            if let msg = errorText ?? speech.errorMessage {
                Text(msg)
                    .appFont(.caption)
                    .foregroundStyle(.red)
                    .padding(.horizontal, 6)
            }
            HStack(alignment: .bottom, spacing: 8) {
                attachMenu
                HStack(alignment: .bottom, spacing: 4) {
                    TextField(placeholder, text: $input, axis: .vertical)
                        .appFont(.body)
                        .lineLimit(1...6)
                        .focused($inputFocused)
                        .padding(.vertical, 9)
                        .padding(.leading, 14)
                    if store.currentProvider?.supportsEffort == true {
                        effortMenu
                            .padding(.bottom, 3)
                    }
                    fieldTrailingButton
                        .padding(.trailing, 4)
                        .padding(.bottom, 3)
                }
                .background(Theme.composer, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
                primaryButton
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(Color(.systemBackground))
    }

    private var attachMenu: some View {
        Menu {
            Button("照片", systemImage: "photo.on.rectangle") { showPhotoPicker = true }
            Button("文件（Word、Excel、PPT、PDF…）", systemImage: "doc") { showFileImporter = true }
        } label: {
            CircleIcon(systemName: "plus", style: .quiet)
        }
        .accessibilityLabel("添加附件")
        .disabled(isRunningHere && !willQueue)
    }

    private var effort: EffortChoice { EffortChoice(rawValue: effortRaw) ?? .auto }

    /// 输入框里：思考强度（自动 / 快速 / 均衡 / 深度思考）。手动选了档位时图标变成强调色
    private var effortMenu: some View {
        Menu {
            Picker("思考强度", selection: $effortRaw) {
                ForEach(EffortChoice.allCases) { c in
                    Label {
                        Text(c.label)
                        Text(c.hint)
                    } icon: {
                        Image(systemName: c.symbol)
                    }
                    .tag(c.rawValue)
                }
            }
            .pickerStyle(.inline)
        } label: {
            Image(systemName: effort.symbol)
                .font(.system(size: 15, weight: .regular))
                .foregroundStyle(effort == .auto ? Theme.secondaryInk : Color.accentColor)
                .frame(width: 30, height: 30)
                .background(effort == .auto ? Color.clear : Color.accentColor.opacity(0.12), in: Circle())
                .contentShape(Rectangle())
        }
        .menuOrder(.fixed)
        .accessibilityLabel("思考强度：\(effort.label)")
    }

    /// 输入框里右侧：语音输入（听写）
    @ViewBuilder
    private var fieldTrailingButton: some View {
        if speech.isTranscribing {
            ProgressView().controlSize(.small).frame(width: 30, height: 30)
        } else {
            Button {
                if !speech.isRecording { speechPrefix = input.isEmpty ? "" : input + " " }
                let speechCfg = store.activeService(.speech)
                speech.toggle(config: speechCfg, key: speechCfg.map { RetrievalHTTP.key(for: $0, store: store) },
                              hints: memory.speechHints())
            } label: {
                Image(systemName: speech.isRecording ? "waveform" : "mic")
                    .font(.system(size: 16, weight: .regular))
                    .foregroundStyle(speech.isRecording ? Color.accentColor : Theme.secondaryInk)
                    .symbolEffect(.variableColor.iterative, isActive: speech.isRecording)
                    .frame(width: 30, height: 30)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(speech.isRecording ? "停止语音输入" : "语音输入")
        }
    }

    /// 输入框右边的主按钮：发送 / 插话 / 停止 / 语音对话
    @ViewBuilder
    private var primaryButton: some View {
        if hasDraft && (!isRunningHere || willQueue) {
            Button(action: send) {
                CircleIcon(systemName: "arrow.up", style: canSend ? .prominent : .disabled)
            }
            .disabled(!canSend)
            .accessibilityLabel(willQueue ? "插话（助理下一步会看到）" : "发送")
        } else if isRunningHere {
            Button { runner.stop(conversationID) } label: {
                CircleIcon(systemName: "stop.fill", style: .ink)
            }
            .accessibilityLabel("停止")
        } else {
            Button {
                if speech.isRecording { speech.stop() }
                tts.stop()
                showVoice = true
            } label: {
                CircleIcon(systemName: "waveform", style: .quiet)
            }
            .disabled(speech.isTranscribing)
            .accessibilityLabel("语音对话")
        }
    }

    // 待发送的附件
    private var pendingStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(pending) { a in
                    AttachmentThumb(attachment: a, size: 60)
                        .overlay(alignment: .topTrailing) {
                            Button {
                                pending.removeAll { $0.id == a.id }
                                AttachmentStore.delete(a)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(.white)
                                    .frame(width: 18, height: 18)
                                    .background(Color.black.opacity(0.55), in: Circle())
                            }
                            .accessibilityLabel("移除 \(a.filename)")
                            .offset(x: 5, y: -5)
                        }
                }
                if processing > 0 {
                    VStack(spacing: 4) {
                        ProgressView().controlSize(.small)
                        Text("解析中").appFont(.caption2).foregroundStyle(Theme.secondaryInk)
                    }
                    .frame(width: 60, height: 60)
                    .cardBackground(radius: 10)
                    .accessibilityLabel("正在解析 \(processing) 个文件")
                }
            }
            .padding(.horizontal, 6)
            .padding(.top, 6)
        }
    }

    private var placeholder: String {
        if speech.isRecording { return "正在听…" }
        if speech.isTranscribing { return "识别中…" }
        if willQueue { return "补充说明，助理下一步会看到" }
        return host?.placeholder ?? "问点什么，或让 Ardelva 帮你做事"
    }

    private var providerMenu: some View {
        Menu {
            ForEach(store.providers) { p in
                Button {
                    store.selectedProviderID = p.id
                    store.save()
                } label: {
                    if p.id == store.currentProvider?.id {
                        Label("\(p.name) · \(p.model)", systemImage: "checkmark")
                    } else {
                        Text("\(p.name) · \(p.model)")
                    }
                }
            }
        } label: {
            HStack(spacing: 3) {
                Text(store.currentProvider?.model.isEmpty == false ? store.currentProvider!.model : "选择模型")
                    .appFont(.footnote, weight: .medium)
                    .lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
            }
            .foregroundStyle(Theme.secondaryInk)
        }
        .accessibilityLabel("切换模型")
    }

    private func send() {
        if speech.isRecording { speech.stop() }
        let t = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty || !pending.isEmpty else { return }
        input = ""
        speechPrefix = ""
        speech.transcript = ""
        errorText = nil
        let atts = pending
        pending = []
        let e = store.currentProvider?.supportsEffort == true ? effort.messageValue : nil
        if let host {
            host.onSend(t, atts, e)
        } else {
            runner.send(t, attachments: atts, effort: e, in: conversationID)
        }
    }

    private func hostWelcome(_ host: ChatHost) -> some View {
        VStack(spacing: 10) {
            Image("ArdelvaSymbol").resizable().scaledToFit().frame(width: 52, height: 52)
            Text(host.welcomeTitle).appFont(.title3, .serif, weight: .semibold).foregroundStyle(Theme.ink)
            Text(host.welcomeText)
                .appFont(.subheadline)
                .foregroundStyle(Theme.secondaryInk)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 80)
        .padding(.horizontal, 12)
    }

    /// 把一条回复导出成文件并预览（预览界面里可以分享、存到「文件」）
    /// 整段对话转成 Markdown（用户 / 助理分节）
    /// 一条回答所在那一轮生成的文件（挂在工具结果消息上，不在回答那条上）
    private func turnFiles(of id: UUID) -> [OutputFile] {
        let msgs = conversation?.messages ?? []
        guard let i = msgs.firstIndex(where: { $0.id == id }) else { return [] }
        var start = i, end = i
        while start > 0, msgs[start - 1].role != .user { start -= 1 }
        while end + 1 < msgs.count, msgs[end + 1].role != .user { end += 1 }
        return Self.unique(msgs[start...end].flatMap { $0.files ?? [] })
    }

    private func startClip(_ source: NoteClip.Source) { clipping = NoteClip(source: source) }

    private func allFiles() -> [OutputFile] {
        Self.unique((conversation?.messages ?? []).filter { $0.role != .user }.flatMap { $0.files ?? [] })
    }

    private static func unique(_ files: [OutputFile]) -> [OutputFile] {
        var seen = Set<UUID>()
        return files.filter { seen.insert($0.id).inserted }
    }

    private func conversationMarkdown() -> String {
        (conversation?.messages ?? [])
            .filter { ($0.role == .user || $0.role == .assistant) && !$0.isNote && !$0.text.isEmpty }
            .map { "## \($0.role == .user ? "我" : "助理")\n\n\($0.text)" }
            .joined(separator: "\n\n")
    }

    private func export(_ text: String, _ format: ExportFormat) {
        let title = conversation?.title ?? "导出"
        do {
            let data = try Exporter.make(format, title: title, content: text)
            previewURL = try ExportStore.save(data, filename: "\(title).\(format.rawValue)").url
        } catch {
            errorText = "导出失败：\(error.localizedDescription)"
        }
    }

    private func loadPhotos() {
        let items = photoItems
        guard !items.isEmpty else { return }
        photoItems = []
        Task {
            for item in items {
                do {
                    guard let data = try await item.loadTransferable(type: Data.self) else { continue }
                    processing += 1
                    defer { processing -= 1 }
                    pending.append(try await AttachmentStore.importImage(data, parse: !cloud.isActive))
                } catch {
                    errorText = "图片读取失败：\(error.localizedDescription)"
                }
            }
        }
    }

    private func importFiles(_ result: Result<[URL], Error>) {
        switch result {
        case .success(let urls):
            processing += urls.count
            Task {
                for url in urls {
                    do { pending.append(try await AttachmentStore.importFile(url, parse: !cloud.isActive)) }
                    catch { errorText = error.localizedDescription }
                    processing -= 1
                }
            }
        case .failure(let error):
            errorText = error.localizedDescription
        }
    }
}

/// 圆形图标按钮的外观
struct CircleIcon: View {
    enum Style { case prominent, ink, quiet, disabled }
    let systemName: String
    var style: Style = .quiet

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(foreground)
            .frame(width: 36, height: 36)
            .background(background, in: Circle())
            .overlay {
                if style == .quiet { Circle().strokeBorder(Theme.hairline, lineWidth: 0.5) }
            }
            .contentShape(Circle())
    }

    private var foreground: Color {
        switch style {
        case .prominent: return .white
        case .ink: return Color(.systemBackground)
        case .quiet: return Theme.ink
        case .disabled: return Theme.tertiaryInk
        }
    }

    private var background: Color {
        switch style {
        case .prominent: return .accentColor
        case .ink: return Theme.ink
        case .quiet, .disabled: return Theme.composer
        }
    }
}

/// 任务进行中的状态：一行小字，前面一个呼吸的圆点
private struct WorkingIndicator: View {
    let text: String
    @State private var pulse = false

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(Color.accentColor)
                .frame(width: 7, height: 7)
                .opacity(pulse ? 0.25 : 0.9)
                .animation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true), value: pulse)
            Text(text)
                .appFont(.footnote)
                .foregroundStyle(Theme.secondaryInk)
                .contentTransition(.opacity)
        }
        .onAppear { pulse = true }
        .accessibilityElement(children: .combine)
    }
}

/// 附件缩略图：图片显示预览，其他文件显示图标和文件名
struct AttachmentThumb: View {
    let attachment: Attachment
    var size: CGFloat = 120

    var body: some View {
        Group {
            if attachment.kind == .image, let img = UIImage(contentsOfFile: AttachmentStore.url(attachment).path) {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipped()
                    .accessibilityLabel(attachment.filename)
            } else {
                VStack(spacing: 4) {
                    Image(systemName: icon)
                        .font(.system(size: size > 80 ? 24 : 17, weight: .light))
                        .foregroundStyle(Theme.secondaryInk)
                    Text(attachment.filename)
                        .appFont(.caption2)
                        .foregroundStyle(Theme.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                    if size > 80, let s = attachment.summary {
                        Text(s).appFont(.caption2).foregroundStyle(Theme.tertiaryInk).lineLimit(2)
                    }
                }
                .padding(6)
                .frame(width: size, height: size)
                .background(Theme.card)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
    }

    private var icon: String {
        switch attachment.fileExtension {
        case "docx": return "doc.text"
        case "xlsx": return "tablecells"
        case "pptx": return "rectangle.on.rectangle"
        case "pdf": return "doc.richtext"
        default: return "doc.plaintext"
        }
    }
}

// MARK: - 单条消息

struct NoteDraft: Identifiable {
    let id = UUID()
    let text: String
    /// 这次要一起存进笔记附件的生成文件
    var files: [OutputFile] = []
}

struct TranslateText: Identifiable {
    let id = UUID()
    let text: String
}

struct MessageRow: View {
    let message: ChatMessage
    /// 插话提示，例如「已排队，下一步会看到」
    var hint: String? = nil
    var onTranslate: (String) -> Void = { _ in }
    var onExport: (String, ExportFormat) -> Void = { _, _ in }
    var onPreview: (URL) -> Void = { _ in }
    var onSpeak: (String) -> Void = { _ in }
    /// 存为笔记：这条 / 整段对话
    var onSaveNote: (String?) -> Void = { _ in }

    var body: some View {
        switch message.role {
        case .user: userMessage
        case .assistant:
            if message.isNote { note } else { assistantMessage }
        case .tool: toolMessage
        }
    }

    // 用户：右侧暖灰气泡，无衬线
    private var userMessage: some View {
        VStack(alignment: .trailing, spacing: 6) {
            if message.origin == "scheduled" {
                Label("定时任务", systemImage: "alarm")
                    .appFont(.caption, weight: .medium)
                    .foregroundStyle(Theme.tertiaryInk)
            }
            if let e = EffortChoice.label(for: message.effort) {
                Text(e)
                    .appFont(.caption, weight: .medium)
                    .foregroundStyle(Theme.tertiaryInk)
            }
            if let atts = message.attachments, !atts.isEmpty {
                HStack(spacing: 6) {
                    Spacer(minLength: 48)
                    ForEach(atts) { AttachmentThumb(attachment: $0, size: atts.count == 1 ? 168 : 92) }
                }
            }
            if !message.text.isEmpty {
                HStack {
                    Spacer(minLength: 48)
                    Text(message.text)
                        .appFont(.body)
                        .foregroundStyle(Theme.ink)
                        .lineSpacing(3)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(Theme.userBubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .textSelection(.enabled)
                        .contextMenu {
                            Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text }
                            Button("翻译", systemImage: "character.bubble") { onTranslate(message.text) }
                            Button("朗读", systemImage: "speaker.wave.2") { onSpeak(message.text) }
                        }
                }
            }
            if let hint {
                Label(hint, systemImage: "clock")
                    .appFont(.caption2)
                    .foregroundStyle(Theme.tertiaryInk)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    // 助理：不加气泡，正文直接排版（默认衬线）
    private var assistantMessage: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let r = message.reasoning, !r.isEmpty {
                ReasoningView(text: r)
            }
            if !message.text.isEmpty {
                MarkdownView(message.text)
                    .contextMenu {
                        Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text }
                        Button("翻译", systemImage: "character.bubble") { onTranslate(message.text) }
                        Button("朗读", systemImage: "speaker.wave.2") { onSpeak(message.text) }
                        Menu("存为笔记", systemImage: "note.text.badge.plus") {
                            Button("这条回答", systemImage: "text.quote") { onSaveNote(message.text) }
                            Button("整段对话", systemImage: "bubble.left.and.bubble.right") { onSaveNote(nil) }
                        }
                        ShareLink(item: message.text) { Label("分享文字", systemImage: "square.and.arrow.up") }
                        Menu("导出为文件", systemImage: "arrow.down.doc") {
                            ForEach([ExportFormat.docx, .pdf, .pptx, .xlsx, .md]) { f in
                                Button(f.label, systemImage: f.icon) { onExport(message.text, f) }
                            }
                        }
                    }
            }
            if !message.toolCalls.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(message.toolCalls) { ToolCallLine(call: $0) }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // 系统提示（例如「已达到最大步数」「记忆待确认」）
    private var note: some View {
        Label {
            Text(message.text).appFont(.footnote).foregroundStyle(Theme.secondaryInk)
        } icon: {
            Image(systemName: "info.circle").font(.system(size: 13)).foregroundStyle(Theme.tertiaryInk)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var toolMessage: some View {
        VStack(alignment: .leading, spacing: 8) {
            ToolResultView(message: message)
            ForEach(message.files ?? []) { f in
                FileCard(file: f) { onPreview(f.url) }
            }
        }
    }
}

/// 思考过程：默认收起，展开后是一段较小的次要文字
private struct ReasoningView: View {
    let text: String
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) { expanded.toggle() }
            } label: {
                HStack(spacing: 4) {
                    Text("思考过程").appFont(.footnote, weight: .medium)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .foregroundStyle(Theme.tertiaryInk)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                HStack(alignment: .top, spacing: 10) {
                    Rectangle().fill(Theme.hairline).frame(width: 2)
                    Text(text)
                        .appFont(.footnote)
                        .foregroundStyle(Theme.secondaryInk)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// 助理发起的一次工具调用：图标 + 动作 + 对象，一行小字
private struct ToolCallLine: View {
    let call: ToolCall

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: ToolPresentation.icon(call.name))
                .font(.system(size: 11, weight: .medium))
                .frame(width: 14)
            Text(ToolPresentation.title(call.name)).appFont(.footnote, weight: .medium)
            if let s = ToolPresentation.subject(call.arguments) {
                Text(s).appFont(.footnote).foregroundStyle(Theme.tertiaryInk).lineLimit(1)
            }
        }
        .foregroundStyle(Theme.secondaryInk)
        .accessibilityElement(children: .combine)
    }
}

/// 工具结果：默认收起；出错时才显示提示色
private struct ToolResultView: View {
    let message: ChatMessage
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: message.isError ? "exclamationmark.circle" : "checkmark")
                        .font(.system(size: 10, weight: .semibold))
                        .frame(width: 14)
                    Text(message.isError ? "\(ToolPresentation.title(message.toolName ?? "工具"))没有成功" : "查看结果")
                        .appFont(.caption)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 8, weight: .semibold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .foregroundStyle(message.isError ? Color.red.opacity(0.8) : Theme.tertiaryInk)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                ScrollView {
                    Text(Self.linkified(message.text))
                        .font(Font(Typography.uiFont(.mono, size: 12) as CTFont))
                        .foregroundStyle(Theme.secondaryInk)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                }
                .frame(maxHeight: 260)
                .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
        }
        .padding(.leading, 0)
    }

    private static let linkPattern = try? NSRegularExpression(
        pattern: #"\[((?:\\.|[^\]\\\n])+)\]\((https?://[^\s)]+)\)|(https?://[^\s<>"'）】」]+[^\s<>"'）】」.,;:!?，。；：！？])"#)

    /// 工具输出里的 [标题](URL) 和裸网址变成可点的链接，其余保持原样
    static func linkified(_ text: String) -> AttributedString {
        guard let re = linkPattern else { return AttributedString(text) }
        let ns = text as NSString
        var out = AttributedString()
        var last = 0
        for m in re.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            if m.range.location > last {
                out += AttributedString(ns.substring(with: NSRange(location: last, length: m.range.location - last)))
            }
            let isMarkdown = m.range(at: 2).location != NSNotFound
            let href = ns.substring(with: m.range(at: isMarkdown ? 2 : 3))
            var label = isMarkdown
                ? ns.substring(with: m.range(at: 1)).replacingOccurrences(of: #"\\(.)"#, with: "$1", options: .regularExpression)
                : href
            if label.isEmpty { label = href }
            var piece = AttributedString(label)
            if let url = URL(string: href) {
                piece.link = url
                piece.underlineStyle = .single
            }
            out += piece
            last = m.range.location + m.range.length
        }
        if last < ns.length { out += AttributedString(ns.substring(from: last)) }
        return out
    }
}

/// 生成的图片在对话里直接显示：PNG、JPEG 等用 UIImage；SVG 用不执行脚本的 WKWebView 渲染
struct FileImagePreview: View {
    let file: OutputFile
    let ready: Bool
    let onTap: () -> Void

    static let raster: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "heic"]
    static func supports(_ ext: String) -> Bool { ext == "svg" || raster.contains(ext) }

    var body: some View {
        Group {
            if !ready {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Theme.codeBackground)
                    .frame(height: 160)
                    .overlay(ProgressView())
            } else if file.fileExtension == "svg" {
                SVGView(url: file.url)
                    .frame(height: 260)
                    .background(Color.white)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
                    .overlay { Color.clear.contentShape(Rectangle()).onTapGesture(perform: onTap) }
            } else if let image = UIImage(contentsOfFile: file.url.path) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxHeight: 320)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .onTapGesture(perform: onTap)
            }
        }
        .frame(maxWidth: 420, alignment: .leading)
        .accessibilityLabel(file.filename)
        .accessibilityAddTraits(.isImage)
    }
}

/// 只读的 SVG 预览：关闭 JavaScript、不响应手势（点按交给外层打开大图）
private struct SVGView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = false
        let web = WKWebView(frame: .zero, configuration: cfg)
        web.isOpaque = false
        web.backgroundColor = .white
        web.scrollView.isScrollEnabled = false
        web.isUserInteractionEnabled = false
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        guard context.coordinator.loaded != url, let data = try? Data(contentsOf: url) else { return }
        context.coordinator.loaded = url
        let html = """
        <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>html,body{margin:0;height:100%;background:#fff}body{display:flex;align-items:center;justify-content:center}
        img{max-width:100%;max-height:100%;object-fit:contain}</style>
        <img src="data:image/svg+xml;base64,\(data.base64EncodedString())">
        """
        web.loadHTMLString(html, baseURL: nil)
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    final class Coordinator { var loaded: URL? }
}

/// 生成的文件：点开预览，右边可以直接分享。
/// 云端生成的文件（有 remoteKey）第一次点开时先下载到「导出/云端」
struct FileCard: View {
    let file: OutputFile
    let open: () -> Void
    @Environment(CloudSession.self) private var cloud
    @State private var downloading = false
    @State private var downloaded = false
    @State private var downloadError: String?

    private var exists: Bool { downloaded || FileManager.default.fileExists(atPath: file.url.path) }
    private var isRemote: Bool { file.remoteKey != nil }
    private var format: ExportFormat? { ExportFormat(rawValue: file.fileExtension) }

    private var subtitle: String {
        let size = ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file)
        if exists { return "\(format?.label ?? file.fileExtension.uppercased()) · \(size)" }
        guard isRemote else { return "文件已被删除" }
        if downloading { return "正在下载…" }
        return downloadError ?? "云端文件 · \(size) · 轻点下载"
    }

    private func tap() {
        if exists { open(); return }
        guard isRemote, !downloading else { return }
        downloading = true
        downloadError = nil
        Task {
            do {
                _ = try await cloud.download(file)
                downloaded = true
                downloading = false
                open()
            } catch {
                downloading = false
                downloadError = "下载失败：\(error.localizedDescription)"
            }
        }
    }

    private var isImage: Bool { FileImagePreview.supports(file.fileExtension) }
    private var isHTML: Bool { WebPreview.isHTMLFile(file.filename) && file.size <= 5_000_000 }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if isImage {
                FileImagePreview(file: file, ready: exists, onTap: tap)
                    .task {
                        // 图片（SVG、PNG 等）自动下载，直接显示在对话里
                        if !exists && isRemote && !downloading && file.size <= 8_000_000 { await autoDownload() }
                    }
            } else if isHTML {
                // 生成的网页直接显示（可以全屏）
                Group {
                    if exists, let page = WebPreview.page(forFile: file.url) {
                        WebPreviewCard(html: page, title: file.filename)
                    } else {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(Theme.codeBackground)
                            .frame(height: 160)
                            .overlay(ProgressView())
                    }
                }
                .frame(maxWidth: 560, alignment: .leading)
                .task { if !exists && isRemote && !downloading { await autoDownload() } }
            }
            card
        }
    }

    private func autoDownload() async {
        downloading = true
        defer { downloading = false }
        do {
            _ = try await cloud.download(file)
            downloaded = true
        } catch {
            downloadError = "下载失败：\(error.localizedDescription)"
        }
    }

    private var card: some View {
        HStack(spacing: 12) {
            Button(action: tap) {
                HStack(spacing: 12) {
                    Image(systemName: format?.icon ?? (isImage ? "photo" : "doc"))
                        .font(.system(size: 18, weight: .light))
                        .foregroundStyle(Theme.ink)
                        .frame(width: 40, height: 40)
                        .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(file.filename)
                            .appFont(.subheadline, weight: .medium)
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        Text(subtitle)
                            .appFont(.caption)
                            .foregroundStyle(downloadError == nil ? Theme.tertiaryInk : Color.red)
                            .lineLimit(2)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!exists && !isRemote)
            .accessibilityHint("预览文件")
            if !downloading && (exists || isRemote) {
                ClipToNoteButton(source: .file(file), font: .system(size: 15))
                    .labelStyle(.iconOnly)
                    .accessibilityLabel("把 \(file.filename) 存到笔记")
            }
            if downloading {
                ProgressView().controlSize(.small)
            } else if exists {
                ShareLink(item: file.url) {
                    Image(systemName: "square.and.arrow.up")
                        .font(.system(size: 15))
                        .foregroundStyle(Theme.secondaryInk)
                }
                .accessibilityLabel("分享 \(file.filename)")
            }
        }
        .padding(10)
        .cardBackground()
        .frame(maxWidth: 360, alignment: .leading)
    }
}

// MARK: - 工具确认

struct ApprovalView: View {
    let request: ApprovalRequest
    let answer: (Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("需要你确认")
                        .appFont(.caption, weight: .medium)
                        .foregroundStyle(Theme.tertiaryInk)
                    HStack(spacing: 10) {
                        Image(systemName: ToolPresentation.icon(request.toolName))
                            .font(.system(size: 17, weight: .regular))
                            .foregroundStyle(Theme.ink)
                            .frame(width: 36, height: 36)
                            .cardBackground(radius: 9)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(ToolPresentation.title(request.toolName))
                                .appFont(.title3, .serif, weight: .semibold)
                                .foregroundStyle(Theme.ink)
                            if ToolPresentation.title(request.toolName) != request.toolName {
                                Text(request.toolName)
                                    .font(Font(Typography.uiFont(.mono, size: 11.5) as CTFont))
                                    .foregroundStyle(Theme.tertiaryInk)
                            }
                        }
                    }
                    Text(request.detail)
                        .font(Font(Typography.uiFont(.mono, size: 13) as CTFont))
                        .foregroundStyle(Theme.ink)
                        .lineSpacing(3)
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
                        .textSelection(.enabled)
                }
                .padding(20)
            }
            HStack(spacing: 10) {
                Button { answer(false) } label: {
                    Text("拒绝").appFont(.body, weight: .medium).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.bordered)
                .tint(Theme.ink)
                Button { answer(true) } label: {
                    Text("允许").appFont(.body, weight: .semibold).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
            }
            .controlSize(.large)
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
        }
        .interactiveDismissDisabled()
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
