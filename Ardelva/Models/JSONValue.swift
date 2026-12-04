import Foundation

/// 可持久化的任意 JSON 值。用于原样保存 Anthropic 返回的 content blocks（含 thinking 签名），
/// 以便下一轮请求时原封不动地回传。
enum JSONValue: Codable, Hashable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    /// 从 JSONSerialization 产生的对象构造。
    init(any: Any?) {
        guard let any else { self = .null; return }
        switch any {
        case is NSNull:
            self = .null
        case let n as NSNumber:
            // JSONSerialization 把布尔值也表示为 NSNumber，需要区分
            if CFGetTypeID(n) == CFBooleanGetTypeID() { self = .bool(n.boolValue) }
            else { self = .number(n.doubleValue) }
        case let s as String:
            self = .string(s)
        case let a as [Any]:
            self = .array(a.map { JSONValue(any: $0) })
        case let d as [String: Any]:
            self = .object(d.mapValues { JSONValue(any: $0) })
        default:
            self = .string(String(describing: any))
        }
    }

    /// 转回可交给 JSONSerialization 的对象。
    var anyValue: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .number(let n):
            if n.rounded() == n && abs(n) < 1e15 { return Int(n) }
            return n
        case .string(let s): return s
        case .array(let a): return a.map { $0.anyValue }
        case .object(let o): return o.mapValues { $0.anyValue }
        }
    }
}

enum JSONText {
    /// 把任意对象编码成紧凑 JSON 字符串。
    static func string(_ obj: Any) -> String {
        guard JSONSerialization.isValidJSONObject(obj),
              let d = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
              let s = String(data: d, encoding: .utf8) else { return "{}" }
        return s
    }

    static func pretty(_ text: String) -> String {
        guard let d = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: d),
              let out = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]),
              let s = String(data: out, encoding: .utf8) else { return text }
        return s
    }

    /// 解析工具参数；空字符串视为 {}。解析失败返回 nil。
    static func object(_ text: String) -> [String: Any]? {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return [:] }
        guard let d = t.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return nil }
        return obj
    }

    /// 对字符串做 JSON 转义（不带两侧引号），用于把参数填进 JSON 模板。
    static func escape(_ s: String) -> String {
        guard let d = try? JSONSerialization.data(withJSONObject: [s]),
              var t = String(data: d, encoding: .utf8), t.count >= 4 else { return s }
        t.removeFirst(2) // ["
        t.removeLast(2)  // "]
        return t
    }
}
