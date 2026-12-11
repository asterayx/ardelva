import Foundation

/// 按行的三方合并、把冲突副本并回原文。规则只有一份：服务器 server/src/notes/merge.ts，由 JSCore 运行（merge.*）。
/// 测试：server/test/note-sync.test.ts、server/test/core-jsc.test.ts
enum NoteMerge {
    /// 一处改动：把 base 的 [start, end) 行换成 lines
    struct Hunk: Decodable { var start: Int; var end: Int; var lines: [String] }

    /// a → b 的改动
    static func diff(_ a: [String], _ b: [String]) -> [Hunk] {
        JSCore.call("merge.diff", a, b) ?? []
    }

    /// 三方合并。ours、theirs 都从 base 改来；两边改了同一处（或紧挨着）时为 nil
    static func merge3(base: String, ours: String, theirs: String) -> String? {
        JSCore.call("merge.merge3", base, ours, theirs)
    }

    private struct Copy: Encodable { var path: String; var content: String }

    /// 把几份冲突副本并回原文：同一处取写得最完整的版本，副本里多出来的补进原文，原文里有的不删
    static func absorbCopies(_ original: String, _ copies: [(path: String, content: String)]) -> String {
        JSCore.call("merge.absorbCopies", original, copies.map { Copy(path: $0.path, content: $0.content) }) ?? original
    }
}
