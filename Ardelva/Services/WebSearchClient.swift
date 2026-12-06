import Foundation

struct WebSearchHit {
    let title: String
    let url: String
    let snippet: String
}

struct SearchResponse {
    var answer: String?
    var hits: [WebSearchHit]

    /// Markdown 链接 [标题](URL)，转义标题里的方括号和 URL 里的括号、空格
    static func mdLink(_ title: String, _ url: String) -> String {
        var t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { t = url }
        t = t.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "[", with: "\\[")
            .replacingOccurrences(of: "]", with: "\\]")
        let u = url.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: " ", with: "%20")
            .replacingOccurrences(of: "(", with: "%28")
            .replacingOccurrences(of: ")", with: "%29")
        return "[\(t)](\(u))"
    }

    /// 整理成适合模型阅读的文本：每条结果是 Markdown 链接
    var formatted: String {
        var s = ""
        if let answer, !answer.isEmpty { s += "答案摘要：\(answer)\n\n" }
        if hits.isEmpty { return s + "没有搜索结果。" }
        for (i, h) in hits.enumerated() {
            s += "\(i + 1). \(Self.mdLink(h.title, h.url))\n\(h.snippet)\n\n"
        }
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// 各搜索 API 的统一封装
enum WebSearchClient {
    static func search(_ cfg: ServiceConfig, key: String, query: String, count: Int = 6) async throws -> SearchResponse {
        let n = max(1, min(count, 10))
        var req: URLRequest

        switch cfg.kind {
        case .tavily:
            req = try post("https://api.tavily.com/search",
                           ["query": query, "max_results": n, "include_answer": true])
            req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")

        case .brave:
            var c = URLComponents(string: "https://api.search.brave.com/res/v1/web/search")!
            c.queryItems = [URLQueryItem(name: "q", value: query), URLQueryItem(name: "count", value: String(n))]
            req = URLRequest(url: c.url!)
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            req.setValue(key, forHTTPHeaderField: "X-Subscription-Token")

        case .serper:
            req = try post("https://google.serper.dev/search", ["q": query, "num": n])
            req.setValue(key, forHTTPHeaderField: "X-API-KEY")

        case .exa:
            req = try post("https://api.exa.ai/search", [
                "query": query, "numResults": n,
                "contents": ["text": ["maxCharacters": 800]],
            ])
            req.setValue(key, forHTTPHeaderField: "x-api-key")

        case .searxng:
            var base = cfg.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            while base.hasSuffix("/") { base.removeLast() }
            if base.hasSuffix("/search") { base.removeLast(7) }
            guard var c = URLComponents(string: base + "/search") else { throw LLMError.invalidURL(cfg.baseURL) }
            c.queryItems = [URLQueryItem(name: "q", value: query), URLQueryItem(name: "format", value: "json")]
            guard let url = c.url else { throw LLMError.invalidURL(cfg.baseURL) }
            req = URLRequest(url: url)
            if !key.isEmpty { req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }

        default:
            throw ToolError.message("「\(cfg.name)」不是搜索服务")
        }

        req.timeoutInterval = 30
        for (k, v) in HTTPUtil.parseHeaderLines(cfg.extraHeaders) { req.setValue(v, forHTTPHeaderField: k) }
        let obj = try await HTTPUtil.sendJSON(req)
        return parse(cfg.kind, obj, limit: n)
    }

    private static func post(_ urlString: String, _ body: [String: Any]) throws -> URLRequest {
        var req = URLRequest(url: URL(string: urlString)!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        return req
    }

    private static func parse(_ kind: ServiceKind, _ obj: [String: Any], limit: Int) -> SearchResponse {
        func hits(_ arr: Any?, title: String = "title", url: String = "url", snippet: String) -> [WebSearchHit] {
            (arr as? [[String: Any]] ?? []).prefix(limit).map {
                WebSearchHit(title: $0[title] as? String ?? "",
                          url: $0[url] as? String ?? "",
                          snippet: TextUtil.htmlToText($0[snippet] as? String ?? ""))
            }
        }
        switch kind {
        case .tavily:
            return SearchResponse(answer: obj["answer"] as? String, hits: hits(obj["results"], snippet: "content"))
        case .brave:
            let web = obj["web"] as? [String: Any]
            return SearchResponse(answer: nil, hits: hits(web?["results"], snippet: "description"))
        case .serper:
            let box = obj["answerBox"] as? [String: Any]
            let answer = (box?["answer"] as? String) ?? (box?["snippet"] as? String)
            return SearchResponse(answer: answer, hits: hits(obj["organic"], url: "link", snippet: "snippet"))
        case .exa:
            return SearchResponse(answer: nil, hits: hits(obj["results"], snippet: "text"))
        case .searxng:
            let answers = obj["answers"] as? [Any]
            return SearchResponse(answer: answers?.first as? String, hits: hits(obj["results"], snippet: "content"))
        default:
            return SearchResponse(answer: nil, hits: [])
        }
    }
}
