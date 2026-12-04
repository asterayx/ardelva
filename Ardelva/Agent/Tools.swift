import Foundation

protocol AgentTool {
    var name: String { get }
    var description: String { get }
    /// JSON Schema（type: object）
    var schema: [String: Any] { get }
    /// 是否需要用户确认后再执行
    func needsApproval(_ args: [String: Any]) -> Bool
    func run(_ args: [String: Any]) async throws -> String
    /// 需要同时返回文件的工具（例如生成 Word）实现这个方法
    func runDetailed(_ args: [String: Any]) async throws -> ToolOutput
}

struct ToolOutput {
    var text: String
    var files: [OutputFile] = []
}

extension AgentTool {
    func needsApproval(_ args: [String: Any]) -> Bool { false }
    func runDetailed(_ args: [String: Any]) async throws -> ToolOutput { ToolOutput(text: try await run(args)) }
    var spec: LLMToolSpec { LLMToolSpec(name: name, description: description, schema: schema) }
}

/// 用闭包快速定义工具
struct FunctionTool: AgentTool {
    let name: String
    let description: String
    let schema: [String: Any]
    var approval: ([String: Any]) -> Bool = { _ in false }
    let handler: ([String: Any]) async throws -> String

    func needsApproval(_ args: [String: Any]) -> Bool { approval(args) }
    func run(_ args: [String: Any]) async throws -> String { try await handler(args) }
}

/// 会生成文件的工具
struct FileTool: AgentTool {
    let name: String
    let description: String
    let schema: [String: Any]
    let handler: ([String: Any]) async throws -> ToolOutput

    func run(_ args: [String: Any]) async throws -> String { try await handler(args).text }
    func runDetailed(_ args: [String: Any]) async throws -> ToolOutput { try await handler(args) }
}

/// 构造 JSON Schema 的小工具
enum Schema {
    static func object(_ props: [String: [String: Any]], required: [String] = []) -> [String: Any] {
        ["type": "object", "properties": props, "required": required]
    }
    static func string(_ desc: String) -> [String: Any] { ["type": "string", "description": desc] }
    static func number(_ desc: String) -> [String: Any] { ["type": "number", "description": desc] }
    static func boolean(_ desc: String) -> [String: Any] { ["type": "boolean", "description": desc] }
    static func enumString(_ values: [String], _ desc: String) -> [String: Any] {
        ["type": "string", "enum": values, "description": desc]
    }
    static func array(_ items: [String: Any], _ desc: String) -> [String: Any] {
        ["type": "array", "items": items, "description": desc]
    }
}

extension Dictionary where Key == String, Value == Any {
    func string(_ k: String) -> String? {
        if let s = self[k] as? String { return s }
        if let n = self[k] as? NSNumber { return n.stringValue }
        return nil
    }
    func number(_ k: String) -> Double? {
        if let n = self[k] as? NSNumber { return n.doubleValue }
        if let s = self[k] as? String { return Double(s) }
        return nil
    }
    func bool(_ k: String) -> Bool? {
        if let n = self[k] as? NSNumber { return n.boolValue }
        if let s = self[k] as? String { return s.lowercased() == "true" }
        return nil
    }
}

enum TextUtil {
    static func truncate(_ s: String, max: Int = 20000) -> String {
        guard s.count > max else { return s }
        return String(s.prefix(max)) + "\n…[内容过长，已截断，原长度 \(s.count) 字符]"
    }

    static func stringify(_ v: Any?) -> String {
        guard let v, !(v is NSNull) else { return "" }
        if let s = v as? String { return s }
        if let n = v as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
            return n.stringValue
        }
        return JSONText.string(v)
    }

    static func htmlToText(_ html: String) -> String {
        var s = html
        for pat in ["<script[\\s\\S]*?</script>", "<style[\\s\\S]*?</style>", "<noscript[\\s\\S]*?</noscript>",
                    "<svg[\\s\\S]*?</svg>", "<!--[\\s\\S]*?-->"] {
            s = s.replacingOccurrences(of: pat, with: " ", options: [.regularExpression, .caseInsensitive])
        }
        s = s.replacingOccurrences(of: "<(br|p|div|li|h[1-6]|tr|section|article)[^>]*>", with: "\n",
                                   options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: "<[^>]+>", with: " ", options: .regularExpression)
        let entities = ["&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'", "&apos;": "'"]
        for (k, v) in entities { s = s.replacingOccurrences(of: k, with: v) }
        s = s.replacingOccurrences(of: "[ \\t\\r]+", with: " ", options: .regularExpression)
        s = s.replacingOccurrences(of: "\\n[ \\n]*\\n", with: "\n\n", options: .regularExpression)
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// URL 中占位符替换使用的严格编码（只保留非保留字符）
    static let urlUnreserved = CharacterSet(charactersIn:
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
}

enum DateParse {
    static func parse(_ s: String?) -> Date? {
        guard let s = s?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]
        if let d = iso.date(from: s) { return d }
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = iso.date(from: s) { return d }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        for fmt in ["yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd HH:mm", "yyyy-MM-dd"] {
            f.dateFormat = fmt
            if let d = f.date(from: s) { return d }
        }
        return nil
    }

    static func display(_ d: Date) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.timeZone = .current
        f.dateFormat = "yyyy-MM-dd HH:mm EEE"
        return f.string(from: d)
    }

    static func iso(_ d: Date) -> String {
        let f = ISO8601DateFormatter()
        f.timeZone = .current
        f.formatOptions = [.withInternetDateTime]
        return f.string(from: d)
    }
}

// MARK: - 自定义第三方 API 工具

struct CustomHTTPTool: AgentTool {
    let def: CustomToolDef
    let secret: String

    var name: String { def.name }
    var description: String { def.description.isEmpty ? "调用 \(def.urlTemplate)" : def.description }

    var schema: [String: Any] {
        var props: [String: [String: Any]] = [:]
        var required: [String] = []
        for p in def.params where !p.name.isEmpty {
            props[p.name] = ["type": p.type, "description": p.description]
            if p.required { required.append(p.name) }
        }
        return Schema.object(props, required: required)
    }

    func needsApproval(_ args: [String: Any]) -> Bool { def.requiresApproval }

    private enum Mode { case url, json, raw }

    private func fill(_ template: String, _ args: [String: Any], mode: Mode) -> String {
        var out = template.replacingOccurrences(of: "{{SECRET}}", with: secret)
        for p in def.params where !p.name.isEmpty {
            let raw = TextUtil.stringify(args[p.name])
            let value: String
            switch mode {
            case .url: value = raw.addingPercentEncoding(withAllowedCharacters: TextUtil.urlUnreserved) ?? raw
            case .json: value = JSONText.escape(raw)
            case .raw: value = raw
            }
            out = out.replacingOccurrences(of: "{{\(p.name)}}", with: value)
        }
        return out
    }

    func run(_ args: [String: Any]) async throws -> String {
        let urlString = fill(def.urlTemplate, args, mode: .url)
        guard let url = URL(string: urlString) else { throw ToolError.message("URL 无效：\(urlString)") }
        var req = URLRequest(url: url)
        req.httpMethod = def.method.uppercased()
        req.timeoutInterval = 60
        for (k, v) in HTTPUtil.parseHeaderLines(fill(def.headers, args, mode: .raw)) {
            req.setValue(v, forHTTPHeaderField: k)
        }
        if !def.bodyTemplate.isEmpty && req.httpMethod != "GET" {
            req.httpBody = fill(def.bodyTemplate, args, mode: .json).data(using: .utf8)
            if req.value(forHTTPHeaderField: "Content-Type") == nil {
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
        }
        return try await HTTPTools.perform(req)
    }
}

enum HTTPTools {
    /// 执行请求并把结果整理成适合模型阅读的文本
    static func perform(_ req: URLRequest, htmlToText: Bool = false) async throws -> String {
        let (data, resp) = try await URLSession.shared.data(for: req)
        let http = resp as? HTTPURLResponse
        let code = http?.statusCode ?? 0
        let ctype = http?.value(forHTTPHeaderField: "Content-Type") ?? ""
        var body: String
        if let s = String(data: data, encoding: .utf8) {
            body = s
            if htmlToText || ctype.contains("html") { body = TextUtil.htmlToText(s) }
            else if ctype.contains("json") { body = JSONText.pretty(s) }
        } else {
            body = "<二进制内容 \(data.count) 字节，类型 \(ctype)>"
        }
        return TextUtil.truncate("HTTP \(code)\nContent-Type: \(ctype)\n\n\(body)")
    }
}
