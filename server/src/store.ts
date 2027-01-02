import { effectiveDefaults, reconcileDefaults, restorePersonal, type Plan } from "./serverDefaults";
import { reconcileLocal } from "./localPolicy";
import type { LocalAI } from "./localModels";
import { addMissingColumns } from "./schema";
import { excerptOf } from "./notes/pages";
import type { ChatMessage, Conversation, ConversationSubject, RunLog, RunRecord, ScheduledTask, UserConfig } from "./types";
import { newMessage, emptyConfig, serviceCategory } from "./types";
import { hostedModel, hostedReaders, defaultConfig, normalizeDefaultSearchMCP, unlimitInklingOutput, type DefaultModels } from "./defaults";
import type { OrgOverlay } from "./org/model";
import { collections } from "./configsync";
import { mergeOverlay, stripOverlay } from "./org/overlay";

/// Durable Object 里的 SQLite 存储：配置、密钥、对话、消息、运行状态、事件
export class Store {
  /// defaultSearchMCP：是否预置免费搜索 MCP（env.DEFAULT_SEARCH_MCP，默认开启）
  constructor(private sql: SqlStorage, private opts: { defaultSearchMCP?: boolean; defaultModels?: DefaultModels; localAI?: LocalAI; plan?: Plan } = {}) {}

  replacePlan(plan:Plan) {
    this.opts.plan=plan;
    this.configCache=undefined;
    this.mergedCache=undefined;
    this.personalConfig();
  }

  private get searchMCP() { return this.opts.plan?.free ?? (this.opts.defaultSearchMCP !== false); }

  init() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
        summary TEXT, summary_upto INTEGER NOT NULL DEFAULT 0, subject TEXT, trashed INTEGER, imported INTEGER
      );
      CREATE INDEX IF NOT EXISTS conversations_updated_at ON conversations(updated);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, idx INTEGER NOT NULL, json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_conv ON messages(conv_id, idx);
      CREATE TABLE IF NOT EXISTS message_search (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS image_transcripts (
        conv_id TEXT NOT NULL, file_key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (conv_id, file_key)
      );
      CREATE TABLE IF NOT EXISTS light_app_imports(receipt TEXT PRIMARY KEY,app TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS light_app_runs(
        run TEXT PRIMARY KEY, app TEXT NOT NULL, version INTEGER NOT NULL, request TEXT NOT NULL,
        conv TEXT, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS light_app_history ON light_app_runs(app,version);
      CREATE TABLE IF NOT EXISTS run_results (
        conv_id TEXT NOT NULL, call_id TEXT NOT NULL, json TEXT NOT NULL, updated INTEGER NOT NULL,
        tainted INTEGER NOT NULL, drafts TEXT, PRIMARY KEY (conv_id, call_id)
      );
      CREATE TABLE IF NOT EXISTS runs (conv_id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (
        token TEXT PRIMARY KEY,
        environment TEXT NOT NULL,
        updated INTEGER NOT NULL,
        session_id TEXT,
        channel TEXT NOT NULL DEFAULT 'apns',
        platform TEXT NOT NULL DEFAULT 'ios',
        reg_version INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS run_log (id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, started INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS run_log_started ON run_log(started);
      CREATE INDEX IF NOT EXISTS run_log_conversation ON run_log(conv_id, started);
      CREATE TABLE IF NOT EXISTS queued (id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, created INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, next_run INTEGER, json TEXT NOT NULL);
    `);
    addMissingColumns(this.sql, "devices", [
      "session_id TEXT",
      "channel TEXT NOT NULL DEFAULT 'apns'",
      "platform TEXT NOT NULL DEFAULT 'ios'",
      "reg_version INTEGER NOT NULL DEFAULT 1",
    ]);
    addMissingColumns(this.sql, "conversations", ["subject TEXT", "trashed INTEGER", "imported INTEGER"]);
    this.sql.exec("CREATE INDEX IF NOT EXISTS conversations_updated ON conversations(trashed, updated DESC, id DESC)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS queued_conv ON queued(conv_id, created)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS tasks_next_run ON tasks(next_run)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS devices_session ON devices(session_id)");
  }

  // MARK: 键值

  getKV(key: string): string | null {
    const rows = this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray();
    return rows.length ? rows[0].value : null;
  }
  setKV(key: string, value: string) {
    this.sql.exec("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
  deleteKV(key: string) {
    this.sql.exec("DELETE FROM kv WHERE key = ?", key);
  }

  // MARK: 配置

  private configCache?: UserConfig;
  private mergedCache?: UserConfig;
  private overlayCache?: OrgOverlay | null;

  /// 所在组织给个人配置叠加的部分（见 org/overlay.ts）。UserAgent 从各组织拉取后保存在这里
  overlay(): OrgOverlay | null {
    if (this.overlayCache === undefined) this.overlayCache = JSON.parse(this.getKV("orgOverlay") ?? "null") as OrgOverlay | null;
    return this.overlayCache;
  }
  setOverlay(o: OrgOverlay | null) {
    this.overlayCache = o?.orgs.length ? o : null;
    this.mergedCache = undefined;
    this.setKV("orgOverlay", JSON.stringify(this.overlayCache));
  }

  /// 实际使用的配置：个人配置 + 组织配置（组织的条目只读，带 managedBy）
  config(): UserConfig {
    const o = this.overlay();
    if (!o) return this.personalConfig();
    return (this.mergedCache ??= mergeOverlay(this.personalConfig(), o));
  }

  /// 个人自己保存的配置（不含组织的条目）
  personalConfig(): UserConfig {
    if (!this.configCache) {
      const raw = this.getKV("config");
      const migrationKey = "migrated.inklingMaxTokens";
      const migrationDone = raw && this.getKV(migrationKey);
      if (raw) {
        const c: UserConfig = { ...emptyConfig(), ...JSON.parse(raw) };
        this.configCache = c;
        // 已有账号：补上预置的免费搜索 MCP（或者部署关掉了它们时移除），客户端按版本号重新拉取
        let changed = normalizeDefaultSearchMCP(c.mcpServers ?? [], this.searchMCP) !== c.mcpServers;
        // 已有账号（只做一次，之后用户自己再设成 16000 也不会被改回去）：默认服务上的 Inkling 不再发送 max_tokens
        if (!migrationDone) {
          const providers = unlimitInklingOutput(c.providers ?? [], this.opts.defaultModels?.baseURL);
          if (providers !== c.providers) { c.providers = providers; changed = true; }
        }
        if (!this.getKV("migrated.parallelReaders") && this.searchMCP && hostedModel(this.opts.defaultModels?.baseURL)) {
          const readers = c.services.filter((s) => serviceCategory[s.kind] === "extract");
          // Only migrate the unmodified hosted defaults. Keep explicit local/private selections.
          if (readers.length && readers.every((s) => s.kind === "localExtract" ||
            (s.kind === "jinaReader" && s.baseURL === "https://r.jina.ai" && s.name === "Jina Reader")) &&
            (!c.activeServiceIDs.extract || readers.some((s) => s.kind === "jinaReader" && c.activeServiceIDs.extract === s.id))) {
            const [primary, backup] = hostedReaders();
            const jina = readers.find((s) => s.kind === "jinaReader") ?? backup;
            c.services = [primary, jina, ...c.services.filter((s) => s !== jina)];
            c.activeServiceIDs = { ...c.activeServiceIDs, extract: primary.id };
            changed = true;
          }
        }
        if (this.opts.plan || this.opts.localAI) {
          const pinned = this.opts.plan ? reconcileDefaults(c,this.opts.plan,this.opts.localAI)
            : reconcileLocal(c, this.opts.localAI!, this.opts.defaultModels?.model);
          if (JSON.stringify(pinned) !== JSON.stringify(c)) {
            Object.assign(c, pinned);
            changed = true;
          }
        }
        if (changed) {
          this.setConfig(c);
          this.bumpConfigRev();
        }
      }
      // 新账号：带上默认的模型服务商和服务，并立即保存（条目 id 要固定下来，各设备才能对得上）
      else {
        const fresh = defaultConfig(this.searchMCP, this.opts.plan ? {} : this.opts.defaultModels);
        if (this.opts.plan) fresh.services = fresh.services.filter(s=>s.kind==="appleMaps");
        this.setConfig(this.opts.plan ? reconcileDefaults(fresh,this.opts.plan) : this.opts.localAI ? reconcileLocal(fresh, this.opts.localAI, this.opts.defaultModels?.model) : fresh);
        // 语言等第一个带 Accept-Language 的请求来定（见 Agent.chooseLanguage）
        this.setKV("language.pending", "1");
      }
      // 新账号也要标记完成，避免下次加载时覆盖用户主动设置的 16000。
      if (!this.getKV("migrated.parallelReaders")) this.setKV("migrated.parallelReaders", "1");
      if (!migrationDone) this.setKV(migrationKey, "1");
    }
    return effectiveDefaults(this.configCache!, this.opts.plan);
  }

  // Never permit writes to the credentials or IDs of temporarily hidden items.
  hiddenDefaults() {
    const plan = this.opts.plan;
    if (!plan?.locked.length || !this.configCache) return new Set<string>();
    const visible=this.personalConfig();
    const hidden = new Set<string>();
    for (const coll of ["providers","services"] as const) {
      const prefix = coll==="providers" ? "provider." : "service.";
      for (const item of this.configCache[coll])
        if (!visible[coll].some(x=>x.id===item.id)) hidden.add(prefix+item.id.toUpperCase());
    }
    return hidden;
  }
  /// 保存配置。预置的搜索 MCP 不能删除、不能改地址：这里统一纠正，调用方保存后应以 config() 为准
  setConfig(c: UserConfig) {
    // 传进来的通常是 config()（叠加了组织配置）改过的：去掉组织的条目再保存
    const o = this.overlay();
    if (o && this.configCache) c = stripOverlay(c, effectiveDefaults(this.configCache,this.opts.plan), o);
    if (this.opts.plan && this.configCache && c!==this.configCache)
      c = restorePersonal(c,this.configCache,this.opts.plan);
    // 旧客户端可以整份回写配置。组织来源只能由服务端叠加，不能从个人配置声明。
    for (const coll of collections) {
      if (c[coll].some(item => item.managedBy)) c = { ...c, [coll]: c[coll].filter(item => !item.managedBy) };
    }
    this.mergedCache = undefined;
    const mcpServers = normalizeDefaultSearchMCP(c.mcpServers ?? [], this.searchMCP);
    if (mcpServers !== c.mcpServers) c = { ...c, mcpServers };
    this.configCache = c;
    this.setKV("config", JSON.stringify(c));
  }
  /// 配置版本号：每次用户配置变化加一，客户端据此判断要不要重新拉取
  configRev(): number { return Number(this.getKV("configRev") ?? 0); }
  bumpConfigRev(): number {
    const r = this.configRev() + 1;
    this.setKV("configRev", String(r));
    return r;
  }

  // MARK: 密钥（值已经在外面加密过）

  secretRaw(key: string): string | null {
    const rows = this.sql.exec<{ value: string }>("SELECT value FROM secrets WHERE key = ?", key).toArray();
    return rows.length ? rows[0].value : null;
  }
  setSecretRaw(key: string, value: string | null) {
    if (value === null) this.sql.exec("DELETE FROM secrets WHERE key = ?", key);
    else this.sql.exec("INSERT INTO secrets (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
  secretKeys(): string[] {
    return this.sql.exec<{ key: string }>("SELECT key FROM secrets ORDER BY key").toArray().map((r) => r.key);
  }

  // MARK: 对话

  private convRow(r: any): Conversation {
    const c: Conversation = { id: r.id, title: r.title, createdAt: r.created, updatedAt: r.updated };
    if (r.subject) { try { c.subject = JSON.parse(r.subject); } catch { /* 坏数据忽略 */ } }
    if (r.imported) c.imported = true;
    if (r.trashed != null) c.trashedAt = r.trashed;
    return c;
  }
  /// 对话列表：默认不含回收站里的；trashed = true 只列回收站里的
  conversations(opts: { trashed?: boolean } = {}): Conversation[] {
    const where = opts.trashed ? "WHERE trashed IS NOT NULL" : "WHERE trashed IS NULL";
    return this.sql.exec<any>(`SELECT id, title, created, updated, subject, trashed, imported FROM conversations ${where} ORDER BY updated DESC`).toArray().map((r) => this.convRow(r));
  }
  /// 对话列表的一页（最近更新的在前）。cursor 是上一页给的 next；next 为 null 表示到头了
  conversationsPage(limit: number, cursor?: string | null): { conversations: Conversation[]; next: string | null } {
    const m = /^(\d+):(.+)$/.exec(cursor ?? "");
    const rows = (m
      ? this.sql.exec<any>(`SELECT id, title, created, updated, subject, trashed, imported FROM conversations
          WHERE trashed IS NULL AND (updated < ? OR (updated = ? AND id < ?)) ORDER BY updated DESC, id DESC LIMIT ?`, Number(m[1]), Number(m[1]), m[2], limit + 1)
      : this.sql.exec<any>(`SELECT id, title, created, updated, subject, trashed, imported FROM conversations
          WHERE trashed IS NULL ORDER BY updated DESC, id DESC LIMIT ?`, limit + 1)).toArray();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { conversations: page.map((r) => this.convRow(r)), next: rows.length > limit && last ? `${last.updated}:${last.id}` : null };
  }
  /// 单个对话（在不在回收站都能取到：链接、关联笔记等照常能打开）
  conversation(id: string): Conversation | null {
    const rows = this.sql.exec<any>("SELECT id, title, created, updated, subject, trashed, imported FROM conversations WHERE id = ?", id).toArray();
    return rows.length ? this.convRow(rows[0]) : null;
  }
  /// 放进回收站（at）或拿出来（null）
  setConversationTrashed(id: string, at: number | null) {
    this.sql.exec("UPDATE conversations SET trashed = ? WHERE id = ?", at, id);
  }
  createConversation(id: string, title = "新对话", subject?: ConversationSubject | null, imported = false): Conversation {
    const now = Date.now();
    this.sql.exec("INSERT OR IGNORE INTO conversations (id, title, created, updated, subject, imported) VALUES (?, ?, ?, ?, ?, ?)", id, title, now, now, subject ? JSON.stringify(subject) : null, +imported);
    return this.conversation(id)!;
  }
  /// 关联的笔记改名 / 移动后更新路径
  setConversationSubject(id: string, subject: ConversationSubject | null) {
    this.sql.exec("UPDATE conversations SET subject = ? WHERE id = ?", subject ? JSON.stringify(subject) : null, id);
  }
  renameConversation(id: string, title: string) {
    this.sql.exec("UPDATE conversations SET title = ? WHERE id = ?", title, id);
  }
  touchConversation(id: string) {
    this.sql.exec("UPDATE conversations SET updated = ? WHERE id = ?", Date.now(), id);
  }
  recordAppRun(conv:string, appRun:NonNullable<ChatMessage["appRun"]>, name:string, inputs:string, text:string) {
    const conversation=this.createConversation(conv, name+" · v"+appRun.version);
    this.upsertMessage(conv,newMessage("user",{text:name+"\n"+inputs,appRun}));
    this.upsertMessage(conv,newMessage("assistant",{text,appRun}));
    return conversation;
  }
  deleteConversation(id: string) {
    this.sql.exec("DELETE FROM light_app_runs WHERE conv = ?",id);
    this.sql.exec("DELETE FROM image_transcripts WHERE conv_id = ?", id);
    this.sql.exec("DELETE FROM message_search WHERE id IN (SELECT id FROM messages WHERE conv_id = ?)", id);
    this.sql.exec("DELETE FROM messages WHERE conv_id = ?", id);
    this.deleteRun(id);
    this.sql.exec("DELETE FROM queued WHERE conv_id = ?", id);
    this.sql.exec("DELETE FROM conversations WHERE id = ?", id);
  }
  /// 上下文压缩：较早的消息摘要，以及摘要覆盖到第几条消息（idx）
  summary(id: string): { text: string | null; upto: number } {
    const rows = this.sql.exec<any>("SELECT summary, summary_upto FROM conversations WHERE id = ?", id).toArray();
    return rows.length ? { text: rows[0].summary, upto: rows[0].summary_upto } : { text: null, upto: 0 };
  }
  setSummary(id: string, text: string, upto: number) {
    this.sql.exec("UPDATE conversations SET summary = ?, summary_upto = ? WHERE id = ?", text, upto, id);
  }

  // MARK: 消息

  // 按需读取当前上下文里的图片，不把识别正文写入消息、同步事件或运行记录。
  imagePageCache(convId: string) {
    const loaded = new Map<string, string | undefined>();
    return {
      get: (key: string) => {
        if (!loaded.has(key)) {
          const row = this.sql.exec<{ body: string }>(
            "SELECT body FROM image_transcripts WHERE conv_id = ? AND file_key = ?", convId, key,
          ).toArray()[0];
          loaded.set(key, row?.body);
        }
        return loaded.get(key);
      },
      set: (key: string, body: string) => {
        this.sql.exec("INSERT OR REPLACE INTO image_transcripts (conv_id, file_key, body) VALUES (?, ?, ?)", convId, key, body);
        loaded.set(key, body);
      },
    };
  }

  conversationAttachments(convId: string): NonNullable<ChatMessage["attachments"]> {
    return this.sql.exec<{ files: string }>(`SELECT json_extract(json, '$.attachments') AS files FROM messages
      WHERE conv_id = ? AND instr(json, '"attachments"') AND json_array_length(json, '$.attachments') > 0 ORDER BY idx`, convId).toArray()
      .flatMap(r => JSON.parse(r.files));
  }
  messages(convId: string): ChatMessage[] {
    return this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE conv_id = ? ORDER BY idx", convId).toArray()
      .map((r) => JSON.parse(r.json));
  }
  /// 一页消息：before（消息 id）之前最近的 limit 条，按时间顺序；more 表示更早还有。
  /// 长对话不必每次打开都把全部消息读出来、传一遍
  messagesPage(convId: string, limit: number, before?: string | null): { messages: ChatMessage[]; more: boolean } {
    let upto = Number.MAX_SAFE_INTEGER;
    if (before) {
      const at = this.sql.exec<{ idx: number }>("SELECT idx FROM messages WHERE conv_id = ? AND id = ?", convId, before).toArray()[0];
      if (!at) return { messages: [], more: false };
      upto = at.idx;
    }
    const rows = this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE conv_id = ? AND idx < ? ORDER BY idx DESC LIMIT ?", convId, upto, limit + 1).toArray();
    const more = rows.length > limit;
    return { messages: rows.slice(0, limit).reverse().map((r) => JSON.parse(r.json)), more };
  }
  /// 从 since（毫秒）以来更新过的对话里，在首页发的用户消息（context.source = home），按时间排序
  homeMessages(since: number): { id: string; text: string; createdAt: number; convId: string }[] {
    const rows = this.sql.exec<{ conv_id: string; json: string }>(
      `SELECT m.conv_id, m.json FROM messages m
       JOIN conversations c ON c.id = m.conv_id
        WHERE c.updated >= ?
          AND c.trashed IS NULL
          AND json_extract(m.json, '$.role') = 'user'
          AND json_extract(m.json, '$.context.source') = 'home'
          AND json_extract(m.json, '$.createdAt') >= ?`,
      since, since,
    ).toArray();
    const out: { id: string; text: string; createdAt: number; convId: string }[] = [];
    for (const r of rows) {
      const m = JSON.parse(r.json) as ChatMessage;
      if (m.text?.trim()) out.push({ id: m.id, text: m.text, createdAt: m.createdAt, convId: r.conv_id });
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }
  /// 带序号的消息，用于上下文压缩
  indexedMessages(convId: string, after = 0): { idx: number; message: ChatMessage }[] {
    return this.sql.exec<{ idx: number; json: string }>("SELECT idx, json FROM messages WHERE conv_id = ? AND idx > ? ORDER BY idx", convId, after).toArray()
      .map((r) => ({ idx: r.idx, message: JSON.parse(r.json) }));
  }
  message(convId: string, id: string): ChatMessage | null {
    const row = this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE conv_id = ? AND id = ?", convId, id).toArray()[0];
    return row ? JSON.parse(row.json) : null;
  }
  lastUserMessage(convId: string): ChatMessage | undefined {
    const row = this.sql.exec<{ json: string }>(`SELECT json FROM messages WHERE conv_id = ?
      AND json_extract(json, '$.role') = 'user' AND NOT COALESCE(json_extract(json, '$.isNote'), 0)
      ORDER BY idx DESC LIMIT 1`, convId).toArray()[0];
    return row ? JSON.parse(row.json) : undefined;
  }
  private searchBody(m: ChatMessage) {
    return m.role === "user" || m.role === "assistant" ? (m.text ?? "").toLowerCase() : "";
  }
  /// 将小写文本里的 1-based 码点位置映射回原文码点索引，避免如 "İ".toLowerCase() 变长导致切片越界
  private snippetFromLowerPos(text: string, lowerPos1: number): string {
    const chars = Array.from(text);
    const targetLower = Math.max(0, lowerPos1 - 1);
    let origIdx = 0;
    let acc = 0;
    while (origIdx < chars.length && acc < targetLower) {
      acc += Array.from(chars[origIdx].toLowerCase()).length;
      origIdx++;
    }
    const start = Math.max(0, origIdx - 28);
    return chars.slice(start, start + 120).join("");
  }

  // 旧端没有 next。仅在有限预算内扫完时返回数组，避免把部分结果当成全集。
  legacySearch(query: string, trashed = false, before?: number) {
    const found = new Map<string, string>();
    for (let i = 0; i < 12; i++) {
      const page = this.searchConversations(query, trashed, before);
      for (const hit of page.hits) if (!found.has(hit.id)) found.set(hit.id, hit.snippet);
      if (!page.next) return Array.from(found, ([id, snippet]) => ({ id, snippet }));
      before = page.next;
    }
    return null;
  }

  // 以消息插入顺序翻页。先限定扫描窗口并按对话去重，避免单个高频对话占满多页。
  searchConversations(query: string, trashed = false, before = Number.MAX_SAFE_INTEGER) {
    const needle = query.toLowerCase();
    const floor = this.sql.exec<{ n: number }>(
      "SELECT rowid AS n FROM messages WHERE rowid < ? ORDER BY rowid DESC LIMIT 1 OFFSET 1024", before).toArray()[0]?.n;
    const windowLow = floor ?? 0;
    // 旧库随翻页逐批补齐索引，每批最多 100 条，避免把整批大消息保留在内存。
    const legacyRows = this.sql.exec<{ n: number; id: string; conv: string }>(`
      SELECT m.rowid AS n, m.id, m.conv_id AS conv
      FROM messages m CROSS JOIN conversations c LEFT JOIN message_search s ON s.id = m.id
      WHERE m.rowid < ? AND m.rowid > ? AND c.id = m.conv_id AND c.trashed IS ${trashed ? "NOT" : ""} NULL
        AND s.body IS NULL
      ORDER BY m.rowid DESC LIMIT 100`, before, windowLow).toArray();
    for (const row of legacyRows) {
      const m = this.message(row.conv, row.id);
      if (!m) continue;
      this.sql.exec("INSERT OR REPLACE INTO message_search(id, body) VALUES (?, ?)", row.id, this.searchBody(m));
    }
    const legacyTruncated = legacyRows.length === 100;
    const scanLow = legacyTruncated ? legacyRows[99].n - 1 : windowLow;
    // 在扫描窗口内按 conv_id 去重，每个对话只取最新命中的一条消息。
    const rows = this.sql.exec<{ n: number; conv: string }>(`
      SELECT MAX(m.rowid) AS n, m.conv_id AS conv
      FROM messages m CROSS JOIN conversations c JOIN message_search s ON s.id = m.id
      WHERE m.rowid < ? AND m.rowid > ? AND c.id = m.conv_id AND c.trashed IS ${trashed ? "NOT" : ""} NULL
        AND instr(s.body, ?) > 0
      GROUP BY m.conv_id
      ORDER BY n DESC LIMIT 100`, before, scanLow, needle).toArray();
    const found = new Map<string, string>();
    for (const row of rows) {
      const hit = this.sql.exec<{ json: string; pos: number }>(`
        SELECT m.json, instr(s.body, ?) AS pos
        FROM messages m JOIN message_search s ON s.id = m.id
        WHERE m.rowid = ?`, needle, row.n).toArray()[0];
      if (!hit || hit.pos <= 0) continue;
      const m = JSON.parse(hit.json) as ChatMessage;
      found.set(row.conv, this.snippetFromLowerPos(m.text ?? "", hit.pos));
    }
    const next = rows.length === 100
      ? rows[99].n
      : legacyTruncated
        ? legacyRows[99].n
        : floor === undefined ? undefined : floor + 1;
    return { hits: Array.from(found, ([id, snippet]) => ({ id, snippet })), next };
  }

  /// 每个对话最后一条消息的开头（对话列表的预览）：一条查询、只取开头一小段，不把每条消息整条读出来；
  /// 去掉 Markdown 标记（**、[[ ]]、# 等），列表里只显示文字
  previews(only?: string[], setup?: Set<string>): Map<string, string> {
    if (only && !only.length) return new Map();
    const out = new Map<string, string>();
    // Durable Object SQLite 单条查询最多绑定 100 个参数，按 90 条分批避免 limit>100 时 500。
    const batches = only ? Array.from({ length: Math.ceil(only.length / 90) }, (_, i) => only.slice(i * 90, (i + 1) * 90)) : [undefined];
    for (const batch of batches) {
      const scope = batch ? `WHERE conv_id IN (${batch.map(() => "?").join(",")})` : "";
      const rows = this.sql.exec<{ id: string; preview: string | null; setup: number }>(
        `SELECT m.conv_id AS id, json_extract(m.json, '$.providerSetup') AND json_extract(m.json, '$.isNote') AS setup,
          substr(json_extract(m.json, '$.text'), 1, 240) AS preview
         FROM messages m JOIN (SELECT conv_id, MAX(idx) AS idx FROM messages ${scope} GROUP BY conv_id) l
         ON l.conv_id = m.conv_id AND l.idx = m.idx`, ...(batch ?? [])).toArray();
      for (const row of rows) {
        if (setup && row.setup) setup.add(row.id);
        out.set(row.id, excerptOf(row.preview ?? "", 80));
      }
    }
    return out;
  }
  lastMessage(convId: string): ChatMessage | null {
    const rows = this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE conv_id = ? ORDER BY idx DESC LIMIT 1", convId).toArray();
    return rows.length ? JSON.parse(rows[0].json) : null;
  }
  /// 新消息追加到末尾；已有同 id 的消息则整条替换（位置不变）
  upsertMessage(convId: string, m: ChatMessage) {
    this.sql.exec(`INSERT INTO messages(id, conv_id, idx, json)
      VALUES (?, ?, (SELECT COALESCE(MAX(idx), 0) + 1 FROM messages WHERE conv_id = ?), ?)
      ON CONFLICT(id) DO UPDATE SET json = excluded.json WHERE messages.conv_id = excluded.conv_id`,
      m.id, convId, convId, JSON.stringify(m));
    this.sql.exec(`INSERT OR REPLACE INTO message_search(id, body)
      SELECT id, ? FROM messages WHERE id = ? AND conv_id = ?`, this.searchBody(m), m.id, convId);
    this.touchConversation(convId);
  }
  deleteMessage(id: string) {
    this.sql.exec("DELETE FROM message_search WHERE id = ?", id);
    this.sql.exec("DELETE FROM messages WHERE id = ?", id);
  }

  // MARK: 运行状态

  // 插话排队的消息单独存表：运行器手里的 RunRecord 副本保存时不会把它们覆盖掉

  run(convId: string): RunRecord | null {
    const rows = this.sql.exec<{ json: string }>("SELECT json FROM runs WHERE conv_id = ?", convId).toArray();
    return rows.length ? this.restoreRun(JSON.parse(rows[0].json)) : null;
  }
  runs(): RunRecord[] {
    return this.sql.exec<{ json: string }>("SELECT json FROM runs").toArray().map((r) => this.restoreRun(JSON.parse(r.json)));
  }
  saveRun(r: RunRecord) {
    r.updatedAt = Date.now();
    const { queued: _q, ...rest } = r;
    this.sql.exec("INSERT INTO runs (conv_id, json) VALUES (?, ?) ON CONFLICT(conv_id) DO UPDATE SET json = excluded.json",
      r.convId, JSON.stringify(rest));
    // 第一批工具调用才把 step 从 0 增至 1。普通聊天和首字前的状态没有增量。
    if (r.step > 0) this.sql.exec("DELETE FROM run_results WHERE conv_id = ?", r.convId);
  }

  // 完整快照之间仅记录新结果。读回时按完成顺序恢复草稿，结算顺序仍由 calls 决定。
  saveToolResult(r: RunRecord, id: string, draftsChanged: boolean) {
    r.updatedAt = Date.now();
    this.sql.exec(`INSERT OR REPLACE INTO run_results(conv_id,call_id,json,updated,tainted,drafts)
      VALUES(?,?,?,?,?,?)`, r.convId, id, JSON.stringify(r.results[id]), r.updatedAt, r.tainted ? 1 : 0,
      draftsChanged ? JSON.stringify(r.drafts ?? {}) : null);
  }
  deleteRun(convId: string) {
    this.sql.exec("DELETE FROM run_results WHERE conv_id = ?", convId);
    this.sql.exec("DELETE FROM runs WHERE conv_id = ?", convId);
  }
  private restoreRun(r: RunRecord): RunRecord {
    const q = this.queued(r.convId);
    if (q.length) r.queued = q; else delete r.queued;
    if (!r.calls?.length) return r;
    const results = this.sql.exec<{ call_id: string; json: string; updated: number; tainted: number; drafts: string | null }>(
      "SELECT call_id,json,updated,tainted,drafts FROM run_results WHERE conv_id = ? ORDER BY rowid", r.convId);
    for (const row of results.toArray()) {
      r.results[row.call_id] = JSON.parse(row.json);
      r.updatedAt = Math.max(r.updatedAt, row.updated);
      if (row.tainted) r.tainted = true;
      if (row.drafts) r.drafts = JSON.parse(row.drafts);
    }
    r.pending = r.pending.filter(p => p.kind !== "client_tool" || !r.results[p.callId]
      || r.results[p.callId].requestId !== p.requestId);
    return r;
  }
  queued(convId: string): ChatMessage[] {
    return this.sql.exec<{ json: string }>("SELECT json FROM queued WHERE conv_id = ? ORDER BY created, rowid", convId).toArray()
      .map((r) => JSON.parse(r.json));
  }
  /// 这条消息已经收到过（在对话里或者在排队）：客户端重发同一条时不再处理
  hasUserMessage(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM messages WHERE id = ? UNION ALL SELECT 1 FROM queued WHERE id = ? LIMIT 1", id, id).toArray().length > 0;
  }
  enqueue(convId: string, m: ChatMessage) {
    this.sql.exec("INSERT OR REPLACE INTO queued (id, conv_id, created, json) VALUES (?, ?, ?, ?)", m.id, convId, Date.now(), JSON.stringify(m));
  }
  /// 取出并清空排队的消息
  takeQueued(convId: string): ChatMessage[] {
    const q = this.queued(convId);
    if (q.length) this.sql.exec("DELETE FROM queued WHERE conv_id = ?", convId);
    return q;
  }

  // MARK: 事件（WebSocket 断线续传）

  static readonly KEEP_EVENTS = 5000;
  /// 重连时一次最多补发多少条事件；落后更多的客户端整体重新同步
  static readonly REPLAY_LIMIT = 2000;

  appendEvent(ev: Record<string, unknown>): number {
    const seq = this.sql.exec<{ seq: number }>("INSERT INTO events (json, created) VALUES (?, ?) RETURNING seq",
      JSON.stringify(ev), Date.now()).one().seq;
    if (seq % 500 === 0) this.sql.exec("DELETE FROM events WHERE seq <= ?", seq - Store.KEEP_EVENTS);
    return seq;
  }
  latestSeq(): number {
    return this.sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM events").one().s ?? 0;
  }
  oldestSeq(): number {
    return this.sql.exec<{ s: number | null }>("SELECT MIN(seq) AS s FROM events").one().s ?? 0;
  }
  eventsAfter(seq: number, limit = 2000): { seq: number; json: string }[] {
    return this.sql.exec<{ seq: number; json: string }>("SELECT seq, json FROM events WHERE seq > ? ORDER BY seq LIMIT ?", seq, limit).toArray();
  }

  // MARK: 设备

  saveDevice(
    token: string,
    environment: string,
    sessionId: string | null = null,
    channel: "apns" | "apns_voip" | "fcm" | "selfhost" = "apns",
    platform: "ios" | "android" | "windows" | "web" = "ios",
  ) {
    this.sql.exec(
      `INSERT INTO devices (token, environment, updated, session_id, channel, platform, reg_version)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(token) DO UPDATE SET
         environment = excluded.environment,
         updated = excluded.updated,
         session_id = excluded.session_id,
         channel = excluded.channel,
         platform = excluded.platform,
         reg_version = COALESCE(devices.reg_version, 1) + 1`,
      token, environment, Date.now(), sessionId, channel, platform,
    );
  }
  removeDevicesOfSession(sessionId: string) {
    this.sql.exec("DELETE FROM devices WHERE session_id = ?", sessionId);
  }
  devices(): {
    token: string;
    environment: string;
    sessionId: string | null;
    channel: "apns" | "apns_voip" | "fcm" | "selfhost";
    platform: "ios" | "android" | "windows" | "web";
    updated: number;
    regVersion: number;
  }[] {
    return this.sql.exec<any>(
      "SELECT token, environment, session_id AS sessionId, COALESCE(channel, 'apns') AS channel, COALESCE(platform, 'ios') AS platform, updated, COALESCE(reg_version, 1) AS regVersion FROM devices",
    ).toArray();
  }
  removeDevice(
    token: string,
    opts?: { sessionId?: string | null; channel?: string; maxUpdated?: number; regVersion?: number },
  ) {
    const conds = ["token = ?"];
    const args: unknown[] = [token];
    if (opts?.sessionId !== undefined) {
      if (opts.sessionId === null) {
        conds.push("session_id IS NULL");
      } else {
        // P1-13：严格限定当前 session_id，禁止非空会话误删其他会话或遗留空会话记录
        conds.push("session_id = ?");
        args.push(opts.sessionId);
      }
    }
    if (opts?.channel) {
      conds.push("COALESCE(channel, 'apns') = ?");
      args.push(opts.channel);
    }
    if (opts?.regVersion !== undefined) {
      conds.push("COALESCE(reg_version, 1) = ?");
      args.push(opts.regVersion);
    }
    if (opts?.maxUpdated !== undefined) {
      conds.push("updated <= ?");
      args.push(opts.maxUpdated);
    }
    this.sql.exec(`DELETE FROM devices WHERE ${conds.join(" AND ")}`, ...args);
  }

  // MARK: 运行记录

  static readonly KEEP_LOG_DAYS = 90;

  saveRunLog(l: RunLog) {
    this.sql.exec("INSERT INTO run_log (id, conv_id, started, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
      l.id, l.convId, l.startedAt, JSON.stringify(l));
  }
  runLog(id: string): RunLog | null {
    const rows = this.sql.exec<{ json: string }>("SELECT json FROM run_log WHERE id = ?", id).toArray();
    return rows.length ? JSON.parse(rows[0].json) : null;
  }
  runLogs(opts: { limit?: number; convId?: string; since?: number } = {}): RunLog[] {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 5000);
    const rows = opts.convId
      ? this.sql.exec<{ json: string }>("SELECT json FROM run_log WHERE conv_id = ? AND started >= ? ORDER BY started DESC LIMIT ?", opts.convId, opts.since ?? 0, limit).toArray()
      : this.sql.exec<{ json: string }>("SELECT json FROM run_log WHERE started >= ? ORDER BY started DESC LIMIT ?", opts.since ?? 0, limit).toArray();
    return rows.map((r) => JSON.parse(r.json));
  }
  // 逐行消费 SQLite 游标，不将整个周期的日志或工具明细装入数组。
  *logsSince(since: number): IterableIterator<RunLog> {
    for (const row of this.sql.exec<{ json: string }>("SELECT json FROM run_log WHERE started >= ? ORDER BY started DESC", since))
      yield JSON.parse(row.json);
  }
  pruneRunLogs() {
    this.sql.exec("DELETE FROM run_log WHERE started < ?", Date.now() - Store.KEEP_LOG_DAYS * 86400_000);
  }

  // MARK: 定时任务

  tasks(): ScheduledTask[] {
    return this.sql.exec<{ json: string }>("SELECT json FROM tasks").toArray().map((r) => JSON.parse(r.json))
      .sort((a: ScheduledTask, b: ScheduledTask) => a.createdAt - b.createdAt);
  }
  task(id: string): ScheduledTask | null {
    const rows = this.sql.exec<{ json: string }>("SELECT json FROM tasks WHERE id = ?", id).toArray();
    return rows.length ? JSON.parse(rows[0].json) : null;
  }
  saveTask(t: ScheduledTask) {
    t.revision = (t.revision ?? 0) + 1;
    const next = t.enabled ? t.nextRunAt : null;
    this.sql.exec("INSERT INTO tasks (id, next_run, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET next_run = excluded.next_run, json = excluded.json",
      t.id, next, JSON.stringify(t));
  }
  deleteTask(id: string) {
    this.sql.exec("DELETE FROM tasks WHERE id = ?", id);
  }
  dueTasks(now: number): ScheduledTask[] {
    return this.sql.exec<{ json: string }>("SELECT json FROM tasks WHERE next_run IS NOT NULL AND next_run <= ? ORDER BY next_run", now).toArray()
      .map((r) => JSON.parse(r.json));
  }
  nextTaskTime(): number | null {
    return this.sql.exec<{ n: number | null }>("SELECT MIN(next_run) AS n FROM tasks WHERE next_run IS NOT NULL").one().n ?? null;
  }
}
