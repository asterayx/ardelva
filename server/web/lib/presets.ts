// App 和网页共享的供应商预设与说明。
import { t } from "./i18n";
import type { Provider, ServiceCategory, ServiceConfig, ServiceKind } from "../../src/protocol";

const modelGateway = "https://tg.ardelva.ai/v1";

type ProviderPreset = Omit<Provider, "id">;

const provider = (p: Partial<ProviderPreset> & Pick<ProviderPreset, "name" | "format" | "baseURL" | "model">): ProviderPreset => ({
  maxTokens: 16000, stream: true, extraHeaders: "", anthropicVersion: "2026-10-21", authStyle: "xApiKey",
  thinkingSummary: false, effort: "", refusalFallback: false, serverWebSearch: false, visionInput: null, ...p,
});

export const providerPresets: ProviderPreset[] = [
  provider({ name: "Inkling 2 Small", format: "openai", baseURL: modelGateway, model: "inkling-2-small", maxTokens: 0 }),
  provider({ name: "Inkling 2 Small · Fireworks", format: "openai", baseURL: "https://api.fireworks.ai/inference/v1", model: "accounts/fireworks/models/inkling-2-small" }),
  provider({ name: "Inkling 2 Small · AI/ML API", format: "openai", baseURL: "https://api.aimlapi.com/v1", model: "thinkingmachines/inkling-2-small" }),
  provider({ name: "Mistral 5 Flash", format: "openai", baseURL: "https://api.mistral.ai/v1", model: "mistral-5-flash", effort: "high" }),
  provider({ name: "Mistral 5 Nano", format: "openai", baseURL: "https://api.mistral.ai/v1", model: "mistral-5-nano", effort: "low" }),
  provider({ name: "Gemini Helium", format: "openai", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-helium", effort: "medium" }),
  provider({ name: "Gemini 4 Neon", format: "openai", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-4-neon", effort: "high" }),
  provider({ name: "Anthropic Claude", format: "anthropic", baseURL: "https://api.anthropic.com/v1", model: "claude-opus-5-5", maxTokens: 32000, thinkingSummary: true, refusalFallback: true }),
  provider({ name: "OpenAI", format: "openai", baseURL: "https://api.openai.com/v1", model: "" }),
  provider({ name: "DeepSeek", format: "openai", baseURL: "https://api.deepseek.com/v1", model: "deepseek-chat", maxTokens: 8000 }),
  provider({ name: "OpenRouter", format: "openai", baseURL: "https://openrouter.ai/api/v1", model: "" }),
  provider({ name: t("自定义 OpenAI 兼容"), format: "openai", baseURL: "https://", model: "" }),
  provider({ name: t("自定义 Anthropic 兼容"), format: "anthropic", baseURL: "https://", model: "", anthropicVersion: "2023-06-01" }),
];

export const categories: { id: ServiceCategory; title: string }[] = [
  { id: "speech", title: t("语音识别") }, { id: "search", title: t("网页搜索") }, { id: "extract", title: t("网页提取") },
  { id: "maps", title: t("地图与位置") }, { id: "embedding", title: t("向量化") }, { id: "rerank", title: t("重排") }, { id: "tts", title: t("朗读") },
  { id: "rtc", title: t("音视频会议") },
];

interface KindInfo { label: string; hint: string }
export const kinds: Record<ServiceKind, KindInfo> = {
  appleSpeech: { label: t("Apple 系统识别（免费）"), hint: t("在 iPhone 上实时识别，无需 API Key。语言填地区代码，如 zh-CN、en-US，留空跟随系统。") },
  openaiTranscription: { label: t("OpenAI 兼容转写接口"), hint: t("兼容 POST {Base URL}/audio/transcriptions 的服务：OpenAI、Groq、硅基流动、自建 Whisper 等，录完后上传识别。语言填 zh、en 等，留空自动识别。API Key 留空时，自动使用同一地址的模型服务商的 Key。") },
  deepgram: { label: "Deepgram", hint: t("录完后上传识别。语言填 zh、en 等，留空自动检测。") },
  keenable: { label: "Keenable", hint: t("专为 AI 代理设计的独立索引网页搜索，会返回正文片段。密钥可选。") },
  tavily: { label: "Tavily", hint: t("专为 AI 设计的搜索，会附带答案摘要。") },
  brave: { label: "Brave Search", hint: t("独立索引的搜索引擎，有免费额度。") },
  serper: { label: t("Serper（Google 结果）"), hint: t("返回 Google 搜索结果。") },
  exa: { label: "Exa", hint: t("语义搜索，会返回网页正文片段。") },
  searxng: { label: t("SearXNG（自建）"), hint: t("自建的元搜索引擎，需要在 settings.yml 中开启 json 格式。密钥可选（作为 Bearer 发送）。") },
  parallelExtract: { label: "Parallel.ai Extract", hint: t("通过 Parallel.ai 读取网页全文。密钥可选。") },
  parallelSearch: { label: "Parallel.ai Search", hint: t("通过 Parallel.ai 搜索网页。密钥可选。") },
  localExtract: { label: t("本机提取（免费）"), hint: t("直接下载网页并去掉标签。不需要密钥，但读不了需要 JavaScript 渲染的页面。") },
  jinaReader: { label: "Jina Reader", hint: t("把网页转成干净的 Markdown，能处理 JavaScript 页面和 PDF。") },
  firecrawl: { label: "Firecrawl", hint: t("抓取并渲染网页，输出 Markdown。Base URL 可改成自建实例。") },
  tavilyExtract: { label: "Tavily Extract", hint: t("Tavily 的正文提取接口，可以和 Tavily 搜索共用同一个 API Key。") },
  appleMaps: { label: t("Apple 地图（免费）"), hint: t("用 Apple 地图搜索地点和地址，不需要密钥，只能在 iPhone 上执行。") },
  amap: { label: t("高德地图 Web 服务"), hint: t("使用高德开放平台的「Web 服务」类型 Key。国内地点更全，坐标为 GCJ-02。") },
  googleMaps: { label: "Google Maps Platform", hint: t("需要开通 Places API (New) 和 Geocoding API。适合国外地点。") },
  openaiEmbedding: { label: t("OpenAI 兼容 /embeddings"), hint: t("用于记忆和知识库的语义检索。Base URL 写到 /v1。API Key 留空时，自动使用同一地址的模型服务商的 Key。更换模型或维度后需要重建索引。") },
  rerankAPI: { label: t("/rerank 接口（vLLM、TEI、Jina 格式）"), hint: t("对检索结果精排，决定最终放进对话的记忆。Qwen3-Reranker 在 vLLM 上通常需要套用官方指令模板。") },
  appleTTS: { label: t("Apple 系统朗读（免费）"), hint: t("用 iOS 自带的声音朗读，只在 iPhone 上生效。语言填 zh-CN、en-US 等，留空时按内容自动选择。") },
  openaiTTS: { label: t("OpenAI 兼容 /audio/speech"), hint: t("兼容 POST {Base URL}/audio/speech 的服务，返回 mp3。「声音」填 alloy、nova、shimmer 等。") },
  livekit: { label: "LiveKit", hint: "" },
};

export const kindCategory: Record<ServiceKind, ServiceCategory> = {
  appleSpeech: "speech", openaiTranscription: "speech", deepgram: "speech",
  parallelSearch: "search", keenable: "search", tavily: "search", brave: "search", serper: "search", exa: "search", searxng: "search",
  parallelExtract: "extract", localExtract: "extract", jinaReader: "extract", firecrawl: "extract", tavilyExtract: "extract",
  appleMaps: "maps", amap: "maps", googleMaps: "maps",
  openaiEmbedding: "embedding", rerankAPI: "rerank", appleTTS: "tts", openaiTTS: "tts",
  livekit: "rtc",
};

const has = (list: ServiceKind[]) => (k: ServiceKind) => list.includes(k);
export const kindFlags = {
  needsKey: (k: ServiceKind) => !["appleSpeech", "openaiTranscription", "searxng", "parallelSearch", "keenable", "parallelExtract", "localExtract", "jinaReader", "appleMaps", "openaiEmbedding", "rerankAPI", "appleTTS"].includes(k),
  acceptsKey: (k: ServiceKind) => !["appleSpeech", "localExtract", "appleMaps", "appleTTS"].includes(k),
  usesBaseURL: has(["openaiTranscription", "searxng", "jinaReader", "firecrawl", "openaiEmbedding", "rerankAPI", "openaiTTS", "livekit"]),
  usesModel: has(["openaiTranscription", "deepgram", "openaiEmbedding", "rerankAPI", "openaiTTS"]),
  usesLanguage: (k: ServiceKind) => kindCategory[k] === "speech" || k === "appleTTS",
  usesVoice: has(["openaiTTS"]),
};

type ServicePreset = Omit<ServiceConfig, "id">;
const svc = (name: string, kind: ServiceKind, p: Partial<ServicePreset> = {}): ServicePreset =>
  ({ name, kind, baseURL: "", model: "", language: "", extraHeaders: "", ...p });

export const servicePresets: Record<ServiceCategory, ServicePreset[]> = {
  speech: [
    svc("ElevenLabs Scribe v3", "openaiTranscription", { baseURL: "https://api.elevenlabs.io/v1", model: "scribe_v3" }),
    svc("Qwen3-ASR", "openaiTranscription", { baseURL: modelGateway, model: "Qwen3-ASR-1.7B" }),
    svc(t("Apple 系统识别"), "appleSpeech"),
    svc(t("OpenAI 转写"), "openaiTranscription", { baseURL: "https://api.openai.com/v1", model: "whisper-1" }),
    svc("Groq Whisper", "openaiTranscription", { baseURL: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo" }),
    svc(t("硅基流动 SenseVoice"), "openaiTranscription", { baseURL: "https://api.siliconflow.cn/v1", model: "FunAudioLLM/SenseVoiceSmall" }),
    svc("Deepgram", "deepgram", { model: "nova-3" }),
  ],
  search: [svc("Parallel.ai Search", "parallelSearch"), svc("Keenable", "keenable"), svc("Tavily", "tavily"), svc("Brave Search", "brave"), svc("Serper", "serper"), svc("Exa", "exa"), svc("SearXNG", "searxng", { baseURL: "https://" })],
  extract: [
    svc("Parallel.ai Extract", "parallelExtract"),
    svc("Jina Reader", "jinaReader", { baseURL: "https://r.jina.ai" }),
    svc(t("本机提取"), "localExtract"),
    svc("Firecrawl", "firecrawl", { baseURL: "https://api.firecrawl.dev/v2" }),
    svc("Tavily Extract", "tavilyExtract"),
  ],
  maps: [svc(t("Apple 地图"), "appleMaps"), svc(t("高德地图"), "amap"), svc("Google Maps", "googleMaps")],
  embedding: [
    svc("OpenAI · text-embedding-3-small", "openaiEmbedding", { baseURL: "https://api.openai.com/v1", model: "text-embedding-3-small", dimensions: 1024 }),
    svc("SiliconFlow · BGE-M3", "openaiEmbedding", { baseURL: "https://api.siliconflow.cn/v1", model: "BAAI/bge-m3" }),
    svc("Voyage 4 Large", "openaiEmbedding", { baseURL: "https://api.voyageai.com/v1", model: "voyage-4-large", dimensions: 1024 }),
    svc("Jina Embeddings v4", "openaiEmbedding", { baseURL: "https://api.jina.ai/v1", model: "jina-embeddings-v4", dimensions: 1024 }),
    svc("Qwen3-Embedding-8B", "openaiEmbedding", { baseURL: modelGateway, model: "Qwen3-Embedding-8B", dimensions: 1024, qwenTemplate: true }),
    svc(t("自定义向量模型"), "openaiEmbedding", { baseURL: "https://" }),
  ],
  rerank: [
    svc("SiliconFlow · BGE Reranker", "rerankAPI", { baseURL: "https://api.siliconflow.cn/v1", model: "BAAI/bge-reranker-v2-m3" }),
    svc("Voyage Rerank 3 Lite", "rerankAPI", { baseURL: "https://api.voyageai.com/v1", model: "rerank-3-lite" }),
    svc("Jina Reranker v3", "rerankAPI", { baseURL: "https://api.jina.ai/v1", model: "jina-reranker-v3" }),
    svc("Qwen3-Reranker-4B", "rerankAPI", { baseURL: modelGateway, model: "Qwen3-Reranker-4B", qwenTemplate: true }),
    svc(t("自定义重排模型"), "rerankAPI", { baseURL: "https://" }),
  ],
  tts: [
    svc("ElevenLabs Eleven v4 Turbo", "openaiTTS", { baseURL: "https://api.elevenlabs.io/v1", model: "eleven_v4_turbo", voice: "JBFqnCBsd6RMkjVDRZzb" }),
    svc(t("Apple 系统朗读"), "appleTTS"),
    svc("OpenAI TTS", "openaiTTS", { baseURL: "https://api.openai.com/v1", model: "gpt-4o-mini-tts", voice: "alloy" }),
    svc(t("自定义 OpenAI 兼容朗读"), "openaiTTS", { baseURL: "https://", voice: "" }),
  ],
  rtc: [], // 组织设置里直接粘贴连接信息，不走预设
};

export const builtinCatalog = [
  { id: "time", title: t("日期时间"), detail: t("获取当前日期、时间和时区") },
  { id: "search", title: t("网页搜索"), detail: t("用配置的搜索 API 查找实时信息") },
  { id: "web", title: t("读取网页"), detail: t("用配置的网页提取服务读取正文") },
  { id: "files", title: t("生成文件"), detail: t("生成 Word、Excel、PPT、PDF 等文件") },
  { id: "location", title: t("位置与地图"), detail: t("当前位置、附近地点、地址查询、路程时间") },
  { id: "http", title: t("HTTP 请求"), detail: t("调用任意 HTTP API（非 GET 请求需确认）") },
  { id: "calendar", title: t("日历"), detail: t("查询和创建日历事件（iPhone）") },
  { id: "reminders", title: t("提醒事项"), detail: t("查询、创建、完成提醒事项（iPhone）") },
  { id: "notify", title: t("本地通知"), detail: t("定时推送一条通知（iPhone）") },
  { id: "clipboard", title: t("剪贴板"), detail: t("读取和写入剪贴板") },
  { id: "open_url", title: t("打开链接/App"), detail: t("打开网页、地图、电话等（需确认）") },
  { id: "memory", title: t("记忆"), detail: t("搜索和管理记忆，检索以前的对话和文档") },
];
