import XCTest
@testable import Ardelva

// 和服务器共用的对照用例（server/test/fixtures/*.json，作为 fixtures 文件夹打进测试包）。
// 服务器那边的测试读同一份文件：两边的规则写法不同（TypeScript / Swift），结果要一样。

final class BundleToken {}

func fixture(_ name: String) throws -> [String: Any] {
    #if SWIFT_PACKAGE
    // swift test（Linux 上也能跑，见仓库根目录的 Package.swift）：直接读仓库里的用例文件
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("server/test/fixtures")
    let url: URL? = dir.appendingPathComponent("\(name).json")
    #else
    let url = Bundle(for: BundleToken.self).url(forResource: name, withExtension: "json", subdirectory: "fixtures")
    #endif
    let file = try XCTUnwrap(url, "缺少用例 \(name).json")
    return try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
}

func list(_ v: Any?) -> [[String: Any]] { v as? [[String: Any]] ?? [] }
func str(_ v: Any?) -> String? { v is NSNull ? nil : v as? String }
func int(_ v: Any?) -> Int? { v is NSNull ? nil : (v as? NSNumber)?.intValue }
func strs(_ v: Any?) -> [String]? { v is NSNull ? nil : v as? [String] }
func ints(_ v: Any?) -> [Int]? { v is NSNull ? nil : (v as? [NSNumber])?.map(\.intValue) }
func bool(_ v: Any?) -> Bool { (v as? NSNumber)?.boolValue ?? false }
func isNull(_ v: Any?) -> Bool { v == nil || v is NSNull }
