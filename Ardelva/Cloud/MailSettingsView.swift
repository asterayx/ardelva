import SwiftUI

// 设置 > 邮件（仅云端模式）：和网页的「设置 → 邮件」一样，接口 /api/mail（server/src/mail/index.ts）。
// 服务器每 10 分钟检查一次收件箱，需要跟踪的邮件写成笔记里的待办。

struct MailAccount: Codable, Identifiable, Hashable {
    var id: String
    var preset: String
    var name: String
    var host: String
    var port: Int
    var username: String
    var email: String
    var gmail: Bool
    /// password：IMAP + 密码 / 授权码；google：Google 账号授权（Gmail API）
    var auth: String?
    var error: String?
    var checkedAt: Double?
}

struct MailPrefs: Codable, Hashable {
    var enabled: Bool
    var instructions: String
    var dailyLimit: Int
    var folder: String
    var push: Bool?
}

struct MailLogItem: Codable, Identifiable, Hashable {
    var id: String
    var account: String
    var at: Double
    var from: String
    var subject: String
    /// todo / followup / ignored / limit / failed
    var verdict: String
    var category: String?
    var reason: String?
    var notePath: String?
}

struct MailPreset: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var host: String
    var port: Int
}

struct MailSetup: Codable {
    var accounts: [MailAccount]
    var prefs: MailPrefs
    var log: [MailLogItem]
    var today: [String: Int]
    var presets: [MailPreset]
    /// 服务器配置了 Google 应用
    var google: Bool?
}

/// 各家邮箱的密码叫法和开启 IMAP 的说明（和网页一致）
private let mailHints: [String: (pass: String, hint: String)] = [
    "gmail": (String(localized: "应用专用密码"), String(localized: "先在 Google 账号里开启两步验证，再到 myaccount.google.com/apppasswords 生成一个 16 位密码填在这里（不是 Google 账号密码）。Gmail 默认开着 IMAP。")),
    "qq": (String(localized: "授权码"), String(localized: "QQ 邮箱网页版：设置 → 账户 → 开启「IMAP/SMTP 服务」，按提示生成授权码。")),
    "163": (String(localized: "授权码"), String(localized: "163 邮箱网页版：设置 → POP3/SMTP/IMAP → 开启 IMAP，按提示生成授权码。")),
    "126": (String(localized: "授权码"), String(localized: "126 邮箱网页版：设置 → POP3/SMTP/IMAP → 开启 IMAP，按提示生成授权码。")),
    "exmail": (String(localized: "密码或客户端专用密码"), String(localized: "腾讯企业邮：设置 → 客户端设置 里开启 IMAP；开了微信安全登录的要生成客户端专用密码。")),
    "aliyun": (String(localized: "密码或三方客户端安全密码"), String(localized: "阿里企业邮：需要管理员开启 IMAP；开了二次验证的要用「三方客户端安全密码」。")),
    "feishu": (String(localized: "IMAP 专用密码"), String(localized: "飞书邮箱：设置 → 第三方客户端 里开启 IMAP 并生成专用密码。")),
    "other": (String(localized: "密码"), String(localized: "填邮箱的 IMAP 服务器地址和 SSL 端口（一般是 993）。Outlook / Microsoft 365 已经不支持密码登录 IMAP，暂时连不了。")),
]

private let verdictText: [String: String] = [
    "todo": String(localized: "建了待办"), "followup": String(localized: "补进原来的待办"), "ignored": String(localized: "不用跟踪"), "limit": String(localized: "超过每天上限，没分析"), "failed": String(localized: "分析失败"),
]

/// 要添加的账户（sheet 用）
private struct MailAddItem: Identifiable {
    /// 预设 id；"other" 是其他 IMAP
    var preset: String
    /// Gmail 用 Google 账号授权
    var google: Bool
    /// 个人 Gmail 从 Google 连接页转过来时带上邮箱
    var email: String? = nil
    var id: String { preset + (google ? ".google" : "") }
}

struct MailSettingsView: View {
    @Environment(CloudSession.self) private var cloud
    @Environment(NotesStore.self) private var notes
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var setup: MailSetup?
    @State private var errorText: String?
    @State private var notice: String?
    @State private var checking = false
    @State private var adding: MailAddItem?
    @State private var instructions = ""
    @State private var removing: MailAccount?
    /// 跳去 Google 授权了：回到 App 时刷新
    @State private var awaitingGoogle = false

    var body: some View {
        Form {
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red).textSelection(.enabled) }
            }
            if let notice {
                Section { Text(notice).appFont(.footnote).foregroundStyle(.secondary) }
            }
            if let s = setup {
                accountsSection(s)
                if !s.accounts.isEmpty {
                    checkSection(s)
                    instructionsSection(s)
                    logSection(s)
                }
            }
        }
        .overlay {
            if setup == nil && errorText == nil { ProgressView() }
        }
        .navigationTitle("邮件")
        .refreshable { await load() }
        .task { await load() }
        .onChange(of: scenePhase) {
            if scenePhase == .active && awaitingGoogle {
                awaitingGoogle = false
                Task { await load() }
            }
        }
        .sheet(item: $adding) { item in
            NavigationStack {
                if item.google {
                    MailGoogleConnectView { calendar, hint in
                        try await googleStart(calendar: calendar, hint: hint)
                    } usePassword: { email in
                        adding = MailAddItem(preset: "gmail", google: false, email: email)
                    }
                } else {
                    MailAddAccountView(preset: item.preset, presets: setup?.presets ?? [], email: item.email ?? "") { account in
                        notice = String(localized: "已连接 \(account.email)，正在检查最近 3 天的邮件…")
                        Task { await load() }
                    }
                }
            }
        }
        .confirmationDialog("断开「\(removing?.name ?? "")」？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
            Button("断开", role: .destructive) {
                if let a = removing { Task { await remove(a) } }
            }
        } message: {
            Text("不再检查这个邮箱。已经生成的待办和笔记保留。")
        }
    }

    // MARK: 各节

    private func accountsSection(_ s: MailSetup) -> some View {
        Section {
            ForEach(s.accounts) { a in
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(a.name)
                        Spacer()
                        if a.error != nil { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
                    }
                    Text(a.auth == "google" ? String(localized: "\(a.email) · Google 账号授权") : a.email)
                        .appFont(.footnote).foregroundStyle(.secondary)
                    if let e = a.error {
                        Text(e).appFont(.footnote).foregroundStyle(.red)
                    } else if let t = a.checkedAt {
                        Text("上次检查 \(Date(timeIntervalSince1970: t / 1000).formatted(.relative(presentation: .named)))")
                            .appFont(.footnote).foregroundStyle(.secondary)
                    }
                }
                .swipeActions {
                    Button("断开", role: .destructive) { removing = a }
                }
            }
            Menu {
                ForEach(s.presets) { p in
                    Button(p.name) { adding = MailAddItem(preset: p.id, google: p.id == "gmail" && s.google == true) }
                }
                Button("其他 IMAP 邮箱") { adding = MailAddItem(preset: "other", google: false) }
            } label: {
                Label("添加邮箱", systemImage: "plus")
            }
        } header: {
            Text("账户").appFont(.footnote)
        } footer: {
            Text("每 10 分钟检查一次收件箱（只读，不会改动邮件）。报价要求、项目需求、该回复的外部邮件、账单、安全事件等会变成「\(todoPath(s.prefs.folder))」里的待办，每条附摘要、建议回复和原邮件链接；回复了对方的会自动勾掉。左滑断开。")
                .appFont(.footnote)
        }
    }

    /// 邮件待办那篇笔记（英文账号是「Mail tasks」，文件夹里已经有「邮件待办」时接着用它；规则见 NoteLang.localName）
    private func todoPath(_ folder: String) -> String {
        "\(folder)/" + notes.lang.localName(.mailTodo, exists: { notes.existsUnder($0 + ".md") }, parent: folder)
    }

    private func checkSection(_ s: MailSetup) -> some View {
        Section {
            Toggle("自动检查", isOn: Binding(get: { s.prefs.enabled }, set: { v in Task { await setPrefs(["enabled": .bool(v)]) } }))
            Toggle(isOn: Binding(get: { s.prefs.push ?? true }, set: { v in Task { await setPrefs(["push": .bool(v)]) } })) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("紧急邮件推送")
                    Text("安全事件和高优先级的邮件，点开看详情").appFont(.footnote).foregroundStyle(.secondary)
                }
            }
            Picker("每天最多分析", selection: Binding(get: { s.prefs.dailyLimit }, set: { v in Task { await setPrefs(["dailyLimit": .int(v)]) } })) {
                ForEach([50, 100, 200, 500, 1000], id: \.self) { Text("\($0) 封").tag($0) }
            }
            Button {
                Task { await check() }
            } label: {
                HStack {
                    Text(checking ? String(localized: "正在检查…") : String(localized: "立即检查"))
                    if checking { Spacer(); ProgressView() }
                }
            }
            .disabled(checking)
        } header: {
            Text("检查").appFont(.footnote)
        } footer: {
            Text(todayText(s.today) + String(localized: "「每天最多分析」是交给模型的邮件数，群发和通知不算。")).appFont(.footnote)
        }
    }

    private func instructionsSection(_ s: MailSetup) -> some View {
        Section {
            TextEditor(text: $instructions)
                .frame(minHeight: 80)
            if instructions != s.prefs.instructions {
                HStack {
                    Button("取消") { instructions = s.prefs.instructions }
                        .buttonStyle(.borderless)
                    Spacer()
                    Button("保存") { Task { await setPrefs(["instructions": .string(instructions)]) } }
                        .buttonStyle(.borderless)
                        .fontWeight(.semibold)
                }
            }
        } header: {
            Text("补充说明").appFont(.footnote)
        } footer: {
            Text("告诉模型你是做什么的、哪些邮件重要、哪些不用管，例如「我是做工业软件销售的；招聘和猎头邮件不用管；来自 @bigclient.com 的都算重要」。")
                .appFont(.footnote)
        }
    }

    private func logSection(_ s: MailSetup) -> some View {
        Section {
            if s.log.isEmpty {
                Text("还没有处理过邮件").foregroundStyle(.secondary)
            }
            ForEach(s.log.prefix(50)) { item in
                Button {
                    if let p = item.notePath { CloudPush.shared.openNote(p) }
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.subject.isEmpty ? String(localized: "（无主题）") : item.subject).lineLimit(1)
                            .foregroundStyle(.primary)
                        Text(item.from).appFont(.footnote).foregroundStyle(.secondary).lineLimit(1)
                        HStack(spacing: 6) {
                            Text(verdictText[item.verdict] ?? item.verdict)
                                .foregroundStyle(item.verdict == "todo" || item.verdict == "followup" ? Color.accentColor : .secondary)
                            if let c = item.category, item.verdict == "todo" || item.verdict == "followup" { Text("· \(c)") }
                            Spacer()
                            Text(Date(timeIntervalSince1970: item.at / 1000).formatted(.relative(presentation: .named)))
                        }
                        .appFont(.footnote).foregroundStyle(.secondary)
                        if let r = item.reason, !r.isEmpty, item.notePath == nil {
                            Text(r).appFont(.footnote).foregroundStyle(.secondary).lineLimit(2)
                        }
                    }
                }
                .disabled(item.notePath == nil)
            }
        } header: {
            Text("最近的处理记录").appFont(.footnote)
        } footer: {
            Text("轻点建了待办的邮件，到「笔记」里看详情。").appFont(.footnote)
        }
    }

    private func todayText(_ t: [String: Int]) -> String {
        guard !t.isEmpty else { return String(localized: "今天还没有新邮件。") }
        let total = t.values.reduce(0, +)
        let todos = (t["todo"] ?? 0) + (t["followup"] ?? 0)
        let skipped = t["skipped"] ?? 0
        return String(localized: "今天：\(total) 封新邮件，\(todos) 封变成待办，\(skipped) 封群发 / 通知直接跳过。")
    }

    // MARK: 操作

    private func load() async {
        guard cloud.isActive, let api = cloud.api else {
            errorText = String(localized: "邮件待办需要开启云端模式（设置 → 云端 Agent）。")
            return
        }
        do {
            let s = try await api.request("GET", "/mail", as: MailSetup.self, timeout: 20)
            if setup == nil || instructions == setup?.prefs.instructions { instructions = s.prefs.instructions }
            setup = s
            errorText = nil
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func setPrefs(_ p: [String: MailPrefValue]) async {
        guard let api = cloud.api else { return }
        do {
            struct R: Decodable { var prefs: MailPrefs }
            let r = try await api.request("PUT", "/mail/prefs", body: p, as: R.self)
            setup?.prefs = r.prefs
            instructions = r.prefs.instructions
            errorText = nil
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func check() async {
        guard let api = cloud.api else { return }
        checking = true
        defer { checking = false }
        do {
            struct R: Decodable { var todos: Int; var processed: Int }
            let r = try await api.request("POST", "/mail/check", as: R.self, timeout: 300)
            if r.processed == 0 {
                notice = String(localized: "没有新邮件")
            } else if r.todos > 0 {
                notice = String(localized: "检查了 \(r.processed) 封新邮件，新建 \(r.todos) 条待办")
            } else {
                notice = String(localized: "检查了 \(r.processed) 封新邮件，没有需要跟踪的")
            }
            errorText = nil
            await load()
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func remove(_ a: MailAccount) async {
        guard let api = cloud.api else { return }
        do {
            try await api.perform("DELETE", "/mail/accounts?id=" + CloudAPI.segment(a.id))
            await load()
        } catch {
            errorText = error.localizedDescription
        }
    }

    /// 取 Google 授权地址，在 Safari 里打开；授权完回到 App 时刷新
    private func googleStart(calendar: Bool, hint: String) async throws {
        guard let api = cloud.api else { throw CloudError.notConfigured }
        struct B: Encodable { var calendar: Bool; var hint: String }
        struct R: Decodable { var url: String }
        let r = try await api.request("POST", "/mail/google", body: B(calendar: calendar, hint: hint), as: R.self)
        guard let u = URL(string: r.url) else { return }
        adding = nil
        awaitingGoogle = true
        notice = String(localized: "在浏览器里完成 Google 授权后回到这里，账户会出现在上面（下拉刷新）。")
        openURL(u)
    }
}

/// PUT /mail/prefs 的值（Bool / Int / String）
enum MailPrefValue: Encodable {
    case bool(Bool), int(Int), string(String)
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .bool(let v): try c.encode(v)
        case .int(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        }
    }
}

// MARK: - 用 Google 账号连接 Gmail

private struct MailGoogleConnectView: View {
    var start: (_ calendar: Bool, _ hint: String) async throws -> Void
    /// 改用应用专用密码（IMAP）：带上已经填的邮箱
    var usePassword: (_ email: String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var email = ""
    @State private var calendar = true
    @State private var busy = false
    @State private var errorText: String?
    private var trimmed: String { email.trimmingCharacters(in: .whitespaces) }
    private var valid: Bool { looksLikeEmail(trimmed) }
    private var personal: Bool { valid && isPersonalGoogle(trimmed) }

    var body: some View {
        Form {
            Section {
                Text("跳到 Google 登录并授权「查看您的电子邮件」（只读，不能发信、删信）。Google Workspace 的账号也可以，不用开两步验证、不用应用专用密码。")
                    .appFont(.footnote)
            }
            Section {
                TextField("邮箱地址", text: $email, prompt: Text(verbatim: "name@company.com"))
                    .keyboardType(.emailAddress).textContentType(.emailAddress)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
            } footer: {
                if personal { Text("个人 Gmail 账户请用应用专用密码连接（IMAP），不用 Google 授权。点「下一步」填写应用专用密码。").appFont(.footnote) }
            }
            if !personal {
                Section { Toggle("同时连接这个账号的 Google 日历", isOn: $calendar) }
            }
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red) }
            }
            Section {
                Button {
                    Task {
                        busy = true
                        defer { busy = false }
                        if personal { usePassword(trimmed); return }
                        do { try await start(calendar, trimmed) } catch { errorText = error.localizedDescription }
                    }
                } label: {
                    HStack {
                        personal ? Text("下一步") : Text("用 Google 账号连接")
                        if busy { Spacer(); ProgressView() }
                    }
                }
                .disabled(busy || !valid)
            } footer: {
                if !personal { Text("授权在浏览器里完成，完成后回到 App。").appFont(.footnote) }
            }
            if !personal {
                Section {
                    Button("改用应用专用密码连接（IMAP）") { usePassword(trimmed) }
                }
            }
        }
        .navigationTitle("连接 Gmail")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
        }
    }
}

// MARK: - 用密码 / 授权码连接（IMAP）

private struct MailAddAccountView: View {
    var preset: String
    var presets: [MailPreset]
    var added: (MailAccount) -> Void
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss
    @State private var host = ""
    @State private var port = "993"
    @State private var username: String

    init(preset: String, presets: [MailPreset], email: String = "", added: @escaping (MailAccount) -> Void) {
        self.preset = preset
        self.presets = presets
        self.added = added
        _username = State(initialValue: email)
    }
    @State private var password = ""
    @State private var busy = false
    @State private var errorText: String?

    private var p: MailPreset? { presets.first { $0.id == preset } }
    private var hint: (pass: String, hint: String) { mailHints[preset] ?? mailHints["other"]! }
    private var ready: Bool { !username.isEmpty && !password.isEmpty && (p != nil || !host.isEmpty) }

    var body: some View {
        Form {
            Section {
                if p == nil {
                    TextField("IMAP 服务器，例如 imap.example.com", text: $host)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("端口（SSL）", text: $port).keyboardType(.numberPad)
                }
                TextField("邮箱地址", text: $username)
                    .keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                SecureField(hint.pass, text: $password)
            } footer: {
                Text(hint.hint + "\n\n" + String(localized: "密码加密保存在服务器上，只用来读取收件箱；邮件内容只发给你设置的模型服务商。第一次连接只看最近 3 天的邮件。"))
                    .appFont(.footnote)
            }
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red).textSelection(.enabled) }
            }
        }
        .navigationTitle("连接\(p?.name ?? String(localized: "其他邮箱"))")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
            ToolbarItem(placement: .confirmationAction) {
                if busy { ProgressView() } else { Button("连接") { Task { await submit() } }.disabled(!ready) }
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func submit() async {
        guard let api = cloud.api else { return }
        busy = true
        defer { busy = false }
        struct B: Encodable { var preset: String; var host: String?; var port: Int?; var username: String; var password: String }
        struct R: Decodable { var account: MailAccount }
        do {
            let b = B(preset: preset, host: p == nil ? host.trimmingCharacters(in: .whitespaces) : nil,
                      port: p == nil ? Int(port) ?? 993 : nil,
                      username: username.trimmingCharacters(in: .whitespaces), password: password)
            let r = try await api.request("POST", "/mail/accounts", body: b, as: R.self, timeout: 60)
            added(r.account)
            dismiss()
        } catch {
            errorText = error.localizedDescription
        }
    }
}
