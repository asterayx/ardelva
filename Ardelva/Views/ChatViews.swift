import SwiftUI
import WebKit
import PhotosUI
import UniformTypeIdentifiers
import ImageIO
import QuickLook

// MARK: - 聊天页

/// 别的页面借用聊天页时的设置（随心聊记进今日手帐、笔记的助理）：标题、空白时的欢迎语、输入框上方的附加控件，发送由宿主处理
struct ChatHost {
    var title: String
    var welcomeTitle = String(localized: "有什么可以帮你？")
    var welcomeText: String
    var placeholder: String
    /// 输入框上方（笔记助理放选中的文字、附件、结果去向）
    var accessory: AnyView?
    /// 自己的空白页（笔记助理：页面类型和快捷指令）；没有就用标题 + 说明
    var welcome: AnyView? = nil
    var onSend: (_ text: String, _ attachments: [Attachment], _ effort: String?, _ executionMode: String?) -> Void
    /// 嵌在别的页面里（Mac / iPad 笔记右侧的助理栏）：不设导航标题和工具栏，免得占了那个页面的
    var embedded = false
    /// 发送按钮换成带字的按钮（如手帐挑素材时的「开始」），输入框空着也能点
    var sendLabel: String? = nil
    var beforeSend: ((String) -> Bool)? = nil
    /// 「链接分享」由外面的页面放进「更多」菜单（手机上标题栏放不下那么多按钮）
    var shareInMenu = false
}

/// 一轮对话只显示一个过程入口，正文、文件、表格和暂停提示仍留在原位。
private struct ChatRows {
    struct Row: Identifiable {
        let message: ChatMessage
        var id: UUID { message.id }
        var steps: [ChatMessage] = []
        let showMessage: Bool
    }
    var rows: [Row] = []
    var currentProcess: UUID?
    /// 已经在写正文了（最后一条是有文字、没有工具调用的回复）：这时不再显示「思考中」
    var answering = false

    init(_ messages: [ChatMessage]) {
        var index: Int?
        for m in messages {
            if m.role == .user { index = nil }
            let step = !m.isNote && (m.role == .tool || (m.role == .assistant &&
                (m.reasoning?.isEmpty == false || !m.toolCalls.isEmpty)))
            let visible = m.role == .user || m.isNote || m.files?.isEmpty == false || m.createdTable != nil ||
                (m.role == .assistant && (!m.text.isEmpty || m.isError))
            if step && index == nil {
                index = rows.count
                rows.append(Row(message: m, showMessage: visible))
            } else if visible {
                rows.append(Row(message: m, showMessage: true))
            }
            if step, let index { rows[index].steps.append(m) }
        }
        if let index { currentProcess = rows[index].id }
        if let last = messages.last, last.role == .assistant, !last.isNote, (!last.text.isEmpty || last.files?.isEmpty == false), last.toolCalls.isEmpty { answering = true }
    }
}


/// 各对话没发出去的输入（文字、已选附件）。页面切走时视图会销毁，回来时从这里放回去；只在内存里，退出 App 就清掉
@MainActor
final class ChatDrafts {
    static let shared = ChatDrafts()
    var text: [UUID: String] = [:]
    var attachments: [UUID: [Attachment]] = [:]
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
    @State private var showingPacks = false
    @State private var input = ""
    /// 思考强度选择，记在本机，下次沿用
    @AppStorage("effortChoice") private var effortRaw = EffortChoice.auto.rawValue
    /// 执行模式选择（默认 / 只读规划 / 写前确认），记在本机，下次沿用
    @AppStorage("executionModeChoice") private var executionModeRaw = ExecutionModeChoice.default.rawValue
    @State private var pending: [Attachment] = []
    @State private var showLinks = false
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
    /// 正在看的 .md 文件（按排版显示，不用系统预览的纯文本）
    @State private var markdownFile: MarkdownFile?
    @State private var speech = SpeechInput()
    /// 实时语音对话（全屏）
    @State private var showVoice = false
    @FocusState private var fieldFocused: Bool
    #if targetEnvironment(macCatalyst)
    /// Mac 的输入框是自己的 UITextView（ChatInputField），焦点单独记
    @State private var macFieldFocused = false
    #endif
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.phoneBarOverlap) private var barOverlap

    private var conversation: Conversation? { store.liveConversation(conversationID) }
    private var isRunningHere: Bool { runner.isBusy(in: conversationID) }
    /// 这一轮从什么时候开始等的：最后一条用户消息发出的时间（流式中的回复每次都是新拼出来的，时间不能用）
    private var waitingSince: Date? { conversation?.messages.last { $0.role == .user && !$0.isNote }?.createdAt }
    /// 云端模式任务进行中：发送的消息作为插话排队
    private var willQueue: Bool { runner.willQueue(in: conversationID) }
    private var hasDraft: Bool {
        !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pending.isEmpty
    }
    private var canSend: Bool {
        !speech.busy && runner.canSend(in: conversationID) && processing == 0 && (hasDraft || host?.sendLabel != nil)
    }
    @State private var history = ChatHistory()
    @State private var viewport: ChatViewport?
    @State private var restoreTop: UUID?

    var body: some View {
        VStack(spacing: 0) {
            transcript
            composer
        }
        .background(Theme.canvas)
        .chatChrome(embedded: host?.embedded == true, title: host?.title ?? conversation?.title ?? String(localized: "对话")) {
            if cloud.api != nil, conversation != nil, host?.shareInMenu != true {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("链接分享", systemImage: "square.and.arrow.up") { showLinks = true }
                }
            }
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
        }
        .sheet(isPresented: $showLinks) {
            ShareLinksSheet(kind: "chat", source: conversationID.uuidString)
        }
        .sheet(item: $translating) { TranslateSheet(text: $0.text) }
        .sheet(item: $savingNote) { d in
            SaveToNoteSheet(text: d.text, files: d.files, conversationTitle: conversation?.title ?? String(localized: "对话"), conversationID: conversationID)
        }
        .sheet(item: $clipping) { c in
            SaveToNoteSheet(text: c.previewText, clip: c, conversationTitle: conversation?.title ?? String(localized: "对话"), conversationID: conversationID)
        }
        .quickLookPreview($previewURL)
        .sheet(item: $markdownFile) { MarkdownFileScreen(file: $0, files: allFiles()).environment(cloud) }
        .sheet(item: approvalBinding) { req in
            ApprovalView(request: req, otherConversation: otherConversationTitle(req)) { ok in runner.answerApproval(ok, id: req.id) }
        }
        .sheet(item: questionBinding) { req in
            QuestionSheetView(request: req, otherConversation: otherConversationTitle(req)) { ans in runner.answerQuestion(ans, id: req.id) }
        }
        // 语音对话全屏显示；它打开时确认框由语音对话页自己弹出（见 VoiceModeView），这里不再弹
        .fullScreenCover(isPresented: $showVoice) {
            // Mac（Catalyst）上全屏页拿不到上层的环境对象（打开就崩溃），显式传进去
            VoiceModeView(conversationID: conversationID)
                .environment(store)
                .environment(runner)
                .environment(memory)
                .environment(cloud)
                .environment(tts)
                .environment(notes)
        }
        .photosPicker(isPresented: $showPhotoPicker, selection: $photoItems, maxSelectionCount: 12, matching: .images)
        .onChange(of: photoItems) { loadPhotos() }
        .fileImporter(isPresented: $showFileImporter,
                      allowedContentTypes: [.pdf, .image, .text, .json, .commaSeparatedText, .sourceCode,
                                           .spreadsheet, .presentation] + AttachmentStore.officeTypes,
                      allowsMultipleSelection: true) { result in
            importFiles(result)
        }
        // 把文件拖到对话上：加成附件
        .fileDrop(String(localized: "松开后添加到对话")) { importFiles(.success($0)) }
        .onAppear {
            store.visibleConversationID = conversationID
            // 切到别的页面再回来，这一页会重建：把没发出去的文字和附件放回来
            if input.isEmpty, let text = ChatDrafts.shared.text[conversationID] { input = text }
            if pending.isEmpty, let files = ChatDrafts.shared.attachments[conversationID] { pending = files }
            focusNewConversation()
        }
        .onChange(of: conversationID) {
            speech.cancel()
            viewport = nil
            history.latest()
            focusNewConversation()
        }
        .onChange(of: input) { ChatDrafts.shared.text[conversationID] = input.isEmpty ? nil : input }
        .onDisappear {
            ChatDrafts.shared.attachments[conversationID] = pending.isEmpty ? nil : pending
            speech.cancel()
            if store.visibleConversationID == conversationID { store.visibleConversationID = nil }
        }
        // 云端模式：打开时从服务端加载完整消息
        .task(id: conversationID) { await cloud.openConversation(conversationID) }
    }

    private var transcript: some View {
        let messages = conversation?.messages ?? []
        let first = history.start(in: messages)
        let chat = ChatRows(Array(messages[first...]))
        let files = allFiles()
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    if let host, messages.isEmpty, !isRunningHere {
                        hostWelcome(host)
                            .frame(minHeight: host.welcome == nil ? max(0, (viewport?.visibleHeight ?? 0) - 64) : nil)
                    }
                    if first > 0 {
                        Button {
                            restoreTop = history.earlier(in: messages)
                        } label: {
                            Label("查看更早的消息", systemImage: "chevron.up")
                                .appFont(.subheadline)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Color.accentColor)
                    }
                    ForEach(chat.rows) { row in
                        if !row.steps.isEmpty {
                            ReasoningView(
                                steps: row.steps,
                                active: isRunningHere && !chat.answering && chat.currentProcess == row.id,
                                status: runner.statusText(in: conversationID),
                                since: waitingSince
                            )
                        }
                        if row.showMessage { messageRow(row.message, files: files).id(row.message.id) }
                    }
                    if !isRunningHere, let last = messages.last, last.isNote, last.noteKind == "max_steps" {
                        Button("继续") { submit(String(localized: "继续"), []) }.buttonStyle(.borderedProminent)
                    }
                    // 模型请求失败（服务器已自动重试过）：原样再跑一次这一轮，不用重新输入
                    if !isRunningHere, let last = messages.last, last.isNote, last.noteKind == "error", cloud.connection == .connected {
                        // 带着文档版本、表格选区、本机内容的提问不能原样重跑（服务器会拒绝）：提示重新发送
                        if messages.last(where: { $0.role == .user && !$0.isNote })?.context?.needsResend == true {
                            Text("请重新发送这条消息").appFont(.footnote).foregroundStyle(.secondary)
                        } else {
                            Button("重试") { cloud.retry(conversationID) }.buttonStyle(.bordered)
                        }
                    }
                    if isRunningHere && chat.currentProcess == nil {
                        WorkingIndicator(text: runner.statusText(in: conversationID), since: waitingSince)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 20)
                .padding(.top, 16)
                .padding(.bottom, 12)
                .environment(\.clipToNote, startClip)
                .onGeometryChange(for: ChatViewport?.self) { geometry in
                    guard let bounds = geometry.bounds(of: .scrollView) else { return nil }
                    return ChatViewport(height: geometry.size.height, visibleHeight: bounds.height, bottom: bounds.maxY)
                } action: { current in
                    guard let current, current.visibleHeight > 0 else { return }
                    let old = viewport
                    viewport = current
                    if restoreTop == nil && history.update(current, from: old, messages: messages) {
                        proxy.scrollTo("bottom", anchor: .bottom)
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .onTapGesture { focusInput(false) }
            .onChange(of: restoreTop) { _, id in
                guard let id else { return }
                proxy.scrollTo(id, anchor: .top)
                restoreTop = nil
            }
            .onChange(of: messages.last?.id, initial: true) { oldId, newId in
                if newId == nil {
                    history.latest()
                } else if oldId != nil, history.shouldScrollToBottom(in: viewport) {
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if !history.following {
                    Button {
                        history.latest()
                        if history.shouldScrollToBottom(in: viewport) {
                            proxy.scrollTo("bottom", anchor: .bottom)
                        }
                    } label: {
                        CircleIcon(systemName: "arrow.down", size: 36)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("回到最新消息")
                    .help("回到最新消息")
                    .padding(8)
                }
            }
        }
    }

    private func messageRow(_ m: ChatMessage, files: [OutputFile]) -> some View {
        MessageRow(message: m,
                   hint: m.role == .user ? cloud.hint(for: m.id) : nil,
                   onTranslate: { translating = TranslateText(text: $0) },
                   onExport: export,
                   onPreview: preview,
                   files: files, onFile: openFile,
                   onSpeak: { tts.speak($0) },
                   onSaveNote: { savingNote = NoteDraft(text: $0 ?? conversationMarkdown(), files: $0 == nil ? allFiles() : turnFiles(of: m.id)) })
    }

    private var approvalBinding: Binding<ApprovalRequest?> {
        let shown = showVoice ? nil : runner.pendingApproval
        return Binding(get: { shown },
                       set: { if $0 == nil, let id = shown?.id { runner.answerApproval(false, id: id) } })
    }

    private var questionBinding: Binding<QuestionRequest?> {
        let shown = showVoice ? nil : runner.pendingQuestion
        return Binding(get: { shown },
                       set: { if $0 == nil, let id = shown?.id { runner.answerQuestion(.skipped, id: id) } })
    }

    /// 确认或提问请求来自别的对话时，弹框上写明是哪个对话（免得以为是这里的操作）
    private func otherConversationTitle(_ req: ApprovalRequest) -> String? {
        otherConversationTitle(for: req.convID)
    }

    private func otherConversationTitle(_ req: QuestionRequest) -> String? {
        otherConversationTitle(for: req.convID)
    }

    private func otherConversationTitle(for convID: UUID?) -> String? {
        guard let c = convID, c != conversationID else { return nil }
        return store.conversations.first { $0.id == c }?.title ?? String(localized: "另一个对话")
    }

    // MARK: 输入区

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let a = host?.accessory { a }
            if !pending.isEmpty || processing > 0 { pendingStrip }
            if !speech.preview.isEmpty {
                Text(speech.preview)
                    .appFont(.body)
                    .foregroundStyle(Theme.secondaryInk)
                    .lineLimit(3)
                    .truncationMode(.head)
                    .padding(.horizontal, 6)
            }
            if let msg = errorText ?? speech.errorMessage {
                Text(msg)
                    .appFont(.caption)
                    .foregroundStyle(Theme.danger)
                    .padding(.horizontal, 6)
            }
            ChatInputLayout(editing: inputFocused) {
                HStack(spacing: 0) {
                    attachMenu
                    if store.currentProvider?.supportsEffort == true { effortMenu }
                    executionModeMenu
                    if host == nil && cloud.api != nil {
                        Button { showingPacks = true } label: {
                            Image(systemName: "books.vertical").frame(width: 36, height: 44)
                        }
                        .accessibilityLabel("知识包")
                        .disabled(isRunningHere)
                        .sheet(isPresented: $showingPacks) {
                            ReadingPackShelf(choose: { prefix, labels in
                                let names = labels.map { NSRegularExpression.escapedPattern(for: $0) }.joined(separator: "|")
                                let rest = input.replacingOccurrences(
                                    of: #"(?i)^\s*(?:@(?:\#(names))(?=[\s:：,@，]|$)[\s:：,，]*)+"#,
                                    with: "", options: .regularExpression)
                                input = (prefix.isEmpty ? "" : prefix + " ") + rest
                            })
                        }
                    }
                }
                inputField
                    .padding(.horizontal, inputFocused ? 10 : 4)
                    .padding(.top, inputFocused ? 10 : 0)
                    .frame(minHeight: inputFocused ? 0 : 44)
                HStack(spacing: 0) {
                    fieldTrailingButton
                    primaryButton
                }
            }
            .padding(.horizontal, 5)
            .padding(.top, inputFocused ? 0 : 3)
            .padding(.bottom, 3)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.xxxl, style: .continuous))
            .shadow(color: Theme.lake.opacity(0.08), radius: 12, y: 4)
            .overlay {
                RoundedRectangle(cornerRadius: Theme.Radius.xxxl, style: .continuous)
                    .strokeBorder(inputFocused ? Theme.action.opacity(0.72) : Theme.hairline, lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }
        .frame(maxWidth: 760)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        // 手机底部的图标栏会盖住页面最下面一截：输入框让出来
        .padding(.bottom, barOverlap)
        .frame(maxWidth: .infinity)
        .background(Theme.canvas)
    }

    /// Mac：回车发送，Shift / Option + 回车换行（ChatInputField，#9）；手机、iPad 回车换行，用发送按钮
    @ViewBuilder private var inputField: some View {
        #if targetEnvironment(macCatalyst)
        ChatInputField(text: $input, placeholder: placeholder, focused: $macFieldFocused,
                       font: Typography.uiFont(.sans, .regular, size: Typography.scaledSize(.body, typeSize)),
                       maxLines: macFieldFocused ? 6 : 1,
                       onReturn: { if canSend { send() } })
        #else
        TextField(placeholder, text: $input, axis: .vertical)
            .appFont(.body)
            .lineLimit(1...(fieldFocused ? 6 : 1))
            .focused($fieldFocused)
        #endif
    }

    /// 输入框有没有焦点。改焦点用 focusInput
    private var inputFocused: Bool {
        #if targetEnvironment(macCatalyst)
        macFieldFocused
        #else
        fieldFocused
        #endif
    }

    /// Mac：新对话（⇧⌘N、侧栏「新对话」）打开后光标直接在输入框里，接着打字就行。
    /// 手机上不自动弹键盘（会挡住开场的快捷按钮）
    private func focusNewConversation() {
        #if targetEnvironment(macCatalyst)
        guard conversation?.messages.isEmpty ?? true else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { focusInput(true) }
        #endif
    }

    private func focusInput(_ on: Bool) {
        #if targetEnvironment(macCatalyst)
        macFieldFocused = on
        #else
        fieldFocused = on
        #endif
    }

    private var attachMenu: some View {
        Menu {
            Button("照片", systemImage: "photo.on.rectangle") { showPhotoPicker = true }
            Button("文件（Word、Excel、PPT、PDF…）", systemImage: "doc") { showFileImporter = true }
            Divider()
            Button("语音对话", systemImage: "waveform") {
                tts.stop()
                showVoice = true
            }
            .disabled(speech.busy || isRunningHere)
        } label: {
            Image(systemName: "plus")
                .iconFont(.lg, weight: .regular)
                .foregroundStyle(Theme.secondaryInk)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .menuOrder(.fixed)
        // Mac 上菜单默认画成带边框和下拉箭头的按钮，这里只要图标
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .accessibilityLabel("添加附件")
        .disabled(isRunningHere && !willQueue)
    }

    /// 记下的档位换成当前模型有的一档（Inkling 没有「均衡」）
    private var effort: EffortChoice {
        (EffortChoice(rawValue: effortRaw) ?? .auto).nearest(in: store.currentProvider?.effortChoices ?? [])
    }
    private var effortOptions: [EffortChoice] { [.auto] + (store.currentProvider?.effortChoices ?? []) }

    /// 输入框里：思考强度（自动 / 快速 / 均衡 / 深度思考，Inkling 是 自动 / 快速 / 深度思考 / 最深思考）。手动选了档位时图标变成强调色
    private var effortMenu: some View {
        Menu {
            Picker("思考强度", selection: Binding(get: { effort.rawValue }, set: { effortRaw = $0 })) {
                ForEach(effortOptions) { c in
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
                .iconFont(.md, weight: .regular)
                .foregroundStyle(effort == .auto ? Theme.secondaryInk : Color.accentColor)
                .frame(width: 32, height: 32)
                .background(effort == .auto ? Color.clear : Color.accentColor.opacity(0.12), in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .menuOrder(.fixed)
        // Mac 上菜单默认画成带边框和下拉箭头的按钮，这里只要图标
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .accessibilityLabel("思考强度：\(effort.label)")
    }

    private var executionMode: ExecutionModeChoice {
        ExecutionModeChoice(rawValue: executionModeRaw) ?? .default
    }

    /// 输入框里：执行模式（默认 / 只读规划 / 写前确认）。非默认时图标变成强调色
    private var executionModeMenu: some View {
        Menu {
            Picker("执行模式", selection: Binding(get: { executionMode.rawValue }, set: { executionModeRaw = $0 })) {
                ForEach(ExecutionModeChoice.allCases) { m in
                    Label {
                        Text(m.label)
                        Text(m.hint)
                    } icon: {
                        Image(systemName: m.symbol)
                    }
                    .tag(m.rawValue)
                }
            }
            .pickerStyle(.inline)
        } label: {
            Image(systemName: executionMode.symbol)
                .iconFont(.md, weight: .regular)
                .foregroundStyle(executionMode == .default ? Theme.secondaryInk : Color.accentColor)
                .frame(width: 32, height: 32)
                .background(executionMode == .default ? Color.clear : Color.accentColor.opacity(0.12), in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .menuOrder(.fixed)
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .accessibilityLabel("执行模式：\(executionMode.label)")
    }

    /// 输入框里右侧：语音输入（听写）
    @ViewBuilder
    private var fieldTrailingButton: some View {
        if speech.busy && !speech.isRecording {
            ProgressView().controlSize(.small).frame(width: 44, height: 44)
        } else {
            Button {
                let speechCfg = store.activeService(.speech)
                speech.toggle(config: speechCfg, hints: memory.speechHints(), fixes: memory.recognitionFixes()) { [draft = $input] text in
                    let before = draft.wrappedValue
                    let space = before.last?.isASCII == true && before.last?.isWhitespace == false && text.first?.isASCII == true
                    draft.wrappedValue = before + (space ? " " : "") + text
                }
            } label: {
                if speech.isRecording {
                    HStack(spacing: 2.5) {
                        ForEach([0.65, 1.0, 0.72], id: \.self) { weight in
                            let h = 5 + CGFloat(speech.level) * 12 * weight
                            Capsule()
                                .fill(Color.accentColor)
                                .frame(width: 2.5, height: max(5, min(17, h)))
                        }
                    }
                    .animation(.easeOut(duration: 0.08), value: speech.level)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                } else {
                    Image(systemName: "mic")
                        .iconFont(.lg, weight: .regular)
                        .foregroundStyle(Theme.secondaryInk)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(speech.isRecording ? LocalizedStringKey("停止语音输入") : LocalizedStringKey("语音输入"))
        }
    }

    /// 主按钮：发送 / 插话 / 停止，挑选手帐素材时显示「开始」。
    /// 语音对话在「+」菜单里
    @ViewBuilder
    private var primaryButton: some View {
        if let label = host?.sendLabel, !isRunningHere {
            Button(action: send) {
                Text(label)
                    .iconFont(.md, weight: .semibold)
                    .foregroundStyle(canSend ? Color.white : Theme.tertiaryInk)
                    .padding(.horizontal, 16)
                    .frame(height: 36)
                    .background(canSend ? Color.accentColor : Theme.hairline, in: Capsule())
                    .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
        } else if !isRunningHere || (hasDraft && willQueue) {
            Button(action: send) {
                CircleIcon(systemName: "arrow.up", style: canSend ? .prominent : .disabled, size: 36)
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel(willQueue ? LocalizedStringKey("插话（助理下一步会看到）") : LocalizedStringKey("发送"))
        } else if isRunningHere {
            Button { runner.stop(conversationID) } label: {
                CircleIcon(systemName: "stop.fill", style: .ink, size: 36)
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("停止")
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
                                    .iconFont(.xxs, weight: .bold)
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
        if speech.isRecording { return String(localized: "正在听…") }
        if speech.busy && !speech.isRecording { return String(localized: "识别中…") }
        if willQueue { return String(localized: "补充说明，助理下一步会看到") }
        return host?.placeholder ?? String(localized: "问点什么，或让 Ardelva 帮你做事")
    }

    private func send() {
        guard !speech.busy else { return }
        let t = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty || !pending.isEmpty || host?.sendLabel != nil else { return }
        guard host?.beforeSend?(t) != false else { return }
        history.latest()
        input = ""
        errorText = nil
        let atts = pending
        pending = []
        // 手机上发出去就收起键盘，把屏幕让给回复（iPad、Mac 屏幕够大，留着方便接着打字）
        if UIDevice.current.userInterfaceIdiom == .phone { focusInput(false) }
        submit(t, atts)
    }

    private func submit(_ t: String, _ atts: [Attachment]) {
        let e = store.currentProvider?.supportsEffort == true ? effort.messageValue : nil
        let mode = executionMode.messageValue
        if let host {
            host.onSend(t, atts, e, mode)
        } else {
            runner.send(t, attachments: atts, effort: e, executionMode: mode, in: conversationID)
        }
    }

    @ViewBuilder
    private func hostWelcome(_ host: ChatHost) -> some View {
        if let w = host.welcome { w } else { defaultWelcome(host) }
    }

    private func defaultWelcome(_ host: ChatHost) -> some View {
        VStack(spacing: 12) {
            Image("StillLake").resizable().scaledToFit()
                .frame(maxWidth: 434, maxHeight: 127)
                .brightness(colorScheme == .dark ? 0.14 : 0)
                .accessibilityHidden(true)
            Text(host.welcomeTitle).appFont(.title, .serif, weight: .semibold).foregroundStyle(Theme.ink)
            Text(host.welcomeText)
                .appFont(.subheadline)
                .foregroundStyle(Theme.secondaryInk)
                .multilineTextAlignment(.center)
            let layout = typeSize >= .xxLarge ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
            layout {
                starter("提炼要点", icon: "text.viewfinder", tone: Theme.lake, prompt: String(localized: "请总结以下材料，列出关键结论和需要确认的问题。"))
                starter("安排今天", icon: "checklist", tone: Theme.leaf, prompt: String(localized: "帮我整理今天的任务，按优先级列出时间安排。"))
                starter("润色文字", icon: "pencil.line", tone: Theme.clay, prompt: String(localized: "请保留原意，把下面这段话改得更简洁自然。"))
            }
            .padding(.top, 10)
            .frame(maxWidth: 480)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 12)
    }

    /// 快捷指令只追加到草稿，保留用户的文字和附件，等待确认发送。
    private func starter(_ title: LocalizedStringKey, icon: String, tone: Color, prompt: String) -> some View {
        Button {
            if !input.isEmpty && !input.hasSuffix("\n") { input += "\n" }
            input += prompt + "\n"
            focusInput(true)
        } label: {
            VStack(spacing: 6) {
                Image(systemName: icon)
                    .iconFont(.lg, weight: .medium).shortcutIcon(tone)
                    .accessibilityHidden(true)
                Text(title)
                    .appFont(.footnote, weight: .medium)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 4)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 72)
            .shortcutTile()
        }
        .buttonStyle(.plain)
        .disabled(speech.busy)
        .accessibilityHint(Text(prompt))
        .help(Text(prompt))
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

    /// 打开一个本机文件：.md 按排版显示，其余用系统预览
    private func preview(_ url: URL) {
        if let file = MarkdownFile(url: url) { markdownFile = file } else { previewURL = url }
    }

    /// 回复里点了指向某个文件的链接：还没下载的先下载
    private func openFile(_ file: OutputFile) {
        if FileManager.default.fileExists(atPath: file.url.path) { preview(file.url); return }
        Task {
            do { preview(try await cloud.download(file)) } catch { errorText = String(localized: "下载失败：\(error.localizedDescription)") }
        }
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
            .map { "## \($0.role == .user ? String(localized: "我") : String(localized: "助理"))\n\n\($0.text)" }
            .joined(separator: "\n\n")
    }

    private func export(_ text: String, _ format: ExportFormat) {
        let title = conversation?.title ?? String(localized: "导出")
        do {
            let data = try Exporter.make(format, title: title, content: text)
            preview(try ExportStore.save(data, filename: "\(title).\(format.rawValue)").url)
        } catch {
            errorText = String(localized: "导出失败：\(error.localizedDescription)")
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
                    pending.append(try await AttachmentStore.importImage(data, parse: false))
                } catch {
                    errorText = String(localized: "图片读取失败：\(error.localizedDescription)")
                }
            }
        }
    }

    private func importFiles(_ result: Result<[URL], Error>) {
        switch result {
        case .success(let urls):
            processing += urls.count
            // Mac（沙盒）上选中的文件要在回调里就开始访问，晚了可能已经没有权限读
            let scoped = urls.map { $0.startAccessingSecurityScopedResource() }
            Task {
                for (url, ok) in zip(urls, scoped) {
                    do { pending.append(try await AttachmentStore.importFile(url, parse: false)) }
                    catch { errorText = String(localized: "「\(url.lastPathComponent)」添加失败：\(error.localizedDescription)") }
                    if ok { url.stopAccessingSecurityScopedResource() }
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
    var size: CGFloat = 36

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: size * 15 / 36, weight: .semibold))
            .foregroundStyle(foreground)
            .frame(width: size, height: size)
            .background(background, in: Circle())
            .overlay {
                if style == .quiet { Circle().strokeBorder(Theme.hairline, lineWidth: 0.5) }
            }
            .contentShape(Circle())
    }

    private var foreground: Color {
        switch style {
        case .prominent: return .white
        case .ink: return Theme.canvas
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
    /// 这一轮从什么时候开始等的：等了一会儿之后在后面显示已经过了多久，让人知道没有卡住
    var since: Date? = nil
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
            if let since {
                TimelineView(.periodic(from: since, by: 1)) { context in
                    let seconds = Int(context.date.timeIntervalSince(since))
                    if seconds >= 5 {
                        Text(seconds < 60 ? String(localized: "\(seconds) 秒") : String(localized: "\(seconds / 60) 分 \(seconds % 60) 秒"))
                            .appFont(.footnote)
                            .monospacedDigit()
                            .foregroundStyle(Theme.secondaryInk.opacity(0.7))
                    }
                }
            }
        }
        .onAppear { pulse = true }
        .accessibilityElement(children: .combine)
    }
}

/// 对话里用户发的附件：点了用系统预览。本机有原文件直接打开；只在云端的（别的设备上传的）先下载
struct AttachmentPreviewButton: View {
    let attachment: Attachment
    var size: CGFloat
    var onPreview: (URL) -> Void
    @Environment(CloudSession.self) private var cloud
    @State private var downloading = false
    @State private var failed = false

    var body: some View {
        Button(action: open) {
            AttachmentThumb(attachment: attachment, size: size)
                .overlay {
                    if downloading { ProgressView().controlSize(.small).accessibilityLabel(String(localized: "正在下载…")) }
                    else if failed { Image(systemName: "exclamationmark.triangle").foregroundStyle(Theme.secondaryInk) }
                }
        }
        .buttonStyle(.plain)
        .disabled(downloading || (!attachment.isLocal && attachment.fileKey == nil))
        .accessibilityLabel(attachment.filename)
    }

    private func open() {
        if attachment.isLocal { onPreview(AttachmentStore.url(attachment)); return }
        downloading = true
        failed = false
        Task {
            do { onPreview(try await cloud.download(attachment)) } catch { failed = true }
            downloading = false
        }
    }
}

/// 附件缩略图：图片显示预览，其他文件显示图标和文件名
struct AttachmentThumb: View {
    let attachment: Attachment
    var size: CGFloat = 120
    @State private var thumb: UIImage?

    var body: some View {
        Group {
            if attachment.kind == .image, let img = thumb {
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
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
        // 在后台按缩略图大小解码：原来每次刷新都在主线程整张解码原图（云端模式存的是原图，几 MB 的照片会卡住、甚至被系统杀掉）
        .task(id: attachment.storedName) {
            // 只在云端的附件本机没有文件（storedName 为空）：不读，显示图标
            guard attachment.kind == .image, attachment.isLocal else { return }
            let url = AttachmentStore.url(attachment)
            let px = size * 2 * UIScreen.main.scale
            thumb = await Task.detached(priority: .userInitiated) {
                ImageThumbnail.make(CGImageSourceCreateWithURL(url as CFURL, nil), maxPixel: px)
            }.value
        }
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

/// 始终用同一个输入框，避免调整布局时丢失焦点、选区和中文输入法的候选词。
private struct ChatInputLayout: Layout {
    let editing: Bool

    // 三个子视图依次是附件等工具、输入框、语音与发送按钮。
    private func frames(_ views: Subviews, width: CGFloat) -> [CGRect] {
        let left = views[0].sizeThatFits(.unspecified)
        let right = views[2].sizeThatFits(.unspecified)
        let fieldWidth = editing ? width : max(0, width - left.width - right.width)
        let field = views[1].sizeThatFits(ProposedViewSize(width: fieldWidth, height: nil))
        let rowHeight = max(left.height, right.height, editing ? 0 : field.height)
        let rowY = editing ? field.height + 2 : 0
        return [
            CGRect(x: 0, y: rowY + (rowHeight - left.height) / 2, width: left.width, height: left.height),
            CGRect(x: editing ? 0 : left.width, y: editing ? 0 : (rowHeight - field.height) / 2,
                   width: fieldWidth, height: field.height),
            CGRect(x: width - right.width, y: rowY + (rowHeight - right.height) / 2, width: right.width, height: right.height)
        ]
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = min(proposal.width ?? 760, 760)
        let rects = frames(subviews, width: width)
        return CGSize(width: width, height: rects.map(\.maxY).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, rect) in zip(subviews, frames(subviews, width: bounds.width)) {
            view.place(at: CGPoint(x: bounds.minX + rect.minX, y: bounds.minY + rect.minY),
                       proposal: ProposedViewSize(rect.size))
        }
    }
}

/// 从右往左对齐、放不下就换行的一排（用户消息里的附件）
struct TrailingFlow: Layout {
    var spacing: CGFloat = 6

    private func rows(_ subviews: Subviews, width: CGFloat) -> [(items: [(Int, CGSize)], width: CGFloat, height: CGFloat)] {
        var rows: [(items: [(Int, CGSize)], width: CGFloat, height: CGFloat)] = []
        for (i, v) in subviews.enumerated() {
            let s = v.sizeThatFits(.unspecified)
            if var last = rows.last, last.width + spacing + s.width <= width {
                last.items.append((i, s))
                last.width += spacing + s.width
                last.height = max(last.height, s.height)
                rows[rows.count - 1] = last
            } else {
                rows.append(([(i, s)], s.width, s.height))
            }
        }
        return rows
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        let r = rows(subviews, width: width)
        let height = r.reduce(0) { $0 + $1.height } + spacing * CGFloat(max(0, r.count - 1))
        return CGSize(width: width.isFinite ? width : (r.map { $0.width }.max() ?? 0), height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(subviews, width: bounds.width) {
            var x = bounds.maxX - row.width
            for (i, s) in row.items {
                subviews[i].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(s))
                x += s.width + spacing
            }
            y += row.height + spacing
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
    /// 对话里的文件，回复里写到文件名时点了能打开
    var files: [OutputFile] = []
    var onFile: (OutputFile) -> Void = { _ in }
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
            let meta = [ExecutionModeChoice.label(for: message.executionMode), EffortChoice.label(for: message.effort)].compactMap { $0 }.joined(separator: " · ")
            if !meta.isEmpty {
                Text(meta)
                    .appFont(.caption, weight: .medium)
                    .foregroundStyle(Theme.tertiaryInk)
            }
            if let atts = message.attachments, !atts.isEmpty {
                // 多个附件放不下一行时换行（靠右）；之前排成一行，照片一多就比屏幕宽，整页跟着变宽、右边被切掉
                TrailingFlow(spacing: 6) {
                    ForEach(atts) { AttachmentPreviewButton(attachment: $0, size: atts.count == 1 ? 168 : 92, onPreview: onPreview) }
                }
                .padding(.leading, 48)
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
                        .background(Theme.userBubble, in: RoundedRectangle(cornerRadius: Theme.Radius.xxxl, style: .continuous))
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
            if !message.text.isEmpty {
                ReplyTextView(text: message.text, files: files, onFile: onFile)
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
            if let messageFiles = message.files, !messageFiles.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(messageFiles) { f in
                        FileCard(file: f) { onPreview(f.url) }
                    }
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
            Image(systemName: "info.circle").iconFont(.sm).foregroundStyle(Theme.tertiaryInk)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @State private var showingTable = false

    private var toolMessage: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let table = message.createdTable, !message.isError {
                Button { showingTable = true } label: {
                    Label(table.name, systemImage: "tablecells")
                }
                .buttonStyle(.bordered)
                .sheet(isPresented: $showingTable) { TablesSheet(start: "/tables/\(table.id)") }
            }
            ForEach(message.files ?? []) { f in
                FileCard(file: f) { onPreview(f.url) }
            }
        }
    }
}

/// 思考过程：默认收起，展开后是一段较小的次要文字
private struct ReasoningView: View {
    let steps: [ChatMessage]
    let active: Bool
    var status: String = ""
    var since: Date? = nil
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) { expanded.toggle() }
            } label: {
                HStack(spacing: 4) {
                    if active {
                        WorkingIndicator(text: status.isEmpty ? String(localized: "思考中…") : status, since: since)
                    } else {
                        Text("思考过程").appFont(.footnote, weight: .medium)
                    }
                    Image(systemName: "chevron.right")
                        .iconFont(.xs, weight: .semibold)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .foregroundStyle(Theme.tertiaryInk)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(steps) { step in
                        if step.role == .tool {
                            ToolResultView(message: step)
                        } else {
                            if let text = step.reasoning, !text.isEmpty {
                                Text(text)
                                    .appFont(.footnote)
                                    .foregroundStyle(Theme.secondaryInk)
                                    .lineSpacing(3)
                                    .textSelection(.enabled)
                            }
                            ForEach(step.toolCalls) { ToolCallLine(call: $0) }
                        }
                    }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Theme.hairline).frame(width: 2) }
            }
        }
    }
}

/// 助理发起的一次工具调用：名称单独一行，搜索词等长内容在下方换行
private struct ToolCallLine: View {
    let call: ToolCall

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: ToolPresentation.icon(call.name))
                .iconFont(.xs, weight: .medium)
                .frame(width: 14)
            VStack(alignment: .leading, spacing: 3) {
                Text(ToolPresentation.title(call.name))
                    .appFont(.footnote, weight: .medium)
                    .lineLimit(1)
                if let s = ToolPresentation.subject(call.arguments) {
                    Text(s).appFont(.footnote).foregroundStyle(Theme.tertiaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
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
                        .iconFont(.xs, weight: .semibold)
                        .frame(width: 14)
                    Text(message.isError ? String(localized: "\(ToolPresentation.title(message.toolName ?? String(localized: "工具")))没有成功") : String(localized: "查看结果"))
                        .appFont(.caption)
                    Image(systemName: "chevron.right")
                        .iconFont(.xxs, weight: .semibold)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .foregroundStyle(message.isError ? Theme.danger.opacity(0.8) : Theme.tertiaryInk)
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
                .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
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
    @State private var thumb: UIImage?
    static func supports(_ ext: String) -> Bool { ext == "svg" || raster.contains(ext) }

    var body: some View {
        Group {
            if !ready {
                RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous)
                    .fill(Theme.codeBackground)
                    .frame(height: 160)
                    .overlay(ProgressView())
            } else if file.fileExtension == "svg" {
                SVGView(url: file.url)
                    .frame(height: 260)
                    .background(Color.white)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
                    .overlay { Color.clear.contentShape(Rectangle()).onTapGesture(perform: onTap) }
            } else if let image = thumb {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxHeight: 320)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                    .onTapGesture(perform: onTap)
            } else {
                RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous)
                    .fill(Theme.codeBackground)
                    .frame(height: 160)
            }
        }
        // 在后台按显示大小解码缩略图：原来每次刷新都在主线程整张解码原图，大照片会把界面卡住
        .task(id: ready) {
            guard ready, thumb == nil, Self.raster.contains(file.fileExtension) else { return }
            let url = file.url
            let px = 840 * UIScreen.main.scale
            thumb = await Task.detached(priority: .userInitiated) {
                ImageThumbnail.make(CGImageSourceCreateWithURL(url as CFURL, nil), maxPixel: px)
            }.value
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
        guard isRemote else { return String(localized: "文件已被删除") }
        if downloading { return String(localized: "正在下载…") }
        return downloadError ?? String(localized: "云端文件 · \(size) · 轻点下载")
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
                downloadError = String(localized: "下载失败：\(error.localizedDescription)")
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
                        RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous)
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
            downloadError = String(localized: "下载失败：\(error.localizedDescription)")
        }
    }

    private var card: some View {
        HStack(spacing: 12) {
            Button(action: tap) {
                HStack(spacing: 12) {
                    Image(systemName: format?.icon ?? (isImage ? "photo" : "doc"))
                        .iconFont(.xl, weight: .light)
                        .foregroundStyle(Theme.ink)
                        .frame(width: 40, height: 40)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(file.filename)
                            .appFont(.subheadline, weight: .medium)
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        Text(subtitle)
                            .appFont(.caption)
                            .foregroundStyle(downloadError == nil ? Theme.tertiaryInk : Theme.danger)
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
                        .iconFont(.md)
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
    /// 请求来自另一个对话时它的标题
    var otherConversation: String? = nil
    let answer: (Bool) -> Void

    init(request: ApprovalRequest, otherConversation: String? = nil, answer: @escaping (Bool) -> Void) {
        self.request = request
        self.otherConversation = otherConversation
        self.answer = answer
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("需要你确认")
                        .appFont(.caption, weight: .medium)
                        .foregroundStyle(Theme.tertiaryInk)
                    if let other = otherConversation {
                        Label("来自对话「\(other)」", systemImage: "bubble.left.and.bubble.right")
                            .appFont(.footnote, weight: .medium)
                            .foregroundStyle(Theme.warn)
                    }
                    HStack(spacing: 10) {
                        Image(systemName: ToolPresentation.icon(request.toolName))
                            .iconFont(.lg, weight: .regular)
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
                        .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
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

/// 助理发起的结构化追问卡片（ask_user_question），与网页版 QuestionCard.tsx 交互一致
struct QuestionSheetView: View {
    let request: QuestionRequest
    var otherConversation: String? = nil
    let answer: (AskUserQuestionAnswer) -> Void

    @State private var selected: [String] = []
    @State private var customText = ""

    private var payload: AskUserQuestionPayload { request.payload }
    private var trimmedCustom: String { customText.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSubmit: Bool { !selected.isEmpty || !trimmedCustom.isEmpty }

    private func toggle(_ option: String) {
        if payload.multiSelect {
            if let idx = selected.firstIndex(of: option) {
                selected.remove(at: idx)
            } else {
                selected.append(option)
            }
        } else {
            selected = selected.first == option ? [] : [option]
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("向你确认")
                        .appFont(.caption, weight: .medium)
                        .foregroundStyle(Theme.tertiaryInk)
                    if let other = otherConversation {
                        Label("来自对话「\(other)」", systemImage: "bubble.left.and.bubble.right")
                            .appFont(.footnote, weight: .medium)
                            .foregroundStyle(Theme.warn)
                    }
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: ToolPresentation.icon(AskUserQuestionPayload.toolName))
                            .iconFont(.lg, weight: .regular)
                            .foregroundStyle(Theme.ink)
                            .frame(width: 36, height: 36)
                            .cardBackground(radius: 9)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(payload.question)
                                .appFont(.title3, .serif, weight: .semibold)
                                .foregroundStyle(Theme.ink)
                                .fixedSize(horizontal: false, vertical: true)
                            Text(payload.multiSelect ? String(localized: "可多选，也可以补充说明") : String(localized: "请选择一项，或补充说明"))
                                .appFont(.footnote)
                                .foregroundStyle(Theme.secondaryInk)
                        }
                    }
                    VStack(spacing: 8) {
                        ForEach(payload.options, id: \.self) { option in
                            let active = selected.contains(option)
                            Button { toggle(option) } label: {
                                HStack(alignment: .center, spacing: 10) {
                                    Image(systemName: payload.multiSelect
                                          ? (active ? "checkmark.square.fill" : "square")
                                          : (active ? "largecircle.fill.circle" : "circle"))
                                        .iconFont(.md, weight: .medium)
                                        .foregroundStyle(active ? Color.accentColor : Theme.tertiaryInk)
                                    Text(option)
                                        .appFont(.body)
                                        .foregroundStyle(Theme.ink)
                                        .multilineTextAlignment(.leading)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .background(
                                    active ? Color.accentColor.opacity(0.08) : Theme.surface,
                                    in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous)
                                        .strokeBorder(active ? Color.accentColor : Theme.hairline, lineWidth: active ? 1 : 0.5)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    if payload.allowCustom {
                        TextField(String(localized: "其他想法或补充（选填）…"), text: $customText, axis: .vertical)
                            .appFont(.body)
                            .lineLimit(1...3)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5))
                            .onChange(of: customText) { _, next in
                                if next.count > 300 { customText = String(next.prefix(300)) }
                            }
                    }
                }
                .padding(20)
            }
            HStack(spacing: 10) {
                Button { answer(.skipped) } label: {
                    Text("跳过").appFont(.body, weight: .medium).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.bordered)
                .tint(Theme.ink)
                Button {
                    answer(.submitted(selected: selected, custom: trimmedCustom))
                } label: {
                    Text("提交").appFont(.body, weight: .semibold).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .disabled(!canSubmit)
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


/// 助理回复：和笔记的阅读模式同一套排版（两端对齐、标点挤压、衬线西文字体、卡片），高度随内容
struct ReplyTextView: View {
    let text: String
    /// 对话里的文件：正文里的链接、图片写的是它们的文件名
    var files: [OutputFile] = []
    var onFile: (OutputFile) -> Void = { _ in }
    @Environment(CloudSession.self) private var cloud: CloudSession?
    /// 正文里引用的图下载好了几张：变了就让网页重新显示
    @State private var loadedImages = 0
    @State private var height: CGFloat = 24
    @State private var web: WebPage?
    /// 显示的文字：回复正在生成时每来一小段就更新一次，最多每 0.25 秒交给网页渲染一次，停下来后再渲染最后一次
    @State private var shown: String?
    @State private var lastShown = Date.distantPast
    @State private var pending: Task<Void, Never>?

    /// 回复里的图表点了「打开表格」
    @State private var table: TableLink?

    private struct WebPage: Identifiable {
        let id = UUID()
        let html: String
        let title: String
    }

    private struct TableLink: Identifiable {
        let path: String
        var id: String { path }
    }

    /// 仅含普通文本/列表/强调/普通链接的回复走原生 MarkdownView，避免每条消息都起一个 WKWebView
    private var needsWebRenderer: Bool {
        let s = shown ?? text
        return !files.isEmpty
            || s.contains("```") || s.contains("~~~")
            || s.contains("[[") || s.contains("![")
            || s.contains("$") || s.contains("\\(") || s.contains("\\[")
            || s.contains("\n|") || s.hasPrefix("|")
            || (s.contains("<") && s.contains(">"))
            || s.contains("/tables") || s.contains("/notes/")
    }

    var body: some View {
        // 含代码块/表格/公式/附件/[[笔记]]/view 图表的回复走 WebEmbed 与网页端保持一致；普通回复直接用原生 MarkdownView
        Group {
            if needsWebRenderer {
                WebMarkdownView(text: shown ?? text, height: $height, files: files, loadedImages: loadedImages, onFile: onFile,
                                onFullscreen: { html, title in web = WebPage(html: html, title: title) },
                                onNav: { href in
                                    if href.hasPrefix("/tables") { table = TableLink(path: href) }
                                    // 回复里的 [[笔记]]：到「知识库」打开那篇
                                    else if href.hasPrefix("/notes/link?"),
                                            let target = URLComponents(string: href)?.queryItems?.first(where: { $0.name == "target" })?.value {
                                        CloudPush.shared.openNoteLink(target)
                                    }
                                })
                    .frame(height: height)
            } else {
                MarkdownView(shown ?? text)
            }
        }
            .fullScreenCover(item: $web) { WebPreviewScreen(html: $0.html, title: $0.title) }
            .sheet(item: $table) { TablesSheet(start: $0.path) }
            .task(id: images.map(\.id)) { await loadImages() }
            .onChange(of: text) { _, new in
                pending?.cancel()
                let wait = 0.25 - Date().timeIntervalSince(lastShown)
                if wait <= 0 {
                    shown = new
                    lastShown = Date()
                    return
                }
                pending = Task { @MainActor in
                    try? await Task.sleep(for: .seconds(wait))
                    guard !Task.isCancelled else { return }
                    shown = new
                    lastShown = Date()
                }
            }
            .onDisappear {
                pending?.cancel()
                // 重新滚入视野时直接显示最新回复，避免一直停在取消前的片段。
                shown = nil
                lastShown = .distantPast
            }
    }

    /// 正文里用 ![说明](图1.svg) 引用的图
    private var images: [OutputFile] {
        guard !files.isEmpty, text.contains("![") else { return [] }
        let plain = text.removingPercentEncoding ?? text
        return files.filter { $0.remoteKey != nil && FileImagePreview.supports($0.fileExtension) && plain.contains($0.filename) }
    }

    /// 还没在这台设备上的图先下载
    private func loadImages() async {
        guard let cloud else { return }
        for f in images where !FileManager.default.fileExists(atPath: f.url.path) {
            guard !Task.isCancelled else { return }
            if (try? await cloud.download(f)) != nil { loadedImages += 1 }
        }
    }
}

/// 一个 .md 文件（以前生成的「译文.md.txt」也算）。读不出 UTF-8 文字时为 nil，交给系统预览
struct MarkdownFile: Identifiable {
    let url: URL
    let text: String
    var id: URL { url }

    init?(url: URL) {
        let name = url.lastPathComponent.lowercased()
        guard [".md", ".markdown", ".md.txt"].contains(where: { name.hasSuffix($0) }),
              let text = try? String(contentsOf: url, encoding: .utf8) else { return nil }
        self.url = url
        self.text = text
    }
}

/// .md 文件的阅读页：和回复同一套排版，里面引用的图显示在原位
struct MarkdownFileScreen: View {
    let files: [OutputFile]
    @State private var file: MarkdownFile
    @State private var previewURL: URL?
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss

    init(file: MarkdownFile, files: [OutputFile]) {
        self.files = files
        _file = State(initialValue: file)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                ReplyTextView(text: file.text, files: files, onFile: open)
                    .id(file.id)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 16)
                    .frame(maxWidth: 820)
                    .frame(maxWidth: .infinity)
            }
            .background(Theme.canvas)
            .navigationTitle(file.url.lastPathComponent)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { ShareLink(item: file.url) }
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
            }
            .quickLookPreview($previewURL)
        }
    }

    private func open(_ f: OutputFile) {
        Task {
            if !FileManager.default.fileExists(atPath: f.url.path) {
                guard (try? await cloud.download(f)) != nil else { return }
            }
            if let md = MarkdownFile(url: f.url) { file = md } else { previewURL = f.url }
        }
    }
}

extension View {
    /// 对话页的导航标题和工具栏；嵌在别的页面里时都不设
    @ViewBuilder
    func chatChrome<T: ToolbarContent>(embedded: Bool, title: String, @ToolbarContentBuilder toolbar: () -> T) -> some View {
        if embedded {
            self
        } else {
            self.navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(content: toolbar)
        }
    }
}
