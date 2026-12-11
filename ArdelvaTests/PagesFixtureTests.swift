import XCTest
@testable import Ardelva

final class PagesFixtureTests: XCTestCase {
    private func pv(_ v: Any) -> NotePages.PV {
        if let a = v as? [Any] { return .l(a.map { "\($0)" }) }
        if let n = v as? NSNumber { return .s(n.stringValue) }
        return .s("\(v)")
    }
    private func props(_ v: Any?) -> [String: NotePages.PV] { (v as? [String: Any] ?? [:]).mapValues(pv) }

    func testPages() throws {
        let fx = try fixture("note-pages")
        let today = fx["today"] as! String
        for c in list(fx["parse"]) {
            let src = c["src"] as! String
            let q = NotePages.parse(src)
            for (k, v) in c["expected"] as! [String: Any] {
                switch k {
                case "types": XCTAssertEqual(q.types, strs(v), src)
                case "folders": XCTAssertEqual(q.folders, strs(v), src)
                case "tags": XCTAssertEqual(q.tags, strs(v), src)
                case "links": XCTAssertEqual(q.links, strs(v), src)
                case "where":
                    XCTAssertEqual(q.wheres.map { [$0.key, $0.op, $0.value] }, list(v).map { [$0["key"] as! String, $0["op"] as! String, $0["value"] as! String] }, src)
                case "sort":
                    let s = v as! [String: Any]
                    XCTAssertEqual(q.sortKey, str(s["key"]), src)
                    XCTAssertEqual(q.sortDesc, bool(s["desc"]), src)
                case "limit": XCTAssertEqual(q.limit, int(v), src)
                case "view": XCTAssertEqual(q.view.rawValue, str(v), src)
                case "fields": XCTAssertEqual(q.fields, strs(v), src)
                case "errors": XCTAssertEqual(q.errors, strs(v), src)
                default: XCTFail("用例里有没对照的字段 \(k)")
                }
            }
        }
        for g in list(fx["run"]) {
            let name = g["name"] as! String
            let pages = list(g["pages"]).map { p -> NotePages.Entry in
                let path = p["path"] as! String
                let title = ((path as NSString).lastPathComponent as NSString).deletingPathExtension
                return NotePages.Entry(path: path, title: title, type: str(p["type"]) ?? "", props: props(p["props"]),
                                       tags: strs(p["tags"]) ?? [], links: (strs(p["links"]) ?? []).map(NotePaths.linkKey),
                                       date: str(p["date"]) ?? "2026-12-01", mtime: Date(timeIntervalSince1970: 0),
                                       created: Date(timeIntervalSince1970: 0), excerpt: "")
            }
            for c in list(g["queries"]) {
                let src = c["src"] as! String
                let me = c["self"] as? [String: Any]
                let ctx = NotePages.Context(selfPath: str(me?["path"]), selfProps: props(me?["props"]), today: today, exclude: strs(c["exclude"]) ?? [])
                let r = NotePages.run(pages, NotePages.parse(src), ctx)
                XCTAssertEqual(r.pages.map(\.path), strs(c["expected"]), "\(name) · \(src)")
                XCTAssertEqual(r.total, int(c["total"]), "\(name) · \(src)")
            }
        }
        for c in list(fx["parentTarget"]) { XCTAssertEqual(NotePages.parentTarget(props(c["props"])), str(c["expected"])) }
        for c in list(fx["withParent"]) {
            XCTAssertEqual(NotePages.withParent(c["md"] as! String, name: c["name"] as! String), c["expected"] as? String)
        }
        for c in list(fx["excerpt"]) { XCTAssertEqual(NotePages.excerpt(c["md"] as! String), c["expected"] as? String) }
    }
}
