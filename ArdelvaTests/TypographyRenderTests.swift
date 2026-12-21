import SwiftUI
import XCTest
@testable import Ardelva

/// 界面字体实际排出来的宽度（只在模拟器 / Mac 上跑：要用 SwiftUI 渲染）
final class TypographyRenderTests: XCTestCase {
    private let sentence = "对话、笔记。记忆，设置"

    @MainActor private func width<V: View>(_ v: V) -> CGFloat {
        ImageRenderer(content: v.fixedSize()).uiImage?.size.width ?? -1
    }

    /// Text("…")（本地化键，带简体中文排版）和 Text(verbatim:) 的中文标点一样宽。
    /// 以前无衬线中文用 Noto Sans SC，本地化键的文字在「、」「。」后面多出半个字，看着像多了一个空格
    @MainActor func testLocalizedTextPunctuationMatchesVerbatim() {
        for style: Font.TextStyle in [.callout, .footnote, .body, .headline] {
            let key = width(Text(LocalizedStringKey(sentence)).appFont(style))
            let verbatim = width(Text(verbatim: sentence).appFont(style))
            XCTAssertGreaterThan(verbatim, 0)
            XCTAssertEqual(key, verbatim, accuracy: 1, "\(style)")
        }
    }

    /// 全角标点占一个字宽：11 个字（含 3 个标点）约 11 个字宽，不多出半个字
    @MainActor func testPunctuationIsOneEmWide() {
        let font = Typography.uiFont(.sans, size: 20)
        let w = width(Text(LocalizedStringKey(sentence)).font(Font(font)))
        XCTAssertEqual(w, font.pointSize * 11, accuracy: font.pointSize * 0.4)
    }

    /// 输入框（UIKit）和 Text 一样宽：输入框不套中文排版，标点不能被挤成半宽
    @MainActor func testTextFieldPunctuationIsFullWidth() {
        let font = Typography.uiFont(.sans, size: 20)
        let field = UITextField()
        field.font = font
        field.text = sentence
        XCTAssertEqual(field.intrinsicContentSize.width, font.pointSize * 11, accuracy: font.pointSize * 0.4)
    }
}
