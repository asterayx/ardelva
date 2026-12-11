import Foundation

// 笔记的结构：标题、段落（块）、块 ID（^abc123）、章节。位置（from / to）都是 UTF-16 偏移，可以直接当 NSRange 用。
// 规则只有一份：服务器的 server/src/notes/structure.ts，由 JSCore 运行（方法登记在 server/core/methods.ts 的 structure.*）；
// 用例见 server/test/fixtures/note-structure.json。

enum NoteStructure {
    struct Heading: Hashable, Codable {
        var level: Int
        var text: String
        var line: Int
        var from: Int
        var to: Int
    }

    enum BlockKind: String, Codable { case paragraph, list, quote, table }

    struct Block: Hashable, Codable {
        var id: String?
        /// 块的文字（去掉结尾的 ^id）
        var text: String
        var startLine: Int
        var endLine: Int
        var from: Int
        var to: Int
        var kind: BlockKind
    }

    private struct Parsed: Decodable { var headings: [Heading]; var blocks: [Block] }

    /// 解析标题和块。跳过开头的 YAML 属性和代码块
    static func parse(_ md: String) -> (headings: [Heading], blocks: [Block]) {
        let r: Parsed? = JSCore.call("structure.parse", md)
        return (r?.headings ?? [], r?.blocks ?? [])
    }

    /// 标题匹配用的键：去掉链接里不能写的字符（# | ^ : [ ]），合并空白，小写
    static func headingKey(_ s: String) -> String {
        JSCore.call("structure.headingKey", s) ?? s.lowercased()
    }

    /// 标题写进 [[笔记#标题]] 时的样子：不能写的字符换成空格
    static func headingLinkText(_ s: String) -> String {
        JSCore.call("structure.headingLinkText", s) ?? s
    }

    private struct Subpath: Decodable { var heading: String?; var block: String? }

    /// 链接里的子目标：「标题」「上级#标题」「^块ID」
    static func parseSubpath(_ sub: String?) -> (heading: String?, block: String?) {
        guard let sub else { return (nil, nil) }
        let r: Subpath? = JSCore.call("structure.parseSubpath", sub)
        return (r?.heading, r?.block)
    }

    static func findHeading(_ md: String, _ heading: String) -> Heading? {
        JSCore.call("structure.findHeading", md, heading)
    }

    private struct Section: Decodable { var heading: Heading; var from: Int; var to: Int; var text: String }

    /// 章节：从这个标题到下一个同级或更高级的标题之前
    static func findSection(_ md: String, _ heading: String) -> (heading: Heading, range: NSRange, text: String)? {
        guard let s: Section = JSCore.call("structure.findSection", md, heading) else { return nil }
        return (s.heading, NSRange(location: s.from, length: s.to - s.from), s.text)
    }

    static func findBlock(_ md: String, _ id: String) -> Block? {
        JSCore.call("structure.findBlock", md, id)
    }

    /// 「笔记#子目标」指向的内容：整篇（去掉属性）、某一节或某一块
    static func extract(_ md: String, sub: String?) -> String? {
        JSCore.call("structure.extract", md, sub)
    }

    /// 「标题」或「^块ID」在文中的位置
    static func position(_ md: String, sub: String) -> Int? {
        let (heading, block) = parseSubpath(sub)
        if let block { return findBlock(md, block)?.from }
        if let heading { return findHeading(md, heading)?.from }
        return nil
    }

    /// 新的块 ID：6 位小写字母数字
    static func newBlockId() -> String {
        let chars = Array("abcdefghijklmnopqrstuvwxyz0123456789")
        return String((0..<6).map { _ in chars.randomElement()! })
    }

    private struct Ensured: Decodable { var text: String; var id: String }

    /// 给包含第 line 行的块加上块 ID（已有就用已有的）。那一行不在任何块里返回 nil
    static func ensureBlockId(_ md: String, line: Int, id: String = newBlockId()) -> (text: String, id: String)? {
        let r: Ensured? = JSCore.call("structure.ensureBlockId", md, line, id)
        return r.map { ($0.text, $0.id) }
    }
}
