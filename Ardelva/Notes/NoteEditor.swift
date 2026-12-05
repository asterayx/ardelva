import SwiftUI
import UIKit

// 笔记编辑器：UITextView（TextKit 1）+ 实时预览排版。
// 光标不在的那几行隐藏 Markdown 标记（# ** ` [[ ]] 等，用 NSLayoutManager 把这些字形设为 null），
// 显示成排好版的样子；光标进入哪一行，那一行就露出原文。点 [[双链]] 打开笔记，点 [ ] 勾选待办。
// 键盘上方有工具条：标题、加粗、列表、待办、双链、标签、缩进、收起键盘；输入 [[ 时显示笔记名补全。

extension NSAttributedString.Key {
    /// 隐藏的 Markdown 标记
    static let mdHidden = NSAttributedString.Key("ardelva.mdHidden")
    /// [[双链]] 的目标
    static let mdLink = NSAttributedString.Key("ardelva.mdLink")
    /// 网址
    static let mdURL = NSAttributedString.Key("ardelva.mdURL")
    /// 待办勾选框「[ ]」的位置
    static let mdTask = NSAttributedString.Key("ardelva.mdTask")
}

/// 按 Markdown 给文字上样式
struct MarkdownStyler {
    var baseSize: CGFloat
    var family: FontFamily

    private static func re(_ p: String, _ o: NSRegularExpression.Options = []) -> NSRegularExpression { try! NSRegularExpression(pattern: p, options: o) }
    static let heading = re(#"^(#{1,6})[ \t]+"#)
    static let quote = re(#"^(\s*>[ \t]?)"#)
    static let list = re(#"^(\s*)([-*+]|\d+[.)])[ \t]+(\[[ xX]\][ \t]+)?"#)
    static let hr = re(#"^\s*([-*_])(\s*\1){2,}\s*$"#)
    static let bold = re(#"(\*\*|__)(?=\S)(.+?)(?<=\S)\1"#)
    static let italic = re(#"(?<![*\w])([*_])(?=\S)([^*_\n]+?)(?<=\S)\1(?![*\w])"#)
    static let strike = re(#"(~~)(?=\S)(.+?)(?<=\S)~~"#)
    static let code = re(#"(`)([^`\n]+)(`)"#)
    static let link = re(#"(!?\[)([^\]\n]*)(\]\(([^)\s]+)\))"#)
    static let wiki = re(#"(!?\[\[)([^\[\]\n]+?)(\]\])"#)
    static let tag = re(#"(?:^|(?<=[\s(（，,。]))#[\p{L}\p{N}_][\p{L}\p{N}_\-/]*"#)
    static let bareURL = re(#"https?://[^\s<>()（）]+[^\s<>()（）.,;:!?，。；：！？]"#)

    func font(_ weight: FontWeight = .regular, italic: Bool = false, scale: CGFloat = 1, family f: FontFamily? = nil) -> UIFont {
        Typography.uiFont(f ?? family, weight, italic: italic, size: baseSize * scale)
    }

    /// 给整篇文字上样式。active：光标所在的行（这些行显示原文）
    func apply(to ts: NSTextStorage, active: NSRange, exists: (String) -> Bool) {
        let text = ts.string as NSString
        let full = NSRange(location: 0, length: text.length)
        let ink = UIColor(Theme.ink), dim = UIColor(Theme.tertiaryInk), second = UIColor(Theme.secondaryInk)
        let accent = UIColor.tintColor
        let para = NSMutableParagraphStyle()
        para.lineSpacing = baseSize * 0.42
        para.paragraphSpacing = baseSize * 0.25
        ts.beginEditing()
        ts.setAttributes([.font: font(), .foregroundColor: ink, .paragraphStyle: para], range: full)

        func isActive(_ r: NSRange) -> Bool {
            NSIntersectionRange(text.paragraphRange(for: r), active).length > 0 || NSLocationInRange(active.location, text.paragraphRange(for: r))
        }
        func hide(_ r: NSRange, in line: NSRange) {
            guard r.length > 0 else { return }
            if isActive(line) { ts.addAttribute(.foregroundColor, value: dim, range: r) }
            else { ts.addAttribute(.mdHidden, value: true, range: r) }
        }

        var inFence = false
        var inFrontmatter = false
        var lineNo = 0
        text.enumerateSubstrings(in: full, options: [.byParagraphs, .substringNotRequired]) { _, lineRange, enclosing, _ in
            defer { lineNo += 1 }
            let line = text.substring(with: lineRange)
            let lr = NSRange(location: 0, length: (line as NSString).length)
            let off = lineRange.location
            func R(_ r: NSRange) -> NSRange { NSRange(location: r.location + off, length: r.length) }

            // 开头的 YAML 属性
            if lineNo == 0 && line == "---" { inFrontmatter = true }
            if inFrontmatter {
                ts.addAttributes([.font: font(scale: 0.8, family: .mono), .foregroundColor: dim], range: enclosing)
                if lineNo > 0 && line == "---" { inFrontmatter = false }
                return
            }
            // 代码块
            if line.hasPrefix("```") || line.hasPrefix("~~~") {
                inFence.toggle()
                ts.addAttributes([.font: font(scale: 0.85, family: .mono), .foregroundColor: dim, .backgroundColor: UIColor(Theme.codeBackground)], range: enclosing)
                return
            }
            if inFence {
                ts.addAttributes([.font: font(scale: 0.85, family: .mono), .backgroundColor: UIColor(Theme.codeBackground)], range: enclosing)
                return
            }
            if let m = Self.heading.firstMatch(in: line, range: lr) {
                let level = m.range(at: 1).length
                let scale: CGFloat = [1.75, 1.4, 1.2, 1.08, 1.0, 1.0][level - 1]
                let p = NSMutableParagraphStyle()
                p.lineSpacing = baseSize * 0.2
                p.paragraphSpacingBefore = baseSize * (level <= 2 ? 0.8 : 0.5)
                p.paragraphSpacing = baseSize * 0.3
                ts.addAttributes([.font: font(.semibold, scale: scale, family: .serif), .paragraphStyle: p], range: lineRange)
                hide(R(m.range), in: lineRange)
            } else if Self.hr.firstMatch(in: line, range: lr) != nil {
                ts.addAttributes([.foregroundColor: dim, .strikethroughStyle: NSUnderlineStyle.single.rawValue, .strikethroughColor: UIColor(Theme.hairline)], range: lineRange)
                return
            } else if let m = Self.quote.firstMatch(in: line, range: lr) {
                ts.addAttribute(.foregroundColor, value: second, range: lineRange)
                let p = NSMutableParagraphStyle()
                p.lineSpacing = para.lineSpacing
                p.firstLineHeadIndent = isActive(lineRange) ? 0 : baseSize
                p.headIndent = baseSize
                ts.addAttribute(.paragraphStyle, value: p, range: lineRange)
                hide(R(m.range(at: 1)), in: lineRange)
            } else if let m = Self.list.firstMatch(in: line, range: lr) {
                let marker = R(m.range(at: 2))
                ts.addAttributes([.foregroundColor: dim, .font: font(.semibold)], range: marker)
                if m.range(at: 3).location != NSNotFound {
                    let box = R(NSRange(location: m.range(at: 3).location, length: 3))
                    let checked = (text.substring(with: box).lowercased() == "[x]")
                    ts.addAttributes([.foregroundColor: accent, .font: font(.semibold, family: .mono), .mdTask: box.location], range: box)
                    if checked {
                        let rest = NSRange(location: R(m.range).upperBound, length: lineRange.upperBound - R(m.range).upperBound)
                        if rest.length > 0 { ts.addAttributes([.foregroundColor: dim, .strikethroughStyle: NSUnderlineStyle.single.rawValue], range: rest) }
                    }
                }
                // 续行缩进到正文
                let p = NSMutableParagraphStyle()
                p.lineSpacing = para.lineSpacing
                p.paragraphSpacing = baseSize * 0.1
                let indentWidth = (text.substring(with: R(m.range)) as NSString).size(withAttributes: [.font: font()]).width
                p.headIndent = indentWidth
                ts.addAttribute(.paragraphStyle, value: p, range: lineRange)
            }

            // 行内
            let code = Self.code.matches(in: line, range: lr).map { $0.range }
            func inCode(_ r: NSRange) -> Bool { code.contains { NSIntersectionRange($0, r).length > 0 } }
            for m in Self.code.matches(in: line, range: lr) {
                ts.addAttributes([.font: font(scale: 0.88, family: .mono), .backgroundColor: UIColor(Theme.inlineCodeBackground)], range: R(m.range(at: 2)))
                hide(R(m.range(at: 1)), in: lineRange); hide(R(m.range(at: 3)), in: lineRange)
            }
            for m in Self.bold.matches(in: line, range: lr) where !inCode(m.range) {
                let mark = m.range(at: 1).length
                ts.addAttribute(.font, value: font(.semibold), range: R(m.range))
                hide(R(NSRange(location: m.range.location, length: mark)), in: lineRange)
                hide(R(NSRange(location: m.range.upperBound - mark, length: mark)), in: lineRange)
            }
            for m in Self.italic.matches(in: line, range: lr) where !inCode(m.range) {
                ts.addAttribute(.font, value: font(italic: true), range: R(m.range))
                hide(R(NSRange(location: m.range.location, length: 1)), in: lineRange)
                hide(R(NSRange(location: m.range.upperBound - 1, length: 1)), in: lineRange)
            }
            for m in Self.strike.matches(in: line, range: lr) where !inCode(m.range) {
                ts.addAttributes([.strikethroughStyle: NSUnderlineStyle.single.rawValue, .foregroundColor: dim], range: R(m.range))
                hide(R(NSRange(location: m.range.location, length: 2)), in: lineRange)
                hide(R(NSRange(location: m.range.upperBound - 2, length: 2)), in: lineRange)
            }
            for m in Self.link.matches(in: line, range: lr) where !inCode(m.range) {
                let url = (line as NSString).substring(with: m.range(at: 4))
                ts.addAttributes([.foregroundColor: accent, .mdURL: url], range: R(m.range(at: 2)))
                hide(R(m.range(at: 1)), in: lineRange); hide(R(m.range(at: 3)), in: lineRange)
            }
            for m in Self.bareURL.matches(in: line, range: lr) where !inCode(m.range) {
                if ts.attribute(.mdURL, at: R(m.range).location, effectiveRange: nil) == nil {
                    ts.addAttributes([.foregroundColor: accent, .mdURL: (line as NSString).substring(with: m.range)], range: R(m.range))
                }
            }
            for m in Self.wiki.matches(in: line, range: lr) where !inCode(m.range) {
                let inner = (line as NSString).substring(with: m.range(at: 2))
                let parts = inner.split(separator: "|", maxSplits: 1).map(String.init)
                let target = parts[0].split(separator: "#", maxSplits: 1).first.map { String($0).trimmingCharacters(in: .whitespaces) } ?? ""
                let ok = target.isEmpty || exists(target)
                ts.addAttributes([.foregroundColor: ok ? accent : second, .mdLink: target], range: R(m.range(at: 2)))
                if !ok { ts.addAttributes([.underlineStyle: NSUnderlineStyle.single.union(.patternDot).rawValue, .underlineColor: dim], range: R(m.range(at: 2))) }
                hide(R(m.range(at: 1)), in: lineRange); hide(R(m.range(at: 3)), in: lineRange)
                // [[目标|别名]]：不在编辑时只显示别名
                if parts.count > 1 && !isActive(lineRange) {
                    let aliasStart = m.range(at: 2).location + (parts[0] as NSString).length + 1
                    hide(R(NSRange(location: m.range(at: 2).location, length: aliasStart - m.range(at: 2).location)), in: lineRange)
                }
            }
            for m in Self.tag.matches(in: line, range: lr) where !inCode(m.range) {
                let t = (line as NSString).substring(with: m.range)
                if t.dropFirst().allSatisfy(\.isNumber) { continue }
                ts.addAttributes([.foregroundColor: accent, .backgroundColor: accent.withAlphaComponent(0.1)], range: R(m.range))
            }
        }
        ts.endEditing()
    }
}

/// 隐藏带 mdHidden 的字形
final class HidingLayoutDelegate: NSObject, NSLayoutManagerDelegate {
    func layoutManager(_ layoutManager: NSLayoutManager, shouldGenerateGlyphs glyphs: UnsafePointer<CGGlyph>,
                       properties props: UnsafePointer<NSLayoutManager.GlyphProperty>, characterIndexes charIndexes: UnsafePointer<Int>,
                       font aFont: UIFont, forGlyphRange glyphRange: NSRange) -> Int {
        guard let ts = layoutManager.textStorage else { return 0 }
        let n = glyphRange.length
        var out = [NSLayoutManager.GlyphProperty](repeating: [], count: n)
        var any = false
        for i in 0..<n {
            var p = props[i]
            let ci = charIndexes[i]
            if ci < ts.length, ts.attribute(.mdHidden, at: ci, effectiveRange: nil) != nil { p.insert(.null); any = true }
            out[i] = p
        }
        guard any else { return 0 }
        out.withUnsafeBufferPointer { layoutManager.setGlyphs(glyphs, properties: $0.baseAddress!, characterIndexes: charIndexes, font: aFont, forGlyphRange: glyphRange) }
        return n
    }
}

// MARK: - SwiftUI 包装

struct NoteTextEditor: UIViewRepresentable {
    @Binding var text: String
    var names: () -> [String]
    var exists: (String) -> Bool
    var onOpenLink: (String) -> Void
    var onPickImage: () -> Void
    /// 外部（同步）改了内容时加一：重新载入
    var reloadToken: Int
    @AppStorage(ReadingFont.storageKey) private var readingFont: ReadingFont = .serif
    @Environment(\.dynamicTypeSize) private var dynamicType

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UITextView {
        let tv = UITextView(usingTextLayoutManager: false)
        tv.layoutManager.delegate = context.coordinator.hider
        tv.delegate = context.coordinator
        tv.backgroundColor = .clear
        tv.textContainerInset = UIEdgeInsets(top: 12, left: 20, bottom: 120, right: 20)
        tv.textContainer.lineFragmentPadding = 0
        tv.alwaysBounceVertical = true
        tv.keyboardDismissMode = .interactive
        tv.autocorrectionType = .default
        tv.smartDashesType = .no
        tv.smartQuotesType = .no
        tv.text = text
        tv.inputAccessoryView = context.coordinator.makeAccessory(for: tv)
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped(_:)))
        tap.delegate = context.coordinator
        tv.addGestureRecognizer(tap)
        context.coordinator.textView = tv
        context.coordinator.restyle()
        if text.count < 40 { DispatchQueue.main.async { tv.becomeFirstResponder() } }
        return tv
    }

    func updateUIView(_ tv: UITextView, context: Context) {
        let c = context.coordinator
        c.parent = self
        if c.lastReload != reloadToken {
            c.lastReload = reloadToken
            if tv.text != text {
                let sel = tv.selectedRange
                tv.text = text
                tv.selectedRange = NSRange(location: min(sel.location, (text as NSString).length), length: 0)
                c.restyle()
            }
        }
        let size = Typography.scaledSize(.body, dynamicType) * 1.06
        if c.styler.baseSize != size || c.styler.family != readingFont.family {
            c.styler = MarkdownStyler(baseSize: size, family: readingFont.family)
            c.restyle()
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate, UIGestureRecognizerDelegate {
        var parent: NoteTextEditor
        weak var textView: UITextView?
        let hider = HidingLayoutDelegate()
        var styler: MarkdownStyler
        var lastReload: Int
        private var activeRange = NSRange(location: 0, length: 0)
        private var activeAtTouch = NSRange(location: NSNotFound, length: 0)
        private var suggestBar = UIStackView()
        private var suggestScroll = UIScrollView()

        init(_ p: NoteTextEditor) {
            parent = p
            styler = MarkdownStyler(baseSize: 17, family: .serif)
            lastReload = p.reloadToken
        }

        // MARK: 样式

        func restyle() {
            guard let tv = textView, tv.markedTextRange == nil else { return }   // 输入法正在组字时不动样式
            let ns = tv.text as NSString
            activeRange = tv.isFirstResponder ? ns.paragraphRange(for: tv.selectedRange) : NSRange(location: NSNotFound, length: 0)
            let sel = tv.selectedRange
            styler.apply(to: tv.textStorage, active: activeRange, exists: parent.exists)
            tv.layoutManager.invalidateGlyphs(forCharacterRange: NSRange(location: 0, length: ns.length), changeInLength: 0, actualCharacterRange: nil)
            tv.selectedRange = sel
            tv.typingAttributes = [.font: styler.font(), .foregroundColor: UIColor(Theme.ink)]
        }

        func textViewDidChange(_ tv: UITextView) {
            parent.text = tv.text
            restyle()
            updateSuggestions()
        }

        func textViewDidChangeSelection(_ tv: UITextView) {
            guard tv.markedTextRange == nil else { return }
            let now = (tv.text as NSString).paragraphRange(for: tv.selectedRange)
            if now != activeRange { restyle() }
            updateSuggestions()
        }

        func textViewDidBeginEditing(_ tv: UITextView) { restyle() }
        func textViewDidEndEditing(_ tv: UITextView) { restyle(); updateSuggestions() }

        /// 回车时延续列表 / 待办 / 引用
        func textView(_ tv: UITextView, shouldChangeTextIn range: NSRange, replacementText t: String) -> Bool {
            guard t == "\n", tv.markedTextRange == nil else { return true }
            let ns = tv.text as NSString
            let line = ns.substring(with: NSRange(location: ns.lineRange(for: NSRange(location: range.location, length: 0)).location,
                                                  length: range.location - ns.lineRange(for: NSRange(location: range.location, length: 0)).location))
            let lr = NSRange(location: 0, length: (line as NSString).length)
            var prefix: String?
            if let m = MarkdownStyler.list.firstMatch(in: line, range: lr) {
                let all = (line as NSString).substring(with: m.range)
                if all.count == line.count {   // 空的列表项：回车结束列表
                    tv.textStorage.replaceCharacters(in: NSRange(location: range.location - lr.length, length: lr.length), with: "")
                    tv.selectedRange = NSRange(location: range.location - lr.length, length: 0)
                    textViewDidChange(tv)
                    return false
                }
                let indent = (line as NSString).substring(with: m.range(at: 1))
                var marker = (line as NSString).substring(with: m.range(at: 2))
                if let n = Int(marker.dropLast()) { marker = "\(n + 1)\(marker.last!)" }
                prefix = indent + marker + " " + (m.range(at: 3).location != NSNotFound ? "[ ] " : "")
            } else if let m = MarkdownStyler.quote.firstMatch(in: line, range: lr) {
                prefix = (line as NSString).substring(with: m.range(at: 1))
            }
            guard let prefix else { return true }
            insert("\n" + prefix)
            return false
        }

        // MARK: 点链接、勾选框

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            activeAtTouch = activeRange
            return true
        }

        @objc func tapped(_ g: UITapGestureRecognizer) {
            guard let tv = textView, g.state == .ended else { return }
            var p = g.location(in: tv)
            p.x -= tv.textContainerInset.left
            p.y -= tv.textContainerInset.top
            let lm = tv.layoutManager
            let glyph = lm.glyphIndex(for: p, in: tv.textContainer)
            guard lm.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: tv.textContainer).insetBy(dx: -6, dy: -4).contains(p) else { return }
            let ci = lm.characterIndexForGlyph(at: glyph)
            guard ci < tv.textStorage.length else { return }
            let line = (tv.text as NSString).paragraphRange(for: NSRange(location: ci, length: 0))
            // 正在编辑这一行时点链接只是移动光标
            let wasActive = activeAtTouch.location != NSNotFound && NSIntersectionRange(line, activeAtTouch).length > 0
            if let box = tv.textStorage.attribute(.mdTask, at: ci, effectiveRange: nil) as? Int {
                let cur = (tv.text as NSString).substring(with: NSRange(location: box + 1, length: 1))
                tv.textStorage.replaceCharacters(in: NSRange(location: box + 1, length: 1), with: cur == " " ? "x" : " ")
                textViewDidChange(tv)
                return
            }
            guard !wasActive else { return }
            if let target = tv.textStorage.attribute(.mdLink, at: ci, effectiveRange: nil) as? String, !target.isEmpty {
                tv.resignFirstResponder()
                parent.onOpenLink(target)
            } else if let url = tv.textStorage.attribute(.mdURL, at: ci, effectiveRange: nil) as? String {
                if let u = URL(string: url), u.scheme?.hasPrefix("http") == true { UIApplication.shared.open(u) }
                else { tv.resignFirstResponder(); parent.onOpenLink(url.removingPercentEncoding ?? url) }
            }
        }

        // MARK: 编辑命令

        func insert(_ s: String, select: NSRange? = nil) {
            guard let tv = textView else { return }
            let r = tv.selectedRange
            tv.textStorage.replaceCharacters(in: r, with: s)
            tv.selectedRange = select.map { NSRange(location: r.location + $0.location, length: $0.length) } ?? NSRange(location: r.location + (s as NSString).length, length: 0)
            textViewDidChange(tv)
        }

        func wrap(_ a: String, _ b: String) {
            guard let tv = textView else { return }
            let r = tv.selectedRange
            let sel = (tv.text as NSString).substring(with: r)
            insert(a + sel + b, select: NSRange(location: (a as NSString).length, length: (sel as NSString).length))
        }

        func linePrefix(_ prefix: String) {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let line = ns.lineRange(for: NSRange(location: tv.selectedRange.location, length: 0))
            let text = ns.substring(with: line)
            let sel = tv.selectedRange
            if text.hasPrefix(prefix) {
                tv.textStorage.replaceCharacters(in: NSRange(location: line.location, length: (prefix as NSString).length), with: "")
                tv.selectedRange = NSRange(location: max(line.location, sel.location - (prefix as NSString).length), length: 0)
            } else {
                // 换掉已有的标题 / 列表标记
                var existing = 0
                for re in [MarkdownStyler.heading, MarkdownStyler.list] {
                    if let m = re.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) { existing = m.range.length; break }
                }
                tv.textStorage.replaceCharacters(in: NSRange(location: line.location, length: existing), with: prefix)
                tv.selectedRange = NSRange(location: sel.location + (prefix as NSString).length - existing, length: 0)
            }
            textViewDidChange(tv)
        }

        func indent(_ inward: Bool) {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let line = ns.lineRange(for: NSRange(location: tv.selectedRange.location, length: 0))
            let sel = tv.selectedRange
            if inward {
                tv.textStorage.replaceCharacters(in: NSRange(location: line.location, length: 0), with: "  ")
                tv.selectedRange = NSRange(location: sel.location + 2, length: 0)
            } else if ns.substring(with: line).hasPrefix("  ") {
                tv.textStorage.replaceCharacters(in: NSRange(location: line.location, length: 2), with: "")
                tv.selectedRange = NSRange(location: max(line.location, sel.location - 2), length: 0)
            }
            textViewDidChange(tv)
        }

        // MARK: 键盘工具条 + 双链补全

        func makeAccessory(for tv: UITextView) -> UIView {
            let bar = UIInputView(frame: CGRect(x: 0, y: 0, width: 320, height: 88), inputViewStyle: .keyboard)
            bar.allowsSelfSizing = true

            suggestBar.axis = .horizontal
            suggestBar.spacing = 6
            suggestScroll.showsHorizontalScrollIndicator = false
            suggestScroll.addSubview(suggestBar)
            suggestBar.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                suggestBar.leadingAnchor.constraint(equalTo: suggestScroll.contentLayoutGuide.leadingAnchor, constant: 10),
                suggestBar.trailingAnchor.constraint(equalTo: suggestScroll.contentLayoutGuide.trailingAnchor, constant: -10),
                suggestBar.topAnchor.constraint(equalTo: suggestScroll.contentLayoutGuide.topAnchor),
                suggestBar.bottomAnchor.constraint(equalTo: suggestScroll.contentLayoutGuide.bottomAnchor),
                suggestBar.heightAnchor.constraint(equalTo: suggestScroll.frameLayoutGuide.heightAnchor),
            ])

            let tools = UIStackView()
            tools.axis = .horizontal
            tools.spacing = 2
            let items: [(String, String, () -> Void)] = [
                ("number", "标题", { [weak self] in self?.linePrefix("## ") }),
                ("bold", "加粗", { [weak self] in self?.wrap("**", "**") }),
                ("italic", "斜体", { [weak self] in self?.wrap("*", "*") }),
                ("list.bullet", "列表", { [weak self] in self?.linePrefix("- ") }),
                ("checklist", "待办", { [weak self] in self?.linePrefix("- [ ] ") }),
                ("link", "链接笔记", { [weak self] in self?.wrap("[[", "]]") }),
                ("tag", "标签", { [weak self] in self?.insert("#") }),
                ("photo", "插入图片", { [weak self] in self?.parent.onPickImage() }),
                ("increase.indent", "缩进", { [weak self] in self?.indent(true) }),
                ("decrease.indent", "减少缩进", { [weak self] in self?.indent(false) }),
            ]
            for (icon, label, run) in items {
                let b = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: icon)) { _ in run() })
                b.accessibilityLabel = label
                b.tintColor = UIColor(Theme.ink)
                b.widthAnchor.constraint(equalToConstant: 40).isActive = true
                tools.addArrangedSubview(b)
            }
            let toolScroll = UIScrollView()
            toolScroll.showsHorizontalScrollIndicator = false
            toolScroll.addSubview(tools)
            tools.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                tools.leadingAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.leadingAnchor, constant: 6),
                tools.trailingAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.trailingAnchor, constant: -6),
                tools.topAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.topAnchor),
                tools.bottomAnchor.constraint(equalTo: toolScroll.contentLayoutGuide.bottomAnchor),
                tools.heightAnchor.constraint(equalTo: toolScroll.frameLayoutGuide.heightAnchor),
            ])
            let done = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: "keyboard.chevron.compact.down")) { [weak tv] _ in tv?.resignFirstResponder() })
            done.accessibilityLabel = "收起键盘"
            done.tintColor = UIColor(Theme.ink)
            let row = UIStackView(arrangedSubviews: [toolScroll, done])
            row.axis = .horizontal
            done.widthAnchor.constraint(equalToConstant: 44).isActive = true

            let col = UIStackView(arrangedSubviews: [suggestScroll, row])
            col.axis = .vertical
            col.translatesAutoresizingMaskIntoConstraints = false
            bar.addSubview(col)
            NSLayoutConstraint.activate([
                col.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
                col.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
                col.topAnchor.constraint(equalTo: bar.topAnchor, constant: 2),
                col.bottomAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.bottomAnchor, constant: -2),
                suggestScroll.heightAnchor.constraint(equalToConstant: 38),
                row.heightAnchor.constraint(equalToConstant: 44),
            ])
            suggestScroll.isHidden = true
            return bar
        }

        /// 光标前是「[[xxx」时显示匹配的笔记名
        func updateSuggestions() {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let loc = tv.selectedRange.location
            let lineStart = ns.lineRange(for: NSRange(location: loc, length: 0)).location
            let before = ns.substring(with: NSRange(location: lineStart, length: loc - lineStart))
            var query: String?
            if tv.isFirstResponder, let r = before.range(of: "[[", options: .backwards) {
                let q = String(before[r.upperBound...])
                if !q.contains("]") && !q.contains("|") && !q.contains("#") { query = q }
            }
            suggestBar.arrangedSubviews.forEach { $0.removeFromSuperview() }
            guard let query else { setSuggestHidden(true); return }
            let names = parent.names()
            let q = query.lowercased()
            let hits = (q.isEmpty ? names : names.filter { $0.lowercased().contains(q) }
                .sorted { ($0.lowercased().hasPrefix(q) ? 0 : 1) < ($1.lowercased().hasPrefix(q) ? 0 : 1) }).prefix(20)
            guard !hits.isEmpty else { setSuggestHidden(true); return }
            for name in hits {
                var cfg = UIButton.Configuration.tinted()
                cfg.title = name
                cfg.cornerStyle = .capsule
                cfg.buttonSize = .small
                let b = UIButton(configuration: cfg, primaryAction: UIAction { [weak self] _ in self?.complete(name, replacing: (query as NSString).length) })
                suggestBar.addArrangedSubview(b)
            }
            setSuggestHidden(false)
        }

        private func setSuggestHidden(_ h: Bool) {
            guard suggestScroll.isHidden != h else { return }
            suggestScroll.isHidden = h
            textView?.reloadInputViews()
        }

        private func complete(_ name: String, replacing n: Int) {
            guard let tv = textView else { return }
            let ns = tv.text as NSString
            let loc = tv.selectedRange.location
            let hasClose = loc + 2 <= ns.length && ns.substring(with: NSRange(location: loc, length: 2)) == "]]"
            tv.textStorage.replaceCharacters(in: NSRange(location: loc - n, length: n + (hasClose ? 2 : 0)), with: name + "]]")
            tv.selectedRange = NSRange(location: loc - n + (name as NSString).length + 2, length: 0)
            textViewDidChange(tv)
        }
    }
}
