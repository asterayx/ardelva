import XCTest
@testable import Ardelva

// 本机的 /api/notes/…（Ardelva/Notes/LocalNotesAPI.swift）：接口本身是共用规则包里的（server/core/local.ts，
// 服务器那边的测试拿它和服务器的结果逐项对照），这里检查 Swift 这一层：规则包回调 App 读写真的文件夹、
// 本机时间和设置传得对、文件在别处改了能看出来。用例里的笔记和服务器测试是同一份（server/test/fixtures/local-vault.json）。
final class LocalNotesTests: XCTestCase {
    private var root: URL!
    private var now = NoteTemplates.DateParts(year: 2026, month: 12, day: 10, hour: 9, minute: 30, second: 0)
    private var settings: [String: String] = ["language": "zh"]

    override func setUpWithError() throws {
        let fx = try fixture("local-vault")
        root = FileManager.default.temporaryDirectory.appendingPathComponent("ardelva-vault-\(UUID().uuidString)", isDirectory: true)
        for (path, content) in fx["files"] as? [String: String] ?? [:] {
            let u = root.appendingPathComponent(path)
            try FileManager.default.createDirectory(at: u.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(content.utf8).write(to: u)
        }
        LocalNotesAPI.vault = .folder(root)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
        XCTAssertNil(JSCore.lastError)
    }

    private func call(_ method: String, _ path: String, _ body: [String: Any]? = nil) throws -> (status: Int, json: [String: Any]) {
        let text = try body.map { String(decoding: try JSONSerialization.data(withJSONObject: $0), as: UTF8.self) }
        let r = LocalNotesAPI.request(method: method, path: path, body: text, settings: settings, now: now)
        return (r.status, try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(r.body.utf8)) as? [String: Any]))
    }

    private func read(_ path: String) -> String { (try? String(contentsOf: root.appendingPathComponent(path), encoding: .utf8)) ?? "" }

    func testLocalEvidenceUsesVaultAndExcludesCurrentFile() throws {
        let path = "/notes/_evidence?q=Budget&exclude=current.md"
        XCTAssertTrue(LocalNotesAPI.handles(method: "GET", path: path))
        for name in ["current.md", "source.md", "other.txt"] {
            try "Budget XK-941".write(to: root.appendingPathComponent(name), atomically: true, encoding: .utf8)
        }
        let result = LocalNotesAPI.request(method: "GET", path: path, body: nil, settings: settings, now: now)
        XCTAssertEqual(result.status, 200)
        let rows = try JSONDecoder().decode([[String: String]].self, from: Data(result.body.utf8))
        XCTAssertTrue(rows.contains { $0["path"] == "source.md" && $0["text"] == "Budget XK-941" })
        XCTAssertFalse(rows.contains { $0["path"] == "current.md" || $0["path"] == "other.txt" })
    }

    func testTasksFromFilesAndToggle() throws {
        let r = try call("GET", "/notes/tasks?all=1")
        XCTAssertEqual(r.status, 200)
        XCTAssertEqual(str(r.json["today"]), "2026-12-10")
        let tasks = list(r.json["tasks"])
        XCTAssertEqual(tasks.count, 6)
        XCTAssertFalse(tasks.contains { (str($0["path"]) ?? "").hasPrefix("模板/") })
        let open = list(try call("GET", "/notes/tasks").json["tasks"])
        XCTAssertEqual(open.count, 4)

        // 勾掉一条：写回文件
        let t = try XCTUnwrap(tasks.first { str($0["text"]) == "定稿首页" })
        let path = try XCTUnwrap(str(t["path"]))
        XCTAssertEqual(path, "项目/官网改版.md")
        let done = try call("POST", "/notes/tasks/toggle", ["id": path, "line": try XCTUnwrap(int(t["line"])), "raw": try XCTUnwrap(str(t["raw"]))])
        XCTAssertEqual(done.status, 200)
        XCTAssertTrue(read(path).contains("- [x] 定稿首页 📅 2026-12-08 ⏫ ✅ 2026-12-10"), read(path))
        XCTAssertEqual(list(try call("GET", "/notes/tasks").json["tasks"]).count, 3)

        // 原文对不上：409，文件不动
        let before = read(path)
        XCTAssertEqual(try call("POST", "/notes/tasks/toggle", ["id": path, "line": 3, "raw": "- [ ] 已经不是这样了"]).status, 409)
        XCTAssertEqual(read(path), before)
        let undo = try XCTUnwrap(done.json["undo"] as? [String: Any])
        XCTAssertEqual(try call("POST", "/notes/tasks/undo", undo).status, 200)
        XCTAssertTrue(read(path).contains("- [ ] 定稿首页 📅 2026-12-08 ⏫"))
        XCTAssertEqual(try call("POST", "/notes/tasks/undo", undo).status, 409)
    }

    func testAddTaskCreatesTodayFromTemplate() throws {
        let r = try call("POST", "/notes/tasks/add", ["text": "给李四回电话 @明天"])
        XCTAssertEqual(r.status, 200)
        XCTAssertEqual(str(r.json["line"]), "- [ ] 给李四回电话 📅 2026-12-11")
        let today = read("日记/2026-12-10.md")
        XCTAssertTrue(today.hasPrefix("---\ntype: 手帐\n---\n# 2026-12-10\n"), today)
        XCTAssertTrue(today.contains("## 随手记\n\n- [ ] 给李四回电话 📅 2026-12-11"), today)

        // 日记设置换了：按设置的文件夹和格式
        settings = ["language": "zh", "notesDailyFolder": "手帐", "notesDailyFormat": "YYYY/MM-DD"]
        XCTAssertEqual(try call("POST", "/notes/today").status, 200)
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent("手帐/2026/12-10.md").path))
    }

    func testVaultChangeInvalidatesMatchingFileMetadata() throws {
        let file = root.appendingPathComponent("same.md")
        func write(_ title: String) throws {
            try Data("- [ ] \(title)".utf8).write(to: file)
            try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1000)], ofItemAtPath: file.path)
        }
        func tasks() -> String {
            LocalNotesAPI.request(method: "GET", path: "/notes/tasks?all=1", body: nil, settings: settings, now: now).body
        }
        try write("account-a")
        XCTAssertTrue(tasks().contains("account-a"))
        try write("account-b")
        LocalNotesAPI.invalidateVault()
        XCTAssertFalse(tasks().contains("account-a"))
        XCTAssertTrue(tasks().contains("account-b"))
    }

    func testPlannedTasksAreOneLocalEdit() throws {
        let path = "日记/2026-12-10.md"
        let first = ["text": "核对交付时间", "due": "2026-12-11"]
        let batch = [first, first, ["text": "订车"]]
        XCTAssertEqual(try call("POST", "/notes/tasks/add", ["items": batch]).status, 200)
        let saved = read(path)
        XCTAssertTrue(saved.contains("- [ ] 核对交付时间 📅 2026-12-11\n- [ ] 订车"))
        XCTAssertEqual(saved.components(separatedBy: "核对交付时间").count, 2)
        let bad = [["text": "不应写入"], ["text": "无效", "due": "2026-02-30"]]
        XCTAssertNotEqual(try call("POST", "/notes/tasks/add", ["items": bad]).status, 200)
        XCTAssertEqual(read(path), saved)
    }

    func testSeesChangesMadeElsewhere() throws {
        let first = try call("GET", "/notes?since=0")
        let seq = try XCTUnwrap(int(first.json["seq"]))
        XCTAssertEqual(list(first.json["changes"]).count, 13)
        XCTAssertEqual(list(try call("GET", "/notes?since=\(seq)").json["changes"]).count, 0)

        // 别的程序改了一篇、删了一篇（修改时间要变：有的文件系统只记到秒）
        let u = root.appendingPathComponent("读书/思考快与慢.md")
        try Data("# 思考，快与慢\n\n- [ ] 读完第三章\n".utf8).write(to: u)
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(5)], ofItemAtPath: u.path)
        try FileManager.default.removeItem(at: root.appendingPathComponent("人/张三.md"))

        let next = list(try call("GET", "/notes?since=\(seq)").json["changes"])
        let changed = Dictionary(uniqueKeysWithValues: next.map { (str($0["path"]) ?? "", bool($0["deleted"])) })
        // 文件夹还在（空了），它的修改时间变了
        XCTAssertEqual(changed, ["读书/思考快与慢.md": false, "人/张三.md": true, "人": false])
        XCTAssertTrue(list(try call("GET", "/notes/tasks").json["tasks"]).contains { str($0["text"]) == "读完第三章" })
    }

    func testErrors() throws {
        XCTAssertEqual(try call("GET", "/nope").status, 404)
        XCTAssertEqual(try call("GET", "/notes/file?id=nope.md").status, 404)
        XCTAssertEqual(try call("PUT", "/notes/file", ["path": "../x.md", "content": ""]).status, 400)
        XCTAssertTrue(LocalNotesAPI.handles(method: "GET", path: "/notes/tasks?all=1"))
        XCTAssertFalse(LocalNotesAPI.handles(method: "GET", path: "/memory"))
        XCTAssertTrue(LocalNotesAPI.prefersServer(method: "POST", path: "/notes/tasks/add"))
        XCTAssertFalse(LocalNotesAPI.prefersServer(method: "POST", path: "/notes/tasks/toggle"))
    }
    // 规则包按毫秒读 created；没有创建时间时要退回 mtime，不能变成 1970 年。
    func testCreatedTimeIsMillisecondsAndOptional() throws {
        let modified = Date(timeIntervalSince1970: 1_796_000_000)
        let created = Date(timeIntervalSince1970: 1_780_000_000)
        let files = [
            LocalNotesAPI.File(path: "with-created.md", isDir: false, size: 3, modified: modified, created: created),
            LocalNotesAPI.File(path: "without-created.md", isDir: false, size: 3, modified: modified),
        ]
        LocalNotesAPI.vault = LocalNotesAPI.Vault(list: { files }, read: { _ in "abc" }, write: { _, _ in })
        let pages = list(try call("GET", "/notes/pages").json["pages"])
        let a = try XCTUnwrap(pages.first { str($0["path"]) == "with-created.md" })
        let b = try XCTUnwrap(pages.first { str($0["path"]) == "without-created.md" })
        XCTAssertEqual((a["created"] as? NSNumber)?.int64Value, 1_780_000_000_000)
        XCTAssertEqual((b["created"] as? NSNumber)?.int64Value, 1_796_000_000_000)
        XCTAssertFalse((str(a["date"]) ?? "1970").hasPrefix("1970"))
        XCTAssertFalse((str(b["date"]) ?? "1970").hasPrefix("1970"))
    }
}
