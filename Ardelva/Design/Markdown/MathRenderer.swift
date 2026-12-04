import UIKit
import SwiftMath

/// LaTeX 公式渲染成图片（SwiftMath），带缓存。
/// 行内公式需要知道基线位置：descent 是基线到图片底边的距离。
enum MathRenderer {
    struct Rendered {
        let image: UIImage
        let descent: CGFloat
    }

    private static let cache = NSCache<NSString, RenderedBox>()
    private final class RenderedBox {
        let value: Rendered?
        init(_ v: Rendered?) { value = v }
    }

    /// 渲染失败（语法不支持）时返回 nil，调用方显示原文
    static func render(_ latex: String, fontSize: CGFloat, color: UIColor, display: Bool, serif: Bool) -> Rendered? {
        let tex = latex.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !tex.isEmpty else { return nil }
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        color.getRed(&r, green: &g, blue: &b, alpha: &a)
        let key = "\(display)|\(serif)|\(fontSize)|\(Int(r * 255)),\(Int(g * 255)),\(Int(b * 255))|\(tex)" as NSString
        if let hit = cache.object(forKey: key) { return hit.value }

        let font = serif
            ? MTFontManager.manager.latinModernFont(withSize: fontSize)
            : MTFontManager.manager.notoSansRegularFont(withSize: fontSize)
        let mode: MTMathUILabelMode = display ? .display : .text

        // 测量（得到基线位置）
        let label = MTMathUILabel(frame: .zero)
        label.font = font
        label.labelMode = mode
        label.latex = tex
        let size = label.sizeThatFits(.zero)
        guard label.error == nil, size.width > 0, size.height > 0 else {
            cache.setObject(RenderedBox(nil), forKey: key)
            return nil
        }
        label.frame = CGRect(origin: .zero, size: size)
        label.layoutSubviews()
        let descent = label.displayList?.descent ?? size.height * 0.25

        // 绘制
        let math = MTMathImage(latex: tex, fontSize: fontSize, textColor: color, labelMode: mode, textAlignment: .left)
        math.font = font
        let (error, image) = math.asImage()
        guard error == nil, let image else {
            cache.setObject(RenderedBox(nil), forKey: key)
            return nil
        }
        let result = Rendered(image: image, descent: descent)
        cache.setObject(RenderedBox(result), forKey: key)
        return result
    }
}
