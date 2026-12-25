import XCTest
@testable import Ardelva

final class TodoFixtureTests: XCTestCase {
    var fx: [String: Any] = [:]
    var today = ""
    override func setUpWithError() throws { fx = try fixture("note-todo"); today = fx["today"] as! String }

    /// 规则在 ArdelvaCore.js 里（JSCore）：出错时各函数返回空结果而不是崩溃，这里保证测试过程中没有静默出错
    override func tearDown() { XCTAssertNil(JSCore.lastError) }

    func testCoreIsLoaded() throws {
        let tasks: [NoteTodo.Task]? = try JSCore.tryCall("todo.parse", "- [ ] 买菜 📅 2026-12-20\n普通的一行")
        XCTAssertEqual(tasks?.map(\.text), ["买菜"])
        XCTAssertEqual(tasks?.first?.due, "2026-12-20")
        XCTAssertThrowsError(try JSCore.tryCall("no.such.method", as: String.self))
        // 文字里有 U+0000、表情、换行都原样来回
        let odd = "- [ ] a\u{0}b 👨‍👩‍👧 \"引号\" \\ 结尾"
        XCTAssertEqual(NoteTodo.parseLine(odd)?.raw, odd)
    }

    func testToggleCacheMatchesFullList() throws {
        func listed(_ text: String) -> [NoteTodo.Task] {
            NoteTodo.listed(text).map { task in
                var item = task
                item.path = "项目.md"
                return item
            }
        }
        var text = (0..<120).map { "- [ ] 项目\($0) 📅 \(today)" }.joined(separator: "\n")
        var cached = listed(text)
        for done in [true, false] {
            let task = try XCTUnwrap(cached.first { $0.line == 50 })
            let change = try XCTUnwrap(NoteTodo.toggle(text, line: task.line, today: today))
            XCTAssertNil(NoteTodo.afterToggle(cached, task: task, line: 51, change: change))
            XCTAssertNil(NoteTodo.afterToggle(cached, task: task, line: 50, change: (change.text, 1)))
            let next = try XCTUnwrap(NoteTodo.afterToggle(cached, task: task, line: 50, change: change))
            XCTAssertEqual(next, listed(change.text))
            XCTAssertEqual(next.map(\.id), cached.map(\.id))
            XCTAssertEqual(next.first { $0.line == 50 }?.done, done)
            text = change.text
            cached = next
        }
    }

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
