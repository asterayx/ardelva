import SwiftUI
import QuickLook

// 翻译页：原文可以输入、粘贴或者听写（不再上传文档：文档解析出来的文字格式不对，翻出来也乱），
// 译文可以复制、分享、导出、清空。和网页的翻译页（server/web/ui/Translate.tsx）同样的几项。

/// 翻译状态：流式显示译文，支持中途停止
@MainActor
@Observable
final class TranslateJob {
    var output = ""
    var running = false
    var progress: (done: Int, total: Int)?
    var error: String?
    private var task: Task<Void, Never>?

    func start(_ text: String, target: TranslateLanguage, provider: Provider?, document: Bool) {
        let input = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !input.isEmpty else { return }
        stop()
        output = ""
        error = nil
        progress = nil
        running = true
        let providerID = provider?.id
        task = Task {
            do {
                let onDelta: (String) async -> Void = { t in await MainActor.run { self.output += t } }
                if document || input.count > Translator.chunkChars {
                    output = try await Translator.translateDocument(input, target: target, providerID: providerID,
                        progress: { d, t in await MainActor.run { self.progress = (d, t) } }, onDelta: onDelta)
                } else {
                    output = try await Translator.translate(input, target: target, providerID: providerID,
                                                            onDelta: onDelta)
                }
            } catch is CancellationError {
            } catch {
                if !Task.isCancelled { self.error = error.localizedDescription }
            }
            running = false
            progress = nil
        }
    }

    func stop() {
        task?.cancel()
        task = nil
        running = false
    }
}

struct TranslateView: View {
    @Environment(AppStore.self) private var store
    @Environment(MemoryManager.self) private var memory
    @State private var input = ""
    @State private var job = TranslateJob()
    @State private var speech = SpeechInput()
    /// 听写开始时原文里已有的文字（听写的结果接在后面）
    @State private var speechPrefix = ""
    @State private var previewURL: URL?
    @State private var exportError: String?
    @FocusState private var inputFocused: Bool

    private var target: TranslateLanguage { TranslateLanguage.find(store.settings.translateTarget) }

    var body: some View {
        @Bindable var store = store
        Form {
            Section {
                Picker("译成", selection: Binding(get: { store.settings.translateTarget ?? "auto" },
                                                set: { store.settings.translateTarget = $0; store.save() })) {
                    ForEach(TranslateLanguage.all) { Text(LocalizedStringKey($0.name)).tag($0.code) }
                }
                Picker("模型", selection: Binding(get: { store.settings.translateProviderID },
                                                set: { store.settings.translateProviderID = $0; store.save() })) {
                    Text("跟随当前服务商").tag(UUID?.none)
                    ForEach(store.providers) { Text($0.name).tag(Optional($0.id)) }
                }
            }

            Section {
                TextEditor(text: $input)
                    .frame(minHeight: 120)
                    .focused($inputFocused)
                    .overlay(alignment: .topLeading) {
                        if input.isEmpty {
                            Text("输入、粘贴或听写要翻译的文字").foregroundStyle(.tertiary).padding(.top, 8).padding(.leading, 5)
                                .allowsHitTesting(false)
                        }
                    }
                HStack(spacing: 18) {
                    Button("粘贴", systemImage: "doc.on.clipboard") {
                        if let s = UIPasteboard.general.string { input = input.isEmpty ? s : input + "\n" + s }
                    }
                    dictateButton
                    Spacer()
                    if !input.isEmpty {
                        Button("清空原文", systemImage: "xmark.circle") {
                            if speech.isRecording { speech.stop() }
                            input = ""
                            speech.transcript = ""
                        }
                        .labelStyle(.iconOnly)
                        .foregroundStyle(.secondary)
                    }
                }
                .buttonStyle(.borderless)
                if speech.isRecording || speech.isTranscribing || speech.errorMessage != nil {
                    Text(speech.errorMessage ?? (speech.isRecording ? String(localized: "正在听…") : String(localized: "识别中…")))
                        .appFont(.caption).foregroundStyle(.secondary)
                }
            } header: {
                Text("原文").appFont(.footnote)
            }

            Section {
                if job.running {
                    Button(role: .destructive) { job.stop() } label: {
                        HStack {
                            ProgressView()
                            if let p = job.progress, p.total > 1 {
                                Text("翻译中 \(p.done)/\(p.total) 段，点此停止")
                            } else {
                                Text("翻译中，点此停止")
                            }
                        }
                    }
                } else {
                    Button {
                        inputFocused = false
                        if speech.isRecording { speech.stop() }
                        job.start(input, target: target, provider: store.translateProvider, document: false)
                    } label: {
                        Label("翻译", systemImage: "character.bubble").frame(maxWidth: .infinity)
                    }
                    .disabled(input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }

            if let e = job.error ?? exportError {
                Section { Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
            }

            if !job.output.isEmpty {
                Section {
                    MarkdownText(job.output)
                } header: {
                    Text("译文").appFont(.footnote)
                } footer: {
                    HStack(spacing: 16) {
                        Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = job.output }
                        ShareLink(item: job.output) { Label("分享", systemImage: "square.and.arrow.up") }
                        Menu {
                            ForEach([ExportFormat.docx, .pdf, .md, .txt]) { f in
                                Button(f.label, systemImage: f.icon) { export(f) }
                            }
                        } label: {
                            Label("导出", systemImage: "arrow.down.doc")
                        }
                        Spacer()
                        Button("清空译文", systemImage: "trash") { job.output = ""; job.error = nil }
                            .labelStyle(.iconOnly)
                    }
                    .appFont(.callout)
                    .padding(.top, 4)
                    .disabled(job.running)
                }
            }
        }
        .navigationTitle("翻译")
        .onChange(of: speech.transcript) {
            if speech.isRecording || !speech.transcript.isEmpty { input = speechPrefix + speech.transcript }
        }
        .quickLookPreview($previewURL)
        .onDisappear { store.save(); if speech.isRecording { speech.stop() } }
    }

    /// 听写：说的话接在原文后面（用设置里的语音识别服务，和对话输入框一样）
    @ViewBuilder
    private var dictateButton: some View {
        if speech.isTranscribing {
            ProgressView().controlSize(.small)
        } else {
            Button {
                if !speech.isRecording {
                    speechPrefix = input.isEmpty ? "" : input + (input.hasSuffix("\n") ? "" : "\n")
                    speech.transcript = ""
                }
                speech.toggle(config: store.activeService(.speech), hints: memory.speechHints())
            } label: {
                Label(speech.isRecording ? LocalizedStringKey("停止语音输入") : LocalizedStringKey("听写"),
                      systemImage: speech.isRecording ? "waveform" : "mic")
                    .symbolEffect(.variableColor.iterative, isActive: speech.isRecording)
            }
            .tint(speech.isRecording ? .accentColor : nil)
        }
    }

    private func export(_ f: ExportFormat) {
        let base = String(localized: "译文")
        do {
            let data = try Exporter.make(f, title: base, content: job.output)
            let file = try ExportStore.save(data, filename: "\(base).\(f.rawValue)")
            previewURL = file.url
            exportError = nil
        } catch {
            exportError = error.localizedDescription
        }
    }
}

/// 从消息长按菜单打开：直接翻译一段文字
struct TranslateSheet: View {
    let text: String
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var job = TranslateJob()

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let e = job.error {
                        Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                    }
                    if job.output.isEmpty && job.running {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                    MarkdownText(job.output)
                }
                .padding()
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .navigationTitle("译文")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { job.stop(); dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        ForEach(TranslateLanguage.all) { lang in
                            Button(LocalizedStringKey(lang.name)) {
                                job.start(text, target: lang, provider: store.translateProvider, document: false)
                            }
                        }
                    } label: {
                        Image(systemName: "globe")
                    }
                    .accessibilityLabel("换一种语言")
                }
                ToolbarItem(placement: .bottomBar) {
                    Button("复制译文", systemImage: "doc.on.doc") { UIPasteboard.general.string = job.output }
                        .disabled(job.output.isEmpty || job.running)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .task {
            job.start(text, target: TranslateLanguage.find(store.settings.translateTarget),
                      provider: store.translateProvider, document: false)
        }
    }
}
