import XCTest

/// 原生界面的风格细节：颜色、圆角和网页（server/web/styles.css）是同一套；圆角、图标字号、文字字体、颜色、
/// 排列间距都从 Ardelva/Design/Theme.swift、Typography.swift 里取，不在各个页面里写数字或系统默认值。
/// 这个用例直接读源码检查（只在 swift test 里跑：模拟器上的测试包里没有源码）
final class DesignTokenTests: XCTestCase {
    #if SWIFT_PACKAGE
    private func offenders(_ pattern: String) throws -> [String] {
        let root = Self.root.appendingPathComponent("Ardelva")
        let rx = try NSRegularExpression(pattern: pattern)
        var out: [String] = []
        let files = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)
        while let url = files?.nextObject() as? URL {
            guard url.pathExtension == "swift", !url.path.hasSuffix("Design/Theme.swift"), !url.path.hasSuffix("Design/Typography.swift"),
                  !url.path.hasSuffix("Shared/StatusColor.swift") else { continue }
            let text = try String(contentsOf: url, encoding: .utf8)
            for (i, line) in text.components(separatedBy: "\n").enumerated()
            where rx.firstMatch(in: line, range: NSRange(location: 0, length: (line as NSString).length)) != nil {
                out.append("\(url.lastPathComponent):\(i + 1) \(line.trimmingCharacters(in: .whitespaces))")
            }
        }
        return out.sorted()
    }

    private static let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()

    private func read(_ path: String) throws -> String {
        try String(contentsOf: Self.root.appendingPathComponent(path), encoding: .utf8)
    }

    private func matches(_ pattern: String, in text: String) throws -> [[String]] {
        let rx = try NSRegularExpression(pattern: pattern, options: [.dotMatchesLineSeparators])
        let ns = text as NSString
        return rx.matches(in: text, range: NSRange(location: 0, length: ns.length)).map { m in
            (0..<m.numberOfRanges).map { m.range(at: $0).location == NSNotFound ? "" : ns.substring(with: m.range(at: $0)) }
        }
    }

    /// 网页 styles.css 里 :root（浅色）或 :root[data-theme="dark"]（深色）定义的变量，后面的定义盖掉前面的
    private func webVariables(dark: Bool) throws -> [String: String] {
        var css = try read("server/web/styles.css")
        for imp in try matches(#"@import\s+"\.\/([^"]+)";"#, in: css) {
            css += "\n" + (try read("server/web/" + imp[1]))
        }
        let head = dark ? #":root\[data-theme="dark"\]"# : ":root"
        var out: [String: String] = [:]
        for block in try matches(#"(?:^|\n)"# + head + #" \{(.*?)\}"#, in: css) {
            for v in try matches(#"(--[a-z0-9-]+):\s*([^;}]+)"#, in: block[1]) {
                out[v[1]] = v[2].trimmingCharacters(in: .whitespaces).lowercased()
            }
        }
        return out
    }

    /// Theme.swift 里 static let 名字 = dynamic(light: 0x…, dark: 0x…) 的两个颜色
    private func nativeColors() throws -> [String: (light: String, dark: String)] {
        var out: [String: (light: String, dark: String)] = [:]
        for m in try matches(#"static let (\w+) = dynamic\(light: 0x([0-9A-Fa-f]{6}), dark: 0x([0-9A-Fa-f]{6})\)"#, in: try read("Ardelva/Design/Theme.swift")) {
            out[m[1]] = ("#" + m[2].lowercased(), "#" + m[3].lowercased())
        }
        return out
    }

    // MARK: 和网页是同一套

    func testColorsMatchTheWeb() throws {
        // 原生的颜色名 → 网页的变量。两边要改一起改；原生独有的（卡片、输入框底色、代码高亮）不在这里
        let pairs: [(String, String)] = [
            ("canvas", "--bg"), ("surface", "--card"), ("ink", "--ink"), ("secondaryInk", "--ink-2"), ("tertiaryInk", "--ink-3"),
            ("hairline", "--hairline"), ("userBubble", "--user-bubble"), ("codeBackground", "--code-bg"),
            ("inlineCodeBackground", "--inline-code-bg"), ("action", "--action"), ("actionBackground", "--action-bg"),
            ("lake", "--lake"), ("leaf", "--leaf"), ("clay", "--clay"),
            ("danger", "--danger"), ("ok", "--ok"), ("warn", "--warn"), ("link", "--link"),
        ]
        let native = try nativeColors(), light = try webVariables(dark: false), dark = try webVariables(dark: true)
        var bad: [String] = []
        for (name, variable) in pairs {
            guard let n = native[name] else { bad.append("Theme.\(name) 不见了"); continue }
            if n.light != light[variable] { bad.append("Theme.\(name) 浅色 \(n.light)，网页 \(variable) 是 \(light[variable] ?? "没有")") }
            if n.dark != dark[variable] { bad.append("Theme.\(name) 深色 \(n.dark)，网页 \(variable) 是 \(dark[variable] ?? "没有")") }
        }
        XCTAssertEqual(bad, [], "原生和网页的颜色要一样（Ardelva/Design/Theme.swift 和 server/web/styles.css）")
    }

    func testExtensionColorsMatchTheTheme() throws {
        // 扩展、小组件、Mac 录音助手用 StatusColor（那几个目标里没有 Theme），数值要和 Theme 的同名颜色一样
        let native = try nativeColors()
        let shared = try matches(#"static let (\w+) = shared\(light: 0x([0-9A-Fa-f]{6}), dark: 0x([0-9A-Fa-f]{6})\)"#, in: try read("Ardelva/Shared/StatusColor.swift"))
        XCTAssertEqual(shared.map { $0[1] }.sorted(), ["action", "danger", "ok", "warn"])
        for m in shared {
            let theme = try XCTUnwrap(native[m[1]], "Theme.\(m[1])")
            XCTAssertEqual(["#" + m[2].lowercased(), "#" + m[3].lowercased()], [theme.light, theme.dark], "StatusColor.\(m[1]) 和 Theme.\(m[1]) 一样")
        }
        // 这几个目标里也不直接写系统的红绿橙蓝和 accentColor（扩展里的 accentColor 是系统蓝）
        var bad: [String] = []
        let pattern = try NSRegularExpression(pattern: #"(?:Color\.|[(,:?] ?\.)(?:red|green|orange|blue|yellow|purple|pink|teal|indigo|mint|cyan|accentColor)\b(?!:)"#)
        for dir in ["Extensions", "Mac"] {
            let base = Self.root.appendingPathComponent(dir)
            guard let files = FileManager.default.enumerator(at: base, includingPropertiesForKeys: nil) else { continue }
            for case let url as URL in files where url.pathExtension == "swift" {
                let text = try String(contentsOf: url, encoding: .utf8)
                for (i, line) in text.components(separatedBy: "\n").enumerated()
                where pattern.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) != nil {
                    bad.append("\(url.lastPathComponent):\(i + 1)")
                }
            }
        }
        XCTAssertEqual(bad, [], "扩展、小组件、Mac 录音助手的颜色用 StatusColor.action / .danger / .ok / .warn")
    }

    func testAccentColorIsTheActionColor() throws {
        // 系统控件（导航栏按钮、链接样式的按钮、开关）用的全局强调色是资源里的 AccentColor，要和 Theme.action 一样
        let json = try read("Ardelva/Assets.xcassets/AccentColor.colorset/Contents.json")
        let found = try matches(#""red" : "0x([0-9A-Fa-f]{2})", "green" : "0x([0-9A-Fa-f]{2})", "blue" : "0x([0-9A-Fa-f]{2})""#, in: json)
            .map { "#" + ($0[1] + $0[2] + $0[3]).lowercased() }
        let action = try XCTUnwrap(try nativeColors()["action"])
        XCTAssertEqual(found, [action.light, action.dark], "AccentColor（浅色、深色）和 Theme.action 一样")
    }

    func testRadiusScaleMatchesTheWeb() throws {
        let web = try webVariables(dark: false)
        let theme = try read("Ardelva/Design/Theme.swift")
        let names = [("xs", "--r-xs"), ("sm", "--r-sm"), ("md", "--r-md"), ("lg", "--r-lg"), ("xl", "--r-xl"), ("xxl", "--r-2xl"), ("xxxl", "--r-3xl")]
        let block = try matches(#"enum Radius \{(.*?)\}"#, in: theme).first?[1] ?? ""
        var bad: [String] = []
        for (name, variable) in names {
            let value = try matches("static let \(name): CGFloat = (\\d+)", in: block).first?[1]
            if value.map({ $0 + "px" }) != web[variable] { bad.append("Radius.\(name) = \(value ?? "没有")，网页 \(variable) 是 \(web[variable] ?? "没有")") }
        }
        XCTAssertEqual(bad, [], "圆角刻度和网页的 --r-* 一一对应")
    }

    // MARK: 页面里不另写一套

    func testColorsComeFromTheTheme() throws {
        // 语音模式整屏是自己的深色渐变场景；PDF 是打印出来的纸面，不跟界面的深浅色走
        let skip = ["VoiceModeView.swift", "NotePDF.swift"]
        let raw = try offenders(#"\b(?:UI)?Color\((?:red:|hex:|\.sRGB)"#).filter { line in !skip.contains { line.hasPrefix($0) } }
        XCTAssertEqual(raw, [], "颜色在 Theme 里起名字，页面里不直接写数值")
        let system = try offenders(#"(?:Color\.|[(,:?] ?\.)(?:red|green|orange|blue|yellow|purple|pink|teal|indigo|mint|cyan)\b(?!:)"#)
            .filter { line in !skip.contains { line.hasPrefix($0) } }
        XCTAssertEqual(system, [], "出错、完成、提醒用 Theme.danger / .ok / .warn，强调用 Theme.action，不直接用系统的红绿橙蓝")
    }

    func testBackgroundsComeFromTheTheme() throws {
        // 系统的底色（白、分组灰，深色下是纯黑）和网页的暖白 / 深青不是一套：页面底用 Theme.canvas，浮起来的面用 Theme.surface，卡片用 Theme.card
        let bad = try offenders(#"Color\((?:uiColor: )?\.(?:system|secondarySystem|tertiarySystem)(?:Grouped)?Background\)"#)
        XCTAssertEqual(bad, [], "底色用 Theme.canvas / .surface / .card")
        let lists = try offenders(#"\.listStyle\(\.(?:plain|insetGrouped)\)(?!\.canvasBackground\(\))"#)
        XCTAssertEqual(lists, [], "List 的 .listStyle(…) 后面接 .canvasBackground()")
    }

    func testTextUsesTheAppFont() throws {
        // .font(.caption) 是系统字体（苹方 / SF），和别处的 Noto 不是一套；要拼接 Text 的地方写 .font(Typography.font(.caption))
        let bad = try offenders(#"(?<!Typography)\.font\(\.(?:body|caption2?|footnote|headline|subheadline|title[23]?|largeTitle|callout)\b"#)
        XCTAssertEqual(bad, [], "文字用 .appFont(样式)")
    }

    func testStackSpacingComesFromTheScale() throws {
        // 24 以下只用 0–4、6、8、10、12、14、16、20、24；画图形用的尺寸在行尾写「// 图形尺寸」
        let bad = try offenders(#"spacing: (?:5|7|9|11|13|15|17|18|19|21|22|23)\b(?!.*// 图形尺寸)"#)
        XCTAssertEqual(bad, [], "排列的间距用刻度上的数（见 Theme.Space）")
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
