import XCTest
@testable import Ardelva

final class ChatHistoryTests: XCTestCase {
    private struct Row: Identifiable { let id = UUID() }
    private func rows(_ count: Int) -> [Row] { (0..<count).map { _ in Row() } }

    func testEmptyAndPageBoundary() {
        var history = ChatHistory()
        for size in [0, 1, 159, 160] {
            let messages = rows(size)
            XCTAssertEqual(history.start(in: messages), 0)
            XCTAssertNil(history.earlier(in: messages))
        }
        XCTAssertEqual(history.start(in: rows(161)), 1)
        XCTAssertTrue(history.following)
    }

    func testEarlierReturnsReadingAnchorAndKeepsNewMessages() {
        var history = ChatHistory()
        var messages = rows(321)
        XCTAssertEqual(history.earlier(in: messages), messages[161].id)
        XCTAssertEqual(history.start(in: messages), 1)
        XCTAssertFalse(history.following)
        messages.append(Row())
        XCTAssertEqual(history.earlier(in: messages), messages[1].id)
        XCTAssertEqual(history.start(in: messages), 0)
        XCTAssertNil(history.earlier(in: messages))
        history.latest()
        XCTAssertTrue(history.following)
        XCTAssertEqual(history.start(in: messages), 162)
    }

    func testReadingDuringStreamingAndServerRefresh() {
        var history = ChatHistory()
        var messages = rows(10_000)
        history.pause(in: messages)
        let anchor = messages[9840].id
        messages.append(contentsOf: rows(50))
        XCTAssertEqual(history.start(in: messages), 9840)
        messages.insert(Row(), at: 0)
        XCTAssertEqual(messages[history.start(in: messages)].id, anchor)
        messages.removeAll { $0.id == anchor }
        XCTAssertEqual(history.start(in: messages), messages.count - 160)
        XCTAssertEqual(history.start(in: [Row]()), 0)
    }

    func testStreamAndKeyboardFollowOnlyWhenReadingLatest() {
        let messages = rows(400)
        var history = ChatHistory()
        let bottom = ChatViewport(height: 1200, visibleHeight: 600, bottom: 1200)
        let keyboard = ChatViewport(height: 1200, visibleHeight: 300, bottom: 900)
        XCTAssertTrue(history.update(keyboard, from: bottom, messages: messages))
        let reading = ChatViewport(height: 1200, visibleHeight: 600, bottom: 700)
        XCTAssertFalse(history.update(reading, from: bottom, messages: messages))
        XCTAssertFalse(history.following)
        let stream = ChatViewport(height: 1800, visibleHeight: 600, bottom: 700)
        XCTAssertFalse(history.update(stream, from: reading, messages: messages))
        XCTAssertFalse(history.update(keyboard, from: stream, messages: messages))
        XCTAssertFalse(history.following)
        XCTAssertNotNil(history.earlier(in: messages))
        XCTAssertFalse(history.update(bottom, from: reading, messages: messages))
        XCTAssertTrue(history.following)
        XCTAssertEqual(history.start(in: messages), 80)
        history.latest()
        XCTAssertEqual(history.start(in: messages), 240)
    }

    func testViewportIgnoresSmallScrollAndDetectsResize() {
        let bottom = ChatViewport(height: 1000, visibleHeight: 500, bottom: 1000)
        XCTAssertEqual(bottom, ChatViewport(height: 1000, visibleHeight: 500, bottom: 920))
        let reading = ChatViewport(height: 1000, visibleHeight: 500, bottom: 919)
        XCTAssertFalse(reading.nearBottom)
        XCTAssertFalse(reading.resized(from: bottom))
        XCTAssertTrue(ChatViewport(height: 1000, visibleHeight: 300, bottom: 800).resized(from: bottom))
        XCTAssertTrue(ChatViewport(height: 1200, visibleHeight: 500, bottom: 1000).resized(from: bottom))
    }

    func testShortConversationDoesNotScrollToBottom() {
        var history = ChatHistory()
        let messages = rows(2)
        // 尚未完成首次布局时不主动滚到底部
        XCTAssertFalse(history.shouldScrollToBottom(in: nil))
        // 新窗口里折叠思考/工具调用不足一屏：既不因几何变化滚，也不因新消息 id 变化滚
        let short = ChatViewport(height: 220, visibleHeight: 720, bottom: 720)
        XCTAssertFalse(short.overflows)
        XCTAssertFalse(history.update(short, from: nil, messages: messages))
        XCTAssertFalse(history.shouldScrollToBottom(in: short))
        let exact = ChatViewport(height: 720, visibleHeight: 720, bottom: 720)
        XCTAssertFalse(exact.overflows)
        XCTAssertFalse(history.update(exact, from: short, messages: messages))
        XCTAssertFalse(history.shouldScrollToBottom(in: exact))
        // 内容超过一屏后开始跟随到底部
        let tall = ChatViewport(height: 900, visibleHeight: 720, bottom: 720)
        XCTAssertTrue(tall.overflows)
        XCTAssertTrue(history.update(tall, from: exact, messages: messages))
        XCTAssertTrue(history.shouldScrollToBottom(in: tall))
        // 用户向上翻阅后暂停跟随
        history.pause(in: messages)
        XCTAssertFalse(history.shouldScrollToBottom(in: tall))
    }

    /// #9：只有不带修饰键、输入法没在选词时的回车才发送
    func testReturnKeyAction() {
        XCTAssertEqual(ChatReturnKey.action(shift: false, option: false, command: false, control: false, composing: false), .send)
        XCTAssertEqual(ChatReturnKey.action(shift: true, option: false, command: false, control: false, composing: false), .newline)
        XCTAssertEqual(ChatReturnKey.action(shift: false, option: true, command: false, control: false, composing: false), .newline)
        // 拼音选词时回车上屏字母，不发送、也不另插换行
        XCTAssertEqual(ChatReturnKey.action(shift: false, option: false, command: false, control: false, composing: true), .system)
        XCTAssertEqual(ChatReturnKey.action(shift: true, option: false, command: false, control: false, composing: true), .system)
        XCTAssertEqual(ChatReturnKey.action(shift: false, option: false, command: true, control: false, composing: false), .system)
        XCTAssertEqual(ChatReturnKey.action(shift: false, option: false, command: false, control: true, composing: false), .system)
    }
}
