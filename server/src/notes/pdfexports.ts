// 导出 PDF 的后台任务：客户端提交后马上返回，服务器排队生成（沙盒容器里的 Chromium，见 pdf.ts），PDF 存到 R2，
// 完成或失败时广播 pdf_export 事件；发起导出的设备不在线时推送通知。客户端断网、关掉页面都不影响生成，回来后在
// 笔记的菜单里下载。一个用户同一时间只生成一篇（共用一个容器），其余排队。
// 指纹：笔记内容、导出时读到的嵌入页面和图片、品牌设置、日期都没变时，再导出直接给上次的 PDF，不再启动容器。
// 每篇笔记只留最新的一份，7 天后删除。不引用 cloudflare:workers，可以在 Node 里做单元测试。

import type { PdfExport } from "./types";

export type { PdfExport };

/// 生成时依赖的东西：笔记、读到的其他笔记和附件的内容哈希、品牌、日期
export interface PdfFingerprint {
  viewVersion?: string;
  note: string;
  deps: Record<string, string | null>;
  brand: string;
  today: string;
}

export interface PdfExportDeps {
  sql: SqlStorage;
  bucket: R2Bucket;
  /// R2 里本用户导出文件的前缀，例如 u/<uid>/exports/
  prefix: () => string;
  /// 生成：content 是提交时的笔记内容；返回 PDF、文件名和指纹（笔记不在了等情况抛出错误，消息给用户看）
  render: (noteId: string, content: string) => Promise<{ pdf: Uint8Array; name: string; title: string; fingerprint: Omit<PdfFingerprint, "note"> }>;
  /// 现在的指纹（按上次生成时读到的那些路径）；笔记不在了时为 null
  fingerprint: (noteId: string, deps: string[]) => PdfFingerprint | null;
  /// 状态变了：广播给各端
  changed: (job: PdfExport) => void;
  /// 完成或失败：发起导出的设备（会话 ID）不在线时推送
  finished?: (job: PdfExport, sessionId: string | null) => void;
  /// 有新任务：安排后台处理（Durable Object 里设 alarm 兜底）
  kick: () => void;
  now?: () => number;
}

type Row = {
  id: string; note_id: string; path: string; title: string; status: PdfExport["status"]; error: string | null;
  content: string | null; note_hash: string; r2_key: string | null; name: string | null; size: number | null; fingerprint: string | null;
  session: string | null; created: number; started: number | null; done_at: number | null; attempts: number;
};

/// 生成中的任务超过这么久没结束（Durable Object 重启了）就重新排队
const STALE_RUNNING_MS = 5 * 60_000;
const MAX_ATTEMPTS = 2;
const KEEP_MS = 7 * 24 * 3600_000;

export class PdfExports {
  private busy: Promise<void> | null = null;

  constructor(private d: PdfExportDeps) {}

  init() {
    this.d.sql.exec(`
      CREATE TABLE IF NOT EXISTS pdf_exports (
        id TEXT PRIMARY KEY, note_id TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
        content TEXT, note_hash TEXT NOT NULL DEFAULT '', r2_key TEXT, name TEXT, size INTEGER, fingerprint TEXT, session TEXT,
        created INTEGER NOT NULL, started INTEGER, done_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0
      )`);
    this.d.sql.exec("CREATE INDEX IF NOT EXISTS pdf_exports_note ON pdf_exports (note_id, created)");
  }

  private now() { return this.d.now?.() ?? Date.now(); }
  private rows(q: string, ...args: unknown[]): Row[] { return this.d.sql.exec<Row>(q, ...args).toArray(); }
  private row(id: string): Row | null { return this.rows("SELECT * FROM pdf_exports WHERE id = ?", id)[0] ?? null; }

  /// 提交导出：同一篇正在生成就返回那个任务；上次的 PDF 还是最新的就直接返回它
  /// force：内容没改也重新生成（比如改了品牌设置）
  submit(note: { id: string; path: string; title: string; content: string; hash: string }, sessionId: string | null, force = false, brand?: string): PdfExport {
    const last = this.latestRow(note.id);
    if (last && (last.status === "pending" || last.status === "running")) return this.view(last);
    if (!force && last?.status === "done" && last.r2_key && !this.isStale(last,brand)) return this.view(last,brand);
    const id = crypto.randomUUID();
    this.d.sql.exec(
      "INSERT INTO pdf_exports (id, note_id, path, title, status, content, note_hash, session, created) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)",
      id, note.id, note.path, note.title, note.content, note.hash, sessionId, this.now());
    const job = this.view(this.row(id)!);
    this.d.changed(job);
    this.d.kick();
    return job;
  }

  /// 一篇笔记最近的一次导出（没有时为 null）
  latest(noteId: string, brand?: string): PdfExport | null {
    const r = this.latestRow(noteId);
    return r ? this.view(r,brand) : null;
  }

  /// 下载生成好的 PDF
  async file(id: string): Promise<{ body: ReadableStream; name: string; size: number } | null> {
    const r = this.row(id);
    if (!r || r.status !== "done" || !r.r2_key) return null;
    const obj = await this.d.bucket.get(r.r2_key);
    return obj ? { body: obj.body, name: r.name ?? "note.pdf", size: obj.size } : null;
  }

  /// 有没处理的任务时，什么时候要处理（alarm 用）
  nextDueAt(): number | null {
    const pending = this.rows("SELECT * FROM pdf_exports WHERE status = 'pending' LIMIT 1")[0];
    if (pending) return this.now();
    const running = this.d.sql.exec<{ t: number | null }>("SELECT MIN(started) AS t FROM pdf_exports WHERE status = 'running'").toArray()[0]?.t;
    return running != null ? running + STALE_RUNNING_MS : null;
  }

  /// 处理排着的任务（一个接一个），顺便删掉过期的文件。已经在处理时返回同一个 Promise
  runDue(): Promise<void> {
    this.busy ??= this.pump().finally(() => { this.busy = null; });
    return this.busy;
  }

  private async pump() {
    await this.cleanup();
    for (;;) {
      const now = this.now();
      // 上次处理到一半 Durable Object 重启了：重新排队（次数用完就算失败）
      for (const r of this.rows("SELECT * FROM pdf_exports WHERE status = 'running' AND started < ?", now - STALE_RUNNING_MS)) {
        if (r.attempts >= MAX_ATTEMPTS) this.fail(r, "生成 PDF 超时，请稍后再试");
        else this.d.sql.exec("UPDATE pdf_exports SET status = 'pending' WHERE id = ?", r.id);
      }
      const r = this.rows("SELECT * FROM pdf_exports WHERE status = 'pending' ORDER BY created LIMIT 1")[0];
      if (!r) return;
      this.d.sql.exec("UPDATE pdf_exports SET status = 'running', started = ?, attempts = attempts + 1 WHERE id = ?", now, r.id);
      this.d.changed(this.view(this.row(r.id)!));
      await this.process(r);
    }
  }

  private async process(r: Row) {
    let out;
    try {
      out = await this.d.render(r.note_id, r.content ?? "");
    } catch (e) {
      const cur = this.row(r.id);
      if (!cur) return;
      // 沙盒偶尔启动失败：自动再试一次
      if (cur.attempts < MAX_ATTEMPTS && !(e instanceof PdfExportError)) {
        this.d.sql.exec("UPDATE pdf_exports SET status = 'pending' WHERE id = ?", r.id);
        return;
      }
      this.fail(cur, e instanceof Error ? e.message : String(e));
      return;
    }
    const key = `${this.d.prefix()}${r.id}.pdf`;
    try {
      await this.d.bucket.put(key, out.pdf, { httpMetadata: { contentType: "application/pdf" } });
    } catch (e) {
      this.fail(r, e instanceof Error ? e.message : String(e));
      return;
    }
    if (!this.row(r.id)) { await this.d.bucket.delete(key); return; }
    this.d.sql.exec(
      "UPDATE pdf_exports SET status = 'done', content = NULL, r2_key = ?, name = ?, title = ?, size = ?, fingerprint = ?, done_at = ?, error = NULL WHERE id = ?",
      key, out.name, out.title, out.pdf.byteLength, JSON.stringify({ ...out.fingerprint, note: r.note_hash }), this.now(), r.id);
    // 每篇只留最新的一份
    const older = this.rows("SELECT * FROM pdf_exports WHERE note_id = ? AND id != ? AND status IN ('done', 'error')", r.note_id, r.id);
    await this.remove(older);
    const job = this.view(this.row(r.id)!,out.fingerprint.brand);
    this.d.changed(job);
    this.d.finished?.(job, r.session);
  }

  private fail(r: Row, message: string) {
    this.d.sql.exec("UPDATE pdf_exports SET status = 'error', error = ?, content = NULL, done_at = ? WHERE id = ?", message.slice(0, 300), this.now(), r.id);
    const job = this.view(this.row(r.id)!);
    this.d.changed(job);
    this.d.finished?.(job, r.session);
  }

  /// 删掉 7 天前的导出
  async cleanup(): Promise<number> {
    const old = this.rows("SELECT * FROM pdf_exports WHERE status IN ('done', 'error') AND created < ?", this.now() - KEEP_MS);
    await this.remove(old);
    return old.length;
  }

  /// 笔记删除了：它的导出也删掉
  async forgetNote(noteId: string) {
    await this.remove(this.rows("SELECT * FROM pdf_exports WHERE note_id = ?", noteId));
  }

  private async remove(rows: Row[]) {
    if (!rows.length) return;
    const keys = rows.flatMap((x) => (x.r2_key ? [x.r2_key] : []));
    if (keys.length) await this.d.bucket.delete(keys).catch((e) => console.error("pdf export delete", e));
    for (const x of rows) this.d.sql.exec("DELETE FROM pdf_exports WHERE id = ?", x.id);
  }

  private latestRow(noteId: string): Row | null {
    return this.rows("SELECT * FROM pdf_exports WHERE note_id = ? ORDER BY created DESC LIMIT 1", noteId)[0] ?? null;
  }

  private isStale(r: Row, brand?: string): boolean {
    if (!r.fingerprint) return true;
    let fp: PdfFingerprint;
    try { fp = JSON.parse(r.fingerprint) as PdfFingerprint; } catch { return true; }
    const cur = this.d.fingerprint(r.note_id, Object.keys(fp.deps));
    return !cur || !sameFingerprint(fp, brand === undefined ? cur : {...cur,brand});
  }

  private view(r: Row, brand?: string): PdfExport {
    return {
      id: r.id, noteId: r.note_id, path: r.path, title: r.title, status: r.status, created: r.created,
      ...(r.error ? { error: r.error } : {}),
      ...(r.name ? { name: r.name } : {}),
      ...(r.size != null ? { size: r.size } : {}),
      ...(r.done_at != null ? { doneAt: r.done_at } : {}),
      ...(r.status === "done" ? { stale: this.isStale(r,brand) } : {}),
    };
  }
}

/// render 里抛出的、不用再试的错误（笔记不在了、不是 Markdown 等）
export class PdfExportError extends Error {}

export function sameFingerprint(a: PdfFingerprint, b: PdfFingerprint): boolean {
  if (a.viewVersion !== b.viewVersion || a.note !== b.note || a.brand !== b.brand || a.today !== b.today) return false;
  const ka = Object.keys(a.deps), kb = Object.keys(b.deps);
  return ka.length === kb.length && ka.every((k) => a.deps[k] === b.deps[k]);
}
