import Foundation

// MARK: - 小节哈希

/// anchor 为空 = 整篇（去掉开头的属性块）；「^块ID」= 那一块；否则是标题文字（到下一个同级或更高级标题之前）。
/// 哈希：规范化空白后 sha256，取前 16 位十六进制。
/// 规则只有一份：服务器 server/src/memory/pages.ts 的 sectionText / sectionHash，由 JSCore 运行（memory.*）。
/// 对照用例：server/test/fixtures/memory-section-hash.json（服务器测试 test/memory-mirror.test.ts 校验同一个文件）
enum SectionHash {
    /// 某一节的原文；小节不存在为 nil
    static func sectionText(_ md: String, anchor: String) -> String? {
        JSCore.call("memory.sectionText", md, anchor)
    }

    /// 小节哈希；小节不存在为 nil
    static func hash(_ md: String, anchor: String) -> String? {
        JSCore.call("memory.sectionHash", md, anchor)
    }
}
