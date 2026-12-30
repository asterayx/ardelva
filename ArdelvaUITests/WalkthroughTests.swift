import XCTest
import UIKit

/// 在模拟器里把 App 真的跑一遍：登录、按步骤点按和输入、每一步截图。
/// 用来看界面上的实际效果（白屏、流式输出、切后台），单元测试看不到这些。
///
/// 需要一台测试服务器和它的访问令牌，所以平时不跑；给了配置文件才跑：
///   ARDELVA_UITEST_CONFIG  JSON 文件：{"server": "https://…", "token": "…"}（放在仓库外面，不要提交）
///   ARDELVA_UITEST_STEPS   JSON 文件：要做的步骤（见 Step），不给就只登录、截一张图
///   ARDELVA_UITEST_OUT     截图和界面结构写到哪个文件夹
///   ARDELVA_UITEST_ATTACH  =1 时不重新启动、不登录，接着用已经开着的 App
///   ARDELVA_UITEST_KEYCHAIN =memory 时 App 不用钥匙串（虚拟机里本机签名的 Mac 测试包）
/// 用 xcodebuild 跑时变量名前面加 TEST_RUNNER_：
///   xcodebuild -project Ardelva.xcodeproj -scheme ArdelvaUITests -destination 'platform=iOS Simulator,name=…' test \
///     TEST_RUNNER_ARDELVA_UITEST_CONFIG=/path/config.json TEST_RUNNER_ARDELVA_UITEST_STEPS=/path/steps.json TEST_RUNNER_ARDELVA_UITEST_OUT=/path/out
final class WalkthroughTests: XCTestCase {
    private struct Config: Decodable {
        var server: String
        var token: String
    }

    /// 一步：只填用到的那几项
    private struct Step: Decodable {
        /// tap、tapAt、press（长按）、doubleTap、drag、type、key、snap、burst、dump、wait、waitFor、background、foreground、swipe、back、
        /// app（name 是另一个 App 的 bundle id，之后的步骤都对它做；name 为 ardelva 时回到 Ardelva）
        var `do`: String
        /// tap / press / doubleTap / waitFor：界面上的文字或读屏标签（包含即可）
        var label: String?
        /// 同名的有好几个时取第几个（从 0 数）
        var index: Int?
        /// type：要输入的文字；key：按的键（如 "3"），label 写修饰键（cmd、opt、shift、ctrl，逗号隔开）
        var text: String?
        /// snap / burst / dump：文件名
        var name: String?
        /// wait / waitFor：秒；burst：两张之间隔多久；press：按多久
        var seconds: Double?
        /// burst：连拍几张
        var count: Int?
        /// tapAt / press / doubleTap（没给 label 时）：屏幕上的位置，0–1；swipe：up / down / left / right
        var x: Double?
        var y: Double?
        var direction: String?
        /// drag：从 (x, y) 慢慢拖到 (toX, toY)，用来滑某一块里的内容
        var toX: Double?
        var toY: Double?
        /// 找不到也接着往下做（默认找不到就算失败）
        var optional: Bool?
    }

    private var app: XCUIApplication!
    private var out: URL!

    override func setUpWithError() throws {
        continueAfterFailure = true
        let env = ProcessInfo.processInfo.environment
        guard env["ARDELVA_UITEST_CONFIG"] != nil else { throw XCTSkip("没有给 ARDELVA_UITEST_CONFIG，不跑界面走查") }
        out = URL(fileURLWithPath: env["ARDELVA_UITEST_OUT"] ?? NSTemporaryDirectory()).appendingPathComponent("", isDirectory: true)
        // Mac 上测试进程在沙盒里，可能建不了这个文件夹：截图另外放在测试结果里，这里不算失败
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
    }

    func testWalkthrough() throws {
        let env = ProcessInfo.processInfo.environment
        let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: URL(fileURLWithPath: env["ARDELVA_UITEST_CONFIG"]!)))
        var steps: [Step] = []
        if let path = env["ARDELVA_UITEST_STEPS"] {
            steps = try JSONDecoder().decode([Step].self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        }

        app = XCUIApplication()
        // ARDELVA_UITEST_ATTACH=1：不重新启动，接着用已经开着的 App（Mac 上先手动登录好再走查）
        // ARDELVA_UITEST_KEYCHAIN=memory：App 把登录信息只放在内存里（本机签名的 Mac 测试包写不进钥匙串，见 Keychain.swift）
        if let k = env["ARDELVA_UITEST_KEYCHAIN"] { app.launchEnvironment["ARDELVA_UITEST_KEYCHAIN"] = k }
        // ARDELVA_PERF=1：App 量点按响应和掉帧，写到 ARDELVA_PERF_LOG（见 PerfProbe）
        for k in ["ARDELVA_PERF", "ARDELVA_PERF_LOG"] { if let v = env[k] { app.launchEnvironment[k] = v } }
        if env["ARDELVA_UITEST_ATTACH"] == "1" { app.activate() } else { app.launch() }
        if env["ARDELVA_UITEST_ATTACH"] != "1" { try signInIfNeeded(config) }
        snap("00-start")
        dump("00-start")

        for (i, step) in steps.enumerated() {
            try XCTContext.runActivity(named: "\(i) \(step.do) \(step.label ?? step.name ?? "")") { _ in try run(step, i) }
        }
    }

    // MARK: 登录

    private func signInIfNeeded(_ config: Config) throws {
        let tokenRow = element("使用访问令牌")
        guard tokenRow.waitForExistence(timeout: 12) else { return }   // 已经登录过了
        let server = app.textFields.firstMatch
        if server.waitForExistence(timeout: 3), (server.value as? String) != config.server {
            // 点在输入框最右边，光标才在文字末尾（点中间的话只删得掉光标前面那一半）
            server.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
            let old = (server.value as? String) ?? ""
            // 往 App 里打字（不指定输入框）：Mac 版上输入框拿到了焦点，XCUITest 也常说它没有
            Thread.sleep(forTimeInterval: 0.5)
            app.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count + 2))
            // Mac 版上回车会直接按下默认的「登录」按钮（打开浏览器登录），所以只在 iOS 上用回车收起键盘
            #if targetEnvironment(macCatalyst)
            app.typeText(config.server)
            // 有时输入框没拿到焦点，字打到别处去了：直接往输入框里再打一次
            if (server.value as? String) != config.server {
                server.tap()
                Thread.sleep(forTimeInterval: 0.5)
                server.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: ((server.value as? String) ?? "").count + 2) + config.server)
            }
            #else
            app.typeText(config.server + "\n")
            #endif
        }
        tokenRow.tap()
        let field = app.secureTextFields.firstMatch
        #if targetEnvironment(macCatalyst)
        // Mac 上展开行可能只认小三角
        if !field.waitForExistence(timeout: 2) { app.disclosureTriangles["使用访问令牌"].firstMatch.tap() }
        #endif
        XCTAssertTrue(field.waitForExistence(timeout: 5), "没有出现令牌输入框")
        field.tap()
        Thread.sleep(forTimeInterval: 0.5)
        app.typeText(config.token)
        element("使用这个令牌").tap()
        XCTAssertTrue(waitGone(tokenRow, timeout: 30), "登录没有成功：还停在登录页")
        // 第一次登录后的系统询问（通知等）；Mac 上没有 springboard，系统询问在通知中心，不挡 App
        #if !targetEnvironment(macCatalyst)
        for label in ["允许", "Allow", "好", "OK"] {
            let b = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons[label]
            if b.waitForExistence(timeout: 1) { b.tap() }
        }
        #endif
    }

    // MARK: 步骤

    private func run(_ s: Step, _ i: Int) throws {
        switch s.do {
        case "tap":
            let e = element(s.label ?? "", index: s.index ?? 0)
            guard e.waitForExistence(timeout: s.seconds ?? 8) else { return missing(s) }
            // 开关：点右侧的开关本身。iOS 26 起点整行的中间不会切换
            if e.elementType == .switch { e.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap() }
            else if e.isHittable { e.tap() } else { e.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
        case "tapAt":
            surface.coordinate(withNormalizedOffset: CGVector(dx: s.x ?? 0.5, dy: s.y ?? 0.5)).tap()
        case "press", "doubleTap":
            // press：长按（弹出复制等上下文菜单，seconds 是按多久）；doubleTap：双击（选中一个词）。
            // 给了 label 按元素，没给按屏幕位置 (x, y)
            let target: XCUICoordinate
            if let label = s.label {
                let e = element(label, index: s.index ?? 0)
                guard e.waitForExistence(timeout: 8) else { return missing(s) }
                target = e.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            } else {
                target = surface.coordinate(withNormalizedOffset: CGVector(dx: s.x ?? 0.5, dy: s.y ?? 0.5))
            }
            if s.do == "press" { target.press(forDuration: s.seconds ?? 1.0) } else { target.doubleTap() }
        case "key":
            // Mac 版用菜单快捷键切页面（例如 ⌥⌘3 是「计划」），比点按钮稳
            var flags: XCUIElement.KeyModifierFlags = []
            for m in (s.label ?? "").split(separator: ",") {
                switch m.trimmingCharacters(in: .whitespaces) {
                case "cmd": flags.insert(.command)
                case "opt": flags.insert(.option)
                case "shift": flags.insert(.shift)
                case "ctrl": flags.insert(.control)
                default: break
                }
            }
            app.typeKey(s.text ?? "", modifierFlags: flags)
        case "drag":
            let from = surface.coordinate(withNormalizedOffset: CGVector(dx: s.x ?? 0.5, dy: s.y ?? 0.5))
            let to = surface.coordinate(withNormalizedOffset: CGVector(dx: s.toX ?? 0.5, dy: s.toY ?? 0.5))
            from.press(forDuration: 0.05, thenDragTo: to)
        case "type":
            app.typeText(s.text ?? "")
        case "snap":
            snap(s.name ?? "step-\(i)")
        case "burst":
            // 连拍：看转场和加载的过程（白屏有多久、转圈有没有出来）
            for n in 0..<(s.count ?? 5) {
                snap("\(s.name ?? "burst-\(i)")-\(n)")
                Thread.sleep(forTimeInterval: s.seconds ?? 0.3)
            }
        case "dump":
            dump(s.name ?? "step-\(i)")
        case "wait":
            Thread.sleep(forTimeInterval: s.seconds ?? 1)
        case "waitFor":
            if !element(s.label ?? "", index: s.index ?? 0).waitForExistence(timeout: s.seconds ?? 20) { missing(s) }
        case "background":
            // Mac 上没有主屏幕键：把别的 App 切到前面
            #if targetEnvironment(macCatalyst)
            XCUIApplication(bundleIdentifier: "com.apple.finder").activate()
            #else
            XCUIDevice.shared.press(.home)
            #endif
        case "foreground":
            app.activate()
        case "swipe":
            switch s.direction {
            case "down": app.swipeDown()
            case "left": app.swipeLeft()
            case "right": app.swipeRight()
            default: app.swipeUp()
            }
        case "back":
            app.navigationBars.buttons.firstMatch.tap()
        case "app":
            let id = s.name ?? "ardelva"
            app = id == "ardelva" ? XCUIApplication() : XCUIApplication(bundleIdentifier: id)
            app.activate()
        default:
            XCTFail("不认识的步骤：\(s.do)")
        }
    }

    private func missing(_ s: Step) {
        if s.optional != true { XCTFail("没有找到「\(s.label ?? "")」") }
    }

    /// 文字或读屏标签包含 label 的第 index 个东西（按钮、文字、输入框都算）
    /// 按比例定位用的范围：Mac 版的 App 本身没有坐标范围（坐标是无穷大），用它的窗口
    private var surface: XCUIElement {
        #if targetEnvironment(macCatalyst)
        return app.windows.firstMatch
        #else
        return app
        #endif
    }

    private func element(_ label: String, index: Int = 0) -> XCUIElement {
        let p = NSPredicate(format: "label CONTAINS %@ OR identifier CONTAINS %@ OR placeholderValue CONTAINS %@", label, label, label)
        return app.descendants(matching: .any).matching(p).element(boundBy: index)
    }

    private func waitGone(_ e: XCUIElement, timeout: TimeInterval) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: e)
        return XCTWaiter.wait(for: [gone], timeout: timeout) == .completed
    }

    private func snap(_ name: String) {
        // Mac 上只截 App 的窗口，不截整个桌面
        #if targetEnvironment(macCatalyst)
        let shot = app.windows.firstMatch.exists ? app.windows.firstMatch.screenshot() : XCUIScreen.main.screenshot()
        #else
        let shot = XCUIScreen.main.screenshot()
        #endif
        try? shot.pngRepresentation.write(to: out.appendingPathComponent(name + ".png"))
        // 同时放进测试结果里：Mac 上测试进程在沙盒里，写不到外面的文件夹（xcresulttool export attachments 取出来）
        let a = XCTAttachment(screenshot: shot)
        a.name = name + ".png"
        a.lifetime = .keepAlways
        add(a)
    }

    // MARK: 性能（测试计划 3.4）
    // 只在 ARDELVA_UITEST_PERF=1 时跑，结果打印成「[perf] …」并写到 ARDELVA_UITEST_OUT/perf-*.json：
    //   xcodebuild test-without-building … -only-testing:ArdelvaUITests/WalkthroughTests/testPerfLaunch \
    //     -only-testing:ArdelvaUITests/WalkthroughTests/testPerfReadyAndOpenNote TEST_RUNNER_ARDELVA_UITEST_PERF=1 …
    //   ARDELVA_UITEST_NOTE       打开哪篇笔记（库里的路径），默认「关于我.md」（seed-data.mjs 给每个人造的）
    //   ARDELVA_UITEST_NOTE_TEXT  正文里的一段字，出现在屏幕上才算打开了，默认「主要跟进」

    /// 冷启动：XCTest 自带的启动指标（进程启动到第一帧、到能响应操作），跑 5 次
    func testPerfLaunch() throws {
        try perfSetUp()
        let options = XCTMeasureOptions()
        options.iterationCount = 5
        measure(metrics: [XCTApplicationLaunchMetric(waitUntilResponsive: true)], options: options) {
            app.launch()
        }
    }

    /// 启动到可用（底部「知识库」能点）、启动到上次打开的笔记正文显示（App 会恢复到上次的页面，含编辑器网页加载），
    /// 再从计划页用链接打开一篇笔记到正文出现在屏幕上：各 5 次。
    /// 计时含 XCUITest 自己等界面空闲的时间，是上限；纯启动看 testPerfLaunch。
    func testPerfReadyAndOpenNote() throws {
        try perfSetUp()
        let env = ProcessInfo.processInfo.environment
        let note = env["ARDELVA_UITEST_NOTE"] ?? "关于我.md"
        let body = env["ARDELVA_UITEST_NOTE_TEXT"] ?? "主要跟进"
        var url = URLComponents(string: "ardelva://note")!
        url.queryItems = [URLQueryItem(name: "path", value: note)]
        // 先打开一次这篇，下次启动时 App 恢复到它
        try openNote(url.url!, body)
        var ready: [Double] = [], restore: [Double] = [], open: [Double] = []
        for _ in 0..<5 {
            app.terminate()
            let t = Date()
            app.launch()
            XCTAssertTrue(waitShown(app.buttons["知识库"].firstMatch, timeout: 30), "首页没出来")
            ready.append(Date().timeIntervalSince(t))
            XCTAssertTrue(waitShown(noteText(body), timeout: 30), "没有恢复到上次的笔记")
            restore.append(Date().timeIntervalSince(t))
            app.buttons["计划"].firstMatch.tap()
            Thread.sleep(forTimeInterval: 1)
            let o = Date()
            try openNote(url.url!, body)
            open.append(Date().timeIntervalSince(o))
        }
        snap("perf-note")
        report("启动到可用", ready, target: 1.5)
        report("启动到上次的笔记正文显示", restore, target: 1.5)
        report("从计划页打开笔记", open, target: 0.3)
        print("[perf] 以上计时含 XCUITest 等界面空闲的时间；App 自己的时间点在系统日志 com.ardelva.perf（PerfMarks）")
        let json = try JSONSerialization.data(withJSONObject: ["ready": ready, "restoreNote": restore, "openNote": open, "note": note], options: [.prettyPrinted])
        try? json.write(to: out.appendingPathComponent("perf-ready.json"))
        let a = XCTAttachment(data: json, uniformTypeIdentifier: "public.json")
        a.name = "perf-ready.json"
        a.lifetime = .keepAlways
        add(a)
    }

    private func perfSetUp() throws {
        let env = ProcessInfo.processInfo.environment
        guard env["ARDELVA_UITEST_PERF"] == "1" else { throw XCTSkip("没有给 ARDELVA_UITEST_PERF=1，不测性能") }
        let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: URL(fileURLWithPath: env["ARDELVA_UITEST_CONFIG"]!)))
        app = XCUIApplication()
        if let k = env["ARDELVA_UITEST_KEYCHAIN"] { app.launchEnvironment["ARDELVA_UITEST_KEYCHAIN"] = k }
        for k in ["ARDELVA_PERF", "ARDELVA_PERF_LOG"] { if let v = env[k] { app.launchEnvironment[k] = v } }
        app.launch()
        try signInIfNeeded(config)
        XCTAssertTrue(waitShown(app.buttons["知识库"].firstMatch, timeout: 60), "首页没出来")
    }

    /// 用链接打开笔记，等编辑器里出现正文
    private func openNote(_ url: URL, _ body: String) throws {
        // 交给系统打开，App 在前台时直接收到链接（app.open(url) 会先把 App 关掉再带着链接重新启动，量的就成了冷启动）
        // Mac 上也一样，而且重新启动会丢掉内存里的登录（ARDELVA_UITEST_KEYCHAIN=memory）
        XCUIDevice.shared.system.open(url)
        // 系统可能问一句「在 Ardelva 中打开？」
        #if !targetEnvironment(macCatalyst)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for label in ["打开", "Open"] where springboard.buttons[label].exists { springboard.buttons[label].tap() }
        #endif
        XCTAssertTrue(waitShown(noteText(body), timeout: 20), "笔记正文没显示出来")
    }

    /// 编辑器里的一段正文
    private func noteText(_ body: String) -> XCUIElement {
        // 网页里的文字：iOS 上在 label 里，Mac 上在 value 里
        app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", body, body)).firstMatch
    }

    /// 等到出现在屏幕上、能点（藏在别的页面后面的不算）
    private func waitShown(_ e: XCUIElement, timeout: TimeInterval) -> Bool {
        let shown = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == true AND hittable == true"), object: e)
        return XCTWaiter.wait(for: [shown], timeout: timeout) == .completed
    }

    private func report(_ name: String, _ xs: [Double], target: Double) {
        let s = xs.sorted()
        let ms = { (x: Double) in Int((x * 1000).rounded()) }
        print("[perf] \(name)：中位 \(ms(s[s.count / 2])) ms，最大 \(ms(s.last!)) ms（\(xs.count) 次，目标 ≤\(ms(target)) ms）")
    }

    // MARK: 后退 / 前进
    // 宽屏（Mac、iPad）侧栏标题栏上要有后退和前进两个按钮：后退之后前进能点，点了回到刚才的页面

    func testNavHistoryButtons() throws {
        #if !targetEnvironment(macCatalyst)
        if UIDevice.current.userInterfaceIdiom != .pad { throw XCTSkip("手机上没有侧栏的后退 / 前进") }
        #endif
        let env = ProcessInfo.processInfo.environment
        let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: URL(fileURLWithPath: env["ARDELVA_UITEST_CONFIG"]!)))
        app = XCUIApplication()
        if let k = env["ARDELVA_UITEST_KEYCHAIN"] { app.launchEnvironment["ARDELVA_UITEST_KEYCHAIN"] = k }
        app.launch()
        try signInIfNeeded(config)
        let back = app.buttons["后退"].firstMatch, forward = app.buttons["前进"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 60), "没有后退按钮")
        XCTAssertTrue(forward.exists, "没有前进按钮")
        XCTAssertTrue(back.isHittable && forward.isHittable, "后退、前进要都露在外面")
        XCTAssertLessThan(back.frame.maxX, forward.frame.minX + 1, "后退在左，前进在右")
        // 换两个页面，后退一次，前进就能点；前进回到后来的页面。
        // Mac 的界面测试里点顶上的分段和标题栏按钮不起作用：用菜单的快捷键（⌥⌘1/2/3 换页面，⌘[ / ⌘] 后退、前进）
        #if targetEnvironment(macCatalyst)
        let goPage = { (key: String) in self.app.typeKey(key, modifierFlags: [.command, .option]) }
        let goBack = { self.app.typeKey("[", modifierFlags: .command) }
        let goForward = { self.app.typeKey("]", modifierFlags: .command) }
        for key in ["2", "3"] { goPage(key); Thread.sleep(forTimeInterval: 1.5) }
        #else
        let pages = ["助理", "计划"].map { app.buttons[$0].firstMatch }
        for p in pages where p.waitForExistence(timeout: 10) { p.tap(); Thread.sleep(forTimeInterval: 1) }
        let goBack = { back.tap() }
        let goForward = { forward.tap() }
        #endif
        XCTAssertTrue(back.isEnabled, "换过页面后后退能点")
        snap("nav-0-before-back")
        goBack()
        let forwardOK = forward.waitForEnabled(timeout: 5)
        snap("nav-1-after-back")
        if !forwardOK { dump("nav-1-after-back") }
        XCTAssertTrue(forwardOK, "后退之后前进能点")
        // 后退回到了助理（对话）
        XCTAssertTrue(app.buttons["助理"].firstMatch.isSelected, "后退没回到助理")
        goForward()
        Thread.sleep(forTimeInterval: 1.5)
        snap("nav-2-after-forward")
        XCTAssertTrue(app.buttons["计划"].firstMatch.isSelected, "前进没回到计划")
        XCTAssertTrue(back.isEnabled, "前进之后后退能点")
        XCTAssertFalse(forward.isEnabled, "已经是最新的页面，前进变淡")
    }

    // MARK: 文档预览
    // 只在 ARDELVA_UITEST_DOCS=1 时跑：往测试账号传一个 2 MB 以上的 PDF（App 要分段读），用链接打开，
    // 看网页的文档预览在 App 里能用：翻页、摘要、问这份文件、分享。跑完删掉这个文件。

    func testDocumentPreview() throws {
        let env = ProcessInfo.processInfo.environment
        guard env["ARDELVA_UITEST_DOCS"] == "1" else { throw XCTSkip("没有给 ARDELVA_UITEST_DOCS=1，不测文档预览") }
        let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: URL(fileURLWithPath: env["ARDELVA_UITEST_CONFIG"]!)))
        let file = "UI测试/文档预览.pdf"
        let pdf = Self.largePDF()
        XCTAssertGreaterThan(pdf.count, 2_200_000, "PDF 要大于 2 MB，才会走分段读取")
        try notesAPI(config, "PUT", "/notes/blob?path=" + file.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!, body: pdf, type: "application/pdf")
        defer { try? notesAPI(config, "DELETE", "/notes/file?path=" + file.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!) }

        app = XCUIApplication()
        if let k = env["ARDELVA_UITEST_KEYCHAIN"] { app.launchEnvironment["ARDELVA_UITEST_KEYCHAIN"] = k }
        app.launch()
        try signInIfNeeded(config)
        XCTAssertTrue(waitShown(app.buttons["知识库"].firstMatch, timeout: 60), "首页没出来")
        var url = URLComponents(string: "ardelva://note")!
        url.queryItems = [URLQueryItem(name: "path", value: file)]
        XCUIDevice.shared.system.open(url.url!)
        #if !targetEnvironment(macCatalyst)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for label in ["打开", "Open"] where springboard.buttons[label].waitForExistence(timeout: 2) { springboard.buttons[label].tap() }
        #endif

        let web = app.webViews.firstMatch
        // 网页里的文字：iOS 上在 label 里，Mac 上在 value 里
        let text = { (s: String) in web.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", s, s)).firstMatch }
        // 原文要等同步到这台设备：没到之前显示「无法预览」，点重试
        let end = Date().addingTimeInterval(60)
        while !text("1 / 2").exists, Date() < end {
            if web.buttons["重试"].exists { Thread.sleep(forTimeInterval: 3); web.buttons["重试"].tap() }
            Thread.sleep(forTimeInterval: 1)
        }
        XCTAssertTrue(text("1 / 2").exists, "PDF 没显示出来（页码）")
        snap("doc-1-open")
        web.buttons["下一页"].firstMatch.tap()
        XCTAssertTrue(text("2 / 2").waitForExistence(timeout: 10), "翻不到第 2 页")
        // 摘要：AI 摘要，或原文摘录（没配模型、模型超时）。服务器等模型最多 45 秒
        let heading = web.staticTexts.matching(NSPredicate(format: "label IN %@ OR value IN %@", ["AI 摘要", "原文摘录"], ["AI 摘要", "原文摘录"])).firstMatch
        XCTAssertTrue(heading.waitForExistence(timeout: 90), "摘要没出来")
        XCTAssertFalse(text("摘要暂时不可用").exists, "摘要报错")
        snap("doc-2-summary")
        // 要点带页码，点了跳到那一页
        let point = web.buttons.matching(NSPredicate(format: "label CONTAINS %@", "第 1 页")).firstMatch
        XCTAssertTrue(point.waitForExistence(timeout: 10), "没有第 1 页的摘要要点")
        reveal(point)
        point.tap()
        XCTAssertTrue(text("1 / 2").waitForExistence(timeout: 10), "点要点没跳到第 1 页")
        // 手机上点要点会全屏看原文，退出再继续
        let exit = web.buttons["退出全屏"].firstMatch
        if exit.waitForExistence(timeout: 3) { exit.tap() }
        let ask = web.buttons["问这份文件"].firstMatch
        reveal(ask)
        ask.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ OR placeholderValue CONTAINS %@", "问这个文件", "问这个文件")).firstMatch.waitForExistence(timeout: 10), "没打开文档问答")
        snap("doc-3-ask")
        #if targetEnvironment(macCatalyst)
        app.typeKey(.escape, modifierFlags: [])   // Mac 上的弹出页不能往下滑关掉
        #else
        app.swipeDown(velocity: .fast)
        #endif
        let share = web.buttons["分享"].firstMatch
        XCTAssertTrue(share.waitForExistence(timeout: 10))
        reveal(share)
        share.tap()
        XCTAssertTrue(app.otherElements["ActivityListView"].waitForExistence(timeout: 10) || app.navigationBars["UIActivityContentView"].waitForExistence(timeout: 3), "没弹出分享")
        snap("doc-4-share")
    }

    /// 用 Ardelva 打开别的 App 里的文件（打开方式、分享到 Ardelva、拖到程序坞图标）：
    /// 别的文件原样存进知识库的「附件」并用系统预览打开；Markdown、txt 存成笔记直接打开（盖着的预览要关掉）；都要同步到服务器。
    /// ARDELVA_UITEST_DOCS=1 才跑（会往测试账号里存两个文件，跑完删掉）
    func testOpenFilesFromOtherApps() throws {
        let env = ProcessInfo.processInfo.environment
        guard env["ARDELVA_UITEST_DOCS"] == "1" else { throw XCTSkip("没有给 ARDELVA_UITEST_DOCS=1，不测打开文件") }
        let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: URL(fileURLWithPath: env["ARDELVA_UITEST_CONFIG"]!)))
        let fmt = DateFormatter(); fmt.dateFormat = "MMdd-HHmmss"
        let stamp = fmt.string(from: Date())
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("open-files-\(stamp)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let fileName = "UI打开测试 \(stamp).log", txtName = "UI打开测试 \(stamp) 文本.txt", mdName = "UI打开测试 \(stamp).md"
        let file = dir.appendingPathComponent(fileName), txt = dir.appendingPathComponent(txtName), md = dir.appendingPathComponent(mdName)
        try Data(String(repeating: "别的 App 导出的一行日志\n", count: 100).utf8).write(to: file)
        let txtBody = "别的 App 里复制出来的一段文字 \(stamp)"
        try Data(String(repeating: txtBody + "\n", count: 50).utf8).write(to: txt)
        let body = "从别的 App 打开的 Markdown \(stamp)"
        try Data("# UI打开测试\n\n\(body)\n".utf8).write(to: md)

        app = XCUIApplication()
        if let k = env["ARDELVA_UITEST_KEYCHAIN"] { app.launchEnvironment["ARDELVA_UITEST_KEYCHAIN"] = k }
        app.launch()
        try signInIfNeeded(config)
        XCTAssertTrue(waitShown(app.buttons["知识库"].firstMatch, timeout: 60), "首页没出来")

        // Mac 上交给系统打开会用这种文件的默认 App（压缩包是「归档实用工具」），Ardelva 只是「打开方式」里的备选。
        // 这时由跑测试的脚本代替「打开方式 → Ardelva」：测试留一个「<文件>.open-request」，脚本看到后 open -a Ardelva <文件>
        let external = env["ARDELVA_UITEST_OPEN_EXTERNALLY"] == "1"
        func open(_ url: URL) {
            if external { try? Data().write(to: url.appendingPathExtension("open-request")); return }
            XCUIDevice.shared.system.open(url)
            #if !targetEnvironment(macCatalyst)
            let confirm = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons.matching(NSPredicate(format: "label == %@ OR label == %@", "打开", "Open")).firstMatch
            if confirm.waitForExistence(timeout: 3) { confirm.tap() }
            #endif
        }
        // 别的文件（这里是 .log；CSV 在 Mac 上用网页显示，读界面结构会超时）：存进「附件」，系统预览里显示文件名
        open(file)
        let stem = (fileName as NSString).deletingPathExtension
        let preview = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", stem, stem)).firstMatch
        XCTAssertTrue(preview.waitForExistence(timeout: external ? 40 : 20), "别的文件没打开预览")
        snap("open-1-file")
        // 预览上的按钮要能点：点关闭，预览关掉（曾经弹出来以后什么都点不动，只能滚动）
        let close = app.buttons.matching(NSPredicate(format: "label IN %@ OR identifier IN %@", ["关闭", "完成", "Close", "Done"], ["QLOverlayDoneButtonAccessibilityIdentifier", "Done", "close panel button"])).firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 10), "预览上没有关闭按钮")
        close.tap()
        // 文件夹列表里也有这个文件名，看关闭按钮还在不在
        XCTAssertTrue(waitGone(close, timeout: 10), "点了关闭，预览没关掉")
        snap("open-1b-closed")
        // 纯文本（txt）：和 Markdown 一样存成笔记直接打开
        open(txt)
        XCTAssertTrue(waitShown(noteText(txtBody), timeout: external ? 40 : 20), "txt 没打开成笔记")
        snap("open-2-txt")
        // Markdown：存成笔记直接打开
        open(md)
        XCTAssertTrue(waitShown(noteText(body), timeout: external ? 40 : 20), "Markdown 没打开成笔记")
        snap("open-3-md")

        // 冷启动：App 没开着时被别的 App 叫起来打开文件（真机上从别的 App 分享、打开常是这样），预览的按钮也要能点
        let coldName = "UI打开测试 \(stamp) 冷启动.log"
        #if !targetEnvironment(macCatalyst)
        let cold = dir.appendingPathComponent(coldName)
        try Data("冷启动打开的日志\n".utf8).write(to: cold)
        app.terminate()
        open(cold)
        let coldStem = (coldName as NSString).deletingPathExtension
        let coldPreview = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", coldStem, coldStem)).firstMatch
        XCTAssertTrue(coldPreview.waitForExistence(timeout: 30), "冷启动时别的文件没打开预览")
        snap("open-4-cold")
        XCTAssertTrue(close.waitForExistence(timeout: 10), "冷启动的预览上没有关闭按钮")
        close.tap()
        XCTAssertTrue(waitGone(close, timeout: 10), "冷启动：点了关闭，预览没关掉")
        snap("open-4b-cold-closed")
        #endif

        // 都同步到了服务器：.log 在「附件」里，txt、Markdown 存成的笔记内容一字不差
        let base = config.server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/api"
        func get(_ path: String) -> (Int, [String: Any]) {
            var req = URLRequest(url: URL(string: base + "/notes/file?path=" + path.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)!)
            req.setValue("Bearer " + config.token, forHTTPHeaderField: "Authorization")
            req.setValue("1", forHTTPHeaderField: "X-Ardelva")
            let done = expectation(description: "GET " + path)
            var status = 0, data = Data()
            URLSession.shared.dataTask(with: req) { d, r, _ in data = d ?? Data(); status = (r as? HTTPURLResponse)?.statusCode ?? 0; done.fulfill() }.resume()
            wait(for: [done], timeout: 30)
            return (status, (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
        }
        let txtNote = (txtName as NSString).deletingPathExtension + ".md"
        var fileOnServer = false, txtOnServer = "", mdOnServer = ""
        let until = Date().addingTimeInterval(60)
        repeat {
            fileOnServer = get("附件/" + fileName).0 == 200
            txtOnServer = get(txtNote).1["content"] as? String ?? ""
            mdOnServer = get(mdName).1["content"] as? String ?? ""
            if fileOnServer && txtOnServer.contains(txtBody) && mdOnServer.contains(body) { break }
            Thread.sleep(forTimeInterval: 2)
        } while Date() < until
        XCTAssertTrue(fileOnServer, ".log 没有同步到服务器的「附件」")
        XCTAssertTrue(txtOnServer.contains(txtBody), "txt 存成的笔记没有同步到服务器")
        XCTAssertTrue(mdOnServer.contains(body), "笔记没有同步到服务器")
        for p in ["附件/" + fileName, txtNote, mdName, "附件/" + coldName] { try? notesAPI(config, "DELETE", "/notes/file?path=" + p.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!) }
    }

    /// 会议录音（测试计划：会议）：新建临时会议、打开会议笔记、录音（实时字幕默认开、可以单独关）、停止后等服务器转写。
    /// 要让模拟器听到说话：测试跑的同时在 Mac 上用 `say` 放中文语音。ARDELVA_UITEST_MEETING=1 才跑
    func testMeetingRecording() throws {
        let env = ProcessInfo.processInfo.environment
        guard env["ARDELVA_UITEST_MEETING"] == "1" else { throw XCTSkip("没有给 ARDELVA_UITEST_MEETING=1，不测会议录音") }
        let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: URL(fileURLWithPath: env["ARDELVA_UITEST_CONFIG"]!)))
        let f = DateFormatter(); f.dateFormat = "MMdd-HHmmss"
        let body = try JSONSerialization.data(withJSONObject: ["title": "UI 测试会议 " + f.string(from: Date())])
        let res = try apiJSON(config, "POST", "/meetings", body: body)
        let meeting = try XCTUnwrap(res["meeting"] as? [String: Any])
        let notePath = try XCTUnwrap(meeting["notePath"] as? String, "新会议没有会议笔记")

        app = XCUIApplication()
        if let k = env["ARDELVA_UITEST_KEYCHAIN"] { app.launchEnvironment["ARDELVA_UITEST_KEYCHAIN"] = k }
        // 麦克风权限：预先 simctl privacy grant；没授权时点系统弹窗的「允许」
        addUIInterruptionMonitor(withDescription: "麦克风") { alert in
            for l in ["允许", "Allow", "好"] where alert.buttons[l].firstMatch.exists { alert.buttons[l].firstMatch.tap(); return true }
            return false
        }
        // 上次拒绝过也重新问（系统弹窗由下面点「允许」）
        #if !targetEnvironment(macCatalyst)
        app.resetAuthorizationStatus(for: .microphone)
        #endif
        app.launch()
        try signInIfNeeded(config)
        XCTAssertTrue(waitShown(app.buttons["知识库"].firstMatch, timeout: 60), "首页没出来")
        var url = URLComponents(string: "ardelva://note")!
        url.queryItems = [URLQueryItem(name: "path", value: notePath)]
        #if targetEnvironment(macCatalyst)
        let springboard: XCUIApplication = app
        #else
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        #endif
        // 新会议笔记要先同步到这台设备才打得开：没打开（还停在上一篇）就过一会儿再开一次
        let title = meeting["title"] as? String ?? ""
        let heading = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        for _ in 0..<6 where !heading.exists {
            XCUIDevice.shared.system.open(url.url!)
            #if !targetEnvironment(macCatalyst)
            // 系统先问「在 Ardelva 中打开？」，有时过几秒才弹出来
            let confirm = springboard.buttons.matching(NSPredicate(format: "label == %@ OR label == %@", "打开", "Open")).firstMatch
            if confirm.waitForExistence(timeout: 8) { confirm.tap() }
            #endif
            _ = heading.waitForExistence(timeout: 10)
        }
        if !heading.exists { dump("meeting-open-fail"); snap("meeting-open-fail") }
        XCTAssertTrue(heading.exists, "打不开新建的会议笔记")
        // 会议列表刷新后录音条才出来
        let record = app.buttons["录音"].firstMatch
        XCTAssertTrue(record.waitForExistence(timeout: 60), "会议笔记上没有录音条")
        let captions = app.buttons["meeting.captions"]
        XCTAssertTrue(captions.exists, "录音条上没有字幕开关")
        XCTAssertEqual(captions.label, "关闭实时字幕", "实时字幕默认应该开着")
        snap("meeting-1-bar")
        record.tap()
        // 系统弹窗里「允许」可能有两个（允许 / 使用 App 期间允许），点第一个
        for l in ["允许", "Allow"] where springboard.buttons[l].firstMatch.waitForExistence(timeout: 3) { springboard.buttons[l].firstMatch.tap() }
        let stop = app.buttons["停止"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 15), "点了录音没开始录")

        // 字幕：有人说话时 30 秒内应该出字；记下出字的时间
        let caption = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "实时字幕：")).firstMatch
        let t0 = Date()
        let shown = caption.waitForExistence(timeout: 30)
        let firstCaption = Date().timeIntervalSince(t0)
        snap("meeting-2-recording")
        if shown { print("UITEST 字幕出字用时 \(String(format: "%.1f", firstCaption)) 秒：\(caption.label)") }
        else { print("UITEST 30 秒内没有字幕（没人说话，或者识别没出字）") }
        Thread.sleep(forTimeInterval: 15)
        snap("meeting-3-caption")
        if caption.exists { print("UITEST 字幕：\(caption.label)") }

        // 单独关掉这个会议的字幕，再打开
        captions.tap()
        XCTAssertTrue(app.buttons["打开实时字幕"].waitForExistence(timeout: 5), "关不掉字幕")
        XCTAssertFalse(caption.exists, "关了字幕还在显示")
        snap("meeting-4-captions-off")
        Thread.sleep(forTimeInterval: 5)
        app.buttons["meeting.captions"].tap()
        XCTAssertTrue(app.buttons["关闭实时字幕"].waitForExistence(timeout: 5), "打不开字幕")
        Thread.sleep(forTimeInterval: 15)
        snap("meeting-5-captions-on")
        if caption.exists { print("UITEST 重新打开后的字幕：\(caption.label)") }

        // 录音中直接点「整理笔记」：先停掉录音、等最后几段转写完，再整理（纪要不漏结尾）
        app.buttons["整理笔记"].firstMatch.tap()
        let sheet = app.navigationBars["整理笔记"]
        XCTAssertTrue(sheet.waitForExistence(timeout: 10), "没打开整理笔记")
        snap("meeting-6-enhance-wait")
        let waitText = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@ OR label BEGINSWITH %@ OR label BEGINSWITH %@", "正在停止录音", "先等录音上传完", "先等最后")).firstMatch
        XCTAssertTrue(waitText.exists, "录音中点整理，应该先停录、等最后一段传完转写完")
        print("UITEST 整理前等待：\(waitText.exists ? waitText.label : "（已经过去了）")")
        // 整理完自动写进笔记、关掉面板。模型最多 5 分钟
        let gone = NSPredicate(format: "exists == false")
        let closed = expectation(for: gone, evaluatedWith: sheet)
        let r = XCTWaiter.wait(for: [closed], timeout: 330)
        if r != .completed {
            snap("meeting-7-enhance-stuck")
            let st = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "·")).firstMatch
            XCTFail("整理没在 5 分钟内完成：\(st.exists ? st.label : "")")
            return
        }
        XCTAssertTrue(app.buttons["继续录音"].waitForExistence(timeout: 10), "整理后录音条没回到「继续录音」")
        snap("meeting-7-enhanced")
        let failed = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "段失败")).firstMatch
        XCTAssertFalse(failed.exists, "有转写失败的段")
        // 纪要写进了会议笔记（服务器上）
        // 纪要先写进本机的笔记，再同步到服务器：等一会儿
        var content = ""
        let synced = Date().addingTimeInterval(30)
        repeat {
            content = try apiJSON(config, "GET", "/notes/file?id=" + (meeting["noteId"] as! String))["content"] as? String ?? ""
            if content.contains("## ") { break }
            Thread.sleep(forTimeInterval: 2)
        } while Date() < synced
        print("UITEST 整理后的会议笔记：\n\(content)")
        let tr = try apiJSON(config, "GET", "/notes/file?id=" + (meeting["transcriptId"] as! String))["content"] as? String ?? ""
        print("UITEST 转写稿：\n\(tr)")
        XCTAssertTrue(content.contains("我的原始记录") || content.contains("## "), "会议笔记里没有整理出来的纪要")
        let m = try apiJSON(config, "GET", "/meetings/" + (meeting["id"] as! String))
        print("UITEST 服务器上的会议：\(String(describing: (m["meeting"] as? [String: Any])?["chunks"]))")
    }

    /// 调接口拿 JSON
    private func apiJSON(_ config: Config, _ method: String, _ path: String, body: Data? = nil) throws -> [String: Any] {
        var req = URLRequest(url: URL(string: config.server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/api" + path)!)
        req.httpMethod = method
        req.setValue("Bearer " + config.token, forHTTPHeaderField: "Authorization")
        req.setValue("1", forHTTPHeaderField: "X-Ardelva")
        if body != nil { req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        req.httpBody = body
        let done = expectation(description: method + " " + path)
        var data = Data(), status = 0
        URLSession.shared.dataTask(with: req) { d, r, _ in data = d ?? Data(); status = (r as? HTTPURLResponse)?.statusCode ?? 0; done.fulfill() }.resume()
        wait(for: [done], timeout: 60)
        XCTAssertEqual(status, 200, "\(method) \(path)")
        return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    /// 在下面没露出来的：往上滑几下。网页里的元素压在原生标签栏下面也算 hittable，要露到标签栏上方
    private func reveal(_ e: XCUIElement) {
        let bar = app.tabBars.firstMatch
        let bottom = { bar.exists ? bar.frame.minY : self.app.frame.maxY }
        for _ in 0..<8 where !e.isHittable || e.frame.maxY > bottom() - 8 { app.webViews.firstMatch.swipeUp(velocity: .slow) }
    }

    /// 两页的 PDF：第一页一张噪点图（压不小，整个文件 2 MB 以上），两页各有一行字（摘要要点）
    private static func largePDF() -> Data {
        let side = 1100
        var bytes = [UInt8](repeating: 0, count: side * side * 4)
        var x: UInt32 = 2463534242
        for i in bytes.indices { x ^= x << 13; x ^= x >> 17; x ^= x << 5; bytes[i] = i % 4 == 3 ? 255 : UInt8(truncatingIfNeeded: x) }
        let provider = CGDataProvider(data: Data(bytes) as CFData)!
        let image = CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
        let page = CGRect(x: 0, y: 0, width: 612, height: 792)
        return UIGraphicsPDFRenderer(bounds: page).pdfData { c in
            let font: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 24)]
            c.beginPage()
            ("Harbor project plan" as NSString).draw(at: CGPoint(x: 72, y: 72), withAttributes: font)
            UIImage(cgImage: image).draw(in: CGRect(x: 72, y: 140, width: 460, height: 460))
            c.beginPage()
            ("Harbor budget review" as NSString).draw(at: CGPoint(x: 72, y: 72), withAttributes: font)
        }
    }

    /// 直接调测试服务器的接口（准备、清理测试数据）
    private func notesAPI(_ config: Config, _ method: String, _ path: String, body: Data? = nil, type: String? = nil) throws {
        var req = URLRequest(url: URL(string: config.server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/api" + path)!)
        req.httpMethod = method
        req.setValue("Bearer " + config.token, forHTTPHeaderField: "Authorization")
        req.setValue("1", forHTTPHeaderField: "X-Ardelva")
        if let type { req.setValue(type, forHTTPHeaderField: "Content-Type") }
        req.httpBody = body
        let done = expectation(description: method + " " + path)
        var status = 0
        URLSession.shared.dataTask(with: req) { _, r, _ in status = (r as? HTTPURLResponse)?.statusCode ?? 0; done.fulfill() }.resume()
        wait(for: [done], timeout: 120)
        if method != "DELETE" { XCTAssertEqual(status, 200, "\(method) \(path)") }
    }

    /// 界面上现在有哪些东西（写步骤时用来查按钮叫什么）
    private func dump(_ name: String) {
        let text = app.debugDescription
        try? text.write(to: out.appendingPathComponent(name + ".txt"), atomically: true, encoding: .utf8)
        let a = XCTAttachment(string: text)
        a.name = name + ".txt"
        a.lifetime = .keepAlways
        add(a)
    }
}

private extension XCUIElement {
    /// 等它变成能点（isEnabled 不会自己通知，轮询）
    func waitForEnabled(timeout: TimeInterval) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end { if exists && isEnabled { return true }; Thread.sleep(forTimeInterval: 0.2) }
        return exists && isEnabled
    }
}
