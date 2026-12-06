import Foundation
import AVFoundation
import Observation

/// 朗读：把文字（可以是边生成边到达的流式文字）切成句子，排队逐句朗读。
/// - Apple 系统朗读：AVSpeechSynthesizer
/// - OpenAI 兼容 /audio/speech：逐句请求 mp3，播放当前句时提前加载下一句，用 AVAudioPlayer 播放
/// 朗读前去掉 Markdown 标记、代码块和网址。
///
/// 读哪个对话的回复：
/// - 语音对话模式：followConversationID 指定的对话（不受「自动朗读」开关影响）
/// - 否则：开启「自动朗读回复」时，读当前正在显示的对话
@MainActor
@Observable
final class TTSPlayer {
    @ObservationIgnored weak var store: AppStore?

    /// 正在朗读的句子
    private(set) var currentSentence = ""
    /// 正在朗读或加载某一句
    private(set) var playing = false
    /// 还没读的句子数
    private(set) var queuedCount = 0
    var lastError: String?

    /// 语音对话模式：只读这个对话的回复
    var followConversationID: UUID?
    /// 是否由朗读器自己管理音频会话。语音对话模式下由它自己设置 playAndRecord，这里不要动
    @ObservationIgnored var managesSession = true

    /// 有内容在读或者在排队
    var isSpeaking: Bool { playing || queuedCount > 0 }

    /// 最近读过的几句（语音对话用来过滤麦克风收到的回声）
    private(set) var recentSpoken: [String] = []

    private struct Item {
        let text: String
        let cfg: ServiceConfig
        let key: String
        var audio: Task<Data, Error>?
    }

    @ObservationIgnored private var queue: [Item] = [] {
        didSet { queuedCount = queue.count }
    }
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private let synth = AVSpeechSynthesizer()
    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private let delegate = TTSDelegate()
    @ObservationIgnored private var currentUtteranceID: ObjectIdentifier?
    @ObservationIgnored private var currentPlayerID: ObjectIdentifier?
    @ObservationIgnored private var sessionActive = false

    // 流式朗读
    @ObservationIgnored private var streamID: UUID?
    @ObservationIgnored private var streamReceived = ""
    @ObservationIgnored private var splitter = SentenceSplitter()
    /// 被 stop() 打断的回复：后面到达的文字不再读
    @ObservationIgnored private var suppressedID: UUID?
    /// 已经读完（或开始读）整条的消息，避免重复朗读
    @ObservationIgnored private var finishedIDs: Set<UUID> = []

    init() {
        synth.delegate = delegate
        delegate.onSpeechDone = { [weak self] id in
            let target = self
            Task { @MainActor in target?.speechDone(id) }
        }
        delegate.onPlayerDone = { [weak self] id in
            let target = self
            Task { @MainActor in target?.playerDone(id) }
        }
    }

    // MARK: 对外接口

    /// 朗读一段完整文字（打断正在读的内容）
    func speak(_ text: String, config: ServiceConfig? = nil, key: String? = nil) {
        stop()
        var s = SentenceSplitter()
        let sentences = s.feed(text) + s.flush()
        enqueue(sentences, config: config, key: key)
    }

    /// 停止朗读，清空队列；正在流式到达的那条回复后面的内容也不再读
    func stop() {
        generation += 1
        for item in queue { item.audio?.cancel() }
        queue = []
        currentUtteranceID = nil
        currentPlayerID = nil
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
        player?.stop()
        player = nil
        playing = false
        currentSentence = ""
        if let id = streamID { suppressedID = id }
        streamID = nil
        streamReceived = ""
        splitter = SentenceSplitter()
        deactivateSession()
    }

    /// 测试按钮：OpenAI 兼容服务先请求一次确认能用，再播放
    func test(_ text: String, config: ServiceConfig, key: String) async throws -> String {
        stop()
        if config.kind == .openaiTTS {
            let t0 = Date()
            let data = try await TTSClient.fetch(text, cfg: config, key: key)
            let ms = Int(Date().timeIntervalSince(t0) * 1000)
            var item = Item(text: text, cfg: config, key: key, audio: nil)
            item.audio = Task<Data, Error> { data }
            queue.append(item)
            playNext()
            return String(localized: "成功：\(data.count / 1024) KB 音频，用时 \(ms) 毫秒，正在播放")
        }
        speak(text, config: config, key: key)
        return String(localized: "正在朗读")
    }

    // MARK: 回复（由 AgentRunner / CloudSession 调用）

    private func shouldRead(_ convID: UUID) -> Bool {
        if let f = followConversationID { return f == convID }
        guard let store else { return false }
        return store.settings.autoReadReplies && store.visibleConversationID == convID
    }

    /// 流式文字到达
    func replyDelta(convID: UUID, messageID: UUID, text: String) {
        guard !text.isEmpty, shouldRead(convID) else { return }
        guard messageID != suppressedID, !finishedIDs.contains(messageID) else { return }
        if streamID != messageID {
            // 上一条还没收尾：把剩下的读完
            if streamID != nil { enqueue(splitter.flush()) }
            streamID = messageID
            streamReceived = ""
            splitter = SentenceSplitter()
        }
        streamReceived += text
        enqueue(splitter.feed(text))
    }

    /// 一条助理消息完成（本地：模型返回；云端：收到整条 message 事件）
    func replyFinished(convID: UUID, messageID: UUID, fullText: String, createdAt: Date) {
        guard !fullText.isEmpty, shouldRead(convID) else { return }
        guard messageID != suppressedID, !finishedIDs.contains(messageID) else { return }
        if streamID == messageID {
            if fullText.hasPrefix(streamReceived) && fullText.count > streamReceived.count {
                enqueue(splitter.feed(String(fullText.dropFirst(streamReceived.count))))
            }
            enqueue(splitter.flush())
            streamID = nil
            streamReceived = ""
            splitter = SentenceSplitter()
        } else {
            // 没有流式输出（服务商关闭了流式，或者断线错过了增量）：只读刚生成的
            guard Date().timeIntervalSince(createdAt) < 120 else { return }
            if streamID != nil { enqueue(splitter.flush()) }
            streamID = nil
            var s = SentenceSplitter()
            enqueue(s.feed(fullText) + s.flush())
        }
        rememberFinished(messageID)
    }

    /// 任务结束：把还没读的半句读完
    func runEnded(convID: UUID) {
        guard streamID != nil, shouldRead(convID) else { return }
        enqueue(splitter.flush())
        if let id = streamID { rememberFinished(id) }
        streamID = nil
        streamReceived = ""
        splitter = SentenceSplitter()
    }

    private func rememberFinished(_ id: UUID) {
        if finishedIDs.count > 200 { finishedIDs.removeAll() }
        finishedIDs.insert(id)
    }

    // MARK: 队列

    private func resolvedConfig(_ override: ServiceConfig?) -> ServiceConfig {
        if let override { return override }
        if let s = store?.activeService(.tts) { return s }
        return ServiceConfig(name: String(localized: "Apple 系统朗读"), kind: .appleTTS)
    }

    private func enqueue(_ sentences: [String], config: ServiceConfig? = nil, key: String? = nil) {
        guard !sentences.isEmpty else { return }
        let cfg = resolvedConfig(config)
        let k = key ?? (cfg.kind.acceptsKey ? (Keychain.get(cfg.keychainKey) ?? "") : "")
        for s in sentences {
            queue.append(Item(text: s, cfg: cfg, key: k, audio: nil))
        }
        prefetchNext()
        playNext()
    }

    /// OpenAI 兼容朗读：提前请求队首（下一句）的音频
    private func prefetchNext() {
        guard !queue.isEmpty, queue[0].cfg.kind == .openaiTTS, queue[0].audio == nil else { return }
        queue[0].audio = fetchTask(queue[0])
    }

    private func fetchTask(_ item: Item) -> Task<Data, Error> {
        let text = item.text, cfg = item.cfg, key = item.key
        return Task { try await TTSClient.fetch(text, cfg: cfg, key: key) }
    }

    private func playNext() {
        guard !playing else { return }
        guard !queue.isEmpty else {
            currentSentence = ""
            deactivateSession()
            return
        }
        var item = queue.removeFirst()
        playing = true
        currentSentence = item.text
        recentSpoken.append(item.text)
        if recentSpoken.count > 4 { recentSpoken.removeFirst(recentSpoken.count - 4) }
        activateSession()

        if item.cfg.kind == .openaiTTS {
            if item.audio == nil { item.audio = fetchTask(item) }
            prefetchNext()
            guard let task = item.audio else { advance(); return }
            let gen = generation
            let fallback = item
            Task { [weak self] in
                let result: Result<Data, Error>
                do { result = .success(try await task.value) } catch { result = .failure(error) }
                guard let self, gen == self.generation else { return }
                self.playFetched(result, fallback: fallback)
            }
        } else {
            speakApple(item.text, cfg: item.cfg)
        }
    }

    private func playFetched(_ result: Result<Data, Error>, fallback: Item) {
        switch result {
        case .success(let data):
            do {
                let p = try AVAudioPlayer(data: data)
                p.delegate = delegate
                player = p
                currentPlayerID = ObjectIdentifier(p)
                p.prepareToPlay()
                if !p.play() {
                    lastError = String(localized: "无法播放朗读音频")
                    advance()
                }
            } catch {
                lastError = String(localized: "无法播放朗读音频：\(error.localizedDescription)")
                speakApple(fallback.text, cfg: fallback.cfg)
            }
        case .failure(let error):
            if error is CancellationError { advance(); return }
            // 网络或密钥问题：这一句改用系统声音读，不让对话卡住
            lastError = String(localized: "「\(fallback.cfg.name)」朗读失败，已改用系统声音：\(error.localizedDescription)")
            speakApple(fallback.text, cfg: fallback.cfg)
        }
    }

    private func speakApple(_ text: String, cfg: ServiceConfig) {
        let u = AVSpeechUtterance(string: text)
        let lang: String
        if cfg.kind == .appleTTS && !cfg.language.isEmpty {
            lang = cfg.language
        } else {
            lang = Self.containsCJK(text) ? "zh-CN" : "en-US"
        }
        if cfg.kind == .appleTTS, !cfg.model.isEmpty, let v = AVSpeechSynthesisVoice(identifier: cfg.model) {
            u.voice = v
        } else {
            u.voice = AVSpeechSynthesisVoice(language: lang)
        }
        u.rate = AVSpeechUtteranceDefaultSpeechRate
        currentUtteranceID = ObjectIdentifier(u)
        synth.speak(u)
    }

    private func advance() {
        playing = false
        currentUtteranceID = nil
        currentPlayerID = nil
        player = nil
        playNext()
    }

    private func speechDone(_ id: ObjectIdentifier) {
        guard id == currentUtteranceID else { return }
        advance()
    }

    private func playerDone(_ id: ObjectIdentifier) {
        guard id == currentPlayerID else { return }
        advance()
    }

    static func containsCJK(_ s: String) -> Bool {
        s.unicodeScalars.contains { (0x4E00...0x9FFF).contains($0.value) || (0x3400...0x4DBF).contains($0.value) }
    }

    // MARK: 音频会话

    private func activateSession() {
        guard managesSession, !sessionActive else { return }
        let s = AVAudioSession.sharedInstance()
        // 正在录音（语音输入）时不改音频会话，直接用当前的
        if s.category == .playAndRecord || s.category == .record { return }
        do {
            try s.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
            try s.setActive(true)
            sessionActive = true
        } catch {
            lastError = String(localized: "无法开始朗读：\(error.localizedDescription)")
        }
    }

    private func deactivateSession() {
        guard sessionActive else { return }
        sessionActive = false
        guard managesSession else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

/// AVSpeechSynthesizer / AVAudioPlayer 的回调（在任意线程），转回主线程处理
private final class TTSDelegate: NSObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
    var onSpeechDone: ((ObjectIdentifier) -> Void)?
    var onPlayerDone: ((ObjectIdentifier) -> Void)?

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        onSpeechDone?(ObjectIdentifier(utterance))
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        onSpeechDone?(ObjectIdentifier(utterance))
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        onPlayerDone?(ObjectIdentifier(player))
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        onPlayerDone?(ObjectIdentifier(player))
    }
}

// MARK: - OpenAI 兼容 /audio/speech

enum TTSClient {
    static func fetch(_ text: String, cfg: ServiceConfig, key: String) async throws -> Data {
        // 云端模式：交给服务器（用服务器上的 Key）
        if let server = ServerAssist.current() { return try await server.speak(text, serviceID: cfg.id) }
        var base = cfg.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        while base.hasSuffix("/") { base.removeLast() }
        let suffix = "/audio/speech"
        if base.hasSuffix(suffix) { base.removeLast(suffix.count) }
        guard let url = URL(string: base + suffix), url.scheme?.hasPrefix("http") == true else {
            throw ToolError.message(String(localized: "Base URL 无效：\(cfg.baseURL)"))
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 60
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !key.isEmpty { req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        for (k, v) in HTTPUtil.parseHeaderLines(cfg.extraHeaders) { req.setValue(v, forHTTPHeaderField: k) }
        let voice = (cfg.voice ?? "").trimmingCharacters(in: .whitespaces)
        let body: [String: Any] = [
            "model": cfg.model.isEmpty ? "gpt-4o-mini-tts" : cfg.model,
            "input": text,
            "voice": voice.isEmpty ? "alloy" : voice,
            "response_format": "mp3",
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            let msg = String(data: data.prefix(300), encoding: .utf8) ?? ""
            throw ToolError.message("HTTP \(code)：\(msg)")
        }
        guard !data.isEmpty else { throw ToolError.message(String(localized: "服务返回了空的音频")) }
        return data
    }
}

// MARK: - 分句与清理

/// 把流式到达的文字切成适合朗读的句子：
/// - 中文 。！？；… 和换行随时断句；英文 . ! ? 后面跟空白才断（避免小数、网址）
/// - 很长没有句号时，在逗号等处断开，尽早开始朗读
/// - 跳过 ``` 代码块
struct SentenceSplitter {
    private var buffer = ""
    private var inCode = false

    private static let hardStops: Set<Character> = ["。", "！", "？", "；", "…", "\n"]
    private static let softStops: Set<Character> = [".", "!", "?"]
    private static let clauseStops: Set<Character> = ["，", ",", "、", "：", ":", ";"]
    private static let closers: Set<Character> = ["”", "」", "』", "）", ")", "\"", "'", "’", "】"]
    private static let maxClause = 60

    mutating func feed(_ text: String) -> [String] {
        buffer += text
        return drain(final: false)
    }

    mutating func flush() -> [String] {
        let out = drain(final: true)
        var rest: [String] = []
        if !inCode, let s = SpeechText.clean(buffer) { rest.append(s) }
        buffer = ""
        inCode = false
        return out + rest
    }

    private mutating func drain(final: Bool) -> [String] {
        var out: [String] = []
        while !buffer.isEmpty {
            if inCode {
                if let r = buffer.range(of: "```") {
                    buffer = String(buffer[r.upperBound...])
                    // 跳过代码块结尾那一行剩下的部分（语言标记等不会出现在结尾，这里只去掉换行）
                    inCode = false
                    continue
                }
                // 留下最后两个字符，可能是半个 ```
                if buffer.count > 2 { buffer = String(buffer.suffix(2)) }
                break
            }
            let fence = buffer.range(of: "```")
            let stop = sentenceEnd(final: final)
            if let fence, stop == nil || fence.lowerBound < stop! {
                let before = String(buffer[..<fence.lowerBound])
                if let s = SpeechText.clean(before) { out.append(s) }
                buffer = String(buffer[fence.upperBound...])
                inCode = true
                out.append(String(localized: "（代码略）"))
                continue
            }
            if let stop {
                let sentence = String(buffer[..<stop])
                buffer = String(buffer[stop...])
                if let s = SpeechText.clean(sentence) { out.append(s) }
                continue
            }
            // 没有句号：太长时在逗号处断开
            if buffer.count > Self.maxClause, let cut = clauseEnd() {
                let sentence = String(buffer[..<cut])
                buffer = String(buffer[cut...])
                if let s = SpeechText.clean(sentence) { out.append(s) }
                continue
            }
            break
        }
        return out
    }

    /// 第一个句末的位置（句末标点和紧跟的引号、括号之后）
    private func sentenceEnd(final: Bool) -> String.Index? {
        var i = buffer.startIndex
        while i < buffer.endIndex {
            let c = buffer[i]
            let next = buffer.index(after: i)
            var isStop = Self.hardStops.contains(c)
            if !isStop && Self.softStops.contains(c) {
                if next < buffer.endIndex {
                    isStop = buffer[next].isWhitespace || Self.closers.contains(buffer[next])
                } else {
                    isStop = final
                }
            }
            if isStop {
                var end = next
                while end < buffer.endIndex && (Self.closers.contains(buffer[end])
                                                || Self.hardStops.contains(buffer[end]) && buffer[end] != "\n") {
                    end = buffer.index(after: end)
                }
                return end
            }
            i = next
        }
        return nil
    }

    /// 最后一个从句分隔符之后的位置（至少 20 个字之后）
    private func clauseEnd() -> String.Index? {
        var best: String.Index?
        var count = 0
        var i = buffer.startIndex
        while i < buffer.endIndex {
            count += 1
            let next = buffer.index(after: i)
            if count >= 20 && Self.clauseStops.contains(buffer[i]) { best = next }
            i = next
        }
        if best == nil && buffer.count > Self.maxClause * 2 {
            // 一直没有标点（例如很长的英文），在空格处断开
            if let sp = buffer.lastIndex(of: " ") { best = buffer.index(after: sp) }
        }
        return best
    }
}

enum SpeechText {
    /// 去掉 Markdown 标记、网址等不适合读出来的内容；没有可读内容时返回 nil
    static func clean(_ raw: String) -> String? {
        var s = raw
        // 图片 ![alt](url) → alt；链接 [text](url) → text
        s = s.replacingOccurrences(of: #"!\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        // 网址
        s = s.replacingOccurrences(of: #"https?://[^\s)）\]】>，。]+"#, with: "", options: .regularExpression)
        // 行内代码 `x` → x
        s = s.replacingOccurrences(of: "`", with: "")
        // 行首的标题、引用、列表符号
        s = s.replacingOccurrences(of: #"(?m)^\s*(#{1,6}|>+|[-*+•]|\d+[.)])\s+"#, with: "", options: .regularExpression)
        // 分隔线、表格分隔行
        s = s.replacingOccurrences(of: #"(?m)^\s*[-|:=*_ ]{3,}\s*$"#, with: "", options: .regularExpression)
        // 粗体、斜体、删除线
        s = s.replacingOccurrences(of: #"(\*\*|__|~~|\*)"#, with: "", options: .regularExpression)
        // 表格竖线
        s = s.replacingOccurrences(of: "|", with: "，")
        // HTML 标签
        s = s.replacingOccurrences(of: #"<[^>]{1,40}>"#, with: "", options: .regularExpression)
        s = s.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        s = s.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "，,")))
        // 只剩标点
        guard s.unicodeScalars.contains(where: { CharacterSet.alphanumerics.contains($0) }) else { return nil }
        return s
    }

    /// 比较用：去掉标点和空白，转小写
    static func normalized(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        for u in s.lowercased().unicodeScalars where CharacterSet.alphanumerics.contains(u) { out.append(u) }
        return String(out)
    }
}
