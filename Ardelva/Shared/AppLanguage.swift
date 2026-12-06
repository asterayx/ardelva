import Foundation

// 界面语言：中文（开发语言，界面文字直接写中文，英文在 en.lproj/Localizable.strings 里按中文原文查）/ English。
// 语言属于账号（AppSettings.language，云端模式下各设备同步）；iOS 的界面语言在启动时决定，
// 所以切换时写进本 App 的 AppleLanguages，重新打开 App 后生效（系统「设置 → Ardelva → 语言」也能改）。
enum AppLanguage: String, CaseIterable, Identifiable {
    case zh, en
    var id: String { rawValue }
    var label: String { self == .zh ? "中文" : "English" }

    /// 现在界面用的语言
    static var current: AppLanguage {
        Bundle.main.preferredLocalizations.first?.hasPrefix("en") == true ? .en : .zh
    }

    /// 下次启动用这种语言；返回是否需要重新打开 App 才能生效
    @discardableResult
    static func apply(_ code: String?) -> Bool {
        guard let l = AppLanguage(rawValue: code ?? "") else { return false }
        let want = l == .en ? "en" : "zh-Hans"
        if UserDefaults.standard.stringArray(forKey: "AppleLanguages")?.first != want {
            UserDefaults.standard.set([want], forKey: "AppleLanguages")
        }
        return current != l
    }
}
