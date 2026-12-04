import { DurableObject } from "cloudflare:workers";
import type { ChatMessage, Env, OutputFile, Provider, RunLog, ScheduledTask, UserConfig } from "./types";
import { emptyConfig, newMessage } from "./types";
import { Store } from "./store";
import { Runner } from "./runner";
import { SecretBox, sendPush } from "./secure";
import { completeText } from "./llm";
import { MemoryService } from "./memory";
import { TaskService, localParts } from "./tasks";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (error: string, status = 400) => json({ error }, status);

/// 每个用户一个 Durable Object：保存全部数据，运行 agent 任务，维护 WebSocket 连接
export class UserAgent extends DurableObject<Env> {
  private store: Store;
  private box: SecretBox;
  private memory: MemoryService;
  private runner: Runner;
  private tasks: TaskService;
  private userId = "";
  /// alarm 正在驱动任务时，用它唤醒去接手新任务
  private pumping = false;
  private wake?: () => void;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    this.store.init();
    this.userId = this.store.getKV("userId") ?? "";
    this.box = new SecretBox(env.MASTER_KEY);
    this.memory = new MemoryService({
      sql: ctx.storage.sql,
      config: () => this.store.config(),
      secret: (k) => this.secret(k),
      complete: (system, user) => this.completeForMemory(system, user),
      readText: async (key) => {
        const b = await this.readBlob(key);
        return b ? new TextDecoder().decode(b) : null;
      },
      note: (convId, text) => {
        if (convId && this.store.conversation(convId)) {
          const m = newMessage("assistant", { text, isNote: true });
          this.store.upsertMessage(convId, m);
          this.emit({ type: "message", convId, message: m });
        }
        this.emit({ type: "memory_changed" });
      },
      changed: () => this.emit({ type: "memory_changed" }),
      timeZone: () => this.store.config().settings.timeZone || "Asia/Shanghai",
    });
    this.memory.init();
    this.runner = new Runner({
      env, userId: this.userId, store: this.store, memory: this.memory,
      secret: (k) => this.secret(k),
      saveFile: (b, f, m) => this.saveFile(b, f, m),
      readBlob: (k) => this.readBlob(k),
      emit: (ev, persist) => this.emit(ev, persist),
      // phone：只算手机（App）连接；网页连接时带 ?client=web
      hasClients: (kind) => this.ctx.getWebSockets(kind).length > 0,
      push: (convId, kind, title, body) => { this.ctx.waitUntil(this.push(convId, kind, title, body)); },
      schedule: () => this.schedule(),
      extraTools: () => this.tasks.tools(),
      finished: (run, status, lastText) => {
        if (run.trigger !== "scheduled") return;
        const t = this.tasks.finished(run.convId, status);
        if (t?.notify) {
          const body = status === "ok" ? (lastText.slice(0, 150) || "已完成") : "这次没有完成，点开查看";
          this.ctx.waitUntil(this.push(run.convId, "done", `⏰ ${t.title}`, body));
        }
      },
    });
    this.tasks = new TaskService({
      store: this.store,
      timeZone: () => this.timeZone(),
      emit: (ev) => this.emit(ev),
      fire: (t) => this.fireTask(t),
      reschedule: () => { this.ctx.waitUntil(this.rescheduleAlarm()); },
    });
    // 重启后如果还有没跑完的任务，安排 alarm 接着跑
    ctx.blockConcurrencyWhile(async () => {
      if (this.store.runs().some((r) => r.state === "running") && !(await ctx.storage.getAlarm())) {
        await ctx.storage.setAlarm(Date.now() + 1000);
      }
    });
  }

  // MARK: 公共能力

  private async secret(key: string): Promise<string> {
    return this.box.open(this.store.secretRaw(key));
  }

  private async saveFile(bytes: Uint8Array, filename: string, mimeType: string): Promise<OutputFile> {
    const id = crypto.randomUUID().toUpperCase();
    const safe = filename.replace(/[\/\\]/g, "_");
    const key = `u/${this.userId}/files/${id}/${safe}`;
    await this.env.FILES.put(key, bytes, { httpMetadata: { contentType: mimeType } });
    return { id, filename: safe, size: bytes.byteLength, remoteKey: key };
  }

  private async readBlob(key: string): Promise<Uint8Array | null> {
    if (!key.startsWith(`u/${this.userId}/`)) return null;
    const obj = await this.env.FILES.get(key);
    return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
  }

  private memoryProvider(): Provider | undefined {
    const c = this.store.config();
    return c.providers.find((p) => p.id === c.settings.memoryProviderID)
      ?? c.providers.find((p) => p.id === c.selectedProviderID) ?? c.providers[0];
  }

  private async completeForMemory(system: string, user: string): Promise<string> {
    const p = this.memoryProvider();
    if (!p || !p.model) throw new Error("没有可用的模型服务");
    return completeText(p, await this.secret(`provider.${p.id}`), system, user, AbortSignal.timeout(180_000));
  }

  private emit(ev: Record<string, unknown>, persist = true) {
    const out = persist ? { ...ev, seq: this.store.appendEvent(ev) } : ev;
    const text = JSON.stringify(out);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(text); } catch { /* 连接已断开 */ }
    }
  }

  private async push(convId: string, kind: "done" | "client_call", title: string, body: string) {
    const cfg = { key: this.env.APNS_KEY, keyId: this.env.APNS_KEY_ID, teamId: this.env.APNS_TEAM_ID, topic: this.env.APNS_TOPIC };
    if (!cfg.key) return;
    for (const d of this.store.devices()) {
      try {
        const ok = await sendPush(cfg, d, title, body, { convId, kind });
        if (!ok) this.store.removeDevice(d.token);
      } catch (e) { console.error("push failed", e); }
    }
  }

  // MARK: 任务调度（alarm 驱动，单次最长 15 分钟，到点让出后再次安排）

  private timeZone(): string {
    const tz = this.store.config().settings.timeZone;
    try { if (tz) { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } } catch { /* 无效时区 */ }
    return "Asia/Shanghai";
  }

  private schedule() {
    if (this.pumping) { this.wake?.(); return; }
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now()));
  }

  /// 定时任务时间变了：alarm 提前到下一个任务
  private async rescheduleAlarm() {
    if (this.pumping) { this.wake?.(); return; }
    const next = this.store.nextTaskTime();
    if (next == null) return;
    const cur = await this.ctx.storage.getAlarm();
    if (cur == null || next < cur) await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }

  /// 定时任务到点：以用户身份把 prompt 发到任务对话
  private fireTask(t: ScheduledTask): boolean {
    if (this.store.run(t.convId)) return false;
    if (!this.store.conversation(t.convId)) {
      const c = this.store.createConversation(t.convId, `⏰ ${t.title}`);
      this.emit({ type: "conversation", conversation: c });
    }
    const r = this.runner.start(t.convId, newMessage("user", { text: t.prompt }), "scheduled");
    return !("error" in r);
  }

  async alarm() {
    this.pumping = true;
    this.runner.beginSlice();
    try {
      for (;;) {
        try { this.tasks.fireDue(); } catch (e) { console.error("tasks", e); }
        const running = this.runner.pump();
        if (!running.length) break;
        const woken = new Promise<void>((r) => { this.wake = r; });
        // 任务跑着的时候也要按时触发定时任务
        const nextTask = this.store.nextTaskTime();
        const wait = Math.max(1000, Math.min(60_000, (nextTask ?? Infinity) - Date.now()));
        const timer = new Promise<void>((r) => setTimeout(r, wait));
        await Promise.race([Promise.allSettled(running), woken, timer]);
        this.wake = undefined;
      }
    } finally {
      this.pumping = false;
    }
    // 还有没跑完的（时间片到了）就马上接着跑；否则到下一个定时任务，最多一小时后检查一次记忆整理
    if (this.store.runs().some((r) => r.state === "running")) {
      await this.ctx.storage.setAlarm(Date.now() + 500);
    } else {
      try { await this.memory.consolidateIfDue(); } catch (e) { console.error("consolidate", e); }
      const nextTask = this.store.nextTaskTime();
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, Math.min(nextTask ?? Infinity, Date.now() + 3600_000)));
    }
  }

  /// 删除对话时一并删除 R2 里的附件和生成的文件
  private async deleteBlobs(messages: ChatMessage[]) {
    const prefix = `u/${this.userId}/`;
    const keys = new Set<string>();
    for (const m of messages) {
      for (const a of m.attachments ?? []) {
        for (const k of [a.fileKey, a.textKey, ...(a.imageKeys ?? [])]) if (k) keys.add(k);
      }
      for (const f of m.files ?? []) if (f.remoteKey) keys.add(f.remoteKey);
    }
    const list = [...keys].filter((k) => k.startsWith(prefix));
    for (let i = 0; i < list.length; i += 1000) {
      try { await this.env.FILES.delete(list.slice(i, i + 1000)); } catch (e) { console.error("r2 delete", e); }
    }
  }

  // MARK: 运行记录与统计

  private stats(days: number) {
    const tz = this.timeZone();
    const n = Math.min(Math.max(Math.round(days) || 7, 1), 90);
    const today = localParts(Date.now(), tz);
    const dates: string[] = [];
    for (let k = n - 1; k >= 0; k--) {
      const d = new Date(Date.UTC(today.y, today.m - 1, today.d - k));
      dates.push(d.toISOString().slice(0, 10));
    }
    const since = Date.now() - (n + 1) * 86400_000;
    const logs = this.store.runLogs({ since, limit: 5000 }).filter((l) => l.status !== "running");
    const keyOf = (ms: number) => { const p = localParts(ms, tz); return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`; };
    type Agg = { runs: number; ok: number; errors: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; ft: number[]; dur: number[] };
    const blank = (): Agg => ({ runs: 0, ok: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, ft: [], dur: [] });
    const byDay = new Map(dates.map((d) => [d, blank()]));
    const total = blank();
    const tools = new Map<string, { count: number; errors: number; ms: number }>();
    let toolCalls = 0, toolErrors = 0;
    const add = (a: Agg, l: RunLog) => {
      a.runs++;
      if (l.status === "ok" || l.status === "max_steps") a.ok++;
      if (l.status === "error") a.errors++;
      a.inputTokens += l.inputTokens; a.outputTokens += l.outputTokens; a.cacheReadTokens += l.cacheReadTokens;
      if (l.firstTokenMs != null) a.ft.push(l.firstTokenMs);
      if (l.endedAt) a.dur.push(l.endedAt - l.startedAt);
    };
    for (const l of logs) {
      const day = byDay.get(keyOf(l.startedAt));
      if (!day) continue;
      add(day, l);
      add(total, l);
      for (const st of l.stepDetails ?? []) for (const t of st.tools) {
        const x = tools.get(t.name) ?? { count: 0, errors: 0, ms: 0 };
        x.count++; x.ms += t.durationMs; if (t.isError) { x.errors++; toolErrors++; }
        toolCalls++;
        tools.set(t.name, x);
      }
    }
    const avg = (xs: number[]) => xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0;
    const view = ({ ft, dur, ...rest }: Agg) => ({ ...rest, avgFirstTokenMs: avg(ft), avgDurationMs: avg(dur) });
    return {
      days: dates.map((d) => ({ date: d, ...view(byDay.get(d)!) })),
      totals: {
        ...view(total),
        cacheHitRate: total.inputTokens ? Math.round((total.cacheReadTokens / total.inputTokens) * 1000) / 1000 : 0,
        toolCalls, toolErrors,
      },
      topTools: [...tools.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 15)
        .map(([name, x]) => ({ name, count: x.count, errors: x.errors, avgMs: Math.round(x.ms / x.count) })),
    };
  }

  // MARK: HTTP

  async fetch(req: Request): Promise<Response> {
    const uid = req.headers.get("x-user-id") ?? "";
    if (uid && uid !== this.userId) {
      this.userId = uid;
      this.store.setKV("userId", uid);
      (this.runner as any).h.userId = uid;
    }
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api/, "");
    try {
      if (path === "/ws") return this.acceptSocket(req);
      return await this.route(req, path, url);
    } catch (e) {
      console.error(e);
      return fail((e as Error)?.message ?? String(e), 500);
    }
  }

  private async route(req: Request, path: string, url: URL): Promise<Response> {
    const m = req.method;
    const seg = path.split("/").filter(Boolean).map(decodeURIComponent);

    if (path === "/config") {
      if (m === "GET") return json({ config: this.store.config(), secretKeys: this.store.secretKeys() });
      if (m === "PUT") {
        const body = await req.json<{ config?: UserConfig; secrets?: Record<string, string> }>();
        const tzBefore = this.timeZone();
        if (body.config) this.store.setConfig({ ...emptyConfig(), ...body.config });
        if (this.timeZone() !== tzBefore) this.tasks.recomputeAll();
        for (const [k, v] of Object.entries(body.secrets ?? {})) {
          if (!/^(provider|service|tool|mcp)\.[A-Za-z0-9-]+$/.test(k)) continue;
          this.store.setSecretRaw(k, v ? await this.box.seal(v) : null);
        }
        return json({ ok: true });
      }
    }

    if (seg[0] === "conversations") {
      if (seg.length === 1) {
        if (m === "GET") {
          const runs = new Map(this.store.runs().map((r) => [r.convId, r]));
          return json(this.store.conversations().map((c) => {
            const last = this.store.lastMessage(c.id);
            return { ...c, preview: last?.text.slice(0, 80) ?? "", run: runs.get(c.id) ?? null };
          }));
        }
        if (m === "POST") {
          const body = await req.json<{ id?: string; title?: string }>().catch(() => ({} as { id?: string; title?: string }));
          const c = this.store.createConversation((body.id || crypto.randomUUID()).toUpperCase(), body.title || "新对话");
          this.emit({ type: "conversation", conversation: c });
          return json(c);
        }
      }
      const id = (seg[1] ?? "").toUpperCase();
      if (seg.length === 2) {
        const conv = this.store.conversation(id);
        if (m === "GET") {
          if (!conv) return fail("对话不存在", 404);
          return json({ conversation: conv, messages: this.store.messages(id), run: this.store.run(id) });
        }
        if (m === "PATCH") {
          if (!conv) return fail("对话不存在", 404);
          const body = await req.json<{ title?: string }>();
          if (body.title) {
            this.store.renameConversation(id, body.title);
            this.emit({ type: "conversation", conversation: this.store.conversation(id) });
          }
          return json({ ok: true });
        }
        if (m === "DELETE") {
          this.runner.cancel(id);
          const msgs = [...this.store.messages(id), ...this.store.queued(id)];
          this.store.deleteConversation(id);
          this.ctx.waitUntil(this.deleteBlobs(msgs));
          this.memory.forgetConversation(id);
          this.emit({ type: "conversation_deleted", convId: id });
          return json({ ok: true });
        }
      }
      if (seg.length === 3 && m === "POST") {
        switch (seg[2]) {
          case "send": {
            const body = await req.json<{ message?: ChatMessage }>();
            if (!body.message) return fail("缺少 message");
            const msg: ChatMessage = { ...newMessage("user"), ...body.message, role: "user" };
            msg.id = (msg.id || crypto.randomUUID()).toUpperCase();
            const r = this.runner.start(id, msg);
            return "error" in r ? fail(r.error, 409) : json(r);
          }
          case "cancel":
            this.runner.cancel(id);
            return json({ ok: true });
          case "tool-results": {
            const b = await req.json<{ callId: string; text: string; isError?: boolean; files?: OutputFile[] }>();
            const r = this.runner.toolResult(id, b.callId, { text: b.text ?? "", isError: !!b.isError, files: b.files ?? null });
            return "error" in r ? fail(r.error, 409) : json(r);
          }
          case "approvals": {
            const b = await req.json<{ callId: string; approved: boolean }>();
            // 确认后执行工具可能较慢，在后台完成
            this.ctx.waitUntil(this.runner.approval(id, b.callId, !!b.approved).catch((e) => console.error(e)));
            return json({ ok: true });
          }
        }
      }
    }

    if (seg[0] === "blobs") {
      if (m === "PUT" && seg[1] === "att" && seg[2]) {
        const name = seg.slice(2).join("_").replace(/[\/\\]/g, "_").slice(0, 200);
        const key = `u/${this.userId}/att/${crypto.randomUUID()}/${name}`;
        const type = req.headers.get("content-type") ?? "application/octet-stream";
        await this.env.FILES.put(key, req.body, { httpMetadata: { contentType: type } });
        return json({ key });
      }
      if (m === "GET") {
        const key = path.replace(/^\/blobs\//, "");
        const decoded = decodeURIComponent(key);
        if (!decoded.startsWith(`u/${this.userId}/`)) return fail("无权访问", 403);
        const obj = await this.env.FILES.get(decoded);
        if (!obj) return fail("文件不存在", 404);
        const name = decoded.split("/").pop() ?? "file";
        return new Response(obj.body, {
          headers: {
            "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
            // 一律作为下载，并禁止在本域执行脚本（生成的 HTML 文件里可能有链接）
            "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
            "content-security-policy": "sandbox",
            "x-content-type-options": "nosniff",
          },
        });
      }
    }

    if (seg[0] === "tasks") return this.tasks.handleHTTP(req, seg);

    if (seg[0] === "runs" && m === "GET") {
      if (seg.length === 1) {
        const limit = Number(url.searchParams.get("limit")) || 50;
        const convId = url.searchParams.get("convId")?.toUpperCase() || undefined;
        return json(this.store.runLogs({ limit, convId }).map(({ stepDetails: _s, ...l }) => l));
      }
      const l = this.store.runLog(seg[1].toUpperCase());
      return l ? json(l) : fail("运行记录不存在", 404);
    }

    if (path === "/stats" && m === "GET") return json(this.stats(Number(url.searchParams.get("days")) || 7));

    if (path === "/devices" && m === "POST") {
      const b = await req.json<{ token?: string; environment?: string }>();
      if (!b.token || !/^[0-9a-fA-F]{32,200}$/.test(b.token)) return fail("token 无效");
      this.store.saveDevice(b.token.toLowerCase(), b.environment === "production" ? "production" : "sandbox");
      return json({ ok: true });
    }

    if (path === "/speech-hints" && m === "GET") return json({ hints: this.memory.speechHints(100) });

    if (seg[0] === "memory") return this.memory.handleHTTP(req, path.replace(/^\/memory/, ""));

    return fail("接口不存在", 404);
  }

  // MARK: WebSocket（休眠式：连接保持时对象可以被休眠，不占资源）

  private acceptSocket(req: Request): Response {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return fail("需要 WebSocket", 426);
    const pair = new WebSocketPair();
    const client = new URL(req.url).searchParams.get("client") === "web" ? "web" : "phone";
    this.ctx.acceptWebSocket(pair[1], [client]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    let msg: any;
    try { msg = JSON.parse(message); } catch { return; }
    if (msg.type === "ping") { ws.send(JSON.stringify({ type: "pong" })); return; }
    if (msg.type === "hello") {
      const last = Number(msg.lastSeq) || 0;
      const latest = this.store.latestSeq();
      const oldest = this.store.oldestSeq();
      const resync = last === 0 || last < oldest - 1 || last > latest;
      ws.send(JSON.stringify({ type: "hello_ack", seq: latest, runs: this.store.runs(), resync }));
      if (!resync) {
        for (const e of this.store.eventsAfter(last)) {
          ws.send(JSON.stringify({ ...JSON.parse(e.json), seq: e.seq }));
        }
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code, "bye"); } catch { /* 已关闭 */ }
  }

  async webSocketError() { /* 忽略，客户端会重连 */ }
}
