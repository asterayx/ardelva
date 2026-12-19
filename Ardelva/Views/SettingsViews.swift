import SwiftUI
import AVFoundation
import SafariServices

// MARK: - 设置

/// 语言：属于账号（云端模式下各设备同步）；iOS 的界面语言要重新打开 App 才生效
struct LanguageSection: View {
    @Environment(AppStore.self) private var store
    @Environment(NotesStore.self) private var notes
    @State private var restart = false

    static func current(_ store: AppStore) -> AppLanguage {
        AppLanguage(rawValue: store.settings.language ?? "") ?? AppLanguage.current
    }

    /// 换语言（设置页和侧栏账号菜单共用）；返回是否要重新打开 App 才生效
    static func choose(_ l: AppLanguage, store: AppStore, notes: NotesStore) -> Bool {
        let old = NoteLang(store.settings)
        store.settings.language = l.rawValue
        // 还没设置过的笔记文件夹：旧语言的默认文件夹已经存在就固定成它（见 NoteLang.pinFolderSettings）
        NoteLang.pinFolderSettings(&store.settings, from: old, exists: { notes.existsUnder($0) })
        notes.lang = NoteLang(store.settings)
        store.save()
        return AppLanguage.apply(l.rawValue)
    }

    var body: some View {
        Section {
            Picker("语言", selection: Binding(
                get: { Self.current(store) },
                set: { restart = Self.choose($0, store: store, notes: notes) })) {
                ForEach(AppLanguage.allCases) { Text(verbatim: $0.label).tag($0) }
            }
        } footer: {
            Text("界面、新建笔记用的模板和助理的回答都用这种语言，在所有设备上生效。").appFont(.footnote)
        }
        .alert("重新打开 App 后切换语言", isPresented: $restart) {
            Button("好", role: .cancel) {}
        } message: {
            Text("从多任务界面上滑关掉 Ardelva，再打开就是新的语言。")
        }
    }
}

struct SettingsView: View {
    /// 「Ardelva 1.1 (1042) · 3fab374」：提交 hash 由 CI 编译时写进 Info.plist（ArdelvaCommit），本机编译时没有
    static var versionText: String { "Ardelva " + shortVersionText }

    /// 「1.1 (1042) · 3fab374」：主菜单、侧栏左下角设置旁边显示
    static var shortVersionText: String {
        let info = Bundle.main.infoDictionary ?? [:]
        var s = "\(info["CFBundleShortVersionString"] as? String ?? "") (\(info["CFBundleVersion"] as? String ?? ""))"
        if let c = info["ArdelvaCommit"] as? String, c.count >= 7 { s += " · " + String(c.prefix(7)) }
        return s
    }

    @Environment(AppStore.self) private var store
    @Environment(MemoryManager.self) private var memory
    @Environment(CloudSession.self) private var cloud
    @AppStorage(ReadingFont.storageKey) private var readingFont: ReadingFont = .serif
    /// 打开时显示（StartPage）；空 = 没选过，回到上次的位置
    @AppStorage(SpeechInput.previewKey) private var chatPreview = false
    @AppStorage(StartPage.storageKey) private var startPage = ""
    @Environment(NotesStore.self) private var notes
    @AppStorage(SpotlightIndex.enabledKey) private var spotlight = false
    @AppStorage(LatinSerif.storageKey) private var latinSerif: LatinSerif = .noto
    /// 宽屏设置页（SettingsSplitView）只显示这一类；nil 是手机上的整页（全部）
    var pane: SettingsPane? = nil

    private func has(_ p: SettingsPane) -> Bool { pane == nil || pane == p }

    var body: some View {
        Form {
            if has(.general) { LanguageSection() }
            if has(.connections) { cloudSection }
            if has(.models) { modelSections }
            // 手机上设置是一整页：工具从这里进（宽屏是左边单独一类）
            if pane == nil {
                Section {
                    NavigationLink { ToolsView() } label: {
                        Label("工具", systemImage: "wrench.and.screwdriver")
                    }
                } footer: {
                    Text("内置工具的开关、自定义工具和 MCP 服务器。").appFont(.footnote)
                }
            }
            if has(.assistant) { assistantSections }
            if has(.general) { readingSections }
            if pane == nil { memorySection }
            if pane == .about { aboutSection }
        }
        .navigationTitle(pane?.title ?? "设置")
        .onDisappear { store.save() }
    }

    private var aboutSection: some View {
        Section {
            LabeledContent("版本") { Text(Self.versionText).textSelection(.enabled) }
        }
    }

    @ViewBuilder private var cloudSection: some View {
            Section {
                if pane == nil {
                NavigationLink {
                    CloudSettingsView()
                } label: {
                    Label {
                        LabeledContent("服务器与账号", value: cloud.connection.label)
                    } icon: {
                        Image(systemName: "cloud")
                    }
                }
                }
                NavigationLink { ScheduledTasksView() } label: {
                    Label("定时任务", systemImage: "alarm")
                }
                // 账户类配置在网页上改（只维护一套界面）：免登录打开网页设置的那一节
                WebSettingsRow(title: "邮件", systemImage: "envelope", section: "mail")
                WebSettingsRow(title: "日历", systemImage: "calendar", section: "calendar")
                if cloud.api != nil {
                    NavigationLink { WebScreenView(path: "/enterprise", title: String(localized: "组织管理中心")) } label: {
                        Label("组织管理中心", systemImage: "building.2")
                    }
                    NavigationLink { WebScreenView(path: "/spaces", title: String(localized: "团队空间")) } label: {
                        Label("团队空间", systemImage: "person.3")
                    }
                    NavigationLink { WebScreenView(path: "/links", title: String(localized: "我的分享")) } label: {
                        Label("我的分享", systemImage: "link")
                    }
                }
                NavigationLink { BrandSettingsView() } label: {
                    Label("品牌", systemImage: "paintpalette")
                }
                NavigationLink { RunStatsView() } label: {
                    Label("运行统计", systemImage: "chart.bar")
                }
            } footer: {
                Text("任务在服务器上运行，锁屏也不会中断；日历、提醒、定位等手机上的操作在需要时由手机执行。").appFont(.footnote)
            }
    }

    @ViewBuilder private var modelSections: some View {
            Section {
                NavigationLink {
                    ProviderListView()
                } label: {
                    LabeledContent("当前服务商", value: store.currentProvider?.name ?? String(localized: "未设置"))
                }
            } header: {
                Text("模型服务").appFont(.footnote)
            }
            Section {
                ForEach(ServiceCategory.allCases) { c in
                    NavigationLink {
                        ServiceListView(category: c)
                    } label: {
                        Label {
                            LabeledContent(c.title, value: store.activeService(c)?.name ?? String(localized: "未设置"))
                        } icon: {
                            Image(systemName: c.icon)
                        }
                    }
                }
            } header: {
                Text("外部服务").appFont(.footnote)
            } footer: {
                Text("每类可以保存多个服务，轻点选择当前使用的。").appFont(.footnote)
            }
    }

    @ViewBuilder private var assistantSections: some View {
            @Bindable var store = store
            Section {
                TextEditor(text: $store.settings.systemPrompt)
                    .frame(minHeight: 100)
            } header: {
                Text("自定义指令").appFont(.footnote)
            } footer: {
                Text("会附加到系统提示词中，例如你的称呼、所在城市、回答风格等。").appFont(.footnote)
            }
            Section {
                Stepper("单次任务最大步数：\(store.settings.maxSteps)", value: $store.settings.maxSteps, in: 1...100)
                Toggle("每次调用工具前都确认", isOn: $store.settings.confirmAllTools)
            } header: {
                Text("Agent").appFont(.footnote)
            }
    }

    @ViewBuilder private var readingSections: some View {
            Section {
                Toggle("在系统搜索里显示笔记", isOn: Binding(
                    get: { spotlight },
                    set: { spotlight = $0; SpotlightIndex.setEnabled($0, notes: notes, cloud: cloud) }))
            } footer: {
                Text("在 Spotlight 里可以搜到这台设备上的笔记，点开直接打开那一篇。索引只存在这台设备上").appFont(.footnote)
            }
            Section {
                Picker("打开时显示", selection: Binding(
                    get: { StartPage(rawValue: startPage) ?? .last },
                    set: { startPage = $0.rawValue })) {
                    Text("回到上次的位置").tag(StartPage.last)
                    Text("今日手帐").tag(StartPage.journal)
                    Text("新对话").tag(StartPage.newChat)
                }
            } footer: {
                Text("关掉 Ardelva 或被系统清掉后再打开时先看到的页面。从后台切回来时停在原来的地方").appFont(.footnote)
            }
            Section {
                Toggle("聊天语音输入时显示实时灰字", isOn: $chatPreview)
                Picker("回复正文", selection: $readingFont) {
                    ForEach(ReadingFont.allCases) { Text($0.label).tag($0) }
                }
                Picker("衬线正文的西文字体", selection: $latinSerif) {
                    ForEach(LatinSerif.allCases) { Text($0.label).tag($0) }
                }
                ReplyTextView(text: String(localized: "**Ardelva** 会把回复排成适合阅读的样子：标题、列表、表格、`代码`和公式 $e^{i\\pi}+1=0$ 都能正确显示。"))
                    .padding(.vertical, 6)
            } header: {
                Text(String(localized: "settings.reading", defaultValue: "阅读")).appFont(.footnote)
            } footer: {
                Text("界面使用 Noto Sans，中文对应 Noto Sans SC；回复正文可选 Noto Serif（中文 Noto Serif SC）。字号跟随系统的「文字大小」设置。").appFont(.footnote)
            }
            Section {
                Toggle("自动朗读回复", isOn: Binding(get: { store.settings.autoReadReplies },
                                                set: { store.settings.ttsAutoRead = $0 }))
            } header: {
                Text("朗读").appFont(.footnote)
            } footer: {
                Text("打开后，正在查看的对话里助理的回复会边生成边读出来。声音在「外部服务 > 朗读」中选择；长按任意回复也可以选「朗读」。").appFont(.footnote)
            }
    }

    private var memorySection: some View {
            Section {
                NavigationLink { MemoryView() } label: {
                    LabeledContent("记忆", value: String(localized: "\(memory.personalMemories.count) 条"))
                }
            } header: {
                Text("记忆").appFont(.footnote)
            } footer: {
                // 这台设备上 App 的版本：版本号（构建号）· 提交 hash，和网页侧栏左下角的 hash 对照
                Text(Self.versionText).appFont(.footnote).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .center).padding(.top, 24)
            }
    }
}

// MARK: - 宽屏设置页（同 Claude）：左边分类，右边内容，字号小一号

enum SettingsPane: String, CaseIterable, Identifiable {
    case general, account, assistant, models, tools, connections, memory, about
    var id: String { rawValue }
    static let storageKey = "settings.pane"

    var title: LocalizedStringKey {
        switch self {
        case .general: return "通用"
        case .account: return "服务器与账号"
        case .assistant: return "助理"
        case .models: return "模型与服务"
        case .tools: return "工具"
        case .connections: return "连接与扩展"
        case .memory: return "记忆"
        case .about: return "关于"
        }
    }

    var icon: String {
        switch self {
        case .general: return "gearshape"
        case .account: return "person.crop.circle"
        case .assistant: return "sparkles"
        case .models: return "cpu"
        case .tools: return "wrench.and.screwdriver"
        case .connections: return "puzzlepiece.extension"
        case .memory: return "brain.head.profile"
        case .about: return "info.circle"
        }
    }
}

/// 设置的入口：手机上是一整页（左上角菜单）；iPad、Mac 是左右两栏
struct SettingsRoot: View {
    @Environment(\.horizontalSizeClass) private var hsize

    var body: some View {
        if hsize == .regular {
            SettingsSplitView()
        } else {
            NavigationStack { SettingsView().mainMenuButton(title: String(localized: "设置")) }
        }
    }
}

struct SettingsSplitView: View {
    @AppStorage(SettingsPane.storageKey) private var pane: SettingsPane = .general
    @Environment(CloudSession.self) private var cloud

    private var panes: [SettingsPane] {
        SettingsPane.allCases
    }

    private var shown: SettingsPane { panes.contains(pane) ? pane : .general }

    var body: some View {
        HStack(spacing: 0) {
            paneList
            Divider()
            NavigationStack {
                content
                    .scrollContentBackground(.hidden)
                    .frame(maxWidth: 720)
                    .frame(maxWidth: .infinity)
                    .navigationTitle(shown.title)
                    .navigationBarTitleDisplayMode(.inline)
            }
            .id(shown)
        }
        .background(Color(uiColor: .systemGroupedBackground))
        // Claude 的设置页字号比正文小一号
        .dynamicTypeSize(.small)
    }

    @ViewBuilder private var content: some View {
        switch shown {
        case .account: CloudSettingsView()
        case .memory: MemoryView()
        case .tools: ToolsView()
        default: SettingsView(pane: shown)
        }
    }

    private var paneList: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("设置")
                .appFont(.title3, .serif, weight: .semibold)
                .foregroundStyle(Theme.ink)
                .padding(.horizontal, 10).padding(.top, 18).padding(.bottom, 10)
            ForEach(panes) { p in paneRow(p) }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .frame(width: 210)
    }

    private func paneRow(_ p: SettingsPane) -> some View {
        let on = p == shown
        return Button { pane = p } label: {
            HStack(spacing: 10) {
                Image(systemName: p.icon)
                    .frame(width: 18)
                    .foregroundStyle(on ? Theme.ink : Theme.secondaryInk)
                Text(p.title)
                    .appFont(.subheadline, weight: on ? FontWeight.medium : nil)
                    .foregroundStyle(on ? Theme.ink : Theme.secondaryInk)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous).fill(on ? Color.primary.opacity(0.08) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

// MARK: - 服务商列表

struct ProviderListView: View {
    @Environment(AppStore.self) private var store
    @State private var editing: Provider?

    var body: some View {
        List {
            Section {
                ForEach(store.providers) { p in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(p.name)
                            Text("\(p.format.shortLabel) · \(p.model.isEmpty ? String(localized: "未设置模型") : p.model)")
                                .appFont(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if p.id == store.currentProvider?.id {
                            Image(systemName: "checkmark").foregroundStyle(.tint)
                        }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture {
                        store.selectedProviderID = p.id
                        store.save()
                    }
                    .swipeActions {
                        Button("删除", role: .destructive) { store.deleteProvider(p.id) }
                        Button("编辑") { editing = p }.tint(.blue)
                    }
                }
            } footer: {
                Text("轻点选择当前使用的服务商，左滑编辑或删除。右上角 + 可从模板添加：任何兼容 OpenAI 或 Anthropic 格式的服务都可以接入。").appFont(.footnote)
            }
        }
        .navigationTitle("模型服务")
        .toolbar {
            Menu {
                ForEach(Provider.presets, id: \.name) { preset in
                    Button(preset.name) { editing = preset }
                }
            } label: {
                Image(systemName: "plus")
            }
        }
        .sheet(item: $editing) { p in
            NavigationStack { ProviderEditView(original: p) }
        }
    }
}

// MARK: - 编辑服务商

struct ProviderEditView: View {
    @Environment(CloudSession.self) private var cloud
    private let savedProvider: Provider
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var draft: Provider
    @State private var apiKey: String
    @State private var models: [String] = []
    @State private var loadingModels = false
    @State private var message: String?

    init(original: Provider) {
        savedProvider = original
        _draft = State(initialValue: original)
        _apiKey = State(initialValue: Keychain.get(original.keychainKey) ?? "")
    }

    var body: some View {
        Form {
            Section {
                TextField("名称", text: $draft.name)
                Picker("接口格式", selection: $draft.format) {
                    ForEach(APIFormat.allCases) { Text($0.label).tag($0) }
                }
                TextField("Base URL", text: $draft.baseURL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("API Key", text: $apiKey)
                if savedProvider.baseURL != draft.baseURL && store.providers.contains(where: { $0.id == draft.id }) {
                    Text("更改地址会清除旧密钥。如需继续使用，请重新填写。").appFont(.footnote).foregroundStyle(.secondary)
                }
            } header: {
                Text("基本").appFont(.footnote)
            }

            Section {
                TextField("模型 ID", text: $draft.model)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button {
                    Task { await fetchModels() }
                } label: {
                    if loadingModels { ProgressView() } else { Text("从服务器获取模型列表") }
                }
                if !models.isEmpty {
                    Picker("选择模型", selection: $draft.model) {
                        ForEach(models, id: \.self) { Text($0).tag($0) }
                    }
                }
                // 0：不发送 max_tokens，由模型服务决定
                Stepper(value: $draft.maxTokens, in: 0...128000, step: 1024) {
                    if draft.maxTokens == 0 { Text("max_tokens：不限制") } else { Text("max_tokens：\(draft.maxTokens)") }
                }
                Toggle("流式输出", isOn: $draft.stream)
                Toggle("模型支持图片输入", isOn: Binding(get: { draft.supportsVision },
                                                    set: { draft.visionInput = $0 }))
            } header: {
                Text("模型").appFont(.footnote)
            } footer: {
                if let message { Text(message) } else {
                    Text("关闭图片输入后，照片和扫描件只发送 OCR 识别出的文字。Word / Excel / PPT / PDF 由服务器转成文字发送。")
                }
            }

            Section {
                Picker("思考强度", selection: $draft.effort) {
                    Text(draft.model.localizedCaseInsensitiveContains("inkling") ? LocalizedStringKey("默认（按问题自动）") : LocalizedStringKey("默认（不指定）")).tag("")
                    Text("按问题自动").tag("auto")
                    ForEach(["low", "medium", "high", "xhigh", "max"], id: \.self) { Text($0).tag($0) }
                }
            } footer: {
                Text("「按问题自动」由服务器根据每个问题选择：简单的问题少想、复杂的任务多想，回答更快。推理模型不指定时通常按 high 思考。不支持该参数的服务可能报 400，改回默认即可。").appFont(.footnote)
            }

            if draft.format == .anthropic {
                Section {
                    TextField("anthropic-version", text: $draft.anthropicVersion)
                        .textInputAutocapitalization(.never)
                    Picker("认证方式", selection: $draft.authStyle) {
                        Text("x-api-key").tag(AnthropicAuthStyle.xApiKey)
                        Text("Authorization: Bearer").tag(AnthropicAuthStyle.bearer)
                    }
                    Toggle("显示思考摘要（adaptive thinking）", isOn: $draft.thinkingSummary)
                    Toggle("拒答时自动回退模型（仅官方 API）", isOn: $draft.refusalFallback)
                    Toggle("服务端网页搜索 web_search", isOn: $draft.serverWebSearch)
                } header: {
                    Text("Anthropic 选项").appFont(.footnote)
                } footer: {
                    Text("第三方 Anthropic 兼容服务或旧模型可能不支持思考摘要、web_search 等参数，若报 400 错误请关闭。").appFont(.footnote)
                }
            }

            Section {
                TextEditor(text: $draft.extraHeaders)
                    .appFont(.caption, .mono)
                    .frame(minHeight: 60)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } header: {
                Text("额外请求头").appFont(.footnote)
            } footer: {
                Text("每行一个，格式：Header-Name: value。例如 OpenRouter 的 HTTP-Referer。").appFont(.footnote)
                if HeaderLines.looksSecret(draft.extraHeaders) {
                    Text("这里的内容会以明文同步到各设备，密钥请填在上面的 API Key 里").appFont(.footnote).foregroundStyle(.orange)
                }
            }
        }
        .onChange(of: draft.baseURL) { previous, _ in
            models = []
            if previous == savedProvider.baseURL,
               store.providers.contains(where: { $0.id == draft.id }),
               apiKey == Keychain.get(savedProvider.keychainKey) {
                apiKey = ""
            }
            message = nil
        }
        .navigationTitle(draft.name.isEmpty ? String(localized: "服务商") : draft.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button("保存") {
                    store.upsertProvider(draft, apiKey: apiKey.trimmingCharacters(in: .whitespacesAndNewlines))
                    dismiss()
                }
            }
        }
    }

    private func fetchModels() async {
        loadingModels = true
        defer { loadingModels = false }
        do {
            let target = draft
            let key = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
            let found: [String]
            if let api = cloud.api, store.providers.contains(where: { $0.id == target.id }),
               target.baseURL == savedProvider.baseURL, target.extraHeaders == savedProvider.extraHeaders,
               target.format == savedProvider.format, target.authStyle == savedProvider.authStyle,
               target.anthropicVersion == savedProvider.anthropicVersion,
               key == (Keychain.get(target.keychainKey) ?? "") {
                struct Query: Encodable { let id: UUID; let baseURL: String }
                struct Result: Decodable { let models: [String] }
                let result = try await api.request("POST", "/config/models",
                    body: Query(id: target.id, baseURL: target.baseURL), as: Result.self)
                guard cloud.isCurrent(api) else { return }
                found = result.models
            } else {
                found = try await ModelLister.list(target, key: key)
            }
            guard target == draft else { return }
            models = found
            message = String(localized: "获取到 \(models.count) 个模型（连接正常）")
            if draft.model.isEmpty, let first = models.first { draft.model = first }
        } catch {
            message = String(localized: "获取失败：\(error.localizedDescription)")
        }
    }
}

// MARK: - 语音识别 / 网页搜索服务

struct ServiceListView: View {
    let category: ServiceCategory
    @Environment(AppStore.self) private var store
    @State private var editing: ServiceConfig?

    var body: some View {
        List {
            Section {
                ForEach(store.servicesOf(category)) { svc in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(svc.name)
                            Text(svc.model.isEmpty ? svc.kind.label : "\(svc.kind.label) · \(svc.model)")
                                .appFont(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if svc.id == store.activeService(category)?.id {
                            Image(systemName: "checkmark").foregroundStyle(.tint)
                        }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { store.setActiveService(svc) }
                    .swipeActions {
                        Button("删除", role: .destructive) { store.deleteService(svc.id) }
                        Button("编辑") { editing = svc }.tint(.blue)
                    }
                }
            } footer: {
                Text(footer).appFont(.footnote)
            }
        }
        .overlay {
            if store.servicesOf(category).isEmpty {
                ContentUnavailableView("还没有\(category.title)服务", systemImage: "plus.circle",
                                       description: Text("点右上角 + 从模板添加"))
            }
        }
        .navigationTitle(category.title)
        .toolbar {
            Menu {
                ForEach(ServiceConfig.presets(for: category), id: \.name) { preset in
                    Button(preset.name) { editing = preset }
                }
            } label: {
                Image(systemName: "plus")
            }
        }
        .sheet(item: $editing) { svc in
            NavigationStack { ServiceEditView(original: svc) }
        }
    }

    private var footer: String {
        switch category {
        case .speech: return String(localized: "Apple 系统识别免费且边说边出字；云端服务录完后上传，通常更准，尤其是中英混说和专业词汇。")
        case .search: return String(localized: "助理通过 search_web 工具搜索；保存多个时，助理也可以指定用哪一个。")
        case .extract: return String(localized: "助理通过 fetch_webpage 读取网页。本机提取免费；遇到需要 JavaScript 的页面或反爬网站时，换用 Jina、Firecrawl 等服务效果更好。")
        case .maps: return String(localized: "用于搜索附近地点和查询地址。当前位置始终由手机定位获取；路程时间始终用 Apple 地图计算。")
        case .embedding: return String(localized: "把记忆、对话和文档变成向量，用于语义检索。更换后到 设置 > 记忆 > 记忆设置 中重建索引。")
        case .rerank: return String(localized: "对检索出的候选内容精排，决定最终放进对话的是哪几条。不配置也能用，但准确度会下降。")
        case .tts: return String(localized: "用于朗读回复和语音对话。Apple 系统朗读免费、不联网；OpenAI 兼容服务声音更自然，逐句请求音频。")
        }
    }
}

struct ServiceEditView: View {
    @Environment(AppStore.self) private var store
    @Environment(TTSPlayer.self) private var tts
    @Environment(\.dismiss) private var dismiss
    @State private var draft: ServiceConfig
    @State private var key: String
    @State private var testing = false
    @State private var testQuery = ""
    @State private var testResult: String?

    init(original: ServiceConfig) {
        _draft = State(initialValue: original)
        _key = State(initialValue: Keychain.get(original.keychainKey) ?? "")
    }

    private var kinds: [ServiceKind] { ServiceKind.allCases.filter { $0.category == draft.kind.category } }

    var body: some View {
        Form {
            Section {
                TextField("名称", text: $draft.name)
                Picker("类型", selection: $draft.kind) {
                    ForEach(kinds) { Text($0.label).tag($0) }
                }
                if draft.kind.usesBaseURL {
                    TextField("Base URL", text: $draft.baseURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if draft.kind.acceptsKey {
                    SecureField(draft.kind.needsKey ? LocalizedStringKey("API Key") : LocalizedStringKey("API Key（可选）"), text: $key)
                }
                if draft.kind.usesModel {
                    TextField("模型", text: $draft.model)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if draft.kind.category == .embedding {
                    Stepper(value: Binding(get: { draft.dimensions ?? 0 }, set: { draft.dimensions = $0 == 0 ? nil : $0 }),
                            in: 0...4096, step: 256) {
                        LabeledContent("保留维度", value: (draft.dimensions ?? 0) == 0 ? String(localized: "不截断") : "\(draft.dimensions!)")
                    }
                }
                if draft.kind.category == .embedding || draft.kind.category == .rerank {
                    Toggle("套用 Qwen3 检索指令模板", isOn: Binding(get: { draft.qwenTemplate ?? false },
                                                               set: { draft.qwenTemplate = $0 }))
                }
                if draft.kind.usesLanguage {
                    TextField("语言（留空自动）", text: $draft.language)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if draft.kind.usesVoice {
                    TextField("声音（voice），例如 alloy", text: Binding(get: { draft.voice ?? "" },
                                                                    set: { draft.voice = $0 }))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if draft.kind == .appleTTS {
                    Picker("声音", selection: $draft.model) {
                        Text("自动").tag("")
                        ForEach(appleVoices, id: \.identifier) { v in
                            Text(Self.voiceLabel(v)).tag(v.identifier)
                        }
                    }
                }
            } footer: {
                Text(draft.kind.hint).appFont(.footnote)
            }

            if draft.kind == .openaiTranscription {
                Section {
                    Toggle("实时识别", isOn: Binding(get: { draft.realtime != false }, set: { draft.realtime = $0 }))
                    if draft.realtime != false {
                        Picker("灰字间隔", selection: Binding(get: { draft.realtimeChunkSec ?? 2 }, set: { draft.realtimeChunkSec = $0 })) {
                            ForEach([2, 3, 4, 5], id: \.self) { n in Text("\(n) 秒").tag(n) }
                        }
                    }
                } footer: {
                    Text(draft.realtime != false
                         ? LocalizedStringKey("实时识别每隔几秒出一段灰字。越短出字越快，但错字、漏字会多一些")
                         : LocalizedStringKey("听写时边说边出灰字，需要识别服务有实时接口（例如 vLLM 部署的 Qwen3-ASR）。关掉后灰字改用整段识别的回显"))
                        .appFont(.footnote)
                }
            }

            if draft.kind.acceptsKey {
                Section {
                    TextEditor(text: $draft.extraHeaders)
                        .appFont(.caption, .mono)
                        .frame(minHeight: 50)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("额外请求头（每行 Header: value）").appFont(.footnote)
                } footer: {
                    if HeaderLines.looksSecret(draft.extraHeaders) {
                        Text("这里的内容会以明文同步到各设备，密钥请填在上面的 API Key 里").appFont(.footnote).foregroundStyle(.orange)
                    }
                }
            }

            if Self.testable.contains(draft.kind.category) {
                Section {
                    TextField(testPlaceholder, text: $testQuery)
                        .textInputAutocapitalization(.never)
                    Button {
                        Task { await testSearch() }
                    } label: {
                        if testing { ProgressView() } else { Text(draft.kind.category == .tts ? LocalizedStringKey("试听") : LocalizedStringKey("测试")) }
                    }
                    .disabled(testing || (testQuery.isEmpty && draft.kind.category != .tts))
                    if draft.kind.category == .tts && tts.isSpeaking {
                        Button("停止朗读", role: .destructive) { tts.stop() }
                    }
                    if let testResult {
                        Text(testResult).appFont(.caption).textSelection(.enabled)
                    }
                } header: {
                    Text("测试").appFont(.footnote)
                }
            }
        }
        .navigationTitle(draft.name.isEmpty ? draft.kind.category.title : draft.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button("保存") {
                    store.upsertService(draft, key: key.trimmingCharacters(in: .whitespacesAndNewlines))
                    dismiss()
                }
                .disabled(draft.name.isEmpty)
            }
        }
    }

    /// 能在这里测试的服务（其余的由服务器调用）
    static let testable: Set<ServiceCategory> = [.extract, .maps, .tts]

    /// Apple 系统朗读可选的声音：按填写的语言筛选，没填时列出中文和英文
    private var appleVoices: [AVSpeechSynthesisVoice] {
        let lang = draft.language.trimmingCharacters(in: .whitespaces).lowercased()
        let prefixes: [String]
        if lang.isEmpty {
            prefixes = ["zh", "en"]
        } else {
            prefixes = [String(lang.split(whereSeparator: { $0 == "-" || $0 == "_" }).first ?? Substring(lang))]
        }
        return AVSpeechSynthesisVoice.speechVoices()
            .filter { v in prefixes.contains { v.language.lowercased().hasPrefix($0) } }
            .sorted { ($0.language, $0.name) < ($1.language, $1.name) }
    }

    static func voiceLabel(_ v: AVSpeechSynthesisVoice) -> String {
        var s = "\(v.name)（\(v.language)）"
        switch v.quality {
        case .enhanced: s += String(localized: " · 增强")
        case .premium: s += String(localized: " · 高级")
        default: break
        }
        return s
    }

    private var testPlaceholder: String {
        switch draft.kind.category {
        case .extract: return String(localized: "网址，例如 https://example.com")
        case .maps: return String(localized: "地点，例如 天安门 或 咖啡")
        case .tts: return String(localized: "朗读内容（留空读示例句）")
        default: return String(localized: "关键词，例如 今天的科技新闻")
        }
    }

    private func testSearch() async {
        testing = true
        defer { testing = false }
        let k = key.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            switch draft.kind.category {
            case .extract:
                var s = testQuery.trimmingCharacters(in: .whitespaces)
                if !s.hasPrefix("http") { s = "https://" + s }
                guard let url = URL(string: s) else { testResult = String(localized: "网址无效"); return }
                let page = try await WebExtractClient.extract(url, cfg: draft, key: k)
                let pageTitle = page.title ?? String(localized: "无")
                testResult = String(localized: "成功，\(page.content.count) 字\n标题：\(pageTitle)") + "\n\n" + String(page.content.prefix(300))
            case .tts:
                let q = testQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                let text = q.isEmpty ? String(localized: "你好，我是 Ardelva。今天有什么可以帮你的？") : q
                testResult = try await tts.test(text, config: draft, key: k)
            case .maps:
                let places = try await MapsClient.geocode(testQuery, cfg: draft, key: k)
                testResult = places.isEmpty ? String(localized: "没有结果") : String(localized: "成功：") + "\n" + places.prefix(3).enumerated().map { $1.line($0 + 1) }.joined(separator: "\n")
            default:
                break
            }
        } catch {
            testResult = String(localized: "失败：\(error.localizedDescription)")
        }
    }
}

// MARK: - 在网页上改的设置

/// 设置里的一行：点了向服务器要一次性跳转链接（/api/handoff），在 Safari 视图里打开网页设置的那一节，已是登录状态。
/// 用 Safari 视图而不是 WKWebView：Google 不允许在 App 内嵌网页里登录授权
struct WebSettingsRow: View {
    let title: LocalizedStringKey
    let systemImage: String
    /// 网页设置页的分节（mail、calendar…）
    let section: String
    @Environment(CloudSession.self) private var cloud
    @State private var page: WebPage?
    @State private var busy = false
    @State private var errorText: String?

    struct WebPage: Identifiable { let url: URL; var id: String { url.absoluteString } }

    var body: some View {
        Button {
            Task { await open() }
        } label: {
            HStack {
                Label(title, systemImage: systemImage)
                Spacer()
                if busy { ProgressView() } else {
                    Image(systemName: "arrow.up.forward.square").foregroundStyle(.tertiary).imageScale(.small)
                }
            }
            .contentShape(Rectangle())
        }
        .foregroundStyle(.primary)
        .disabled(busy)
        .sheet(item: $page) { p in SafariView(url: p.url).ignoresSafeArea() }
        .alert("打不开网页设置", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好") { errorText = nil }
        } message: {
            Text(errorText ?? "")
        }
    }

    private func open() async {
        guard let api = cloud.api else { return }
        busy = true
        defer { busy = false }
        struct B: Encodable { var path: String }
        struct R: Decodable { var url: String }
        do {
            let r = try await api.request("POST", "/handoff", body: B(path: "/settings?embed=1#\(section)"), as: R.self)
            guard let u = URL(string: r.url) else { return }
            #if targetEnvironment(macCatalyst)
            // Mac 上没有 Safari 视图：在默认浏览器里打开
            await UIApplication.shared.open(u)
            #else
            page = WebPage(url: u)
            #endif
        } catch {
            errorText = error.localizedDescription
        }
    }
}

#if targetEnvironment(macCatalyst)
private struct SafariView: View {
    let url: URL
    var body: some View { EmptyView() }
}
#else
private struct SafariView: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> SFSafariViewController {
        let c = SFSafariViewController.Configuration()
        c.barCollapsingEnabled = true
        let vc = SFSafariViewController(url: url, configuration: c)
        vc.dismissButtonStyle = .done
        return vc
    }
    func updateUIViewController(_ vc: SFSafariViewController, context: Context) {}
}
#endif


/// 额外请求头里像是放了密钥的（Authorization、*-Key、*Token* 等）：提醒改填到 Key 里（Key 单独加密保存，不随配置明文同步）
enum HeaderLines {
    static func looksSecret(_ text: String) -> Bool {
        text.split(separator: "\n").contains { line in
            guard let name = line.split(separator: ":", maxSplits: 1).first?.trimmingCharacters(in: .whitespaces).lowercased(), !name.isEmpty else { return false }
            return name == "authorization" || name == "cookie" || name.contains("key") || name.contains("token") || name.contains("secret") || name.contains("password")
        }
    }
}
