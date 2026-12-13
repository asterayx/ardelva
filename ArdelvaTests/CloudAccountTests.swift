import XCTest
@testable import Ardelva

final class CloudAccountTests: XCTestCase {
    private let a = CloudAccount(server: "agent.example/Team/api/", userID: "alice", token: "new-auth-secret")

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
