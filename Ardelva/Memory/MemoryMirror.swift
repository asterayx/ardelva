import CryptoKit
import Foundation

// 账号用户的本机记忆镜像（docs/memory-cache.md「手机上的镜像」，接口见 server/MEMORY_API.md）：
// - 记忆的正本在服务端；有账号时，就算在本机模式（Agent 在手机上运行）或离线，手机也保存一份镜像
// - 工作知识在交给本机 Agent 之前，按本机的笔记文件核对小节哈希（SectionHash），对不上就不用，换成一行「去读页面」
// - 本机改的个人记忆先在镜像里生效并排队，联网后 POST /api/memory/ops，再拉镜像
// - 本机提取出的页面修改建议（op = "page"）也排在同一个队列里，服务器收到后变成待确认的建议；发出去之前在页面上显示为「待同步」（NoteSuggestions.swift）

// MARK: - 小节哈希

/// 和服务器 server/src/memory/pages.ts 的 sectionText / sectionHash 同一个算法：
/// anchor 为空 = 整篇（去掉开头的属性块）；「^块ID」= 那一块；否则是标题文字（到下一个同级或更高级标题之前）。
/// 规范化空白（JS 的 \s+ → 一个空格，去掉首尾）后 sha256，取前 16 位十六进制。
/// 标题和块的切分用 NoteStructure（和 server/src/notes/structure.ts 同一套规则）。
/// 对照用例：server/test/fixtures/memory-section-hash.json（服务器测试 test/memory-mirror.test.ts 校验同一个文件）
enum SectionHash {
    /// JS 正则 \s 认的空白（ECMAScript：WhiteSpace + LineTerminator）
    static func isJSSpace(_ u: Unicode.Scalar) -> Bool {
        switch u.value {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: return true
        default: return false
        }
    }

    /// s.replace(/\s+/g, " ").trim()
    static func normalize(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        var gap = false
        for u in s.unicodeScalars {
            if isJSSpace(u) { gap = true; continue }
            if gap && !out.isEmpty { out.append(" ") }
            gap = false
            out.append(u)
        }
        return String(out)
    }

    /// s.trim()
    static func jsTrim(_ s: String) -> String {
        let us = s.unicodeScalars
        guard let start = us.firstIndex(where: { !isJSSpace($0) }), let end = us.lastIndex(where: { !isJSSpace($0) }) else { return "" }
        var out = String.UnicodeScalarView()
        out.append(contentsOf: us[start...end])
        return String(out)
    }

    // 和服务器的 bodyOf 一样（JS 的 $ 不带 m 只认全文末尾，这里写成 \z）
    private static let frontmatter = try! NSRegularExpression(pattern: #"^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|\z)"#)

    /// 去掉开头的属性块（不去别的空白）
    static func bodyOf(_ md: String) -> String {
        let ns = md as NSString
        guard let m = frontmatter.firstMatch(in: md, range: NSRange(location: 0, length: ns.length)), m.range.location == 0 else { return md }
        return ns.substring(from: m.range.length)
    }

    /// 某一节的原文；小节不存在为 nil
    static func sectionText(_ md: String, anchor: String) -> String? {
        let a = jsTrim(anchor)
        if a.isEmpty { return bodyOf(md) }
        if a.hasPrefix("^") { return NoteStructure.findBlock(md, String(a.dropFirst()))?.text }
        return NoteStructure.findSection(md, a)?.text
    }

    /// 小节哈希；小节不存在为 nil
    static func hash(_ md: String, anchor: String) -> String? {
        guard let t = sectionText(md, anchor: anchor) else { return nil }
        let digest = SHA256.hash(data: Data(normalize(t).utf8))
        return digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    }
}

// MARK: - 接口

/// GET /api/memory/mirror 的响应（也是 POST /api/memory/ops 响应里的 mirror）
struct CloudMemoryMirror: Decodable {
    var cursor: String
    var full: Bool?
    var upserts: [CloudMemoryItem]?
    var deletes: [String]?
}

struct CloudMemoryOpResult: Decodable {
    var clientOpId: String
    /// applied / unchanged / duplicate / missing / rejected；页面修改建议（op = page）：pending（进了待确认）或 applied（直接写进了页面）
    var status: String
    var id: String?
}

struct CloudMemoryOpsResponse: Decodable {
    var results: [CloudMemoryOpResult]?
    var cursor: String?
    var mirror: CloudMemoryMirror?
}

struct CloudMemoryOpsBody: Encodable {
    var since: String?
    var ops: [JSONValue]
}

extension MemoryItem {
    /// 工作知识不能用时换成的指引：标题「页面 · 小节」和链接「页面#小节」（和服务器 recall 的 pointers 一样）
    var knowledgePointer: (title: String, link: String)? {
        guard isKnowledge, let s = source else { return nil }
        let name = s.pageName
        let a = s.anchor ?? ""
        if a.isEmpty { return (name, name) }
        return ("\(name) · \(a.hasPrefix("^") ? String(a.dropFirst()) : a)", "\(name)#\(a)")
    }
}
