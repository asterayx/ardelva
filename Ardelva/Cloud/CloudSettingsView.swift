import SwiftUI

/// 设置 > 云端 Agent：服务器地址、访问令牌、云端模式开关、测试连接
struct CloudSettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @Environment(AgentRunner.self) private var runner
    @State private var url = ""
    @State private var token = ""
    @State private var testing = false
    @State private var testResult: String?
    @State private var testOK = false

    private var filled: Bool {
        !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        Form {
            Section {
                TextField("https://ardelva.你的子域.workers.dev", text: $url)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("访问令牌", text: $token)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button {
                    Task { await test() }
                } label: {
                    if testing { ProgressView() } else { Text("测试连接") }
                }
                .disabled(testing || !filled)
                if let testResult {
                    Label(testResult, systemImage: testOK ? "checkmark.circle" : "xmark.octagon")
                        .appFont(.footnote)
                        .foregroundStyle(testOK ? Color.green : Color.red)
                        .textSelection(.enabled)
                }
            } header: {
                Text("服务器").appFont(.footnote)
            } footer: {
                Text("部署好 Worker 后填写它的地址，以及在服务端 AUTH_TOKENS 里配置的令牌。令牌只保存在钥匙串中。").appFont(.footnote)
            }

            Section {
                Toggle("云端模式", isOn: Binding(
                    get: { cloud.isActive },
                    set: { on in
                        cloud.updateCredentials(url: url, token: token)
                        cloud.setEnabled(on)
                    }))
                    .disabled((!filled && !cloud.isActive) || runner.isLocalBusy)
                if cloud.isActive {
                    LabeledContent("连接状态", value: cloud.connection.label)
                    if let d = cloud.lastConfigSync {
                        LabeledContent("配置已同步", value: d.formatted(date: .omitted, time: .shortened))
                    }
                    if let e = cloud.lastError {
                        Text(e).appFont(.footnote).foregroundStyle(.red)
                    }
                    Button("重新连接") {
                        cloud.updateCredentials(url: url, token: token)
                        cloud.reconnectNow()
                    }
                }
            } header: {
                Text("云端 Agent").appFont(.footnote)
            } footer: {
                Text("""
                开启后，对话交给服务器上的 Agent 处理：手机锁屏或切到其他 App 时任务也会继续运行，完成后推送通知。\
                模型服务、外部服务、自定义工具和 MCP 的配置与密钥会同步到服务器。\
                日历、提醒事项、定位、剪贴板等只有手机能做的操作，会在需要时交给手机执行（打开 App 时自动处理，需要确认的会弹出确认框）。\
                云端模式和本机模式的对话分开保存；翻译和分享扩展仍然在手机上直接调用模型。
                """).appFont(.footnote)
            }
        }
        .navigationTitle("云端 Agent")
        .onAppear {
            url = store.settings.cloudURL ?? ""
            token = Keychain.get(CloudSession.tokenKey) ?? ""
        }
        .onDisappear {
            if filled || cloud.isActive { cloud.updateCredentials(url: url, token: token) }
        }
    }

    private func test() async {
        testing = true
        defer { testing = false }
        let api = CloudAPI(base: url, token: token)
        do {
            try await api.perform("GET", "/health", timeout: 15)
            let cfg = try await api.request("GET", "/config", as: CloudConfigResponse.self, timeout: 15)
            var providers = 0
            if case .object(let o)? = cfg.config, case .array(let list)? = o["providers"] { providers = list.count }
            testOK = true
            testResult = "连接成功。服务器上有 \(providers) 个模型服务、\(cfg.secretKeys?.count ?? 0) 个密钥。"
            cloud.updateCredentials(url: url, token: token)
        } catch {
            testOK = false
            testResult = "连接失败：\(error.localizedDescription)"
        }
    }
}
