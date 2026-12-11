import XCTest
@testable import Ardelva

final class CalendarQueryFixtureTests: XCTestCase {
    override func tearDown() { XCTAssertNil(JSCore.lastError) }

    func testCalendarQuery() throws {
        let fx = try fixture("note-calquery")
        let today = fx["today"] as! String
        for c in list(fx["parse"]) {
            let src = c["src"] as! String
            let q = NoteCalendarQuery.parse(src, today: today)
            for (k, v) in c["expected"] as! [String: Any] {
                switch k {
                case "from": XCTAssertEqual(q.from, str(v), src)
                case "to": XCTAssertEqual(q.to, str(v), src)
                case "calendars": XCTAssertEqual(q.calendars, strs(v), src)
                case "titles": XCTAssertEqual(q.titles, strs(v), src)
                case "hideAllDay": XCTAssertEqual(q.hideAllDay, bool(v), src)
                case "hideDeclined": XCTAssertEqual(q.hideDeclined, bool(v), src)
                case "limit": XCTAssertEqual(q.limit, int(v), src)
                case "errors": XCTAssertEqual(q.errors, strs(v), src)
                default: XCTFail("用例里有没对照的字段 \(k)")
                }
            }
        }
        let filter = fx["filter"] as! [String: Any]
        let events = list(filter["events"]).map {
            NoteCalendarQuery.Fields(title: $0["title"] as! String, location: $0["location"] as! String, calendar: $0["calendar"] as! String,
                                     allDay: bool($0["allDay"]), selfStatus: str($0["selfStatus"]))
        }
        for c in list(filter["cases"]) {
            let src = c["src"] as! String
            let out = NoteCalendarQuery.filter(events, NoteCalendarQuery.parse(src, today: today)) { $0 }.map(\.title)
            XCTAssertEqual(out, strs(c["expected"]), src)
        }
    }
}
