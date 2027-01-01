import XCTest
@testable import Ardelva

final class ConfigSecretStateTests: XCTestCase {
    func testServerStateTakesPrecedenceOverLocalCache() {
        var state = ConfigSecretState()
        for key in ["mcp.A", "provider.A", "service.A", "tool.A"] {
            state.receive([key], sent: [:])
            XCTAssertTrue(state.contains(key, local: false))
            XCTAssertFalse(state.contains("mcp.B", local: false))
            state.receive([], sent: [:])
            XCTAssertFalse(state.contains(key, local: true))
        }
    }

    func testRestartKeepsOnlyPresenceAndUnsentChanges() throws {
        var state = ConfigSecretState()
        state.receive(["mcp.A", "mcp.B"], sent: ["mcp.A": "example-value"])
        state.edited("mcp.B", present: false)
        let data = try JSONEncoder().encode(state)
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("example-value"))
        var restored = try JSONDecoder().decode(ConfigSecretState.self, from: data)
        XCTAssertTrue(restored.contains("mcp.A", local: false))
        XCTAssertFalse(restored.contains("mcp.B", local: true))
        XCTAssertEqual(restored.pending, ["mcp.B": false])
        restored.forget("mcp.B")
        XCTAssertTrue(restored.pending.isEmpty)
        XCTAssertFalse(restored.contains("mcp.B", local: true))
    }

    func testLocalEditsWhileSyncing() {
        var state = ConfigSecretState()
        let key = "mcp.A"
        state.receive(nil, sent: [:])
        XCTAssertTrue(state.contains(key, local: true))
        state.receive([], sent: [:])
        state.edited(key, present: true)
        state.receive([], sent: [:])
        XCTAssertTrue(state.contains(key, local: false))
        state.edited(key, present: false)
        state.receive([key], sent: [key: "test"])
        XCTAssertFalse(state.contains(key, local: true))
        state.receive([], sent: [key: ""])
        XCTAssertTrue(state.pending.isEmpty)
        state.receive([key], sent: [:])
        XCTAssertTrue(state.contains(key, local: false))
    }
}
