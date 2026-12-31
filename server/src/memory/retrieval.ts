import { credentialProviders } from "../personalConnections";
import { parseHeaderLines } from "../tool";
import { withApiLabel } from "../apilog";
import { serviceCategory, type ServiceCategory, type ServiceConfig, type UserConfig } from "../types";
import { HTTPError, sendJSON } from "./http";
import { cpPrefix } from "./prompts";

/// 每类当前使用的服务：activeServiceIDs[category] 指定的，否则该类第一个（与 AppStore.activeService 一致）
export function activeService(config: UserConfig, c: ServiceCategory): ServiceConfig | null {
  const list = (config.services ?? []).filter((s) => serviceCategory[s.kind] === c);
  const id = config.activeServiceIDs?.[c];
  return list.find((s) => s.id === id) ?? list[0] ?? null;
}

/// 用作缓存和「是否需要重建索引」判断的标识
export const embeddingSignature = (cfg: ServiceConfig): string => JSON.stringify([
  "v2", cfg.id, cfg.managedBy?.id ?? null, cfg.baseURL, cfg.kind, cfg.model,
  cfg.dimensions ?? 0, !!cfg.qwenTemplate, "l2",
]);

export const RetrievalHTTP = {
  endpoint(cfg: ServiceConfig, path: string): string | null {
    let b = (cfg.baseURL ?? "").trim();
    while (b.endsWith("/")) b = b.slice(0, -1);
    for (const s of ["/embeddings", "/rerank"]) if (b.endsWith(s)) b = b.slice(0, -s.length);
    try {
      return new URL(b + path).toString();
    } catch {
      return null;
    }
  },

  headers(cfg: ServiceConfig, key: string): Headers {
    const h = new Headers({ "Content-Type": "application/json" });
    if (key) h.set("Authorization", `Bearer ${key}`);
    for (const [k, v] of parseHeaderLines(cfg.extraHeaders)) {
      try { h.set(k, v); } catch { /* 非法的头部名忽略 */ }
    }
    return h;
  },

  /// 服务自己没填 Key 时，借用同一来源和同一管理范围内的模型服务商的 Key（例如都部署在同一台服务器上）
  async key(cfg: ServiceConfig, config: UserConfig, secret: (k: string) => Promise<string>): Promise<string> {
    const own = await secret(`service.${cfg.id}`).catch(() => "");
    if (own) return own;
    if (cfg.credentialOwner) throw new Error("关联服务密钥不可用");
    for (const p of credentialProviders(cfg, config)) {
      const k = await secret(`provider.${p.id}`).catch(() => "");
      if (k) return k;
    }
    return "";
  },
};

// MARK: 向量

export const VectorMath = {
  normalized(v: Float32Array): Float32Array {
    if (v.length === 0) return v;
    let sum = 0;
    for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
    const norm = Math.sqrt(sum);
    if (!(norm > 0)) return v;
    const out = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
    return out;
  },

  /// 向量都已归一化，点积就是余弦相似度
  dot(a: Float32Array, b: Float32Array): number {
    if (a.length !== b.length || a.length === 0) return -1;
    let r = 0;
    for (let i = 0; i < a.length; i++) r += a[i] * b[i];
    return r;
  },

  toBlob(v: Float32Array): ArrayBuffer {
    // 拷贝一份，保证 ArrayBuffer 恰好是这个向量
    return v.slice().buffer as ArrayBuffer;
  },

  fromBlob(b: unknown): Float32Array | null {
    if (b == null) return null;
    let bytes: Uint8Array;
    if (b instanceof ArrayBuffer) bytes = new Uint8Array(b);
    else if (ArrayBuffer.isView(b)) bytes = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    else return null;
    if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return null;
    // 复制到新的对齐缓冲区
    return new Float32Array(bytes.slice().buffer);
  },
};

/// 调用 OpenAI 兼容的 /embeddings 接口，例如 vLLM 部署的 Qwen3-Embedding-8B
export class EmbeddingClient {
  /// 检索指令（Qwen3-Embedding 对查询加指令效果更好，文档不加）
  static readonly queryInstruction =
    "Given a user's message to a personal assistant, retrieve the user's memories and reference passages that help answer or personalize the reply";

  constructor(readonly cfg: ServiceConfig, readonly key: string, private readonly current?: () => void) {}

  get signature(): string { return embeddingSignature(this.cfg); }

  async embed(texts: string[], query = false, signal?: AbortSignal, beforeSend?: () => void): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const out: Float32Array[] = [];
    // 分批发送，避免单个请求太大
    for (let i = 0; i < texts.length; i += 32) {
      const batch = texts.slice(i, i + 32).map((t) => this.prepare(t, query));
      const vs = await this.request(batch,query,signal,beforeSend);
      if (vs.length !== batch.length) throw new Error(`向量化返回数量不对（${vs.length}/${batch.length}）`);
      out.push(...vs);
    }
    return out;
  }

  async embedOne(text: string, query = false, signal?: AbortSignal, beforeSend?: () => void): Promise<Float32Array> {
    const v = (await this.embed([text], query,signal,beforeSend))[0];
    if (!v) throw new Error("向量化返回为空");
    return v;
  }

  private prepare(text: string, query: boolean): string {
    // Qwen3-Embedding 最长 32K token，这里保守截到 8000 字
    const t = cpPrefix(text, 8000);
    if (!query || !this.cfg.qwenTemplate) return t;
    return `Instruct: ${EmbeddingClient.queryInstruction}\nQuery:${t}`;
  }

  private async request(input: string[], query: boolean, signal?:AbortSignal, beforeSend?: () => void): Promise<Float32Array[]> {
    const url = RetrievalHTTP.endpoint(this.cfg, "/embeddings");
    if (!url) throw new Error("向量化服务地址无效");
    const voyage = url === "https://api.voyageai.com/v1/embeddings";
    const jina = url === "https://api.jina.ai/v1/embeddings";
    const dims = this.cfg.dimensions ?? 0;
    const request = (encoding_format:string) => withApiLabel({ kind: "embedding", service: this.cfg.name, model: this.cfg.model }, () => sendJSON(url, {
      method: "POST", signal,
      headers: RetrievalHTTP.headers(this.cfg, this.key),
      body: JSON.stringify({ model: this.cfg.model, input, ...(voyage
        ? {input_type: query ? "query" : "document", ...(dims ? {output_dimension:dims} : {})}
        : {encoding_format, ...(jina ? {task:query ? "retrieval.query" : "retrieval.passage", ...(dims ? {dimensions:dims} : {})} : {})}) }),
    }, undefined, () => { this.current?.(); beforeSend?.(); }));
    // vLLM sends 4096 float32 values even for a 1024-dim index. Keep
    // local truncation and normalization while avoiding JSON float arrays.
    const compact = /^qwen3-embedding-8b$/i.test(this.cfg.model);
    const obj = await request(compact?"base64":"float").catch(error=>{
      if(compact && error instanceof HTTPError && [400,422].includes(error.status) &&
         /encoding_format|base64/i.test(error.message))return request("float");
      throw error;
    }) as Record<string,unknown>;
    const data = obj?.data;
    if (!Array.isArray(data)) throw new Error(`返回格式不对：${JSON.stringify(obj).slice(0, 300)}`);
    const sorted = [...(data as Record<string, unknown>[])].sort(
      (a, b) => (typeof a.index === "number" ? a.index : 0) - (typeof b.index === "number" ? b.index : 0));
    return sorted.map((d,i) => {
      if ((voyage || jina) && (d.index !== i || !Array.isArray(d.embedding) ||
        (dims && d.embedding.length !== dims) || !d.embedding.every(Number.isFinite) ||
        !d.embedding.some(x=>x!==0))) throw Error("无效的向量数据");
      if(compact && typeof d.embedding==="string"){
        const binary=atob(d.embedding);
        if(!binary.length || binary.length%4!==0)throw Error("无效的向量数据");
        const bytes=new Uint8Array(dims>0 ? Math.min(dims*4,binary.length) : binary.length);
        for(let i=0;i<bytes.length;i++)bytes[i]=binary.charCodeAt(i);
        const values=new Float32Array(bytes.buffer);
        if(!values.every(Number.isFinite))throw Error("无效的向量数据");
        return VectorMath.normalized(values);
      }
      const raw = Array.isArray(d.embedding) ? (d.embedding as unknown[]).map((x) => Number(x) || 0) : [];
      // MRL：截断到指定维度后重新归一化
      const cut = dims > 0 && raw.length > dims ? raw.slice(0, dims) : raw;
      return VectorMath.normalized(Float32Array.from(cut));
    });
  }
}

/// 调用 /rerank 接口（vLLM、TEI、Jina、Cohere 格式通用）
export class RerankClient {
  static readonly instruction =
    "Given a user's message to a personal assistant, judge whether the passage is a memory or reference that helps answer or personalize the reply";

  // Qwen3-Reranker 官方提示模板
  static readonly prefix =
    "<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be \"yes\" or \"no\".<|im_end|>\n<|im_start|>user\n";
  static readonly suffix = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n";

  constructor(readonly cfg: ServiceConfig, readonly key: string, private readonly current?: () => void) {}

  static readonly maxBatchDocs = 40;
  static readonly maxBatchChars = 10_000;
  static readonly defaultDocChars = 2000;

  /// 返回 (原下标, 相关度)，按相关度从高到低
  async rerank(query: string, documents: string[], topN?: number, signal?:AbortSignal, beforeSend?: () => void | Promise<void>): Promise<{ index: number; score: number }[]> {
    if (documents.length === 0) return [];
    const url = RetrievalHTTP.endpoint(this.cfg, "/rerank");
    if (!url) throw new Error("重排服务地址无效");
    const useTemplate = !!this.cfg.qwenTemplate;
    const q = useTemplate ? `${RerankClient.prefix}<Instruct>: ${RerankClient.instruction}\n<Query>: ${query}\n` : query;
    const formatDoc = (raw: string, cap: number) => {
      const t = cpPrefix(raw, cap);
      return useTemplate ? `<Document>: ${t}${RerankClient.suffix}` : t;
    };

    type IndexedDoc = { origIndex: number; raw: string };
    const indexed: IndexedDoc[] = documents.map((raw, origIndex) => ({ origIndex, raw }));
    // 按条数和字符预算分批，避免上游重排服务因单次请求过大报 HTTP 400/413/422
    const batches: IndexedDoc[][] = [];
    let currentBatch: IndexedDoc[] = [];
    let currentChars = 0;
    for (const item of indexed) {
      const est = formatDoc(item.raw, RerankClient.defaultDocChars).length;
      if (currentBatch.length > 0 && (currentBatch.length >= RerankClient.maxBatchDocs || currentChars + est > RerankClient.maxBatchChars)) {
        batches.push(currentBatch);
        currentBatch = [];
        currentChars = 0;
      }
      currentBatch.push(item);
      currentChars += est;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    const requestBatch = async (batch: IndexedDoc[], docCap: number, batchTopN?: number): Promise<{ index: number; score: number }[]> => {
      const docs = batch.map((b) => formatDoc(b.raw, docCap));
      const body: Record<string, unknown> = { model: this.cfg.model, query: q, documents: docs };
      if (batchTopN != null) body[url === "https://api.voyageai.com/v1/rerank" ? "top_k" : "top_n"] = batchTopN;
      try {
        const obj = (await withApiLabel({ kind: "rerank", service: this.cfg.name, model: this.cfg.model }, () => sendJSON(url, {
          method: "POST", signal,
          headers: RetrievalHTTP.headers(this.cfg, this.key),
          body: JSON.stringify(body),
        }, undefined, () => { this.current?.(); return beforeSend?.(); }))) as Record<string, unknown>;
        // vLLM / Jina / Cohere 用 results，有的实现用 data
        const items = (Array.isArray(obj?.results) ? obj.results : Array.isArray(obj?.data) ? obj.data : []) as Record<string, unknown>[];
        if (items.length === 0) throw new Error(`返回格式不对：${JSON.stringify(obj).slice(0, 300)}`);
        const out: { index: number; score: number }[] = [];
        for (const r of items) {
          if (typeof r?.index !== "number" || !Number.isInteger(r.index) || r.index < 0 || r.index >= batch.length) continue;
          const s = typeof r.relevance_score === "number" ? r.relevance_score : typeof r.score === "number" ? r.score : 0;
          out.push({ index: batch[r.index].origIndex, score: s });
        }
        return out;
      } catch (err) {
        if (err instanceof HTTPError && (err.status === 400 || err.status === 413 || err.status === 422)) {
          if (batch.length > 1) {
            const mid = Math.ceil(batch.length / 2);
            const nextCap = Math.max(400, Math.floor(docCap * 0.7));
            const left = await requestBatch(batch.slice(0, mid), nextCap);
            const right = await requestBatch(batch.slice(mid), nextCap);
            return [...left, ...right];
          }
          if (docCap > 500) {
            return requestBatch(batch, Math.max(400, Math.floor(docCap / 2)), batchTopN);
          }
        }
        throw err;
      }
    };

    const merged: { index: number; score: number }[] = [];
    const singleBatch = batches.length === 1;
    for (const batch of batches) {
      merged.push(...await requestBatch(batch, RerankClient.defaultDocChars, singleBatch ? topN : undefined));
    }
    merged.sort((a, b) => b.score - a.score);
    return topN != null ? merged.slice(0, topN) : merged;
  }
}

// MARK: 关键词

const isCJK = (cp: number) =>
  (cp >= 0x3400 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x3040 && cp <= 0x30ff);
const letterOrNumber = /[\p{L}\p{N}]/u;

/// 中文友好的关键词打分：按字的二元组（bigram）+ 英文单词匹配，配合 IDF
export const KeywordScorer = {
  tokens(s: string): string[] {
    const out: string[] = [];
    let word = "";
    let prevCJK: string | null = null;
    for (const ch of s.toLowerCase()) {
      const cp = ch.codePointAt(0) ?? 0;
      if (isCJK(cp)) {
        if (word) { out.push(word); word = ""; }
        out.push(prevCJK !== null ? prevCJK + ch : ch);
        prevCJK = ch;
      } else if (letterOrNumber.test(ch)) {
        prevCJK = null;
        word += ch;
      } else {
        prevCJK = null;
        if (word) { out.push(word); word = ""; }
      }
    }
    if (word) out.push(word);
    return out;
  },

  /// 对一组文本打分：查询词在文本中出现的 IDF 加权比例
  scores(query: string, texts: string[]): number[] {
    const q = [...new Set(KeywordScorer.tokens(query))].filter(
      (t) => [...t].length >= 2 || (t.codePointAt(0) ?? 0) > 0x3000);
    if (q.length === 0 || texts.length === 0) return texts.map(() => 0);
    const lowered = texts.map((t) => t.toLowerCase());
    const n = texts.length;
    // Reuse this term's matching positions when accumulating its IDF.
    // Long common CJK passages used to be scanned twice for every term.
    const matches = new Uint32Array(n);
    const scores = new Array<number>(n).fill(0);
    let total = 0;
    for (const term of q) {
      let df = 0;
      for (let i=0;i<n;i++) if (lowered[i].includes(term)) matches[df++]=i;
      const weight = Math.log((n - df + 0.5) / (df + 0.5) + 1);
      total += weight;
      for (let i=0;i<df;i++) scores[matches[i]] += weight;
    }
    if (total > 0) for (let i=0;i<n;i++) scores[i] /= total;
    return scores;
  },
};
