import Foundation

// 云端实时与整段语音识别的纯逻辑层（只依赖 Foundation，可在 Linux CI 通过 swift test 直接验证）：
// - 16 kHz 单声道 PCM16 的 WAV 封装与均方根计算
// - 300 ms 起音预留缓冲（避免首个音节被 VAD 门限吃掉）
// - /api/speech/stream WebSocket 协议消息编解码与分句状态机
// - 语音对话自适应语义端点检测（EOU）与抗同音误差 Bigram 回声过滤

// MARK: - PCM / WAV 编码

enum SpeechWavEncoder {
    static let defaultSampleRate = 16000

    /// 把 16 kHz 单声道小端 PCM16 封装成标准 44 字节 RIFF/WAVE 数据
    static func encodePCM16(_ pcm: Data, sampleRate: Int = defaultSampleRate, channels: Int = 1) -> Data {
        let ch = max(1, channels)
        let rate = max(1, sampleRate)
        let byteRate = rate * ch * 2
        let blockAlign = ch * 2
        let dataSize = pcm.count
        let riffSize = 36 + dataSize

        var out = Data(capacity: 44 + dataSize)
        out.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // "RIFF"
        appendLE32(&out, UInt32(truncatingIfNeeded: riffSize))
        out.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // "WAVE"
        out.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // "fmt "
        appendLE32(&out, 16)                              // PCM chunk size
        appendLE16(&out, 1)                               // audio format = PCM
        appendLE16(&out, UInt16(truncatingIfNeeded: ch))
        appendLE32(&out, UInt32(truncatingIfNeeded: rate))
        appendLE32(&out, UInt32(truncatingIfNeeded: byteRate))
        appendLE16(&out, UInt16(truncatingIfNeeded: blockAlign))
        appendLE16(&out, 16)                              // bits per sample
        out.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // "data"
        appendLE32(&out, UInt32(truncatingIfNeeded: dataSize))
        out.append(pcm)
        return out
    }

    /// 归一化浮点 [-1, 1] 帧 → 小端 PCM16 字节
    static func pcm16Data(from floats: [Float]) -> Data {
        guard !floats.isEmpty else { return Data() }
        var out = Data(count: floats.count * 2)
        out.withUnsafeMutableBytes { raw in
            let dst = raw.bindMemory(to: Int16.self)
            for i in floats.indices {
                let clamped = max(-1.0 as Float, min(1.0 as Float, floats[i]))
                dst[i] = Int16(clamped * 32767.0).littleEndian
            }
        }
        return out
    }

    /// 小端 PCM16 字节的均方根（0～32768，直接喂给 SpeechCutter.push）
    static func pcm16RMS(_ pcm: Data) -> Double {
        let count = pcm.count / 2
        guard count > 0 else { return 0 }
        var sum = 0.0
        pcm.withUnsafeBytes { raw in
            let ptr = raw.bindMemory(to: UInt8.self)
            for i in 0..<count {
                let lo = UInt16(ptr[i * 2])
                let hi = UInt16(ptr[i * 2 + 1])
                let sample = Int16(bitPattern: lo | (hi << 8))
                let v = Double(sample)
                sum += v * v
            }
        }
        return (sum / Double(count)).squareRoot()
    }

    /// 解析标准 RIFF/WAVE（支持 fmt 前后的扩展块）提取 16-bit PCM 数据，供 iOS 17–18 内置网页 WAV→M4A 压缩使用
    static func extractPCM16(fromWav wav: Data) -> (pcm: Data, sampleRate: Int, channels: Int)? {
        guard wav.count >= 44 else { return nil }
        let bytes = [UInt8](wav)
        guard bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46, // "RIFF"
              bytes[8] == 0x57, bytes[9] == 0x41, bytes[10] == 0x56, bytes[11] == 0x45 // "WAVE"
        else { return nil }

        func u16(_ offset: Int) -> UInt16 {
            UInt16(bytes[offset]) | (UInt16(bytes[offset + 1]) << 8)
        }
        func u32(_ offset: Int) -> UInt32 {
            UInt32(bytes[offset])
                | (UInt32(bytes[offset + 1]) << 8)
                | (UInt32(bytes[offset + 2]) << 16)
                | (UInt32(bytes[offset + 3]) << 24)
        }

        var audioFormat: UInt16 = 0
        var channels = 0
        var sampleRate = 0
        var bitsPerSample: UInt16 = 0
        var offset = 12
        while offset + 8 <= bytes.count {
            let chunkSize = Int(u32(offset + 4))
            let payloadStart = offset + 8
            guard chunkSize >= 0, payloadStart + chunkSize <= bytes.count else { return nil }

            let isFmt = bytes[offset] == 0x66 && bytes[offset + 1] == 0x6D
                && bytes[offset + 2] == 0x74 && bytes[offset + 3] == 0x20 // "fmt "
            let isData = bytes[offset] == 0x64 && bytes[offset + 1] == 0x61
                && bytes[offset + 2] == 0x74 && bytes[offset + 3] == 0x61 // "data"

            if isFmt, chunkSize >= 16 {
                audioFormat = u16(payloadStart)
                channels = Int(u16(payloadStart + 2))
                sampleRate = Int(u32(payloadStart + 4))
                bitsPerSample = u16(payloadStart + 14)
            } else if isData {
                guard audioFormat == 1, bitsPerSample == 16, channels >= 1, sampleRate > 0, chunkSize > 0 else {
                    return nil
                }
                let startIdx = wav.index(wav.startIndex, offsetBy: payloadStart)
                let endIdx = wav.index(startIdx, offsetBy: chunkSize)
                return (Data(wav[startIdx..<endIdx]), sampleRate, channels)
            }
            // RIFF 块长度若为奇数，块尾有 1 字节对齐填充
            offset = payloadStart + chunkSize + (chunkSize & 1)
        }
        return nil
    }

    private static func appendLE16(_ data: inout Data, _ v: UInt16) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendLE32(_ data: inout Data, _ v: UInt32) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}

// MARK: - 起音预留缓冲（300 ms）

/// 静音期间保留最近约 300 ms 的 PCM16（16 kHz 单声道 = 9600 字节），开口瞬间连同起音一起送出。
struct SpeechPreRollBuffer: Equatable, Sendable {
    let maxBytes: Int
    private(set) var data = Data()

    init(maxBytes: Int = 16000 * 2 * 300 / 1000) {
        self.maxBytes = max(2, maxBytes - (maxBytes % 2))
    }

    mutating func append(_ chunk: Data) {
        guard !chunk.isEmpty else { return }
        data.append(chunk)
        if data.count > maxBytes {
            var drop = data.count - maxBytes
            if drop % 2 != 0 { drop += 1 }
            if drop < data.count {
                data = Data(data.dropFirst(drop))
            } else {
                data = Data()
            }
        }
    }

    mutating func drain() -> Data {
        let out = data
        data = Data()
        return out
    }

    mutating func clear() {
        data = Data()
    }
}

// MARK: - /api/speech/stream 协议

enum SpeechStreamClientMessage {
    static let hello = #"{"type":"hello","partial":true}"#
    static let commit = #"{"type":"commit"}"#
    static let end = #"{"type":"end"}"#
    static func opus(skip: Int) -> String {
        let clamped = max(0, min(320, skip))
        return #"{"type":"opus","skip":\#(clamped)}"#
    }
}

enum SpeechStreamServerEvent: Equatable, Sendable {
    case ready(chunkMs: Int?, mode: String?, opus: Bool = false)
    case partial(sentence: Int, text: String, stable: String?)
    case delta(text: String)
    case done(text: String)
    case unavailable(reason: String, transient: Bool, disabled: Bool)
    case error(message: String)

    static func parse(_ jsonText: String) -> SpeechStreamServerEvent? {
        guard let data = jsonText.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = obj["type"] as? String else { return nil }
        switch type {
        case "ready":
            let chunkMs = (obj["chunkMs"] as? Int) ?? (obj["chunkMs"] as? NSNumber)?.intValue
            let mode = obj["mode"] as? String
            let opus = obj["opus"] as? Bool ?? false
            return .ready(chunkMs: chunkMs, mode: mode, opus: opus)
        case "partial":
            let sentence = (obj["sentence"] as? Int) ?? (obj["sentence"] as? NSNumber)?.intValue ?? 0
            let text = obj["text"] as? String ?? ""
            let stable = obj["stable"] as? String
            return .partial(sentence: sentence, text: text, stable: stable)
        case "delta":
            let text = obj["text"] as? String ?? ""
            return .delta(text: text)
        case "done":
            let text = obj["text"] as? String ?? ""
            return .done(text: text)
        case "unavailable":
            let reason = obj["reason"] as? String ?? ""
            let transient = obj["transient"] as? Bool ?? false
            let disabled = obj["disabled"] as? Bool ?? false
            return .unavailable(reason: reason, transient: transient, disabled: disabled)
        case "error":
            let message = obj["message"] as? String ?? ""
            return .error(message: message)
        default:
            return nil
        }
    }
}

// MARK: - 文本拼接与跨段上文头

enum SpeechTextJoin {
    /// 英文/数字紧邻时补一个空格，中文直接拼接
    static func joiner(_ left: String, _ right: String) -> String {
        guard let a = left.last, let b = right.first else { return "" }
        let aWord = a.isASCII && (a.isLetter || a.isNumber)
        let bWord = b.isASCII && (b.isLetter || b.isNumber)
        return (aWord && bWord) ? " " : ""
    }

    static func join(_ left: String, _ right: String) -> String {
        if left.isEmpty { return right }
        if right.isEmpty { return left }
        return left + joiner(left, right) + right
    }

    /// 供 POST /speech/transcribe 的 x-speech-context 请求头使用（与 server/web/lib/api.ts 一致）
    static func encodedContextHeader(_ text: String, maxChars: Int = 120) -> String? {
        let stripped = text.unicodeScalars.map { scalar -> Character in
            (scalar.value < 0x20 || scalar.value == 0x7F) ? " " : Character(scalar)
        }
        let cleaned = String(stripped).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        let tail = cleaned.count > maxChars ? String(cleaned.suffix(maxChars)) : cleaned
        let trimmed = tail.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=?+#/%")
        return trimmed.addingPercentEncoding(withAllowedCharacters: allowed)
    }
}

// MARK: - 实时流分句状态机

/// 跟踪 /api/speech/stream 的多句 partial / delta / done 状态：
/// - 屏蔽乱序旧句子回退
/// - 换句时把上一句定稿并入 committed（字幕模式可按 maxCommittedChars 滚动保留尾段）
struct SpeechStreamTranscriptState: Equatable, Sendable {
    let maxCommittedChars: Int?
    private(set) var committed = ""
    private(set) var live = ""
    private(set) var currentSentence = 0

    init(maxCommittedChars: Int? = nil) {
        self.maxCommittedChars = maxCommittedChars
    }

    var fullText: String {
        SpeechTextJoin.join(committed, live)
    }

    var contextTail: String {
        let s = fullText.trimmingCharacters(in: .whitespacesAndNewlines)
        return s.count > 120 ? String(s.suffix(120)) : s
    }

    /// 收到服务端 partial {sentence, text}；若发生跨句晋升则返回刚定稿的上一句文字
    @discardableResult
    mutating func applyPartial(sentence: Int, text: String) -> String? {
        guard sentence >= currentSentence else { return nil }
        var promoted: String?
        if sentence > currentSentence {
            promoted = commitLiveInternal()
            currentSentence = sentence
        }
        live = text
        return promoted
    }

    /// 兼容旧服务端仅发 delta 的模式
    mutating func applyDelta(_ text: String) {
        guard !text.isEmpty else { return }
        live += text
    }

    /// 主动把当前灰字（或整段 HTTP 补转写的结果）定稿并推进句号
    @discardableResult
    mutating func commitSegment(_ overrideText: String? = nil, advanceSentence: Bool = true) -> String? {
        let piece = (overrideText ?? live).trimmingCharacters(in: .whitespacesAndNewlines)
        live = ""
        if advanceSentence { currentSentence += 1 }
        guard !piece.isEmpty else { return nil }
        appendCommitted(piece)
        return piece
    }

    /// 收到会话结束 done {text}：返回最终完整文字（不丢失已定稿片段）
    mutating func applyDone(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            live = ""
            if let limit = maxCommittedChars {
                committed = trimmed.count > limit ? String(trimmed.suffix(limit)) : trimmed
            } else {
                committed = trimmed
            }
            return trimmed
        }
        _ = commitLiveInternal()
        return committed.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    mutating func clearLive() {
        live = ""
    }

    /// 推进最小可接受句号并清空灰字，防止已提交句子的迟到 partial 再次冒出
    mutating func advanceSentence(to next: Int) {
        live = ""
        if next > currentSentence { currentSentence = next }
    }

    /// WebSocket 重连后服务端句号从 0 重新计数
    mutating func resetSentenceCounter() {
        live = ""
        currentSentence = 0
    }

    mutating func reset() {
        committed = ""
        live = ""
        currentSentence = 0
    }

    private mutating func commitLiveInternal() -> String? {
        let piece = live.trimmingCharacters(in: .whitespacesAndNewlines)
        live = ""
        guard !piece.isEmpty else { return nil }
        appendCommitted(piece)
        return piece
    }

    private mutating func appendCommitted(_ piece: String) {
        let merged = SpeechTextJoin.join(committed, piece)
        if let limit = maxCommittedChars, merged.count > limit {
            committed = String(merged.suffix(limit))
        } else {
            committed = merged
        }
    }
}

// MARK: - 语音对话回声过滤（抗同音误差 Bigram 重合度）

enum VoiceEchoFilter {
    /// 只保留字母、数字、汉字并转小写，供回声比对与有效字数统计
    static func normalize(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        for u in s.lowercased().unicodeScalars where CharacterSet.alphanumerics.contains(u) {
            out.append(u)
        }
        return String(out)
    }

    /// 计算 candidate 的字符 2-gram 在 reference 中的多重集召回率（0…1）
    static func bigramRecall(candidate: String, reference: String) -> Double {
        let cChars = Array(candidate)
        let rChars = Array(reference)
        guard cChars.count >= 2, rChars.count >= 2 else { return 0 }
        var refCounts: [String: Int] = [:]
        refCounts.reserveCapacity(rChars.count)
        for i in 0..<(rChars.count - 1) {
            let bg = String([rChars[i], rChars[i + 1]])
            refCounts[bg, default: 0] += 1
        }
        let total = cChars.count - 1
        var matched = 0
        for i in 0..<total {
            let bg = String([cChars[i], cChars[i + 1]])
            if let avail = refCounts[bg], avail > 0 {
                refCounts[bg] = avail - 1
                matched += 1
            }
        }
        return Double(matched) / Double(total)
    }

    /// 判断候选识别文字是不是 TTS 朗读的回声（兼容云端 ASR 1～2 字同音误差）
    static func isEcho(_ candidate: String, spoken: String) -> Bool {
        let n = normalize(candidate)
        guard !n.isEmpty else { return true }
        let s = normalize(spoken)
        guard !s.isEmpty else { return false }
        if s.contains(n) { return true }
        if n.count >= 4 && bigramRecall(candidate: n, reference: s) >= 0.65 { return true }
        return false
    }

    private static let leadingSeparatorPunctuation = CharacterSet.whitespacesAndNewlines
        .union(CharacterSet(charactersIn: "，,。！？!?;；：:、"))

    private static func dropLeadingSeparators(_ s: String) -> String {
        var idx = s.startIndex
        while idx < s.endIndex {
            let scalars = s[idx].unicodeScalars
            if scalars.allSatisfy({ leadingSeparatorPunctuation.contains($0) }) {
                idx = s.index(after: idx)
            } else {
                break
            }
        }
        return String(s[idx...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// 去掉开头残留的回声前缀（精确前缀优先，其次按有效字符数对齐剥离，保留句末正常标点）
    static func stripLeadingEcho(_ text: String, echoPrefix: String) -> String {
        guard !echoPrefix.isEmpty else { return text.trimmingCharacters(in: .whitespacesAndNewlines) }
        if text.hasPrefix(echoPrefix) {
            return dropLeadingSeparators(String(text.dropFirst(echoPrefix.count)))
        }
        let normEcho = normalize(echoPrefix)
        let normText = normalize(text)
        guard !normEcho.isEmpty, normText.hasPrefix(normEcho) else {
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        // 向前消耗 normEcho.count 个有效字符（跳过标点空白）
        var remaining = normEcho.count
        var idx = text.startIndex
        while idx < text.endIndex && remaining > 0 {
            let ch = text[idx]
            let isWord = ch.unicodeScalars.contains { CharacterSet.alphanumerics.contains($0) }
            if isWord { remaining -= 1 }
            idx = text.index(after: idx)
        }
        return dropLeadingSeparators(String(text[idx...]))
    }
}

// MARK: - 自适应语义端点检测（EOU）

enum VoiceEndpointing {
    private static let terminalPunctuation: Set<Character> = ["。", "？", "！", ".", "?", "!", "…"]
    private static let continuationPunctuation: Set<Character> = ["，", ",", "、", "：", ":", "；", ";", "—", "-"]
    private static let zhContinuationSuffixes = [
        "然后", "就是", "那个", "这个", "而且", "但是", "不过", "所以", "因为", "如果", "或者", "以及", "比如", "还有", "另外",
        "呃", "嗯", "啊",
    ]
    private static let enContinuationWords: Set<String> = [
        "and", "but", "so", "or", "because", "if", "then", "well", "um", "uh", "like", "that", "which",
    ]

    /// 根据当前已识别文本的语义完整性返回等待发送的静默时长（毫秒）：
    /// - 完整句末标点：快速交接（isFinal ? 200ms : 450ms）
    /// - 逗号 / 连词 / 思考停顿词结尾：耐心等待（1600ms），避免用户换气被打断
    /// - 其余短句/无标点：平衡等待（isFinal ? 500ms : 900ms）
    static func delayMs(for text: String, isFinal: Bool = false) -> Int {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let last = trimmed.last else { return 1200 }
        if terminalPunctuation.contains(last) {
            return isFinal ? 200 : 450
        }
        if continuationPunctuation.contains(last) {
            return 1600
        }
        for suffix in zhContinuationSuffixes where trimmed.hasSuffix(suffix) {
            return 1600
        }
        if last.isASCII && last.isLetter {
            let lastWord = trimmed.split(whereSeparator: { !$0.isLetter }).last.map { String($0).lowercased() } ?? ""
            if enContinuationWords.contains(lastWord) {
                return 1600
            }
        }
        return isFinal ? 500 : 900
    }
}

// MARK: - 听写整理保真守卫（防止模型篡改数字、日期或擅自续写/吞句）

enum SpeechRevisionGuard {
    private static let selfCorrectionKeywords = ["不对", "我是说", "更正", "改成", "说错了", "i mean", "sorry"]

    /// 提取文本中的数字与中文数词序列（如 3.5、2026-05-01、35%、二十二），供保真校验
    static func quantityTokens(in text: String) -> [String] {
        let lower = text.lowercased()
        let pattern = #"[+-]?\d+(?:[.,:/-]\d+)*%?|[零〇一二两三四五六七八九十百千万亿]+"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
        let ns = lower as NSString
        let matches = regex.matches(in: lower, range: NSRange(location: 0, length: ns.length))
        return matches.map { ns.substring(with: $0.range) }
    }

    /// 校验 /speech/tidy 整理稿是否忠实于原话；若发生数值篡改、明显吞句或擅自续写则退回原话
    static func faithfulRevision(raw: String, revised: String) -> String {
        let rawTrimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let revTrimmed = revised.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawTrimmed.isEmpty, !revTrimmed.isEmpty else { return rawTrimmed }

        let normRaw = VoiceEchoFilter.normalize(rawTrimmed)
        let normRev = VoiceEchoFilter.normalize(revTrimmed)
        guard !normRaw.isEmpty, !normRev.isEmpty else { return rawTrimmed }

        // 防止擅自大幅扩写/续写或吞掉大段内容
        if normRaw.count >= 12 {
            let minKeep = max(6, Int(Double(normRaw.count) * 0.65))
            let maxGrow = Int(Double(normRaw.count) * 1.35) + 6
            if normRev.count < minKeep || normRev.count > maxGrow {
                return rawTrimmed
            }
        }

        // 若没有明确改口词，不允许篡改阿拉伯数字或日期/百分比数值
        let lowerRaw = rawTrimmed.lowercased()
        let hasSelfCorrection = selfCorrectionKeywords.contains { lowerRaw.contains($0) }
        if !hasSelfCorrection {
            let rawNums = quantityTokens(in: rawTrimmed)
            let revNums = quantityTokens(in: revTrimmed)
            // 允许仅将中文数词转阿拉伯数字（数量一致且原稿不含阿拉伯数字被改写），
            // 但凡原稿出现阿拉伯数字（如 3.5、42、2026），整理稿中必须原样保留
            let rawArabic = rawNums.filter { $0.unicodeScalars.contains { $0.value >= 0x30 && $0.value <= 0x39 } }
            let revArabic = revNums.filter { $0.unicodeScalars.contains { $0.value >= 0x30 && $0.value <= 0x39 } }
            if !rawArabic.isEmpty && rawArabic != revArabic {
                return rawTrimmed
            }
            // 原稿只有中文数词时，如果整理稿把中文数词改成不同的中文数词（如 周二 -> 周三），拒绝
            if rawArabic.isEmpty && revArabic.isEmpty && rawNums != revNums {
                return rawTrimmed
            }
        }

        return revTrimmed
    }
}

// MARK: - 实时 Opus 分组打包器（与 server/src/opus.ts 及 server/web/lib/streamOpus.ts 字节级对齐）

/// 把 20 ms（320 样本）的 Opus 包按最多 5 包一组打成大端二进制帧：[u16 有效样本数, (u16 包长, Opus 包)...]
struct SpeechOpusPacketFramer: Equatable, Sendable {
    static let samplesPerPacket = 320
    static let maxPacketsPerFrame = 5

    let initialSkip: Int
    private(set) var inputSamples = 0
    private(set) var sentSamples = 0
    private var packets: [Data] = []

    init(initialSkip: Int = 104) {
        self.initialSkip = max(0, min(Self.samplesPerPacket, initialSkip))
    }

    /// 登记实际喂给编码器的有效样本数（不含尾部刷缓冲补零）
    mutating func addInputSamples(_ count: Int) {
        guard count > 0 else { return }
        inputSamples += count
    }

    /// 收入一个 20 ms Opus 包；凑满 5 包时立刻返回一个待发送帧
    mutating func appendPacket(_ packet: Data) -> Data? {
        guard !packet.isEmpty, packet.count <= 1275 else { return nil }
        packets.append(packet)
        if packets.count >= Self.maxPacketsPerFrame {
            return emit()
        }
        return nil
    }

    /// 刷出当前缓存的剩余包（句尾 commit / end 时调用）
    mutating func flush() -> Data? {
        emit()
    }

    /// 句尾重置（与服务端收到 commit 后调用 decoder.reset() 对齐）
    mutating func reset() {
        inputSamples = 0
        sentSamples = 0
        packets.removeAll(keepingCapacity: true)
    }

    private mutating func emit() -> Data? {
        guard !packets.isEmpty else { return nil }
        let batch = packets
        packets.removeAll(keepingCapacity: true)
        let remaining = inputSamples - sentSamples
        let decoded = batch.count * Self.samplesPerPacket - (sentSamples == 0 ? initialSkip : 0)
        let count = min(remaining, decoded)
        guard count > 0, count <= UInt16.max else { return nil }

        let totalBytes = 2 + batch.reduce(0) { $0 + 2 + $1.count }
        var out = Data(capacity: totalBytes)
        Self.appendBE16(&out, UInt16(count))
        for p in batch {
            Self.appendBE16(&out, UInt16(p.count))
            out.append(p)
        }
        sentSamples += count
        return out
    }

    private static func appendBE16(_ data: inout Data, _ v: UInt16) {
        var be = v.bigEndian
        withUnsafeBytes(of: &be) { data.append(contentsOf: $0) }
    }
}

// MARK: - 实时音量平滑器（0...1，用于静音检测视觉反馈）

/// 将 PCM16 均方根映射为平滑的 0...1 视觉电平（快起慢落、抑制底噪）
struct SpeechLevelMeter: Equatable, Sendable {
    private(set) var level: Double = 0

    mutating func update(pcm16: Data) -> Double {
        update(rms: SpeechWavEncoder.pcm16RMS(pcm16))
    }

    mutating func update(rms: Double) -> Double {
        // 底噪门限约 220（-43 dBFS），正常说话峰值约 4500（-17 dBFS）
        let normalized = max(0.0, min(1.0, (rms - 220.0) / 4200.0))
        // 快起（0.55）慢落（0.25）避免指针抖动
        let alpha = normalized > level ? 0.55 : 0.25
        level = level + (normalized - level) * alpha
        if level < 0.01 { level = 0 }
        return level
    }

    mutating func reset() {
        level = 0
    }
}


