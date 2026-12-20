import EventKit
import XCTest

/// 在模拟器里把 App 真的跑一遍：登录、按步骤点按和输入、每一步截图。
/// 用来看界面上的实际效果（白屏、流式输出、切后台），单元测试看不到这些。
///
/// 需要一台测试服务器和它的访问令牌，所以平时不跑；给了配置文件才跑：
///   ARDELVA_UITEST_CONFIG  JSON 文件：{"server": "https://…", "token": "…"}（放在仓库外面，不要提交）
///   ARDELVA_UITEST_STEPS   JSON 文件：要做的步骤（见 Step），不给就只登录、截一张图
///   ARDELVA_UITEST_OUT     截图和界面结构写到哪个文件夹
///   ARDELVA_UITEST_ATTACH  =1 时不重新启动、不登录，接着用已经开着的 App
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
        /// tap、tapAt、drag、type、snap、burst、dump、wait、waitFor、background、foreground、swipe、back、
        /// app（name 是另一个 App 的 bundle id，之后的步骤都对它做；name 为 ardelva 时回到 Ardelva）、
        /// calendarProbe（用 EventKit 写一条不带提醒的日程再读回来，看系统有没有自己加提醒，结果写进 name.txt）
        var `do`: String
        /// tap / waitFor：界面上的文字或读屏标签（包含即可）
        var label: String?
        /// 同名的有好几个时取第几个（从 0 数）
        var index: Int?
        /// type：要输入的文字
        var text: String?
        /// snap / burst / dump：文件名
        var name: String?
        /// wait / waitFor：秒；burst：两张之间隔多久
        var seconds: Double?
        /// burst：连拍几张
        var count: Int?
        /// tapAt：屏幕上的位置，0–1；swipe：up / down / left / right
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
            #else
            app.typeText(config.server + "\n")
            #endif
        }
        tokenRow.tap()
        let field = app.secureTextFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5), "没有出现令牌输入框")
        field.tap()
        Thread.sleep(forTimeInterval: 0.5)
        app.typeText(config.token)
        element("使用这个令牌").tap()
        XCTAssertTrue(waitGone(tokenRow, timeout: 30), "登录没有成功：还停在登录页")
        // 第一次登录后的系统询问（通知等）
        for label in ["允许", "Allow", "好", "OK"] {
            let b = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons[label]
            if b.waitForExistence(timeout: 1) { b.tap() }
        }
    }

    // MARK: 步骤

    private func run(_ s: Step, _ i: Int) throws {
        switch s.do {
        case "tap":
            let e = element(s.label ?? "", index: s.index ?? 0)
            guard e.waitForExistence(timeout: s.seconds ?? 8) else { return missing(s) }
            if e.isHittable { e.tap() } else { e.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
        case "tapAt":
            app.coordinate(withNormalizedOffset: CGVector(dx: s.x ?? 0.5, dy: s.y ?? 0.5)).tap()
        case "drag":
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: s.x ?? 0.5, dy: s.y ?? 0.5))
            let to = app.coordinate(withNormalizedOffset: CGVector(dx: s.toX ?? 0.5, dy: s.toY ?? 0.5))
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
        case "calendarProbe":
            try calendarProbe(s.name ?? "calendar-probe", title: s.text ?? "镜像提醒试验")
        default:
            XCTFail("不认识的步骤：\(s.do)")
        }
    }

    /// 镜像日历的试验：在本机（不同步）的「Ardelva 镜像试验」日历里写一条明天 10 点、不带提醒的日程，
    /// 换一个 EventKit 连接读回来，记下系统有没有给它加上提醒（「设置 › 日历 › 默认提醒时间」会不会套上来）。
    /// 测试进程要先有日历权限：xcrun simctl privacy <模拟器> grant calendar com.ardelva.ArdelvaUITests.xctrunner
    private func calendarProbe(_ name: String, title: String) throws {
        let store = EKEventStore()
        let status = EKEventStore.authorizationStatus(for: .event)
        guard status == .fullAccess else { return record(name, "没有日历权限：\(status.rawValue)") }
        let source = store.sources.first { $0.sourceType == .local } ?? store.defaultCalendarForNewEvents?.source
        guard let source else { return record(name, "没有可用的日历来源") }
        let calendar = store.calendars(for: .event).first { $0.title == "Ardelva 镜像试验" } ?? {
            let c = EKCalendar(for: .event, eventStore: store)
            c.title = "Ardelva 镜像试验"
            c.source = source
            return c
        }()
        if calendar.isNew { try store.saveCalendar(calendar, commit: true) }
        let start = Calendar.current.date(byAdding: .day, value: 1, to: Calendar.current.date(bySettingHour: 10, minute: 0, second: 0, of: Date())!)!
        let event = EKEvent(eventStore: store)
        event.calendar = calendar
        event.title = title
        event.startDate = start
        event.endDate = start.addingTimeInterval(3600)
        event.alarms = nil
        try store.save(event, span: .thisEvent, commit: true)
        let id = event.eventIdentifier ?? ""
        Thread.sleep(forTimeInterval: 2)
        let fresh = EKEventStore()
        let back = fresh.event(withIdentifier: id)
        let alarms = back?.alarms?.map { "\($0.relativeOffset)" } ?? []
        record(name, "来源：\(source.title)（\(source.sourceType.rawValue)）\n日历：\(calendar.title)\n日程：\(title) \(start)\n读回：\(back == nil ? "没找到" : "找到")\nhasAlarms：\(back?.hasAlarms ?? false)\n提醒：\(alarms)")
    }

    private func record(_ name: String, _ text: String) {
        try? text.write(to: out.appendingPathComponent(name + ".txt"), atomically: true, encoding: .utf8)
        let a = XCTAttachment(string: text)
        a.name = name + ".txt"
        a.lifetime = .keepAlways
        add(a)
    }

    private func missing(_ s: Step) {
        if s.optional != true { XCTFail("没有找到「\(s.label ?? "")」") }
    }

    /// 文字或读屏标签包含 label 的第 index 个东西（按钮、文字、输入框都算）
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
