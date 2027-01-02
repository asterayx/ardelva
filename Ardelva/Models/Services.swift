import Foundation

/// 除大模型外的外部服务。每类可以保存多个配置，并选一个作为当前使用的。
enum ServiceCategory: String, Codable, CaseIterable, Identifiable {
    case speech, search, extract, maps, embedding, rerank, tts
    var id: String { rawValue }
    var title: String {
        switch self {
        case .speech: return String(localized: "语音识别")
        case .search: return String(localized: "网页搜索")
        case .extract: return String(localized: "网页提取")
        case .maps: return String(localized: "地图与位置")
        case .embedding: return String(localized: "向量化")
        case .rerank: return String(localized: "重排")
        case .tts: return String(localized: "朗读")
        }
    }
    var icon: String {
        switch self {
        case .speech: return "mic"
        case .search: return "magnifyingglass"
        case .extract: return "doc.text.magnifyingglass"
        case .maps: return "map"
        case .embedding: return "point.3.connected.trianglepath.dotted"
        case .rerank: return "arrow.up.arrow.down"
        case .tts: return "speaker.wave.2"
        }
    }
}

enum ServiceKind: String, Codable, CaseIterable, Identifiable {
    // 语音识别
    case appleSpeech, openaiTranscription, deepgram
    // 网页搜索
    case parallelSearch, keenable, tavily, brave, serper, exa, searxng
    // 网页提取
    case parallelExtract, localExtract, jinaReader, firecrawl, tavilyExtract
    // 地图与位置
    case appleMaps, amap, googleMaps
    // 记忆检索
    case openaiEmbedding, rerankAPI
    // 朗读（文字转语音）
    case appleTTS, openaiTTS

    var id: String { rawValue }

    var category: ServiceCategory {
        switch self {
        case .appleSpeech, .openaiTranscription, .deepgram: return .speech
        case .parallelSearch, .keenable, .tavily, .brave, .serper, .exa, .searxng: return .search
        case .parallelExtract, .localExtract, .jinaReader, .firecrawl, .tavilyExtract: return .extract
        case .appleMaps, .amap, .googleMaps: return .maps
        case .openaiEmbedding: return .embedding
        case .rerankAPI: return .rerank
        case .appleTTS, .openaiTTS: return .tts
        }
    }

    var label: String {
        switch self {
        case .appleSpeech: return String(localized: "Apple 系统识别（免费）")
        case .openaiTranscription: return String(localized: "OpenAI 兼容转写接口")
        case .deepgram: return "Deepgram"
        case .keenable: return "Keenable"
        case .tavily: return "Tavily"
        case .brave: return "Brave Search"
        case .serper: return String(localized: "Serper（Google 结果）")
        case .exa: return "Exa"
        case .searxng: return String(localized: "SearXNG（自建）")
        case .localExtract: return String(localized: "本机提取（免费）")
        case .parallelSearch: return "Parallel.ai Search"
        case .parallelExtract: return "Parallel.ai Extract"
        case .jinaReader: return "Jina Reader"
        case .firecrawl: return "Firecrawl"
        case .tavilyExtract: return "Tavily Extract"
        case .appleMaps: return String(localized: "Apple 地图（免费）")
        case .amap: return String(localized: "高德地图 Web 服务")
        case .googleMaps: return "Google Maps Platform"
        case .openaiEmbedding: return String(localized: "OpenAI 兼容 /embeddings")
        case .rerankAPI: return String(localized: "/rerank 接口（vLLM、TEI、Jina 格式）")
        case .appleTTS: return String(localized: "Apple 系统朗读（免费）")
        case .openaiTTS: return String(localized: "OpenAI 兼容 /audio/speech")
        }
    }

    /// 免费服务不需要密钥；SearXNG、Jina、Keenable、Parallel 的密钥可选
    var needsKey: Bool {
        // 自建的 OpenAI 兼容服务（转写、向量、重排）可以不要 Key；留空时借用同一主机上的模型服务商的 Key
        ![.appleSpeech, .openaiTranscription, .searxng, .parallelSearch, .keenable, .parallelExtract, .localExtract, .jinaReader, .appleMaps, .openaiEmbedding, .rerankAPI, .appleTTS].contains(self)
    }
    var acceptsKey: Bool { ![.appleSpeech, .localExtract, .appleMaps, .appleTTS].contains(self) }
    var usesBaseURL: Bool {
        [.openaiTranscription, .searxng, .jinaReader, .firecrawl, .openaiEmbedding, .rerankAPI, .openaiTTS].contains(self)
    }
    /// Apple 朗读的 model 存声音标识符，用单独的选择器编辑，不显示「模型」输入框
    var usesModel: Bool { [.openaiTranscription, .deepgram, .openaiEmbedding, .rerankAPI, .openaiTTS].contains(self) }
    var usesLanguage: Bool { category == .speech || self == .appleTTS }
    /// OpenAI 兼容朗读：voice 参数
    var usesVoice: Bool { self == .openaiTTS }

    var hint: String {
        switch self {
        case .appleSpeech: return String(localized: "实时显示识别结果，无需 API Key。语言填地区代码，如 zh-CN、en-US，留空跟随系统。")
        case .openaiTranscription: return String(localized: "兼容 POST {Base URL}/audio/transcriptions 的服务：OpenAI、Groq、硅基流动、自建 Whisper 等。录完后上传识别。语言填 zh、en 等，留空自动识别。API Key 留空时，自动使用同一地址的模型服务商的 Key。")
        case .deepgram: return String(localized: "录完后上传识别。语言填 zh、en 等，留空自动检测。")
        case .keenable: return String(localized: "专为 AI 代理设计的独立索引网页搜索，会返回正文片段。密钥可选。")
        case .tavily: return String(localized: "专为 AI 设计的搜索，会附带答案摘要。")
        case .brave: return String(localized: "独立索引的搜索引擎，有免费额度。")
        case .serper: return String(localized: "返回 Google 搜索结果。")
        case .exa: return String(localized: "语义搜索，会返回网页正文片段。")
        case .searxng: return String(localized: "自建的元搜索引擎，需要在 settings.yml 中开启 json 格式。密钥可选（作为 Bearer 发送）。")
        case .localExtract: return String(localized: "在手机上直接下载网页并去掉标签。不需要密钥，但读不了需要 JavaScript 渲染的页面。")
        case .parallelSearch: return String(localized: "通过 Parallel.ai 搜索网页。密钥可选。")
        case .parallelExtract: return String(localized: "通过 Parallel.ai 读取网页全文。密钥可选。")
        case .jinaReader: return String(localized: "把网页转成干净的 Markdown，能处理 JavaScript 页面和 PDF。")
        case .firecrawl: return String(localized: "抓取并渲染网页，输出 Markdown。Base URL 可改成自建实例。")
        case .tavilyExtract: return String(localized: "Tavily 的正文提取接口，可以和 Tavily 搜索共用同一个 API Key。")
        case .appleMaps: return String(localized: "用 Apple 地图搜索地点和地址，不需要密钥。国内数据由高德提供。")
        case .amap: return String(localized: "使用高德开放平台的「Web 服务」类型 Key。国内地点更全，坐标为 GCJ-02。")
        case .googleMaps: return String(localized: "需要开通 Places API (New) 和 Geocoding API。适合国外地点。")
        case .openaiEmbedding: return String(localized: "用于记忆和知识库的语义检索。Base URL 写到 /v1。API Key 留空时，自动使用同一地址的模型服务商的 Key。更换模型或维度后需要重建索引。")
        case .rerankAPI: return String(localized: "对检索结果精排，决定最终放进对话的记忆。Qwen3-Reranker 在 vLLM 上通常需要套用官方指令模板；用「测试」看相关和无关内容的分数是否拉得开。")
        case .appleTTS: return String(localized: "用 iOS 自带的声音朗读，不联网、无需 API Key。语言填 zh-CN、en-US 等，留空时按内容自动选择；可以在下面选一个具体的声音（在 系统设置 > 辅助功能 > 朗读内容 > 声音 中可下载更自然的「增强」声音）。")
        case .openaiTTS: return String(localized: "兼容 POST {Base URL}/audio/speech 的服务（OpenAI 等），返回 mp3。逐句请求并提前加载下一句。「声音」填 alloy、nova、shimmer 等。")
        }
    }
}

struct ServiceConfig: Codable, Identifiable, Hashable {
    var id = UUID()
    var name: String
    var kind: ServiceKind
    var baseURL: String = ""
    var model: String = ""
    /// 语音识别的语言；留空为自动
    var language: String = ""
    /// 每行 "Header: value"
    var extraHeaders: String = ""
    /// 向量化：在本地截断到多少维（Qwen3-Embedding 支持 MRL 截断）；nil 或 0 为不截断
    var dimensions: Int?
    /// 向量化 / 重排：是否套用 Qwen3 的检索指令模板
    var qwenTemplate: Bool?
    /// 朗读（OpenAI 兼容）：声音名称，例如 alloy
    var voice: String?
    /// 语音识别（OpenAI 兼容转写）：听写时用不用实时接口出灰字；false 是关掉（灰字改用整段识别回显），nil 是开
    var realtime: Bool?
    /// 实时接口多少秒出一段灰字（2–5）；nil 用服务器的默认（2 秒）
    var realtimeChunkSec: Int?
    var credentialOwner: String?

    var keychainKey: String { "service.\(id.uuidString)" }

    static func presets(for category: ServiceCategory) -> [ServiceConfig] {
        switch category {
        case .speech:
            return [
                // 默认：和默认模型服务商同一台服务器
                ServiceConfig(name: "Qwen3-ASR", kind: .openaiTranscription,
                              baseURL: CloudAccount.modelGateway, model: "Qwen3-ASR-1.7B"),
                ServiceConfig(name: String(localized: "Apple 系统识别"), kind: .appleSpeech),
                ServiceConfig(name: String(localized: "OpenAI 转写"), kind: .openaiTranscription,
                              baseURL: "https://api.openai.com/v1", model: "whisper-1"),
                ServiceConfig(name: "Groq Whisper", kind: .openaiTranscription,
                              baseURL: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo"),
                ServiceConfig(name: String(localized: "硅基流动 SenseVoice"), kind: .openaiTranscription,
                              baseURL: "https://api.siliconflow.cn/v1", model: "FunAudioLLM/SenseVoiceSmall"),
                ServiceConfig(name: "Deepgram", kind: .deepgram, model: "nova-3"),
            ]
        case .search:
            return [
                ServiceConfig(name: "Parallel.ai Search", kind: .parallelSearch),
                ServiceConfig(name: "Keenable", kind: .keenable),
                ServiceConfig(name: "Tavily", kind: .tavily),
                ServiceConfig(name: "Brave Search", kind: .brave),
                ServiceConfig(name: "Serper", kind: .serper),
                ServiceConfig(name: "Exa", kind: .exa),
                ServiceConfig(name: "SearXNG", kind: .searxng, baseURL: "https://"),
            ]
        case .extract:
            return [
                ServiceConfig(name: "Parallel.ai Extract", kind: .parallelExtract),
                ServiceConfig(name: "Jina Reader", kind: .jinaReader, baseURL: "https://r.jina.ai"),
                ServiceConfig(name: String(localized: "本机提取"), kind: .localExtract),
                ServiceConfig(name: "Firecrawl", kind: .firecrawl, baseURL: "https://api.firecrawl.dev/v2"),
                ServiceConfig(name: "Tavily Extract", kind: .tavilyExtract),
            ]
        case .maps:
            return [
                ServiceConfig(name: String(localized: "Apple 地图"), kind: .appleMaps),
                ServiceConfig(name: String(localized: "高德地图"), kind: .amap),
                ServiceConfig(name: "Google Maps", kind: .googleMaps),
            ]
        case .embedding:
            return [
                ServiceConfig(name: "Qwen3-Embedding-8B", kind: .openaiEmbedding,
                              baseURL: CloudAccount.modelGateway, model: "Qwen3-Embedding-8B",
                              dimensions: 1024, qwenTemplate: true),
                ServiceConfig(name: String(localized: "自定义向量模型"), kind: .openaiEmbedding, baseURL: "https://", model: ""),
            ]
        case .rerank:
            return [
                ServiceConfig(name: "Qwen3-Reranker-4B", kind: .rerankAPI,
                              baseURL: CloudAccount.modelGateway, model: "Qwen3-Reranker-4B", qwenTemplate: true),
                ServiceConfig(name: String(localized: "自定义重排模型"), kind: .rerankAPI, baseURL: "https://", model: ""),
            ]
        case .tts:
            return [
                ServiceConfig(name: String(localized: "Apple 系统朗读"), kind: .appleTTS),
                ServiceConfig(name: "OpenAI TTS", kind: .openaiTTS,
                              baseURL: "https://api.openai.com/v1", model: "gpt-4o-mini-tts", voice: "alloy"),
                ServiceConfig(name: String(localized: "自定义 OpenAI 兼容朗读"), kind: .openaiTTS, baseURL: "https://", model: "", voice: ""),
            ]
        }
    }
}
