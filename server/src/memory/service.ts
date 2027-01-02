import { dailyPackScope } from "../org/packScope";
import { available, PERSONAL_DOCUMENT_VECTORS, vectorParts } from "../rag/budget";
import { isChatUpload } from "../attach/keys";
import { lazyService } from "../lazyService";
import { Schema, ToolError, argBool, argNumber, argString, type AgentToolDef } from "../tool";
import type { Attachment, ChatMessage, UserConfig } from "../types";
import { MemoryDB } from "./db";
import { orderPersonalHits } from "./rerank";
import {
  MEMORY_CATEGORIES, embedText, emptyRecall, isExpired, isKnowledge,
  type DocumentSummary, type KnowledgeChunk, type MemoryItem, type MemoryLogEntry, type MemoryOp, type PagePreview,
  type PageSuggestion, type PendingOp, type SpeechFix, type Recall, type SearchHit, type SearchScope,
  type ClientOp, type ClientOpResult, type MemoryMirror, type NoteSuggestions, type SuggestionSummary,
} from "./model";
import {
  chunkContextSystem, chunkText, consolidateSystem, cpLen, cpPrefix, cpSuffix, deriveSystem, displayDate, docSummarySystem,
  expiresAt, extractSystem, line, migrateSystem, pageSuggestion, parseExtraction, parseItems, parseMigration, parseOps, parseTerms, vocabSystem, ymd,
} from "./prompts";
import { editCandidates, editFixesInput, editFixesSystem, parseEditFixes } from "./speechEdits";
import {
  applyToSection, deriveInput, isEntity, pageAnchors, pageName, sectionHash, sectionText, type MemoryNotes, type NotePage,
} from "./pages";
import { canonicalType } from "../notes/pagetypes";
import { FOLDER_NAMES } from "../notes/lang";
import { noteSettings } from "../notes/template";
import {
  EmbeddingClient, KeywordScorer, RerankClient, RetrievalHTTP, VectorMath, activeService, embeddingSignature,
} from "./retrieval";
import { handleMemoryHTTP } from "./routes";

import { identifiers, exactHits, rrf, rerankPool } from "../rag/lexical";
import { span } from "../profile";

/// 每轮对话前自动召回最多等多久（毫秒）
const RECALL_BUDGET = 4000;
import { langOf, tr, trError, type Lang } from "../i18n";

type ReadScope = { convId: string; uploads: ReadonlySet<string> };

// 召回只给出索引片段。只有当前对话仍持有的上传件才提供精读入口。
function readHint(c: KnowledgeChunk, scope?: ReadScope) {
  if (c.source === "note") return ` · note_read(path=${JSON.stringify(c.title)})`;
  if (c.source === "document" && scope && c.convID === scope.convId && scope.uploads.has(c.sourceID))
    return ` · read_attachment(attachment_id=${JSON.stringify(c.sourceID)})`;
  return "";
}

export interface MemoryDeps {
  experimentalQwenIndex?: boolean;
  experimentalChunkWindow?: boolean;
  experimentalIndexedCounts?: boolean;
  // Only the isolated synthetic worker supplies both properties.
  experimentalIndexSnapshot?: string;
  experimentalIndexDigest?: (bytes:Uint8Array)=>string;
  sql: SqlStorage;
  config(): UserConfig;
  secret(key: string): Promise<string>;
  /** 用记忆整理模型（settings.memoryProviderID，否则当前服务商）做一次无工具的补全，返回文本 */
  complete(system: string, user: string): Promise<string>;
  /** 读取 R2 里附件提取出的文字 */
  readText(key: string): Promise<string | null>;
  attachments?(convId: string): Attachment[];
  transaction?(work: () => void): void;
  /** 给某个对话追加一条提示消息（isNote），convId 为 null 时只广播 memory_changed */
  note(convId: string | null, text: string): void;
  /** 记忆数据变化，通知在线客户端刷新 */
  changed(): void;
  timeZone(): string;
  /// 笔记库（知识缓存的来源、页面修改建议写到哪）；没有时这两项功能不可用
  notes?: () => MemoryNotes | null;
  /// 让后台（DO alarm）不晚于 at 唤醒一次，调用 runDue()（知识缓存的防抖提炼）
  wakeAt?: (at: number) => void;
  /// 页面修改建议有变化（新增、确认、忽略、修改，或目标页面改了内容）：noteIds 是受影响的笔记，summary 是各页面现在的条数。
  /// agent.ts 广播 note_suggestions_changed，打开着这些页面的客户端重新拉建议，笔记列表更新小圆点
  suggestionsChanged?: (noteIds: string[], summary: SuggestionSummary) => void;
  /// 表格（记录建议）：对话里提到、该记进某张表但助理没有写的，提取时一起看出来，交给表格等用户确认
  tables?: () => MemoryTables | null;
}

/// 记忆提取用到的表格功能（TablesService 实现）
export interface MemoryTables {
  /// 有哪些表、名字出现在这段文字里的行；没有表格时为空串
  extractContext(text: string): string;
  /// 交出提取到的记录（逐条校验、去重）。direct 时直接写进表格，否则留作建议等确认。返回写了的表和加了建议的表
  suggestRows(list: Record<string, unknown>[], meta: { source: string; conv: string | null; direct?: boolean }): { written: { id: string; name: string }[]; queued: { id: string; name: string }[] };
}

/// 这一轮里助理自己改过表格的工具：改过就不再提记录建议（免得重复）
const TABLE_WRITE_TOOLS = new Set(["table_insert", "table_update", "table_delete_rows", "table_import", "table_create", "table_alter"]);

/// 知识缓存的参数（docs/memory-cache.md「已定的参数」）
export const KNOWLEDGE = {
  /// 一篇笔记停止编辑多久后重新提炼
  deriveDelayMs: 120_000,
  /// 知识缓存总量上限
  maxItems: 300,
  /// 多少天没用到就淘汰
  evictDays: 30,
  /// 过去 7 天 note_read 读过几次的实体页补进缓存
  hotReads: 3,
};

export interface SearchOptions {
  localOnly?: boolean;
  signal?: AbortSignal;
  scope?: SearchScope;
  limit?: number;
  excludeConv?: string | null;
  includeCore?: boolean;
  useRerank?: boolean;
  /// 召回时为 true：来源正在更新的知识缓存也参与排名（换成指引行，不交给模型）
  includeStale?: boolean;
  /// 向量、重排各自最多等多久（毫秒）；超时就不用这一步的结果，退回关键词 / 融合排序，不让整次检索卡住
  stageTimeoutMs?: { embed: number; rerank: number };
}

/// 助理调用 memory_search 时每一步的时限：外部向量、重排服务慢时，工具照样在几秒内返回关键词结果
export const TOOL_SEARCH_TIMEOUT = { embed: 5000, rerank: 6000 };
const RERANK_BREAKER_THRESHOLD = 2;
const RERANK_BREAKER_MS = 60_000;

function stageSignal(outer: AbortSignal | undefined, ms: number | undefined): AbortSignal | undefined {
  if (!ms) return outer;
  const t = AbortSignal.timeout(ms);
  return outer ? AbortSignal.any([outer, t]) : t;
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
  /// 对话后提取出的页面修改、表格记录直接写进去（默认直接写；关掉后先放着等确认）
  pageEditsDirect: boolean;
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
    pageEditsDirect: s.memoryPageEditsDirect ?? true,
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

/// 页面修改建议没能写进页面（页面不存在等），HTTP 返回 409
export class PageEditError extends Error {}

const newBatch = () => crypto.randomUUID().toUpperCase();
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const termKey = (word: string) => word.normalize("NFKC").toLowerCase();
const DAY_H = 3600 * 1000;
/// 记住多少条拒绝过的识别纠错
const REJECTED_SPEECH_LIMIT = 500;

const memoryKey = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").replace(/[。.]$/, "");
/// 用过企业检索（company_search）的一轮：回答里可能引用了企业资料。这一轮不进个人的对话片段，
/// 也不做记忆提取，后面几轮提取时也不拿它当上下文——和企业问答的历史「不进入个人记忆提取」一致，
/// 撤权后个人库里不会留着企业原文（docs/architecture/organizations.md §8.1）。
export const COMPANY_KNOWLEDGE_TOOLS = new Set(["company_search"]);
/// 去掉用过企业检索的整轮（这条用户消息到下一条用户消息之前的全部消息）
export function withoutCompanyTurns(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let turn: ChatMessage[] = [];
  const flush = () => {
    const scope=turn[0]?.role==="user" ? dailyPackScope(turn[0],"user") : undefined;
    if ((!scope || scope.mode==="personal") && !turn.some((m) => m.companyEvidence || COMPANY_KNOWLEDGE_TOOLS.has(m.toolName ?? "") || m.toolCalls?.some((c) => COMPANY_KNOWLEDGE_TOOLS.has(c.name)))) out.push(...turn);
    turn = [];
  };
  for (const m of messages) {
    if (m.role === "user") flush();
    turn.push(m);
  }
  flush();
  return out;
}
const privateTurn = (s: string) => /(?:不要|请勿|别|禁止)\s*(?:记住|记下|记录|保存|写入记忆|存入记忆)|仅限本轮|本轮不(?:记录|保存|记忆)|\b(?:do not|don['’]t|never) (?:remember|memorize|save this|store this|record this)\b/i.test(s);
const typedSlip = (s: string) => /打字|笔误|typo/i.test(s);
const spokenCorrection = (s: string) => /转写|听写|识别|听错|语音|录音|字幕|\b(?:ASR|transcri(?:pt|ption|bed)|dictation|misheard)\b/i.test(s) && !typedSlip(s);
/// 正文来自语音识别的笔记：会议记录和转写稿（默认的会议文件夹和设置里改过的）、灵感（语音记下的）。
/// 在它旁边的助理侧栏里说「把 X 改成 Y」也算识别纠错
function speechNoteKind(path: string | undefined, config: UserConfig): "meeting" | "inspiration" | null {
  if (!path) return null;
  const under = (folder: string) => !!folder && path.startsWith(folder + "/");
  const meetings = [FOLDER_NAMES.zh.meetings, FOLDER_NAMES.en.meetings, noteSettings(config.settings).meetingFolder];
  if (meetings.some(under)) return "meeting";
  if ([FOLDER_NAMES.zh.inspiration, FOLDER_NAMES.en.inspiration].some(under)) return "inspiration";
  return null;
}

/// 记忆系统：
/// - 记忆库与知识库存在 Durable Object 的 SQLite 里，资料片段按需分页读取
/// - 向量化（Qwen3-Embedding）和重排（Qwen3-Reranker）调用自建服务器
/// - 提取、整理、文档上下文增强调用模型服务商（默认跟随当前服务商）
export class MemoryService {
  private readonly getDB: ReturnType<typeof lazyService<MemoryDB>>;
  private get db() { return this.getDB(); }

  // 检索用的内存索引
  private memories: MemoryItem[] = [];
  private memoryVectors = new Map<string, Float32Array>();
  private loaded = false;
  private localLoad = false;
  /// 内存里的向量对应的向量模型标识；当前配置变了就重新加载
  private loadedSig: string | null = null;

  /// 语音识别热词（从记忆中提取的专有名词）
  private speechVocabulary: string[] = [];
  private _status: string | null = null;
  private statusUntil = 0;
  lastError: string | null = null;

  /// 后台任务串行执行，避免同时改记忆库
  private queue: Promise<void> = Promise.resolve();
  // 这些 Promise 只存在于当前用户对象。清空使尚未执行和在途的旧任务失效，两个范围彼此独立。
  private memoryEpoch = 0;
  private chunkEpoch = 0;
  private backfillEpoch = 0;
  private noteJobs = new Map<string, symbol>();
  private docJobs = new Map<string, symbol>();
  private conversationJobs = new Map<string, Set<symbol>>();

  /// 防抖时长（测试里可以改成 0）
  deriveDelayMs = KNOWLEDGE.deriveDelayMs;
  /// 用户停手多久后从修改里找识别纠错（测试里改短）
  speechEditDelayMs = 180_000;
  /// 重排连续超时熔断状态
  private rerankTimeouts = 0;
  private rerankOpenUntil = 0;

  constructor(private readonly deps: MemoryDeps) {
    // memories 与其余记忆表在同一次初始化中创建。空账号只登录、读配置或召回时无需建表。
    this.getDB = lazyService(() => new MemoryDB(deps.sql,deps.experimentalChunkWindow,
      deps.experimentalIndexSnapshot && deps.experimentalIndexDigest
        ? {owner:deps.experimentalIndexSnapshot, digest:deps.experimentalIndexDigest} : undefined, deps.experimentalIndexedCounts ?? true),
      () => deps.sql.exec("PRAGMA table_info(memories)").toArray().length > 0);
  }

  private get notes(): MemoryNotes | null { return this.deps.notes?.() ?? null; }
  get hasNotes(): boolean { return this.notes != null; }
  get timeZone(): string { return this.tz; }
  private personal(): MemoryItem[] { return this.memories.filter((m) => !isKnowledge(m)); }

  init(): void {
    this.getDB.existing(); // 已有库仍在启动时迁移，写入路径通过 db 自动初始化。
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

  private enqueue(work: () => Promise<void>, propagate = false): Promise<void> {
    const p = this.queue.then(work);
    this.queue = p.catch((e) => {
      this.lastError = errText(e);
      this.status = null;
    });
    return propagate ? p : this.queue;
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
    const frozen = structuredClone(cfg);
    const current = () => {
      const active = this.embeddingConfig();
      if (!active || embeddingSignature(active) !== embeddingSignature(frozen) ||
          active.extraHeaders !== frozen.extraHeaders) throw Error("向量服务已变更");
    };
    return new EmbeddingClient(frozen, await RetrievalHTTP.key(frozen, this.deps.config(), this.deps.secret), current);
  }

  private async reranker(): Promise<RerankClient | null> {
    const config = this.deps.config();
    const cfg = activeService(config, "rerank");
    if (!cfg || !cfg.model.trim()) return null;
    const frozen = structuredClone(cfg);
    const current = () => {
      const active = activeService(this.deps.config(), "rerank");
      if (!active || embeddingSignature(active) !== embeddingSignature(frozen) ||
          active.extraHeaders !== frozen.extraHeaders) throw Error("重排服务已变更");
    };
    return new RerankClient(frozen, await RetrievalHTTP.key(frozen, config, this.deps.secret), current);
  }

  private async complete(system: string, user: string): Promise<string> {
    return this.deps.complete(system, user);
  }

  // MARK: 加载

  /// 第一次用到时从数据库加载；向量模型配置变了就重新加载向量并补算
  private ensureLoaded(): void {
    if (!this.loaded || this.localLoad) {
      this.ensureLoadedTextOnly();
      this.localLoad = false;
      if (this.loadedSig !== this.currentSig()) this.reloadVectors();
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
    const db = this.getDB.existing();
    const rows = db?.allMemories() ?? [];
    this.memories = rows.map((r) => r.item);
    this.memoryVectors = new Map();
    for (const r of rows) if (r.vector && sig && r.sig === sig) this.memoryVectors.set(r.item.id, r.vector);
    this.loadedSig = sig;
  }

  private reloadVectors(): void {
    // 文字也一起重新读，数量通常不大
    this.reloadFromDB();
  }

  /// 给还没有向量（或向量模型已更换）的记忆和片段补算向量
  async ensureEmbeddings(): Promise<void> {
    this.ensureLoadedTextOnly();
    const sig = this.currentSig();
    if (!sig) return;
    if (sig !== this.loadedSig) this.reloadVectors();
    const missingMem = this.memories.filter((m) => !m.stale && !isExpired(m, Date.now()) && !this.memoryVectors.has(m.id));
    const db = this.getDB.existing();
    const stats = db?.chunkStats(sig);
    const total = missingMem.length + (stats ? stats.total - stats.done : 0);
    if (total === 0) return;
    const e = await this.embedder();
    if (!e || e.signature !== sig) return;
    let done = 0;
    try {
      for (let i = 0; i < missingMem.length; i += 64) {
        const active = (m: MemoryItem) => this.memories.includes(m) && !m.stale && !isExpired(m, Date.now());
        const batch = missingMem.slice(i, i + 64).filter(active);
        if (!batch.length) continue;
        this.status = `正在建立索引 ${done}/${total}`;
        const vs = await e.embed(batch.map((m) => m.content), false, undefined, () => {
          if (sig !== this.currentSig() || !batch.every(active)) throw Error("记忆或服务已变更");
        });
        if (this.loadedSig !== sig) return; // 配置中途变了，交给下一次
        batch.forEach((m, j) => {
          const cur = this.memories.find((x) => x.id === m.id);
          if (!cur || cur.content !== m.content) return;
          this.memoryVectors.set(m.id, vs[j]);
          this.db.setMemoryVector(m.id, vs[j], sig);
        });
        done += batch.length;
      }
      let cursor = 0;
      while (db && done < total) {
        const rows = db.missing(sig,cursor);
        if (!rows.length) break;
        cursor = rows.at(-1)!.key;
        const batch = rows.map(r => r.chunk);
        this.status = `正在建立索引 ${done}/${total}`;
        const vs = await e.embed(batch.map(embedText), false, undefined, () => {
          if (sig !== this.currentSig() || batch.some(c => !db.current(c))) throw Error("资料或服务已变更");
        });
        if (this.loadedSig !== sig) return;
        batch.forEach((c, j) => {
          if (db.current(c)) db.setChunkVector(c.id, vs[j], sig);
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
    this.db.resetVectors();
    this.loadedSig = this.currentSig();
    const epoch = this.chunkEpoch;
    return this.enqueue(async () => {
      // Rebuild only documents that still exist in the index. Never re-import
      // deleted documents by enumerating all uploads in the user's history.
      if (this.deps.attachments) {
        const rows = this.deps.sql.exec<{id:string; conv:string; first:string}>(`SELECT source_id AS id,conv_id AS conv,id AS first
          FROM memory_chunks WHERE source='document' AND conv_id IS NOT NULL AND ord=0 ORDER BY conv_id`).toArray();
        let conv: string | undefined, files = new Map<string, Attachment>();
        for (const row of rows) {
          if (epoch !== this.chunkEpoch) return;
          if (conv !== row.conv) {
            conv = row.conv;
            files = new Map(this.deps.attachments(conv).map(a => [a.id, a]));
          }
          const a = files.get(row.id);
          const valid = () => epoch === this.chunkEpoch && !!this.deps.sql.exec(
            "SELECT 1 FROM memory_chunks WHERE id=? AND source='document' AND source_id=?", row.first, row.id).toArray().length;
          if (a && valid()) await this.buildDocument(a, row.conv, valid, true);
        }
      }
      if (epoch !== this.chunkEpoch) return;
      // Notes and documents without an original can also use capacity freed
      // since ingestion. A zero-budget source has no first-part reservation.
      const sql = this.deps.sql;
      const waiting = sql.exec<{source:string;id:string}>(`SELECT source,source_id id FROM memory_chunks
        WHERE ord=0 AND dense=0 AND source IN ('note','document') ORDER BY rowid`).toArray();
      for (const row of waiting) {
        const budget = available(sql,"memory_chunks",PERSONAL_DOCUMENT_VECTORS);
        if (!budget) break;
        const parts = sql.exec<{ord:number;content:string}>(`SELECT ord,content FROM memory_chunks
          WHERE source=? AND source_id=? ORDER BY ord`,row.source,row.id).toArray();
        const chosen = vectorParts(parts.map(p=>p.content),budget);
        sql.exec(`UPDATE memory_chunks SET dense=1 WHERE source=? AND source_id=?
          AND ord IN (SELECT value FROM json_each(?))`,row.source,row.id,JSON.stringify([...chosen].map(i=>parts[i].ord)));
      }
      await this.ensureEmbeddings();
    });
  }

  // MARK: 检索

  /// 混合检索：向量 + 关键词，按排名融合，再交给重排模型精排
  async search(query: string, opts: SearchOptions = {}): Promise<{ hits: SearchHit[]; degraded: string | null }> {
    if (this.invalidating.size > 0) await span("等待页面缓存检查", () => this.settled());
    const first = !this.loaded;
    if (first && opts.localOnly) this.localLoad = true;
    await span("加载记忆和向量", () => opts.localOnly ? this.ensureLoadedTextOnly() : this.ensureLoaded(), () => (first ? "首次，从数据库读" : undefined));
    const scope = opts.scope ?? "all";
    const limit = opts.limit ?? 10;
    const includeCore = opts.includeCore ?? true;
    const useRerank = !opts.localOnly && (opts.useRerank ?? true);
    const excludeConv = opts.excludeConv ?? null;
    opts.signal?.throwIfAborted();
    const db = this.getDB.existing();
    const codes = identifiers(query);
    // A bare identifier has deterministic semantics. If no eligible exact hit
    // exists, or there is any additional text, retain normal hybrid retrieval.
    if (db && !useRerank && codes.length === 1 && query.trim() === codes[0]) {
      const exact: SearchHit[] = [];
      if (scope === "all" || scope === "memories") {
        for (const m of this.memories) {
          if ((!includeCore && m.core) || m.stale || isExpired(m, Date.now()) || !exactHits(codes,m.content)) continue;
          exact.push(hit("m:"+m.id,"memory",m.content,{memory:m},-1));
        }
      }
      if (scope !== "memories") {
        const keys = db.candidates.lexical(query,scope,excludeConv);
        for (const {chunk} of db.chunksByRows(keys,false)) {
          if (exactHits(codes,embedText(chunk))) exact.push(hit("c:"+chunk.id,"chunk",embedText(chunk),{chunk},-1));
        }
      }
      if (exact.length) {
        for (const h of exact) h.keyword = h.fused = h.score = 1;
        return {hits:exact.slice(0,limit),degraded:null};
      }
    }

    let degraded: string | null = null;
    let qvec: Float32Array | null = null;
    const e = opts.localOnly ? null : await this.embedder();
    if (e) {
      const signal = stageSignal(opts.signal, opts.stageTimeoutMs?.embed);
      try {
        qvec = await span("查询向量", () => e.embedOne(query, true, signal, () => {
          if (e.signature !== this.currentSig()) throw Error("服务已变更");
        }));
      } catch (err) {
        degraded = signal?.aborted && !opts.signal?.aborted
          ? `向量服务 ${opts.stageTimeoutMs!.embed / 1000} 秒没有响应，已退回关键词检索`
          : `向量服务不可用，已退回关键词检索（${errText(err)}）`;
      }
    } else if (!opts.localOnly) {
      degraded = "未配置向量服务，只用关键词检索";
    }
    // 查询向量的维度和库里的不一致（例如刚换了模型还没重建完）时，向量分数自然为 -1

    opts.signal?.throwIfAborted();
    const cands: SearchHit[] = [];
    if (scope === "all" || scope === "memories") {
      const now = Date.now();
      for (const m of this.memories) {
        if (!includeCore && m.core) continue;
        if (isExpired(m, now)) continue;
        if (m.stale && !opts.includeStale) continue;
        const v = this.memoryVectors.get(m.id);
        cands.push(hit(`m:${m.id}`, "memory", m.content, { memory: m }, qvec && v ? VectorMath.dot(qvec, v) : -1));
      }
    }
    if (scope !== "memories" && db) {
      db.backfill();
      const keys = db.candidates.lexical(query, scope, excludeConv);
      // Both paths already have the exact scores. Avoid re-reading up to 576
      // vector blobs when resolving current texts, including lexical-only hits.
      const scores = new Map<number,number>();
      if (qvec && e && e.signature === this.loadedSig) {
        const compress = !!this.deps.experimentalQwenIndex && /^qwen3-embedding-8b$/i.test(this.embeddingConfig()?.model ?? "");
        for (const row of keys) scores.set(row,-1);
        for (const row of db.candidates.vectors(qvec,e.signature,scope,excludeConv,compress,scores)) {
          keys.add(row.row);
          scores.set(row.row,row.score);
        }
      }
      for (const {chunk:c,key} of db.chunksByRows(keys,false)) {
        cands.push(hit(`c:${c.id}`, "chunk", embedText(c), {chunk:c},scores.get(key) ?? -1));
      }
    }
    if (cands.length === 0) return { hits: [], degraded };

    const kw = await span("关键词打分", () => KeywordScorer.scores(query, cands.map((c) => c.text)), () => `${cands.length} 个候选`);
    cands.forEach((c, i) => { c.keyword = kw[i]; });

    // 排名融合（RRF，k=60）
    const idx = cands.map((_, i) => i);
    const fused = new Array<number>(cands.length).fill(0);
    // Avoid tokenizing whole passages when the only identifier is absent.
    const exact = new Map(cands.map(c => [c,
      codes.length === 1 && !c.text.includes(codes[0]) ? 0 : exactHits(codes,c.text)]));
    const byCode = (a: SearchHit, b: SearchHit) => exact.get(b)! - exact.get(a)!;
    if (qvec) {
      [...idx].sort((a, b) => cands[b].vector - cands[a].vector).forEach((i, r) => {
        if (cands[i].vector > 0.2) fused[i] += rrf(r+1);
      });
    }
    [...idx].sort((a, b) => cands[b].keyword - cands[a].keyword).forEach((i, r) => {
      if (cands[i].keyword > 0) fused[i] += rrf(r+1);
    });
    cands.forEach((c, i) => { c.fused = fused[i]; c.score = fused[i]; });
    const ordered = cands.filter((c) => c.fused > 0).sort((a, b) => byCode(a,b) || b.fused - a.fused);
    const poolSize = Math.max(limit * 4, 40);
    let top = ordered.slice(0, poolSize);

    if (useRerank && top.length > 0) {
      if (Date.now() < this.rerankOpenUntil) {
        degraded = (degraded ? degraded + "；" : "") + "重排服务近期多次超时，已暂时跳过重排，按融合排序返回";
      } else {
        const r = await this.reranker();
        if (r) {
          const signal = stageSignal(opts.signal, opts.stageTimeoutMs?.rerank);
          try {
            if (this.invalidating.size) await this.settled();
            const eligible = rerankPool(ordered, poolSize, exact).filter(h => this.isCurrentHit(h));
            const valid = () => {
              if (eligible.some(h => !this.isCurrentHit(h))) throw Error("重排前来源已变更");
            };
            const ranked = eligible.length ? await span("重排",
              () => r.rerank(query, eligible.map((h) => h.text), undefined, signal, valid),
              () => `${eligible.length} 条`) : [];
            this.rerankTimeouts = 0;
            this.rerankOpenUntil = 0;
            for (const { index, score } of ranked) {
              if (index >= 0 && index < eligible.length) { eligible[index].rerank = score; eligible[index].score = score; }
            }
            if (ranked.length) top = orderPersonalHits(eligible,byCode,
              !codes.length && !!r.cfg.qwenTemplate && /^qwen3-reranker-4b$/i.test(r.cfg.model));
          } catch (err) {
            const timedOut = (signal?.aborted && !opts.signal?.aborted)
              || (err instanceof Error && (err.name === "TimeoutError" || /超时/.test(err.message)));
            if (timedOut) {
              this.rerankTimeouts += 1;
              if (this.rerankTimeouts >= RERANK_BREAKER_THRESHOLD) {
                this.rerankOpenUntil = Date.now() + RERANK_BREAKER_MS;
                this.rerankTimeouts = 0;
              }
            }
            degraded = (degraded ? degraded + "；" : "") + (signal?.aborted && !opts.signal?.aborted
              ? `重排服务 ${opts.stageTimeoutMs!.rerank / 1000} 秒没有响应，按融合排序返回`
              : `重排服务不可用（${errText(err)}）`);
          }
        }
      }
    }
    // 重排期间可能发生修改、删除或小节失效。更新会替换对象，旧分数不能给新版本。
    if (this.invalidating.size) await this.settled();
    const valid: SearchHit[] = [];
    for (const h of top) {
      if (valid.length >= limit) break;
      if (this.isCurrentHit(h) ||
          (opts.includeStale && h.memory?.stale && this.memories.includes(h.memory) && !isExpired(h.memory,Date.now())))
        valid.push(h);
    }
    return { hits: valid, degraded };
  }

  /// 只接收本次检索得到的服务内引用，不接受客户端重建的授权声明。
  isCurrentHit(h: SearchHit): boolean {
    if (h.memory) return !this.invalidating.size && this.memories.includes(h.memory)
      && !h.memory.stale && !isExpired(h.memory,Date.now()) && h.memory.content === h.text;
    return !!h.chunk && embedText(h.chunk) === h.text && !!this.getDB.existing()?.current(h.chunk);
  }

  /// 每轮对话开始前调用：核心资料 + 相关记忆 + 相关资料
  async recall(convId: string, query: string): Promise<Recall> {
    await this.settled();
    this.ensureLoaded();
    const r: Recall = { ...emptyRecall(), core: this.coreItems() };
    const q = query.trim();
    if (!q || !(this.memories.length > r.core.length || this.getDB.existing()?.anyChunks())) return r;
    const st = this.settings;
    const wanted = st.recallMemories + st.recallChunks;
    // 召回卡住回复：向量 / 重排服务慢时最多等 RECALL_BUDGET，超时这一轮只带核心资料
    const timedOut = { hits: [] as SearchHit[], degraded: `记忆检索超过 ${RECALL_BUDGET / 1000} 秒，这一轮跳过` };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const { hits, degraded } = await Promise.race([
      this.search(q, { limit: wanted * 2, excludeConv: convId, includeCore: false, includeStale: true, signal: controller.signal }),
      new Promise<typeof timedOut>((res) => { timer = setTimeout(() => { res(timedOut); controller.abort(); }, RECALL_BUDGET); }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
    r.core = this.coreItems();
    r.degraded = degraded;
    const reranked = hits.some((h) => h.rerank != null);
    for (const h of hits) {
      // 重排分数是相关概率；没有重排时用融合分数，只取前几名
      if (h.kind === "memory" && h.memory) {
        if (r.memories.length < st.recallMemories && (h.memory.stale || !reranked || (h.rerank ?? 0) >= 0.1)) {
          const m = h.memory;
          if (m.stale) {
            // 过期的知识缓存绝不交给模型：换成一行指引，让助理需要时去读页面
            const src = m.source;
            if (!src) continue;
            const name = pageName(src.path);
            const link = src.anchor ? `${name}#${src.anchor}` : name;
            if (!r.pointers.some((p) => p.link === link)) r.pointers.push({ title: src.anchor ? `${name} · ${src.anchor.replace(/^\^/, "")}` : name, link });
            continue;
          }
          r.memories.push({ item: m, score: h.score });
        }
      } else if (h.chunk) {
        if (r.chunks.length < st.recallChunks && (!reranked || (h.rerank ?? 0) >= 0.2)) {
          r.chunks.push({ chunk: h.chunk, score: h.score });
        }
      }
    }
    // 命中统计（知识缓存按它淘汰）
    const now = Date.now();
    const used = r.memories.map((x) => x.item.id);
    if (used.length) {
      this.db.touch(used, now);
      for (const id of used) {
        const m = this.memories.find((x) => x.id === id);
        if (m) { m.hits = (m.hits ?? 0) + 1; m.lastUsed = now; }
      }
    }
    return r;
  }

  /// 常驻的核心资料：个人记忆里 core 的、没有到期的
  private coreItems(): MemoryItem[] {
    const now = Date.now();
    return this.memories.filter((m) => m.core && !isKnowledge(m) && !isExpired(m, now));
  }

  /// 核心资料：变化很少，放在系统提示里（利于前缀缓存）
  coreSection(): string {
    this.ensureLoaded();
    const core = this.coreItems();
    if (!core.length) return "";
    return `\n\n## ${this.lang === "en" ? "Core facts about the user" : "关于用户的核心资料"}\n` + core.map((m) => `- [${m.id}] ${m.content}`).join("\n");
  }

  /// 本轮相关的记忆和资料（不含核心资料），附在用户消息前面
  recallSection(r: Recall, scope?: ReadScope): string {
    return this.promptSection({ ...r, core: [] }, scope).trim();
  }

  promptSection(r: Recall, scope?: ReadScope): string {
    const tz = this.tz;
    // 英文账号用英文标题和说明（记忆内容本身按写下时的语言）
    const en = this.lang === "en";
    let s = "";
    if (r.core.length > 0) {
      s += `\n\n## ${en ? "Core facts about the user" : "关于用户的核心资料"}\n` + r.core.map((m) => `- [${m.id}] ${m.content}`).join("\n");
    }
    if (r.memories.length > 0) {
      s += `\n\n## ${en ? "Possibly relevant memories (most relevant first)" : "可能相关的记忆（按相关度排序）"}\n` + r.memories.map((m) => "- " + this.promptLine(m.item, tz)).join("\n");
    }
    const pointers = r.pointers ?? [];
    if (pointers.length > 0) {
      s += (r.memories.length > 0 ? "\n" : "\n\n") + pointers.map((p) => en
        ? `- Memory about "${p.title}" is being updated; if needed, read [[${p.link}]] with note_read.`
        : `- 关于「${p.title}」的记忆正在更新，需要时用 note_read 读 [[${p.link}]]。`).join("\n");
    }
    if (r.chunks.length > 0) {
      s += en ? "\n\n## Possibly relevant material (from earlier chats and the user's documents and notes; for reference only)"
        : "\n\n## 可能相关的资料（来自以前的对话、用户的文档和笔记，仅供参考）";
      r.chunks.forEach((c, i) => {
        const src = en
          ? (c.chunk.source === "document" ? `document "${c.chunk.title}"` : c.chunk.source === "note" ? `note "${c.chunk.title}"` : c.chunk.title)
          : (c.chunk.source === "document" ? `文档「${c.chunk.title}」` : c.chunk.source === "note" ? `笔记「${c.chunk.title}」` : c.chunk.title);
        s += en ? `\n[${i + 1}] Source: ${src}, ${ymd(c.chunk.created, tz)}${readHint(c.chunk, scope)}\n${c.chunk.content}`
          : `\n[${i + 1}] 来源：${src}，${ymd(c.chunk.created, tz)}${readHint(c.chunk, scope)}\n${c.chunk.content}`;
      });
    }
    if (s) {
      s += en ? "\n\nWork memories into your answer naturally; don't recite them one by one. If a memory conflicts with what the user just said, go with the user. Use memory_search when you need more."
        : "\n\n使用记忆时自然地融入回答，不要逐条复述；记忆和用户刚说的话冲突时以用户为准。需要更多信息时可以用 memory_search。";
    }
    return s;
  }

  /// 记忆在提示里的写法：知识缓存带上出处
  private promptLine(m: MemoryItem, tz: string): string {
    if (!isKnowledge(m) || !m.source) return line(m, tz);
    const name = pageName(m.source.path);
    return `[${m.id}]（知识库 [[${m.source.anchor ? `${name}#${m.source.anchor}` : name}]]，${ymd(m.updated, tz)}）${m.content}`;
  }

  // MARK: 修改记忆

  /// 执行一批修改并记录，返回给用户看的摘要
  /// keepIds：add 带的 id 在库里没有时沿用（手机排队的修改，镜像里对得上）；模型给的 add 不用
  async apply(ops: MemoryOp[], batch: string = newBatch(), conv: string | null, note: string, keepIds = false,
      pending?: PendingOp, strictCore = false): Promise<string[]> {
    this.ensureLoaded();
    const epoch = this.memoryEpoch;
    const current = () => epoch === this.memoryEpoch && (!pending || this.db.pendingCurrent(pending));
    const targets = new Map(ops.filter(o => o.id).map(o => [o.id, this.memories.find(m => m.id === o.id)]));
    note = trError(this.lang, note); // 修改记录里的说明（「手动添加」「从对话「…」中提取」等）
    const summary: string[] = [];
    const e = await this.embedder();
    const sig = e?.signature ?? null;
    const embedOne = async (t: string): Promise<Float32Array | null> => {
      if (!e) return null;
      try { return await e.embedOne(t); } catch { return null; }
    };
    // 嵌入请求期间另一写入可能占用最后一个名额。在落盘前同步重查。
    const coreFull = () => this.personal().filter(m => m.core).length >= 20;
    for (const op of ops) {
      if (!current()) break;
      if (op.op !== "add" && targets.get(op.id) !== this.memories.find(m => m.id === op.id)) continue;
      switch (op.op) {
        case "add": {
          const content = op.content ?? "";
          if (!content) continue;
          // 相似向量也可能是不同的人、金额、日期或相反的偏好。语义合并留给显式 update。
          const now = Date.now();
          const key = memoryKey(content);
          if (this.personal().some((m) => !isExpired(m, now) && memoryKey(m.content) === key)) continue;
          const v = await embedOne(content);
          if (!current() || this.personal().some(m => !isExpired(m, Date.now()) && memoryKey(m.content) === key)) continue;
          const wanted = keepIds && op.id && /^[0-9A-Za-z_-]{1,64}$/.test(op.id) && !this.memories.some((x) => x.id === op.id) ? op.id : null;
          const m: MemoryItem = {
            id: wanted ?? crypto.randomUUID().slice(0, 8).toLowerCase(), content, category: op.category ?? "其他", core: false,
            sourceConv: conv, created: now, updated: now, kind: "personal", expires: op.expires ?? null,
            source: null, stale: false, hits: 0, lastUsed: null,
          };
          if (op.core === true) {
            if (!coreFull()) m.core = true;
            else if (strictCore) continue;
          }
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
          if (isKnowledge(before)) continue; // 知识缓存只能改页面
          const m: MemoryItem = { ...before };
          if (op.content) m.content = op.content;
          if (op.category != null) m.category = op.category;
          if (op.expires !== undefined) m.expires = op.expires;
          // 核心资料最多 20 条
          if (op.core != null) m.core = op.core;
          if (m.content === before.content && m.category === before.category && m.core === before.core && (m.expires ?? null) === (before.expires ?? null)) continue;
          m.updated = Math.max(Date.now(), before.updated + 1);
          let v = this.memoryVectors.get(id) ?? null;
          if (m.content !== before.content) v = await embedOne(m.content);
          const cur = this.memories.findIndex((x) => x.id === id);
          if (!current() || this.memories[cur] !== before) continue;
          if (strictCore && (m.content !== before.content || isExpired(before, Date.now())) &&
              !isExpired(m, Date.now()) && this.findPersonalByContent(m.content, false, id)) continue;
          if (m.core && !before.core && coreFull()) {
            if (strictCore || (m.content === before.content && m.category === before.category && (m.expires ?? null) === (before.expires ?? null))) continue;
            m.core = false;
          }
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
          if (isKnowledge(before)) continue;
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

  findPersonalByContent(content: string, includeExpired = false, exceptId?: string) {
    this.ensureLoaded();
    const key = memoryKey(content);
    return this.personal().find(m => m.id !== exceptId && (includeExpired || !isExpired(m, Date.now())) && memoryKey(m.content) === key);
  }

  async add(content: string, category = "其他", core = false, conv: string | null = null, note = "手动添加", expires: number | null = null): Promise<MemoryItem | null> {
    await this.apply([{ op: "add", content, category, core, expires }], undefined, conv, note);
    return this.personal().find((m) => m.content === content) ?? null;
  }

  /// expires：undefined 不变，null 清除
  async update(id: string, content?: string | null, category?: string | null, core?: boolean | null, note = "手动修改", expires?: number | null): Promise<boolean> {
    return (await this.apply([{ op: "update", id, content, category, core, ...(expires !== undefined ? { expires } : {}) }], undefined, null, note)).length > 0;
  }

  async delete(id: string, note = "手动删除"): Promise<boolean> {
    return (await this.apply([{ op: "delete", id }], undefined, null, note)).length > 0;
  }

  // MARK: 手机镜像（本机模式下的 Agent 用；docs/memory-cache.md「手机上的镜像」）

  /// since 之后的改动（全量或增量），见 MemoryDB.mirror
  mirror(since: string | null): MemoryMirror {
    return this.db.mirror(since);
  }

  /// 执行手机排队的个人记忆修改：按 clientOpId 去重（重发时返回上次的结果），只动个人记忆，按到达顺序执行
  async applyClientOps(ops: ClientOp[]): Promise<ClientOpResult[]> {
    this.ensureLoaded();
    const out: ClientOpResult[] = [];
    for (const op of ops) {
      const done = this.db.clientOp(op.clientOpId);
      if (done) { out.push(done); continue; }
      const r = await this.applyClientOp(op);
      this.db.setClientOp(r, Date.now());
      out.push(r);
    }
    return out;
  }

  private async applyClientOp(op: ClientOp): Promise<ClientOpResult> {
    const res = (status: ClientOpResult["status"], id: string | null, error?: string): ClientOpResult =>
      ({ clientOpId: op.clientOpId, status, id, ...(error ? { error } : {}) });
    const note = "本机模式下修改";
    const category = typeof op.category === "string" ? (MEMORY_CATEGORIES.includes(op.category) ? op.category : "其他") : null;
    const expires = op.expires === undefined ? undefined : op.expires === null || op.expires === "" ? null : expiresAt(op.expires, this.tz) ?? undefined;
    if (op.op === "page") return this.applyClientPage(op, res);
    const id = typeof op.id === "string" && op.id ? op.id : null;
    const target = id ? this.memories.find((m) => m.id === id) ?? null : null;
    if (op.op === "add") {
      const content = (op.content ?? "").trim();
      if (!content) return res("rejected", null, "content 为空");
      if (target) return isKnowledge(target) || target.content !== content ? res("rejected", null, "id 已被占用") : res("applied", target.id);
      const summary = await this.apply([{ op: "add", id, content, category: category ?? "其他", core: op.core === true, expires: expires ?? null }],
        undefined, null, note, true);
      if (!summary.length) return res("duplicate", null);
      return res("applied", this.personal().find((m) => m.content === content)?.id ?? id);
    }
    if (op.op !== "update" && op.op !== "delete") return res("rejected", id, "op 不认识");
    if (!target) return res("missing", id);
    if (isKnowledge(target)) return res("rejected", id, "工作知识来自知识库页面，请修改来源页面");
    if (op.op === "delete") {
      await this.apply([{ op: "delete", id }], undefined, null, note);
      return res("applied", id);
    }
    const content = typeof op.content === "string" && op.content.trim() ? op.content.trim() : null;
    const core = typeof op.core === "boolean" ? op.core : null;
    const changed = await this.apply([{ op: "update", id, content, category, core, ...(expires !== undefined ? { expires } : {}) }], undefined, null, note);
    return res(changed.length ? "applied" : "unchanged", id);
  }

  /// 手机本机模式提取出的页面修改建议：进待确认列表（设置成直接写时直接写进页面，写不进去的仍然进待确认）
  private async applyClientPage(op: ClientOp, res: (s: ClientOpResult["status"], id: string | null, error?: string) => ClientOpResult): Promise<ClientOpResult> {
    if (!this.notes) return res("rejected", null, "笔记库不可用");
    const np = op.newPage && typeof op.newPage === "object" ? op.newPage : null;
    const p = pageSuggestion({
      page: typeof op.page === "string" && op.page.trim() ? op.page : np?.title ?? "",
      anchor: op.anchor ?? "", action: op.action ?? "append", text: op.text ?? "", newPage: np, reason: op.reason ?? null,
    });
    if (!p) return res("rejected", null, "page 或 text 为空");
    p.from = typeof op.from === "string" && op.from.trim() ? cpPrefix(op.from.trim(), 80) : null;
    const batch = newBatch();
    if (this.settings.pageEditsDirect && !op.untrusted) {
      try {
        const saved = await this.applyPage(p, batch);
        return res("applied", saved.id);
      } catch { /* 写不进去（页面不存在又没有 newPage 等）：进待确认 */ }
    }
    const [pid] = this.queuePages([p], batch, null);
    return res("pending", pid);
  }

  getMemory(id: string): MemoryItem | null {
    this.ensureLoaded();
    return this.memories.find((m) => m.id === id) ?? null;
  }

  /// 撤销一批修改（反向执行，按相反顺序）
  async undo(batch: string): Promise<number> {
    this.ensureLoaded();
    const epoch = this.memoryEpoch;
    const entries = this.db.logs(1000).filter((e) => e.batch === batch && !e.undone);
    const e = await this.embedder();
    const sig = e?.signature ?? null;
    if (epoch !== this.memoryEpoch) return 0;
    for (const entry of entries) { // logs 已按时间倒序
      switch (entry.action) {
        case "add":
          this.db.deleteMemory(entry.memoryID);
          break;
        case "update":
        case "delete":
          if (entry.before) {
            let v: Float32Array | null = null;
            if (e) {
              try {
                v = await e.embedOne(entry.before.content, false, undefined, () => {
                  if (epoch !== this.memoryEpoch) throw Error("记忆库已清空");
                });
              } catch { v = null; }
              if (epoch !== this.memoryEpoch) return 0;
            }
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
    return this.db.pending().map((p) => p.kind === "page" && p.page
      ? this.pageView(p)
      : p.kind === "speech" && p.speech
        ? { ...p, detail: this.t("语音识别纠错：「{wrong}」→「{right}」\n已经用在识别热词里；保存后，转写时会把「{wrong}」直接换成「{right}」。", { wrong: p.speech.wrong, right: p.speech.right }) }
        : { ...p, kind: "memory" as const, detail: this.describe(p.op) });
  }

  /// 一条页面修改建议给客户端看的样子：重新核对目标页面（记下的 id 不在了、或者页面后来才建），按页面当前内容现算预览
  private pageView(p: PendingOp): PendingOp {
    const page = this.resolvePage(p.page!, p.noteId);
    const noteId = page?.id ?? null;
    if (noteId !== (p.noteId ?? null)) this.db.setPendingNote(p.id, noteId);
    const pv = this.previewPage(p.page!, noteId);
    return { ...p, noteId, detail: this.describePage(p.page!), preview: { ...pv, error: pv.error && trError(this.lang, pv.error) } };
  }

  /// 某篇笔记上待确认的页面修改建议（页面上就地显示）
  noteSuggestions(noteId: string): NoteSuggestions {
    this.ensureLoaded();
    const page = this.notes?.get(noteId) ?? null;
    const suggestions = this.db.pending().filter((p) => p.kind === "page" && p.page && (p.noteId === noteId || !p.noteId || !this.notes?.get(p.noteId)))
      .map((p) => this.pageView(p)).filter((p) => p.noteId === noteId);
    return { noteId, path: page?.path ?? null, rev: page?.rev ?? null, suggestions };
  }

  /// 各页面上的建议条数和要新建页面的建议（笔记列表的小圆点、知识库首页的「建议新建页面」）
  suggestionSummary(): SuggestionSummary {
    this.ensureLoaded();
    const counts: Record<string, number> = {};
    const newPages: PendingOp[] = [];
    for (const p of this.db.pending()) {
      if (p.kind !== "page" || !p.page) continue;
      const page = this.resolvePage(p.page, p.noteId);
      if (page) {
        if (page.id !== p.noteId) this.db.setPendingNote(p.id, page.id);
        counts[page.id] = (counts[page.id] ?? 0) + 1;
      } else {
        if (p.noteId) this.db.setPendingNote(p.id, null);
        if (p.page.newPage && this.notes) newPages.push(this.pageView({ ...p, noteId: null }));
      }
    }
    return { counts, newPages };
  }

  /// 通知客户端：这些笔记上的建议变了
  private suggestionsChanged(noteIds: (string | null | undefined)[]): void {
    if (!this.deps.suggestionsChanged) return;
    const ids = [...new Set(noteIds.filter((x): x is string => !!x))];
    this.deps.suggestionsChanged(ids, this.suggestionSummary());
  }

  /// 新的页面修改建议进待确认列表：创建时解析目标笔记，按笔记 id 记下
  private queuePages(pages: PageSuggestion[], batch: string, conv: string | null): string[] {
    const noteIds = pages.map((p) => this.resolvePage(p)?.id ?? null);
    const pinned = pages.map(p => p.sourceIds ? { ...p, sourceRevisions: p.sourceIds.map(
      (id): [string, number] => [id, this.db.memoryRevision(id) ?? -1]) } : p);
    const ids = this.db.addPendingPages(pinned, batch, conv, noteIds);
    this.suggestionsChanged(noteIds);
    return ids;
  }

  /// 确认一条待确认的修改。页面修改建议写进页面（失败时抛出 PageEditError，条目留在列表里）
  async approve(pendingId: string): Promise<boolean> {
    const p = this.db.pending().find((x) => x.id === pendingId);
    if (!p) return false;
    let noteId: string | null = null;
    if (p.kind === "page" && p.page) {
      noteId = (await this.applyPage(p.page, p.batch, p.noteId)).id;
    } else if (p.kind === "speech" && p.speech) {
      this.saveSpeechFix(p.speech);
    } else {
      const changed = this.db.pendingCurrent(p) &&
        (await this.apply([p.op], p.batch, p.convID, "确认后保存", false, p)).length > 0;
      if (!changed && !this.db.pendingCurrent(p)) {
        this.db.removePending(p.id);
        this.deps.changed();
        return false;
      }
    }
    this.db.removePending(p.id);
    if (p.kind === "page") this.suggestionsChanged([noteId, p.noteId]);
    this.deps.changed();
    return true;
  }

  reject(pendingId: string): boolean {
    const p = this.db.pending().find((x) => x.id === pendingId);
    if (!p) return false;
    this.db.removePending(p.id);
    if (p.kind === "speech" && p.speech) this.rememberRejected(p.speech);
    if (p.kind === "page") this.suggestionsChanged([p.noteId]);
    this.deps.changed();
    return true;
  }

  /// 确认前修改一条页面修改建议（目标页面、小节、方式、文字）
  editPending(pendingId: string, patch: Partial<Pick<PageSuggestion, "page" | "anchor" | "action" | "text" | "newPage">>): PendingOp | null {
    const p = this.db.pending().find((x) => x.id === pendingId);
    if (!p || p.kind !== "page" || !p.page) return null;
    const next: PageSuggestion = { ...p.page };
    if (typeof patch.page === "string" && patch.page.trim()) next.page = patch.page.trim();
    if (typeof patch.anchor === "string") next.anchor = patch.anchor.trim().replace(/^#+\s*/, "");
    if (patch.action === "append" || patch.action === "replace") next.action = patch.action;
    if (typeof patch.text === "string" && patch.text.trim()) next.text = patch.text.trim();
    if (patch.newPage !== undefined) next.newPage = patch.newPage;
    this.db.setPendingPage(p.id, next);
    // 改了目标页面：重新解析
    const target = patch.page !== undefined || patch.newPage !== undefined ? this.resolvePage(next)?.id ?? null : p.noteId ?? null;
    if (target !== (p.noteId ?? null)) this.db.setPendingNote(p.id, target);
    this.suggestionsChanged([p.noteId, target]);
    this.deps.changed();
    const row = this.db.pending().find((x) => x.id === pendingId);
    return row ? this.pageView(row) : null;
  }

  /// 待确认条目的说明（update / delete 显示原内容）
  describe(op: MemoryOp): string {
    const old = (op.id ? this.memories.find((m) => m.id === op.id)?.content : undefined) ?? this.t("（已不存在）");
    switch (op.op) {
      case "add": return this.t("新增：{content}", { content: op.content ?? "" });
      case "update": return this.t("修改：{before}\n→ {after}", { before: old, after: op.content ?? old });
      default: return this.t("删除：{content}", { content: old }) + (op.reason ? this.t("\n原因：{reason}", { reason: op.reason }) : "");
    }
  }

  private describePage(p: PageSuggestion): string {
    const where = p.anchor ? `${p.page}#${p.anchor}` : p.page;
    const vars = { page: `[[${where}]]`, text: p.text };
    if (p.action === "replace") return this.t(p.newPage ? "改写页面 {page}（新建）：{text}" : "改写页面 {page}：{text}", vars);
    return this.t(p.newPage ? "写进页面 {page}（新建）：{text}" : "写进页面 {page}：{text}", vars);
  }

  // MARK: 页面修改建议

  /// 解析建议指向的页面：先按记下的笔记 id（改名、移动不受影响），再按路径 / 名字，最后按新页面的标题
  private resolvePage(p: PageSuggestion, noteId?: string | null): NotePage | null {
    const notes = this.notes;
    if (!notes) return null;
    return (noteId ? notes.get(noteId) : null) ?? notes.resolve(p.page) ?? (p.newPage ? notes.resolve(p.newPage.title) : null);
  }

  /// 写进页面的文字：每条后面注明日期和来源（按笔记内容的语言）
  private withProvenance(p: PageSuggestion): string {
    const en = this.notes?.lang() === "en";
    const date = ymd(Date.now(), this.tz);
    const from = p.from ?? null;
    const tag = en
      ? ` (${date}${from ? `, from chat "${from}"` : p.sourceIds?.length ? ", from memory" : ""})`
      : `（${date}${from ? `，来自对话「${from}」` : p.sourceIds?.length ? "，来自记忆" : ""}）`;
    const lines = p.text.trim().split("\n");
    const items = lines.map((l, i) => /^\s*[-*+] /.test(l) && !/^\s/.test(l) ? i : -1).filter((i) => i >= 0);
    const at = items.length ? items : [lines.length - 1];
    return lines.map((l, i) => (at.includes(i) ? l.replace(/\s+$/, "") + tag : l)).join("\n");
  }

  /// 差异预览：这一节现在的样子和应用后的样子
  previewPage(p: PageSuggestion, noteId?: string | null): PagePreview {
    const page = this.resolvePage(p, noteId);
    const text = this.withProvenance(p);
    if (!page) {
      if (!this.notes || !p.newPage) {
        return { path: null, noteId: null, anchor: p.anchor, before: "", after: text, newPage: false, error: this.notes ? `没有找到页面「${p.page}」` : "笔记库不可用" };
      }
      const after = p.anchor ? `## ${p.anchor}\n\n${text}` : text;
      return { path: `${p.newPage.title}.md`, noteId: null, anchor: p.anchor, before: "", after, newPage: true, error: null };
    }
    const r = applyToSection(page.content, p.anchor, p.action, text);
    const anchorMissing = p.anchor.trim() !== "" && sectionText(page.content, p.anchor) === null;
    return { path: page.path, noteId: page.id, anchor: p.anchor, before: r.before, after: r.after, newPage: false, error: null, anchorMissing, rev: page.rev };
  }

  /// 把一条建议写进页面，然后立即提炼这一节（新的缓存马上生效）；迁移来的建议写进去后删除对应的个人记忆
  async applyPage(p: PageSuggestion, batch: string = newBatch(), noteId?: string | null): Promise<NotePage> {
    const notes = this.notes;
    if (!notes) throw new PageEditError("笔记库不可用");
    const revisions = new Map(p.sourceRevisions);
    const validate = p.sourceIds?.length ? () => {
      if (p.sourceIds!.some(id => this.db.memoryRevision(id) !== revisions.get(id)))
        throw new PageEditError("迁移来源已变更，无法确认旧建议");
    } : undefined;
    validate?.();
    let page = this.resolvePage(p, noteId);
    if (!page) {
      if (!p.newPage) throw new PageEditError(`没有找到页面「${p.page}」`);
      page = await notes.create(canonicalType(p.newPage.type) || "人", p.newPage.title, validate);
    }
    const r = applyToSection(page.content, p.anchor, p.action, this.withProvenance(p));
    const saved = await notes.save(page.id, page.path, page.rev, r.content, validate);
    if (p.from == null && p.sourceIds?.length) {
      const ids = p.sourceIds.every(id => revisions.get(id) === this.db.memoryRevision(id)) ? p.sourceIds : [];
      if (ids.length) {
        await this.apply(ids.map((id) => ({ op: "delete", id })), batch, null, `已写进页面「${pageName(saved.path)}」`);
      }
    }
    if (isEntity(saved)) {
      const anchors = pageAnchors(saved.content);
      try {
        await this.deriveNote(saved.id, !anchors.includes(p.anchor), anchors.includes(p.anchor) ? [p.anchor] : undefined);
      } catch (e) {
        this.lastError = `提炼知识缓存失败：${errText(e)}`;
        this.scheduleDerive(saved.id, true);
      }
    }
    this.deps.changed();
    return saved;
  }

  // MARK: 每轮对话后

  /// 对话一轮结束后在后台：提取记忆、把这一轮存进对话知识库、把新文档存进文档知识库。
  /// title 可选：不传时按 iOS 的规则从第一条用户消息推出对话标题
  /// untrusted：这一轮读取过网页、搜索结果等外部内容。此时提取出的记忆一律先进待确认列表，防止外部内容里夹带的指令被写成长期记忆
  afterTurn(convId: string, messages: ChatMessage[], title?: string, opts: { untrusted?: boolean } = {}): Promise<void> {
    const memory = this.memoryEpoch, chunks = this.chunkEpoch;
    const job = Symbol();
    const active = this.conversationJobs.get(convId) ?? new Set<symbol>();
    active.add(job);
    this.conversationJobs.set(convId, active);
    const valid = () => chunks === this.chunkEpoch && this.conversationJobs.get(convId)?.has(job) === true;
    const msgs = [...messages];
    // The visible chat title may come from a company question. Keep it
    // out of personal embeddings and extraction even on a later private turn.
    const personal = withoutCompanyTurns(msgs);
    const t = personal.length===msgs.length ? title?.trim() || deriveTitle(msgs) : deriveTitle(personal);
    return this.enqueue(async () => {
      this.ensureLoaded();
      const st = this.settings;
      let user: ChatMessage | undefined;
      for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "user") { user = msgs[i]; break; }
      if (!user || privateTurn(user.text)) return;
      const company = withoutCompanyTurns(msgs.slice(msgs.lastIndexOf(user))).length === 0;
      if (!company && memory === this.memoryEpoch && st.autoMemory && !user.fromShare && user.origin !== "scheduled" && !trivialTurn(user)) await this.extract(convId, t, msgs, !!opts.untrusted);
      if (!valid()) return;
      if (st.indexConversations && !company) await this.indexLastExchange(convId, t, msgs, valid);
      if (!valid()) return;
      await this.indexNewDocuments(convId, msgs, valid);
      // 之前向量化失败的，顺便补上（排除已过期/已陈旧记忆，避免每轮触发无意义的 chunkStats 全表扫描）
      const now = Date.now();
      if (this.memories.some((m) => !m.stale && !isExpired(m, now) && !this.memoryVectors.has(m.id)) || (this.loadedSig && this.getDB.existing()?.missing(this.loadedSig,0).length)) {
        await this.ensureEmbeddings();
      }
    }).finally(() => {
      active.delete(job);
      if (!active.size && this.conversationJobs.get(convId) === active) this.conversationJobs.delete(convId);
    });
  }

  private lastExchange(messages: ChatMessage[]): { user: ChatMessage; reply: string } | null {
    let ui = -1;
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") { ui = i; break; }
    if (ui < 0) return null;
    const reply = messages.slice(ui + 1).filter((m) => m.role === "assistant" && !m.isNote && !m.isError)
      .map((m) => m.text).filter((t) => t).join("\n");
    return { user: messages[ui], reply };
  }

  private async extract(convId: string, title: string, messages: ChatMessage[], untrusted = false): Promise<void> {
    const epoch = this.memoryEpoch;
    const ex = this.lastExchange(messages);
    if (!ex) return;
    const { user, reply } = ex;
    const u = user.text.trim();
    if (cpLen(u) < 2) return;
    const tz = this.tz;

    // 前两轮作为上下文（不含用过企业检索的轮次）
    const history = withoutCompanyTurns(messages.slice(0, messages.lastIndexOf(user)));
    let start = 0;
    for (const [i, m] of history.entries()) {
      if (m.role !== "user") continue;
      if (privateTurn(m.text) || m.fromShare || m.origin === "scheduled") start = history.length;
      else if (start === history.length) start = i;
    }
    const prior = history.slice(start)
      .filter((m) => (m.role === "user" || m.role === "assistant") && !m.isNote && !m.isError && m.text)
      .slice(-4).map((m) => `${m.role === "user" ? "用户" : "助理"}：${cpPrefix(m.text, 600)}`).join("\n");
    const related = (await this.search(u,
      { scope: "memories", limit: 30, includeCore: true, useRerank: false })).hits;
    if (epoch !== this.memoryEpoch) return;
    const existing: MemoryItem[] = this.coreItems();
    for (const h of related) if (h.memory && !isKnowledge(h.memory) && !existing.some((x) => x.id === h.memory!.id)) existing.push(h.memory);

    let input = `当前时间：${displayDate(Date.now(), tz)}\n\n## 已有的相关记忆\n`;
    input += existing.length === 0 ? "（无）" : existing.map((m) => line(m, tz)).join("\n");
    const revisions = new Map(existing.map((m) => [m.id, m]));
    const pages = this.relatedPages(u + "\n" + reply);
    if (pages !== null) input += `\n\n## 知识库里的相关页面\n${pages || "（没有找到相关页面）"}`;
    // 表格：助理这一轮自己写过表格的就不给了（模型看不到表格，也就不会提记录建议）
    const ui = messages.lastIndexOf(user);
    const wroteTables = messages.slice(ui + 1).some((m) => m.toolCalls?.some((c) => TABLE_WRITE_TOOLS.has(c.name)));
    const tables = wroteTables ? null : this.deps.tables?.() ?? null;
    const tablesText = tables ? tables.extractContext(u + "\n" + reply) : "";
    if (tablesText) input += `\n\n## 用户的表格\n${tablesText}`;
    if (prior) input += `\n\n## 之前的对话（仅作上下文）\n${prior}`;
    input += `\n\n## 最近一轮对话\n用户：${u}`;
    const where = user.context?.note?.path;
    const spoken = speechNoteKind(where, this.deps.config());
    const why = spoken === "meeting" ? "；这篇是会议记录，正文和转写稿来自语音识别，用户让改的人名、术语多半是识别错了"
      : spoken === "inspiration" ? "；这篇是语音记下的灵感，正文来自语音识别，用户让改的人名、术语多半是识别错了" : "";
    if (where) input += `\n（用户是在笔记「${where}」旁边的助理侧栏里说的${why}）`;
    const atts = user.attachments ?? [];
    if (atts.length > 0) input += `\n（附件：${atts.map((a) => a.filename).join("、")}）`;
    input += `\n助理：${cpPrefix(reply, 3000)}`;

    try {
      const out = await this.complete(extractSystem + this.contentLanguage(), input);
      if (epoch !== this.memoryEpoch) return;
      const parsed = parseExtraction(out, tz, u);
      if (!parsed) throw new Error("模型输出无法解析");
      const batch = newBatch();
      const st = this.settings;
      if (parsed.pages.length > 0 && this.notes) await this.suggestPages(convId, title, parsed.pages, batch, untrusted);
      if (epoch !== this.memoryEpoch) return;
      if (!untrusted && parsed.speech.length && (spokenCorrection(u) || (spoken && !typedSlip(u)))) {
        this.queueSpeechFixes(parsed.speech.filter((f) => u.includes(f.wrong) && u.includes(f.right)), batch, convId);
      }
      if (parsed.rows.length > 0 && tables && tablesText) {
        const r = tables.suggestRows(parsed.rows, { source: title, conv: convId, direct: st.pageEditsDirect && !untrusted });
        const names = (l: { name: string }[]) => l.map((x) => `「${x.name}」`).join(this.lang === "en" ? ", " : "、");
        if (st.notifyMemoryInChat) {
          if (r.written.length) this.deps.note(convId, this.t("已记进表格{tables}（表格的「更多 → 修改记录」里可以恢复）", { tables: names(r.written) }));
          if (r.queued.length) this.deps.note(convId, this.t("表格{tables}有新的记录建议，打开表格确认后才会写入。", { tables: names(r.queued) }));
        }
      }
      const seen = new Set<string>();
      const ops = parsed.ops.filter((op) => {
        if (op.expires != null && op.expires <= Date.now()) return false;
        if (op.content && /(?:密码|密钥|api[ _-]?key|password|access[ _-]?token)\s*(?:为|是|[:=：])\s*\S/i.test(op.content)) return false;
        if (op.op === "add") {
          if (!op.content) return false;
          const key = memoryKey(op.content);
          if (seen.has(key) || existing.some((m) => memoryKey(m.content) === key)) return false;
          seen.add(key);
          return true;
        }
        // 更新和删除只能引用本次给出的、推理期间未被修改的个人记忆。
        const m = this.memories.find((m) => m.id === op.id);
        return !!m && !isKnowledge(m) && revisions.get(m.id) === m && !isExpired(m, Date.now());
      });
      if (ops.length === 0) { this.lastError = null; return; }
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

  /// 提取时给模型看的实体页：标题出现在这一轮对话里的（最多 30 篇，带二级标题）；没有笔记库时为 null
  private relatedPages(text: string): string | null {
    const notes = this.notes;
    if (!notes) return null;
    const t = text.toLowerCase();
    return notes.entityPages()
      .filter((p) => { const n = pageName(p.path).toLowerCase(); return (n.length >= 2 && t.includes(n)) || (p.title.length >= 2 && t.includes(p.title.toLowerCase())); })
      .slice(0, 30)
      .map((p) => `- ${p.path}（类型：${p.type}${p.headings.length ? `；小节：${p.headings.join("、")}` : ""}）`).join("\n");
  }

  /// 默认直接写入页面。读过外部内容或关闭直接写入时，先等用户确认。
  private async suggestPages(convId: string, title: string, pages: PageSuggestion[], batch: string, untrusted: boolean): Promise<void> {
    const st = this.settings;
    const list = pages.map((p) => ({ ...p, from: title }));
    if (st.pageEditsDirect && !untrusted) {
      const done: string[] = [];
      const failed: PageSuggestion[] = [];
      for (const p of list) {
        try {
          const saved = await this.applyPage(p, batch);
          done.push(pageName(saved.path));
        } catch {
          failed.push(p);
        }
      }
      if (failed.length) this.queuePages(failed, batch, convId);
      if (done.length && st.notifyMemoryInChat) {
        this.deps.note(convId, this.t("已写进页面：{pages}（页面有历史版本，可以退回）", { pages: [...new Set(done)].map((n) => `[[${n}]]`).join(this.lang === "en" ? ", " : "、") }));
      }
    } else {
      // 待确认的建议不在对话里提示（不打断对话）：打开页面时就地显示，记忆页的待确认列表里也有
      this.queuePages(list, batch, convId);
    }
    this.deps.changed();
  }

  // MARK: 对话知识库

  private exchangeChunk(convId: string, title: string, user: ChatMessage, reply: string): KnowledgeChunk | null {
    const u = user.text.trim();
    if ((!u && !reply) || privateTurn(u)) return null;
    let content = `用户：${cpPrefix(u, 800)}`;
    const atts = user.attachments ?? [];
    if (atts.length > 0) content += `（附件：${atts.map((a) => a.filename).join("、")}）`;
    content += `\n助理：${cpPrefix(reply, 1600)}`;
    return {
      id: user.id, source: "conversation", sourceID: convId, convID: convId, title: `对话「${title}」`,
      content, context: "", ord: 0, created: user.createdAt,
    };
  }

  private async indexLastExchange(convId: string, title: string, messages: ChatMessage[], valid: () => boolean): Promise<void> {
    const ex = this.lastExchange(messages);
    if (!ex) return;
    const c = this.exchangeChunk(convId, title, ex.user, ex.reply);
    if (c) await this.insert([c], valid);
  }

  needsConversationBackfill(): boolean {
    return this.db.meta("conversations.indexed") == null;
  }

  /// 把所有历史对话存进知识库（第一次启用时，或手动重建）
  backfillConversations(convs: { id: string; title: string; messages: ChatMessage[] }[]): Promise<void> {
    const epoch = this.chunkEpoch, backfill = this.backfillEpoch;
    const valid = () => epoch === this.chunkEpoch && backfill === this.backfillEpoch;
    return this.enqueue(async () => {
      if (!valid()) return;
      this.ensureLoaded();
      const all: KnowledgeChunk[] = [];
      for (const conv of convs) {
        const msgs = withoutCompanyTurns(conv.messages);
        const title = msgs.length===conv.messages.length ? conv.title : deriveTitle(msgs);
        msgs.forEach((m, i) => {
          if (m.role !== "user") return;
          let end = msgs.findIndex((x, j) => j > i && x.role === "user");
          if (end < 0) end = msgs.length;
          const reply = msgs.slice(i + 1, end).filter((x) => x.role === "assistant" && !x.isNote && !x.isError)
            .map((x) => x.text).filter((t) => t).join("\n");
          const c = this.exchangeChunk(conv.id, title, m, reply);
          if (c) all.push(c);
        });
      }
      this.status = `正在整理历史对话（${all.length} 段）`;
      for (let i = 0; valid() && i < all.length; i += 32) await this.insert(all.slice(i, i + 32), valid);
      if (valid()) this.db.setMeta("conversations.indexed", "1");
      this.status = null;
      this.deps.changed();
    });
  }

  private async insert(cs: KnowledgeChunk[], valid: () => boolean): Promise<void> {
    if (!valid() || cs.length === 0) return;
    let vectors: (Float32Array | null)[] = cs.map(() => null);
    const e = await this.embedder();
    if (e) {
      try {
        if (!valid()) return;
        vectors = await e.embed(cs.map(embedText), false, undefined, () => {
          if (!valid()) throw Error("片段已失效");
        });
      } catch (err) {
        this.lastError = `向量化失败，稍后会自动补上：${errText(err)}`;
      }
    }
    const sig = e?.signature ?? null;
    if (!valid()) return;
    this.db.insertChunks(cs, vectors, sig);
    this.deps.changed();
  }

  // MARK: 文档知识库

  private async indexNewDocuments(convId: string, messages: ChatMessage[], valid: () => boolean): Promise<void> {
    const user = [...messages].reverse().find((m) => m.role === "user");
    if (!user) return;
    for (const a of user.attachments ?? []) {
      if (!valid()) return;
      // Sidebar note attachments have their own revision and deletion path.
      if (a.kind === "image" || a.textKey?.includes("/notes-x/")) continue;
      if (this.db.hasChunks(a.id,"document")) continue;
      await this.indexDocument(a, convId);
    }
  }

  /// 客户端上传文件后立即入库（排队执行）
  queueDocument(a: Pick<Attachment, "id" | "filename" | "textKey">, convId: string | null = null): Promise<void> {
    return this.documentJob(a, convId, true);
  }

  async indexDocument(a: Pick<Attachment, "id" | "filename" | "textKey">, convId: string | null): Promise<void> {
    await this.documentJob(a, convId, false);
  }

  private documentJob(a: Pick<Attachment, "id" | "filename" | "textKey">, convId: string | null, queue: boolean) {
    const epoch = this.chunkEpoch;
    const job = Symbol();
    this.docJobs.set(a.id, job);
    const valid = () => epoch === this.chunkEpoch && this.docJobs.get(a.id) === job;
    const work = async () => {
      if (!valid() || this.db.hasChunks(a.id,"document")) return;
      this.ensureLoaded();
      await this.buildDocument(a, convId, valid);
    };
    return (queue ? this.enqueue(work) : work()).finally(() => {
      if (this.docJobs.get(a.id) === job) this.docJobs.delete(a.id);
    });
  }

  private async buildDocument(a: Pick<Attachment, "id" | "filename" | "textKey">, convId: string | null, valid: () => boolean, rebuilding = false) {
    if (!a.textKey) return;
    let text: string | null = null;
    try {
      text = await this.deps.readText(a.textKey);
    } catch (err) {
      this.lastError = `读取「${a.filename}」失败：${errText(err)}`;
      return;
    }
    if (!valid() || !text?.trim()) return;
    const pieces = chunkText(text);
    this.status = `正在把「${a.filename}」加入知识库`;
    const now = Date.now();
    const cs: KnowledgeChunk[] = pieces.map((p, i) => ({
      id: crypto.randomUUID().toUpperCase(), source: "document", sourceID: a.id, convID: convId, title: a.filename,
      content: p, context: "", ord: i, created: now,
    }));
    if (rebuilding) {
      const prior = this.deps.sql.exec<{ord:number;content:string;context:string}>(`SELECT ord,content,context
        FROM memory_chunks WHERE source='document' AND source_id=? AND dense=1 AND context<>''`, a.id);
      for (const c of prior) if (cs[c.ord]?.content === c.content) cs[c.ord].context = c.context;
    }
    // Publish the complete lexical index in one revision before slow provider
    // calls. A failed provider or a restart cannot truncate the lexical tail.
    const targets = this.publishDocument(cs);
    if (rebuilding) { this.status = null; return; }
    if (this.settings.contextualDocs && targets.length && cs.length > 1) {
      let summary = "";
      try {
        summary = await this.complete(docSummarySystem, `文档：${a.filename}\n\n${targets.map(c => cpPrefix(c.content, Math.floor(30000 / targets.length))).join("\n")}`);
      } catch { summary = ""; }
      for (let start = 0; valid() && start < targets.length; start += 4) {
        this.status = `正在分析「${a.filename}」${start}/${targets.length}`;
        const group: Promise<void>[] = [];
        for (let i = start; i < Math.min(start + 4, targets.length); i++) {
          const part = targets[i];
          const prev = part.ord > 0 ? cpSuffix(cs[part.ord - 1].content, 300) : "";
          const input = `文档：${a.filename}\n文档概要：${summary}\n\n上一段结尾：${prev}\n\n本段：\n${part.content}`;
          group.push(this.complete(chunkContextSystem, input).then(
            (c) => { part.context = cpPrefix(c.trim(), 400); }, () => {}));
        }
        await Promise.all(group);
      }
      if (valid()) {
        for (const c of targets) if (c.context)
          this.deps.sql.exec("UPDATE memory_chunks SET context=? WHERE id=? AND dense=1", c.context, c.id);
        this.db.backfill();
      }
    }
    await this.embedTargets(targets, valid);
    this.status = null;
  }

  private publishDocument(chunks: KnowledgeChunk[]) {
    if (!chunks.length) return [];
    let targets: KnowledgeChunk[] = [];
    const publish = () => {
      this.db.deleteChunks(chunks[0].sourceID, chunks[0].source);
      const budget = available(this.deps.sql, "memory_chunks", PERSONAL_DOCUMENT_VECTORS);
      const selected = vectorParts(chunks.map(c => c.content), budget);
      targets = chunks.filter(c => selected.has(c.ord));
      for (let i = 0; i < chunks.length; i += 64)
        this.db.insertChunks(chunks.slice(i, i + 64), [], null, selected);
    };
    if (this.deps.transaction) this.deps.transaction(publish);
    else publish();
    this.deps.changed();
    return targets;
  }

  private async embedTargets(targets: KnowledgeChunk[], valid: () => boolean) {
    if (!targets.length || !valid()) return;
    const provider = await this.embedder();
    if (!provider) return;
    const current = () => valid() && this.currentSig() === provider.signature;
    for (let i = 0; current() && i < targets.length; i += 32) {
      const batch = targets.slice(i, i + 32);
      try {
        const vs = await provider.embed(batch.map(embedText), false, undefined, () => {
          if (!current()) throw Error("片段已失效");
        });
        if (current()) batch.forEach((c, j) => this.db.setChunkVector(c.id, vs[j], provider.signature));
      } catch (err) {
        this.lastError = `向量化失败，稍后会自动补上：${errText(err)}`;
        break;
      }
    }
  }

  /// 笔记加入知识库：整篇替换这篇笔记以前的片段。笔记经常修改，不做逐段的上下文增强（省模型调用），
  /// 每段前面带上笔记路径，检索时能看出出处
  indexNote(id: string, path: string, text: string): Promise<void> {
    const epoch = this.chunkEpoch;
    const job = Symbol();
    this.invalidateNote(id);
    this.noteJobs.set(id, job);
    const valid = () => epoch === this.chunkEpoch && this.noteJobs.get(id) === job;
    return this.enqueue(async () => {
      if (!valid()) return;
      this.ensureLoaded();
      const body = text.replace(/^---\n[\s\S]*?\n---\n?/, "").trim(); // 去掉 frontmatter
      if (body) {
        const title = path.replace(/\.md$/i, "");
        const now = Date.now();
        const cs: KnowledgeChunk[] = chunkText(body).map((p, i) => ({
          id: crypto.randomUUID().toUpperCase(), source: "note", sourceID: id, convID: null, title,
          content: p, context: `笔记：${title}`, ord: i, created: now,
        }));
        await this.embedTargets(this.publishDocument(cs), valid);
      }
      this.deps.changed();
    }, true).finally(() => {
      if (this.noteJobs.get(id) === job) this.noteJobs.delete(id);
    });
  }

  private invalidateNote(id: string) {
    this.noteJobs.delete(id);
    this.getDB.existing()?.deleteChunks(id,"note");
  }

  /// 笔记删除（进回收站）：知识库片段和引用它的知识缓存都删掉；以后从回收站恢复时重新提炼
  deleteNote(id: string): void {
    this.dropKnowledge(id, true);
    if (this.db.hasPendingPages(id)) this.suggestionsChanged([id]);
    this.invalidateNote(id);
  }

  // MARK: 知识缓存（docs/memory-cache.md）：作废 → 不用 → 后台重新提炼 → 每晚对账

  /// 删除一篇笔记的全部知识缓存。deleted：来源被删除（记下来，恢复时重新提炼）
  private dropKnowledge(noteId: string, deleted: boolean): void {
    this.ensureLoadedTextOnly();
    const had = this.memories.some((m) => isKnowledge(m) && m.source?.noteId === noteId);
    const known = this.db.sourceState(noteId) != null;
    this.db.deleteBySource(noteId);
    this.db.removeDerive(noteId);
    const ids = new Set(this.memories.filter((m) => isKnowledge(m) && m.source?.noteId === noteId).map((m) => m.id));
    this.memories = this.memories.filter((m) => !ids.has(m.id));
    for (const id of ids) this.memoryVectors.delete(id);
    if (deleted && (had || known)) this.db.setSourceState(noteId, null, "deleted");
    else if (!deleted) this.db.forgetSource(noteId);
    if (had) this.deps.changed();
  }

  /// 笔记保存后调用（笔记库的保存回调）：重新计算被引用小节的哈希，变了（或小节没了）的缓存标为过期，排进防抖的重新提炼。
  /// 同一页别处的修改不影响。从回收站恢复的、以前提炼过的笔记：整篇重新提炼
  /// 页面保存后的作废检查还没做完的（哈希是异步算的）。召回和检索先等它们做完，
  /// 保存之后马上来的一轮对话不会拿到已经过期的缓存。
  private invalidating = new Set<Promise<void>>();

  /// 等所有进行中的作废检查做完
  async settled(): Promise<void> {
    while (this.invalidating.size > 0) await Promise.allSettled([...this.invalidating]);
  }

  /// 页面保存后调用：按小节哈希判断缓存是否过期。登记成进行中，召回会先等它
  sourceChanged(noteId: string, text: string, path?: string): Promise<void> {
    this.invalidateNote(noteId);
    const p = this.checkSource(noteId, text, path).finally(() => this.invalidating.delete(p));
    this.invalidating.add(p);
    return p;
  }

  private async checkSource(noteId: string, text: string, path?: string): Promise<void> {
    this.ensureLoadedTextOnly();
    // 这篇笔记上有页面修改建议（或有还没找到页面的建议，可能就是这篇新建的）：通知打开着它的客户端重新算预览
    if (this.deps.suggestionsChanged && this.db.hasPendingPages(noteId)) this.suggestionsChanged([noteId]);
    const rows = this.memories.filter((m) => isKnowledge(m) && m.source?.noteId === noteId);
    if (rows.length === 0) {
      if (this.db.sourceState(noteId) === "deleted") {
        this.db.setSourceState(noteId, path ?? null, "active");
        this.scheduleDerive(noteId, true);
      }
      return;
    }
    if (path && rows.some((m) => m.source!.path !== path)) {
      this.db.setSourcePath(noteId, path);
      for (const m of rows) m.source = { ...m.source!, path };
    }
    const hashes = new Map<string, string | null>();
    for (const a of new Set(rows.map((m) => m.source!.anchor))) hashes.set(a, await sectionHash(text, a));
    let staled = 0;
    for (const m of rows) {
      // 等哈希的时候可能被删了
      if (!this.memories.includes(m)) continue;
      const h = hashes.get(m.source!.anchor) ?? null;
      if (h === m.source!.hash || m.stale) continue;
      m.stale = true;
      this.db.setStale(m.id, true);
      staled++;
    }
    if (staled > 0 || rows.some((m) => m.stale)) this.scheduleDerive(noteId, false);
    if (staled > 0) this.deps.changed();
  }

  /// 排进重新提炼的队列：每次修改都把时间往后推（防抖）
  scheduleDerive(noteId: string, full: boolean, delay = this.deriveDelayMs): void {
    const due = Date.now() + delay;
    this.db.scheduleDerive(noteId, due, full);
    this.deps.wakeAt?.(due);
  }

  /// 下一次需要后台处理（重新提炼）的时间；没有为 null
  nextDueAt(): number | null {
    const db = this.getDB.existing();
    if (!db) return null;
    const due = [db.nextDerive(), db.nextSpeechEdit()].filter((d): d is number => d != null);
    return due.length ? Math.min(...due) : null;
  }

  /// DO alarm 调用：处理到期的重新提炼
  runDue(): Promise<void> {
    const due = this.nextDueAt();
    if (due == null || due > Date.now()) return Promise.resolve();
    return this.enqueue(async () => {
      this.ensureLoaded();
      for (const { noteId, full } of this.db.dueDerivations(Date.now())) {
        this.db.removeDerive(noteId);
        try {
          await this.deriveNote(noteId, full);
        } catch (e) {
          this.lastError = `提炼知识缓存失败：${errText(e)}`;
          this.scheduleDerive(noteId, full, 30 * 60_000); // 稍后重试，期间过期的条目继续不用
        }
      }
      for (const e of this.db.dueSpeechEdits(Date.now())) {
        this.db.removeSpeechEdit(e.noteId);
        await this.fixesFromEdit(e.path, e.before, e.after);
      }
    });
  }

  /// 助理用 note_read 读了一篇笔记（每晚把读得多的实体页补进缓存）
  noteRead(noteId: string): void {
    this.db.countRead(noteId, ymd(Date.now(), this.tz));
  }

  /// 提炼一篇笔记：full = 整篇；否则只提炼 anchors（不给时为过期的小节）。只有实体页参与，其余删掉缓存
  async deriveNote(noteId: string, full: boolean, anchors?: string[]): Promise<void> {
    const epoch = this.memoryEpoch;
    const notes = this.notes;
    if (!notes) return;
    this.ensureLoadedTextOnly();
    const page = notes.get(noteId);
    if (!page || !isEntity(page)) {
      this.dropKnowledge(noteId, !page);
      return;
    }
    const rows = () => this.memories.filter((m) => isKnowledge(m) && m.source?.noteId === noteId);
    const all = pageAnchors(page.content);
    let todo: string[];
    if (full) todo = all;
    else if (anchors) todo = anchors;
    else {
      const stale = [...new Set(rows().filter((m) => m.stale).map((m) => m.source!.anchor))];
      // 没有缓存（第一次）或者有小节不在了（改了标题）：整篇提炼
      if (rows().length === 0 || stale.some((a) => sectionText(page.content, a) === null)) { full = true; todo = all; }
      else todo = stale;
    }
    const e = await this.embedder();
    const sig = e?.signature ?? null;
    let changed = false;
    for (const anchor of todo) {
      const old = rows().filter((m) => m.source!.anchor === anchor);
      const text = sectionText(page.content, anchor);
      if (text === null) {
        for (const m of old) this.removeKnowledgeRow(m.id);
        changed ||= old.length > 0;
        continue;
      }
      const hash = (await sectionHash(page.content, anchor))!;
      const input = deriveInput(text);
      let items: string[] = [];
      // 只有标题、没有正文的小节不用问模型
      if (cpLen(input.replace(/^#+\s.*$/m, "").trim()) >= 4) {
        const prompt = `页面：${page.title}（类型：${page.type}，路径：${page.path}）\n小节：${anchor || "整篇"}\n\n## 原来的条目\n`
          + (old.length ? old.map((m) => `- ${m.content}`).join("\n") : "（无）") + `\n\n## 这一节的原文\n${cpPrefix(input, 6000)}`;
        const out = await this.complete(deriveSystem, prompt);
        const parsed = parseItems(out);
        if (!parsed) throw new Error("模型输出无法解析");
        items = parsed;
      }
      // 提炼期间页面又改了：这次的结果不算，等下一次（保持过期）
      if (epoch !== this.memoryEpoch) return;
      const latest = notes.get(noteId);
      if (!latest || latest.rev !== page.rev) { this.scheduleDerive(noteId, full); return; }
      const fresh = items.filter((t) => !old.some((m) => m.content === t));
      let vs: (Float32Array | null)[] = fresh.map(() => null);
      if (fresh.length && e) {
        try { vs = await e.embed(fresh); } catch { /* 之后补算 */ }
        // 等向量时也可能发生保存或删除。复核之后再同步替换整节，避免复活旧事实。
        if (epoch !== this.memoryEpoch) return;
        if (notes.get(noteId)?.rev !== page.rev) { this.scheduleDerive(noteId, true); return; }
      }
      if (epoch !== this.memoryEpoch) return;
      const source = { noteId, path: page.path, anchor, hash, rev: page.rev };
      const now = Date.now();
      for (const m of old) {
        if (items.includes(m.content)) {
          m.source = source;
          m.stale = false;
          m.category = page.type || m.category;
          this.db.setSource(m.id, source, false, m.updated);
        } else {
          this.removeKnowledgeRow(m.id);
          changed = true;
        }
      }
      if (fresh.length) {
        fresh.forEach((content, i) => {
          const m: MemoryItem = {
            id: crypto.randomUUID().slice(0, 8).toLowerCase(), content, category: page.type || "实体", core: false,
            sourceConv: null, created: now, updated: now, kind: "knowledge", expires: null, source, stale: false, hits: 0, lastUsed: null,
          };
          const v = vs[i] ?? null;
          this.db.upsert(m, v, v ? sig : null);
          this.memories.unshift(m);
          if (v && sig === this.loadedSig) this.memoryVectors.set(m.id, v);
        });
        changed = true;
      }
      changed ||= old.length > 0;
    }
    if (full) {
      for (const m of rows()) if (!all.includes(m.source!.anchor)) { this.removeKnowledgeRow(m.id); changed = true; }
    }
    this.db.setSourceState(noteId, page.path, "active", Date.now());
    if (changed) this.deps.changed();
  }

  private removeKnowledgeRow(id: string): void {
    this.db.deleteMemory(id);
    this.memories = this.memories.filter((m) => m.id !== id);
    this.memoryVectors.delete(id);
  }

  /// 「重建」：清空知识缓存，从知识库的全部实体页重新提炼
  rebuildKnowledge(): Promise<void> {
    return this.enqueue(async () => {
      this.ensureLoaded();
      const notes = this.notes;
      if (!notes) return;
      for (const m of this.memories.filter(isKnowledge)) this.removeKnowledgeRow(m.id);
      const pages = notes.entityPages();
      this.deps.changed();
      for (let i = 0; i < pages.length; i++) {
        this.status = `正在提炼知识缓存 ${i}/${pages.length}`;
        try {
          await this.deriveNote(pages[i].id, true);
        } catch (e) {
          this.lastError = `提炼知识缓存失败：${errText(e)}`;
          this.scheduleDerive(pages[i].id, true, 30 * 60_000);
        }
      }
      this.status = null;
      this.enforceKnowledgeCap();
      this.deps.changed();
    });
  }

  /// 总量上限：超出时按命中次数加最近使用的衰减分淘汰
  private enforceKnowledgeCap(): number {
    const ks = this.memories.filter(isKnowledge);
    if (ks.length <= KNOWLEDGE.maxItems) return 0;
    const now = Date.now();
    const score = (m: MemoryItem) => (m.hits ?? 0) + 5 * Math.exp(-(now - (m.lastUsed ?? m.updated)) / (14 * 24 * DAY_H));
    const drop = [...ks].sort((a, b) => score(a) - score(b)).slice(0, ks.length - KNOWLEDGE.maxItems);
    for (const m of drop) this.removeKnowledgeRow(m.id);
    return drop.length;
  }

  /// 每晚对账：删除到期的近期状态、全量核对哈希、补进热数据、淘汰冷数据、控制总量
  async reconcile(): Promise<void> {
    this.ensureLoaded();
    const now = Date.now();
    this.db.setMeta("reconcile.at", String(now));
    let changed = false;
    // 到期的近期状态
    const expired = this.personal().filter((m) => isExpired(m, now));
    if (expired.length) {
      await this.apply(expired.map((m) => ({ op: "delete", id: m.id })), newBatch(), null, "近期状态到期");
      changed = true;
    }
    const notes = this.notes;
    if (notes) {
      // 全量核对哈希（有些变化会漏过保存通知：批量导入、恢复历史版本等）
      const bySource = new Map<string, MemoryItem[]>();
      for (const m of this.memories) if (isKnowledge(m) && m.source) bySource.set(m.source.noteId, [...(bySource.get(m.source.noteId) ?? []), m]);
      for (const [noteId, rows] of bySource) {
        const page = notes.get(noteId);
        if (!page || !isEntity(page)) { this.dropKnowledge(noteId, !page); changed = true; continue; }
        await this.checkSource(noteId, page.content, page.path);
        if (rows.some((m) => m.stale)) changed = true;
      }
      // 热数据：过去 7 天读过 3 次以上、还没有缓存的实体页
      const since = ymd(now - 6 * 24 * DAY_H, this.tz);
      for (const [noteId, n] of this.db.readCounts(since)) {
        if (n < KNOWLEDGE.hotReads || bySource.has(noteId)) continue;
        const page = notes.get(noteId);
        if (page && isEntity(page)) this.scheduleDerive(noteId, true, 0);
      }
    }
    // 冷数据：30 天没用到的知识缓存（原文还在知识库里）
    const cold = this.memories.filter((m) => isKnowledge(m) && now - (m.lastUsed ?? m.updated) > KNOWLEDGE.evictDays * 24 * DAY_H);
    for (const m of cold) this.removeKnowledgeRow(m.id);
    if (cold.length || this.enforceKnowledgeCap() > 0) changed = true;
    if (changed) this.deps.changed();
  }

  deleteDocument(id: string): void {
    this.ensureLoaded();
    this.docJobs.delete(id);
    this.db.deleteChunks(id,"document");
    this.deps.changed();
  }

  documents(): DocumentSummary[] {
    return this.db.documents();
  }

  forgetConversation(convId: string): void {
    // Backfill holds a snapshot across multiple conversations, so invalidate the job as a whole.
    this.backfillEpoch++;
    this.conversationJobs.delete(convId);
    this.db.deleteConversationChunks(convId);
    this.deps.changed();
  }

  // MARK: 定期整理

  lastConsolidation(): number | null {
    const meta = Number(this.db.meta("consolidate.at") ?? NaN);
    const fromSettings = this.settings.lastConsolidation;
    const vals = [Number.isFinite(meta) ? meta : null, fromSettings].filter((x): x is number => typeof x === "number");
    return vals.length ? Math.max(...vals) : null;
  }

  /// 下一次需要 consolidateIfDue 做事的时间（对账、每日整理、更新语音识别词表）；没有要做的为 null。
  /// DO 的 alarm 按它安排，空闲用户不用每小时醒一次
  nextMaintenanceAt(): number | null {
    this.ensureLoaded();
    if (!this.memories.length) return null;
    const now = Date.now();
    const times: number[] = [];
    const lastRec = Number(this.db.meta("reconcile.at") ?? NaN);
    times.push(Number.isFinite(lastRec) ? lastRec + 20 * DAY_H : now);
    if (this.settings.dailyConsolidate && this.personal().length >= 10) {
      const last = this.lastConsolidation();
      times.push(last != null ? last + 20 * DAY_H : now);
    }
    if (this.settings.speechUseMemory && this.memories.length >= 3) {
      const at = Number(this.db.meta("speech.vocab.at") ?? NaN);
      if (!Number.isFinite(at)) times.push(now);
      else if (this.memories.some((m) => m.updated > at)) times.push(at + 12 * DAY_H);
    }
    return Math.min(...times);
  }

  async consolidateIfDue(): Promise<void> {
    if (!this.getDB.existing()) return;
    this.ensureLoaded();
    const vocab = this.refreshVocabularyIfNeeded();
    // 每晚对账（知识缓存、到期的近期状态）不受「每日整理」开关影响
    const lastRec = Number(this.db.meta("reconcile.at") ?? NaN);
    const rec = Number.isFinite(lastRec) && Date.now() - lastRec < 20 * DAY_H ? Promise.resolve() : this.enqueue(() => this.reconcile());
    const st = this.settings;
    if (!st.dailyConsolidate || this.personal().length < 10) { await Promise.all([vocab, rec]); return; }
    const last = this.lastConsolidation();
    if (last != null && Date.now() - last < 20 * DAY_H) { await Promise.all([vocab, rec]); return; }
    await Promise.all([vocab, rec, this.consolidate()]);
  }

  consolidate(): Promise<void> {
    const epoch = this.memoryEpoch;
    return this.enqueue(async () => {
      if (epoch !== this.memoryEpoch) return;
      this.ensureLoaded();
      // 只整理个人记忆（知识缓存跟着页面变）
      const mine = this.personal();
      if (mine.length === 0) return;
      const tz = this.tz;
      this.status = "正在整理记忆…";
      const batch = newBatch();
      // 按类别分组，每组最多 150 条，避免单次输入过长
      const byCat = new Map<string, MemoryItem[]>();
      for (const m of mine) {
        const g = byCat.get(m.category) ?? [];
        g.push(m);
        byCat.set(m.category, g);
      }
      const groups: MemoryItem[][] = [];
      for (const g of byCat.values()) for (let i = 0; i < g.length; i += 150) groups.push(g.slice(i, i + 150));
      const coreList = mine.filter((m) => m.core).map((m) => line(m, tz)).join("\n");
      const all: string[] = [];
      let pendingAdded = 0;
      for (const g of groups) {
        const input = `当前时间：${displayDate(Date.now(), tz)}\n\n## 当前的核心资料（供参考）\n${coreList}\n\n## 待整理的记忆\n`
          + g.map((m) => line(m, tz)).join("\n");
        try {
          const out = await this.complete(consolidateSystem + this.contentLanguage(), input);
          if (epoch !== this.memoryEpoch) return;
          const ops = parseOps(out)?.filter(op => op.op === "add" || g.some(m => m.id === op.id && this.memories.includes(m)));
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

  // MARK: 迁移（一次性）：旧记忆分成个人记忆和页面修改建议

  /// 迁移的进度（memory_meta 里的 migrate.*）
  migration(): { state: "none" | "running" | "done"; done: number; total: number; suggestions: number; at: number | null } {
    const raw = this.db.meta("migrate.progress");
    let p = { state: "none" as "none" | "running" | "done", done: 0, total: 0, suggestions: 0, at: null as number | null };
    if (raw) { try { p = { ...p, ...JSON.parse(raw) }; } catch { /* 忽略 */ } }
    return p;
  }

  private setMigration(p: ReturnType<MemoryService["migration"]>): void {
    this.db.setMeta("migrate.progress", JSON.stringify(p));
  }

  /// 由模型把现有的个人记忆分成两类：个人记忆补上分类和到期时间；客观的工作事实按页面分组成修改建议，放进待确认列表
  /// （确认写进页面后才删除原来的记忆）。做过的条目记在 migrate.seen，重复调用不会重复处理；force 时重新检查没处理过的
  migrate(force = false): Promise<void> {
    const epoch = this.memoryEpoch;
    const cur = this.migration();
    if (cur.state === "running" || (cur.state === "done" && !force)) return Promise.resolve();
    this.setMigration({ ...cur, state: "running" });
    return this.enqueue(async () => {
      this.ensureLoaded();
      const tz = this.tz;
      let seen = new Set<string>();
      try { seen = new Set(JSON.parse(this.db.meta("migrate.seen") ?? "[]")); } catch { /* 忽略 */ }
      // 已经在待确认建议里的不再处理
      for (const p of this.db.pending()) for (const id of p.page?.sourceIds ?? []) seen.add(id);
      const todo = this.personal().filter((m) => !seen.has(m.id));
      const prog = { state: "running" as const, done: 0, total: todo.length, suggestions: cur.suggestions, at: Date.now() };
      this.setMigration(prog);
      const pages = this.notes ? this.notes.entityPages().slice(0, 200)
        .map((p) => `- ${p.path}（类型：${p.type}${p.headings.length ? `；小节：${p.headings.join("、")}` : ""}）`).join("\n") : "";
      try {
        for (let i = 0; i < todo.length; i += 60) {
          const group = todo.slice(i, i + 60);
          this.status = `正在整理旧记忆 ${i}/${todo.length}`;
          const input = `当前时间：${displayDate(Date.now(), tz)}\n\n## 知识库里的相关页面\n${pages || "（没有实体页）"}\n\n## 记忆\n` + group.map((m) => line(m, tz)).join("\n");
          const out = await this.complete(migrateSystem + this.contentLanguage(), input);
          if (epoch !== this.memoryEpoch) return;
          const parsed = parseMigration(out, tz);
          if (!parsed) throw new Error("模型输出无法解析");
          const ids = new Set(group.filter(m => this.memories.includes(m)).map((m) => m.id));
          const batch = newBatch();
          const ops: MemoryOp[] = [];
          for (const k of parsed.keep) {
            const m = this.memories.find((x) => x.id === k.id);
            if (!m || !ids.has(k.id)) continue;
            const op: MemoryOp = { op: "update", id: k.id };
            if (k.category && k.category !== m.category) op.category = k.category;
            if (k.expires != null && k.expires !== m.expires) op.expires = k.expires;
            if (op.category || op.expires !== undefined) ops.push(op);
          }
          if (ops.length) await this.apply(ops, batch, null, "迁移整理");
          if (epoch !== this.memoryEpoch) return;
          for (const m of group) if (!this.memories.includes(m)) ids.delete(m.id);
          // A page contains a single model synthesis. Never trim a changed
          // source ID and keep its text mixed into another record.
          const original = new Set(group.map(m => m.id));
          const used = new Set<string>();
          const sugg: PageSuggestion[] = [];
          for (const p of parsed.pages) {
            const sources = [...new Set(p.sourceIds)].filter(id => original.has(id));
            if (!sources.length || sources.some(id => !ids.has(id) || used.has(id))) continue;
            for (const id of sources) used.add(id);
            sugg.push({...p, sourceIds:sources});
          }
          if (sugg.length && this.notes) this.queuePages(sugg, batch, null);
          for (const id of ids) seen.add(id);
          this.db.setMeta("migrate.seen", JSON.stringify([...seen]));
          prog.done += group.length;
          prog.suggestions += this.notes ? sugg.length : 0;
          this.setMigration(prog);
          this.deps.changed();
        }
        this.setMigration({ ...prog, state: "done", at: Date.now() });
        this.lastError = null;
      } catch (e) {
        this.lastError = `整理旧记忆失败：${errText(e)}`;
        this.setMigration({ ...prog, state: "none" });
      } finally {
        this.status = null;
        this.deps.changed();
      }
    });
  }

  // MARK: 语音识别热词

  private loadVocabulary(): void {
    const s = this.getDB.existing()?.meta("speech.vocab");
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

  // Keep stale and expired source text out of both generation and cached ASR hints.
  private vocabularySources(): string[] {
    const now = Date.now();
    return this.memories.filter((m) => !m.stale && !isExpired(m, now))
      .sort((a, b) => Number(b.core) - Number(a.core) || b.updated - a.updated)
      .slice(0, 400).map((m) => m.content);
  }

  excludedVocabulary(): string[] {
    return JSON.parse(this.db.meta("speech.excluded") ?? "[]");
  }

  // Store the user's decisions independently of the replaceable model output.
  setExcluded(word: string, excluded: boolean): boolean {
    const list = this.excludedVocabulary();
    const matches = (w: string) => termKey(w) === termKey(word);
    if (list.some(matches) === excluded) return true;
    if (excluded && !this.vocabulary().includes(word)) return false;
    this.db.setMeta("speech.excluded", JSON.stringify(excluded ? [...list, word] : list.filter(w => !matches(w))));
    this.deps.changed();
    return true;
  }

  vocabulary(): string[] {
    this.ensureLoaded();
    if (!this.speechVocabulary.length) return [];
    const text = this.vocabularySources().join("\n");
    const excluded = new Set(this.excludedVocabulary().map(termKey));
    return this.speechVocabulary.filter((w) => !excluded.has(termKey(w)) && !/[\x00-\x1f\x7f]/.test(w) && text.includes(w));
  }

  /// 识别时用的提示词：自定义热词在前，记忆热词在后，去重
  speechHints(limit = 100): string[] {
    const st = this.settings;
    if (!st.speechUseMemory || limit <= 0) return [];
    this.ensureLoaded();
    const seen = new Set<string>();
    const out: string[] = [];
    // 识别纠错的正确写法最优先（待确认的也算：多一个热词无害）
    for (const w of [...this.allSpeechFixes().map((f) => f.right), ...st.speechCustomTerms, ...this.vocabulary()]) {
      const k = termKey(w);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(w);
      if (out.length >= limit) break;
    }
    return out;
  }

  // MARK: 语音识别纠错

  /// 确认过的识别纠错（转写时直接替换）
  speechFixes(): SpeechFix[] {
    try {
      const arr = JSON.parse(this.db.meta("speech.fixes") ?? "[]");
      return Array.isArray(arr) ? arr.filter((f): f is SpeechFix => !!f && typeof f.wrong === "string" && typeof f.right === "string" && !!f.wrong && !!f.right) : [];
    } catch { return []; }
  }

  /// 确认过的和待确认的（热词、整理纪要参考用）
  allSpeechFixes(): (SpeechFix & { confirmed: boolean })[] {
    const out = this.speechFixes().map((f) => ({ ...f, confirmed: true }));
    for (const p of this.db.pending()) {
      if (p.kind === "speech" && p.speech && !out.some((f) => f.wrong === p.speech!.wrong)) out.push({ ...p.speech, confirmed: false });
    }
    return out;
  }

  private writeSpeechFixes(list: SpeechFix[]): void {
    this.db.setMeta("speech.fixes", JSON.stringify(list));
    this.deps.changed();
  }

  // Compare and replace in a single write, including renaming the misrecognized form.
  editSpeechFix(previous: SpeechFix | null, next: SpeechFix | null): boolean {
    const list = this.speechFixes();
    const index = previous ? list.findIndex(f => f.wrong === previous.wrong) : -1;
    if (previous && (index < 0 || list[index].right !== previous.right || list[index].at !== previous.at)) return false;
    if (next && list.some((f, i) => i !== index && f.wrong === next.wrong)) return false;
    if (next) list[index < 0 ? list.length : index] = { ...next, at: Date.now() };
    else if (index >= 0) list.splice(index, 1);
    this.writeSpeechFixes(list);
    return true;
  }

  /// 确认一条纠错：同一个错误写法只留最新的
  saveSpeechFix(f: SpeechFix): void {
    this.forgetRejected(f);
    this.writeSpeechFixes([...this.speechFixes().filter((x) => x.wrong !== f.wrong), { wrong: f.wrong, right: f.right, at: Date.now() }]);
  }

  /// 用户拒绝过的纠错对：自动提取时不再提（用户自己添加、确认，或者亲手又改了一次时解除）
  rejectedSpeechFixes(): SpeechFix[] {
    try {
      const arr = JSON.parse(this.db.meta("speech.rejected") ?? "[]");
      return Array.isArray(arr) ? arr.filter((f): f is SpeechFix => !!f && typeof f.wrong === "string" && typeof f.right === "string") : [];
    } catch { return []; }
  }

  private rememberRejected(f: SpeechFix): void {
    const list = this.rejectedSpeechFixes().filter((x) => !(x.wrong === f.wrong && x.right === f.right));
    this.db.setMeta("speech.rejected", JSON.stringify([...list, { wrong: f.wrong, right: f.right, at: Date.now() }].slice(-REJECTED_SPEECH_LIMIT)));
  }

  private forgetRejected(f: SpeechFix): void {
    const list = this.rejectedSpeechFixes();
    const next = list.filter((x) => !(x.wrong === f.wrong && x.right === f.right));
    if (next.length !== list.length) this.db.setMeta("speech.rejected", JSON.stringify(next));
  }

  /// 用户亲手改了一篇笔记（HTTP 保存，不含助理、转写、合并进来的修改）：会议记录、灵感笔记的修改攒起来，
  /// 停手一会儿后比较第一次改之前和最后一次的内容，找识别纠错。before 是用户改的那一版，after 是用户交上来的
  noteEdited(noteId: string, path: string, before: string, after: string): void {
    if (!this.settings.autoMemory || before === after || !speechNoteKind(path, this.deps.config())) return;
    const due = Date.now() + this.speechEditDelayMs;
    const prev = this.db.speechEdit(noteId);
    if (prev && prev.after === before) {
      // 接着上一次改的（中间没有别人写过）：保留最早的改前内容，往后推
      this.db.putSpeechEdit(noteId, path, prev.before, after, due);
    } else {
      // 接不上（中间别处改过）：之前攒的一段马上处理，这次另起一段
      if (prev) void this.enqueue(() => this.fixesFromEdit(prev.path, prev.before, prev.after));
      this.db.putSpeechEdit(noteId, path, before, after, due);
    }
    this.deps.wakeAt?.(due);
  }

  /// 比较一段修改，模型判断后把识别纠错放进待确认
  private async fixesFromEdit(_path: string, before: string, after: string): Promise<void> {
    const cands = editCandidates(before, after);
    if (!cands.length) return;
    const epoch = this.memoryEpoch;
    try {
      const fixes = parseEditFixes(await this.complete(editFixesSystem, editFixesInput(cands)), cands);
      if (!fixes) throw new Error("模型输出无法解析");
      if (epoch !== this.memoryEpoch || !fixes.length) return;
      // 亲手改的是最直接的证据：以前拒绝过的同一对也重新提出来
      for (const f of fixes) this.forgetRejected(f);
      this.queueSpeechFixes(fixes, newBatch(), null);
    } catch (err) {
      this.lastError = `从修改里找识别纠错失败：${errText(err)}`;
    }
  }

  removeSpeechFix(wrong: string): boolean {
    const list = this.speechFixes();
    const next = list.filter((x) => x.wrong !== wrong);
    if (next.length === list.length) return false;
    this.writeSpeechFixes(next);
    return true;
  }

  /// 从对话里提取到的纠错进待确认（已经确认过、已经在等确认的同一对不重复），在对话里说一声记了什么
  private queueSpeechFixes(fixes: SpeechFix[], batch: string, convId: string | null): void {
    const known = this.allSpeechFixes();
    const rejected = this.rejectedSpeechFixes();
    const same = (a: SpeechFix) => (b: SpeechFix) => a.wrong === b.wrong && a.right === b.right;
    const fresh = fixes.filter((f) => !known.some(same(f)) && !rejected.some(same(f)));
    if (!fresh.length) return;
    this.db.addPendingSpeech(fresh, batch, convId);
    const list = fresh.map((f) => this.t("「{wrong}」→「{right}」", { wrong: f.wrong, right: f.right })).join(this.lang === "en" ? ", " : "、");
    this.deps.note(convId, this.t("记下了语音识别纠错：{list}。已经用在识别热词里；到 设置 > 记忆 的待确认里保存后，转写时会直接替换。", { list }));
    this.deps.changed();
  }

  /// 没有词表，或者记忆有了明显变化时重新生成
  async refreshVocabularyIfNeeded(): Promise<void> {
    this.ensureLoaded();
    if (!this.settings.speechUseMemory || this.memories.length < 3) return;
    const at = Number(this.db.meta("speech.vocab.at") ?? NaN);
    const changed = this.memories.filter((m) => m.updated > at).length;
    if (!Number.isFinite(at) || changed >= 5 || (changed > 0 && Date.now() - at > 12 * DAY_H))
      await this.refreshVocabulary();
  }

  // Concurrent refreshes share one model call and its result, independent of other background jobs.
  private generating?: Promise<string | null>;

  refreshVocabulary(): Promise<string | null> {
    if (this.generating) return this.generating;
    let error: string | null = null;
    this.generating = this.enqueue(async () => {
      try {
        this.ensureLoaded();
        const input = this.vocabularySources().join("\n");
        const terms = input ? parseTerms(await this.complete(vocabSystem, input)) : [];
        if (!terms) throw new Error("模型输出无法解析");
        if (input !== this.vocabularySources().join("\n")) throw new Error("记忆已变化，请重试");
        if (this.lastError?.startsWith("生成语音热词失败")) this.lastError = null;
        this.saveVocabulary(terms.filter(w => !/[\x00-\x1f\x7f]/.test(w) && input.includes(w)));
      } catch (err) {
        this.lastError = `生成语音热词失败：${errText(err)}`;
        error = trError(this.lang, this.lastError);
        this.deps.changed();
      }
    }).then(() => error).finally(() => { this.generating = undefined; });
    return this.generating;
  }

  // MARK: 统计 / 清空

  indexedRatio(): string {
    this.ensureLoaded();
    const stats = this.getDB.existing()?.chunkStats(this.loadedSig);
    const total = this.memories.length + (stats?.total ?? 0);
    const done = this.memories.filter((m) => this.memoryVectors.has(m.id)).length
      + (stats?.done ?? 0);
    return total === 0 ? "—" : `${done}/${total}`;
  }

  /// GET /api/memory 的内容
  snapshot() {
    this.ensureLoaded();
    return {
      memories: [...this.memories],
      pending: this.pending(),
      knowledge: {
        items: this.memories.filter(isKnowledge).length,
        stale: this.memories.filter((m) => isKnowledge(m) && m.stale).length,
        max: KNOWLEDGE.maxItems,
        queued: this.db.derivations().length,
        available: this.notes != null,
      },
      coreChars: this.coreItems().reduce((n, m) => n + cpLen(m.content), 0),
      migration: this.migration(),
      documents: this.documents(),
      conversationChunks: this.db.chunkStats(this.loadedSig).conversations,
      indexed: this.indexedRatio(),
      vocabulary: this.vocabulary(),
      excludedVocabulary: this.excludedVocabulary(),
      speechFixes: this.speechFixes(),
      status: this.status && trError(this.lang, this.status),
      lastError: this.lastError && trError(this.lang, this.lastError),
      lastConsolidation: this.lastConsolidation(),
    };
  }

  wipe(memories: boolean, knowledge: boolean): void {
    this.ensureLoaded();
    if (memories) this.memoryEpoch++;
    if (knowledge) this.chunkEpoch++;
    this.status = null;
    const hadPages = memories && this.db.hasPendingPages(null);
    this.db.wipe(memories, knowledge);
    if (memories) {
      this.saveVocabulary([]);
      this.db.setMeta("speech.rejected", null);
      this.db.setMeta("migrate.progress", null);
      this.db.setMeta("migrate.seen", null);
    }
    this.reloadFromDB();
    if (hadPages) this.suggestionsChanged([]);
    this.deps.changed();
  }

  // MARK: 工具

  tools(): AgentToolDef[] {
    const tz = () => this.tz;
    return [
      {
        name: "memory_search",
        description: "搜索用户的记忆、以前的对话和用户发过的文档。系统已自动附上最相关的几条；检索只覆盖已入库的片段。需要核对全文或查找未命中的关键词时，按结果中的 note_read 或 read_attachment 入口用 query 搜索原文。",
        schema: Schema.object({
          query: Schema.string("要找什么，用一句完整的话描述效果最好"),
          scope: Schema.enumString(["all", "memories", "conversations", "documents"], "范围：all 全部（默认）、memories 记忆、conversations 以前的对话、documents 文档"),
          limit: Schema.number("返回条数，默认 8，最多 20"),
        }, ["query"]),
        where: "server",
        run: async (args, ctx) => {
          const q = argString(args, "query");
          if (!q) throw new ToolError("query 为空");
          const s = argString(args, "scope") ?? "all";
          const scope: SearchScope = (["all", "memories", "conversations", "documents"] as const).find((x) => x === s) ?? "all";
          const limit = Math.min(Math.max(Math.trunc(argNumber(args, "limit") ?? 8), 1), 20);
          const { hits, degraded } = await this.search(q, { scope, limit, signal: ctx.signal, stageTimeoutMs: TOOL_SEARCH_TIMEOUT });
          if (degraded) ctx.reportStatus?.(`检索已降级：${degraded}`);
          if (hits.length === 0) return { text: degraded ? `（${degraded}）\n没有找到相关内容。` : "没有找到相关内容。" };
          const readable = hits.some(h => h.chunk?.source === "document" && h.chunk.convID === ctx.convId)
            ? { convId: ctx.convId, uploads: new Set(ctx.attachments().filter(a => isChatUpload(a, ctx.userId)).map(a => a.id)) }
            : undefined;
          let out = degraded ? `（${degraded}）\n` : "";
          hits.forEach((h, i) => {
            if (h.memory) {
              out += `\n${i + 1}. [记忆] ` + this.promptLine(h.memory, tz());
            } else if (h.chunk) {
              const c = h.chunk;
              const src = c.source === "document" ? `文档「${c.title}」` : c.source === "note" ? `笔记「${c.title}」` : c.title;
              out += `\n${i + 1}. [${src}，${ymd(c.created, tz())}${readHint(c, readable)}]\n${c.content}`;
            }
            out += `\n   相关度：${h.score.toFixed(2)}`;
          });
          return { text: out };
        },
      },
      {
        name: "memory_save",
        description: "保存一条关于用户本人的个人记忆：身份与角色、偏好、对助理的要求、习惯与作息、对别人的主观看法、私人生活、近期状态（要给 expires）。" +
          "关于人、组织、项目的客观事实不要存成记忆，用笔记工具（note_search 找到页面后 note_append / note_edit，没有就 note_create）写进知识库页面。" +
          "系统会在每轮对话后自动提取记忆，通常不需要手动调用；用户明确要求「记住……」时使用。",
        schema: Schema.object({
          content: Schema.string("要记住的内容，一句话，用第三人称「用户……」"),
          category: Schema.enumString(MEMORY_CATEGORIES, "类别"),
          core: Schema.boolean("是否为核心资料（几乎每次对话都用得上的基本信息）"),
          expires: Schema.string("近期状态的到期日期 YYYY-MM-DD（例如「这周出差」写本周日）；长期有效的不填"),
        }, ["content"]),
        where: "server",
        run: async (args, ctx) => {
          const c = argString(args, "content") ?? "";
          if (!c) throw new ToolError("content 为空");
          const m = await this.add(c, argString(args, "category") ?? "其他", argBool(args, "core") ?? false,
            ctx?.convId ?? null, "助理按用户要求保存", expiresAt(argString(args, "expires"), this.tz));
          return { text: m ? `已记住（id: ${m.id}）` : "已有相同的记忆，没有重复保存。" };
        },
      },
      {
        name: "memory_update",
        description: "修改一条已有的个人记忆（例如用户纠正了信息）。标着「知识库 [[页面]]」的条目来自知识库页面，不能在这里改，要改页面本身。",
        schema: Schema.object({
          id: Schema.string("记忆 id"),
          content: Schema.string("修改后的完整内容"),
          category: Schema.enumString(MEMORY_CATEGORIES, "类别"),
          core: Schema.boolean("是否为核心资料"),
          expires: Schema.string("到期日期 YYYY-MM-DD；写 none 清除"),
        }, ["id"]),
        where: "server",
        run: async (args) => {
          const ex = argString(args, "expires");
          const ok = await this.update(argString(args, "id") ?? "", argString(args, "content"), argString(args, "category"),
            argBool(args, "core"), "助理按用户要求修改", ex == null || ex === "" ? undefined : ex === "none" ? null : expiresAt(ex, this.tz) ?? undefined);
          return { text: ok ? "已修改" : "没有找到该记忆，或者内容没有变化" };
        },
      },
      {
        name: "memory_delete",
        description: "删除一条个人记忆（用户要求忘掉，或信息已经不对）。知识库页面来的条目要改页面本身。",
        schema: Schema.object({ id: Schema.string("记忆 id") }, ["id"]),
        where: "server",
        run: async (args) => {
          const ok = await this.delete(argString(args, "id") ?? "", "助理按用户要求删除");
          return { text: ok ? "已删除" : "没有找到该记忆" };
        },
      },
    ];
  }

  handleHTTP(req: Request, subpath: string, probe?: () => boolean): Promise<Response> {
    return handleMemoryHTTP(this, req, subpath, probe);
  }
}

function hit(id: string, kind: "memory" | "chunk", text: string, payload: { memory?: MemoryItem; chunk?: KnowledgeChunk }, vector: number): SearchHit {
  return { id, kind, ...payload, text, vector, keyword: 0, fused: 0, rerank: null, score: 0 };
}

/// 「好的」「谢谢」「继续」这类没有新信息的话：不值得为它单独请求一次模型来提取记忆
export function trivialTurn(user: Pick<ChatMessage, "text" | "attachments">): boolean {
  if (user.attachments?.length) return false;
  const t = user.text.trim().replace(/[\s。．.！!？?～~,，、…]+/gu, "").toLowerCase();
  if (!t) return true;
  if ([...t].length > 8) return false;
  return /^(好的?|好吧|好嘞|行|可以|嗯+|哦+|噢|对|是的?|没错|明白了?|知道了|了解|收到|谢谢你?|多谢|谢了|感谢|辛苦了?|继续|接着说?|然后呢?|还有吗|不用了|没事了?|算了|再见|拜拜|晚安|早安|你好|在吗|ok(ay)?|k|yes|yep|yeah|no|nope|sure|thanks?|thankyou|thx|ty|great|nice|cool|gotit|continue|goon|more|hi|hello|hey|bye)$/.test(t);
}
