import Foundation

/// 公司品牌（settings.brand，和服务器 server/src/notes/brand.ts 的 BrandConfig 同一个结构）：
/// 导出 PDF 的颜色、字体、Logo、页眉页脚，「品牌」技能也用。整个对象一起同步（服务器整理后保存）。
/// 颜色是 6 位十六进制，大写、不带 #；Logo 是上传到服务器的文件（按内容哈希），本机缓存见 BrandLogos。
struct BrandSettings: Codable, Hashable {
    struct Colors: Codable, Hashable {
        /// 主色：标题下面的线、表头下边线、引用的左边线
        var primary: String?
        var heading: String?
        var text: String?
        var link: String?
        /// 浅色底纹：表头、引用的底色
        var tint: String?
        /// 图表等用的强调色（最多 6 个）；空时为 nil
        var accents: [String]?
    }

    struct Font: Codable, Hashable {
        var latin: String?
        var cjk: String?
        var isEmpty: Bool { (latin ?? "").isEmpty && (cjk ?? "").isEmpty }
    }

    /// 字体（和服务器的 withDefaultFonts 一样）：哪一格空着就用默认字体规范，配置里的字体不会是空的
    struct Fonts: Codable, Hashable {
        static let defaultHeading = Font(latin: "Georgia", cjk: "Noto Sans CJK SC")
        static let defaultBody = Font(latin: "Calibri", cjk: "Noto Sans CJK SC")

        var heading: Font? = Fonts.defaultHeading
        var body: Font? = Fonts.defaultBody

        init() {}
        init(heading: Font?, body: Font?) {
            self.heading = Self.filled(heading, Self.defaultHeading)
            self.body = Self.filled(body, Self.defaultBody)
        }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            self.init(heading: try? c.decodeIfPresent(Font.self, forKey: .heading),
                      body: try? c.decodeIfPresent(Font.self, forKey: .body))
        }

        static func filled(_ f: Font?, _ d: Font) -> Font {
            func v(_ s: String?, _ fallback: String?) -> String? { (s ?? "").isEmpty ? fallback : s }
            return Font(latin: v(f?.latin, d.latin), cjk: v(f?.cjk, d.cjk))
        }
    }

    /// 上传的 Logo：内容的 SHA-256、类型、原文件名、字节数
    struct Logo: Codable, Hashable {
        var hash: String
        var mime: String
        var name: String
        var size: Int?

        var isSVG: Bool { mime == "image/svg+xml" }
    }

    struct Logos: Codable, Hashable {
        /// 浅色背景用（印在 PDF 白纸上）
        var light: Logo?
        /// 深色背景用（技能做深色封面等）
        var dark: Logo?
    }

    /// 页眉一格放什么
    enum Slot: String, Codable, CaseIterable, Identifiable {
        case logo, title, date
        case titleDate = "title+date"
        case text
        /// 不显示（JSON 里是 "none"；Swift 里不用 none 这个名字，免得和 Optional.none 混淆）
        case hidden = "none"
        var id: String { rawValue }
    }

    struct Header: Codable, Hashable {
        var left: Slot = .title
        var right: Slot = .date
        /// 选了「自定义文字」的格子显示的文字
        var text: String?
        /// 第一页也显示页眉（默认不显示：第一页标题上面放大 Logo）
        var firstPage = false

        init() {}
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            left = (try? c.decodeIfPresent(Slot.self, forKey: .left)) ?? .title
            right = (try? c.decodeIfPresent(Slot.self, forKey: .right)) ?? .date
            text = try? c.decodeIfPresent(String.self, forKey: .text)
            firstPage = (try? c.decodeIfPresent(Bool.self, forKey: .firstPage)) ?? false
        }
    }

    struct Footer: Codable, Hashable {
        var text: String?
        var showFolder = true
        var showPageNumber = true

        init() {}
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            text = try? c.decodeIfPresent(String.self, forKey: .text)
            showFolder = (try? c.decodeIfPresent(Bool.self, forKey: .showFolder)) ?? true
            showPageNumber = (try? c.decodeIfPresent(Bool.self, forKey: .showPageNumber)) ?? true
        }
    }

    /// 导出 PDF 时套用品牌
    var enabled = false
    var colors = Colors()
    var fonts = Fonts()
    var logo = Logos()
    var header = Header()
    var footer = Footer()
    /// 公司全称
    var company: String?

    init() {}

    // 缺字段时用默认值（服务器总会给全，这里只是不因为少一项就整个解不出来）
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
        colors = (try? c.decodeIfPresent(Colors.self, forKey: .colors)) ?? Colors()
        fonts = (try? c.decodeIfPresent(Fonts.self, forKey: .fonts)) ?? Fonts()
        logo = (try? c.decodeIfPresent(Logos.self, forKey: .logo)) ?? Logos()
        header = (try? c.decodeIfPresent(Header.self, forKey: .header)) ?? Header()
        footer = (try? c.decodeIfPresent(Footer.self, forKey: .footer)) ?? Footer()
        company = try? c.decodeIfPresent(String.self, forKey: .company)
    }

    /// 「#1e3a5f」「1E3A5F」「#abc」→ 1E3A5F；不是颜色为 nil（和服务器的 hexColor 一样）
    static func hex(_ raw: String) -> String? {
        var s = raw.filter { !"`* \t".contains($0) }
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return nil }
        if s.count == 6 { return s.uppercased() }
        if s.count == 3 { return s.map { "\($0)\($0)" }.joined().uppercased() }
        return nil
    }

    /// 提交前整理成和服务器一样的样子（空字符串、空数组去掉），各设备比较配置时不会来回改
    var normalized: BrandSettings {
        var b = self
        func clean(_ s: String?) -> String? {
            let t = (s ?? "").replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : String(t.prefix(120))
        }
        func color(_ s: String?) -> String? { s.flatMap { Self.hex($0) } }
        b.colors.primary = color(colors.primary)
        b.colors.heading = color(colors.heading)
        b.colors.text = color(colors.text)
        b.colors.link = color(colors.link)
        b.colors.tint = color(colors.tint)
        let accents = (colors.accents ?? []).compactMap { Self.hex($0) }.prefix(6)
        b.colors.accents = accents.isEmpty ? nil : Array(accents)
        func font(_ f: Font?) -> Font? {
            let n = Font(latin: clean(f?.latin), cjk: clean(f?.cjk))
            return n.isEmpty ? nil : n
        }
        b.fonts = Fonts(heading: font(fonts.heading), body: font(fonts.body))
        b.header.text = clean(header.text)
        b.footer.text = clean(footer.text)
        b.company = clean(company)
        return b
    }
}
