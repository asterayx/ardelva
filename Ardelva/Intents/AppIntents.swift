import AppIntents
import Foundation

/// 快捷指令 / Siri：翻译文本。不打开 App，直接返回译文，可以接在其他快捷指令后面。
struct TranslateTextIntent: AppIntent {
    static var title: LocalizedStringResource = "翻译文本"
    static var description = IntentDescription("用你在 Ardelva 里配置的大模型翻译一段文字。")

    @Parameter(title: "文本", inputOptions: String.IntentInputOptions(multiline: true))
    var text: String

    @Parameter(title: "目标语言", default: .auto)
    var target: TargetLanguageEntity

    static var parameterSummary: some ParameterSummary {
        Summary("把 \(\.$text) 翻译成 \(\.$target)")
    }

    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        guard let cfg = SharedConfig.load(), let p = cfg.translateProvider else { throw SharedConfigError.notConfigured }
        let out = try await Translator.translate(text, target: TranslateLanguage.find(target.rawValue),
                                                 provider: p, apiKey: Keychain.get(p.keychainKey) ?? "")
        return .result(value: out, dialog: IntentDialog(stringLiteral: out))
    }
}

/// 快捷指令 / Siri：问一个问题（不调用工具，直接回答）
struct AskAssistantIntent: AppIntent {
    static var title: LocalizedStringResource = "问助理"
    static var description = IntentDescription("向大模型提一个问题并返回回答（不使用工具）。需要日历、提醒等操作时请打开 App。")

    @Parameter(title: "问题", inputOptions: String.IntentInputOptions(multiline: true))
    var question: String

    func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        guard let cfg = SharedConfig.load(), let p = cfg.currentProvider else { throw SharedConfigError.notConfigured }
        let out = try await QuickAsk.ask(question, provider: p, apiKey: Keychain.get(p.keychainKey) ?? "")
        return .result(value: out, dialog: IntentDialog(stringLiteral: out))
    }
}

enum TargetLanguageEntity: String, AppEnum {
    case auto, zhHans = "zh-Hans", zhHant = "zh-Hant", en, ja, ko, fr, de, es, ru

    static var typeDisplayRepresentation: TypeDisplayRepresentation = "目标语言"
    static var caseDisplayRepresentations: [TargetLanguageEntity: DisplayRepresentation] = [
        .auto: "自动（中↔英）", .zhHans: "简体中文", .zhHant: "繁體中文", .en: "英语", .ja: "日语",
        .ko: "韩语", .fr: "法语", .de: "德语", .es: "西班牙语", .ru: "俄语",
    ]
}

struct AssistantShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: TranslateTextIntent(),
                    phrases: ["用\(.applicationName)翻译", "\(.applicationName)翻译"],
                    shortTitle: "翻译文本", systemImageName: "character.bubble")
        AppShortcut(intent: AskAssistantIntent(),
                    phrases: ["问\(.applicationName)", "用\(.applicationName)提问"],
                    shortTitle: "问助理", systemImageName: "sparkles")
    }
}
