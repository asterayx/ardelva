import Foundation

/// 整屏网页里「一打开就取一整份」的几页（记忆、定时任务）：数据只在服务器上，每次打开都要等一趟网络，外网常要大半秒，这段时间是空白。
/// 这里记着这次运行里上一次取到的内容：再打开时先给网页它，同时照常去服务器取；取回来不一样就让网页重新读一次（和服务器推来变化时走同一条路）。
/// 只用来先显示，不参与写入：提交修改时服务器按版本号核对。只放在内存里，换了账号、有过修改就作废。
struct ScreenCache {
    /// 记哪些地址，以及变了时告诉网页的是哪一类（screen.tsx 的 CHANGED）
    static let kinds = ["/memory": "memory", "/tasks": "tasks"]

    private var owner = ""
    private var bodies: [String: String] = [:]
    /// 改过几次（开始提交、提交完各算一次）：取数期间变了，取回来的可能是修改之前的，不能用
    private(set) var writes = 0

    func body(_ path: String, owner: String) -> String? { owner == self.owner ? bodies[path] : nil }

    mutating func keep(_ body: String, path: String, owner: String, since: Int) {
        guard since == writes, Self.kinds[path] != nil else { return }
        if owner != self.owner { bodies = [:]; self.owner = owner }
        bodies[path] = body
    }

    mutating func wrote() {
        writes += 1
        bodies = [:]
    }
}

/// 一屏网页的请求：按上面的规则回答，其余原样转给服务器
@MainActor final class ScreenReads {
    typealias Reply = (status: Int, body: String, base64: Bool)
    static var cache = ScreenCache()

    private let changed: (String) -> Void
    /// 每个地址这一屏取过几次：先给了旧内容、正在后台取的时候网页又自己取了一次，后台那份就不用了
    private var gets: [String: Int] = [:]
    /// 后台取回来的新内容，等网页来读
    private var fresh: [String: (body: String, writes: Int)] = [:]

    init(changed: @escaping (String) -> Void) { self.changed = changed }

    func answer(method: String, path: String, owner: String, send: @escaping () async -> Reply) async -> Reply {
        guard method == "GET" else {
            Self.cache.wrote()
            defer { Self.cache.wrote() }
            return await send()
        }
        guard let kind = ScreenCache.kinds[path] else { return await send() }
        let n = (gets[path] ?? 0) + 1, writes = Self.cache.writes
        gets[path] = n
        if let f = fresh.removeValue(forKey: path), f.writes == writes { return (200, f.body, false) }
        if n == 1, let old = Self.cache.body(path, owner: owner) {
            Task {
                let r = await send()
                guard gets[path] == n, Self.cache.writes == writes else { return }
                if r.status == 200, !r.base64 {
                    Self.cache.keep(r.body, path: path, owner: owner, since: writes)
                    if r.body == old { return }
                    fresh[path] = (r.body, writes)
                }
                // 没取到（断网、登录失效）也让网页再读一次：照常显示出错原因，不让人以为看到的是最新的
                changed(kind)
            }
            return (200, old, false)
        }
        let r = await send()
        if r.status == 200, !r.base64 { Self.cache.keep(r.body, path: path, owner: owner, since: writes) }
        return r
    }
}
