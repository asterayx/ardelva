import Foundation

// 属性（笔记开头的 YAML frontmatter）：解析成「键 + 类型 + 值」给属性面板编辑，改完再写回。
// 规则只有一份：服务器的 server/src/notes/properties.ts，由 JSCore 运行（方法登记在 server/core/methods.ts 的 properties.*）；
// 用例见 server/test/fixtures/note-properties.json。
// 只支持一层的「键: 值」「键: [a, b]」「键:\n  - a」；有嵌套、多行文本、注释等返回 nil（界面上退回直接改原文）。

enum NoteProperties {
    enum PropType: String, CaseIterable, Identifiable, Codable {
        case text, list, number, checkbox, date, datetime
        var id: String { rawValue }
        var label: String {
            switch self {
            case .text: return String(localized: "文字")
            case .list: return String(localized: "列表")
            case .number: return String(localized: "数字")
            case .checkbox: return String(localized: "勾选")
            case .date: return String(localized: "日期")
            case .datetime: return String(localized: "日期和时间")
            }
        }
        var icon: String {
            switch self {
            case .text: return "text.alignleft"
            case .list: return "list.bullet"
            case .number: return "number"
            case .checkbox: return "checkmark.square"
            case .date: return "calendar"
            case .datetime: return "calendar.badge.clock"
            }
        }
    }

    enum Value: Equatable {
        case text(String?), list([String]), number(Double?), checkbox(Bool), date(String?)

        /// properties.ts 里的值就是普通的 JSON 值（字符串、数组、数字、布尔、null），是哪一种看属性的类型
        fileprivate func encode(to c: inout SingleValueEncodingContainer) throws {
            switch self {
            case .text(let s): try c.encode(s)
            case .list(let l): try c.encode(l)
            case .number(let n): try c.encode(n)
            case .checkbox(let b): try c.encode(b)
            case .date(let d): try c.encode(d)
            }
        }

        fileprivate init(from c: SingleValueDecodingContainer, type: PropType) {
            switch type {
            case .text: self = .text(try? c.decode(String.self))
            case .list: self = .list((try? c.decode([String].self)) ?? [])
            case .number: self = .number(try? c.decode(Double.self))
            case .checkbox: self = .checkbox((try? c.decode(Bool.self)) ?? false)
            case .date, .datetime: self = .date(try? c.decode(String.self))
            }
        }
    }

    struct Prop: Equatable, Identifiable, Codable {
        var id = UUID()
        var key: String
        var type: PropType
        var value: Value
        /// 原文（没改过时按原样写回）
        var raw: String?

        static func == (a: Prop, b: Prop) -> Bool { a.key == b.key && a.type == b.type && a.value == b.value && a.raw == b.raw }

        init(id: UUID = UUID(), key: String, type: PropType, value: Value, raw: String? = nil) {
            self.id = id
            self.key = key
            self.type = type
            self.value = value
            self.raw = raw
        }

        enum CodingKeys: String, CodingKey { case key, type, value, raw }

        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            key = try c.decode(String.self, forKey: .key)
            type = try c.decode(PropType.self, forKey: .type)
            raw = try c.decodeIfPresent(String.self, forKey: .raw)
            value = Value(from: try c.superDecoder(forKey: .value).singleValueContainer(), type: type)
        }

        func encode(to encoder: any Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(key, forKey: .key)
            try c.encode(type, forKey: .type)
            try c.encodeIfPresent(raw, forKey: .raw)
            var v = c.superEncoder(forKey: .value).singleValueContainer()
            try value.encode(to: &v)
        }
    }

    /// 单独传一个值（换类型时）
    private struct ValueBox: Encodable {
        var value: Value
        var type: PropType
        init(_ value: Value, _ type: PropType) { self.value = value; self.type = type }
        func encode(to encoder: any Encoder) throws {
            var c = encoder.singleValueContainer()
            try value.encode(to: &c)
        }
    }

    private struct Split: Decodable { var fm: String; var end: Int }

    /// 开头的 frontmatter：fm 是两条 --- 之间的原文，end 是第二条 --- 那一行（含换行）之后的位置（UTF-16）
    static func split(_ md: String) -> (fm: String, end: Int)? {
        // 绝大多数调用是「这篇有没有属性」：不以 --- 开头的直接回答，不用过一遍 JSCore
        guard md.hasPrefix("---") else { return nil }
        let r: Split? = JSCore.call("properties.split", md)
        return r.map { ($0.fm, $0.end) }
    }

    /// 解析两条 --- 之间的原文；有嵌套、多行文本等这里不支持的写法返回 nil
    static func parse(_ fm: String) -> [Prop]? {
        JSCore.call("properties.parse", fm)
    }

    static func number(_ n: Double) -> String {
        if n == n.rounded(), abs(n) < 1e15 { return String(Int64(n)) }
        return String(n)
    }

    static func serialize(_ p: Prop) -> String {
        JSCore.call("properties.serialize", p) ?? ""
    }

    /// 用 props 替换笔记的 frontmatter；props 为空时去掉 frontmatter
    static func setFrontmatter(_ md: String, _ props: [Prop]) -> String {
        JSCore.call("properties.setFrontmatter", md, props) ?? md
    }

    private struct Converted: Decodable {
        var value: Value
        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let type = try c.decode(PropType.self, forKey: .type)
            value = Value(from: try c.superDecoder(forKey: .value).singleValueContainer(), type: type)
        }
        enum CodingKeys: String, CodingKey { case value, type }
    }

    /// 换类型时尽量保留内容
    static func convert(_ v: Value, to t: PropType) -> Value {
        let r: Converted? = JSCore.call("properties.convert", ValueBox(v, t), t)
        return r?.value ?? emptyValue(t)
    }

    static func emptyValue(_ t: PropType) -> Value {
        switch t {
        case .text: return .text(nil)
        case .list: return .list([])
        case .number: return .number(nil)
        case .checkbox: return .checkbox(false)
        case .date, .datetime: return .date(nil)
        }
    }
}
