import XCTest
@testable import Ardelva

// 手帐的随手记 / 随心聊：规则在共用的规则包里（server/src/notes/journal.ts，服务器测试覆盖各种情况），
// 这里只检查 Swift 这一层接得对（参数顺序、多行条目、语言）。
final class JournalTests: XCTestCase {
    override func tearDown() { XCTAssertNil(JSCore.lastError) }

    func testJournal() {
        XCTAssertFalse(NoteJournal.worthJotting("好的"))
        XCTAssertFalse(NoteJournal.worthJotting("  "))
        XCTAssertTrue(NoteJournal.worthJotting("帮我订明天的机票"))
        XCTAssertEqual(NoteJournal.jotKey("09:15 说过的  话 → [[页面]]"), "说过的 话")

        let md = "## 随手记\n\n- 09:00 第一条\n  接着写\n- [ ] 待办不算\n\n## 明天\n"
        XCTAssertEqual(NoteJournal.items(md), ["09:00 第一条\n接着写"])

        let added = NoteJournal.append(md, text: "新的一条\n第二行", time: "12:34")
        XCTAssertEqual(NoteJournal.items(added), ["09:00 第一条\n接着写", "12:34 新的一条\n第二行"])
        // 随心聊这一节还没有：建在随手记后面、「明天」之前，标题跟着这篇已有小节的语言（中文），不跟账号语言
        let chat = NoteJournal.append(md, text: "hello", time: "13:00", heading: NoteJournal.chatHeading, lang: .en)
        XCTAssertTrue(chat.contains("## 随心聊\n\n- 13:00 hello"))
        XCTAssertTrue(chat.range(of: "## 随心聊")!.lowerBound < chat.range(of: "## 明天")!.lowerBound)
        // 空白的一篇：按账号语言建小节
        XCTAssertTrue(NoteJournal.append("", text: "hi", time: "08:00", lang: .en).contains("## Jottings"))
        let todo = NoteJournal.appendItem(md, item: ["- [ ] 事项 📅 2026-12-10", "  说明"])
        XCTAssertTrue(todo.contains("- [ ] 事项 📅 2026-12-10\n  说明\n"))
        XCTAssertTrue(NoteJournal.withChatSection(md).contains("## 随心聊"))
        XCTAssertEqual(NoteJournal.time(.init(year: 2026, month: 12, day: 5, hour: 7, minute: 3, second: 0)), "07:03")
    }
}
