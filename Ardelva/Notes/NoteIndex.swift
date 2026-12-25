import Foundation

/// 笔记正文的后台索引：搜索、反向链接、全部标签都从这里查，读盘和比较不占主线程。
///
/// 每篇笔记按修改时间缓存三样东西：小写的正文（搜索用，总量有上限）、标签、链接到的目标。
/// 没改过的笔记再查时不再读盘；改过的那几篇在下一次查询时重读。
/// 只用 Foundation，可以在 Linux 上编译、测试（见 Package.swift）。
actor NoteIndex {
    /// 文件夹里的一个文件（NotesStore.Item 里索引要用的那几项）
    struct File: Sendable, Hashable {
        var path: String
        var isMarkdown: Bool
        var modified: Date

        init(path: String, isMarkdown: Bool, modified: Date) {
            self.path = path
            self.isMarkdown = isMarkdown
            self.modified = modified
        }
    }

    struct SearchHit: Identifiable, Sendable, Equatable {
        var path: String
        var snippet: String
        var id: String { path }
    }

    struct Backlink: Identifiable, Sendable, Equatable {
        var path: String
        var lines: [String]
        var id: String { path }
    }

    private struct Entry {
        var modified: Date
        /// 小写的正文；超过缓存上限时按 LRU 淘汰最久未用的条目
        var lower: String?
        var lastUsed: UInt64
        var tags: [String]
        /// 正文里 [[链接]] 的目标（没有链接时为空，反向链接可以直接跳过这一篇）
        var links: [String]
        /// 预计算的 linkKey 集合，反向链接查询 O(1) 跳过不相关笔记
        var linkKeys: Set<String>
    }

    private let root: URL
    /// 缓存的小写正文最多占多少个 UTF-8 字节（约 24 MB：一万篇两千字的笔记以内都能全部缓存）
    private let textBudget: Int
    private var entries: [String: Entry] = [:]
    private var cachedBytes = 0
    private var useClock: UInt64 = 0

    init(root: URL, textBudget: Int = 24 << 20) {
        self.root = root
        self.textBudget = textBudget
    }

    /// 换了账号、整个文件夹被替换时清空
    func reset() {
        entries.removeAll()
        cachedBytes = 0
        useClock = 0
    }

    // MARK: 查询

    /// 每篇笔记的标签（NotesStore 拿去算「全部标签」和某个标签下的笔记）
    func tags(in files: [File]) -> [String: [String]] {
        prune(files)
        var out: [String: [String]] = [:]
        for f in files where f.isMarkdown {
            if Task.isCancelled { break }
            let t = entry(f).tags
            if !t.isEmpty { out[f.path] = t }
        }
        return out
    }

    /// 路径或正文包含每一个词的文件，路径命中的排前面，最多 limit 个
    func search(_ query: String, in files: [File], limit: Int = 50) -> [SearchHit] {
        let words = query.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !words.isEmpty else { return [] }
        prune(files)
        var scored: [(path: String, score: Int, markdown: Bool)] = []
        for f in files {
            if Task.isCancelled { return [] }
            let lowerPath = f.path.lowercased()
            let lower = f.isMarkdown ? lowerText(f) : ""
            guard words.allSatisfy({ lowerPath.contains($0) || lower.contains($0) }) else { continue }
            scored.append((f.path, words.reduce(0) { $0 + (lowerPath.contains($1) ? 10 : 1) }, f.isMarkdown))
        }
        // 分数相同的保持文件夹里的顺序；只给排在前面的那些读原文、截片段
        let top = scored.enumerated().sorted { $0.element.score != $1.element.score ? $0.element.score > $1.element.score : $0.offset < $1.offset }
            .prefix(limit).map(\.element)
        return top.map { hit in
            SearchHit(path: hit.path, snippet: hit.markdown ? Self.snippet(read(hit.path), word: words[0]) : "")
        }
    }

    /// 哪些笔记链接到了 path（笔记或附件）
    func backlinks(to path: String, in files: [File]) -> [Backlink] {
        prune(files)
        let notes = files.filter(\.isMarkdown)
        let key = NotePaths.linkKey(path)
        // 附件：按全部附件的路径解析链接（[[x.html]]、![[图.png]]）
        let isNote = path.lowercased().hasSuffix(".md")
        let targets = isNote ? notes.map(\.path) : files.filter { !$0.isMarkdown }.map(\.path)
        var out: [Backlink] = []
        for f in notes where f.path != path {
            if Task.isCancelled { return [] }
            let e = entry(f)
            guard e.linkKeys.contains(key) else { continue }
            let hits = e.links.filter { NotePaths.linkKey($0) == key && NotePaths.resolve($0, in: targets, from: f.path) == path }
            guard !hits.isEmpty else { continue }
            let lines = read(f.path).split(separator: "\n").map(String.init).filter { l in hits.contains { l.contains($0) } }
            out.append(Backlink(path: f.path, lines: Array(lines.map { $0.trimmingCharacters(in: .whitespaces) }.prefix(3))))
        }
        return out
    }

    /// 命中的词前后各取一点正文；没命中（只有路径命中）时取开头
    static func snippet(_ text: String, word: String) -> String {
        var snippet = String(text.prefix(100))
        if let r = text.range(of: word, options: .caseInsensitive) {
            let start = text.index(r.lowerBound, offsetBy: -30, limitedBy: text.startIndex) ?? text.startIndex
            let end = text.index(r.upperBound, offsetBy: 70, limitedBy: text.endIndex) ?? text.endIndex
            snippet = (start > text.startIndex ? "…" : "") + text[start..<end]
        }
        // 列表里只显示文字：去掉行首的 #、>、列表符号，和 **、`、[[ ]] 这些标记
        for (pattern, with) in Self.snippetMarks {
            snippet = snippet.replacingOccurrences(of: pattern, with: with, options: .regularExpression)
        }
        return snippet.trimmingCharacters(in: .whitespaces)
    }

    private static let snippetMarks: [(String, String)] = [
        ("(?m)^\\s{0,3}(?:#{1,6}|>|[-*+](?: \\[.\\])?)\\s+", ""),
        ("\\*\\*|__|~~|==|`|\\[\\[|\\]\\]", ""),
        ("\\s+", " "),
    ]

    // MARK: 缓存

    private func read(_ path: String) -> String {
        (try? String(contentsOf: root.appendingPathComponent(path), encoding: .utf8)) ?? ""
    }

    private func nextTick() -> UInt64 {
        useClock &+= 1
        return useClock
    }

    /// 这篇笔记的缓存；没有或者改过了就重读
    private func entry(_ f: File) -> Entry {
        if let e = entries[f.path], e.modified == f.modified { return e }
        return load(f).entry
    }

    private func lowerText(_ f: File) -> String {
        if var e = entries[f.path], e.modified == f.modified {
            e.lastUsed = nextTick()
            if let lower = e.lower {
                entries[f.path] = e
                return lower
            }
            let lower = read(f.path).lowercased()
            let size = lower.utf8.count
            if size <= textBudget {
                evictToFit(size, excluding: f.path)
                e.lower = lower
                cachedBytes += size
                entries[f.path] = e
            }
            return lower
        }
        return load(f).lower
    }

    private func evictToFit(_ needed: Int, excluding keepPath: String) {
        guard cachedBytes + needed > textBudget else { return }
        let victims = entries
            .filter { $0.key != keepPath && $0.value.lower != nil }
            .sorted { $0.value.lastUsed < $1.value.lastUsed }
        for (path, _) in victims {
            guard cachedBytes + needed > textBudget else { break }
            if let text = entries[path]?.lower {
                cachedBytes -= text.utf8.count
                entries[path]?.lower = nil
            }
        }
    }

    private func load(_ f: File) -> (entry: Entry, lower: String) {
        if let old = entries[f.path]?.lower { cachedBytes -= old.utf8.count }
        let text = read(f.path)
        let lower = text.lowercased()
        let size = lower.utf8.count
        var keep = false
        if size <= textBudget {
            evictToFit(size, excluding: f.path)
            keep = cachedBytes + size <= textBudget
            if keep { cachedBytes += size }
        }
        let links = text.contains("[[") ? NotePaths.parseLinks(text).map(\.target) : []
        let e = Entry(
            modified: f.modified,
            lower: keep ? lower : nil,
            lastUsed: nextTick(),
            tags: NotePaths.tags(text),
            links: links,
            linkKeys: Set(links.map(NotePaths.linkKey))
        )
        entries[f.path] = e
        return (e, lower)
    }

    /// 文件夹里已经没有的笔记从缓存里去掉
    private func prune(_ files: [File]) {
        guard entries.count > files.count else { return }
        let live = Set(files.map(\.path))
        for (path, e) in entries where !live.contains(path) {
            if let l = e.lower { cachedBytes -= l.utf8.count }
            entries[path] = nil
        }
    }
}
