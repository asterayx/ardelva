// 新账号的默认配置：与 iOS 第一次启动时自动添加的一致（Provider.presets[0]、AppStore.init 里的默认服务）。
// 字段与 iOS 编码结果相同，手机第一次登录时按内容去重，不会重复添加。
import { emptyConfig, type Provider, type ServiceConfig, type ServiceKind, type UserConfig } from "./protocol";

const TG = "https://tg.asteraix.com/v1";
const id = () => crypto.randomUUID().toUpperCase();

const service = (name: string, kind: ServiceKind, p: Partial<ServiceConfig> = {}): ServiceConfig =>
  ({ id: id(), name, kind, baseURL: "", model: "", language: "", extraHeaders: "", ...p });

export function defaultConfig(): UserConfig {
  const provider: Provider = {
    id: id(), name: "Inkling 2 Small", format: "openai", baseURL: TG, model: "inkling-2-small",
    maxTokens: 16000, stream: true, extraHeaders: "", anthropicVersion: "2026-10-21", authStyle: "xApiKey",
    thinkingSummary: false, effort: "", refusalFallback: false, serverWebSearch: false,
  };
  const services = [
    service("Qwen3-ASR", "openaiTranscription", { baseURL: TG, model: "Qwen3-ASR-1.7B" }),
    service("本机提取", "localExtract"),
    service("Apple 地图", "appleMaps"),
    service("Qwen3-Embedding-8B", "openaiEmbedding", { baseURL: TG, model: "Qwen3-Embedding-8B", dimensions: 1024, qwenTemplate: true }),
    service("Qwen3-Reranker-4B", "rerankAPI", { baseURL: TG, model: "Qwen3-Reranker-4B", qwenTemplate: true }),
    service("Apple 系统朗读", "appleTTS"),
  ];
  return { ...emptyConfig(), providers: [provider], selectedProviderID: provider.id, services };
}
