import UIKit
import SwiftUI

/// 操作扩展「翻译」：在任何 App 里选中文字 → 分享 / 操作菜单 → 翻译。
/// 可以复制译文，或在支持的 App 里直接替换原文。
final class ActionViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let model = TranslateActionModel(context: extensionContext)
        embed(TranslateActionView(model: model))
        Task { await model.load() }
    }
}

@MainActor
@Observable
final class TranslateActionModel {
    let context: NSExtensionContext?
    var source = ""
    var output = ""
    var target: TranslateLanguage
    var running = false
    var error: String?
    private var task: Task<Void, Never>?

    init(context: NSExtensionContext?) {
        self.context = context
        target = TranslateLanguage.find(SharedConfig.load()?.settings?.translateTarget)
    }

    func load() async {
        let l = await ItemLoader.load(context, importFiles: false)
        source = l.text.isEmpty ? (l.url?.absoluteString ?? "") : l.text
        if source.isEmpty {
            error = l.tooBig.isEmpty ? String(localized: "没有收到文字。请先选中一段文字再使用翻译。")
                : String(localized: "「\(l.tooBig.joined(separator: "、"))」太大（最多 1 MB），不能在这里翻译。")
        } else { run() }
    }

    func run() {
        guard ServerAssist.current() != nil else {
            error = ServerAssist.notSignedIn
            return
        }
        let providerID = SharedConfig.load()?.settings?.translateProviderID
        task?.cancel()
        output = ""
        error = nil
        running = true
        let text = source
        let lang = target
        task = Task {
            do {
                let onDelta: (String) async -> Void = { t in await MainActor.run { self.output += t } }
                if text.count > Translator.chunkChars {
                    output = try await Translator.translateDocument(text, target: lang, providerID: providerID,
                                                                    progress: { _, _ in }, onDelta: onDelta)
                } else {
                    output = try await Translator.translate(text, target: lang, providerID: providerID, onDelta: onDelta)
                }
            } catch {
                if !Task.isCancelled { self.error = error.localizedDescription }
            }
            running = false
        }
    }

    /// 把译文交回原 App（备忘录等支持的 App 会用它替换选中的文字）
    func replace() {
        let item = NSExtensionItem()
        item.attributedContentText = NSAttributedString(string: output)
        item.attachments = [NSItemProvider(item: output as NSString, typeIdentifier: "public.plain-text")]
        task?.cancel()
        context?.completeRequest(returningItems: [item])
    }

    func done() {
        task?.cancel()
        context?.completeRequest(returningItems: nil)
    }
}

struct TranslateActionView: View {
    @Bindable var model: TranslateActionModel

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(model.source)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .lineLimit(6)
                    Divider()
                    if let e = model.error {
                        Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(StatusColor.warn)
                    }
                    if model.output.isEmpty && model.running {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                    AnswerText(text: model.output)
                }
                .padding()
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .navigationTitle("翻译")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { model.done() } }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Picker("译成", selection: $model.target) {
                            ForEach(TranslateLanguage.all) { Text($0.name).tag($0) }
                        }
                    } label: {
                        Label(model.target.name, systemImage: "globe")
                    }
                    .onChange(of: model.target) { model.run() }
                }
                ToolbarItemGroup(placement: .bottomBar) {
                    Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = model.output }
                        .disabled(model.output.isEmpty || model.running)
                    Spacer()
                    Button("替换原文") { model.replace() }
                        .buttonStyle(.borderedProminent)
                        .disabled(model.output.isEmpty || model.running)
                }
            }
        }
    }
}
