import XCTest
@testable import Ardelva

final class PropertiesFixtureTests: XCTestCase {
    override func tearDown() { XCTAssertNil(JSCore.lastError) }

    private func value(_ type: NoteProperties.PropType, _ v: Any?) -> NoteProperties.Value {
        switch type {
        case .text: return .text(str(v))
        case .list: return .list(strs(v) ?? [])
        case .number: return .number(isNull(v) ? nil : (v as? NSNumber)?.doubleValue)
        case .checkbox: return .checkbox(bool(v))
        case .date, .datetime: return .date(str(v))
        }
    }
    private func prop(_ d: [String: Any]) -> NoteProperties.Prop {
        let type = NoteProperties.PropType(rawValue: d["type"] as! String)!
        return NoteProperties.Prop(key: d["key"] as! String, type: type, value: value(type, d["value"]), raw: d["raw"] as? String)
    }

    func testProperties() throws {
        let fx = try fixture("note-properties")
        for c in list(fx["parse"]) {
            let fm = c["fm"] as! String
            let got = NoteProperties.parse(fm)
            guard let want = c["props"] as? [[String: Any]] else { XCTAssertNil(got, fm); continue }
            guard let got else { XCTFail("没解析出：\(fm)"); continue }
            XCTAssertEqual(got.map(\.key), want.map { $0["key"] as! String }, fm)
            XCTAssertEqual(got.map(\.type.rawValue), want.map { $0["type"] as! String }, fm)
            XCTAssertEqual(got.map(\.value), want.map { prop($0).value }, fm)
        }
        for c in list(fx["serialize"]) {
            XCTAssertEqual(NoteProperties.serialize(prop(c["prop"] as! [String: Any])), c["yaml"] as? String)
        }
        for c in list(fx["setFrontmatter"]) {
            let md = c["md"] as! String
            XCTAssertEqual(NoteProperties.setFrontmatter(md, list(c["props"]).map(prop)), c["out"] as? String, md)
        }
    }
}
