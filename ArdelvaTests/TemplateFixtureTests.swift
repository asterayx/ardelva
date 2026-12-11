import XCTest
@testable import Ardelva

final class TemplateFixtureTests: XCTestCase {
    override func tearDown() { XCTAssertNil(JSCore.lastError) }

    /// 默认模板的内容来自共用的规则包（不再在 Swift 里抄一份）
    func testDefaultTemplates() {
        XCTAssertEqual(NoteTemplates.defaults.first?.name, "日记")
        XCTAssertTrue(NoteTemplates.defaults.count >= 8 && NoteTemplates.defaults.count == NoteTemplates.defaultsEn.count)
        XCTAssertTrue(NoteTemplates.defaults.allSatisfy { !$0.content.isEmpty })
        XCTAssertEqual(NoteTemplates.defaultSet(.en).map(\.name), NoteTemplates.defaultsEn.map(\.name))
    }

    func testTemplates() throws {
        let fx = try fixture("note-template")
        let d = fx["date"] as! [String: Any]
        let date = NoteTemplates.DateParts(year: int(d["year"])!, month: int(d["month"])!, day: int(d["day"])!,
                                           hour: int(d["hour"])!, minute: int(d["minute"])!, second: int(d["second"])!)
        for pair in fx["format"] as! [[String]] { XCTAssertEqual(NoteTemplates.format(pair[0], date), pair[1], pair[0]) }
        for c in list(fx["render"]) {
            let tpl = c["tpl"] as! String
            let r = NoteTemplates.render(tpl, title: c["title"] as! String, date: date)
            XCTAssertEqual(r.text, c["text"] as? String, tpl)
            XCTAssertEqual(r.cursor, int(c["cursor"]), tpl)
        }
        for c in list(fx["insert"]) {
            let current = c["current"] as! String
            let r = NoteTemplates.insert(into: current, at: int(c["at"])!,
                                         rendered: NoteTemplates.render(c["rendered"] as! String, title: "", date: date))
            XCTAssertEqual(r.text, c["text"] as? String, current)
            XCTAssertEqual(r.cursor, int(c["cursor"]), current)
        }
        // 和 NoteTemplates.settings(_:) 同样的默认值（中文账号）
        for c in list(fx["dailyPath"]) {
            let s = c["settings"] as! [String: Any]
            let trim = { (v: String) in v.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "/")) }
            let fmt = trim(str(s["notesDailyFormat"]) ?? "")
            let settings = NoteTemplates.Settings(templateFolder: "模板", dailyFolder: trim(str(s["notesDailyFolder"]) ?? "日记"),
                                                  dailyFormat: fmt.isEmpty ? NoteTemplates.defaultDailyFormat : fmt, dailyTemplate: "日记")
            XCTAssertEqual(NoteTemplates.dailyPath(settings, date), c["path"] as? String, "\(s)")
        }
    }
}
