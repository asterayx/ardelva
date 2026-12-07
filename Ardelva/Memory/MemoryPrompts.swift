import Foundation

/// 记忆提取、整理、文档上下文增强用到的提示词，以及解析模型输出的 JSON
enum MemoryPrompts {
    static let opsFormat = """
    只输出一个 JSON 对象，不要输出其他文字、不要用代码块：
    {"operations":[
      {"op":"add","content":"……","category":"类别","core":false},
      {"op":"update","id":"已有记忆的 id","content":"更新后的完整内容","category":"类别","core":true},
      {"op":"delete","id":"已有记忆的 id","reason":"原因"}
    ]}
    没有需要修改的就输出 {"operations":[]}。
    category 只能是：\(MemoryItem.categories.joined(separator: "、"))。
    """

    static let extractSystem = """
    你是个人助理的记忆管理模块。根据最近一轮对话，决定长期记忆库需要新增、修改或删除哪些条目。

    要记住的：用户本人的长期信息——身份、家庭和重要的人、所在地、工作与项目、偏好与习惯、健康状况、目标、未来的计划和约定（写明具体日期）、用户明确要求记住的事。
    不要记住的：一次性的问题和任务细节、助理自己说的通用知识、闲聊、密码和 API Key 等机密、已经在记忆里的内容。

    规则：
    1. 每条记忆只写一件事，用第三人称「用户……」，简洁完整，脱离对话也能看懂。
    2. 相对时间（明天、下周五）换算成具体日期。
    3. 新信息和已有记忆冲突或是它的更新时，用 update 修改那一条，不要新增重复条目；已经失效的用 delete。
    4. core=true 只给最基本、几乎每次对话都用得上的信息（称呼、所在城市、职业、家庭成员、关键偏好），总数保持在 20 条以内。
    5. 宁缺毋滥：不确定是否值得长期记住的，不要记。

    """ + opsFormat

    /// 有账号的本机模式：只提取个人记忆（关于人、组织、项目的客观事实在知识库页面里，由服务端提炼成工作知识）。
    /// 追加在 extractSystem 后面；没有账号时不用
    static let personalOnly = """


    补充规则（这个账号的工作知识来自知识库页面）：
    6. 只记关于用户本人的事：身份、偏好、对助理的要求、习惯、私人生活、人际关系里用户主观的看法、近期状态。
    7. 关于人、组织、项目的客观事实（例如「王总负责采购」「项目 A 延期到三月」）不要存成记忆，它们写在知识库页面里。拿不准时归个人记忆。
    8. 近期状态（这周出差、下周休假）加上 "expires":"YYYY-MM-DD"，写到期那一天。
    """

    static let consolidateSystem = """
    你是个人助理的记忆管理模块，现在做定期整理。检查下面所有记忆：
    1. 合并重复或高度相似的条目：update 保留其中一条为合并后的完整内容，delete 其余的。
    2. 修正互相矛盾的条目：以更新时间较新的为准。
    3. 删除已经过期且以后没有参考价值的计划和日程（对照当前时间）。
    4. 调整 core：只保留最基本、几乎每次对话都需要的信息，总数不超过 20 条。
    5. 修正分类错误。内容没有问题的条目不要动。

    """ + opsFormat

    static let docSummarySystem = "用 3 到 5 句话概括这份文档：它是什么、讲了哪些主要内容、涉及的关键人物/项目/日期/数字。只输出概括。"

    static let chunkContextSystem = "你在为检索系统给文档片段写说明。用一到两句话说明这一段在整份文档中的位置和主要内容，补全片段里省略的主语和指代（例如是哪个项目、哪个季度）。只输出说明，不要复述原文。"

    static let vocabSystem = """
    你在为语音识别准备热词表。从下面的记忆里找出语音识别容易听错、写错的词：人名、昵称、地名、公司/机构/学校名、产品和项目名、品牌、专业术语、外文词和缩写。
    要求：
    - 只要专有名词和术语，不要常用词，也不要整句话。
    - 按重要性和出现频率从高到低排列，最多 80 个。
    - 保持记忆里的原始写法，每个词不超过 12 个字。
    只输出 JSON：{"terms": ["词1", "词2"]}
    """

    /// 从模型输出中取出热词列表
    static func parseTerms(_ text: String) -> [String]? {
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end,
              let obj = (try? JSONSerialization.jsonObject(with: Data(text[start...end].utf8))) as? [String: Any],
              let arr = obj["terms"] as? [Any] else { return nil }
        var seen = Set<String>()
        return arr.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && $0.count <= 20 && seen.insert($0.lowercased()).inserted }
            .prefix(100).map { $0 }
    }

    /// 和服务器 memory/prompts.ts 的 line、service.ts 的 promptLine 一样的写法（工作知识带出处，近期状态带到期日）
    static func line(_ m: MemoryItem) -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        if m.isKnowledge, let s = m.source {
            let a = s.anchor ?? ""
            return "[\(m.id)]（知识库 [[\(a.isEmpty ? s.pageName : "\(s.pageName)#\(a)")]]，\(f.string(from: m.updated))）\(m.content)"
        }
        let exp = m.expires.map { "，到期 \(f.string(from: $0.addingTimeInterval(-0.001)))" } ?? ""
        return "[\(m.id)]（\(m.category)\(m.core ? "，核心" : "")\(exp)，更新于 \(f.string(from: m.updated))）\(m.content)"
    }

    /// 「2026-12-13」→ 那一天结束时（本机时区）
    static func endOfDay(_ s: String) -> Date? {
        let p = s.trimmingCharacters(in: .whitespaces).prefix(10).split(separator: "-").compactMap { Int($0) }
        guard p.count == 3, let d = Calendar.current.date(from: DateComponents(year: p[0], month: p[1], day: p[2])) else { return nil }
        return Calendar.current.date(byAdding: .day, value: 1, to: d)
    }

    /// 从模型输出中取出 operations（容忍代码块、前后多余文字）
    static func parseOps(_ text: String) -> [MemoryOp]? {
        var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let start = s.firstIndex(of: "{"), let end = s.lastIndex(of: "}") {
            s = String(s[start...end])
        } else {
            return nil
        }
        guard let obj = (try? JSONSerialization.jsonObject(with: Data(s.utf8))) as? [String: Any],
              let ops = obj["operations"] as? [[String: Any]] else { return nil }
        return ops.compactMap { d in
            guard let op = (d["op"] as? String)?.lowercased(), ["add", "update", "delete"].contains(op) else { return nil }
            var category = d["category"] as? String
            if let c = category, !MemoryItem.categories.contains(c) { category = "其他" }
            return MemoryOp(op: op, id: d["id"] as? String,
                            content: (d["content"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                            category: category, core: d["core"] as? Bool, reason: d["reason"] as? String,
                            expires: (d["expires"] as? String).flatMap(endOfDay))
        }
    }

    /// 文档切块：按段落累积到约 1200 字，相邻块重叠约 150 字
    static func chunk(_ text: String, size: Int = 1200, overlap: Int = 150) -> [String] {
        var chunks: [String] = []
        var cur = ""
        func push() {
            let t = cur.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { chunks.append(t) }
            cur = String(cur.suffix(overlap))
        }
        for para in text.components(separatedBy: "\n") {
            if cur.count + para.count > size && cur.count > overlap { push() }
            if para.count > size {
                var rest = Substring(para)
                while !rest.isEmpty {
                    let take = rest.prefix(size - min(cur.count, overlap))
                    cur += take
                    rest = rest.dropFirst(take.count)
                    if !rest.isEmpty { push() }
                }
                cur += "\n"
            } else {
                cur += para + "\n"
            }
        }
        let t = cur.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty && (chunks.isEmpty || t.count > overlap) { chunks.append(t) }
        return chunks
    }
}
