import Foundation

/// 网络同步失败（笔记、对话列表、记忆）：界面上不提示，后台按退避间隔自动重试；
/// 失败次数和最近一次的原因记在本机，在「运行统计」里看
@MainActor
@Observable
final class SyncFailures {
    static let shared = SyncFailures()

    enum Kind: String, CaseIterable {
        case notes, conversations, memory

        var label: String {
            switch self {
            case .notes: return String(localized: "笔记")
            case .conversations: return String(localized: "对话列表")
            case .memory: return String(localized: "记忆")
            }
        }
    }

    private static let key = "syncFailures"
    private(set) var counts: [String: Int] = [:]
    private(set) var lastAt: Date?
    private(set) var lastReason: String?
    /// 统计从什么时候开始（上次清零）
    private(set) var since: Date

    private init() {
        let d = UserDefaults.standard.dictionary(forKey: Self.key) ?? [:]
        counts = d["counts"] as? [String: Int] ?? [:]
        lastAt = d["lastAt"] as? Date
        lastReason = d["lastReason"] as? String
        since = d["since"] as? Date ?? Date()
    }

    var total: Int { counts.values.reduce(0, +) }
    func count(_ k: Kind) -> Int { counts[k.rawValue] ?? 0 }

    /// 记一次失败；取消（离开页面、重新发起）不算
    func record(_ k: Kind, _ error: Error) {
        if error is CancellationError || (error as? URLError)?.code == .cancelled { return }
        counts[k.rawValue, default: 0] += 1
        lastAt = Date()
        lastReason = "\(k.label)：\(error.localizedDescription)"
        save()
    }

    func reset() {
        counts = [:]
        lastAt = nil
        lastReason = nil
        since = Date()
        save()
    }

    private func save() {
        var d: [String: Any] = ["counts": counts, "since": since]
        if let lastAt { d["lastAt"] = lastAt }
        if let lastReason { d["lastReason"] = lastReason }
        UserDefaults.standard.set(d, forKey: Self.key)
    }

    /// 连续第 n 次失败后多久重试：5 秒、15 秒、45 秒……最多 5 分钟
    static func backoff(_ n: Int) -> Double {
        min(300, 5 * pow(3, Double(max(0, n - 1))))
    }
}
