import XCTest
@testable import Ardelva

// 和服务器共用的对照用例（server/test/fixtures/*.json，作为 fixtures 文件夹打进测试包）。
// 服务器那边的测试读同一份文件：两边的规则写法不同（TypeScript / Swift），结果要一样。

private final class BundleToken {}

private func fixture(_ name: String) throws -> [String: Any] {
    let bundle = Bundle(for: BundleToken.self)
    let url = try XCTUnwrap(bundle.url(forResource: name, withExtension: "json", subdirectory: "fixtures"), "缺少用例 \(name).json")
    return try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
}

private func list(_ v: Any?) -> [[String: Any]] { v as? [[String: Any]] ?? [] }
private func str(_ v: Any?) -> String? { v is NSNull ? nil : v as? String }
private func int(_ v: Any?) -> Int? { v is NSNull ? nil : (v as? NSNumber)?.intValue }
private func strs(_ v: Any?) -> [String]? { v is NSNull ? nil : v as? [String] }
private func ints(_ v: Any?) -> [Int]? { v is NSNull ? nil : (v as? [NSNumber])?.map(\.intValue) }
private func bool(_ v: Any?) -> Bool { (v as? NSNumber)?.boolValue ?? false }
private func isNull(_ v: Any?) -> Bool { v == nil || v is NSNull }

final class TodoFixtureTests: XCTestCase {
    var fx: [String: Any] = [:]
    var today = ""
    override func setUpWithError() throws { fx = try fixture("note-todo"); today = fx["today"] as! String }

    func testParse() {
        for c in list(fx["parse"]) {
            let line = c["line"] as! String
            let t = NoteTodo.parseLine(line)
            guard let e = c["expected"] as? [String: Any] else { XCTAssertNil(t, line); continue }
            guard let t else { XCTFail("没解析出：\(line)"); continue }
            XCTAssertEqual(t.line, int(e["line"]), line)
            XCTAssertEqual(t.status, str(e["status"]), line)
            XCTAssertEqual(t.done, bool(e["done"]), line)
            XCTAssertEqual(t.cancelled, bool(e["cancelled"]), line)
            XCTAssertEqual(t.text, str(e["text"]), line)
            XCTAssertEqual(t.due, str(e["due"]), line)
            XCTAssertEqual(t.scheduled, str(e["scheduled"]), line)
            XCTAssertEqual(t.start, str(e["start"]), line)
            XCTAssertEqual(t.doneDate, str(e["doneDate"]), line)
            XCTAssertEqual(t.created, str(e["created"]), line)
            XCTAssertEqual(t.cancelledDate, str(e["cancelledDate"]), line)
            XCTAssertEqual(t.priority?.rawValue, str(e["priority"]), line)
            XCTAssertEqual(t.recurrence, str(e["recurrence"]), line)
            XCTAssertEqual(t.blockId, str(e["blockId"]), line)
            XCTAssertEqual(t.tags, strs(e["tags"]) ?? [], line)
        }
    }

    func testRecurrence() {
        for c in list(fx["recurrence"]) {
            let text = c["text"] as! String
            let r = NoteTodo.parseRecurrence(text)
            guard let e = c["expected"] as? [String: Any] else { XCTAssertNil(r, text); continue }
            guard let r else { XCTFail("没解析出：\(text)"); continue }
            XCTAssertEqual(r.unit.rawValue, str(e["unit"]), text)
            XCTAssertEqual(r.interval, int(e["interval"]), text)
            XCTAssertEqual(r.weekdays, ints(e["weekdays"]), text)
            XCTAssertEqual(r.monthDay, int(e["monthDay"]), text)
            XCTAssertEqual(r.whenDone, bool(e["whenDone"]), text)
        }
        for c in list(fx["next"]) {
            let rule = c["rule"] as! String
            guard let r = NoteTodo.parseRecurrence(rule) else { XCTFail(rule); continue }
            XCTAssertEqual(NoteTodo.nextDate(r, from: c["from"] as! String), str(c["expected"]), "\(rule) \(c["from"]!)")
        }
    }

    func testToggleAndEdit() {
        for c in list(fx["toggle"]) {
            let md = c["md"] as! String, line = int(c["line"])!
            let r = NoteTodo.toggle(md, line: line, today: today)
            guard let e = c["expected"] as? [String: Any] else { XCTAssertNil(r, md); continue }
            XCTAssertEqual(r?.text, str(e["text"]), "\(md) @\(line)")
            XCTAssertEqual(r?.inserted, int(e["inserted"]), "\(md) @\(line)")
        }
        for c in list(fx["setDate"]) {
            let raw = c["raw"] as! String
            let field = NoteTodo.DateField(rawValue: c["field"] as! String)!
            XCTAssertEqual(NoteTodo.setDate(raw, field, str(c["value"])), str(c["expected"]), raw)
        }
        for c in list(fx["setPriority"]) {
            let raw = c["raw"] as! String
            XCTAssertEqual(NoteTodo.setPriority(raw, str(c["priority"]).flatMap(NoteTodo.Priority.init(rawValue:))), str(c["expected"]), raw)
        }
    }

    func testGroup() {
        for c in list(fx["group"]) {
            let d = c["task"] as! [String: Any]
            var t = NoteTodo.parseLine("- [ ] x")!
            t.due = str(d["due"]); t.scheduled = str(d["scheduled"]); t.start = str(d["start"])
            t.done = bool(d["done"]); t.cancelled = bool(d["cancelled"])
            XCTAssertEqual(NoteTodo.group(t, today: today)?.rawValue, str(c["expected"]), "\(d)")
        }
    }

    func testQuery() {
        let q = fx["query"] as! [String: Any]
        let all = NoteTodo.parse(q["md"] as! String).map { t -> NoteTodo.Task in var t = t; t.path = q["path"] as! String; return t }
        for c in list(q["cases"]) {
            let src = c["query"] as! String
            let r = NoteTodo.runQuery(all, src, today: today)
            XCTAssertEqual(r.tasks.map(\.line), ints(c["expected"]), src)
            XCTAssertEqual(r.total, int(c["total"]), src)
            XCTAssertEqual(r.errors, strs(c["errors"]) ?? [], src)
        }
    }

    func testDateWordsAndSuggestions() {
        for key in ["dateWords", "dateWordsEn"] {
            for c in list(fx[key]) {
                let w = c["word"] as! String
                XCTAssertEqual(NoteTodo.dateFromWord(w, today: today), str(c["expected"]), w)
            }
        }
        // 右边的说明按系统语言格式化日期，这里只比较列出来的词和插入的内容
        for (key, lang) in [("suggest", NoteLang.zh), ("suggestEn", NoteLang.en)] {
            for c in list(fx[key]) {
                let query = c["query"] as! String
                let got = NoteTodo.suggestions(query, today: today, lang: lang)
                let want = list(c["expected"])
                XCTAssertEqual(got.map(\.label), want.map { $0["label"] as! String }, "\(key) \(query)")
                XCTAssertEqual(got.map(\.insert), want.map { $0["insert"] as! String }, "\(key) \(query)")
            }
        }
    }
}

final class StructureFixtureTests: XCTestCase {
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

final class PropertiesFixtureTests: XCTestCase {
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

final class TemplateFixtureTests: XCTestCase {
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

final class CalendarQueryFixtureTests: XCTestCase {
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

final class SectionHashFixtureTests: XCTestCase {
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
