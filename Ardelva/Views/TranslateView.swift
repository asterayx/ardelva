import SwiftUI
import UniformTypeIdentifiers
import QuickLook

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
        guard let provider else { error = String(localized: "请先在 设置 > 模型服务 中添加服务商。"); return }
        let input = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !input.isEmpty else { return }
        stop()
        output = ""
        error = nil
        progress = nil
        running = true
        let key = Keychain.get(provider.keychainKey) ?? ""
        task = Task {
            do {
                let onDelta: (String) async -> Void = { t in await MainActor.run { self.output += t } }
                if document || input.count > Translator.chunkChars {
                    output = try await Translator.translateDocument(input, target: target, provider: provider, apiKey: key,
                        progress: { d, t in await MainActor.run { self.progress = (d, t) } }, onDelta: onDelta)
                } else {
                    output = try await Translator.translate(input, target: target, provider: provider, apiKey: key,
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
    @State private var input = ""
    @State private var job = TranslateJob()
    @State private var document: Attachment?
    @State private var importing = false
    @State private var showImporter = false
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
                if let doc = document {
                    HStack {
                        AttachmentThumb(attachment: doc, size: 56)
                        VStack(alignment: .leading) {
                            Text(doc.filename).lineLimit(1)
                            Text(doc.summary ?? "").appFont(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("移除", role: .destructive) { clearDocument() }
                    }
                } else {
                    TextEditor(text: $input)
                        .frame(minHeight: 120)
                        .focused($inputFocused)
                        .overlay(alignment: .topLeading) {
                            if input.isEmpty {
                                Text("输入或粘贴要翻译的文字").foregroundStyle(.tertiary).padding(.top, 8).padding(.leading, 5)
                                    .allowsHitTesting(false)
                            }
                        }
                }
                HStack {
                    if document == nil {
                        Button("粘贴", systemImage: "doc.on.clipboard") {
                            if let s = UIPasteboard.general.string { input = s }
                        }
                        .buttonStyle(.borderless)
                        Spacer()
                    }
                    Button(importing ? LocalizedStringKey("解析中…") : LocalizedStringKey("翻译文档"), systemImage: "doc.badge.arrow.up") { showImporter = true }
                        .buttonStyle(.borderless)
                        .disabled(importing)
                    if document != nil { Spacer() }
                }
            } header: {
                Text(document == nil ? LocalizedStringKey("原文") : LocalizedStringKey("原文档")).appFont(.footnote)
            } footer: {
                if document != nil {
                    Text("支持 Word、Excel、PPT、PDF、图片和文本。长文档会分段翻译，译文可以导出为 Word / PDF。")
                }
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
                        let text = document.flatMap(AttachmentStore.text) ?? input
                        job.start(text, target: target, provider: store.translateProvider, document: document != nil)
                    } label: {
                        Label("翻译", systemImage: "character.bubble").frame(maxWidth: .infinity)
                    }
                    .disabled(document == nil && input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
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
                    }
                    .appFont(.callout)
                    .padding(.top, 4)
                    .disabled(job.running)
                }
            }
        }
        .navigationTitle("翻译")
        .fileImporter(isPresented: $showImporter,
                      allowedContentTypes: [.pdf, .image, .text, .plainText, .rtf, .html, .commaSeparatedText,
                                            .spreadsheet, .presentation] + AttachmentStore.officeTypes) { result in
            guard case .success(let url) = result else { return }
            importing = true
            Task {
                do {
                    let a = try await AttachmentStore.importFile(url)
                    clearDocument()
                    document = a
                } catch {
                    exportError = error.localizedDescription
                }
                importing = false
            }
        }
        .quickLookPreview($previewURL)
        .onDisappear { store.save() }
    }

    private func clearDocument() {
        if let d = document { AttachmentStore.delete(d) }
        document = nil
    }

    private func export(_ f: ExportFormat) {
        let base = document.map { doc -> String in
            let name = (doc.filename as NSString).deletingPathExtension
            return String(localized: "\(name) 译文")
        } ?? String(localized: "译文")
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
