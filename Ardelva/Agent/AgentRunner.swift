import Foundation
import Observation

struct ApprovalRequest: Identifiable {
    let id = UUID()
    let toolName: String
    let detail: String
    let continuation: CheckedContinuation<Bool, Never>
    /// 云端模式：这个确认属于哪个对话（任务结束时自动关闭）
    var convID: UUID? = nil
}

/// Agent 主循环：调用模型 → 执行工具 → 把结果交回模型 → 直到模型给出最终回复。
/// 云端模式下主循环在服务端运行，这里只负责发送、停止，状态取自 CloudSession。
@MainActor
@Observable
final class AgentRunner {
    let store: AppStore
    let memory: MemoryManager
    let cloud: CloudSession
    /// 朗读助理回复（自动朗读、语音对话）
    @ObservationIgnored weak var tts: TTSPlayer?

    // 本地模式的运行状态
    private var localRunning = false
    private var localConversationID: UUID?
    private var localStatus = ""
    var pendingApproval: ApprovalRequest?

    /// 本地：是否有任务在跑；云端：是否有任何对话的任务在跑
    var isRunning: Bool {
        get { cloud.isActive ? cloud.isAnyRunning : localRunning }
        set { localRunning = newValue }
    }
    var runningConversationID: UUID? {
        get { cloud.isActive ? cloud.anyRunningConversationID : localConversationID }
        set { localConversationID = newValue }
    }
    var status: String {
        get {
            if cloud.isActive { return runningConversationID.map { cloud.status(for: $0) } ?? "" }
            return localStatus
        }
        set { localStatus = newValue }
    }

    /// 本地模式正在执行（切换模式时不允许）
    var isLocalBusy: Bool { localRunning }

    /// 正在跑任务的对话（本地模式最多一个）
    var busyConversationIDs: Set<UUID> {
        if cloud.isActive { return cloud.runningIDs }
        return localRunning ? Set([localConversationID].compactMap { $0 }) : []
    }

    /// 这个对话是否有任务在跑
    func isBusy(in convID: UUID) -> Bool {
        cloud.isActive ? cloud.isRunning(convID) : (localRunning && localConversationID == convID)
    }

    func statusText(in convID: UUID) -> String {
        cloud.isActive ? cloud.status(for: convID) : (localConversationID == convID ? localStatus : "")
    }

    /// 能否在这个对话里发送：本地同一时间只跑一个任务；
    /// 云端每个对话可以各跑一个，任务进行中发送的消息会排队插话（只要上一条已经交给服务端）
    func canSend(in convID: UUID) -> Bool {
        cloud.isActive ? !cloud.isSending(convID) : !localRunning
    }

    /// 云端模式下这个对话有任务在跑：发送的消息会作为插话排队
    func willQueue(in convID: UUID) -> Bool {
        cloud.isActive && cloud.isRunning(convID)
    }

    private var task: Task<Void, Never>?

    init(store: AppStore, memory: MemoryManager, cloud: CloudSession) {
        self.store = store
        self.memory = memory
        self.cloud = cloud
    }

    func send(_ text: String, attachments: [Attachment] = [], effort: String? = nil, context: MessageContext? = nil, in convID: UUID) {
        if cloud.isActive {
            // 任务进行中也可以发送（插话），服务端排队到下一步
            guard !cloud.isSending(convID) else { return }
            var m = ChatMessage(role: .user, text: text, attachments: attachments.isEmpty ? nil : attachments)
            m.effort = effort
            m.context = context
            store.append(m, to: convID)
            store.save()
            cloud.send(m, in: convID)
            return
        }
        guard !localRunning else { return }
        var userMsg = ChatMessage(role: .user, text: text, attachments: attachments.isEmpty ? nil : attachments)
        userMsg.effort = effort
        userMsg.context = context
        store.append(userMsg, to: convID)
        isRunning = true
        runningConversationID = convID
        task = Task {
            await self.loop(convID)
            self.tts?.runEnded(convID: convID)
            let cancelled = Task.isCancelled
            self.isRunning = false
            self.runningConversationID = nil
            self.status = ""
            self.store.save()
            // 后台提取记忆、更新知识库（被中断的轮次不提取）
            if !cancelled { self.memory.afterTurn(convID) }
        }
    }

    /// 先把消息显示出来，再做 prepare（首页要先记进手帐、拿到最新的手帐），做完再发出去。
    /// prepare 返回新的上下文；moveTo 不为空时把消息挪到那个对话（首页过了零点换新对话，对话由 prepare 建好）
    func send(_ text: String, attachments: [Attachment] = [], effort: String? = nil, context: MessageContext? = nil, in convID: UUID,
              prepare: @escaping @MainActor () async -> (context: MessageContext?, moveTo: UUID?)) {
        guard cloud.isActive else {
            // 本机模式：记手帐只是写本地文件，很快，做完再照常发送
            Task {
                let p = await prepare()
                self.send(text, attachments: attachments, effort: effort, context: p.context ?? context, in: p.moveTo ?? convID)
            }
            return
        }
        guard !cloud.isSending(convID) else { return }
        var m = ChatMessage(role: .user, text: text, attachments: attachments.isEmpty ? nil : attachments)
        m.effort = effort
        m.context = context
        store.append(m, to: convID)
        Task {
            let p = await prepare()
            if let c = p.context { m.context = c }
            var target = convID
            if let next = p.moveTo, next != convID {
                store.removeMessage(m.id, in: convID)
                store.append(m, to: next)
                target = next
            } else {
                store.update(m.id, in: convID) { $0.context = m.context }
            }
            store.save()
            cloud.send(m, in: target)
        }
    }

    /// 取出分享扩展放进来的内容，各建一个对话；最新的一条直接开始处理
    func importInbox() {
        let items = Inbox.takeAll()
        guard !items.isEmpty else { return }
        var lastID: UUID?
        for (i, item) in items.enumerated() {
            let id = store.newConversation()
            // 云端可以同时处理多个对话，全部直接开始
            if cloud.isActive || (i == items.count - 1 && !isRunning) {
                send(item.prompt, attachments: item.attachments, in: id)
            } else {
                store.append(ChatMessage(role: .user, text: item.prompt,
                                         attachments: item.attachments.isEmpty ? nil : item.attachments), to: id)
                store.append(ChatMessage(role: .assistant, text: String(localized: "来自分享的内容，回复任意文字即可开始处理。"), isNote: true), to: id)
            }
            lastID = id
        }
        store.save()
        store.selectedTab = .chats
        store.openConversationID = lastID
    }

    /// 停止任务。云端模式停止指定对话（默认正在显示 / 运行的那个）
    func stop(_ convID: UUID? = nil) {
        if cloud.isActive {
            if let id = convID ?? runningConversationID { cloud.cancel(id) }
            return
        }
        task?.cancel()
        answerApproval(false)
    }

    func answerApproval(_ ok: Bool) {
        guard let p = pendingApproval else { return }
        pendingApproval = nil
        p.continuation.resume(returning: ok)
    }

    // MARK: 工具

    /// 本地工具 + 所有启用的 MCP 服务器上的工具
    func loadTools(_ convID: UUID) async -> [any AgentTool] {
        var tools = activeTools()
        // 预置的免费搜索 MCP 只在没有配置搜索服务时使用
        let fallbackSearch = store.usesDefaultSearch
        let servers = store.mcpServers.filter { $0.enabled && !$0.url.isEmpty && (fallbackSearch || !$0.isDefaultSearch) }
        guard !servers.isEmpty else { return tools }
        status = String(localized: "连接 MCP 服务器…")
        let (mcp, errors) = await MCPTool.loadAll(servers)
        errors.forEach { note($0, convID) }
        // 能用预置搜索时，不再提供只会报「没有配置搜索服务」的 search_web
        if mcp.contains(where: \.defaultSearch) { tools.removeAll { $0.name == "search_web" } }
        var names = Set(tools.map(\.name))
        for t in mcp where !names.contains(t.name) {
            tools.append(t)
            names.insert(t.name)
        }
        return tools
    }

    func activeTools() -> [any AgentTool] {
        var tools: [any AgentTool] = BuiltinTools.catalog
            .filter { !store.settings.disabledBuiltins.contains($0.id) }
            .flatMap { BuiltinTools.make($0.id, store: store, memory: memory) }
        var names = Set(tools.map(\.name))
        for def in store.customTools where def.enabled && !def.name.isEmpty && !names.contains(def.name) {
            tools.append(CustomHTTPTool(def: def, secret: Keychain.get(def.keychainKey) ?? ""))
            names.insert(def.name)
        }
        return tools
    }

    // MARK: 主循环

    private func note(_ text: String, _ convID: UUID) {
        store.append(ChatMessage(role: .assistant, text: text, isNote: true), to: convID)
    }

    private func loop(_ convID: UUID) async {
        guard var provider = store.currentProvider else {
            note(String(localized: "请先在 设置 > 模型服务 中添加服务商。"), convID)
            return
        }
        guard !provider.model.isEmpty else {
            note(String(localized: "服务商「\(provider.name)」还没有填写模型 ID。"), convID)
            return
        }
        // 用户在输入框旁手动选了思考强度：这一轮按它请求（本机模式没有自动判断，「自动」= 服务商设置）
        if provider.supportsEffort,
           let e = store.messages(convID).last(where: { $0.role == .user })?.effort, !e.isEmpty {
            provider.effort = e
        }
        let client = LLMFactory.client(for: provider, apiKey: Keychain.get(provider.keychainKey) ?? "")
        status = String(localized: "回忆中…")
        // 记忆检索和 MCP 连接同时进行
        let query = recallQuery(convID)
        let mem = memory
        async let recalled = mem.recall(convID: convID, query: query)
        let tools = await loadTools(convID)
        let recall = await recalled
        if Task.isCancelled { return }
        let specs = tools.map(\.spec)

        for _ in 0..<max(1, store.settings.maxSteps) {
            if Task.isCancelled { return }
            status = String(localized: "思考中…")
            let system = SystemPrompt.build(store: store, tools: tools, recall: recall)
            let history = Self.prepare(store.messages(convID))

            let placeholder = ChatMessage(role: .assistant, sourceFormat: provider.format)
            let msgID = placeholder.id
            store.append(placeholder, to: convID)

            let result: LLMResult
            do {
                result = try await client.complete(system: system, messages: history, tools: specs) { delta in
                    await MainActor.run {
                        self.store.update(msgID, in: convID) { m in
                            switch delta {
                            case .text(let t): m.text += t
                            case .reasoning(let r): m.reasoning = (m.reasoning ?? "") + r
                            }
                        }
                        if case .text(let t) = delta {
                            self.tts?.replyDelta(convID: convID, messageID: msgID, text: t)
                        }
                    }
                }
            } catch {
                let cancelled = Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled
                // 中断时保留已经输出的部分文字（不再保留原始 blocks，下次按普通文本回传）
                if store.messages(convID).first(where: { $0.id == msgID })?.text.isEmpty ?? true {
                    store.removeMessage(msgID, in: convID)
                } else {
                    store.update(msgID, in: convID) { $0.sourceFormat = nil; $0.anthropicContent = nil }
                }
                if !cancelled { note(String(localized: "请求失败：\(error.localizedDescription)"), convID) }
                return
            }

            store.update(msgID, in: convID) { m in
                m.text = result.text
                m.reasoning = result.reasoning.isEmpty ? nil : result.reasoning
                m.toolCalls = result.toolCalls
                m.anthropicContent = result.rawAnthropicContent
                m.sourceFormat = provider.format
            }
            tts?.replyFinished(convID: convID, messageID: msgID, fullText: result.text, createdAt: Date())
            if let n = result.notice { note(n, convID) }

            if result.stopReason == "refusal" { return }
            // 服务端工具（如 web_search）长时间运行时会返回 pause_turn，原样回传即可继续
            if result.stopReason == "pause_turn" { continue }
            if result.toolCalls.isEmpty { return }

            for call in result.toolCalls {
                if Task.isCancelled { return }
                status = String(localized: "调用工具 \(call.name)…")
                let (output, isError, files) = await execute(call, tools: tools)
                store.append(ChatMessage(role: .tool, text: output, toolCallId: call.id,
                                         toolName: call.name, isError: isError,
                                         files: files.isEmpty ? nil : files), to: convID)
            }
            store.save()
        }
        note(String(localized: "已达到最大步数（\(store.settings.maxSteps)），任务暂停。可以回复“继续”。"), convID)
    }

    /// 检索用的查询：用户最新一句（含附件名）加上助理上一句的开头，帮助理解「它」「那个」之类的指代
    private func recallQuery(_ convID: UUID) -> String {
        let msgs = store.messages(convID).filter { m in
            !m.isNote && (m.role == .user || m.role == .assistant) && (!m.text.isEmpty || m.attachments != nil)
        }
        guard let lastUser = msgs.last(where: { $0.role == .user }) else { return "" }
        var q = lastUser.text
        if let atts = lastUser.attachments, !atts.isEmpty { q += "\n附件：" + atts.map(\.filename).joined(separator: "、") }
        if let prev = msgs.last(where: { $0.role == .assistant && $0.createdAt < lastUser.createdAt }) {
            q = "（上一轮助理说：\(prev.text.prefix(200))）\n" + q
        }
        return q
    }

    private func execute(_ call: ToolCall, tools: [any AgentTool]) async -> (String, Bool, [OutputFile]) {
        guard let tool = tools.first(where: { $0.name == call.name }) else {
            return ("未知工具：\(call.name)", true, [])
        }
        guard let args = JSONText.object(call.arguments) else {
            return ("INVALID_JSON：工具参数不是合法的 JSON，请重新生成完整参数。收到：\(call.arguments.prefix(500))", true, [])
        }
        if store.settings.confirmAllTools || tool.needsApproval(args) {
            let ok = await requestApproval(tool: call.name, detail: JSONText.pretty(call.arguments))
            if !ok { return ("用户拒绝了这次操作。", true, []) }
        }
        do {
            let out = try await tool.runDetailed(args)
            return (TextUtil.truncate(out.text), false, out.files)
        } catch {
            return ("执行出错：\(error.localizedDescription)", true, [])
        }
    }

    /// 云端的确认请求、手机端工具确认：复用同一个确认框，一次只弹一个
    func askApproval(tool: String, detail: String, convID: UUID?) async -> Bool {
        while pendingApproval != nil {
            try? await Task.sleep(nanoseconds: 300_000_000)
        }
        return await withCheckedContinuation { cont in
            pendingApproval = ApprovalRequest(toolName: tool, detail: detail, continuation: cont, convID: convID)
        }
    }

    private func requestApproval(tool: String, detail: String) async -> Bool {
        if Task.isCancelled { return false }
        status = String(localized: "等待你的确认…")
        return await withCheckedContinuation { cont in
            pendingApproval = ApprovalRequest(toolName: tool, detail: detail, continuation: cont)
        }
    }

    /// 整理历史：去掉界面提示；保证每个工具调用后面都紧跟对应结果（被中断的补一条“已取消”）。
    static func prepare(_ msgs: [ChatMessage]) -> [ChatMessage] {
        let list = msgs.filter { !$0.isNote }
        var out: [ChatMessage] = []
        var i = 0
        while i < list.count {
            let m = list[i]
            i += 1
            if m.role == .tool { continue } // 孤立的工具结果
            if m.role == .assistant && m.text.isEmpty && m.toolCalls.isEmpty && m.anthropicContent == nil { continue }
            // 本机模式：页面上下文的说明放在用户这句话前面
            if m.role == .user, let note = m.context?.localInstruction {
                var x = m
                x.text = note + "\n\n" + m.text
                out.append(x)
                continue
            }
            out.append(m)
            guard m.role == .assistant, !m.toolCalls.isEmpty else { continue }
            var results: [ChatMessage] = []
            while i < list.count && list[i].role == .tool {
                results.append(list[i])
                i += 1
            }
            for call in m.toolCalls {
                if let r = results.first(where: { $0.toolCallId == call.id }) {
                    out.append(r)
                } else {
                    out.append(ChatMessage(role: .tool, text: "工具调用已取消，未执行。",
                                           toolCallId: call.id, toolName: call.name, isError: true))
                }
            }
        }
        return out
    }
}

enum SystemPrompt {
    @MainActor
    static func build(store: AppStore, tools: [any AgentTool], recall: Recall = Recall()) -> String {
        // 英文账号用英文的系统提示（和服务器 runner.ts 的 systemPromptEN 同样的规则）
        if store.settings.language == "en" { return buildEn(store: store, tools: tools, recall: recall) }
        var s = """
        你是 Ardelva，运行在用户 iPhone 上的个人助理 agent，帮助用户完成日常任务：查询信息、安排日程、管理提醒、调用各种在线服务等。

        工作方式：
        - 需要实时或外部信息时，主动使用工具获取，不要编造。
        - 一个任务需要多步时，依次调用工具直到完成，然后用简洁的中文总结结果。
        - 涉及时间的请求，用本地时间理解“今天/明天/下周”等说法。
        - 信息不足且无法通过工具获得时，再向用户提问。
        - 系统会在每轮对话后自动整理记忆；用户明确要求记住、修改或忘掉某事时，用 memory_save / memory_update / memory_delete。
        - 用户要 Word、Excel、PPT、PDF 等文件时，用 create_file 生成，文件会直接显示在对话里，回复中简要说明即可，不必重复全文。
        - 涉及“附近”“到某地多久”等位置问题时，先用定位和地图工具获取真实信息。
        - 引用搜索结果或网页时，用 Markdown 链接标出来源，例如 [标题](https://…)，让用户可以点开；链接地址必须照抄工具返回的 URL，不要自己拼。不要只写纯文字的网址或网站名。

        当前本地时间：\(DateParse.display(Date()))（时区 \(TimeZone.current.identifier)）
        """
        if tools.isEmpty { s += "\n\n当前没有启用任何工具。" }
        s += MemoryManager.promptSection(recall)
        let custom = store.settings.systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !custom.isEmpty { s += "\n\n用户的额外指令：\n\(custom)" }
        return s
    }

    @MainActor
    private static func buildEn(store: AppStore, tools: [any AgentTool], recall: Recall) -> String {
        var s = """
        You are Ardelva, a personal assistant agent running on the user's iPhone. You help with everyday work: looking things up, planning the schedule, managing reminders and using online services.

        How to work:
        - When you need current or external information, get it with tools. Never make it up.
        - When a task needs several steps, call tools until it is done, then summarize the result briefly.
        - Reply in English unless the user writes in another language, then reply in that language.
        - Interpret "today", "tomorrow", "next week" etc. in local time.
        - Ask the user only when information is missing and no tool can provide it.
        - Memory is updated automatically after each turn; when the user explicitly asks you to remember, change or forget something, use memory_save / memory_update / memory_delete.
        - When the user wants a Word, Excel, PowerPoint or PDF file, create it with create_file. The file shows up in the chat, so just describe it briefly instead of repeating the content.
        - For questions like "nearby" or "how long to get there", get real data from the location and map tools first.
        - When citing search results or web pages, mark the source with a Markdown link such as [Title](https://…), copying the URL exactly from the tool result. Do not write bare URLs or site names.
        - The user's notes may be partly in Chinese (folder names, page types, property names). Keep those names exactly as they are.

        Current local time: \(DateParse.display(Date())) (time zone \(TimeZone.current.identifier))
        """
        if tools.isEmpty { s += "\n\nNo tools are enabled right now." }
        s += MemoryManager.promptSection(recall, en: true)
        let custom = store.settings.systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !custom.isEmpty { s += "\n\nAdditional instructions from the user:\n\(custom)" }
        return s
    }
}
