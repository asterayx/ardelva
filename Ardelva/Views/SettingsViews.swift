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
    static let localCommit: String? = {
        let info = Bundle.main.object(forInfoDictionaryKey: "ArdelvaCommit") as? String
        if let hash = shortCommit(info) { return hash }
        guard let file = Bundle.main.url(forResource: "ArdelvaCommit", withExtension: "txt") else { return nil }
        return shortCommit(try? String(contentsOf: file, encoding: .utf8))
    }()

    static func shortCommit(_ value: String?) -> String? {
        guard let hash = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              (7...64).contains(hash.count), hash.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return nil }
        return String(hash.prefix(7))
    }

    static var versionNumber: String {
        let info = Bundle.main.infoDictionary ?? [:]
        return "\(info["CFBundleShortVersionString"] as? String ?? "") (\(info["CFBundleVersion"] as? String ?? ""))"
    }

    static var versionText: String {
        "Ardelva " + versionNumber + (localCommit.map { " · " + $0 } ?? "")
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
        Form { Group {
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
        }.listRowBackground(Theme.surface)
        }.canvasBackground()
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
            AccountConfigRow(title: "当前服务商", systemImage: "cpu", section: "providers",
                           value: store.currentProvider?.name ?? String(localized: "未设置"))
        } header: {
            Text("模型服务").appFont(.footnote)
        }
        Section {
            ForEach(ServiceCategory.allCases) { category in
                ServiceSettingsRow(category: category)
            }
        } header: {
            Text("外部服务").appFont(.footnote)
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
                Text("界面使用 Noto Sans，中文用系统的苹方；回复正文可选 Noto Serif（中文 Noto Serif SC）。字号跟随系统的「文字大小」设置。").appFont(.footnote)
            }
            Section {
                Toggle("自动朗读回复", isOn: Binding(get: { store.settings.autoReadReplies },
                                                set: { store.settings.ttsAutoRead = $0 }))
                if let service = store.activeService(.tts) {
                    DeviceVoiceSettings(service: service).id(service.id)
                }
            } header: {
                Text("朗读").appFont(.footnote)
            } footer: {
                Text("打开后，正在查看的对话里助理的回复会边生成边读出来。朗读服务在「外部服务 > 朗读」中选择。长按任意回复也可以选「朗读」。").appFont(.footnote)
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
        .background(Theme.canvas)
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

/// Reuse the bundled Web editor. Configuration writes go through CloudBridge.
struct AccountConfigRow: View {
    let title: LocalizedStringKey
    let systemImage: String
    let section: String
    let value: String
    @Environment(CloudSession.self) private var cloud

    var body: some View {
        NavigationLink {
            WebScreenView(path: "/settings/" + section)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .onDisappear { Task { await cloud.syncConfig(force: true) } }
        } label: {
            Label {
                LabeledContent(title, value: value)
            } icon: {
                Image(systemName: systemImage)
            }
        }
    }
}

/// 账号配置只在 Web 修改。这里展示服务器同步回来的选择。
struct ServiceSettingsRow: View {
    let category: ServiceCategory
    @Environment(AppStore.self) private var store

    var body: some View {
        let fallback = category == .search && store.usesDefaultSearch
            ? String(localized: "默认搜索") : String(localized: "未设置")
        AccountConfigRow(title: LocalizedStringKey(category.title), systemImage: category.icon,
                       section: "services/" + category.rawValue,
                       value: store.activeService(category)?.name ?? fallback)
    }
}

/// 系统声音在本机选择，云端试听使用账号的服务 ID。
private struct DeviceVoiceSettings: View {
    let service: ServiceConfig
    @Environment(TTSPlayer.self) private var tts
    @AppStorage(TTSPlayer.deviceVoiceKey) private var voice = ""
    @State private var testing = false
    @State private var error: String?

    var body: some View {
        if service.kind == .appleTTS {
            Picker("声音", selection: $voice) {
                Text("自动").tag("")
                ForEach(AVSpeechSynthesisVoice.speechVoices().sorted { ($0.language, $0.name) < ($1.language, $1.name) }, id: \.identifier) { v in
                    Text("\(v.name)（\(v.language)）").tag(v.identifier)
                }
            }
        }
        if tts.isSpeaking {
            Button("停止朗读") { tts.stop() }
        } else {
            Button("试听") {
                error = nil
                testing = true
                Task {
                    defer { testing = false }
                    do {
                        _ = try await tts.test(String(localized: "你好，我是 Ardelva。今天有什么可以帮你的？"), config: service)
                    } catch is CancellationError {
                    } catch { self.error = error.localizedDescription }
                }
            }
            .disabled(testing)
        }
        if let error { Text(error).appFont(.footnote) }
    }
}

// MARK: - 在网页上改的设置

/// 设置里的一行：点了向服务器要一次性跳转链接（/api/handoff），在 Safari 视图里打开网页设置的那一节，已是登录状态。
/// Safari 视图兼容 Google 登录授权。Mac 使用默认浏览器。
struct WebSettingsRow: View {
    let title: LocalizedStringKey
    let systemImage: String
    /// 网页设置页的分节（mail、calendar…）
    let section: String
    @Environment(\.scenePhase) private var phase
    @State private var awaitingReturn = false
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
        .disabled(busy || !cloud.isSignedIn)
        .sheet(item: $page, onDismiss: refresh) { p in SafariView(url: p.url).ignoresSafeArea() }
        #if targetEnvironment(macCatalyst)
        .onChange(of: phase) { _, next in
            if next == .active && awaitingReturn { refresh() }
        }
        #endif
        .alert("打不开网页设置", isPresented: Binding(get: { errorText != nil }, set: { if !$0 { errorText = nil } })) {
            Button("好") { errorText = nil }
        } message: {
            Text(errorText ?? "")
        }
    }

    private func refresh() {
        awaitingReturn = false
        guard cloud.isSignedIn else { return }
        Task { await cloud.syncConfig(force: true) }
    }

    private func open() async {
        guard let api = cloud.api else { return }
        busy = true
        defer { busy = false }
        struct B: Encodable { var path: String }
        struct R: Decodable { var url: String }
        do {
            let r = try await api.request("POST", "/handoff", body: B(path: "/settings?embed=1#\(section)"), as: R.self)
            guard cloud.isCurrent(api) else { return }
            guard let u = URL(string: r.url), let base = URL(string: api.base),
                  u.scheme == base.scheme, u.host == base.host, u.port == base.port,
                  u.user == nil, u.password == nil, u.path == "/auth/handoff" else { throw URLError(.badURL) }
            #if targetEnvironment(macCatalyst)
            // Mac 上没有 Safari 视图：在默认浏览器里打开
            awaitingReturn = true
            if !(await UIApplication.shared.open(u)) {
                awaitingReturn = false
                throw URLError(.cannotOpenFile)
            }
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
