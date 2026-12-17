import XCTest
@testable import Ardelva

/// 对话缓存在后台读完后，和这期间已经从服务器同步到的对话合并
final class ConversationCacheTests: XCTestCase {
    private func conversation(_ title: String, messages: [String] = []) -> Conversation {
        Conversation(title: title, messages: messages.map { ChatMessage(role: .assistant, text: $0) })
    }

    func testNothingSyncedYetUsesTheFile() {
        let loaded = [conversation("a", messages: ["1"]), conversation("b")]
        XCTAssertEqual(AppStore.merge(loaded: loaded, current: []), loaded)
    }

    func testCurrentWinsButKeepsCachedMessages() {
        let a = conversation("旧标题", messages: ["缓存的消息"])
        let b = conversation("b", messages: ["旧消息"])
        var a2 = a; a2.title = "新标题"; a2.messages = []
        var b2 = b; b2.messages = [ChatMessage(role: .assistant, text: "新消息")]
        let fresh = conversation("刚同步到的")
        let merged = AppStore.merge(loaded: [a, b], current: [b2, fresh, a2])
        XCTAssertEqual(merged.map(\.title), ["新标题", "b", "刚同步到的"])
        XCTAssertEqual(merged[0].messages.map(\.text), ["缓存的消息"])
        XCTAssertEqual(merged[1].messages.map(\.text), ["新消息"])
    }

    // 文件在后台读的时候，服务器的列表先到了：别的设备上删掉的对话不能跟着文件回来
    func testDeletedOnServerDoesNotComeBack() {
        let a = conversation("a", messages: ["1"]), b = conversation("b", messages: ["2"]), c = conversation("c", messages: ["3"])
        var a2 = a; a2.messages = []
        var c2 = c; c2.messages = []
        let merged = AppStore.merge(loaded: [a, b, c], current: [a2, c2], serverListSeen: true)
        XCTAssertEqual(merged.map(\.title), ["a", "c"])
        XCTAssertEqual(merged.map { $0.messages.map(\.text) }, [["1"], ["3"]], "还在的对话照样用文件里的消息")
    }

    // 服务器明确说一个对话都没有：不把整份旧缓存放回来；还没发出去的空对话留着
    func testEmptyServerListDropsTheCache() {
        let old = conversation("旧的", messages: ["1"]), draft = conversation("刚新建")
        XCTAssertEqual(AppStore.merge(loaded: [old, draft], current: [], serverListSeen: true).map(\.title), ["刚新建"])
        // 还没和服务器对过（离线启动）：缓存照常显示
        XCTAssertEqual(AppStore.merge(loaded: [old, draft], current: []).map(\.title), ["旧的", "刚新建"])
    }

    // 合并的结果和文件里的不一样就要重写文件：服务器说一个都没有时，文件里那些删掉的对话要真的从磁盘上去掉
    func testCacheIsRewrittenWhenMergeDropsConversations() {
        let old = [conversation("旧的", messages: ["1"]), conversation("也是旧的", messages: ["2"])]
        let merged = AppStore.merge(loaded: old, current: [], serverListSeen: true)
        XCTAssertTrue(merged.isEmpty)
        XCTAssertTrue(AppStore.needsSave(loaded: old, merged: merged), "内存里空了，文件也要跟着清")
        // 没变化（离线启动、文件原样用）就不用写
        XCTAssertFalse(AppStore.needsSave(loaded: old, merged: AppStore.merge(loaded: old, current: [])))
    }
}
