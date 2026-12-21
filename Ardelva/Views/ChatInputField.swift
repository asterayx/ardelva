#if targetEnvironment(macCatalyst)
import SwiftUI
import UIKit

/// Mac 的对话输入框（#9）。SwiftUI 多行 TextField 底下的文字视图会先把回车当换行插进去，
/// onKeyPress 收不到，所以这里用自己的 UITextView，在按键这一层接住回车键：
/// 没有修饰键时发送，Shift / Option + 回车换行，输入法正在选词时交给输入法上屏（规则见 ChatReturnKey）。
/// 粘贴、拖进来的换行不是按键，照常插入，不会发送。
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
        /// 自己处理掉的回车：松开时也不交给系统
        private var handled = Set<UIPress>()

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            var rest = presses
            for press in presses {
                guard let key = press.key, key.keyCode == .keyboardReturnOrEnter || key.keyCode == .keypadEnter else { continue }
                let flags = key.modifierFlags
                let action = ChatReturnKey.action(shift: flags.contains(.shift), option: flags.contains(.alternate),
                                                  command: flags.contains(.command), control: flags.contains(.control),
                                                  composing: markedTextRange != nil)
                guard action != .system else { continue }
                rest.remove(press)
                handled.insert(press)
                if action == .send { onReturn() } else { insertText("\n") }
            }
            if !rest.isEmpty { super.pressesBegan(rest, with: event) }
        }

        override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            let rest = presses.subtracting(handled)
            handled.subtract(presses)
            if !rest.isEmpty { super.pressesEnded(rest, with: event) }
        }

        override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            let rest = presses.subtracting(handled)
            handled.subtract(presses)
            if !rest.isEmpty { super.pressesCancelled(rest, with: event) }
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ChatInputField
        var maxLines: Int
        init(_ parent: ChatInputField) { self.parent = parent; maxLines = parent.maxLines }

        func textViewDidChange(_ view: UITextView) {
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
#endif
