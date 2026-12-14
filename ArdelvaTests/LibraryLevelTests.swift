import XCTest
@testable import Ardelva

final class LibraryLevelTests: XCTestCase {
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
