import SwiftUI

/// 简单的代码高亮：只区分注释、字符串、数字、关键字、类型名几大类，颜色克制。
/// 不追求完全准确（不做完整的语法分析），覆盖常见语言的大部分情况。
enum CodeHighlighter {
    private enum Comment { case slashes, hash, dashes, none }

    private struct Lang {
        var lineComment: [String]
        var blockComment: (String, String)?
        var keywords: Set<String>
        /// 首字母大写的标识符当作类型名
        var capitalizedTypes: Bool
    }

    private static let cKeywords: Set<String> = [
        "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue", "return", "func", "function",
        "var", "let", "const", "class", "struct", "enum", "interface", "protocol", "extension", "import", "export", "from",
        "package", "public", "private", "protected", "internal", "static", "final", "override", "async", "await", "throws",
        "throw", "try", "catch", "finally", "new", "delete", "this", "self", "super", "true", "false", "nil", "null",
        "undefined", "void", "in", "of", "is", "as", "guard", "defer", "where", "typealias", "type", "implements", "extends",
        "fn", "impl", "trait", "mut", "pub", "use", "mod", "match", "loop", "go", "chan", "select", "defer", "range",
        "int", "float", "double", "bool", "char", "string", "long", "short", "unsigned", "auto", "yield", "lambda", "inout",
        "some", "any", "init", "deinit", "get", "set", "willSet", "didSet", "mutating", "weak", "unowned", "lazy",
    ]
    private static let pyKeywords: Set<String> = [
        "def", "class", "if", "elif", "else", "for", "while", "in", "not", "and", "or", "is", "return", "import", "from",
        "as", "with", "try", "except", "finally", "raise", "pass", "break", "continue", "lambda", "yield", "global",
        "nonlocal", "assert", "del", "True", "False", "None", "async", "await", "self", "print",
    ]
    private static let shellKeywords: Set<String> = [
        "if", "then", "else", "elif", "fi", "for", "while", "do", "done", "case", "esac", "in", "function", "return",
        "export", "local", "echo", "cd", "sudo", "exit", "set", "unset", "source",
    ]
    private static let sqlKeywords: Set<String> = [
        "select", "from", "where", "and", "or", "not", "insert", "into", "values", "update", "set", "delete", "create",
        "table", "drop", "alter", "index", "join", "left", "right", "inner", "outer", "on", "group", "by", "order", "having",
        "limit", "offset", "as", "distinct", "union", "all", "null", "is", "in", "like", "between", "case", "when", "then",
        "else", "end", "primary", "key", "foreign", "references", "default", "count", "sum", "avg", "min", "max", "with",
    ]

    private static func lang(_ name: String?) -> Lang? {
        switch name?.lowercased() ?? "" {
        case "swift", "js", "javascript", "ts", "typescript", "jsx", "tsx", "java", "kotlin", "kt", "c", "cpp", "c++", "h",
             "hpp", "cs", "csharp", "go", "golang", "rust", "rs", "dart", "scala", "objc", "objective-c", "php":
            return Lang(lineComment: ["//"], blockComment: ("/*", "*/"), keywords: cKeywords, capitalizedTypes: true)
        case "python", "py", "python3":
            return Lang(lineComment: ["#"], blockComment: nil, keywords: pyKeywords, capitalizedTypes: true)
        case "ruby", "rb", "r", "perl", "yaml", "yml", "toml", "ini", "conf", "dockerfile", "makefile":
            return Lang(lineComment: ["#"], blockComment: nil, keywords: pyKeywords.union(shellKeywords), capitalizedTypes: false)
        case "sh", "bash", "zsh", "shell", "console", "fish", "powershell", "ps1":
            return Lang(lineComment: ["#"], blockComment: nil, keywords: shellKeywords, capitalizedTypes: false)
        case "sql", "mysql", "postgresql", "sqlite":
            return Lang(lineComment: ["--"], blockComment: ("/*", "*/"), keywords: sqlKeywords, capitalizedTypes: false)
        case "json", "jsonc":
            return Lang(lineComment: ["//"], blockComment: nil, keywords: ["true", "false", "null"], capitalizedTypes: false)
        case "html", "xml", "svg", "css", "scss", "markdown", "md", "text", "txt", "plaintext", "":
            return nil
        default:
            // 没见过的语言：用类 C 的规则
            return Lang(lineComment: ["//", "#"], blockComment: ("/*", "*/"), keywords: cKeywords, capitalizedTypes: true)
        }
    }

    /// 返回带颜色的文字；字体由调用方统一设置
    static func highlight(_ code: String, language: String?) -> AttributedString {
        var out = AttributedString(code)
        guard code.utf16.count < 30_000, let lang = lang(language) else { return out }
        let caseInsensitive = lang.keywords == sqlKeywords
        let chars = Array(code.unicodeScalars)
        var spans: [(Range<Int>, Color)] = []
        var i = 0

        func starts(_ s: String, at k: Int) -> Bool {
            let p = Array(s.unicodeScalars)
            guard k + p.count <= chars.count else { return false }
            for j in 0..<p.count where chars[k + j] != p[j] { return false }
            return true
        }
        func isIdent(_ c: Unicode.Scalar) -> Bool {
            CharacterSet.alphanumerics.contains(c) || c == "_" || c == "$" || c == "@"
        }

        while i < chars.count {
            let c = chars[i]
            // 块注释
            if let bc = lang.blockComment, starts(bc.0, at: i) {
                var j = i + bc.0.unicodeScalars.count
                while j < chars.count && !starts(bc.1, at: j) { j += 1 }
                j = min(chars.count, j + bc.1.unicodeScalars.count)
                spans.append((i..<j, Theme.codeComment)); i = j; continue
            }
            // 行注释（# 只在行首或空白后算注释，避免把 C 的 #include、颜色值 #fff 之类误判太多）
            if let lc = lang.lineComment.first(where: { starts($0, at: i) }),
               lc != "#" || i == 0 || chars[i - 1] == " " || chars[i - 1] == "\t" || chars[i - 1] == "\n" {
                var j = i
                while j < chars.count && chars[j] != "\n" { j += 1 }
                spans.append((i..<j, Theme.codeComment)); i = j; continue
            }
            // 字符串
            if c == "\"" || c == "'" || c == "`" {
                // 三引号
                let triple = String(repeating: String(c), count: 3)
                if starts(triple, at: i) {
                    var j = i + 3
                    while j < chars.count && !starts(triple, at: j) { j += 1 }
                    j = min(chars.count, j + 3)
                    spans.append((i..<j, Theme.codeString)); i = j; continue
                }
                var j = i + 1
                while j < chars.count && chars[j] != c && (chars[j] != "\n" || c == "`") {
                    if chars[j] == "\\" { j += 1 }
                    j += 1
                }
                j = min(chars.count, j + 1)
                spans.append((i..<j, Theme.codeString)); i = j; continue
            }
            // 数字
            if CharacterSet.decimalDigits.contains(c) && (i == 0 || !isIdent(chars[i - 1])) {
                var j = i
                while j < chars.count && (isIdent(chars[j]) || chars[j] == ".") { j += 1 }
                spans.append((i..<j, Theme.codeNumber)); i = j; continue
            }
            // 标识符
            if isIdent(c) {
                var j = i
                while j < chars.count && isIdent(chars[j]) { j += 1 }
                var word = String(String.UnicodeScalarView(chars[i..<j]))
                if caseInsensitive { word = word.lowercased() }
                if lang.keywords.contains(word) {
                    spans.append((i..<j, Theme.codeKeyword))
                } else if lang.capitalizedTypes, let f = word.unicodeScalars.first, CharacterSet.uppercaseLetters.contains(f),
                          word.count > 1 {
                    spans.append((i..<j, Theme.codeType))
                }
                i = j; continue
            }
            i += 1
        }

        // 按片段拼接：没着色的部分原样，着色的部分带颜色
        func piece(_ r: Range<Int>) -> String { String(String.UnicodeScalarView(chars[r])) }
        var result = AttributedString()
        var cursor = 0
        for (range, color) in spans where range.lowerBound >= cursor && range.lowerBound < range.upperBound {
            let upper = min(range.upperBound, chars.count)
            if range.lowerBound > cursor { result += AttributedString(piece(cursor..<range.lowerBound)) }
            var colored = AttributedString(piece(range.lowerBound..<upper))
            colored.foregroundColor = color
            result += colored
            cursor = upper
        }
        if cursor < chars.count { result += AttributedString(piece(cursor..<chars.count)) }
        out = result
        return out
    }
}
