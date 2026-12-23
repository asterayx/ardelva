import { MEMORY_CATEGORIES, type ClientOp, type SearchScope } from "./model";
import { PageEditError, type MemoryService } from "./service";
import { expiresAt, speechFixes } from "./prompts";
import { Profiler, withProfiler } from "../profile";
import { withProbeGateway } from "../probeGateway";

// /api/memory 下的 HTTP 接口，subpath 是 "/api/memory" 之后的部分

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

const notFound = (msg = "not found") => json({ error: msg }, 404);
const duplicate = (id: string) => json({ code: "memory_duplicate", existingId: id, error: "已有相同记忆，请编辑原条目。" }, 409);
const coreFull = () => json({ code: "core_full", error: "核心资料已满 20 条，请先取消一条核心资料。" }, 409);
const conflict = () => json({ code: "memory_changed", error: "记忆已更新，请核对最新内容后再保存。" }, 409);
const bad = (msg: string) => json({ error: msg }, 400);

async function body(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  const obj = JSON.parse(text);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("请求体必须是 JSON 对象");
  return obj as Record<string, unknown>;
}

const category = (v: unknown): string | undefined =>
  typeof v === "string" ? (MEMORY_CATEGORIES.includes(v) ? v : "其他") : undefined;

/// expires：毫秒数、"YYYY-MM-DD" 或 null（清除）；没给为 undefined
const expires = (v: unknown, tz: string): number | null | undefined =>
  v === undefined ? undefined : v === null || v === "" ? null : expiresAt(v, tz) ?? undefined;

// The real search spans include HTTP retries, provider work and decoding.
// Require a completed HTTP call under each span. Never serialize the trace,
// service names, error strings or notes, and never invent a missing sample.
function searchTiming(prof: Profiler, searchMs: number) {
  const elapsed = (name: string, kind: string) => {
    const phases = prof.phases;
    const i = phases.findIndex(p => p.depth === 0 && !p.api && p.name === name);
    if (i < 0 || phases[i].error) return;
    for (let j = i+1; j < phases.length && phases[j].depth > 0; j++) {
      const child = phases[j];
      if (child.api && !child.error && child.name.startsWith(kind + " · ")) return phases[i].ms;
    }
  };
  const embedMs = elapsed("查询向量", "向量"), rerankMs = elapsed("重排", "重排");
  if (embedMs == null || rerankMs == null || embedMs < 0 || rerankMs < 0 || searchMs < embedMs + rerankMs) return;
  return { embedMs, rerankMs, searchMs };
}

export async function handleMemoryHTTP(svc: MemoryService, req: Request, subpath: string, probe?: () => boolean): Promise<Response> {
  const method = req.method.toUpperCase();
  const path = (subpath || "").replace(/\/+$/, "");
  const seg = path.split("/").filter((s) => s).map((s) => decodeURIComponent(s));

  let b: Record<string, unknown> = {};
  if (method === "POST" || method === "PATCH" || method === "PUT") {
    try {
      b = await body(req);
    } catch (e) {
      return bad(`请求体不是合法的 JSON：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  try {
    // GET "" / POST ""
    if (seg.length === 0) {
      if (method === "GET") return json(svc.snapshot());
      if (method === "POST") {
        const content = typeof b.content === "string" ? b.content.trim() : "";
        if (!content) return bad("content 为空");
        const core = b.core === true;
        const changes = await svc.apply([{ op: "add", content, category: category(b.category) ?? "其他", core,
          expires: expires(b.expires, svc.timeZone) ?? null }], undefined, null, "手动添加", false, undefined, true);
        // 新增项排在首位，即便已到期也要返回；仅有效条目参与判重。
        const m = svc.findPersonalByContent(content, changes.length > 0);
        if (changes.length) return m ? json(m) : conflict();
        if (m) return duplicate(m.id);
        return core ? coreFull() : conflict();
      }
      return notFound();
    }

    const [head, a1, a2] = seg;

    if (head === "logs" && seg.length === 1 && method === "GET") {
      const url = new URL(req.url, "http://x");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 300, 1), 1000);
      return json(svc.logs(limit));
    }

    // 手机镜像：本机模式下的 Agent 用（docs/memory-cache.md「手机上的镜像」）
    if (head === "mirror" && seg.length === 1 && method === "GET") {
      const since = new URL(req.url, "http://x").searchParams.get("since");
      return json(svc.mirror(since || null));
    }

    if (head === "ops" && seg.length === 1 && method === "POST") {
      if (!Array.isArray(b.ops)) return bad("ops 必须是数组");
      if (b.ops.length > 500) return bad("一次最多 500 条");
      const ops: ClientOp[] = [];
      for (const raw of b.ops) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("ops 的每一项必须是对象");
        const o = raw as Record<string, unknown>;
        if (typeof o.clientOpId !== "string" || !o.clientOpId || o.clientOpId.length > 100) return bad("clientOpId 为空");
        ops.push({
          clientOpId: o.clientOpId, op: o.op as ClientOp["op"],
          id: typeof o.id === "string" ? o.id : null,
          content: typeof o.content === "string" ? o.content : null,
          category: typeof o.category === "string" ? o.category : null,
          core: typeof o.core === "boolean" ? o.core : null,
          ...("expires" in o ? { expires: typeof o.expires === "number" || typeof o.expires === "string" ? o.expires : null } : {}),
          ts: typeof o.ts === "number" ? o.ts : undefined,
          // op = page：本机模式提取出的页面修改建议
          ...(o.op === "page" ? {
            page: typeof o.page === "string" ? o.page : null,
            anchor: typeof o.anchor === "string" ? o.anchor : null,
            action: o.action === "replace" ? "replace" as const : "append" as const,
            text: typeof o.text === "string" ? o.text : null,
            newPage: o.newPage && typeof o.newPage === "object" && !Array.isArray(o.newPage) && typeof (o.newPage as Record<string, unknown>).title === "string"
              ? { type: String((o.newPage as Record<string, unknown>).type ?? ""), title: String((o.newPage as Record<string, unknown>).title) } : null,
            reason: typeof o.reason === "string" ? o.reason : null,
            from: typeof o.from === "string" ? o.from : null,
            untrusted: o.untrusted === true,
          } : {}),
        });
      }
      const results = await svc.applyClientOps(ops);
      const mirror = svc.mirror(typeof b.since === "string" && b.since ? b.since : null);
      return json({ results, cursor: mirror.cursor, mirror });
    }

    // 页面修改建议按页面看：GET /suggestions（各页面的条数 + 要新建页面的建议）、GET /suggestions/:noteId（这一页上的建议）
    if (head === "suggestions" && method === "GET") {
      if (seg.length === 1) return json(svc.suggestionSummary());
      if (seg.length === 2) return json(svc.noteSuggestions(a1));
      return notFound();
    }

    if (head === "undo" && seg.length === 1 && method === "POST") {
      if (typeof b.batch !== "string" || !b.batch) return bad("batch 为空");
      const n = await svc.undo(b.batch);
      return json({ ok: true, undone: n });
    }

    if (head === "pending" && seg.length === 2 && method === "PATCH") {
      const np = b.newPage && typeof b.newPage === "object" && !Array.isArray(b.newPage) ? b.newPage as Record<string, unknown> : null;
      const p = svc.editPending(a1, {
        page: typeof b.page === "string" ? b.page : undefined,
        anchor: typeof b.anchor === "string" ? b.anchor : undefined,
        action: b.action === "append" || b.action === "replace" ? b.action : undefined,
        text: typeof b.text === "string" ? b.text : undefined,
        newPage: b.newPage === null ? null : np && typeof np.title === "string" ? { type: typeof np.type === "string" ? np.type : "", title: np.title } : undefined,
      });
      return p ? json(p) : notFound("没有这条页面修改建议");
    }

    if (head === "pending" && seg.length === 3 && method === "POST") {
      if (a2 === "approve") {
        try {
          return (await svc.approve(a1)) ? json({ ok: true }) : notFound("没有这条待确认的记忆");
        } catch (e) {
          if (e instanceof PageEditError) return json({ error: e.message }, 409);
          throw e;
        }
      }
      if (a2 === "reject") return svc.reject(a1) ? json({ ok: true }) : notFound("没有这条待确认的记忆");
      return notFound();
    }

    if (head === "search" && seg.length === 1 && method === "POST") {
      const query = typeof b.query === "string" ? b.query.trim() : "";
      if (!query) return bad("query 为空");
      const scopes: SearchScope[] = ["all", "memories", "knowledge", "conversations", "documents"];
      const scope = scopes.find((s) => s === b.scope) ?? "all";
      const limit = Math.min(Math.max(Math.trunc(typeof b.limit === "number" ? b.limit : 20), 1), 100);
      const filterNoise = <T extends { hits: { keyword: number; vector: number; rerank: number | null }[] }>(res: T): T => ({
        ...res,
        hits: res.hits.filter((h) => {
          if (h.keyword > 0) return true;
          if (h.rerank !== null) return h.rerank >= 0.05;
          return h.vector >= 0.35;
        }),
      });
      if (!probe?.()) return json(filterNoise(await svc.search(query, { scope, limit })));
      return await withProbeGateway(async snapshot => {
        const prof = new Profiler(Date.now());
        const result = filterNoise(await withProfiler(prof, () => svc.search(query, { scope, limit })));
        const ms = Date.now() - prof.t0;
        if (!probe()) return json(result);
        const timing = result.degraded === null ? searchTiming(prof, ms) : undefined;
        return json({ ...result, timing, gateway: snapshot() });
      });
    }

    if (seg.length === 1 && method === "POST") {
      switch (head) {
        case "rebuild": void svc.rebuildIndex(); return json({ ok: true, queued: true }, 202);
        case "consolidate": void svc.consolidate(); return json({ ok: true, queued: true }, 202);
        case "migrate":
          void svc.migrate(b.force === true);
          return json({ ok: true, queued: true, migration: svc.migration() }, 202);
        case "wipe":
          svc.wipe(b.memories === true, b.knowledge === true);
          return json({ ok: true });
      }
    }

    if (head === "knowledge" && a1 === "rebuild" && seg.length === 2 && method === "POST") {
      if (!svc.hasNotes) return json({ error: "笔记库不可用" }, 409);
      void svc.rebuildKnowledge();
      return json({ ok: true, queued: true }, 202);
    }

    // 语音识别纠错表：POST 添加（{ wrong, right }，直接算确认过），DELETE /speech-fixes/<错误写法> 删除
    if (head === "speech-fixes") {
      if (seg.length === 1 && method === "PATCH") {
        const previous = b.previous === null ? null : speechFixes([b.previous])[0];
        const next = b.next === null ? null : speechFixes([b.next])[0];
        if (previous === undefined || next === undefined || (!previous && !next))
          return bad("请填写不同的错误写法和正确写法，分别不超过 20 和 40 个字");
        if (previous) previous.at = (b.previous as { at?: number }).at;
        if (!svc.editSpeechFix(previous, next)) return json({ error: "纠错规则已变化或错误写法重复，请核对后重试" }, 409);
        return json({ speechFixes: svc.speechFixes() });
      }
      if (seg.length === 1 && method === "POST") {
        const f = speechFixes([b])[0];
        if (!f) return bad("wrong 和 right 都要填，且不能一样（错误写法不超过 20 个字）");
        svc.saveSpeechFix(f);
        return json({ speechFixes: svc.speechFixes() });
      }
      if (seg.length === 2 && method === "DELETE") return svc.removeSpeechFix(a1) ? json({ speechFixes: svc.speechFixes() }) : notFound();
      return notFound();
    }

    if (head === "vocabulary" && a1 === "exclusions" && seg.length === 2 && method === "PUT") {
      if (typeof b.word !== "string" || !b.word || typeof b.excluded !== "boolean") return bad("热词格式错误");
      if (!svc.setExcluded(b.word, b.excluded)) return json({ error: "热词已变化，请刷新后重试" }, 409);
      return json({ vocabulary: svc.vocabulary(), excludedVocabulary: svc.excludedVocabulary() });
    }

    if (head === "vocabulary" && a1 === "refresh" && seg.length === 2 && method === "POST") {
      const job = svc.refreshVocabulary();
      if (b.wait === true) {
        const error = await job;
        if (error) return json({ error }, 502);
        return json({ vocabulary: svc.vocabulary() });
      }
      return json({ ok: true, queued: true }, 202);
    }

    if (head === "documents") {
      if (seg.length === 1 && method === "POST") {
        const attachmentId = typeof b.attachmentId === "string" ? b.attachmentId : "";
        const textKey = typeof b.textKey === "string" ? b.textKey : "";
        if (!attachmentId || !textKey) return bad("attachmentId 和 textKey 不能为空");
        const filename = typeof b.filename === "string" && b.filename ? b.filename : "文档";
        const convId = typeof b.convId === "string" && b.convId ? b.convId : null;
        const job = svc.queueDocument({ id: attachmentId, filename, textKey }, convId);
        if (b.wait === true) {
          await job;
          return json({ ok: true, queued: false, document: svc.documents().find((d) => d.id === attachmentId) ?? null });
        }
        return json({ ok: true, queued: true }, 202);
      }
      if (seg.length === 2 && method === "DELETE") {
        svc.deleteDocument(a1);
        return json({ ok: true });
      }
      return notFound();
    }

    // /:id
    if (seg.length === 1) {
      const id = head;
      if ((method === "PATCH" || method === "DELETE") && svc.getMemory(id)?.kind === "knowledge") {
        return json({ error: "工作知识来自知识库页面，请修改来源页面" }, 409);
      }
      if (method === "PATCH") {
        const before = svc.getMemory(id);
        if (!before) return notFound("没有这条记忆");
        const patch = {
          content: typeof b.content === "string" ? b.content.trim() : undefined,
          core: typeof b.core === "boolean" ? b.core : undefined,
          category: category(b.category), expires: expires(b.expires, svc.timeZone),
        };
        if (patch.content === "") return bad("content 为空");
        const base = b.base as Record<string, unknown> | undefined;
        const keys = (Object.keys(patch) as (keyof typeof patch)[]).filter(k => patch[k] !== undefined);
        if (base && keys.some(k => (base[k] ?? null) !== (before[k] ?? null))) return conflict();
        if (keys.every(k => patch[k] === (before[k] ?? null))) return json(before);
        const changed = await svc.apply([{ op: "update", id, ...patch }], undefined, null, "手动修改", false, undefined, true);
        const m = svc.getMemory(id);
        if (!m) return notFound("没有这条记忆");
        if (!changed.length && m === before) {
          const other = svc.findPersonalByContent(patch.content ?? before.content, false, id);
          if (other) return duplicate(other.id);
        }
        if (!changed.length) return patch.core && !m.core && m === before ? coreFull() : conflict();
        return json(m);
      }
      if (method === "DELETE") {
        const version = new URL(req.url).searchParams.get("updated");
        const current = svc.getMemory(id);
        if (!current) return notFound("没有这条记忆");
        const deleteConflict = () => json({ code: "memory_changed", error: "未删除记忆。请刷新页面或升级客户端，核对最新内容后重新确认删除。" }, 409);
        if (version !== String(current.updated ?? 0)) return deleteConflict();
        if (await svc.delete(id)) return json({ ok: true });
        return svc.getMemory(id) ? deleteConflict() : notFound("没有这条记忆");
      }
      if (method === "GET") {
        const m = svc.getMemory(id);
        return m ? json(m) : notFound("没有这条记忆");
      }
    }
    return notFound();
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
}
