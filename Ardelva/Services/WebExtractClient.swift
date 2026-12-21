import Foundation

/// 网页正文提取：本机下载去标签，或调用 Jina Reader、Firecrawl、Tavily Extract 等服务得到 Markdown。
enum WebExtractClient {
    struct Page {
        var title: String?
        var content: String
        var source: String
    }

    static func extract(_ url: URL, cfg: ServiceConfig?, key: String) async throws -> Page {
        // 网上的 PDF 一律在本机解析（和附件同一套流程），不交给第三方服务
        if url.pathExtension.lowercased() == "pdf" { return try await local(url) }
        guard let cfg else { return try await local(url) }
        switch cfg.kind {
        case .parallelExtract: return try await parallel(url, cfg: cfg, key: key)
        case .jinaReader: return try await jina(url, cfg: cfg, key: key)
        case .firecrawl: return try await firecrawl(url, cfg: cfg, key: key)
        case .tavilyExtract: return try await tavily(url, cfg: cfg, key: key)
        default: return try await local(url)
        }
    }

    // MARK: 分段读取（和服务器 tools/web.ts 的 pageSlice 一致）

    /// 一次最多返回多少字（工具结果总上限 20000 字，留出标题行的位置）
    static let pageChunk = 18_000

    /// 读过的网页 / PDF 留 30 分钟，往后翻页时不用重新下载和解析
    @MainActor private static var cache: [String: (page: Page, at: Date)] = [:]

    @MainActor
    static func cached(_ key: String, load: () async throws -> Page) async throws -> Page {
        let now = Date()
        cache = cache.filter { now.timeIntervalSince($0.value.at) < 30 * 60 }
        if let hit = cache[key] { return hit.page }
        let page = try await load()
        if cache.count >= 12, let oldest = cache.min(by: { $0.value.at < $1.value.at })?.key { cache[oldest] = nil }
        cache[key] = (page, now)
        return page
    }

    /// 从 offset 开始取一段，尽量在换行处断开；没读完时结尾给出下一段的 offset
    static func slice(_ content: String, offset: Int, limit: Int) -> String {
        let chars = Array(content)
        let total = chars.count
        let start = min(max(0, offset), total)
        var end = min(total, start + limit)
        if end < total, let nl = chars[start..<end].lastIndex(of: "\n"), nl > start + limit * 6 / 10 { end = nl + 1 }
        let head = start > 0 || end < total ? "（全文 \(total) 字，这一段是第 \(start)–\(end) 字）\n" : ""
        let tail = end < total ? "\n…[后面还有 \(total - end) 字没读，需要时用 offset=\(end) 继续读]" : start > 0 ? "\n[已读到结尾]" : ""
        return head + "\n" + String(chars[start..<end]) + tail
    }

    static func local(_ url: URL) async throws -> Page {
        var req = URLRequest(url: url)
        req.timeoutInterval = 30
        req.setValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
                     forHTTPHeaderField: "User-Agent")
        req.setValue("zh-CN,zh;q=0.9,en;q=0.8", forHTTPHeaderField: "Accept-Language")
        let (data, resp) = try await URLSession.shared.data(for: req)
        let http = resp as? HTTPURLResponse
        let code = http?.statusCode ?? 0
        guard (200..<400).contains(code) else { throw ToolError.message("网页返回 HTTP \(code)") }
        let ctype = http?.value(forHTTPHeaderField: "Content-Type") ?? ""
        if ctype.contains("pdf") || url.pathExtension.lowercased() == "pdf" || data.starts(with: [0x25, 0x50, 0x44, 0x46]) {
            // 网上的 PDF：走附件同样的解析流程
            let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).pdf")
            try data.write(to: tmp)
            defer { try? FileManager.default.removeItem(at: tmp) }
            let a = try await AttachmentStore.importFile(tmp)
            defer { AttachmentStore.delete(a) }
            return Page(title: url.lastPathComponent, content: AttachmentStore.text(a) ?? "", source: "本机（PDF）")
        }
        guard let html = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) else {
            throw ToolError.message("不是文本网页（\(ctype)）")
        }
        guard ctype.isEmpty || ctype.contains("html") || ctype.contains("xml") else {
            return Page(title: nil, content: html, source: "本机")
        }
        return Page(title: htmlTitle(html), content: TextUtil.htmlToText(mainHTML(html)), source: "本机")
    }

    /// 有 <article> 或 <main> 时只取这一部分，去掉导航栏、页脚
    private static func mainHTML(_ html: String) -> String {
        for tag in ["article", "main"] {
            if let r = html.range(of: "<\(tag)[\\s>][\\s\\S]*</\(tag)>", options: [.regularExpression, .caseInsensitive]) {
                let part = String(html[r])
                if TextUtil.htmlToText(part).count > 200 { return part }
            }
        }
        return html
    }

    private static func htmlTitle(_ html: String) -> String? {
        guard let r = html.range(of: "<title[^>]*>[\\s\\S]*?</title>", options: [.regularExpression, .caseInsensitive]) else { return nil }
        let t = TextUtil.htmlToText(String(html[r]))
        return t.isEmpty ? nil : t
    }

    private static func base(_ cfg: ServiceConfig, _ fallback: String) -> String {
        var b = cfg.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if b.isEmpty || b == "https://" { b = fallback }
        while b.hasSuffix("/") { b.removeLast() }
        return b
    }

    private static func apply(_ cfg: ServiceConfig, key: String, to req: inout URLRequest) {
        if !key.isEmpty { req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        for (k, v) in HTTPUtil.parseHeaderLines(cfg.extraHeaders) { req.setValue(v, forHTTPHeaderField: k) }
    }

    // Service test in Settings. Conversation requests and fallback run on the server.
    private static func parallel(_ url: URL, cfg: ServiceConfig, key: String) async throws -> Page {
        var req = URLRequest(url: URL(string: "https://search.parallel.ai/mcp")!)
        req.httpMethod = "POST"
        req.timeoutInterval = 30
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json, text/event-stream", forHTTPHeaderField: "Accept")
        apply(cfg, key: key, to: &req)
        let args: [String: Any] = ["urls": [url.absoluteString], "full_content": true]
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": ["name": "web_fetch", "arguments": args],
        ])
        let obj = try await HTTPUtil.sendJSON(req)
        guard let result = obj["result"] as? [String: Any], result["isError"] as? Bool != true,
              let blocks = result["content"] as? [[String: Any]], let text = blocks.first?["text"] as? String,
              let data = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let pages = data["results"] as? [[String: Any]], let page = pages.first,
              let body = page["full_content"] as? String, !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { throw ToolError.message("Parallel.ai 未返回网页全文") }
        return Page(title: page["title"] as? String, content: body, source: cfg.name)
    }

    /// https://r.jina.ai/{url}
    private static func jina(_ url: URL, cfg: ServiceConfig, key: String) async throws -> Page {
        guard let u = URL(string: base(cfg, "https://r.jina.ai") + "/" + url.absoluteString) else {
            throw ToolError.message("Jina 地址无效")
        }
        var req = URLRequest(url: u)
        req.timeoutInterval = 60
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("markdown", forHTTPHeaderField: "X-Return-Format")
        apply(cfg, key: key, to: &req)
        let obj = try await HTTPUtil.sendJSON(req)
        let d = obj["data"] as? [String: Any] ?? [:]
        guard let content = d["content"] as? String else { throw LLMError.badResponse(JSONText.string(obj)) }
        return Page(title: d["title"] as? String, content: content, source: cfg.name)
    }

    /// POST {base}/scrape  {url, formats:["markdown"], onlyMainContent:true}
    private static func firecrawl(_ url: URL, cfg: ServiceConfig, key: String) async throws -> Page {
        guard let u = URL(string: base(cfg, "https://api.firecrawl.dev/v2") + "/scrape") else {
            throw ToolError.message("Firecrawl 地址无效")
        }
        var req = URLRequest(url: u)
        req.httpMethod = "POST"
        req.timeoutInterval = 90
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        apply(cfg, key: key, to: &req)
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "url": url.absoluteString, "formats": ["markdown"], "onlyMainContent": true,
        ])
        let obj = try await HTTPUtil.sendJSON(req)
        let d = obj["data"] as? [String: Any] ?? [:]
        guard let md = d["markdown"] as? String else { throw LLMError.badResponse(JSONText.string(obj)) }
        let title = (d["metadata"] as? [String: Any])?["title"] as? String
        return Page(title: title, content: md, source: cfg.name)
    }

    /// POST https://api.tavily.com/extract  {urls:[url], format:"markdown"}
    private static func tavily(_ url: URL, cfg: ServiceConfig, key: String) async throws -> Page {
        var req = URLRequest(url: URL(string: "https://api.tavily.com/extract")!)
        req.httpMethod = "POST"
        req.timeoutInterval = 60
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        apply(cfg, key: key, to: &req)
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "urls": [url.absoluteString], "extract_depth": "basic", "format": "markdown",
        ])
        let obj = try await HTTPUtil.sendJSON(req)
        if let r = (obj["results"] as? [[String: Any]])?.first, let c = r["raw_content"] as? String {
            return Page(title: nil, content: c, source: cfg.name)
        }
        let failed = (obj["failed_results"] as? [[String: Any]])?.first?["error"] as? String
        throw ToolError.message("Tavily 提取失败：\(failed ?? JSONText.string(obj))")
    }
}
