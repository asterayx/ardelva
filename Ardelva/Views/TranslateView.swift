import SwiftUI

// 翻译页本身是内置网页（WebScreenView 的 TranslateScreen，和网页同一页）；这里是对话里长按消息「翻译」弹出的小窗。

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
