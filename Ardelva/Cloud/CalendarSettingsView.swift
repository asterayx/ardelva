import SwiftUI

// 设置 > 日历（仅云端模式）：和网页的「设置 → 日历」一样，接口 /api/calendar（server/src/calendar/index.ts）。
// 连接 iCloud、飞书、其他 CalDAV、Google 账户，或添加 ICS 订阅地址（只读，个人 Google 账户用它，不用授权）；每个日历显示 / 算忙；助理写日历的权限和工作时间。
// 「计划」里的日程直接读手机自带的日历，不用在这里连接；这里连的是服务器同步、助理用的日历。

struct CalAccount: Codable, Identifiable, Hashable {
    var id: String
    var kind: String
    var preset: String
    var name: String
    var url: String?
    var username: String?
    var emails: [String]
    var error: String?
    var syncedAt: Double?
}

struct CalCalendar: Codable, Identifiable, Hashable {
    var id: String
    var account: String
    var name: String
    var color: String?
    var writable: Bool
    var enabled: Bool
    var busy: Bool
}

struct CalPrefs: Codable, Hashable {
    var workDays: [Int]
    var workStart: String
    var workEnd: String
    var lunchStart: String
    var lunchEnd: String
    var buffer: Int
    var agentCalendar: String?
    var agentWrite: Bool
}

struct CalLog: Codable, Identifiable, Hashable {
    var id: Int
    var ts: Double
    var who: String
    var action: String
    var title: String
    var detail: String?
}

struct CalSetup: Codable {
    var accounts: [CalAccount]
    var calendars: [CalCalendar]
    var prefs: CalPrefs
    var agentCalendar: String?
    var google: Bool
    var logs: [CalLog]
}

/// PUT /calendar/prefs 的值
enum CalPrefValue: Encodable {
    case bool(Bool), int(Int), string(String), ints([Int]), null
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .bool(let v): try c.encode(v)
        case .int(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .ints(let v): try c.encode(v)
        case .null: try c.encodeNil()
        }
    }
}

/// 连接方式：icloud / feishu / other（CalDAV）/ google
private struct CalAddItem: Identifiable {
    var id: String
    /// 个人 Gmail 从 Google 连接页转过来时带上邮箱
    var email: String? = nil
}

func looksLikeEmail(_ s: String) -> Bool {
    s.range(of: #"^[^@\s]+@[^@\s]+\.[^@\s]+$"#, options: .regularExpression) != nil
}

/// 个人 Google 账户（@gmail.com）：OAuth 客户端是公司内部类型，连不了；邮件改用应用专用密码，日历改用 ICS 订阅
func isPersonalGoogle(_ email: String) -> Bool {
    email.range(of: #"@(gmail|googlemail)\.com$"#, options: [.regularExpression, .caseInsensitive]) != nil
}

private struct CalPreset {
    var label: String
    var hint: String
    var url: String?
    var user: String
    var pass: String
}

private let calPresets: [String: CalPreset] = [
    "icloud": CalPreset(label: "iCloud",
                        hint: String(localized: "用 Apple ID 和 App 专用密码（在 account.apple.com 的「登录与安全 → App 专用密码」里生成，不是 Apple ID 密码）。"),
                        url: nil, user: String(localized: "Apple ID（邮箱）"), pass: String(localized: "App 专用密码")),
    "feishu": CalPreset(label: String(localized: "飞书"),
                        hint: String(localized: "在飞书「设置 → 日历 → CalDAV 同步」里生成，把那里给出的服务器地址、用户名和密码填到这里。"),
                        url: "https://caldav.feishu.cn", user: String(localized: "用户名"), pass: String(localized: "密码")),
    "other": CalPreset(label: String(localized: "其他 CalDAV"),
                       hint: String(localized: "填 CalDAV 服务器地址（例如 https://dav.example.com/），能自动找到日历。"),
                       url: "", user: String(localized: "用户名"), pass: String(localized: "密码")),
]

struct CalendarSettingsView: View {
    @Environment(CloudSession.self) private var cloud
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var setup: CalSetup?
    @State private var errorText: String?
    @State private var notice: String?
    @State private var adding: CalAddItem?
    @State private var removing: CalAccount?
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
                ForEach(s.accounts) { a in calendarsSection(s, a) }
                if !s.accounts.isEmpty {
                    agentSection(s)
                    workSection(s)
                    logSection(s)
                }
            }
        }
        .overlay {
            if setup == nil && errorText == nil { ProgressView() }
        }
        .navigationTitle("日历")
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
                if item.id == "ics" {
                    CalAddICSView(email: item.email ?? "") { Task { await load() } }
                } else if item.id == "google" {
                    CalGoogleConnectView { mail, hint in try await googleStart(mail: mail, hint: hint) } onPersonal: { email in
                        adding = CalAddItem(id: "ics", email: email)
                    }
                } else {
                    CalAddAccountView(preset: item.id) { Task { await load() } }
                }
            }
        }
        .confirmationDialog("断开「\(removing?.name ?? "")」？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
            Button("断开", role: .destructive) {
                if let a = removing { Task { await remove(a) } }
            }
        } message: {
            Text("只是不再同步到这里，原日历里的事件不受影响。")
        }
    }

    // MARK: 各节

    private func accountsSection(_ s: CalSetup) -> some View {
        Section {
            if s.accounts.isEmpty { Text("还没有连接日历。").foregroundStyle(.secondary) }
            ForEach(s.accounts) { a in
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(a.name)
                        Spacer()
                        if a.error != nil { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
                    }
                    let who = a.kind == "ics" ? String(localized: "只读订阅 · \(([a.emails.first, a.username].compactMap { $0 }).joined(separator: " · "))") : a.emails.first ?? a.username ?? ""
                    if let t = a.syncedAt {
                        Text("\(who) · \(Date(timeIntervalSince1970: t / 1000).formatted(.relative(presentation: .named))) 同步")
                            .appFont(.footnote).foregroundStyle(.secondary)
                    } else if !who.isEmpty {
                        Text(who).appFont(.footnote).foregroundStyle(.secondary)
                    }
                    if let e = a.error { Text(e).appFont(.footnote).foregroundStyle(.red) }
                }
                .swipeActions {
                    Button("断开", role: .destructive) { removing = a }
                }
            }
            Menu {
                Button("iCloud") { adding = CalAddItem(id: "icloud") }
                Button("飞书") { adding = CalAddItem(id: "feishu") }
                if s.google { Button("Google") { adding = CalAddItem(id: "google") } }
                Button("其他 CalDAV") { adding = CalAddItem(id: "other") }
                Button("ICS 订阅（只读）") { adding = CalAddItem(id: "ics") }
            } label: {
                Label("添加日历账户", systemImage: "plus")
            }
        } header: {
            Text("账户").appFont(.footnote)
        } footer: {
            Text("连接后在网页的「日历」里统一查看和修改，助理也能查日程、找空档。「计划」里的日程直接读手机自带的日历，不用在这里连接。左滑断开。")
                .appFont(.footnote)
        }
    }

    @ViewBuilder
    private func calendarsSection(_ s: CalSetup, _ a: CalAccount) -> some View {
        let cals = s.calendars.filter { $0.account == a.id }
        if !cals.isEmpty {
            Section {
                ForEach(cals) { c in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            Circle().fill(Self.color(c.color)).frame(width: 10, height: 10)
                            Text(c.name)
                            if !c.writable { Text("只读").appFont(.caption).foregroundStyle(.secondary) }
                        }
                        HStack(spacing: 16) {
                            Toggle("显示", isOn: Binding(get: { c.enabled }, set: { v in Task { await setCalendar(c.id, ["enabled": .bool(v)]) } }))
                            Toggle("算忙", isOn: Binding(get: { c.busy }, set: { v in Task { await setCalendar(c.id, ["busy": .bool(v)]) } }))
                                .disabled(!c.enabled)
                        }
                        .toggleStyle(.button)
                        .appFont(.caption)
                    }
                }
            } header: {
                Text(a.name).appFont(.footnote)
            } footer: {
                Text("「显示」：在日历里显示并同步；「算忙」：助理找空档时把这个日历里的事件算作忙。").appFont(.footnote)
            }
        }
    }

    private func agentSection(_ s: CalSetup) -> some View {
        Section {
            Toggle(isOn: Binding(get: { s.prefs.agentWrite }, set: { v in Task { await setPrefs(["agentWrite": .bool(v)]) } })) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("允许助理写日历")
                    Text("每次新建、修改、删除都要你确认；只能改它自己建的事件").appFont(.footnote).foregroundStyle(.secondary)
                }
            }
            Picker("助理写入的日历", selection: Binding(get: { s.prefs.agentCalendar ?? "" },
                                                 set: { v in Task { await setPrefs(["agentCalendar": v.isEmpty ? .null : .string(v)]) } })) {
                let def = s.calendars.first { $0.id == s.agentCalendar }?.name ?? String(localized: "主日历")
                Text("默认（\(def)）").tag("")
                ForEach(s.calendars.filter(\.writable)) { c in
                    let acc = s.accounts.first { $0.id == c.account }?.name ?? ""
                    Text("\(c.name)（\(acc)）").tag(c.id)
                }
            }
        } header: {
            Text("助理").appFont(.footnote)
        }
    }

    private func workSection(_ s: CalSetup) -> some View {
        Section {
            HStack(spacing: 4) {
                ForEach(1...7, id: \.self) { d in
                    let on = s.prefs.workDays.contains(d)
                    Button {
                        let days = on ? s.prefs.workDays.filter { $0 != d } : (s.prefs.workDays + [d]).sorted()
                        Task { await setPrefs(["workDays": .ints(days)]) }
                    } label: {
                        Text(Self.weekday(d))
                            .appFont(.caption)
                            .frame(maxWidth: .infinity, minHeight: 30)
                            .foregroundStyle(on ? Color.white : Theme.secondaryInk)
                            .background(on ? Color.accentColor : Theme.composer, in: RoundedRectangle(cornerRadius: 8))
                    }
                    .buttonStyle(.plain)
                }
            }
            timeRow("工作时间", s.prefs.workStart, s.prefs.workEnd, "workStart", "workEnd")
            timeRow("午休", s.prefs.lunchStart, s.prefs.lunchEnd, "lunchStart", "lunchEnd")
            Picker("会议前后留出", selection: Binding(get: { s.prefs.buffer }, set: { v in Task { await setPrefs(["buffer": .int(v)]) } })) {
                ForEach([0, 5, 10, 15, 30], id: \.self) { m in
                    Text(m == 0 ? String(localized: "不留") : String(localized: "\(m) 分钟")).tag(m)
                }
            }
        } header: {
            Text("工作时间").appFont(.footnote)
        } footer: {
            Text("助理找空档时只在工作时间里找，避开午休，会议前后留出间隔。").appFont(.footnote)
        }
    }

    private func timeRow(_ label: LocalizedStringKey, _ start: String, _ end: String, _ startKey: String, _ endKey: String) -> some View {
        HStack {
            Text(label)
            Spacer()
            DatePicker("", selection: timeBinding(start, startKey), displayedComponents: .hourAndMinute).labelsHidden()
            Text("–")
            DatePicker("", selection: timeBinding(end, endKey), displayedComponents: .hourAndMinute).labelsHidden()
        }
    }

    /// "HH:mm" ↔ 今天的这个时刻
    private func timeBinding(_ value: String, _ key: String) -> Binding<Date> {
        Binding(get: {
            let p = value.split(separator: ":").compactMap { Int($0) }
            return Calendar.current.date(bySettingHour: p.first ?? 0, minute: p.count > 1 ? p[1] : 0, second: 0, of: Date()) ?? Date()
        }, set: { d in
            let c = Calendar.current.dateComponents([.hour, .minute], from: d)
            let v = String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
            if v != value { Task { await setPrefs([key: .string(v)]) } }
        })
    }

    @ViewBuilder
    private func logSection(_ s: CalSetup) -> some View {
        if !s.logs.isEmpty {
            Section {
                ForEach(s.logs) { l in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(Self.logLine(l)).lineLimit(2)
                        if let d = l.detail, !d.isEmpty { Text(d).appFont(.footnote).foregroundStyle(.secondary).lineLimit(2) }
                        Text(Date(timeIntervalSince1970: l.ts / 1000).formatted(.relative(presentation: .named)))
                            .appFont(.footnote).foregroundStyle(.secondary)
                    }
                }
            } header: {
                Text("最近的修改").appFont(.footnote)
            }
        }
    }

    /// 服务器记的 who / action 是中文（助理 / 我；新建、修改…），显示时按界面语言
    private static func logLine(_ l: CalLog) -> String {
        let who = l.who == "助理" ? String(localized: "助理") : l.who == "我" ? String(localized: "我") : l.who
        switch l.action {
        case "新建": return String(localized: "\(who)新建「\(l.title)」")
        case "修改": return String(localized: "\(who)修改「\(l.title)」")
        case "修改整个系列": return String(localized: "\(who)修改整个系列「\(l.title)」")
        case "删除": return String(localized: "\(who)删除「\(l.title)」")
        case "删除整个系列": return String(localized: "\(who)删除整个系列「\(l.title)」")
        case "回复邀请": return String(localized: "\(who)回复邀请「\(l.title)」")
        default: return "\(who)\(l.action)「\(l.title)」"
        }
    }

    /// "#1078C3" → 颜色（没有或不认识用强调色）
    private static func color(_ hex: String?) -> Color {
        guard let h = hex?.trimmingCharacters(in: CharacterSet(charactersIn: "# ")), h.count >= 6,
              let v = UInt32(h.prefix(6), radix: 16) else { return .accentColor }
        return Color(red: Double(v >> 16 & 0xFF) / 255, green: Double(v >> 8 & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }

    /// 1 = 周一
    private static func weekday(_ d: Int) -> String {
        let syms = Calendar.current.veryShortStandaloneWeekdaySymbols // 周日开头
        return syms[d % 7]
    }

    // MARK: 操作

    private func load() async {
        guard cloud.isActive, let api = cloud.api else {
            errorText = String(localized: "日历账户需要开启云端模式（设置 → 云端 Agent）。")
            return
        }
        do {
            setup = try await api.request("GET", "/calendar/accounts", as: CalSetup.self, timeout: 20)
            errorText = nil
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func setPrefs(_ p: [String: CalPrefValue]) async {
        guard let api = cloud.api else { return }
        do {
            struct R: Decodable { var prefs: CalPrefs; var agentCalendar: String? }
            let r = try await api.request("PUT", "/calendar/prefs", body: p, as: R.self)
            setup?.prefs = r.prefs
            setup?.agentCalendar = r.agentCalendar
            errorText = nil
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func setCalendar(_ id: String, _ patch: [String: CalPrefValue]) async {
        guard let api = cloud.api else { return }
        var body = patch
        body["id"] = .string(id)
        do {
            struct R: Decodable { var calendars: [CalCalendar] }
            let r = try await api.request("PATCH", "/calendar/calendars", body: body, as: R.self)
            setup?.calendars = r.calendars
            errorText = nil
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func remove(_ a: CalAccount) async {
        guard let api = cloud.api else { return }
        do {
            try await api.perform("DELETE", "/calendar/accounts?id=" + CloudAPI.segment(a.id))
            await load()
        } catch {
            errorText = error.localizedDescription
        }
    }

    /// 取 Google 授权地址，在浏览器里打开；授权完回到 App 时刷新
    private func googleStart(mail: Bool, hint: String) async throws {
        guard let api = cloud.api else { throw CloudError.notConfigured }
        struct B: Encodable { var mail: Bool; var hint: String }
        struct R: Decodable { var url: String }
        let r = try await api.request("POST", "/calendar/google", body: B(mail: mail, hint: hint), as: R.self)
        guard let u = URL(string: r.url) else { return }
        adding = nil
        awaitingGoogle = true
        notice = String(localized: "在浏览器里完成 Google 授权后回到这里，账户会出现在上面（下拉刷新）。")
        openURL(u)
    }
}

// MARK: - 用 Google 账号连接

private struct CalGoogleConnectView: View {
    var start: (_ mail: Bool, _ hint: String) async throws -> Void
    var onPersonal: (_ email: String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var email = ""
    @State private var mail = true
    @State private var busy = false
    @State private var errorText: String?
    private var trimmed: String { email.trimmingCharacters(in: .whitespaces) }
    private var valid: Bool { looksLikeEmail(trimmed) }
    private var personal: Bool { valid && isPersonalGoogle(trimmed) }

    var body: some View {
        Form {
            Section {
                Text("跳到 Google 登录并授权「查看和编辑日历」。Google Workspace 的账号也可以。").appFont(.footnote)
            }
            Section {
                TextField("邮箱地址", text: $email, prompt: Text(verbatim: "name@company.com"))
                    .keyboardType(.emailAddress).textContentType(.emailAddress)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
            } footer: {
                if personal { Text("个人 Gmail 账户请用「iCal 格式的私密地址」添加只读的 ICS 订阅，不用 Google 授权。点「下一步」填写地址。").appFont(.footnote) }
            }
            if !personal {
                Section { Toggle("同时连接这个账号的 Gmail（把该回复的邮件等整理成待办，只读）", isOn: $mail) }
            }
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red) }
            }
            Section {
                Button {
                    Task {
                        busy = true
                        defer { busy = false }
                        if personal { onPersonal(trimmed); return }
                        do { try await start(mail, trimmed) } catch { errorText = error.localizedDescription }
                    }
                } label: {
                    HStack {
                        personal ? Text("下一步") : Text("用 Google 账号连接")
                        if busy { Spacer(); ProgressView() }
                    }
                }
                .disabled(busy || !valid)
            } footer: {
                if !personal { Text("授权页上请勾选列出的全部权限。授权在浏览器里完成，完成后回到 App。").appFont(.footnote) }
            }
        }
        .navigationTitle("连接 Google 日历")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
        }
    }
}

// MARK: - ICS 订阅（只读）

private struct CalAddICSView: View {
    var added: () -> Void
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss
    @State private var url = ""
    @State private var email: String
    @State private var name = ""

    init(email: String = "", added: @escaping () -> Void) {
        self.added = added
        _email = State(initialValue: email)
    }
    @State private var busy = false
    @State private var errorText: String?

    var body: some View {
        Form {
            Section {
                TextField("订阅地址", text: $url, prompt: Text("https://… .ics / webcal://…"))
                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                TextField("邮箱地址（可不填）", text: $email, prompt: Text(verbatim: "name@gmail.com"))
                    .keyboardType(.emailAddress).textContentType(.emailAddress)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                TextField("名称（可不填）", text: $name)
            } footer: {
                Text(String(localized: "只读：能在日历里看到、助理能查日程和找空档，但不能新建或修改。Google 日历：网页版「设置 → 选中日历 → 集成日历 → iCal 格式的私密地址」；Outlook：「设置 → 日历 → 共享日历 → 发布日历」的 ICS 链接。")
                     + "\n\n" + String(localized: "私密地址相当于密码：服务器加密保存，只用来定时读取，之后不再显示。地址泄露了可以在原日历里重置。"))
                    .appFont(.footnote)
            }
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red).textSelection(.enabled) }
            }
        }
        .navigationTitle("添加 ICS 订阅")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
            ToolbarItem(placement: .confirmationAction) {
                if busy { ProgressView() } else {
                    Button("添加") { Task { await submit() } }
                        .disabled(url.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func submit() async {
        guard let api = cloud.api else { return }
        busy = true
        defer { busy = false }
        struct B: Encodable { var preset = "ics"; var url: String; var name: String?; var email: String? }
        struct R: Decodable { var account: CalAccount }
        do {
            let n = name.trimmingCharacters(in: .whitespaces), e = email.trimmingCharacters(in: .whitespaces)
            _ = try await api.request("POST", "/calendar/accounts", body: B(url: url.trimmingCharacters(in: .whitespaces), name: n.isEmpty ? nil : n, email: e.isEmpty ? nil : e), as: R.self, timeout: 60)
            added()
            dismiss()
        } catch {
            errorText = error.localizedDescription
        }
    }
}

// MARK: - CalDAV（iCloud / 飞书 / 其他）

private struct CalAddAccountView: View {
    var preset: String
    var added: () -> Void
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss
    @State private var url = ""
    @State private var email = ""
    @State private var username = ""
    @State private var password = ""
    @State private var busy = false
    @State private var errorText: String?

    private var p: CalPreset { calPresets[preset] ?? calPresets["other"]! }
    /// iCloud 的用户名就是邮箱；飞书、其他 CalDAV 的用户名往往不是，另外填一个
    private var askEmail: Bool { preset != "icloud" }
    private var ready: Bool { !username.isEmpty && !password.isEmpty && (preset == "icloud" || !url.isEmpty) }

    var body: some View {
        Form {
            Section {
                if preset != "icloud" {
                    TextField("服务器地址", text: $url, prompt: Text("https://"))
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                }
                if askEmail {
                    TextField("邮箱地址", text: $email, prompt: Text(verbatim: "name@example.com"))
                        .keyboardType(.emailAddress).textContentType(.emailAddress)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                }
                TextField(p.user, text: $username)
                    .keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                SecureField(p.pass, text: $password)
            } footer: {
                Text(p.hint + "\n\n"
                     + (askEmail ? String(localized: "邮箱地址是你在这个日历里收邀请用的地址，助理靠它分清哪些会是你发起的、哪些在等你回复。") + " " : "")
                     + String(localized: "密码加密保存在服务器上，只用来同步和写入你的日历。"))
                    .appFont(.footnote)
            }
            if let errorText {
                Section { Text(errorText).appFont(.footnote).foregroundStyle(.red).textSelection(.enabled) }
            }
        }
        .navigationTitle("连接\(p.label)")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
            ToolbarItem(placement: .confirmationAction) {
                if busy { ProgressView() } else { Button("连接") { Task { await submit() } }.disabled(!ready) }
            }
        }
        .interactiveDismissDisabled(busy)
        .onAppear { if url.isEmpty { url = p.url ?? "" } }
    }

    private func submit() async {
        guard let api = cloud.api else { return }
        busy = true
        defer { busy = false }
        struct B: Encodable { var preset: String; var url: String?; var username: String; var password: String; var email: String? }
        struct R: Decodable { var account: CalAccount }
        do {
            let e = email.trimmingCharacters(in: .whitespaces)
            let b = B(preset: preset, url: preset == "icloud" ? nil : url.trimmingCharacters(in: .whitespaces),
                      username: username.trimmingCharacters(in: .whitespaces), password: password,
                      email: askEmail && !e.isEmpty ? e : nil)
            _ = try await api.request("POST", "/calendar/accounts", body: b, as: R.self, timeout: 60)
            added()
            dismiss()
        } catch {
            errorText = error.localizedDescription
        }
    }
}
