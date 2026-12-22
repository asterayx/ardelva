import XCTest
@testable import Ardelva

final class CloudAccountTests: XCTestCase {
    private let a = CloudAccount(server: "agent.example/Team/api/", userID: "alice", token: "new-auth-secret")

    func testInterruptedDeletionOnlyRetriesUnconfirmedSuffix() {
        let ids = [UUID(), UUID(), UUID()]
        var batch = ConversationDeletionBatch(ids: ids)
        XCTAssertEqual(batch.untouched, 2)
        XCTAssertEqual(batch.remaining, ids)
        batch.confirmed(ids[0])
        XCTAssertEqual(batch.untouched, 1)
        XCTAssertEqual(batch.remaining, [ids[1], ids[2]])
        // 回查证实第二个 DELETE 已提交，重复确认不会跳过第三项。
        batch.confirmed(ids[1])
        batch.confirmed(ids[1])
        XCTAssertEqual(batch.remaining, [ids[2]])
        XCTAssertEqual(batch.removed, Array(ids.prefix(2)))
    }

    func testConversationDeletionIncludesTaskSnapshot() throws {
        let task = UUID(), chat = UUID()
        let data = try JSONSerialization.data(withJSONObject: ["id": task.uuidString, "convId": chat.uuidString,
            "title": "Morning", "enabled": true, "revision": 4] as [String: Any])
        let link = try JSONDecoder().decode(ConversationTaskLink.self, from: data)
        XCTAssertEqual(link.convId, chat)
        XCTAssertEqual(link.deletionQuery(pause: true), "?taskId=\(task.uuidString)&taskRevision=4&taskAction=pause")
        XCTAssertTrue(link.deletionQuery(pause: false).hasSuffix("taskAction=keep"))
    }

    @MainActor
    func testDeleteConversationCommitsOnlyAfterConfirmationForSameAccount() async throws {
        enum Failure: Error, Equatable { case offline, conflict, switched }
        let id = UUID()
        let deletion = ConversationDeletion(id: id, linked: nil, pause: false)
        var removed = false
        for failure in [Failure.offline, .conflict, .switched] {
            var current = true
            do {
                try await deletion.perform {
                    if !current { throw Failure.switched }
                } request: { _ in
                    if failure == .switched { current = false } else { throw failure }
                } removeLocal: { removed = true }
                XCTFail("Deletion unexpectedly succeeded")
            } catch let error as Failure {
                XCTAssertEqual(error, failure)
            }
            XCTAssertFalse(removed)
        }
        try await deletion.perform {
        } request: { path in
            XCTAssertEqual(path, "/conversations/" + id.uuidString)
            XCTAssertFalse(removed)
        } removeLocal: { removed = true }
        XCTAssertTrue(removed)
    }

    func testCloudDomainChangePreservesSavedServerAndIsolatesCredentials() {
        let old = "https://agent.ardelva.ai"
        let app = "https://app.ardelva.com"
        XCTAssertEqual(CloudAccount.loginAddress(nil), app)
        XCTAssertEqual(CloudAccount.loginAddress("  "), app)
        XCTAssertEqual(CloudAccount.modelGateway, "https://tg.ardelva.ai/v1")
        for saved in [old, "https://private.example/team", "http://localhost:8787"] {
            XCTAssertEqual(CloudAccount.loginAddress(saved), saved)
            let previous = CloudAccount(server: saved, userID: "alice", token: "old")
            let current = CloudAccount(server: app, userID: "alice", token: "new")
            XCTAssertNil(previous.token(for: app))
            XCTAssertNil(current.token(for: saved))
            XCTAssertNotEqual(previous.scopedKey("provider.id"), current.scopedKey("provider.id"))
        }
    }

    func testNotesBindOnlyTheSameFixedTokenAndServer() {
        let prior = CloudAccount.noteIdentity(server: a.server, token: a.token, userID: nil, digest: "hash-A")
        let bound = CloudAccount.noteIdentity(server: a.server, token: a.token, userID: a.userID, digest: "hash-A")
        XCTAssertEqual(bound.current, a.server + "|alice")
        XCTAssertEqual(bound.fixedToken, prior.current)
        XCTAssertFalse(prior.current.contains(a.token))
        XCTAssertNotEqual(bound.fixedToken, CloudAccount.noteIdentity(server: "https://other.example", token: a.token, userID: nil, digest: "hash-A").current)
        XCTAssertNotEqual(bound.fixedToken, CloudAccount.noteIdentity(server: a.server, token: "other", userID: nil, digest: "hash-B").current)
        XCTAssertNil(CloudAccount.noteIdentity(server: a.server, token: "alice~id~proof", userID: a.userID, digest: "hash-C").fixedToken)
    }

    func testTokenIsBoundToExactServerAndPath() {
        XCTAssertEqual(a.token(for: "https://agent.example/Team/"), a.token)
        for other in ["http://agent.example/Team", "agent.example/Team2", "agent.example/team",
                      "agent.example:444/Team", "agent.example.example/Team", ""] {
            XCTAssertNil(a.token(for: other))
        }
    }

    func testCredentialScopesAreIndependentAndStableAcrossRotation() throws {
        let b = CloudAccount(server: a.server, userID: "bob", token: a.token)
        let c = CloudAccount(server: "intranet.example", userID: a.userID, token: a.token)
        let rotated = CloudAccount(server: a.server, userID: a.userID, token: "new")
        XCTAssertEqual(a.scope, rotated.scope)
        XCTAssertFalse(a.scope.contains(a.token))
        XCTAssertEqual(a.scopedKey("cloud.token"), "cloud.token")
        for key in ["provider.id", "service.id", "mcp.id", "tool.id"] {
            XCTAssertNotEqual(a.scopedKey(key), key)
            XCTAssertNotEqual(a.scopedKey(key), b.scopedKey(key))
            XCTAssertNotEqual(a.scopedKey(key), c.scopedKey(key))
        }
        XCTAssertEqual(try JSONDecoder().decode(CloudAccount.self, from: JSONEncoder().encode(a)), a)
    }
}
