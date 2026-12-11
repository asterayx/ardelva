import UIKit
import ImageIO

/// 按显示宽度解码图片（大照片不整张进内存）
enum ImageThumbnail {
    static func make(_ src: CGImageSource?, maxPixel: CGFloat) -> UIImage? {
        guard let src else { return nil }
        var opts: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                     kCGImageSourceThumbnailMaxPixelSize: max(Int(maxPixel), 64), kCGImageSourceShouldCacheImmediately: true,
                                     kCGImageSourceShouldCache: false]
        // 很大的图（拼接的长图、相机原图）先按 2/4/8 倍抽样解码：不然要先把整张解进内存，几亿像素会让 App 被系统杀掉
        if let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
           let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int {
            let longest = CGFloat(max(w, h))
            var factor = 1
            while factor < 8, longest / CGFloat(factor * 2) >= max(maxPixel, 64) { factor *= 2 }
            if factor > 1 { opts[kCGImageSourceSubsampleFactor] = factor }
        }
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        return UIImage(cgImage: cg, scale: UIScreen.main.scale, orientation: .up)
    }
}
