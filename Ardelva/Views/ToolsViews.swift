import SwiftUI

struct ToolsView: View {
    @Environment(AppStore.self) private var store
    @State private var editing: CustomToolDef?
    @State private var editingMCP: MCPServer?

    var body: some View {
        List { Group {
            Section {
                NavigationLink { ScheduledTasksView() } label: {
                    Label("定时任务", systemImage: "alarm")
                }
            } footer: {
                Text("让助理按时自动做事，例如每天早上汇总新闻。").appFont(.footnote)
            }
            Section {
                ForEach(BuiltinTools.catalog) { info in
                    Toggle(isOn: Binding(
                        get: { !store.settings.disabledBuiltins.contains(info.id) },
                        set: { store.setBuiltin(info.id, enabled: $0) }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(info.title)
                            Text(info.detail).appFont(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            } header: {
                Text("内置工具").appFont(.footnote)
            }

            Section {
                ForEach(store.mcpServers) { srv in
                    Button { editingMCP = srv } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(srv.isDefaultSearch ? String(localized: String.LocalizationValue(srv.name))
                                     : srv.name.isEmpty ? String(localized: "未命名") : srv.name).foregroundStyle(.primary)
                                    .lineLimit(1).truncationMode(.tail)
                                Text(srv.url).appFont(.caption).foregroundStyle(.secondary).lineLimit(1)
                                if store.hasSecret(srv.keychainKey) {
                                    Text("已填 Key").appFont(.caption).foregroundStyle(.secondary)
                                } else if srv.isDefaultSearch {
                                    Text("可选填 Key 提高额度").appFont(.caption).foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            if !srv.enabled { Text("已停用").appFont(.caption).foregroundStyle(.secondary).fixedSize() }
                        }
                    }
                    .deleteDisabled(srv.isDefaultSearch)
                }
                .onDelete { offsets in
                    // 预置的免费搜索不能删除（deleteMCPServer 会跳过它们）
                    let ids = offsets.map { store.mcpServers[$0].id }
                    ids.forEach { store.deleteMCPServer($0) }
                }
                Button("添加 MCP 服务器", systemImage: "plus") { editingMCP = MCPServer() }
            } header: {
                Text("MCP 服务器").appFont(.footnote)
            } footer: {
                Text("连接远程 MCP 服务器（Streamable HTTP），它提供的工具会自动加入助理。").appFont(.footnote)
            }

            Section {
                ForEach(store.customTools) { t in
                    Button { editing = t } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(t.name).foregroundStyle(.primary)
                                Text("\(t.method) \(t.urlTemplate)")
                                    .appFont(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer()
                            if store.hasSecret(t.keychainKey) {
                                Text("已填 Key").appFont(.caption).foregroundStyle(.secondary)
                            }
                            if !t.enabled { Text("已停用").appFont(.caption).foregroundStyle(.secondary) }
                        }
                    }
                }
                .onDelete { offsets in
                    let ids = offsets.map { store.customTools[$0].id }
                    ids.forEach { store.deleteCustomTool($0) }
                }
                Button("添加 API 工具", systemImage: "plus") { editing = CustomToolDef.example }
            } header: {
                Text("自定义 API 工具").appFont(.footnote)
            } footer: {
                Text("把任何第三方 HTTP API 包装成工具，模型会按需调用。示例已预填一个天气查询。").appFont(.footnote)
            }
        }.listRowBackground(Theme.surface)
        }.canvasBackground()
        .navigationTitle("工具")
        .sheet(item: $editing) { t in
            NavigationStack { CustomToolEditView(original: t) }
        }
        .sheet(item: $editingMCP) { srv in
            NavigationStack { MCPServerEditView(original: srv) }
        }
    }
}

/// 与网页的密钥输入一致。服务器不回传密钥，留空保留原值，只有点清除才会删除。
private struct ConfigSecretField: View {
    @Environment(AppStore.self) private var store
    let title: LocalizedStringKey
    let key: String
    @Binding var value: String?

    var body: some View {
        let saved = store.hasSecret(key)
        VStack(alignment: .leading, spacing: 4) {
            Text(title).appFont(.caption).foregroundStyle(.secondary)
            HStack {
                let prompt: LocalizedStringKey = value == "" ? "将清除已保存的密钥"
                    : saved ? "已保存，留空则不修改" : "未设置"
                SecureField(prompt, text: Binding(get: { value ?? "" }, set: {
                    value = $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0
                }))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                if saved || value == "" {
                    Button(value == "" ? LocalizedStringKey("撤销") : LocalizedStringKey("清除")) {
                        value = value == "" ? nil : ""
                    }
                    .buttonStyle(.borderless)
                }
            }
        }
    }
}

struct CustomToolEditView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var draft: CustomToolDef
    @State private var secret: String?
    @State private var error: String?

    init(original: CustomToolDef) {
        _draft = State(initialValue: original)
    }

    var body: some View {
        Form { Group {
            Section {
                TextField("工具名（英文、数字、下划线）", text: $draft.name)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField("描述：告诉模型这个工具做什么、何时使用", text: $draft.description, axis: .vertical)
                    .lineLimit(2...5)
                Toggle("启用", isOn: $draft.enabled)
                Toggle("调用前需要我确认", isOn: $draft.requiresApproval)
            } header: {
                Text("基本").appFont(.footnote)
            } footer: {
                if let error { Text(error).foregroundStyle(Theme.danger) }
            }

            Section {
                Picker("方法", selection: $draft.method) {
                    ForEach(["GET", "POST", "PUT", "PATCH", "DELETE"], id: \.self) { Text($0).tag($0) }
                }
                TextField("URL，例如 https://api.x.com/search?q={{query}}", text: $draft.urlTemplate, axis: .vertical)
                    .appFont(.callout, .mono)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                ConfigSecretField(title: "密钥 SECRET（可选）", key: draft.keychainKey, value: $secret)
            } header: {
                Text("请求").appFont(.footnote)
            } footer: {
                Text("用 {{参数名}} 引用参数，用 {{SECRET}} 引用密钥（保存在钥匙串中）。").appFont(.footnote)
            }

            Section {
                TextEditor(text: $draft.headers)
                    .appFont(.caption, .mono)
                    .frame(minHeight: 60)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } header: {
                Text("请求头（每行 Header: value）").appFont(.footnote)
            }

            if draft.method != "GET" {
                Section {
                    TextEditor(text: $draft.bodyTemplate)
                        .appFont(.caption, .mono)
                        .frame(minHeight: 100)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("请求体模板（JSON）").appFont(.footnote)
                }
            }

            Section {
                ForEach($draft.params) { $p in
                    VStack(alignment: .leading) {
                        HStack {
                            TextField("参数名", text: $p.name)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                            Picker("", selection: $p.type) {
                                ForEach(["string", "number", "integer", "boolean"], id: \.self) { Text($0).tag($0) }
                            }
                            .labelsHidden()
                        }
                        TextField("参数说明", text: $p.description)
                            .appFont(.callout)
                        Toggle("必填", isOn: $p.required).appFont(.callout)
                    }
                }
                .onDelete { draft.params.remove(atOffsets: $0) }
                Button("添加参数", systemImage: "plus") { draft.params.append(CustomToolParam()) }
            } header: {
                Text("参数").appFont(.footnote)
            }
        }.listRowBackground(Theme.surface)
        }.canvasBackground()
        .navigationTitle(draft.name.isEmpty ? String(localized: "API 工具") : draft.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) { Button("保存", action: save) }
        }
    }

    private func save() {
        let valid = draft.name.range(of: "^[a-zA-Z0-9_-]{1,64}$", options: .regularExpression) != nil
        guard valid else {
            error = String(localized: "工具名只能包含英文字母、数字、下划线和连字符，最长 64 个字符。")
            return
        }
        guard !draft.urlTemplate.isEmpty else {
            error = String(localized: "请填写 URL。")
            return
        }
        store.upsertCustomTool(draft, secret: secret)
        dismiss()
    }
}

// MARK: - MCP 服务器编辑

struct MCPServerEditView: View {
    @Environment(AppStore.self) private var store
    @Environment(CloudSession.self) private var cloud
    @Environment(\.dismiss) private var dismiss
    @State private var draft: MCPServer
    @State private var token: String?
    @State private var checking = false
    /// 试连失败的原因：弹窗问要不要仍然保存
    @State private var problem: String?
    init(original: MCPServer) {
        _draft = State(initialValue: original)
    }

    var body: some View {
        Form { Group {
            if draft.isDefaultSearch {
                // 预置的免费搜索：名称和地址固定，只能填 Key、开关
                Section {
                    Text(draft.url).appFont(.caption, .mono).foregroundStyle(.secondary)
                    ConfigSecretField(title: draft.sendsTokenAsAPIKey ? "API Key（可选，作为 x-api-key 发送）"
                                      : "API Key（可选，作为 Bearer 发送）", key: draft.keychainKey, value: $token)
                    Toggle("启用", isOn: $draft.enabled)
                    Toggle("调用工具前需要我确认", isOn: $draft.requiresApproval)
                } header: {
                    Text("默认搜索").appFont(.footnote)
                } footer: {
                    Text("添加其他网页搜索服务后，默认搜索将暂停使用。").appFont(.footnote)
                }
            } else {
            Section {
                TextField("名称（英文更好，会作为工具名前缀）", text: $draft.name)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField("服务器地址，例如 https://example.com/mcp", text: $draft.url)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                ConfigSecretField(title: "访问令牌（可选，作为 Bearer 发送）", key: draft.keychainKey, value: $token)
                Toggle("启用", isOn: $draft.enabled)
                Toggle("调用工具前需要我确认", isOn: $draft.requiresApproval)
            } header: {
                Text("服务器").appFont(.footnote)
            } footer: {
                Text("支持 Streamable HTTP 传输的远程 MCP 服务器。需要 OAuth 登录的服务器，请在服务商后台生成访问令牌后填入。").appFont(.footnote)
            }

            Section {
                TextEditor(text: $draft.headers)
                    .appFont(.caption, .mono)
                    .frame(minHeight: 60)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } header: {
                Text("额外请求头（每行 Header: value）").appFont(.footnote)
            }
            }
        }.listRowBackground(Theme.surface)
        }.canvasBackground()
        .navigationTitle(draft.isDefaultSearch ? String(localized: String.LocalizationValue(draft.name))
                         : draft.name.isEmpty ? String(localized: "MCP 服务器") : draft.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button(checking ? "正在连接…" : "保存") { Task { await save() } }
                    .disabled(draft.url.isEmpty || checking)
            }
        }
        .alert(String(localized: "连不上「\(draft.name)」"), isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("仍然保存") { commit() }
            Button("取消", role: .cancel) {}
        } message: {
            Text((problem ?? "") + "\n\n" + String(localized: "保存后助理用不了它的工具，直到它能连上。"))
        }
    }

    /// 和网页一样：保存前先让服务器试连（列一次工具），连不上说明原因，用户确认后才保存
    private func save() async {
        guard !draft.isDefaultSearch, let api = cloud.api else { return commit() }
        struct Body: Encodable { var id: UUID; var url: String; var headers: String; var key: String? }
        checking = true
        defer { checking = false }
        do {
            try await api.perform("POST", "/config/mcp-test", body: Body(id: draft.id, url: draft.url.trimmingCharacters(in: .whitespaces),
                                                                         headers: draft.headers, key: token?.trimmingCharacters(in: .whitespacesAndNewlines)),
                                  timeout: 25)
            commit()
        } catch CloudError.http(404, _) {
            // 旧版服务器没有试连接口：照旧直接保存
            commit()
        } catch {
            problem = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func commit() {
        store.upsertMCPServer(draft, token: token?.trimmingCharacters(in: .whitespacesAndNewlines))
        dismiss()
    }
}
