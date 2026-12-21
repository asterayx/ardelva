import SwiftUI
import UIKit

/// Mac 的对话输入框（#9）。SwiftUI 多行 TextField 底下的文字视图会先把回车当换行插进去，onKeyPress 收不到，
/// 所以这里用自己的 UITextView，把回车（带和不带 Shift / Option）登记成排在系统行为前面的按键命令：
/// 没有修饰键时发送，Shift / Option + 回车换行，输入法正在选词时交给输入法上屏（规则见 ChatReturnKey）。
/// 粘贴、拖进来的换行不是按键，照常插入，不会发送。
/// 只有 Mac 用它（ChatViews 的 inputField）；在 iOS 上也编译，这样能在模拟器的单元测试里测（ChatInputFieldTests）。
struct ChatInputField: UIViewRepresentable {
    @Binding var text: String
    var placeholder: String
    @Binding var focused: Bool
    var font: UIFont
    /// 最多显示几行（收起时 1 行，编辑时 6 行），再多就在框里滚动
    var maxLines: Int = 6
    var onReturn: () -> Void

    final class TextView: UITextView {
        var onReturn: () -> Void = {}
        let placeholderLabel = UILabel()

        /// 回车、小键盘回车登记成按键命令，并且排在系统行为前面：Mac 上文字视图自己先处理回车，pressesBegan 收不到。
        /// Shift / Option + 回车也要登记（换行）：不登记的话，Shift + 回车会被当成不带修饰键的那一条而发送出去。
        private static let returnCommands: [UIKeyCommand] = {
            let bindings: [(UIKeyModifierFlags, Selector)] = [
                ([], #selector(returnPressed)), (.shift, #selector(newlinePressed)), (.alternate, #selector(newlinePressed)),
            ]
            var commands: [UIKeyCommand] = []
            for input in ["\r", "\u{3}"] {
                for (flags, action) in bindings {
                    let command = UIKeyCommand(input: input, modifierFlags: flags, action: action)
                    command.wantsPriorityOverSystemBehavior = true
                    commands.append(command)
                }
            }
            return commands
        }()

        override var keyCommands: [UIKeyCommand]? {
            (super.keyCommands ?? []) + Self.returnCommands
        }

        /// 输入法正在选词时都不接：命令不可用，回车就照常交给输入法上屏
        override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
            let composing = markedTextRange != nil
            if action == #selector(returnPressed) {
                return ChatReturnKey.action(shift: false, option: false, command: false, control: false, composing: composing) == .send
            }
            if action == #selector(newlinePressed) {
                return ChatReturnKey.action(shift: true, option: false, command: false, control: false, composing: composing) == .newline
            }
            return super.canPerformAction(action, withSender: sender)
        }

        // Mac 上选词时按回车，输入法先把字上屏，同一次按键随后还会触发上面的按键命令（这时已经没有选词了）。
        // 所以记下选词刚结束的时刻：紧跟着来的那一次回车只算上屏，不发送、也不换行。
        private var composing = false
        private var composedAt: CFTimeInterval = 0
        /// 选词结束后多久以内的回车算同一次按键（秒）。按键重复最快也比这慢
        static let composeGap: CFTimeInterval = 0.15

        func noteComposition() {
            let now = markedTextRange != nil
            if composing && !now { composedAt = CACurrentMediaTime() }
            composing = now
        }
        private var justComposed: Bool { CACurrentMediaTime() - composedAt < Self.composeGap }

        override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
            super.setMarkedText(markedText, selectedRange: selectedRange)
            noteComposition()
        }
        override func unmarkText() {
            super.unmarkText()
            noteComposition()
        }
        override func insertText(_ text: String) {
            super.insertText(text)
            noteComposition()
        }

        @objc func returnPressed() { if !justComposed { onReturn() } }
        @objc func newlinePressed() { if !justComposed { insertText("\n") } }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ChatInputField
        var maxLines: Int
        init(_ parent: ChatInputField) { self.parent = parent; maxLines = parent.maxLines }

        func textViewDidChange(_ view: UITextView) {
            (view as? TextView)?.noteComposition()
            (view as? TextView)?.placeholderLabel.isHidden = !view.text.isEmpty
            if parent.text != view.text { parent.text = view.text }
            view.invalidateIntrinsicContentSize()
        }
        func textViewDidBeginEditing(_ view: UITextView) { if !parent.focused { parent.focused = true } }
        func textViewDidEndEditing(_ view: UITextView) { if parent.focused { parent.focused = false } }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> TextView {
        let view = TextView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.isScrollEnabled = false
        view.textColor = .label
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let label = view.placeholderLabel
        label.textColor = .placeholderText
        label.numberOfLines = 1
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: view.frameLayoutGuide.leadingAnchor),
            label.trailingAnchor.constraint(lessThanOrEqualTo: view.frameLayoutGuide.trailingAnchor),
            label.topAnchor.constraint(equalTo: view.frameLayoutGuide.topAnchor),
        ])
        return view
    }

    func updateUIView(_ view: TextView, context: Context) {
        context.coordinator.parent = self
        view.onReturn = onReturn
        if view.font != font { view.font = font; view.placeholderLabel.font = font }
        if context.coordinator.maxLines != maxLines {
            context.coordinator.maxLines = maxLines
            view.invalidateIntrinsicContentSize()
        }
        // 输入法正在选词时不要覆盖，免得打断
        if view.text != text && view.markedTextRange == nil {
            view.text = text
            view.invalidateIntrinsicContentSize()
        }
        view.placeholderLabel.text = placeholder
        view.placeholderLabel.isHidden = !text.isEmpty
        view.accessibilityLabel = placeholder
        if focused && !view.isFirstResponder {
            DispatchQueue.main.async { _ = view.becomeFirstResponder() }
        } else if !focused && view.isFirstResponder {
            DispatchQueue.main.async { _ = view.resignFirstResponder() }
        }
    }

    /// 高度跟着内容长，最多 maxLines 行，再多就在框里滚动
    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: TextView, context: Context) -> CGSize? {
        let width = proposal.width ?? 320
        let fit = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let limit = ceil(font.lineHeight * CGFloat(maxLines))
        let scroll = fit > limit
        if view.isScrollEnabled != scroll { view.isScrollEnabled = scroll }
        return CGSize(width: width, height: max(ceil(font.lineHeight), min(fit, limit)))
    }
}
