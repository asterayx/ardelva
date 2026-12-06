import Foundation
import Accelerate

/// 调用自建服务器上的向量模型（OpenAI 兼容 /embeddings），例如 vLLM 部署的 Qwen3-Embedding-8B。
struct EmbeddingClient {
    let cfg: ServiceConfig
    let key: String

    /// 检索指令（Qwen3-Embedding 对查询加指令效果更好，文档不加）
    static let queryInstruction = "Given a user's message to a personal assistant, retrieve the user's memories and reference passages that help answer or personalize the reply"

    /// 用作缓存和「是否需要重建索引」判断的标识
    var signature: String { "\(cfg.model)@\(cfg.dimensions ?? 0)" }

    func embed(_ texts: [String], query: Bool = false) async throws -> [[Float]] {
        guard !texts.isEmpty else { return [] }
        var out: [[Float]] = []
        // 分批发送，避免单个请求太大
        for batch in stride(from: 0, to: texts.count, by: 32).map({ Array(texts[$0..<min($0 + 32, texts.count)]) }) {
            out += try await request(batch.map { prepare($0, query: query) })
        }
        return out
    }

    func embedOne(_ text: String, query: Bool = false) async throws -> [Float] {
        guard let v = try await embed([text], query: query).first else { throw ToolError.message(String(localized: "向量化返回为空")) }
        return v
    }

    private func prepare(_ text: String, query: Bool) -> String {
        // Qwen3-Embedding 最长 32K token，这里保守截到 8000 字
        let t = String(text.prefix(8000))
        guard query, cfg.qwenTemplate ?? false else { return t }
        return "Instruct: \(Self.queryInstruction)\nQuery:\(t)"
    }

    private func request(_ input: [String]) async throws -> [[Float]] {
        guard let url = RetrievalHTTP.endpoint(cfg, "/embeddings") else { throw ToolError.message(String(localized: "向量化服务地址无效")) }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 60
        RetrievalHTTP.apply(cfg, key: key, to: &req)
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "model": cfg.model, "input": input, "encoding_format": "float",
        ])
        let obj = try await HTTPUtil.sendJSON(req)
        guard let data = obj["data"] as? [[String: Any]] else { throw LLMError.badResponse(JSONText.string(obj)) }
        let sorted = data.sorted { ($0["index"] as? Int ?? 0) < ($1["index"] as? Int ?? 0) }
        let dims = cfg.dimensions ?? 0
        return sorted.map { d in
            let raw = (d["embedding"] as? [NSNumber])?.map { $0.floatValue } ?? []
            return VectorMath.normalized(dims > 0 && raw.count > dims ? Array(raw.prefix(dims)) : raw)
        }
    }
}

/// 调用 /rerank 接口（vLLM、TEI、Jina、Cohere 格式通用）
struct RerankClient {
    let cfg: ServiceConfig
    let key: String

    static let instruction = "Given a user's message to a personal assistant, judge whether the passage is a memory or reference that helps answer or personalize the reply"

    // Qwen3-Reranker 官方提示模板
    private static let prefix = "<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be \"yes\" or \"no\".<|im_end|>\n<|im_start|>user\n"
    private static let suffix = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"

    /// 返回 (原下标, 相关度)，按相关度从高到低
    func rerank(query: String, documents: [String], topN: Int? = nil) async throws -> [(index: Int, score: Double)] {
        guard !documents.isEmpty else { return [] }
        guard let url = RetrievalHTTP.endpoint(cfg, "/rerank") else { throw ToolError.message(String(localized: "重排服务地址无效")) }
        let useTemplate = cfg.qwenTemplate ?? false
        let q = useTemplate ? "\(Self.prefix)<Instruct>: \(Self.instruction)\n<Query>: \(query)\n" : query
        let docs = documents.map { d -> String in
            let t = String(d.prefix(4000))
            return useTemplate ? "<Document>: \(t)\(Self.suffix)" : t
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 60
        RetrievalHTTP.apply(cfg, key: key, to: &req)
        var body: [String: Any] = ["model": cfg.model, "query": q, "documents": docs]
        if let topN { body["top_n"] = topN }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let obj = try await HTTPUtil.sendJSON(req)
        // vLLM / Jina / Cohere 用 results，TEI 原生接口直接返回数组
        let items = (obj["results"] as? [[String: Any]]) ?? (obj["data"] as? [[String: Any]]) ?? []
        guard !items.isEmpty else { throw LLMError.badResponse(JSONText.string(obj)) }
        return items.compactMap { r -> (Int, Double)? in
            guard let i = r["index"] as? Int else { return nil }
            let s = (r["relevance_score"] as? NSNumber) ?? (r["score"] as? NSNumber)
            return (i, s?.doubleValue ?? 0)
        }
        .sorted { $0.1 > $1.1 }
        .map { (index: $0.0, score: $0.1) }
    }
}

enum RetrievalHTTP {
    static func endpoint(_ cfg: ServiceConfig, _ path: String) -> URL? {
        var b = cfg.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        while b.hasSuffix("/") { b.removeLast() }
        for s in ["/embeddings", "/rerank"] where b.hasSuffix(s) { b.removeLast(s.count) }
        return URL(string: b + path)
    }

    static func apply(_ cfg: ServiceConfig, key: String, to req: inout URLRequest) {
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !key.isEmpty { req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        for (k, v) in HTTPUtil.parseHeaderLines(cfg.extraHeaders) { req.setValue(v, forHTTPHeaderField: k) }
    }

    /// 服务自己没填 Key 时，借用同一主机上的模型服务商的 Key（例如都部署在 tg.asteraix.com）
    @MainActor
    static func key(for cfg: ServiceConfig, store: AppStore) -> String {
        if let k = Keychain.get(cfg.keychainKey), !k.isEmpty { return k }
        guard let host = URL(string: cfg.baseURL)?.host else { return "" }
        for p in store.providers where URL(string: p.rootBase)?.host == host {
            if let k = Keychain.get(p.keychainKey), !k.isEmpty { return k }
        }
        return ""
    }
}

enum VectorMath {
    static func normalized(_ v: [Float]) -> [Float] {
        guard !v.isEmpty else { return v }
        var norm: Float = 0
        vDSP_svesq(v, 1, &norm, vDSP_Length(v.count))
        norm = sqrt(norm)
        guard norm > 0 else { return v }
        var out = [Float](repeating: 0, count: v.count)
        var d = norm
        vDSP_vsdiv(v, 1, &d, &out, 1, vDSP_Length(v.count))
        return out
    }

    /// 向量都已归一化，点积就是余弦相似度
    static func dot(_ a: [Float], _ b: [Float]) -> Float {
        guard a.count == b.count, !a.isEmpty else { return -1 }
        var r: Float = 0
        vDSP_dotpr(a, 1, b, 1, &r, vDSP_Length(a.count))
        return r
    }

    static func data(_ v: [Float]) -> Data { v.withUnsafeBufferPointer { Data(buffer: $0) } }

    static func vector(_ d: Data) -> [Float] {
        d.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    }
}

/// 中文友好的关键词打分：按字的二元组（bigram）+ 英文单词匹配，配合 IDF
enum KeywordScorer {
    static func tokens(_ s: String) -> [String] {
        let lower = s.lowercased()
        var out: [String] = []
        var word = ""
        var prevCJK: Character?
        for ch in lower {
            let isCJK = ch.unicodeScalars.first.map { (0x3400...0x9FFF).contains($0.value) || (0xAC00...0xD7AF).contains($0.value) || (0x3040...0x30FF).contains($0.value) } ?? false
            if isCJK {
                if !word.isEmpty { out.append(word); word = "" }
                if let p = prevCJK { out.append(String([p, ch])) } else { out.append(String(ch)) }
                prevCJK = ch
            } else if ch.isLetter || ch.isNumber {
                prevCJK = nil
                word.append(ch)
            } else {
                prevCJK = nil
                if !word.isEmpty { out.append(word); word = "" }
            }
        }
        if !word.isEmpty { out.append(word) }
        return out
    }

    /// 对一组文本打分：查询词在文本中出现的 IDF 加权比例
    static func scores(query: String, texts: [String]) -> [Double] {
        let q = Array(Set(tokens(query))).filter { $0.count >= 2 || $0.unicodeScalars.first.map { $0.value > 0x3000 } == true }
        guard !q.isEmpty, !texts.isEmpty else { return Array(repeating: 0, count: texts.count) }
        let lowered = texts.map { $0.lowercased() }
        let n = Double(texts.count)
        var idf: [String: Double] = [:]
        for t in q {
            let df = Double(lowered.reduce(0) { $0 + ($1.contains(t) ? 1 : 0) })
            idf[t] = log((n - df + 0.5) / (df + 0.5) + 1)
        }
        let total = idf.values.reduce(0, +)
        guard total > 0 else { return Array(repeating: 0, count: texts.count) }
        return lowered.map { text in q.reduce(0) { $0 + (text.contains($1) ? idf[$1]! : 0) } / total }
    }
}
