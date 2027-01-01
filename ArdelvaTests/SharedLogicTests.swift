import XCTest
@testable import Ardelva

/// 几个纯逻辑文件的用例（Linux 上也跑，见仓库根目录的 Package.swift）
final class SharedLogicTests: XCTestCase {
    // 桌面小组件：哪些待办算今天要做的，由小组件按当天日期算
    func testWidgetTodosByDay() {
        let s = WidgetSnapshot(account: "https://a.example|u1", todos: [
            .init(id: "a", text: "过期两天", due: "2026-03-08"),
            .init(id: "b", text: "今天到期", due: "2026-03-10"),
            .init(id: "c", text: "明天到期", due: "2026-03-11"),
            .init(id: "d", text: "安排在昨天", scheduled: "2026-03-09"),
            .init(id: "e", text: "过期一天", due: "2026-03-09"),
            .init(id: "f", text: "安排在下周", due: "2026-03-20", scheduled: "2026-03-15"),
        ])
        let now = s.due(on: "2026-03-10")
        XCTAssertEqual(now.overdue.map(\.id), ["a", "e"])
        XCTAssertEqual(now.today.map(\.id), ["b", "d"])
        // App 一直没打开，到了第二天：昨天「今天到期」的变成过期，「明天到期」的变成今天
        let next = s.due(on: "2026-03-11")
        XCTAssertEqual(next.overdue.map(\.id), ["a", "e", "b"])
        XCTAssertEqual(next.today.map(\.id), ["c", "d"])
    }

    // 没登录（退出时清空成没有账号的一份）：小组件什么都不显示，哪怕文件里还留着待办
    func testWidgetShowsNothingWithoutAccount() {
        let todos = [WidgetSnapshot.Todo(id: "a", text: "今天到期", due: "2026-03-10")]
        XCTAssertEqual(WidgetSnapshot(account: "s|u", todos: todos).due(on: "2026-03-10").today.count, 1)
        XCTAssertTrue(WidgetSnapshot(todos: todos).due(on: "2026-03-10").today.isEmpty)
        XCTAssertTrue(WidgetSnapshot(account: "", todos: todos).due(on: "2026-03-10").today.isEmpty)
        XCTAssertTrue(WidgetSnapshot().due(on: "2026-03-10").overdue.isEmpty)
    }

    func testWidgetDayUsesLocalCalendar() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Asia/Shanghai")!
        // 2026-03-09 16:30 UTC 在上海已经是 10 号
        XCTAssertEqual(WidgetSnapshot.day(Date(timeIntervalSince1970: 1_773_073_800), calendar: cal), "2026-03-10")
    }

    // 要存进笔记库的：只给出分享时登录的那个账号的，取的时候不删（存好一项才删那一项）
    func testInboxNotesStayUntilRemoved() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        Inbox.directoryOverride = tmp
        defer { Inbox.directoryOverride = nil; try? FileManager.default.removeItem(at: tmp) }
        let mine = InboxItem(prompt: "", notes: [InboxNote(title: "甲", text: "a")], account: "s|u1")
        let other = InboxItem(prompt: "", notes: [InboxNote(title: "乙", text: "b")], account: "s|u2")
        let unowned = InboxItem(prompt: "", notes: [InboxNote(title: "丙", text: "c")])
        for i in [mine, other, unowned] { try Inbox.put(i) }
        defer { [mine, other, unowned].forEach(Inbox.remove) }
        XCTAssertEqual(Inbox.pendingNotes(account: "s|u1").map(\.id), [mine.id])
        XCTAssertEqual(Inbox.pendingNotes(account: "s|u1").map(\.id), [mine.id], "没存成的下次还在")
        XCTAssertTrue(Inbox.pendingNotes(account: "").isEmpty, "没登录：什么都不存")
        Inbox.remove(mine)
        XCTAssertTrue(Inbox.pendingNotes(account: "s|u1").isEmpty)
        XCTAssertEqual(Inbox.pendingNotes(account: "s|u2").map(\.id), [other.id], "别的账号的留给那个账号")
    }

    // 分享扩展里判断「能不能存进笔记库」用的上限和笔记库是同一个数
    func testInboxNoteLimitMatchesLibrary() {
        XCTAssertEqual(InboxNote.maxBytes, NotePaths.maxNoteBytes)
        XCTAssertEqual(InboxFile.maxBytes, NotePaths.maxAttachmentBytes)
    }

    // 分享过来的别的文件：原样复制进收件箱，算「要存进笔记库的」（不新建对话），存好后连文件一起删
    func testInboxFilesGoToLibrary() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        Inbox.directoryOverride = tmp
        defer { Inbox.directoryOverride = nil; try? FileManager.default.removeItem(at: tmp) }
        let source = tmp.appendingPathComponent("报价 单.zip")
        try Data([1, 2, 3]).write(to: source)
        let f = try Inbox.storeFile(source, name: "报价 单.zip")
        XCTAssertEqual(try Data(contentsOf: Inbox.url(f)), Data([1, 2, 3]))
        XCTAssertEqual(Inbox.url(f).lastPathComponent, "报价 单.zip", "保留原来的文件名")
        let item = InboxItem(prompt: "", files: [f], account: "s|u1")
        XCTAssertTrue(item.isLibrary)
        try Inbox.put(item)
        XCTAssertEqual(Inbox.pendingNotes(account: "s|u1").first?.files, [f])
        XCTAssertTrue(Inbox.take(notes: false).isEmpty, "不会被当成交给助理的内容取走")
        XCTAssertEqual(Inbox.pendingNotes(account: "s|u1").count, 1)
        Inbox.removeFile(f)
        Inbox.remove(item)
        XCTAssertFalse(FileManager.default.fileExists(atPath: Inbox.url(f).deletingLastPathComponent().path))
        XCTAssertTrue(Inbox.pendingNotes(account: "s|u1").isEmpty)
    }

    // 分享过来的内容：要存进笔记库的和要新建对话的分开取，互不影响
    func testInboxItemKeepsNotes() throws {
        let item = InboxItem(prompt: "", notes: [InboxNote(title: "周报", text: "# 周报\n")])
        let back = try JSONDecoder().decode(InboxItem.self, from: JSONEncoder().encode(item))
        XCTAssertEqual(back.notes?.first?.title, "周报")
        // 旧版本扩展写的没有 notes 字段
        let old = try JSONDecoder().decode(InboxItem.self, from: Data(#"{"id":"6F9619FF-8B86-D011-B42D-00C04FC964FF","prompt":"总结","attachments":[],"createdAt":0}"#.utf8))
        XCTAssertNil(old.notes)
    }

    // JSON 里的布尔值和数字要分得开（true 不能变成 1）
    func testJSONValueTellsBoolFromNumber() throws {
        let obj = try JSONSerialization.jsonObject(with: Data(#"{"on":true,"off":false,"n":1,"z":0,"f":1.5}"#.utf8)) as! [String: Any]
        guard case .object(let o) = JSONValue(any: obj) else { return XCTFail("不是对象") }
        XCTAssertEqual(o["on"], .bool(true))
        XCTAssertEqual(o["off"], .bool(false))
        XCTAssertEqual(o["n"], .number(1))
        XCTAssertEqual(o["z"], .number(0))
        XCTAssertEqual(o["f"], .number(1.5))
    }

    func testZipCRC() {
        // 标准校验值：CRC-32("123456789") = 0xCBF43926
        XCTAssertEqual(ZipWriter.crc32(Data("123456789".utf8)), 0xCBF4_3926)
        XCTAssertEqual(ZipWriter.crc32(Data()), 0)
    }

    func testLineDiff() {
        let d = LineDiff.diff("甲\n乙\n丙", "甲\n丁\n丙")
        XCTAssertEqual(d.map(\.1), ["甲", "乙", "丁", "丙"])
        XCTAssertEqual(d.filter { $0.0 != d[0].0 }.count, 2)
    }

    // 系统识别的结果按确认过的纠错替换：和服务器转写同一套规则（中文原样、英文整词、长的先换、换上去的不再换）
    func testSpeechFixesMatchServer() {
        let fixes = [SpeechFix(wrong: "华南医疗", right: "华澜医疗"), SpeechFix(wrong: "阿德尔瓦", right: "Ardelva"),
                     SpeechFix(wrong: "AI", right: "A.I."), SpeechFix(wrong: "华澜", right: "不该再换")]
        XCTAssertEqual(SpeechFix.apply("和华南医疗开会", fixes), "和华澜医疗开会")
        XCTAssertEqual(SpeechFix.apply("阿德尔瓦的MAIL里说 AI 很好", fixes), "Ardelva的MAIL里说 A.I. 很好")
        XCTAssertEqual(SpeechFix.apply("华南医疗", []), "华南医疗")
        XCTAssertEqual(SpeechFix.apply("", fixes), "")
    }

    func testExecutionModeAndCloudMessageRoundTrip() throws {
        XCTAssertNil(ExecutionModeChoice.default.messageValue)
        XCTAssertEqual(ExecutionModeChoice.plan.messageValue, "plan")
        XCTAssertEqual(ExecutionModeChoice.confirm.messageValue, "confirm")
        XCTAssertNil(ExecutionModeChoice.label(for: nil))
        XCTAssertNil(ExecutionModeChoice.label(for: "default"))
        XCTAssertNotNil(ExecutionModeChoice.label(for: "plan"))
        XCTAssertNotNil(ExecutionModeChoice.label(for: "confirm"))

        var msg = ChatMessage(role: .user, text: "先分析不修改")
        msg.executionMode = "plan"
        let data = try JSONEncoder().encode(CloudMessage(msg))
        let decoded = try JSONDecoder().decode(CloudMessage.self, from: data).toLocal(existing: nil)
        XCTAssertEqual(decoded.executionMode, "plan")

        let hello = CloudHello(lastSeq: 12, device: .init(tools: [], timeZone: "Asia/Shanghai", capabilities: [AskUserQuestionPayload.toolName]))
        let helloJSON = try JSONSerialization.jsonObject(with: try JSONEncoder().encode(hello)) as? [String: Any]
        let device = helloJSON?["device"] as? [String: Any]
        XCTAssertEqual(device?["capabilities"] as? [String], ["ask_user_question"])
    }

    func testAskUserQuestionParseAndAnswerFormatting() {
        XCTAssertNil(AskUserQuestionPayload.parse(arguments: "{}"))
        XCTAssertNil(AskUserQuestionPayload.parse(arguments: #"{"question":"选一个","options":["唯一"]}"#))
        XCTAssertNil(AskUserQuestionPayload.parse(arguments: #"{"question":"选一个","options":["A","A"]}"#))

        let parsed = AskUserQuestionPayload.parse(arguments: #"{"question":"  输出哪种格式？ ","options":[" Markdown ","Word","Word"],"multi_select":true,"allow_custom":false}"#)
        XCTAssertEqual(parsed, AskUserQuestionPayload(question: "输出哪种格式？", options: ["Markdown", "Word"], multiSelect: true, allowCustom: false))

        let submitted = AskUserQuestionAnswer.submitted(selected: ["Markdown", "Word"], custom: " 附目录 ").toolResultPayload
        XCTAssertEqual(submitted?.isError, false)
        XCTAssertEqual(submitted?.text, "用户选择：Markdown、Word\n补充说明：附目录")

        let skipped = AskUserQuestionAnswer.skipped.toolResultPayload
        XCTAssertEqual(skipped?.isError, false)
        XCTAssertTrue(skipped?.text.contains("跳过") == true)

        XCTAssertNil(AskUserQuestionAnswer.dismissed.toolResultPayload)
    }
}
