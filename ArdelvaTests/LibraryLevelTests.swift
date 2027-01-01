import XCTest
@testable import Ardelva

final class LibraryLevelTests: XCTestCase {
    func testInspirationFolderAndLocalClock() throws {
        let date = try XCTUnwrap(Calendar(identifier: .gregorian).date(from:
            DateComponents(year: 2026, month: 3, day: 8, hour: 15, minute: 6, second: 9)))
        XCTAssertEqual(NoteLang.inspirationTitle(date), "2026-03-08 15-06-09")
        XCTAssertEqual(NoteLang.en.localName(.inspiration, exists: { $0 == "灵感" }), "灵感")
        XCTAssertTrue(NoteLang.isInspiration("灵感/改名.md"))
        XCTAssertTrue(NoteLang.isInspiration("Inspiration/Note.md"))
        XCTAssertFalse(NoteLang.isInspiration("灵感集/测试.md"))
    }

    func testPendingChangesOnlyAppearInSyncingPersonalLibrary() {
        for mode in [PersonalLibraryMode.unknown, .local, .awaitingLink("account")] {
            XCTAssertNil(mode.pendingSyncCount(14, organization: nil))
        }
        let mode = PersonalLibraryMode.sync
        XCTAssertNil(mode.pendingSyncCount(14, organization: "org"))
        XCTAssertEqual(mode.pendingSyncCount(14, organization: nil), 14)
        XCTAssertNil(mode.pendingSyncCount(0, organization: nil))
    }

    func testPersonalFoldersReturnDirectlyToRoot() {
        XCTAssertEqual(LibraryPlace.personalFolder(""), .root)
        XCTAssertNil(LibraryPlace.root.parent(in: []))
        XCTAssertEqual(LibraryPlace.personal("阅读/稍后").parent(in: []), .personal("阅读"))
        XCTAssertEqual(LibraryPlace.personal("阅读").parent(in: []), .root)
    }

    func testEnterpriseRootAndNestedSpacesUseVisibleHierarchy() throws {
        let rooms = try JSONDecoder().decode([LibraryRoom].self, from: Data("""
        [
          {"id":"all","name":"全员","archived":0,"owner":"u1"},
          {"id":"child","name":"研发","archived":0,"parent":"all"},
          {"id":"other","name":"项目","archived":0,"parent":"unavailable"}
        ]
        """.utf8))
        let roots = LibraryRoom.children(of: nil, in: rooms)
        XCTAssertEqual(roots.map(\.id), ["all", "other"])
        XCTAssertEqual(roots.first?.owner, "u1")
        XCTAssertEqual(LibraryRoom.children(of: "all", in: rooms).map(\.id), ["child"])
        let child = LibraryPlace.room(id: "child", folder: "")
        XCTAssertEqual(LibraryPlace.room(id: "child", folder: "资料").parent(in: rooms), child)
        XCTAssertEqual(child.parent(in: rooms), .room(id: "all", folder: ""))
        XCTAssertEqual(LibraryPlace.room(id: "all", folder: "").parent(in: rooms), .root)
        XCTAssertEqual(LibraryPlace.room(id: "other", folder: "").parent(in: rooms), .root)
        XCTAssertEqual(child.parent(in: []), .root)
    }

    func testLibraryChoiceRequiresCurrentMembership() throws {
        let membership = try JSONDecoder().decode(LibraryMembership.self, from: Data("""
        {"orgs":[{"id":"a","name":"A"},{"id":"b","name":"B"}]}
        """.utf8))
        XCTAssertNil(membership.selected(nil))
        XCTAssertEqual(membership.selected("b")?.name, "B")
        XCTAssertNil(membership.selected("removed"))
        let disabled = try JSONDecoder().decode(LibraryMembership.self, from: Data("""
        {"spacesEnabled":false,"orgs":[{"id":"b","name":"B"}]}
        """.utf8))
        XCTAssertTrue(disabled.available.isEmpty)
        XCTAssertNil(disabled.selected("b"))
    }

    func testSpaceFileMetadataUsesOwnerAndVisibleDescendants() throws {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        let room = try decoder.decode(LibraryRoomContents.self, from: Data("""
        {"owner":"u1","people":[{"id":"u1","name":"小陈"},{"id":"u2","name":"小王"}],"items":[
          {"id":"a","title":"产品/版本/说明","author":"u2","deleted":0,"modified":2000,"size":14},
          {"id":"b","title":"产品/计划","deleted":0,"modified":1000,"size":0},
          {"id":"c","title":"产品/报价","format":"table","deleted":0,"modified":3000,"size":null},
          {"id":"d","title":"产品/旧稿","deleted":1,"modified":4000},
          {"id":"e","title":"模板/正文","deleted":0,"modified":5000}
        ]}
        """.utf8))
        XCTAssertEqual(room.ownerName, "小陈")
        XCTAssertEqual(room.items.map(\.id), ["a", "b", "c"])
        XCTAssertEqual(room.items.map(\.size), [14, 0, nil])
        let files = LibraryLevel(room.items, folder: "", tab: "files")
        XCTAssertEqual(files.folders.first?.modified, Date(timeIntervalSince1970: 2))
        let tables = LibraryLevel(room.items, folder: "", tab: "tables")
        XCTAssertEqual(tables.folders.first?.modified, Date(timeIntervalSince1970: 3))
    }

    func testFileSortTogglesAndKeepsMissingMetadataLast() throws {
        let room = try JSONDecoder().decode(LibraryRoomContents.self, from: Data("""
        {"items":[
          {"id":"a","title":"1","deleted":0,"size":4,"modified":20},
          {"id":"b","title":"2","deleted":0,"size":0,"modified":30},
          {"id":"c","title":"3","deleted":0},
          {"id":"d","title":"10","deleted":0,"size":4,"modified":20}
        ]}
        """.utf8))
        XCTAssertNil(room.ownerName)
        var sort = LibraryFileSort()
        func ids() -> [String] {
            sort.ordered(room.items, modified: { $0.modified }, size: { $0.size }).map(\.id)
        }
        XCTAssertEqual(ids(), ["a", "b", "c", "d"])
        sort.select(.name)
        XCTAssertEqual(ids(), ["d", "c", "b", "a"])
        sort.select(.size)
        XCTAssertEqual(ids(), ["a", "d", "b", "c"])
        sort.select(.size)
        XCTAssertEqual(ids(), ["b", "a", "d", "c"])
        sort.select(.modified)
        XCTAssertEqual(ids(), ["b", "a", "d", "c"])
        sort.select(.modified)
        XCTAssertEqual(ids(), ["a", "d", "b", "c"])
    }

    func testCurrentFolderAndTab() throws {
        let data = Data("""
        [
          {"id":"a","title":"产品/说明.md","deleted":0},
          {"id":"b","title":"产品/版本/2.md","deleted":0},
          {"id":"c","title":"产品/版本/1.md","deleted":0},
          {"id":"d","title":"产品/版本/计划","format":"table","deleted":0},
          {"id":"e","title":"产品/版本/3.md","deleted":1},
          {"id":"f","title":"产品研发/研发.md","deleted":0},
          {"id":"g","title":"模板/空白.md","deleted":0},
          {"id":"h","title":"技能/读书.md","deleted":0}
        ]
        """.utf8)
        let entries = try JSONDecoder().decode([LibraryEntry].self, from: data)
        let root = LibraryLevel(entries, folder: "", tab: "files")
        XCTAssertEqual(Set(root.folders.map(\.name)), ["产品", "产品研发"])
        let files = LibraryLevel(entries, folder: "产品", tab: "files")
        XCTAssertEqual(files.files.map(\.displayName), ["说明"])
        XCTAssertEqual(files.folders.map(\.name), ["版本"])
        XCTAssertEqual(files.folders.first?.count, 2)
        XCTAssertEqual(LibraryLevel(entries, folder: "产品/版本", tab: "files").files.map(\.id), ["c", "b"])
        XCTAssertEqual(LibraryLevel(entries, folder: "产品/版本", tab: "tables").files.map(\.id), ["d"])
    }
}
