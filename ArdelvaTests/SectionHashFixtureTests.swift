import XCTest
@testable import Ardelva

final class SectionHashFixtureTests: XCTestCase {
    override func tearDown() { XCTAssertNil(JSCore.lastError) }

    func testSectionHash() throws {
        let fx = try fixture("memory-section-hash")
        let cases = list(fx["cases"])
        XCTAssertGreaterThanOrEqual(cases.count, 10)
        for c in cases {
            let md = c["md"] as! String, anchor = c["anchor"] as! String, name = c["name"] as! String
            XCTAssertEqual(SectionHash.sectionText(md, anchor: anchor), str(c["text"]), name)
            XCTAssertEqual(SectionHash.hash(md, anchor: anchor), str(c["hash"]), name)
        }
    }
}
