import SwiftUI

/// 设置 > 服务器与账号：服务器地址、账号登录、连接状态、已登录的设备。
/// 没有登录时 App 只显示这一页（gate = true，见 ContentView）
struct CloudSettingsView: View {
    /// 登录页：上面加一段说明，不显示连接状态和设备
    var gate = false
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @Environment(AgentRunner.self) private var runner
    @State private var url = ""
    @State private var legacyToken = ""
    @State private var showLegacy = false
    @State private var busy = false
    @State private var message: String?
    @State private var messageOK = false
    @State private var me: CloudMe?
    @State private var sessions: [CloudDeviceSession] = []
    @State private var loginMode: String?
    @State private var login = CloudLogin()

    private var urlFilled: Bool { !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var signedIn: Bool { !cloud.token.isEmpty && !cloud.signedOut }

    var body: some View {
        Form { Group {
            if gate { introSection }
            Section {
                TextField(CloudAccount.defaultServer, text: $url)
                    .disabled(signedIn || busy)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onSubmit { Task { await checkServer() } }
            } header: {
                Text("服务器").appFont(.footnote)
            } footer: {
                if signedIn {
                    Text("如需切换服务器，请先退出登录。").appFont(.footnote)
                } else {
                    Text("个人和团队使用同一入口，也可以填写私有服务器地址。").appFont(.footnote)
                }
            }

            Section {
                if signedIn {
                    LabeledContent("账号") {
                        VStack(alignment: .trailing, spacing: 2) {
                            Text(me?.name ?? me?.email ?? (me?.sessionId == "legacy" ? String(localized: "访问令牌") : "…"))
                            if let e = me?.email, me?.name != nil { Text(e).appFont(.footnote).foregroundStyle(.secondary) }
                        }
                    }
                    Button("退出登录", role: .destructive) {
                        Task {
                            busy = true
                            defer { busy = false }
                            me = nil
                            sessions = []
                            message = nil
                            await cloud.signOut()
                        }
                    }
                    .disabled(busy)
                } else {
                    Button {
                        Task { await signIn() }
                    } label: {
                        HStack {
                            Text(cloud.signedOut ? String(localized: "重新登录") : String(localized: "登录 / 注册"))
                            if busy { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(busy || !urlFilled || loginMode == "token")
                }
                if let message {
                    Label(message, systemImage: messageOK ? "checkmark.circle" : "xmark.octagon")
                        .appFont(.footnote)
                        .foregroundStyle(messageOK ? Theme.ok : Theme.danger)
                        .textSelection(.enabled)
                }
                if !signedIn {
                    DisclosureGroup(isExpanded: $showLegacy) {
                        SecureField("服务端 AUTH_TOKENS 里的令牌", text: $legacyToken)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Button("使用这个令牌") { Task { await useLegacyToken() } }
                            .disabled(busy || !urlFilled || legacyToken.trimmingCharacters(in: .whitespaces).isEmpty)
                    } label: {
                        #if targetEnvironment(macCatalyst)
                        // Mac 上点文字不会展开（只认左边的小三角）：整行都能点
                        Text("使用访问令牌")
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                            .onTapGesture { withAnimation { showLegacy.toggle() } }
                        #else
                        Text("使用访问令牌")
                        #endif
                    }
                }
            } header: {
                Text("账号").appFont(.footnote)
            } footer: {
                if !signedIn {
                    Text(loginMode == "token"
                         ? String(localized: "这台服务器没有配置账号登录，请使用访问令牌。")
                         : String(localized: "用 Ardelva 账号登录（首次登录自动注册）。对话、记忆、模型服务、外部服务、工具和助理设置都跟着账号走，在 iPhone 和网页上修改会互相同步。设备令牌只保存在钥匙串中。"))
                        .appFont(.footnote)
                }
            }

            if signedIn && !gate { connectionSection }

            if signedIn && !sessions.isEmpty {
                Section {
                    ForEach(sessions) { s in
                        HStack(spacing: 12) {
                            Image(systemName: s.platform == "ios" ? "iphone" : "desktopcomputer")
                                .foregroundStyle(.secondary)
                                .frame(width: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(s.name)
                                    if s.current { Text("本机").appFont(.caption).foregroundStyle(.tint) }
                                }
                                Text("最近活跃 \(s.lastSeen.formatted(.relative(presentation: .named)))")
                                    .appFont(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        .swipeActions {
                            if !s.current {
                                Button("退出登录", role: .destructive) { Task { await revoke(s) } }
                            }
                        }
                    }
                } header: {
                    Text("已登录的设备").appFont(.footnote)
                } footer: {
                    Text("左滑可以让其他设备退出登录。").appFont(.footnote)
                }
            }
        }.listRowBackground(Theme.surface)
        }.canvasBackground()
        .navigationTitle(gate ? String(localized: "登录 Ardelva") : String(localized: "服务器与账号"))
        .onAppear {
            url = CloudAccount.loginAddress(store.settings.cloudURL)
        }
        .onChange(of: url) { _, _ in
            legacyToken = ""
            loginMode = nil
        }
        .task { await refresh() }
    }

    private var introSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                Text("Ardelva").appFont(.title2, .serif, weight: .semibold)
                Text("登录 Ardelva 云端版，或者你们公司私有化部署的服务器。对话、笔记、记忆和设置都保存在服务器上，在 iPhone、iPad、Mac 和网页上同步。")
                    .appFont(.callout).foregroundStyle(.secondary)
            }
            .padding(.vertical, 6)
        }
    }

    @ViewBuilder private var connectionSection: some View {
        Section {
            LabeledContent("连接状态", value: cloud.connection.label)
            if let d = cloud.lastConfigSync {
                LabeledContent("配置已同步", value: d.formatted(date: .omitted, time: .shortened))
            }
            if let e = cloud.lastError {
                Text(e).appFont(.footnote).foregroundStyle(Theme.danger)
            }
            Button("重新连接") {
                cloud.reconnectNow()
            }
        } header: {
            Text("服务器连接").appFont(.footnote)
        } footer: {
            Text("""
            对话交给服务器上的 Agent 处理：手机锁屏或切到其他 App 时任务也会继续运行，完成后推送通知。\
            日历、提醒事项、定位、剪贴板等只有手机能做的操作，会在需要时交给手机执行（打开 App 时自动处理，需要确认的会弹出确认框）。\
            密钥加密保存在服务器上，任何设备都读不回来。
            """).appFont(.footnote)
        }
    }

    // MARK: 操作

    private func checkServer() async {
        guard urlFilled else { return }
        let target = url
        let mode = try? await CloudAPI(base: target, token: "").health().login
        if target == url { loginMode = mode }
    }

    private func refresh() async {
        await checkServer()
        guard signedIn, let api = cloud.api else { return }
        do {
            let profile = try await api.request("GET", "/me", as: CloudMe.self, timeout: 15)
            guard cloud.isCurrent(api) else { return }
            me = profile
            let devices = (try? await api.request("GET", "/sessions", as: [CloudDeviceSession].self, timeout: 15)) ?? []
            guard cloud.isCurrent(api) else { return }
            sessions = devices
        } catch {
            guard cloud.isCurrent(api) else { return }
            if (error as? CloudError)?.statusCode == 401 { cloud.sessionExpired() }
            else { show(error.localizedDescription, ok: false) }
        }
    }

    private func signIn() async {
        busy = true
        defer { busy = false }
        message = nil
        do {
            let endpoint = url
            let token = try await login.login(base: endpoint, fresh: cloud.signedOut || CloudSession.explicitlySignedOut(from: endpoint))
            try await cloud.signIn(server: endpoint, token: token)
            await refresh()
            show(me?.email.map { String(localized: "已登录：\($0)") } ?? String(localized: "已登录"), ok: true)
        } catch is CancellationError {
            // 用户关掉了登录窗口
        } catch {
            show(String(localized: "登录失败：\(error.localizedDescription)"), ok: false)
        }
    }

    private func useLegacyToken() async {
        busy = true
        defer { busy = false }
        do {
            try await cloud.signIn(server: url, token: legacyToken)
            legacyToken = ""
            showLegacy = false
            await refresh()
            show(String(localized: "令牌有效"), ok: true)
        } catch {
            show(String(localized: "登录失败：\(error.localizedDescription)"), ok: false)
        }
    }

    private func revoke(_ s: CloudDeviceSession) async {
        guard let api = cloud.api else { return }
        do {
            try await api.perform("DELETE", "/sessions/" + CloudAPI.segment(s.id))
            guard cloud.isCurrent(api) else { return }
            sessions.removeAll { $0.id == s.id }
        } catch {
            guard cloud.isCurrent(api) else { return }
            show(error.localizedDescription, ok: false)
        }
    }

    private func show(_ text: String, ok: Bool) {
        message = text
        messageOK = ok
    }
}
