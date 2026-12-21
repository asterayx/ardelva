import XCTest
import UIKit
@testable import Ardelva

/// #9：Mac 对话输入框（ChatInputField）把回车登记成按键命令。
/// 真的按键要在 Mac 上测；这里检查登记了哪些键、什么时候可用、触发后做什么。规则本身在 ChatHistoryTests.testReturnKeyAction。
@MainActor
final class ChatInputFieldTests: XCTestCase {
    private var window: UIWindow!
    private var view: ChatInputField.TextView!
    private var sent = 0

    override func setUp() async throws {
        window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 200))
        view = ChatInputField.TextView(frame: CGRect(x: 0, y: 0, width: 320, height: 100))
        view.onReturn = { [unowned self] in sent += 1 }
        window.addSubview(view)
        window.makeKeyAndVisible()
        sent = 0
    }

    override func tearDown() async throws {
        view.removeFromSuperview()
        window.isHidden = true
        window = nil
        view = nil
    }

    private func commands(_ action: Selector) -> [UIKeyCommand] {
        (view.keyCommands ?? []).filter { $0.action == action }
    }
    private let send = #selector(ChatInputField.TextView.returnPressed)
    private let newline = #selector(ChatInputField.TextView.newlinePressed)

    /// 回车和小键盘回车：不带修饰键是发送，带 Shift 或 Option 是换行；都排在系统行为前面
    func testReturnCommands() {
        XCTAssertEqual(Set(commands(send).compactMap(\.input)), ["\r", "\u{3}"])
        XCTAssertTrue(commands(send).allSatisfy { $0.modifierFlags.isEmpty })
        XCTAssertEqual(commands(newline).count, 4)
        for input in ["\r", "\u{3}"] {
            let flags = commands(newline).filter { $0.input == input }.map(\.modifierFlags.rawValue)
            XCTAssertEqual(Set(flags), [UIKeyModifierFlags.shift.rawValue, UIKeyModifierFlags.alternate.rawValue])
        }
        XCTAssertTrue((commands(send) + commands(newline)).allSatisfy(\.wantsPriorityOverSystemBehavior))
        // Command / Control + 回车没有登记，留给菜单快捷键
        let all = (view.keyCommands ?? []).filter { $0.input == "\r" || $0.input == "\u{3}" }
        XCTAssertFalse(all.contains { $0.modifierFlags.contains(.command) || $0.modifierFlags.contains(.control) })
    }

    func testShiftOrOptionReturnInsertsNewline() {
        view.text = "第一行"
        view.selectedRange = NSRange(location: 3, length: 0)
        XCTAssertTrue(view.canPerformAction(newline, withSender: nil))
        view.newlinePressed()
        XCTAssertEqual(view.text, "第一行\n")
        XCTAssertEqual(sent, 0)
    }

    func testReturnSendsWithoutChangingText() {
        view.text = "你好"
        XCTAssertTrue(view.canPerformAction(send, withSender: commands(send).first))
        view.returnPressed()
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(view.text, "你好")
    }

    /// 拼音正在选词：命令不可用，回车留给输入法上屏
    func testReturnIsUnavailableWhileComposing() {
        view.setMarkedText("nihao", selectedRange: NSRange(location: 5, length: 0))
        XCTAssertNotNil(view.markedTextRange)
        XCTAssertFalse(view.canPerformAction(send, withSender: nil))
        XCTAssertFalse(view.canPerformAction(newline, withSender: nil))
        view.unmarkText()
        XCTAssertNil(view.markedTextRange)
        XCTAssertTrue(view.canPerformAction(send, withSender: nil))
        XCTAssertEqual(view.text, "nihao")
        XCTAssertEqual(sent, 0)
    }

    /// Mac 上选词时按回车：输入法先上屏，同一次按键紧跟着触发按键命令。这一次只算上屏，不发送也不换行；之后再按才发送
    func testReturnRightAfterComposingOnlyCommits() async throws {
        view.setMarkedText("nihao", selectedRange: NSRange(location: 5, length: 0))
        view.insertText("nihao")
        XCTAssertNil(view.markedTextRange)
        view.returnPressed()
        view.newlinePressed()
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(view.text, "nihao")

        try await Task.sleep(for: .milliseconds(Int(ChatInputField.TextView.composeGap * 1000) + 100))
        view.returnPressed()
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(view.text, "nihao")
    }

    /// 没有选过词时不受影响：连着按两次回车就是两次
    func testPlainTypingIsNotDelayed() {
        view.insertText("hi")
        view.returnPressed()
        view.returnPressed()
        XCTAssertEqual(sent, 2)
    }

    /// 粘贴进来的换行不是按键，不发送
    func testPastedNewlineDoesNotSend() {
        view.insertText("第一行\n第二行")
        XCTAssertEqual(view.text, "第一行\n第二行")
        XCTAssertEqual(sent, 0)
    }
}
