import Foundation

/// 扩展和快捷指令只读的配置：直接从共享的 state.json 里解出服务商和设置。
/// 扩展绝不写 state.json，避免覆盖主 App 的数据。
struct SharedConfig: Decodable {
    var providers: [Provider]
    var selectedProviderID: UUID?
    var settings: AppSettings?
    var services: [ServiceConfig]?
    var activeServiceIDs: [String: UUID]?

    func activeService(_ c: ServiceCategory) -> ServiceConfig? {
        let list = (services ?? []).filter { $0.kind.category == c }
        return list.first { $0.id == activeServiceIDs?[c.rawValue] } ?? list.first
    }

    static func load() -> SharedConfig? {
        guard let d = try? Data(contentsOf: AppGroup.stateURL) else { return nil }
        return try? JSONDecoder().decode(SharedConfig.self, from: d)
    }

    var currentProvider: Provider? {
        providers.first { $0.id == selectedProviderID } ?? providers.first
    }

    var translateProvider: Provider? {
        providers.first { $0.id == settings?.translateProviderID } ?? currentProvider
    }
}

enum SharedConfigError: LocalizedError {
    case notConfigured
    var errorDescription: String? {
        String(localized: "还没有可用的模型服务。请先打开「Ardelva」App，在 设置 > 模型服务 中添加服务商并填写 API Key。")
    }
}
