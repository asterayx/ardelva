import UIKit
import SwiftUI
import UserNotifications

/// 分享扩展：在任何 App 里分享文件、网页、文字、图片给助理。
/// 可以直接在弹窗里总结 / 翻译 / 提问（不使用工具），也可以发到主 App 继续（能用日历、生成文件等全部工具）。
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let model = ShareModel(context: extensionContext)
        embed(ShareView(model: model))
        Task { await model.load() }
    }
}

@MainActor
@Observable
final class ShareModel {
    enum Action: String, CaseIterable, Identifiable {
        case summarize, translate, todo, ask
        var id: String { rawValue }
        var title: String {
            switch self {
            case .summarize: return String(localized: "总结")
            case .translate: return String(localized: "翻译")
            case .todo: return String(localized: "提取待办")
            case .ask: return String(localized: "提问")
            }
        }
        var icon: String {
            switch self {
            case .summarize: return "text.append"
            case .translate: return "character.bubble"
            case .todo: return "checklist"
            case .ask: return "questionmark.bubble"
            }
        }
        var prompt: String {
            switch self {
            case .summarize: return "请总结这些内容的要点。"
            case .translate: return "请翻译这些内容。"
            case .todo: return "请从这些内容中提取待办事项和时间节点。"
            case .ask: return ""
            }
        }
    }

    let context: NSExtensionContext?
    var loading = true
    var loaded = ItemLoader.Loaded()
    // 换成「提问」时清掉上一个动作预填的话（「请翻译这些内容。」之类），用户自己写的留着
    var action: Action = .summarize {
        didSet {
            if action != .ask { prompt = action.prompt }
            else if Action.allCases.contains(where: { $0.prompt == prompt.trimmingCharacters(in: .whitespacesAndNewlines) }) { prompt = "" }
        }
    }
    var prompt = Action.summarize.prompt
    var answer = ""
    var running = false
    var error: String?
    var sentToApp = false
    private var task: Task<Void, Never>?

    init(context: NSExtensionContext?) { self.context = context }

    func load() async {
        loaded = await ItemLoader.load(context, importFiles: true)
        if !loaded.errors.isEmpty { error = loaded.errors.joined(separator: "\n") }
        loading = false
    }

    private var config: SharedConfig? { SharedConfig.load() }

    /// 把文字和网址拼进问题里
    private func fullPrompt(pageText: String?) -> String {
        var s = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { s = Action.summarize.prompt }
        if let u = loaded.url {
            s += "\n\n网页：\(u.absoluteString)"
            if let pageText { s += "\n<page>\n\(TextUtil.truncate(pageText, max: 60_000))\n</page>" }
        }
        if !loaded.text.isEmpty { s += "\n\n<shared_text>\n\(loaded.text)\n</shared_text>" }
        return s
    }

    /// 发到 App 的问题：会作为用户的消息显示在对话里，写成人看的样子（不带 <shared_text> 这类标记）。
    /// 从 Safari 分享网页时附带的文字是网页标题，和网址写在一起
    private func appPrompt() -> String {
        var s = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { s = Action.summarize.prompt }
        let text = loaded.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let isTitle = loaded.url != nil && !text.isEmpty && !text.contains("\n") && text.count <= 200
        if let u = loaded.url { s += "\n\n网页：" + (isTitle ? "\(text) " : "") + u.absoluteString }
        if !text.isEmpty, !isTitle {
            s += "\n\n" + text.components(separatedBy: "\n").map { $0.isEmpty ? ">" : "> " + $0 }.joined(separator: "\n")
        }
        return s
    }

    /// 在扩展里直接回答
    func run() {
        guard ServerAssist.current() != nil else { error = ServerAssist.notSignedIn; return }
        let cfg = config
        task?.cancel()
        answer = ""
        error = nil
        running = true
        task = Task {
            do {
                // 网页先取正文
                var pageText: String?
                if let u = loaded.url {
                    let svc = cfg?.activeService(.extract)
                    if let svc, svc.kind != .localExtract, u.pathExtension.lowercased() != "pdf" {
                        pageText = try? await ServerAssist.required().extractSharedPage(u, serviceID: svc.id)
                    }
                    try Task.checkCancellation()
                    if pageText?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false {
                        pageText = try? await WebExtractClient.local(u).content
                    }
                    try Task.checkCancellation()
                }
                let onDelta: (String) async -> Void = { t in await MainActor.run { self.answer += t } }
                if action == .translate {
                    let source = ([loaded.text, pageText ?? ""] + loaded.attachments.compactMap(AttachmentStore.text))
                        .filter { !$0.isEmpty }.joined(separator: "\n\n")
                    guard !source.isEmpty else { throw ToolError.message(String(localized: "没有可翻译的文字。")) }
                    answer = try await Translator.translateDocument(
                        source, target: TranslateLanguage.find(cfg?.settings?.translateTarget),
                        providerID: cfg?.settings?.translateProviderID,
                        progress: { _, _ in }, onDelta: onDelta)
                } else {
                    answer = try await QuickAsk.ask(fullPrompt(pageText: pageText), attachments: loaded.attachments,
                                                    onDelta: onDelta)
                }
            } catch {
                if !Task.isCancelled { self.error = error.localizedDescription }
            }
            running = false
        }
    }

    /// 交给主 App：写入共享收件箱，发一条通知，点开即可继续
    func sendToApp() {
        do {
            var p = appPrompt()
            // 在 App 里可以用工具，待办直接加到提醒事项
            if action == .todo { p = p.replacingOccurrences(of: Action.todo.prompt, with: "请从这些内容中提取待办事项和时间节点，并加到我的提醒事项里。") }
            try Inbox.put(InboxItem(prompt: p, attachments: loaded.attachments))
            let content = UNMutableNotificationContent()
            content.title = String(localized: "已发送到 Ardelva")
            content.body = String(localized: "点按打开，继续处理：\(String(prompt.prefix(40)))")
            content.userInfo = ["url": "ardelva://inbox"]
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
            sentToApp = true
            // 附件已经交给主 App，关闭时不要删除
            loaded.attachments = []
            finish()
        } catch {
            self.error = String(localized: "发送失败：\(error.localizedDescription)")
        }
    }

    /// 存进个人知识库：Markdown 存成笔记，别的文件存进「附件」。扩展写不到笔记库，交给主 App 存好再打开
    func saveToLibrary() {
        // 存进分享时登录着的那个账号的库；没登录时不收（不知道该存到谁的库里）
        let account = Inbox.owner
        guard !account.isEmpty else { error = String(localized: "请先打开 Ardelva 登录，再存入知识库"); return }
        do {
            // 一个文件一项：主 App 存好一项删一项，哪个没存成只重试哪个，已经存好的不会再存一遍
            for note in loaded.notes { try Inbox.put(InboxItem(prompt: "", notes: [note], account: account)) }
            for file in loaded.files {
                let stored = try Inbox.storeFile(file, name: file.lastPathComponent)
                do { try Inbox.put(InboxItem(prompt: "", files: [stored], account: account)) }
                catch { Inbox.removeFile(stored); throw error }
            }
            let last = loaded.files.last?.lastPathComponent ?? loaded.notes.last?.title ?? ""
            let content = UNMutableNotificationContent()
            content.title = String(localized: "已发送到 Ardelva")
            content.body = String(localized: "点按打开「\(last)」")
            content.userInfo = ["url": "ardelva://inbox"]
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
            finish()
        } catch {
            self.error = String(localized: "发送失败：\(error.localizedDescription)")
        }
    }

    func cancel() {
        task?.cancel()
        // 没发到 App 的附件是临时的，删掉
        loaded.attachments.forEach(AttachmentStore.delete)
        context?.cancelRequest(withError: NSError(domain: "AgentShare", code: 0))
    }

    func finish() {
        task?.cancel()
        if !sentToApp { loaded.attachments.forEach(AttachmentStore.delete) }
        context?.completeRequest(returningItems: nil)
    }
}

struct ShareView: View {
    @Bindable var model: ShareModel

    var body: some View {
        NavigationStack {
            Form {
                Section("分享的内容") {
                    if model.loading {
                        HStack { ProgressView(); Text("正在读取…").foregroundStyle(.secondary) }
                    } else if model.loaded.isEmpty {
                        Text("没有读到可用的内容").foregroundStyle(.secondary)
                    }
                    ForEach(model.loaded.attachments) { a in
                        Label {
                            VStack(alignment: .leading) {
                                Text(a.filename).lineLimit(1)
                                if let s = a.summary { Text(s).font(.caption).foregroundStyle(.secondary) }
                            }
                        } icon: {
                            Image(systemName: a.kind == .image ? "photo" : a.kind == .pdf ? "doc.richtext" : "doc.text")
                        }
                    }
                    // 助理读不了、只能存进知识库的文件（压缩包、音频…）
                    ForEach(model.loaded.files.filter { f in !model.loaded.attachments.contains { $0.filename == f.lastPathComponent } }, id: \.self) { f in
                        Label(f.lastPathComponent, systemImage: "paperclip").lineLimit(1)
                    }
                    if let u = model.loaded.url {
                        Label(u.absoluteString, systemImage: "link").lineLimit(2).font(.callout)
                    }
                    if !model.loaded.text.isEmpty {
                        Text(model.loaded.text).lineLimit(5).font(.callout)
                    }
                }

                if !model.loaded.tooBig.isEmpty {
                    Section {
                        Label("「\(model.loaded.tooBig.joined(separator: "、"))」太大（笔记最多 1 MB、附件最多 50 MB），不能存入知识库", systemImage: "exclamationmark.triangle")
                            .font(.callout).foregroundStyle(.secondary)
                    }
                }

                if model.loaded.hasLibraryItems {
                    Section {
                        Button { model.saveToLibrary() } label: {
                            Label("存入个人知识库", systemImage: "square.and.arrow.down").fontWeight(.semibold)
                        }
                    } footer: {
                        Text("Markdown 和 txt 文件存成笔记，别的文件存进「附件」。存好后打开 Ardelva 就会打开它。")
                    }
                }

                Section {
                    Picker("做什么", selection: $model.action) {
                        ForEach(ShareModel.Action.allCases) { Label($0.title, systemImage: $0.icon).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    if model.action != .translate {
                        TextField("想让助理做什么？", text: $model.prompt, axis: .vertical)
                            .lineLimit(1...4)
                    }
                }

                Section {
                    Button {
                        model.run()
                    } label: {
                        HStack {
                            if model.action == .translate {
                                Label("在这里翻译", systemImage: "sparkles")
                            } else {
                                Label("在这里回答", systemImage: "sparkles")
                            }
                            Spacer()
                            if model.running { ProgressView() }
                        }
                    }
                    .disabled(model.loading || model.running || model.loaded.nothingForAssistant)
                    Button {
                        model.sendToApp()
                    } label: {
                        Label("发到 App 继续（可以用日历、提醒、生成文件等工具）", systemImage: "arrow.up.forward.app")
                    }
                    .disabled(model.loading || model.loaded.nothingForAssistant)
                }

                if let e = model.error {
                    Section { Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(StatusColor.warn) }
                }
                if !model.answer.isEmpty {
                    Section {
                        AnswerText(text: model.answer)
                    } header: {
                        Text("回答")
                    } footer: {
                        Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = model.answer }
                            .disabled(model.running)
                    }
                }
            }
            .navigationTitle("Ardelva")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { model.cancel() } }
                ToolbarItem(placement: .confirmationAction) { Button("完成") { model.finish() } }
            }
        }
    }
}
