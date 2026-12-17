import XCTest
@testable import Ardelva

/// 笔记正文的后台索引：搜索、反向链接、标签，以及改过的笔记会重读
final class NoteIndexTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("note-index-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    private func write(_ path: String, _ text: String) throws {
        let url = root.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try text.write(to: url, atomically: true, encoding: .utf8)
    }

    private func file(_ path: String, _ stamp: TimeInterval = 1) -> NoteIndex.File {
        NoteIndex.File(path: path, isMarkdown: path.hasSuffix(".md"), modified: Date(timeIntervalSince1970: stamp))
    }

    func testSearchMatchesPathAndBodyAndRanksPathFirst() async throws {
        try write("项目/周报.md", "这周完成了客户拜访。")
        try write("日记/周一.md", "写了周报，Review 了合同。")
        try write("附件/周报.pdf", "")
        let files = [file("日记/周一.md"), file("附件/周报.pdf"), file("项目/周报.md")]
        let index = NoteIndex(root: root)

        let hits = await index.search("周报", in: files)
        XCTAssertEqual(hits.map(\.path), ["附件/周报.pdf", "项目/周报.md", "日记/周一.md"])
        XCTAssertEqual(hits.last?.snippet, "写了周报，Review 了合同。")

        let both = await index.search("周报 review", in: files)
        XCTAssertEqual(both.map(\.path), ["日记/周一.md"])
        let none = await index.search("   ", in: files)
        XCTAssertTrue(none.isEmpty)
    }

    func testEditedNoteIsReadAgainAndRemovedNoteIsDropped() async throws {
        try write("a.md", "旧内容 alpha")
        try write("b.md", "别的 beta")
        let index = NoteIndex(root: root)
        let first = await index.search("alpha", in: [file("a.md"), file("b.md")])
        XCTAssertEqual(first.map(\.path), ["a.md"])

        try write("a.md", "新内容 gamma")
        // 修改时间没变：还是缓存里的旧正文
        let stale = await index.search("gamma", in: [file("a.md"), file("b.md")])
        XCTAssertTrue(stale.isEmpty)
        let fresh = await index.search("gamma", in: [file("a.md", 2), file("b.md")])
        XCTAssertEqual(fresh.map(\.path), ["a.md"])

        let gone = await index.search("beta", in: [file("a.md", 2)])
        XCTAssertTrue(gone.isEmpty)
    }

    func testSearchWorksWhenTextCacheIsFull() async throws {
        try write("a.md", String(repeating: "填充 ", count: 200) + "needle")
        try write("b.md", "needle 在第二篇")
        let index = NoteIndex(root: root, textBudget: 16)
        let files = [file("a.md"), file("b.md")]
        for _ in 0..<2 {
            let hits = await index.search("needle", in: files)
            XCTAssertEqual(Set(hits.map(\.path)), ["a.md", "b.md"])
        }
    }

    func testBacklinksAndTags() async throws {
        try write("目标.md", "# 目标\n#项目/甲")
        try write("来源.md", "开头\n见 [[目标]] 的说明\n结尾 #读书")
        try write("无关.md", "没有链接，`[[目标]]` 在代码里不算")
        try write("图.png", "")
        try write("带图.md", "![[图.png]]")
        let files = ["目标.md", "来源.md", "无关.md", "图.png", "带图.md"].map { file($0) }
        let index = NoteIndex(root: root)

        let links = await index.backlinks(to: "目标.md", in: files)
        XCTAssertEqual(links, [NoteIndex.Backlink(path: "来源.md", lines: ["见 [[目标]] 的说明"])])
        let image = await index.backlinks(to: "图.png", in: files)
        XCTAssertEqual(image.map(\.path), ["带图.md"])

        let tags = await index.tags(in: files)
        XCTAssertEqual(tags["目标.md"], ["项目/甲"])
        XCTAssertEqual(tags["来源.md"], ["读书"])
        XCTAssertNil(tags["无关.md"])
    }

    func testSnippetDropsMarkdownMarks() {
        XCTAssertEqual(NoteIndex.snippet("# 周会\n\n- [ ] **准备**议程，见 [[模板]]\n> 引用", word: "周会"),
                       "周会 准备议程，见 模板 引用")
    }
}
