import XCTest
@testable import Ardelva

final class SidebarPagesTests: XCTestCase {
    func testActiveChildBeyondPageStaysVisibleOnce() {
        var pages = SidebarPages()
        let children = Array(0..<320)
        let first = pages.page(children, in: "") { $0 == 201 }
        XCTAssertEqual(first.items, Array(0..<150) + [201])
        XCTAssertEqual(first.remaining, 169)
        pages.more(in: "")
        let second = pages.page(children, in: "") { $0 == 201 }
        XCTAssertEqual(second.items, Array(0..<300))
        XCTAssertEqual(second.remaining, 20)
    }

    func testFolderLimitsAreIndependentAndFilteringCanReset() {
        var pages = SidebarPages()
        let children = Array(0..<151)
        pages.more(in: "a")
        XCTAssertEqual(pages.page(children, in: "a") { _ in false }.items, children)
        XCTAssertEqual(pages.page(children, in: "b") { _ in false }.remaining, 1)
        XCTAssertEqual(pages.page(children, in: "b") { $0 == 150 }.remaining, 0)
        pages = SidebarPages()
        XCTAssertEqual(pages.page(children, in: "a") { _ in false }.remaining, 1)
        XCTAssertTrue(pages.page([Int](), in: "") { _ in true }.items.isEmpty)
    }
}
