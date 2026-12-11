// 最近打开：按账号同步的笔记和对话列表（最新在前），网页侧栏「最近打开」、⌘O 和 iOS 快速切换都按它排序。
// 存在用户 Durable Object 的 SQLite 里；笔记按 id 记（移动、改名后还认得），客户端也可以只给路径，由服务器换成 id。
// 列出时跳过已经删除的笔记和对话。
// 置顶（/api/pins）也在这里：手机主菜单、侧栏最上面的笔记和对话，同样按账号同步，按置顶时间排（先置顶的在前）。
import type { PinBody, RecentItem, RecentTouchBody } from "./protocol";

export const RECENT_MAX = 60;
export const PINS_MAX = 50;

export interface RecentDeps {
  sql: SqlStorage;
  /// 没删除的笔记：按 id 或路径找，返回 id 和当前路径
  note: (ref: { id?: string | null; path?: string | null }) => { id: string; path: string } | null;
  /// 对话还在不在
  conversation: (id: string) => boolean;
  /// 列表有变化：推给在线的客户端
  changed: (items: RecentItem[]) => void;
  /// 置顶有变化
  pinsChanged?: (items: RecentItem[]) => void;
}

export class RecentError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

export class RecentService {
  constructor(private d: RecentDeps) {}

  init() {
    this.d.sql.exec(`CREATE TABLE IF NOT EXISTS recent (
      kind TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (kind, id)
    )`);
    this.d.sql.exec(`CREATE TABLE IF NOT EXISTS pins (
      kind TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (kind, id)
    )`);
  }

  /// 笔记给 id 或路径（换成 id），对话给 id；不存在时报错
  private resolve(body: RecentTouchBody): { kind: "note" | "conv"; id: string } {
    const kind = body?.kind;
    if (kind === "note") {
      const n = this.d.note({ id: typeof body.id === "string" ? body.id : null, path: typeof body.path === "string" ? body.path : null });
      if (!n) throw new RecentError("笔记不存在", 404);
      return { kind, id: n.id };
    }
    if (kind === "conv") {
      const id = String(body.id ?? "").toUpperCase();
      if (!id || !this.d.conversation(id)) throw new RecentError("对话不存在", 404);
      return { kind, id };
    }
    throw new RecentError("kind 只能是 note 或 conv");
  }

  /// 一张表里还在的条目（笔记带当前路径）
  private alive(table: "recent" | "pins", order: "ASC" | "DESC", limit: number): RecentItem[] {
    const rows = this.d.sql.exec<{ kind: string; id: string; ts: number }>(`SELECT kind, id, ts FROM ${table} ORDER BY ts ${order} LIMIT ?`, limit).toArray();
    const out: RecentItem[] = [];
    for (const r of rows) {
      if (r.kind === "note") {
        const n = this.d.note({ id: r.id });
        if (n) out.push({ kind: "note", id: n.id, ts: r.ts, path: n.path });
      } else if (r.kind === "conv") {
        if (this.d.conversation(r.id)) out.push({ kind: "conv", id: r.id, ts: r.ts });
      }
    }
    return out;
  }

  /// 置顶的笔记和对话，先置顶的在前
  pins(): RecentItem[] {
    return this.alive("pins", "ASC", PINS_MAX);
  }

  /// 置顶或取消置顶，返回新的置顶列表
  pin(body: PinBody, now = Date.now()): RecentItem[] {
    const { kind, id } = this.resolve(body);
    if (body.pinned === false) {
      this.d.sql.exec("DELETE FROM pins WHERE kind = ? AND id = ?", kind, id);
    } else {
      const has = this.d.sql.exec("SELECT 1 FROM pins WHERE kind = ? AND id = ?", kind, id).toArray().length > 0;
      if (!has) {
        if (this.pins().length >= PINS_MAX) throw new RecentError("置顶已经满了，先取消几个");
        const top = this.d.sql.exec<{ ts: number | null }>("SELECT MAX(ts) AS ts FROM pins").toArray()[0]?.ts ?? 0;
        this.d.sql.exec("INSERT INTO pins (kind, id, ts) VALUES (?, ?, ?)", kind, id, Math.max(now, top + 1));
      }
    }
    // 已经删除的顺手清掉
    for (const r of this.d.sql.exec<{ kind: string; id: string }>("SELECT kind, id FROM pins").toArray()) {
      const ok = r.kind === "note" ? !!this.d.note({ id: r.id }) : r.kind === "conv" && this.d.conversation(r.id);
      if (!ok) this.d.sql.exec("DELETE FROM pins WHERE kind = ? AND id = ?", r.kind, r.id);
    }
    const items = this.pins();
    this.d.pinsChanged?.(items);
    return items;
  }

  /// /api/pins：GET 列出，POST {kind, id|path, pinned} 置顶或取消
  async handlePins(req: Request): Promise<Response> {
    if (req.method === "GET") return json({ items: this.pins() });
    if (req.method === "POST") {
      const body = await req.json<PinBody>().catch(() => null);
      try {
        return json({ items: this.pin(body ?? ({} as PinBody)) });
      } catch (e) {
        if (e instanceof RecentError) return json({ error: e.message }, e.status);
        throw e;
      }
    }
    return json({ error: "接口不存在" }, 404);
  }

  /// 最新在前；笔记带上当前路径（iOS 按路径对应本地文件）
  list(): RecentItem[] {
    return this.alive("recent", "DESC", RECENT_MAX);
  }

  /// 记一次打开，返回新的列表
  touch(body: RecentTouchBody, now = Date.now()): RecentItem[] {
    const { kind, id } = this.resolve(body);
    // 同一毫秒里连着打开两个时也要分出先后
    const top = this.d.sql.exec<{ ts: number | null }>("SELECT MAX(ts) AS ts FROM recent").toArray()[0]?.ts ?? 0;
    const ts = Math.max(now, top + 1);
    this.d.sql.exec("INSERT INTO recent (kind, id, ts) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET ts = excluded.ts", kind, id, ts);
    this.prune();
    const items = this.list();
    this.d.changed(items);
    return items;
  }

  /// 删掉已经不存在的和超出上限的
  private prune() {
    const rows = this.d.sql.exec<{ kind: string; id: string }>("SELECT kind, id FROM recent ORDER BY ts DESC").toArray();
    let kept = 0;
    for (const r of rows) {
      const alive = r.kind === "note" ? !!this.d.note({ id: r.id }) : r.kind === "conv" && this.d.conversation(r.id);
      if (alive && kept < RECENT_MAX) { kept++; continue; }
      this.d.sql.exec("DELETE FROM recent WHERE kind = ? AND id = ?", r.kind, r.id);
    }
  }

  async handleHTTP(req: Request): Promise<Response> {
    if (req.method === "GET") return json({ items: this.list() });
    if (req.method === "POST") {
      const body = await req.json<RecentTouchBody>().catch(() => null);
      try {
        return json({ items: this.touch(body ?? ({} as RecentTouchBody)) });
      } catch (e) {
        if (e instanceof RecentError) return json({ error: e.message }, e.status);
        throw e;
      }
    }
    return json({ error: "接口不存在" }, 404);
  }
}
