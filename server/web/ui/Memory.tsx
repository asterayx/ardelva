import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Plus, Pencil, Trash2, Star, Undo2, Check, X, Search, RefreshCw, FileText } from "lucide-react";
import { api, type MemoryItem, type KnowledgeChunk } from "../lib/api";
import { useStore } from "../lib/store";
import { Modal, TopBar, Toggle, errorText, formatTime, useConfirm } from "./common";
import { t } from "../lib/i18n";

// 类别是数据（存进记忆、发给服务端），只在显示时翻译
const CATEGORIES = ["个人信息", "偏好", "工作", "人际关系", "计划日程", "健康", "习惯", "其他"];
const catLabel = (c: string | undefined) => (c && CATEGORIES.includes(c) ? t(c) : c);

interface PendingOp { id: string; batch: string; ts: number; detail?: string; op: { op: string } }
interface LogEntry { seq: number; ts: number; batch: string; action: string; note: string; undone: boolean; before: MemoryItem | null; after: MemoryItem | null }
interface DocumentSummary { id: string; title: string; chunks: number; created: number }
interface MemoryState {
  memories: MemoryItem[]; pending: PendingOp[]; documents: DocumentSummary[]; conversationChunks: number;
  indexed: string; status: string | null; lastError: string | null; lastConsolidation: number | null;
}
interface SearchHit { id: string; kind: "memory" | "chunk"; memory?: MemoryItem; chunk?: KnowledgeChunk; score: number }

export function MemoryPage({ menu }: { menu: ReactNode }) {
  const version = useStore((s) => s.memoryVersion);
  const [state, setState] = useState<MemoryState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"memories" | "knowledge" | "log">("memories");
  const [editing, setEditing] = useState<Partial<MemoryItem> | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<{ hits: SearchHit[]; degraded: string | null } | null>(null);
  const confirm = useConfirm();

  const load = useCallback(() => {
    api<MemoryState>("GET", "/memory").then(setState).catch((e) => setError(errorText(e)));
  }, []);
  useEffect(load, [load, version]);

  const act = async (f: () => Promise<unknown>) => {
    try { await f(); load(); } catch (e) { setError(errorText(e)); }
  };

  const search = async () => {
    if (!query.trim()) { setHits(null); return; }
    try { setHits(await api("POST", "/memory/search", { query: query.trim(), scope: "all", limit: 20 })); } catch (e) { setError(errorText(e)); }
  };

  const grouped = useMemo(() => {
    const core = state?.memories.filter((m) => m.core) ?? [];
    const rest = state?.memories.filter((m) => !m.core) ?? [];
    return { core, rest };
  }, [state]);

  return (
    <>
      <TopBar menu={menu} title="" />
      <div className="page">
        <div className="page-inner">
          <h1 className="page-title">{t("记忆")}</h1>
          <p className="page-sub">
            {t("助理从对话里记下的关于你的事。核心资料每次对话都会带上，其余的按需召回。")}
            {state && <> {state.lastConsolidation
              ? t("已索引 {n}，上次整理 {time}。", { n: state.indexed, time: formatTime(state.lastConsolidation) })
              : t("已索引 {n}。", { n: state.indexed })}</>}
          </p>
          {error && <p className="error-text">{error}</p>}
          {state?.status && <p className="hint">{state.status}</p>}
          {state?.lastError && <p className="error-text">{state.lastError}</p>}

          <div style={{ display: "flex", gap: 8, margin: "4px 0 6px" }}>
            <div style={{ position: "relative", flex: 1 }}>
              <Search size={15} style={{ position: "absolute", left: 11, top: 11, color: "var(--ink-3)" }} />
              <input className="input" style={{ paddingLeft: 32 }} placeholder={t("搜索记忆和资料索引")} value={query}
                onChange={(e) => { setQuery(e.target.value); if (!e.target.value) setHits(null); }}
                onKeyDown={(e) => e.key === "Enter" && search()} />
            </div>
            <button className="btn" onClick={() => setEditing({ category: "其他", core: false, content: "" })}><Plus size={15} />{t("添加")}</button>
          </div>

          {hits && (
            <div className="section">
              <div className="section-head"><h2>{t("搜索结果")}</h2><button className="btn ghost sm" onClick={() => { setHits(null); setQuery(""); }}>{t("清除")}</button></div>
              {hits.degraded && <p className="hint">{hits.degraded}</p>}
              <div className="list">
                {hits.hits.length === 0 && <div className="empty">{t("没有找到")}</div>}
                {hits.hits.map((h) => (
                  <div className="row" key={h.id}>
                    <div className="row-main">
                      <div className="row-title">{h.memory?.content ?? h.chunk?.content.slice(0, 220)}</div>
                      <div className="row-meta">
                        <span className="chip">{h.kind === "memory" ? catLabel(h.memory?.category) : h.chunk?.title}</span>
                        <span>{t("相关度 {n}", { n: h.score.toFixed(2) })}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(state?.pending.length ?? 0) > 0 && (
            <div className="section">
              <div className="section-head"><h2>{t("待确认（{n}）", { n: state!.pending.length })}</h2></div>
              <div className="list">
                {state!.pending.map((p) => (
                  <div className="row" key={p.id}>
                    <div className="row-main"><div className="row-title" style={{ whiteSpace: "pre-wrap" }}>{p.detail ?? p.op.op}</div><div className="row-meta">{formatTime(p.ts)}</div></div>
                    <div className="row-actions" style={{ opacity: 1 }}>
                      <button className="icon-btn" title={t("丢弃")} onClick={() => act(() => api("POST", `/memory/pending/${p.id}/reject`))}><X size={16} /></button>
                      <button className="icon-btn" title={t("保存")} style={{ color: "var(--accent)" }} onClick={() => act(() => api("POST", `/memory/pending/${p.id}/approve`))}><Check size={16} /></button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="tabs">
            <button className={tab === "memories" ? "on" : ""} onClick={() => setTab("memories")}>{t("记忆")}{state ? ` ${state.memories.length}` : ""}</button>
            <button className={tab === "knowledge" ? "on" : ""} onClick={() => setTab("knowledge")}>{t("资料索引")}</button>
            <button className={tab === "log" ? "on" : ""} onClick={() => setTab("log")}>{t("修改记录")}</button>
          </div>

          {tab === "memories" && state && (
            <>
              {([["core", t("核心资料"), grouped.core], ["rest", t("其他记忆"), grouped.rest]] as const).map(([key, label, list]) => (
                <div className="section" key={key}>
                  <div className="section-head"><h2>{label}</h2></div>
                  <div className="list">
                    {list.length === 0 && <div className="empty">{key === "core" ? t("把最重要的几条设为核心资料，每次对话都会带上") : t("还没有记忆")}</div>}
                    {list.map((m) => (
                      <div className="row" key={m.id}>
                        <div className="row-main">
                          <div className="row-title">{m.content}</div>
                          <div className="row-meta"><span className="chip">{catLabel(m.category)}</span><span>{formatTime(m.updated)}</span></div>
                        </div>
                        <div className="row-actions">
                          <button className="icon-btn" title={m.core ? t("取消核心资料") : t("设为核心资料")} style={m.core ? { color: "var(--accent)" } : undefined}
                            onClick={() => act(() => api("PATCH", `/memory/${m.id}`, { core: !m.core }))}><Star size={15} fill={m.core ? "currentColor" : "none"} /></button>
                          <button className="icon-btn" title={t("编辑")} onClick={() => setEditing(m)}><Pencil size={15} /></button>
                          <button className="icon-btn" title={t("删除")} onClick={async () => {
                            if (await confirm.ask(t("删除这条记忆？"), { body: m.content, confirm: t("删除"), danger: true })) act(() => api("DELETE", `/memory/${m.id}`));
                          }}><Trash2 size={15} /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              <div className="section" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button className="btn sm" onClick={() => act(() => api("POST", "/memory/consolidate"))}><RefreshCw size={14} />{t("立即整理")}</button>
                <button className="btn sm danger" onClick={async () => {
                  if (await confirm.ask(t("清空全部记忆？"), { body: t("所有记忆、修改记录和待确认条目都会被删除，无法恢复。"), confirm: t("清空"), danger: true })) act(() => api("POST", "/memory/wipe", { memories: true, knowledge: false }));
                }}>{t("清空记忆")}</button>
              </div>
            </>
          )}

          {tab === "knowledge" && state && (
            <div className="section">
              <p className="hint" style={{ marginTop: 0 }}>{t("聊天里发过的文件会自动加入资料索引；对话本身也会切成片段（{n} 段），之后可以被检索到。", { n: state.conversationChunks })}</p>
              <div className="list">
                {state.documents.length === 0 && <div className="empty">{t("还没有文档")}</div>}
                {state.documents.map((d) => (
                  <div className="row" key={d.id}>
                    <FileText size={17} strokeWidth={1.6} style={{ marginTop: 3, color: "var(--ink-3)" }} />
                    <div className="row-main"><div className="row-title">{d.title}</div><div className="row-meta">{t("{n} 段", { n: d.chunks })} · {formatTime(d.created)}</div></div>
                    <div className="row-actions">
                      <button className="icon-btn" title={t("从资料索引删除")} onClick={() => act(() => api("DELETE", `/memory/documents/${encodeURIComponent(d.id)}`))}><Trash2 size={15} /></button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === "log" && <MemoryLog version={version} onUndo={load} />}
        </div>
      </div>
      {editing && <MemoryEditor item={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {confirm.node}
    </>
  );
}

function MemoryEditor({ item, onClose, onSaved }: { item: Partial<MemoryItem>; onClose: () => void; onSaved: () => void }) {
  const [content, setContent] = useState(item.content ?? "");
  const [category, setCategory] = useState(item.category ?? "其他");
  const [core, setCore] = useState(!!item.core);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    try {
      if (item.id) await api("PATCH", `/memory/${item.id}`, { content, category, core });
      else await api("POST", "/memory", { content, category, core });
      onSaved();
    } catch (e) { setError(errorText(e)); }
  };
  return (
    <Modal title={item.id ? t("编辑记忆") : t("添加记忆")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={!content.trim()} onClick={save}>{t("保存")}</button>
    </>}>
      <label className="field"><span>{t("内容")}</span><textarea className="textarea" autoFocus value={content} onChange={(e) => setContent(e.target.value)} /></label>
      <label className="field"><span>{t("类别")}</span>
        <select className="select" value={category} onChange={(e) => setCategory(e.target.value)}>{CATEGORIES.map((c) => <option key={c} value={c}>{t(c)}</option>)}</select>
      </label>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}><Toggle checked={core} onChange={setCore} /><span>{t("核心资料（每次对话都带上，最多 20 条）")}</span></div>
      {error && <p className="error-text">{error}</p>}
    </Modal>
  );
}

function MemoryLog({ version, onUndo }: { version: number; onUndo: () => void }) {
  const [logs, setLogs] = useState<LogEntry[] | null>(null);
  const load = useCallback(() => { api<LogEntry[]>("GET", "/memory/logs?limit=300").then(setLogs).catch(() => setLogs([])); }, []);
  useEffect(load, [load, version]);
  const batches = useMemo(() => {
    const out: { batch: string; items: LogEntry[] }[] = [];
    for (const l of logs ?? []) {
      if (out[out.length - 1]?.batch !== l.batch) out.push({ batch: l.batch, items: [] });
      out[out.length - 1].items.push(l);
    }
    return out;
  }, [logs]);
  const label = { add: t("新增"), update: t("修改"), delete: t("删除") } as Record<string, string>;
  return (
    <div className="section">
      <div className="list">
        {logs && batches.length === 0 && <div className="empty">{t("还没有修改记录")}</div>}
        {batches.map((b) => {
          const undone = b.items.every((x) => x.undone);
          return (
            <div className="row" key={b.batch + b.items[0].seq}>
              <div className="row-main">
                {b.items.map((l) => (
                  <div key={l.seq} className="row-title" style={{ textDecoration: l.undone ? "line-through" : undefined, color: l.undone ? "var(--ink-3)" : undefined, marginBottom: 2 }}>
                    <span className="chip" style={{ marginRight: 6 }}>{label[l.action] ?? l.action}</span>
                    {(l.after ?? l.before)?.content}
                  </div>
                ))}
                <div className="row-meta">{formatTime(b.items[0].ts)} · {b.items[0].note}</div>
              </div>
              <div className="row-actions">
                <button className="btn ghost sm" disabled={undone} onClick={async () => { await api("POST", "/memory/undo", { batch: b.batch }); load(); onUndo(); }}>
                  <Undo2 size={14} />{undone ? t("已撤销") : t("撤销")}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
