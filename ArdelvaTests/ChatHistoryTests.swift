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

    func testTypedNewline() {
        XCTAssertTrue(ChatInput.typedNewline(old: "", new: "\n"))
        XCTAssertTrue(ChatInput.typedNewline(old: "ora是什么？", new: "ora是什么？\n"))
        XCTAssertTrue(ChatInput.typedNewline(old: "第一行\n第二行", new: "第一行\n\n第二行"))
        XCTAssertTrue(ChatInput.typedNewline(old: "ab", new: "a\nb"))
        XCTAssertFalse(ChatInput.typedNewline(old: "a", new: "ab"))
        XCTAssertFalse(ChatInput.typedNewline(old: "a", new: "a\n\n"))
        XCTAssertFalse(ChatInput.typedNewline(old: "a\n", new: "a"))
        XCTAssertFalse(ChatInput.typedNewline(old: "ab", new: "a\nc"))
        XCTAssertFalse(ChatInput.typedNewline(old: "", new: "粘贴的一段\n文字"))
    }
}
