import XCTest

/// 原生界面的圆角、图标字号从刻度里取（Theme.Radius、IconSize，见 Ardelva/Design/Theme.swift），不在各个页面里写数字。
/// 这个用例直接读源码检查（只在 swift test 里跑：模拟器上的测试包里没有源码）
final class DesignTokenTests: XCTestCase {
    #if SWIFT_PACKAGE
    private func offenders(_ pattern: String) throws -> [String] {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Ardelva")
        let rx = try NSRegularExpression(pattern: pattern)
        var out: [String] = []
        let files = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)
        while let url = files?.nextObject() as? URL {
            guard url.pathExtension == "swift", !url.path.hasSuffix("Design/Theme.swift"), !url.path.hasSuffix("Design/Typography.swift") else { continue }
            let text = try String(contentsOf: url, encoding: .utf8)
            for (i, line) in text.components(separatedBy: "\n").enumerated()
            where rx.firstMatch(in: line, range: NSRange(location: 0, length: (line as NSString).length)) != nil {
                out.append("\(url.lastPathComponent):\(i + 1) \(line.trimmingCharacters(in: .whitespaces))")
            }
        }
        return out.sorted()
    }

    func testCornerRadiiComeFromTheScale() throws {
        // 4 以上的数字圆角要写成 Theme.Radius.x；3 以下的小细条、乘着动画进度的不算
        let bad = try offenders(#"cornerRadius: (?:[4-9]|[1-9]\d)(?:\.\d+)?(?! \*)\b"#)
        XCTAssertEqual(bad, [], "圆角用 Theme.Radius 里的刻度")
    }

    func testIconSizesComeFromTheScale() throws {
        // 写死字号的 .font(.system(size: 17…)) 换成 .iconFont(.lg…)；按别的尺寸算出来的（头像里的字）不算
        let bad = try offenders(#"\.font\(\.system\(size: \d+(?:\.\d+)?[,)]"#)
        XCTAssertEqual(bad, [], "图标字号用 .iconFont(IconSize)，文字用 .appFont(样式)")
    }
    #endif
}
