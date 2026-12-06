import { Schema, ToolError, argBool, argNumber, argString, type AgentToolDef } from "../tool";
import type { Attachment, ChatMessage, UserConfig } from "../types";
import { MemoryDB } from "./db";
import {
  MEMORY_CATEGORIES, embedText, emptyRecall,
  type DocumentSummary, type KnowledgeChunk, type MemoryItem, type MemoryLogEntry, type MemoryOp, type PendingOp,
  type Recall, type SearchHit, type SearchScope,
} from "./model";
import {
  chunkContextSystem, chunkText, consolidateSystem, cpLen, cpPrefix, cpSuffix, displayDate, docSummarySystem,
  extractSystem, line, parseOps, parseTerms, vocabSystem, ymd,
} from "./prompts";
import {
  EmbeddingClient, KeywordScorer, RerankClient, RetrievalHTTP, VectorMath, activeService, embeddingSignature,
} from "./retrieval";
import { handleMemoryHTTP } from "./routes";
import { langOf, tr, trError, type Lang } from "../i18n";

export interface MemoryDeps {
  sql: SqlStorage;
  config(): UserConfig;
  secret(key: string): Promise<string>;
  /** 用记忆整理模型（settings.memoryProviderID，否则当前服务商）做一次无工具的补全，返回文本 */
  complete(system: string, user: string): Promise<string>;
  /** 读取 R2 里附件提取出的文字 */
  readText(key: string): Promise<string | null>;
  /** 给某个对话追加一条提示消息（isNote），convId 为 null 时只广播 memory_changed */
  note(convId: string | null, text: string): void;
  /** 记忆数据变化，通知在线客户端刷新 */
  changed(): void;
  timeZone(): string;
}

export interface SearchOptions {
  scope?: SearchScope;
  limit?: number;
  excludeConv?: string | null;
  includeCore?: boolean;
  useRerank?: boolean;
}

/// 与 iOS 端 AppSettings 的计算属性默认值一致
export interface MemorySettings {
  autoMemory: boolean;
  confirmMemory: boolean;
  dailyConsolidate: boolean;
  notifyMemoryInChat: boolean;
  contextualDocs: boolean;
  indexConversations: boolean;
  recallMemories: number;
  recallChunks: number;
  speechUseMemory: boolean;
  speechCustomTerms: string[];
  lastConsolidation: number | null;
}

export function memorySettings(config: UserConfig): MemorySettings {
  const s = config.settings ?? ({} as UserConfig["settings"]);
  return {
    autoMemory: s.memoryAuto ?? true,
    confirmMemory: s.memoryConfirm ?? false,
    dailyConsolidate: s.memoryDailyConsolidate ?? true,
    notifyMemoryInChat: s.memoryNotifyInChat ?? true,
    contextualDocs: s.memoryContextualDocs ?? true,
    indexConversations: s.memoryIndexConversations ?? true,
    recallMemories: s.memoryTopK ?? 8,
    recallChunks: s.knowledgeTopK ?? 6,
    speechUseMemory: s.speechMemoryHints ?? true,
    speechCustomTerms: (s.speechCustomWords ?? "").split(/[,，、;；\n]/).map((w) => w.trim()).filter((w) => w),
    lastConsolidation: s.memoryLastConsolidation ?? null,
  };
}

/// 检索用的查询：用户最新一句（含附件名）加上助理上一句的开头，帮助理解「它」「那个」之类的指代
export function recallQuery(messages: ChatMessage[]): string {
  const msgs = messages.filter((m) =>
    !m.isNote && (m.role === "user" || m.role === "assistant") && (m.text !== "" || m.attachments != null));
  const lastUser = [...msgs].reverse().find((m) => m.role === "user");
  if (!lastUser) return "";
  let q = lastUser.text;
  const atts = lastUser.attachments ?? [];
  if (atts.length > 0) q += "\n附件：" + atts.map((a) => a.filename).join("、");
  const prev = [...msgs].reverse().find((m) => m.role === "assistant" && m.createdAt < lastUser.createdAt);
  if (prev) q = `（上一轮助理说：${cpPrefix(prev.text, 200)}）\n` + q;
  return q;
}

/// 对话标题：与 iOS 端第一次发消息时的取名规则一致
function deriveTitle(messages: ChatMessage[]): string {
  const first = messages.find((m) => m.role === "user");
  if (!first) return "新对话";
  const t = first.text.trim();
  return t ? cpPrefix(t, 30) : `附件：${first.attachments?.[0]?.filename ?? ""}`;
}

const newBatch = () => crypto.randomUUID().toUpperCase();
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const DAY_H = 3600 * 1000;

/// 记忆系统：
/// - 记忆库与知识库存在 Durable Object 的 SQLite 里，向量常驻内存，检索在这里算
/// - 向量化（Qwen3-Embedding）和重排（Qwen3-Reranker）调用自建服务器
/// - 提取、整理、文档上下文增强调用模型服务商（默认跟随当前服务商）
export class MemoryService {
  private readonly db: MemoryDB;

  // 检索用的内存索引
  private memories: MemoryItem[] = [];
  private memoryVectors = new Map<string, Float32Array>();
  private chunks: KnowledgeChunk[] = [];
  private chunkVectors = new Map<string, Float32Array>();
  private loaded = false;
  /// 内存里的向量对应的向量模型标识；当前配置变了就重新加载
  private loadedSig: string | null = null;

  /// 语音识别热词（从记忆中提取的专有名词）
  private speechVocabulary: string[] = [];
  private _status: string | null = null;
  private statusUntil = 0;
  lastError: string | null = null;

  /// 后台任务串行执行，避免同时改记忆库
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: MemoryDeps) {
    this.db = new MemoryDB(deps.sql);
  }

  init(): void {
    this.db.init();
  }

  /// 给用户看的文字（对话里的提示、修改记录、状态）按账号语言；记忆内容是数据，按写下时的语言
  private get lang(): Lang { return langOf(this.deps.config().settings); }
  private t(zh: string, vars?: Record<string, string | number>) { return tr(this.lang, zh, vars); }
  /// 英文账号：新记下的记忆用英文写（提示本身保持中文，只追加这一条）
  private contentLanguage(): string {
    return this.lang === "en" ? "\n\nLanguage: write every new or updated memory in English, in the third person (\"The user …\"). Category names must still be exactly one of the Chinese categories listed above." : "";
  }

  get status(): string | null {
    if (this.statusUntil && Date.now() > this.statusUntil) {
      this._status = null;
      this.statusUntil = 0;
    }
    return this._status;
  }

  set status(s: string | null) {
    this._status = s;
    this.statusUntil = 0;
  }

  private get settings(): MemorySettings { return memorySettings(this.deps.config()); }
  private get tz(): string { return this.deps.timeZone() || "Asia/Shanghai"; }

  /// 等待队列里的后台任务全部完成（测试和 HTTP 接口用）
  idle(): Promise<void> {
    return this.queue;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const p = this.queue.then(work).catch((e) => {
      this.lastError = errText(e);
      this.status = null;
    });
    this.queue = p;
    return p;
  }

  // MARK: 服务

  private embeddingConfig() {
    const cfg = activeService(this.deps.config(), "embedding");
    return cfg && cfg.model.trim() ? cfg : null;
  }

  private currentSig(): string | null {
    const cfg = this.embeddingConfig();
    return cfg ? embeddingSignature(cfg) : null;
  }

  private async embedder(): Promise<EmbeddingClient | null> {
    const cfg = this.embeddingConfig();
    if (!cfg) return null;
    return new EmbeddingClient(cfg, await RetrievalHTTP.key(cfg, this.deps.config(), this.deps.secret));
  }

  private async reranker(): Promise<RerankClient | null> {
    const config = this.deps.config();
    const cfg = activeService(config, "rerank");
    if (!cfg || !cfg.model.trim()) return null;
    return new RerankClient(cfg, await RetrievalHTTP.key(cfg, config, this.deps.secret));
  }

  private async complete(system: string, user: string): Promise<string> {
    return this.deps.complete(system, user);
  }

  // MARK: 加载

  /// 第一次用到时从数据库加载；向量模型配置变了就重新加载向量并补算
  private ensureLoaded(): void {
    if (!this.loaded) {
      this.loaded = true;
      this.reloadFromDB();
      this.loadVocabulary();
      if (this.loadedSig) this.enqueue(() => this.ensureEmbeddings());
      return;
    }
    if (this.currentSig() !== this.loadedSig) {
      this.reloadVectors();
      if (this.loadedSig) this.enqueue(() => this.ensureEmbeddings());
    }
  }

  private reloadFromDB(): void {
    const sig = this.currentSig();
    const rows = this.db.allMemories();
    this.memories = rows.map((r) => r.item);
    this.memoryVectors = new Map();
    for (const r of rows) if (r.vector && sig && r.sig === sig) this.memoryVectors.set(r.item.id, r.vector);
    const crows = this.db.allChunks();
    this.chunks = crows.map((r) => r.chunk);
    this.chunkVectors = new Map();
    for (const r of crows) if (r.vector && sig && r.sig === sig) this.chunkVectors.set(r.chunk.id, r.vector);
    this.loadedSig = sig;
  }

  private reloadVectors(): void {
    // 文字也一起重新读，数量通常不大
    this.reloadFromDB();
  }

  /// 给还没有向量（或向量模型已更换）的记忆和片段补算向量
  async ensureEmbeddings(): Promise<void> {
    this.ensureLoadedTextOnly();
    const e = await this.embedder();
    if (!e) return;
    const sig = e.signature;
    if (sig !== this.loadedSig) this.reloadVectors();
    const missingMem = this.memories.filter((m) => !this.memoryVectors.has(m.id));
    const missingChunks = this.chunks.filter((c) => !this.chunkVectors.has(c.id));
    const total = missingMem.length + missingChunks.length;
    if (total === 0) return;
    let done = 0;
    try {
      for (let i = 0; i < missingMem.length; i += 64) {
        const batch = missingMem.slice(i, i + 64);
        this.status = `正在建立索引 ${done}/${total}`;
        const vs = await e.embed(batch.map((m) => m.content));
        if (this.loadedSig !== sig) return; // 配置中途变了，交给下一次
        batch.forEach((m, j) => {
          const cur = this.memories.find((x) => x.id === m.id);
          if (!cur || cur.content !== m.content) return;
          this.memoryVectors.set(m.id, vs[j]);
          this.db.setMemoryVector(m.id, vs[j], sig);
        });
        done += batch.length;
      }
      for (let i = 0; i < missingChunks.length; i += 32) {
        const batch = missingChunks.slice(i, i + 32);
        this.status = `正在建立索引 ${done}/${total}`;
        const vs = await e.embed(batch.map(embedText));
        if (this.loadedSig !== sig) return;
        const alive = new Set(this.chunks.map((c) => c.id));
        batch.forEach((c, j) => {
          if (!alive.has(c.id)) return;
          this.chunkVectors.set(c.id, vs[j]);
          this.db.setChunkVector(c.id, vs[j], sig);
        });
        done += batch.length;
      }
      this.lastError = null;
    } catch (err) {
      this.lastError = `建立索引失败：${errText(err)}`;
    } finally {
      this.status = null;
      this.deps.changed();
    }
  }

  /// 只保证文字已加载（不触发补算，避免 ensureEmbeddings 自己递归排队）
  private ensureLoadedTextOnly(): void {
    if (!this.loaded) {
      this.loaded = true;
      this.reloadFromDB();
      this.loadVocabulary();
    }
  }

  /// 更换向量模型或维度后：清空内存里的向量，全部重算
  rebuildIndex(): Promise<void> {
    this.ensureLoadedTextOnly();
    this.memoryVectors = new Map();
    this.chunkVectors = new Map();
    this.loadedSig = this.currentSig();
    return this.enqueue(() => this.ensureEmbeddings());
  }

  // MARK: 检索

  /// 混合检索：向量 + 关键词，按排名融合，再交给重排模型精排
  async search(query: string, opts: SearchOptions = {}): Promise<{ hits: SearchHit[]; degraded: string | null }> {
    this.ensureLoaded();
    const scope = opts.scope ?? "all";
    const limit = opts.limit ?? 10;
    const includeCore = opts.includeCore ?? true;
    const useRerank = opts.useRerank ?? true;
    const excludeConv = opts.excludeConv ?? null;

    let degraded: string | null = null;
    let qvec: Float32Array | null = null;
    const e = await this.embedder();
    if (e) {
      try {
        qvec = await e.embedOne(query, true);
      } catch (err) {
        degraded = `向量服务不可用，已退回关键词检索（${errText(err)}）`;
      }
    } else {
      degraded = "未配置向量服务，只用关键词检索";
    }
    // 查询向量的维度和库里的不一致（例如刚换了模型还没重建完）时，向量分数自然为 -1

    let cands: SearchHit[] = [];
    if (scope === "all" || scope === "memories") {
      for (const m of this.memories) {
        if (!includeCore && m.core) continue;
        const v = this.memoryVectors.get(m.id);
        cands.push(hit(`m:${m.id}`, "memory", m.content, { memory: m }, qvec && v ? VectorMath.dot(qvec, v) : -1));
      }
    }
    if (scope !== "memories") {
      let cs = this.chunks.filter((c) => {
        if (excludeConv && c.convID === excludeConv && c.source === "conversation") return false;
        if (scope === "conversations") return c.source === "conversation";
        if (scope === "documents") return c.source === "document" || c.source === "note";
        return true;
      }).map((c) => {
        const v = this.chunkVectors.get(c.id);
        return hit(`c:${c.id}`, "chunk", embedText(c), { chunk: c }, qvec && v ? VectorMath.dot(qvec, v) : -1);
      });
      // 片段可能很多：有向量时只对向量前 300 名再算关键词
      if (qvec && cs.length > 300) cs = cs.sort((a, b) => b.vector - a.vector).slice(0, 300);
      cands = cands.concat(cs);
    }
    if (cands.length === 0) return { hits: [], degraded };

    const kw = KeywordScorer.scores(query, cands.map((c) => c.text));
    cands.forEach((c, i) => { c.keyword = kw[i]; });

    // 排名融合（RRF，k=60）
    const idx = cands.map((_, i) => i);
    const fused = new Array<number>(cands.length).fill(0);
    if (qvec) {
      [...idx].sort((a, b) => cands[b].vector - cands[a].vector).forEach((i, r) => {
        if (cands[i].vector > 0.2) fused[i] += 1 / (60 + r);
      });
    }
    [...idx].sort((a, b) => cands[b].keyword - cands[a].keyword).forEach((i, r) => {
      if (cands[i].keyword > 0) fused[i] += 1 / (60 + r);
    });
    cands.forEach((c, i) => { c.fused = fused[i]; c.score = fused[i]; });
    const top = cands.filter((c) => c.fused > 0).sort((a, b) => b.fused - a.fused).slice(0, Math.max(limit * 4, 40));

    if (useRerank && top.length > 0) {
      const r = await this.reranker();
      if (r) {
        try {
          const ranked = await r.rerank(query, top.map((h) => h.text));
          for (const { index, score } of ranked) {
            if (index >= 0 && index < top.length) { top[index].rerank = score; top[index].score = score; }
          }
          top.sort((a, b) => (b.rerank ?? 0) - (a.rerank ?? 0));
        } catch (err) {
          degraded = (degraded ? degraded + "；" : "") + `重排服务不可用（${errText(err)}）`;
        }
      }
    }
    return { hits: top.slice(0, limit), degraded };
  }

  /// 每轮对话开始前调用：核心资料 + 相关记忆 + 相关资料
  async recall(convId: string, query: string): Promise<Recall> {
    this.ensureLoaded();
    const r: Recall = { ...emptyRecall(), core: this.memories.filter((m) => m.core) };
    const q = query.trim();
    if (!q || !(this.memories.length > r.core.length || this.chunks.length > 0)) return r;
    const st = this.settings;
    const wanted = st.recallMemories + st.recallChunks;
    const { hits, degraded } = await this.search(q, { limit: wanted * 2, excludeConv: convId, includeCore: false });
    r.degraded = degraded;
    const reranked = hits.some((h) => h.rerank != null);
    for (const h of hits) {
      // 重排分数是相关概率；没有重排时用融合分数，只取前几名
      if (h.kind === "memory" && h.memory) {
        if (r.memories.length < st.recallMemories && (!reranked || (h.rerank ?? 0) >= 0.1)) {
          r.memories.push({ item: h.memory, score: h.score });
        }
      } else if (h.chunk) {
        if (r.chunks.length < st.recallChunks && (!reranked || (h.rerank ?? 0) >= 0.2)) {
          r.chunks.push({ chunk: h.chunk, score: h.score });
        }
      }
    }
    return r;
  }

  /// 核心资料：变化很少，放在系统提示里（利于前缀缓存）
  coreSection(): string {
    this.ensureLoaded();
    const core = this.memories.filter((m) => m.core);
    if (!core.length) return "";
    return `\n\n## ${this.lang === "en" ? "Core facts about the user" : "关于用户的核心资料"}\n` + core.map((m) => `- [${m.id}] ${m.content}`).join("\n");
  }

  /// 本轮相关的记忆和资料（不含核心资料），附在用户消息前面
  recallSection(r: Recall): string {
    return this.promptSection({ ...r, core: [] }).trim();
  }

  promptSection(r: Recall): string {
    const tz = this.tz;
    // 英文账号用英文标题和说明（记忆内容本身按写下时的语言）
    const en = this.lang === "en";
    let s = "";
    if (r.core.length > 0) {
      s += `\n\n## ${en ? "Core facts about the user" : "关于用户的核心资料"}\n` + r.core.map((m) => `- [${m.id}] ${m.content}`).join("\n");
    }
    if (r.memories.length > 0) {
      s += `\n\n## ${en ? "Possibly relevant memories (most relevant first)" : "可能相关的记忆（按相关度排序）"}\n` + r.memories.map((m) => "- " + line(m.item, tz)).join("\n");
    }
    if (r.chunks.length > 0) {
      s += en ? "\n\n## Possibly relevant material (from earlier chats and the user's documents and notes; for reference only)"
        : "\n\n## 可能相关的资料（来自以前的对话、用户的文档和笔记，仅供参考）";
      r.chunks.forEach((c, i) => {
        const src = en
          ? (c.chunk.source === "document" ? `document "${c.chunk.title}"` : c.chunk.source === "note" ? `note "${c.chunk.title}"` : c.chunk.title)
          : (c.chunk.source === "document" ? `文档「${c.chunk.title}」` : c.chunk.source === "note" ? `笔记「${c.chunk.title}」` : c.chunk.title);
        s += en ? `\n[${i + 1}] Source: ${src}, ${ymd(c.chunk.created, tz)}\n${c.chunk.content}`
          : `\n[${i + 1}] 来源：${src}，${ymd(c.chunk.created, tz)}\n${c.chunk.content}`;
      });
    }
    if (s) {
      s += en ? "\n\nWork memories into your answer naturally; don't recite them one by one. If a memory conflicts with what the user just said, go with the user. Use memory_search when you need more."
        : "\n\n使用记忆时自然地融入回答，不要逐条复述；记忆和用户刚说的话冲突时以用户为准。需要更多信息时可以用 memory_search。";
    }
    return s;
  }

  // MARK: 修改记忆

  /// 执行一批修改并记录，返回给用户看的摘要
  async apply(ops: MemoryOp[], batch: string = newBatch(), conv: string | null, note: string): Promise<string[]> {
    this.ensureLoaded();
    note = trError(this.lang, note); // 修改记录里的说明（「手动添加」「从对话「…」中提取」等）
    const summary: string[] = [];
    const e = await this.embedder();
    const sig = e?.signature ?? null;
    const embedOne = async (t: string): Promise<Float32Array | null> => {
      if (!e) return null;
      try { return await e.embedOne(t); } catch { return null; }
    };
    let coreCount = this.memories.filter((m) => m.core).length;
    for (const op of ops) {
      switch (op.op) {
        case "add": {
          const content = op.content ?? "";
          if (!content) continue;
          const v = await embedOne(content);
          // 和已有记忆几乎一样的不重复添加
          if (v && [...this.memoryVectors.values()].some((x) => VectorMath.dot(x, v) > 0.95)) continue;
          if (this.memories.some((m) => m.content === content)) continue;
          const now = Date.now();
          const m: MemoryItem = {
            id: crypto.randomUUID().slice(0, 8).toLowerCase(), content, category: op.category ?? "其他", core: false,
            sourceConv: conv, created: now, updated: now,
          };
          if (op.core === true && coreCount < 20) { m.core = true; coreCount++; }
          this.db.upsert(m, v, sig);
          this.db.log(batch, "add", m.id, null, m, note);
          this.memories.unshift(m);
          if (v) this.memoryVectors.set(m.id, v);
          summary.push(this.t("新增「{content}」", { content }));
          break;
        }
        case "update": {
          const id = op.id;
          const i = id ? this.memories.findIndex((m) => m.id === id) : -1;
          if (!id || i < 0) continue;
          const before = this.memories[i];
          const m: MemoryItem = { ...before };
          if (op.content) m.content = op.content;
          if (op.category != null) m.category = op.category;
          // 核心资料最多 20 条
          if (op.core != null && op.core !== m.core && (!op.core || coreCount < 20)) {
            m.core = op.core;
            coreCount += op.core ? 1 : -1;
          }
          if (m.content === before.content && m.category === before.category && m.core === before.core) continue;
          m.updated = Date.now();
          let v = this.memoryVectors.get(id) ?? null;
          if (m.content !== before.content) v = await embedOne(m.content);
          const cur = this.memories.findIndex((x) => x.id === id);
          if (cur < 0) continue; // 等向量的时候被删了
          this.db.upsert(m, v, v ? sig : null);
          this.db.log(batch, "update", id, before, m, note);
          this.memories[cur] = m;
          if (v) this.memoryVectors.set(id, v); else this.memoryVectors.delete(id);
          summary.push(m.content !== before.content ? this.t("修改「{before}」→「{after}」", { before: before.content, after: m.content }) : this.t("调整「{content}」", { content: m.content }));
          break;
        }
        case "delete": {
          const id = op.id;
          const i = id ? this.memories.findIndex((m) => m.id === id) : -1;
          if (!id || i < 0) continue;
          const before = this.memories[i];
          this.db.deleteMemory(id);
          this.db.log(batch, "delete", id, before, null, note + (op.reason ? `${this.lang === "en" ? ": " : "："}${op.reason}` : ""));
          this.memories.splice(i, 1);
          this.memoryVectors.delete(id);
          summary.push(this.t("删除「{content}」", { content: before.content }));
          break;
        }
        default:
          continue;
      }
    }
    if (summary.length > 0) this.deps.changed();
    return summary;
  }

  async add(content: string, category = "其他", core = false, conv: string | null = null, note = "手动添加"): Promise<MemoryItem | null> {
    await this.apply([{ op: "add", content, category, core }], undefined, conv, note);
    return this.memories.find((m) => m.content === content) ?? null;
  }

  async update(id: string, content?: string | null, category?: string | null, core?: boolean | null, note = "手动修改"): Promise<boolean> {
    return (await this.apply([{ op: "update", id, content, category, core }], undefined, null, note)).length > 0;
  }

  async delete(id: string, note = "手动删除"): Promise<boolean> {
    return (await this.apply([{ op: "delete", id }], undefined, null, note)).length > 0;
  }

  getMemory(id: string): MemoryItem | null {
    this.ensureLoaded();
    return this.memories.find((m) => m.id === id) ?? null;
  }

  /// 撤销一批修改（反向执行，按相反顺序）
  async undo(batch: string): Promise<number> {
    this.ensureLoaded();
    const entries = this.db.logs(1000).filter((e) => e.batch === batch && !e.undone);
    const e = await this.embedder();
    const sig = e?.signature ?? null;
    for (const entry of entries) { // logs 已按时间倒序
      switch (entry.action) {
        case "add":
          this.db.deleteMemory(entry.memoryID);
          break;
        case "update":
        case "delete":
          if (entry.before) {
            let v: Float32Array | null = null;
            if (e) { try { v = await e.embedOne(entry.before.content); } catch { v = null; } }
            this.db.upsert(entry.before, v, v ? sig : null);
          }
          break;
      }
    }
    this.db.markUndone(batch);
    this.reloadFromDB();
    this.deps.changed();
    return entries.length;
  }

  logs(limit = 300): MemoryLogEntry[] {
    return this.db.logs(limit);
  }

  pending(): PendingOp[] {
    this.ensureLoaded();
    return this.db.pending().map((p) => ({ ...p, detail: this.describe(p.op) }));
  }

  async approve(pendingId: string): Promise<boolean> {
    const p = this.db.pending().find((x) => x.id === pendingId);
    if (!p) return false;
    await this.apply([p.op], p.batch, p.convID, "确认后保存");
    this.db.removePending(p.id);
    this.deps.changed();
    return true;
  }

  reject(pendingId: string): boolean {
    const p = this.db.pending().find((x) => x.id === pendingId);
    if (!p) return false;
    this.db.removePending(p.id);
    this.deps.changed();
    return true;
  }

  /// 待确认条目的说明（update / delete 显示原内容）
  describe(op: MemoryOp): string {
    const old = (op.id ? this.memories.find((m) => m.id === op.id)?.content : undefined) ?? "（已不存在）";
    switch (op.op) {
      case "add": return `新增：${op.content ?? ""}`;
      case "update": return `修改：${old}\n→ ${op.content ?? old}`;
      default: return `删除：${old}` + (op.reason ? `\n原因：${op.reason}` : "");
    }
  }

  // MARK: 每轮对话后

  /// 对话一轮结束后在后台：提取记忆、把这一轮存进对话知识库、把新文档存进文档知识库。
  /// title 可选：不传时按 iOS 的规则从第一条用户消息推出对话标题
  /// untrusted：这一轮读取过网页、搜索结果等外部内容。此时提取出的记忆一律先进待确认列表，防止外部内容里夹带的指令被写成长期记忆
  afterTurn(convId: string, messages: ChatMessage[], title?: string, opts: { untrusted?: boolean } = {}): Promise<void> {
    const msgs = [...messages];
    const t = title?.trim() || deriveTitle(msgs);
    return this.enqueue(async () => {
      this.ensureLoaded();
      const st = this.settings;
      if (st.autoMemory) await this.extract(convId, t, msgs, !!opts.untrusted);
      if (st.indexConversations) await this.indexLastExchange(convId, t, msgs);
      await this.indexNewDocuments(convId, msgs);
      // 之前向量化失败的，顺便补上
      if (this.memories.some((m) => !this.memoryVectors.has(m.id)) || this.chunks.some((c) => !this.chunkVectors.has(c.id))) {
        await this.ensureEmbeddings();
      }
    });
  }

  private lastExchange(messages: ChatMessage[]): { user: ChatMessage; reply: string } | null {
    let ui = -1;
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") { ui = i; break; }
    if (ui < 0) return null;
    const reply = messages.slice(ui + 1).filter((m) => m.role === "assistant" && !m.isNote)
      .map((m) => m.text).filter((t) => t).join("\n");
    return { user: messages[ui], reply };
  }

  private async extract(convId: string, title: string, messages: ChatMessage[], untrusted = false): Promise<void> {
    const ex = this.lastExchange(messages);
    if (!ex) return;
    const { user, reply } = ex;
    const u = user.text.trim();
    if (cpLen(u) < 2) return;
    const tz = this.tz;

    // 前两轮作为上下文
    const convMsgs = messages.filter((m) => (m.role === "user" || m.role === "assistant") && !m.isNote && m.text);
    const prior = convMsgs.slice(0, Math.max(0, convMsgs.length - 2)).slice(-4)
      .map((m) => `${m.role === "user" ? "用户" : "助理"}：${cpPrefix(m.text, 600)}`).join("\n");
    const related = (await this.search(u + "\n" + cpPrefix(reply, 500),
      { scope: "memories", limit: 30, includeCore: true, useRerank: false })).hits;
    const existing: MemoryItem[] = this.memories.filter((m) => m.core);
    for (const h of related) if (h.memory && !existing.some((x) => x.id === h.memory!.id)) existing.push(h.memory);

    let input = `当前时间：${displayDate(Date.now(), tz)}\n\n## 已有的相关记忆\n`;
    input += existing.length === 0 ? "（无）" : existing.map((m) => line(m, tz)).join("\n");
    if (prior) input += `\n\n## 之前的对话（仅作上下文）\n${prior}`;
    input += `\n\n## 最近一轮对话\n用户：${u}`;
    const atts = user.attachments ?? [];
    if (atts.length > 0) input += `\n（附件：${atts.map((a) => a.filename).join("、")}）`;
    input += `\n助理：${cpPrefix(reply, 3000)}`;

    try {
      const out = await this.complete(extractSystem + this.contentLanguage(), input);
      const ops = parseOps(out);
      if (!ops || ops.length === 0) return;
      const batch = newBatch();
      const st = this.settings;
      if (st.confirmMemory || untrusted) {
        this.db.addPending(ops, batch, convId);
        if (st.notifyMemoryInChat || untrusted) {
          this.deps.note(convId, untrusted
            ? this.t("这一轮读取过网页等外部内容，为防止其中夹带的信息被直接写进记忆，有 {n} 条记忆等待你确认（设置 > 记忆）。", { n: ops.length })
            : this.t("有 {n} 条记忆等待确认，到 设置 > 记忆 中查看。", { n: ops.length }));
        }
        this.deps.changed();
      } else {
        const summary = await this.apply(ops, batch, convId, `从对话「${title}」中提取`);
        if (summary.length > 0 && st.notifyMemoryInChat) {
          this.deps.note(convId, this.t("已更新记忆：{summary}（可在 设置 > 记忆 > 修改记录 中撤销）", { summary: summary.join(this.lang === "en" ? "; " : "；") }));
        }
      }
      this.lastError = null;
    } catch (err) {
      this.lastError = `提取记忆失败：${errText(err)}`;
    }
  }

  // MARK: 对话知识库

  private exchangeChunk(convId: string, title: string, user: ChatMessage, reply: string): KnowledgeChunk | null {
    const u = user.text.trim();
    if (!u && !reply) return null;
    let content = `用户：${cpPrefix(u, 800)}`;
    const atts = user.attachments ?? [];
    if (atts.length > 0) content += `（附件：${atts.map((a) => a.filename).join("、")}）`;
    content += `\n助理：${cpPrefix(reply, 1600)}`;
    return {
      id: user.id, source: "conversation", sourceID: convId, convID: convId, title: `对话「${title}」`,
      content, context: "", ord: 0, created: user.createdAt,
    };
  }

  private async indexLastExchange(convId: string, title: string, messages: ChatMessage[]): Promise<void> {
    const ex = this.lastExchange(messages);
    if (!ex) return;
    const c = this.exchangeChunk(convId, title, ex.user, ex.reply);
    if (c) await this.insert([c]);
  }

  needsConversationBackfill(): boolean {
    return this.db.meta("conversations.indexed") == null;
  }

  /// 把所有历史对话存进知识库（第一次启用时，或手动重建）
  backfillConversations(convs: { id: string; title: string; messages: ChatMessage[] }[]): Promise<void> {
    return this.enqueue(async () => {
      this.ensureLoaded();
      const all: KnowledgeChunk[] = [];
      for (const conv of convs) {
        const msgs = conv.messages;
        msgs.forEach((m, i) => {
          if (m.role !== "user") return;
          let end = msgs.findIndex((x, j) => j > i && x.role === "user");
          if (end < 0) end = msgs.length;
          const reply = msgs.slice(i + 1, end).filter((x) => x.role === "assistant" && !x.isNote)
            .map((x) => x.text).filter((t) => t).join("\n");
          const c = this.exchangeChunk(conv.id, conv.title, m, reply);
          if (c) all.push(c);
        });
      }
      this.status = `正在整理历史对话（${all.length} 段）`;
      for (let i = 0; i < all.length; i += 64) await this.insert(all.slice(i, i + 64));
      this.db.setMeta("conversations.indexed", "1");
      this.status = null;
      this.deps.changed();
    });
  }

  private async insert(cs: KnowledgeChunk[]): Promise<void> {
    if (cs.length === 0) return;
    let vectors: (Float32Array | null)[] = cs.map(() => null);
    const e = await this.embedder();
    if (e) {
      try {
        vectors = await e.embed(cs.map(embedText));
      } catch (err) {
        this.lastError = `向量化失败，稍后会自动补上：${errText(err)}`;
      }
    }
    const sig = e?.signature ?? null;
    this.db.insertChunks(cs, vectors, sig);
    const ids = new Set(cs.map((c) => c.id));
    this.chunks = this.chunks.filter((c) => !ids.has(c.id)).concat(cs);
    cs.forEach((c, i) => {
      const v = vectors[i];
      if (v && sig === this.loadedSig) this.chunkVectors.set(c.id, v); else this.chunkVectors.delete(c.id);
    });
    this.deps.changed();
  }

  // MARK: 文档知识库

  private async indexNewDocuments(convId: string, messages: ChatMessage[]): Promise<void> {
    const user = [...messages].reverse().find((m) => m.role === "user");
    if (!user) return;
    for (const a of user.attachments ?? []) {
      if (a.kind === "image") continue;
      if (this.db.hasChunks(a.id)) continue;
      await this.indexDocument(a, convId);
    }
  }

  /// 客户端上传文件后立即入库（排队执行）
  queueDocument(a: Pick<Attachment, "id" | "filename" | "textKey">, convId: string | null = null): Promise<void> {
    return this.enqueue(async () => {
      this.ensureLoaded();
      if (this.db.hasChunks(a.id)) return;
      await this.indexDocument(a, convId);
    });
  }

  async indexDocument(a: Pick<Attachment, "id" | "filename" | "textKey">, convId: string | null): Promise<void> {
    if (!a.textKey) return;
    let text: string | null = null;
    try {
      text = await this.deps.readText(a.textKey);
    } catch (err) {
      this.lastError = `读取「${a.filename}」失败：${errText(err)}`;
      return;
    }
    if (!text || cpLen(text) < 50) return;
    const pieces = chunkText(text);
    this.status = `正在把「${a.filename}」加入知识库`;
    const now = Date.now();
    const cs: KnowledgeChunk[] = pieces.map((p, i) => ({
      id: crypto.randomUUID().toUpperCase(), source: "document", sourceID: a.id, convID: convId, title: a.filename,
      content: p, context: "", ord: i, created: now,
    }));
    // 上下文增强：先概括全文，再给每一段写一句说明（并发 4 个）
    if (this.settings.contextualDocs && cs.length > 1) {
      let summary = "";
      try {
        summary = await this.complete(docSummarySystem, `文档：${a.filename}\n\n${cpPrefix(text, 30000)}`);
      } catch { summary = ""; }
      const contexts = cs.map(() => "");
      for (let start = 0; start < cs.length; start += 4) {
        this.status = `正在分析「${a.filename}」${start}/${cs.length}`;
        const group: Promise<void>[] = [];
        for (let i = start; i < Math.min(start + 4, cs.length); i++) {
          const prev = i > 0 ? cpSuffix(cs[i - 1].content, 300) : "";
          const input = `文档：${a.filename}\n文档概要：${summary}\n\n上一段结尾：${prev}\n\n本段：\n${cs[i].content}`;
          group.push(this.complete(chunkContextSystem, input).then(
            (c) => { contexts[i] = c.trim(); }, () => { contexts[i] = ""; }));
        }
        await Promise.all(group);
      }
      cs.forEach((c, i) => { c.context = cpPrefix(contexts[i], 400); });
    }
    for (let i = 0; i < cs.length; i += 32) await this.insert(cs.slice(i, i + 32));
    this.status = null;
  }

  /// 笔记加入知识库：整篇替换这篇笔记以前的片段。笔记经常修改，不做逐段的上下文增强（省模型调用），
  /// 每段前面带上笔记路径，检索时能看出出处
  indexNote(id: string, path: string, text: string): Promise<void> {
    return this.enqueue(async () => {
      this.ensureLoaded();
      this.db.deleteChunks(id);
      this.chunks = this.chunks.filter((c) => c.sourceID !== id);
      const body = text.replace(/^---\n[\s\S]*?\n---\n?/, "").trim(); // 去掉 frontmatter
      if (cpLen(body) >= 20) {
        const title = path.replace(/\.md$/i, "");
        const now = Date.now();
        const cs: KnowledgeChunk[] = chunkText(body).map((p, i) => ({
          id: crypto.randomUUID().toUpperCase(), source: "note", sourceID: id, convID: null, title,
          content: p, context: `笔记：${title}`, ord: i, created: now,
        }));
        for (let i = 0; i < cs.length; i += 32) await this.insert(cs.slice(i, i + 32));
      }
      this.deps.changed();
    });
  }

  deleteNote(id: string): void {
    void this.enqueue(async () => {
      this.ensureLoaded();
      this.db.deleteChunks(id);
      this.chunks = this.chunks.filter((c) => c.sourceID !== id);
    });
  }

  deleteDocument(id: string): void {
    this.ensureLoaded();
    this.db.deleteChunks(id);
    this.chunks = this.chunks.filter((c) => c.sourceID !== id);
    this.deps.changed();
  }

  documents(): DocumentSummary[] {
    return this.db.documents();
  }

  forgetConversation(convId: string): void {
    void this.enqueue(async () => {
      this.ensureLoaded();
      this.db.deleteConversationChunks(convId);
      this.chunks = this.chunks.filter((c) => !(c.convID === convId && c.source === "conversation"));
      this.deps.changed();
    });
  }

  // MARK: 定期整理

  lastConsolidation(): number | null {
    const meta = Number(this.db.meta("consolidate.at") ?? NaN);
    const fromSettings = this.settings.lastConsolidation;
    const vals = [Number.isFinite(meta) ? meta : null, fromSettings].filter((x): x is number => typeof x === "number");
    return vals.length ? Math.max(...vals) : null;
  }

  async consolidateIfDue(): Promise<void> {
    this.ensureLoaded();
    const vocab = this.refreshVocabularyIfNeeded();
    const st = this.settings;
    if (!st.dailyConsolidate || this.memories.length < 10) { await vocab; return; }
    const last = this.lastConsolidation();
    if (last != null && Date.now() - last < 20 * DAY_H) { await vocab; return; }
    await Promise.all([vocab, this.consolidate()]);
  }

  consolidate(): Promise<void> {
    return this.enqueue(async () => {
      this.ensureLoaded();
      if (this.memories.length === 0) return;
      const tz = this.tz;
      this.status = "正在整理记忆…";
      const batch = newBatch();
      // 按类别分组，每组最多 150 条，避免单次输入过长
      const byCat = new Map<string, MemoryItem[]>();
      for (const m of this.memories) {
        const g = byCat.get(m.category) ?? [];
        g.push(m);
        byCat.set(m.category, g);
      }
      const groups: MemoryItem[][] = [];
      for (const g of byCat.values()) for (let i = 0; i < g.length; i += 150) groups.push(g.slice(i, i + 150));
      const coreList = this.memories.filter((m) => m.core).map((m) => line(m, tz)).join("\n");
      const all: string[] = [];
      let pendingAdded = 0;
      for (const g of groups) {
        const input = `当前时间：${displayDate(Date.now(), tz)}\n\n## 当前的核心资料（供参考）\n${coreList}\n\n## 待整理的记忆\n`
          + g.map((m) => line(m, tz)).join("\n");
        try {
          const out = await this.complete(consolidateSystem + this.contentLanguage(), input);
          const ops = parseOps(out);
          if (!ops || ops.length === 0) continue;
          if (this.settings.confirmMemory) {
            this.db.addPending(ops, batch, null);
            pendingAdded += ops.length;
          } else {
            all.push(...(await this.apply(ops, batch, null, "定期整理")));
          }
        } catch (err) {
          this.lastError = `整理记忆失败：${errText(err)}`;
        }
      }
      this.db.setMeta("consolidate.at", String(Date.now()));
      if (all.length > 0) {
        this.status = `整理完成：${all.length} 处修改`;
        this.statusUntil = Date.now() + 4000;
      } else {
        this.status = null;
      }
      if (pendingAdded > 0 || all.length > 0) this.deps.changed();
    });
  }

  // MARK: 语音识别热词

  private loadVocabulary(): void {
    const s = this.db.meta("speech.vocab");
    if (!s) return;
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) this.speechVocabulary = arr.filter((x): x is string => typeof x === "string");
    } catch { /* 忽略 */ }
  }

  private saveVocabulary(terms: string[]): void {
    this.speechVocabulary = terms;
    this.db.setMeta("speech.vocab", JSON.stringify(terms));
    this.db.setMeta("speech.vocab.at", String(Date.now()));
    this.deps.changed();
  }

  vocabulary(): string[] {
    this.ensureLoaded();
    return [...this.speechVocabulary];
  }

  /// 识别时用的提示词：自定义热词在前，记忆热词在后，去重
  speechHints(limit = 100): string[] {
    const st = this.settings;
    if (!st.speechUseMemory) return [];
    this.ensureLoaded();
    const seen = new Set<string>();
    const out: string[] = [];
    for (const w of [...st.speechCustomTerms, ...this.speechVocabulary]) {
      const k = w.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(w);
      if (out.length >= limit) break;
    }
    return out;
  }

  /// 没有词表，或者记忆有了明显变化时重新生成
  refreshVocabularyIfNeeded(): Promise<void> {
    this.ensureLoaded();
    if (!this.settings.speechUseMemory || this.memories.length < 3) return Promise.resolve();
    const at = Number(this.db.meta("speech.vocab.at") ?? NaN);
    if (!Number.isFinite(at)) return this.refreshVocabulary();
    const changed = this.memories.filter((m) => m.updated > at).length;
    if (changed >= 5 || (changed > 0 && Date.now() - at > 12 * DAY_H)) return this.refreshVocabulary();
    return Promise.resolve();
  }

  refreshVocabulary(): Promise<void> {
    return this.enqueue(async () => {
      this.ensureLoaded();
      if (this.memories.length === 0) { this.saveVocabulary([]); return; }
      // 核心资料优先，其余按更新时间，最多 400 条
      const input = [...this.memories]
        .sort((a, b) => (Number(b.core) - Number(a.core)) || (b.updated - a.updated))
        .slice(0, 400).map((m) => m.content).join("\n");
      try {
        const out = await this.complete(vocabSystem, input);
        const terms = parseTerms(out);
        if (!terms) {
          this.lastError = "生成语音热词失败：模型输出无法解析";
          return;
        }
        this.saveVocabulary(terms);
      } catch (err) {
        this.lastError = `生成语音热词失败：${errText(err)}`;
      }
    });
  }

  // MARK: 统计 / 清空

  indexedRatio(): string {
    this.ensureLoaded();
    const total = this.memories.length + this.chunks.length;
    const done = this.memories.filter((m) => this.memoryVectors.has(m.id)).length
      + this.chunks.filter((c) => this.chunkVectors.has(c.id)).length;
    return total === 0 ? "—" : `${done}/${total}`;
  }

  /// GET /api/memory 的内容
  snapshot() {
    this.ensureLoaded();
    return {
      memories: [...this.memories],
      pending: this.pending(),
      documents: this.documents(),
      conversationChunks: this.chunks.filter((c) => c.source === "conversation").length,
      indexed: this.indexedRatio(),
      vocabulary: [...this.speechVocabulary],
      status: this.status && trError(this.lang, this.status),
      lastError: this.lastError && trError(this.lang, this.lastError),
      lastConsolidation: this.lastConsolidation(),
    };
  }

  wipe(memories: boolean, knowledge: boolean): void {
    this.ensureLoaded();
    this.db.wipe(memories, knowledge);
    if (memories) this.saveVocabulary([]);
    this.reloadFromDB();
    this.deps.changed();
  }

  // MARK: 工具

  tools(): AgentToolDef[] {
    const tz = () => this.tz;
    return [
      {
        name: "memory_search",
        description: "搜索用户的记忆、以前的对话和用户发过的文档。系统已自动附上最相关的几条；需要更多细节、查找以前聊过的内容或文档原文时再用。",
        schema: Schema.object({
          query: Schema.string("要找什么，用一句完整的话描述效果最好"),
          scope: Schema.enumString(["all", "memories", "conversations", "documents"], "范围：all 全部（默认）、memories 记忆、conversations 以前的对话、documents 文档"),
          limit: Schema.number("返回条数，默认 8，最多 20"),
        }, ["query"]),
        where: "server",
        run: async (args) => {
          const q = argString(args, "query");
          if (!q) throw new ToolError("query 为空");
          const s = argString(args, "scope") ?? "all";
          const scope: SearchScope = (["all", "memories", "conversations", "documents"] as const).find((x) => x === s) ?? "all";
          const limit = Math.min(Math.max(Math.trunc(argNumber(args, "limit") ?? 8), 1), 20);
          const { hits, degraded } = await this.search(q, { scope, limit });
          if (hits.length === 0) return { text: "没有找到相关内容。" };
          let out = degraded ? `（${degraded}）\n` : "";
          hits.forEach((h, i) => {
            if (h.memory) {
              out += `\n${i + 1}. [记忆] ` + line(h.memory, tz());
            } else if (h.chunk) {
              const c = h.chunk;
              const src = c.source === "document" ? `文档「${c.title}」` : c.source === "note" ? `笔记「${c.title}」` : c.title;
              out += `\n${i + 1}. [${src}，${ymd(c.created, tz())}]\n${c.content}`;
            }
            out += `\n   相关度：${h.score.toFixed(2)}`;
          });
          return { text: out };
        },
      },
      {
        name: "memory_save",
        description: "保存一条关于用户的长期记忆。系统会在每轮对话后自动提取记忆，通常不需要手动调用；用户明确要求「记住……」时使用。",
        schema: Schema.object({
          content: Schema.string("要记住的内容，一句话，用第三人称「用户……」"),
          category: Schema.enumString(MEMORY_CATEGORIES, "类别"),
          core: Schema.boolean("是否为核心资料（几乎每次对话都用得上的基本信息）"),
        }, ["content"]),
        where: "server",
        run: async (args, ctx) => {
          const c = argString(args, "content") ?? "";
          if (!c) throw new ToolError("content 为空");
          const m = await this.add(c, argString(args, "category") ?? "其他", argBool(args, "core") ?? false,
            ctx?.convId ?? null, "助理按用户要求保存");
          return { text: m ? `已记住（id: ${m.id}）` : "已有相同的记忆，没有重复保存。" };
        },
      },
      {
        name: "memory_update",
        description: "修改一条已有的记忆（例如用户纠正了信息）。",
        schema: Schema.object({
          id: Schema.string("记忆 id"),
          content: Schema.string("修改后的完整内容"),
          category: Schema.enumString(MEMORY_CATEGORIES, "类别"),
          core: Schema.boolean("是否为核心资料"),
        }, ["id"]),
        where: "server",
        run: async (args) => {
          const ok = await this.update(argString(args, "id") ?? "", argString(args, "content"), argString(args, "category"),
            argBool(args, "core"), "助理按用户要求修改");
          return { text: ok ? "已修改" : "没有找到该记忆，或者内容没有变化" };
        },
      },
      {
        name: "memory_delete",
        description: "删除一条记忆（用户要求忘掉，或信息已经不对）。",
        schema: Schema.object({ id: Schema.string("记忆 id") }, ["id"]),
        where: "server",
        run: async (args) => {
          const ok = await this.delete(argString(args, "id") ?? "", "助理按用户要求删除");
          return { text: ok ? "已删除" : "没有找到该记忆" };
        },
      },
    ];
  }

  handleHTTP(req: Request, subpath: string): Promise<Response> {
    return handleMemoryHTTP(this, req, subpath);
  }
}

function hit(id: string, kind: "memory" | "chunk", text: string, payload: { memory?: MemoryItem; chunk?: KnowledgeChunk }, vector: number): SearchHit {
  return { id, kind, ...payload, text, vector, keyword: 0, fused: 0, rerank: null, score: 0 };
}
