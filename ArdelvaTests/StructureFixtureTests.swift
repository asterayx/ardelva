import XCTest
@testable import Ardelva

final class StructureFixtureTests: XCTestCase {
    override func tearDown() { XCTAssertNil(JSCore.lastError) }

    func testStructure() throws {
        let fx = try fixture("note-structure")
        for c in list(fx["structure"]) {
            let md = c["md"] as! String, name = c["name"] as! String
            let s = NoteStructure.parse(md)
            let headings = list(c["headings"])
            XCTAssertEqual(s.headings.count, headings.count, name)
            for (h, e) in zip(s.headings, headings) {
                XCTAssertEqual(h.level, int(e["level"]), name)
                XCTAssertEqual(h.text, str(e["text"]), name)
                XCTAssertEqual(h.line, int(e["line"]), name)
            }
            let blocks = list(c["blocks"])
            XCTAssertEqual(s.blocks.count, blocks.count, name)
            for (b, e) in zip(s.blocks, blocks) {
                XCTAssertEqual(b.kind.rawValue, str(e["kind"]), name)
                XCTAssertEqual(b.id, str(e["id"]), name)
                XCTAssertEqual(b.text, str(e["text"]), name)
                XCTAssertEqual(b.startLine, int(e["startLine"]), name)
                XCTAssertEqual(b.endLine, int(e["endLine"]), name)
            }
        }
        for pair in fx["headingKey"] as! [[String]] { XCTAssertEqual(NoteStructure.headingKey(pair[0]), pair[1]) }
        for c in list(fx["section"]) {
            XCTAssertEqual(NoteStructure.findSection(c["md"] as! String, c["heading"] as! String)?.text, str(c["text"]), "\(c["heading"]!)")
        }
        for c in list(fx["subpath"]) {
            XCTAssertEqual(NoteStructure.extract(c["md"] as! String, sub: str(c["sub"])), str(c["text"]), "\(c["sub"] ?? "nil")")
        }
        for c in list(fx["ensureBlockId"]) {
            let md = c["md"] as! String
            let r = NoteStructure.ensureBlockId(md, line: int(c["line"])!, id: c["id"] as! String)
            XCTAssertEqual(r?.text, str(c["text"]), md)
            XCTAssertEqual(r?.id, str(c["result"]), md)
        }
    }
}
