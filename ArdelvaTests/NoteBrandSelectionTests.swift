import XCTest
@testable import Ardelva

@MainActor
final class NoteBrandSelectionTests: XCTestCase {
    private let org = "o-" + String(repeating: "a", count: 20)
    private let other = "o-" + String(repeating: "b", count: 20)
    private func reply(_ value: Any, status: Int = 200) throws -> NoteBrandSelection.Reply {
        .init(status: status, data: try JSONSerialization.data(withJSONObject: value))
    }
    private func publication(enabled: Bool = true, allowed: Bool = true, rev: Int = 1) -> [String: Any] {
        ["rev":rev,"brand":["enabled":enabled,"company":"Organization"],"allowPersonal":allowed,"required":false]
    }

    func testDefaultBrandSurvivesSettingsRoundTrip() throws {
        var settings = AppSettings()
        settings.defaultBrand = "none"
        XCTAssertEqual(settings.defaultBrand, "none")
        let restored = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings))
        XCTAssertEqual(restored.defaultBrand, "none")
    }

    func testExplicitPersonalAndNoneNeedNoNetworkEvenWhenPersonalIsDisabled() async throws {
        var settings = AppSettings()
        var personal = BrandSettings()
        personal.company = "Personal"
        personal.enabled = false
        settings.brand = personal
        settings.defaultBrand = "personal"
        let read: (String) async throws -> NoteBrandSelection.Reply = { _ in
            XCTFail("Personal selection must not read organizations")
            throw URLError(.notConnectedToInternet)
        }
        let selected = try await NoteBrandSelection.resolve(settings, read: read)
        XCTAssertEqual(selected.id, "personal")
        XCTAssertEqual(selected.brand?.enabled, true)
        settings.defaultBrand = "none"
        let none = try await NoteBrandSelection.resolve(settings, read: read)
        XCTAssertNil(none.brand)
    }

    func testAutoUsesOnlyCurrentUniqueOrganizationAndPersonalWins() async throws {
        var settings = AppSettings()
        var paths: [String] = []
        let read: (String) async throws -> NoteBrandSelection.Reply = { path in
            paths.append(path)
            if path == "/orgs" { return try self.reply(["orgs":[["id":self.org]]]) }
            return try self.reply(self.publication())
        }
        let selected = try await NoteBrandSelection.resolve(settings, read: read)
        XCTAssertEqual(selected.id, org)
        XCTAssertEqual(selected.brand?.company, "Organization")
        XCTAssertEqual(paths, ["/orgs", "/o/\(org)/brand"])
        var personal = BrandSettings()
        personal.enabled = true
        settings.brand = personal
        paths = []
        let own = try await NoteBrandSelection.resolve(settings, read: read)
        XCTAssertEqual(own.id,"personal")
        XCTAssertTrue(paths.isEmpty)
    }

    func testMultipleOrganizationsAndRevokedExplicitSelectionNeverChooseAnotherLogo() async throws {
        var settings = AppSettings()
        let read: (String) async throws -> NoteBrandSelection.Reply = { path in
            if path == "/orgs" { return try self.reply(["orgs":[["id":self.org],["id":self.other]]]) }
            return try self.reply(self.publication())
        }
        let ambiguous = try await NoteBrandSelection.resolve(settings, read: read)
        XCTAssertNil(ambiguous.brand)
        settings.defaultBrand = org
        for status in [403,404] {
            let revoked = try await NoteBrandSelection.resolve(settings, read: { path in
                XCTAssertEqual(path,"/o/\(self.org)/brand")
                return try self.reply([:],status:status)
            })
            XCTAssertNil(revoked.brand)
        }
        let explicit = try await NoteBrandSelection.resolve(settings, read: { _ in try self.reply(self.publication(enabled:false)) })
        XCTAssertEqual(explicit.brand?.enabled,true)
        let forbidden = try await NoteBrandSelection.resolve(settings, read: { _ in try self.reply(self.publication(allowed:false)) })
        XCTAssertNil(forbidden.brand)
    }

    func testPartialLookupFailureDoesNotMakeOneOrganizationLookUnique() async throws {
        do {
            _ = try await NoteBrandSelection.resolve(AppSettings(), read: { path in
                if path == "/orgs" { return try self.reply(["orgs":[["id":self.org],["id":self.other]]]) }
                return try self.reply(self.publication(), status:path.contains(self.other) ? 500 : 200)
            })
            XCTFail("Must report incomplete organization lookup")
        } catch { XCTAssertEqual((error as NSError).domain,"NoteBrandSelection") }
    }

    func testOfflineLocalAccountAndDisabledOrganization() async throws {
        let local = try await NoteBrandSelection.resolve(AppSettings(), read:nil)
        XCTAssertNil(local.brand)
        let disabled = try await NoteBrandSelection.resolve(AppSettings(), read:{ path in
            if path == "/orgs" { return try self.reply(["orgs":[["id":self.org]]]) }
            return try self.reply(self.publication(enabled:false))
        })
        XCTAssertNil(disabled.brand)
        do {
            _ = try await NoteBrandSelection.resolve(AppSettings(),read:{ _ in throw URLError(.notConnectedToInternet) })
            XCTFail("Must not silently drop a possibly selected organization brand")
        } catch { XCTAssertEqual((error as? URLError)?.code,.notConnectedToInternet) }
    }
}
