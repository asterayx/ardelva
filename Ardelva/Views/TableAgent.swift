import SwiftUI

// 表格页的助理面板（和网页表格页右侧的助理侧栏一致，server/web/ui/TableAgent.tsx）：
// 内置的表格页（tables.html）点 ✨ 时告诉 App 是哪张表、哪个视图、勾选了哪些行，这里用 App 自己的对话界面回答。
// 服务器按 context.table 附上表结构和数据（src/tables/index.ts 的 contextFor），在这里开始的对话关联到这张表。

/// 内置表格页传来的：哪张表、哪个视图、勾选的行
struct TableAgentTarget: Identifiable, Hashable {
    var id: String
    var name: String
    var view: String
    var viewName: String
    var seq: Int
    var addPrompt: String?
    var rows: [String]

    init?(_ body: [String: Any]) {
        guard let id = body["id"] as? String, let name = body["name"] as? String else { return nil }
        guard let seq = body["seq"] as? Int else { return nil }
        self.seq = seq
        self.id = id
        self.name = name
        view = body["view"] as? String ?? ""
        viewName = body["viewName"] as? String ?? ""
        addPrompt = body["addPrompt"] as? String
        rows = body["rows"] as? [String] ?? []
    }
}

struct TableAgentSheet: View {
    let target: TableAgentTarget
    @Environment(AppStore.self) private var store
    @Environment(AgentRunner.self) private var runner
    @Environment(\.dismiss) private var dismiss
    @State private var convID = UUID()
    @State private var adding = true
    @State private var tooLong = false
    private var addPrompt: String? { adding ? target.addPrompt : nil }
    @State private var withRows = true

    private var rows: [String] { withRows ? target.rows : [] }
    private var hasMessages: Bool { !(store.conversation(convID)?.messages.isEmpty ?? true) }

    /// 和网页一样的几个开头
    private var examples: [String] {
        var out = [String(localized: "总结这张表的情况"), String(localized: "找出重复、缺漏或可疑的行")]
        if !rows.isEmpty { out.append(String(localized: "对比勾选的这几行")) }
        return out
    }

    private var related: [Conversation] {
        store.conversations
            .filter { $0.subject?.kind == "table" && $0.subject?.id == target.id }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    var body: some View {
        NavigationStack {
            ChatView(conversationID: convID, host: ChatHost(
                title: addPrompt == nil ? String(localized: "表格助理") : String(localized: "让助理添加行"),
                welcomeText: "",
                placeholder: addPrompt == nil ? String(localized: "问问这张表，或者让助理改它…") : String(localized: "粘贴文字或添加附件，发送后整理成行"),
                accessory: AnyView(accessory),
                welcome: AnyView(welcome),
                onSend: send,
                beforeSend: { text in
                    tooLong = addPrompt != nil && text.utf16.count > 20000
                    return !tooLong
                }))
            .alert("内容超过 20000 个字符，请分批添加", isPresented: $tooLong) { Button("好") {} }
            .id(convID)
            .onChange(of: convID) { _, _ in adding = false }
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    let others = related.filter { $0.id != convID }
                    if !others.isEmpty {
                        Menu {
                            Section("这张表的对话") {
                                ForEach(others.prefix(10)) { c in Button(c.title) { convID = c.id } }
                            }
                        } label: { Image(systemName: "clock.arrow.circlepath") }
                        .accessibilityLabel("对话")
                    }
                    Button { convID = UUID() } label: { Image(systemName: "plus") }
                        .accessibilityLabel("新对话")
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                        .accessibilityLabel("关闭")
                }
            }
        }
    }

    private var welcome: some View {
        VStack(spacing: 14) {
            Image(systemName: "sparkles").iconFont(.xxl, weight: .light).foregroundStyle(Theme.secondaryInk)
            if addPrompt != nil {
                Text("粘贴文字或添加附件，发送后整理成行").appFont(.footnote)
            } else {
                Text("助理会看到这张表的列和数据，可以查询、统计、画图，改表之前会先问你。")
                    .appFont(.footnote)
                    .foregroundStyle(Theme.secondaryInk)
                    .multilineTextAlignment(.center)
                VStack(spacing: 8) {
                    ForEach(examples, id: \.self) { a in
                        Button { send(a, [], nil) } label: {
                            Text(a)
                                .appFont(.subheadline)
                                .foregroundStyle(Theme.ink)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 14).padding(.vertical, 12)
                                .background(Theme.composer, in: RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 40)
        .padding(.horizontal, 12)
    }

    /// 输入框上方：带上的表格（和视图）、勾选的行
    private var accessory: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Label(target.viewName.isEmpty ? target.name : "\(target.name) · \(target.viewName)", systemImage: "tablecells")
                    .lineLimit(1)
                    .appFont(.caption)
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .foregroundStyle(Color.accentColor)
                    .background(Color.accentColor.opacity(0.12), in: Capsule())
                if !rows.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "list.bullet.rectangle")
                        Text("勾选的 \(rows.count) 行").lineLimit(1)
                        Button { withRows = false } label: { Image(systemName: "xmark").iconFont(.xxs, weight: .semibold) }
                            .buttonStyle(.plain)
                            .accessibilityLabel("不带勾选的行")
                    }
                    .appFont(.caption)
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .foregroundStyle(Color.accentColor)
                    .background(Color.accentColor.opacity(0.12), in: Capsule())
                }
            }
            .padding(.horizontal, 6)
        }
    }

    private func send(_ text: String, _ attachments: [Attachment], _ effort: String?, _ executionMode: String? = nil) {
        let target = convID
        var ctx = MessageContext(output: "answer")
        ctx.table = .init(id: self.target.id, name: self.target.name, view: self.target.view.isEmpty ? nil : self.target.view,
                          rows: rows.isEmpty ? nil : rows, seq: self.target.seq)
        if store.conversation(target) == nil {
            var c = Conversation()
            c.id = target
            c.subject = ConversationSubject(kind: "table", id: self.target.id, path: self.target.name, via: "table")
            store.conversations.append(c)
        }
        let prompt = addPrompt.map { $0 + (text.isEmpty ? "" : "\n\n<内容>\n" + text + "\n</内容>") } ?? text
        adding = false
        runner.send(prompt, attachments: attachments, effort: effort, executionMode: executionMode, context: ctx, in: target)
    }
}
