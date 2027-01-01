import XCTest
@testable import Ardelva

/// 记忆、定时任务再打开时先显示上次的内容，再换成新的
@MainActor final class ScreenReadsTests: XCTestCase {
    private var server = "一"
    private var status = 200
    private var sent = 0
    private var told: [String] = []

    override func setUp() async throws { ScreenReads.cache = ScreenCache() }

    private func screen() -> ScreenReads { ScreenReads { [weak self] in self?.told.append($0) } }
    private func get(_ s: ScreenReads, _ path: String = "/memory", owner: String = "甲") async -> String {
        await s.answer(method: "GET", path: path, owner: owner) { [self] in
            sent += 1
            await Task.yield()
            return (status, server, false)
        }.body
    }
    private func settle() async { for _ in 0..<20 { await Task.yield() } }

    func testShowsLastThenFresh() async {
        let a = await get(screen())
        XCTAssertEqual(a, "一")
        server = "二"
        let s = screen()
        let old = await get(s)
        XCTAssertEqual(old, "一", "先给上次的")
        await settle()
        XCTAssertEqual(told, ["memory"], "变了就让网页重读")
        let count = sent, new = await get(s)
        XCTAssertEqual(new, "二")
        XCTAssertEqual(sent, count, "重读用刚取回来的，不再等一趟网络")
    }

    func testUnchangedStaysQuiet() async {
        _ = await get(screen())
        _ = await get(screen())
        await settle()
        XCTAssertEqual(told, [])
        XCTAssertEqual(sent, 2, "照样去服务器核对过")
    }

    func testWriteDropsOldContent() async {
        _ = await get(screen())
        let s = screen()
        _ = await s.answer(method: "PATCH", path: "/memory/1", owner: "甲") { [self] in server = "改过"; return (200, "{}", false) }
        let after = await get(s), reopened = await get(screen())
        XCTAssertEqual(after, "改过")
        XCTAssertEqual(reopened, "改过")
    }

    /// 后台还在取的时候改了：取回来的可能是修改之前的，不能再给网页
    func testWriteDuringRefresh() async {
        _ = await get(screen())
        let s = screen()
        server = "修改之前"
        _ = await get(s)
        _ = await s.answer(method: "POST", path: "/memory", owner: "甲") { [self] in server = "修改之后"; return (200, "{}", false) }
        await settle()
        XCTAssertEqual(told, [])
        let now = await get(s)
        XCTAssertEqual(now, "修改之后")
    }

    func testOtherAccountAndOtherPages() async {
        _ = await get(screen())
        server = "乙的"
        let other = await get(screen(), owner: "乙")
        XCTAssertEqual(other, "乙的", "换了账号不能看到上一个账号的")
        _ = await get(screen(), "/config")
        server = "新"
        let config = await get(screen(), "/config")
        XCTAssertEqual(config, "新", "别的地址不记")
    }

    func testFailureIsShown() async {
        _ = await get(screen())
        status = 502
        server = "出错"
        let s = screen()
        _ = await get(s)
        await settle()
        XCTAssertEqual(told, ["memory"])
        let error = await get(s)
        XCTAssertEqual(error, "出错")
    }
}
