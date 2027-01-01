import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation } from "wouter";
import { Plus, Pencil, Trash2, Star, Undo2, Check, X, Search, RefreshCw, FileText, Sparkles, Layers } from "lucide-react";
import { api, APIError, type MemoryItem, type KnowledgeChunk } from "../lib/api";
import type { PendingOp, PageSuggestion, SpeechFix } from "../../src/memory/model";
import { SpeechVocabulary } from "./SpeechVocabulary";
import { useStore } from "../lib/store";
import { compactDiff, lineDiff } from "../lib/linediff";
import { Modal, TopBar, Toggle, errorText, formatTime, useDraftClose, useConfirm } from "./common";
import { setPendingSub } from "./notes/Templates";
import { locale, t } from "../lib/i18n";

// 类别是数据（存进记忆、发给服务端），只在显示时翻译
const CATEGORIES = ["个人信息", "偏好", "对助理的要求", "工作", "人际关系", "计划日程", "近期状态", "健康", "习惯", "其他"];
/// 有到期时间的类别
const RECENT = "近期状态";
const catLabel = (c: string | undefined) => (c && CATEGORIES.includes(c) ? t(c) : c);
/// 常驻（核心资料）超过这么多字时提醒精简
const CORE_CHARS_LIMIT = 1500;
const MIGRATION_DISMISS_KEY = "ardelva.memoryMigrationDismissed";

interface LogEntry { seq: number; ts: number; batch: string; action: string; note: string; undone: boolean; before: MemoryItem | null; after: MemoryItem | null }
interface DocumentSummary { id: string; title: string; chunks: number; created: number }
interface KnowledgeStats { items: number; stale: number; max: number; queued: number; available: boolean }
interface MigrationState { state: "none" | "running" | "done"; done: number; total: number; suggestions: number; at: number | null }
interface MemoryState {
  memories: MemoryItem[]; pending: PendingOp[]; documents: DocumentSummary[]; conversationChunks: number;
  indexed: string; status: string | null; lastError: string | null; lastConsolidation: number | null;
  knowledge?: KnowledgeStats; coreChars?: number; migration?: MigrationState;
  /// 确认过的语音识别纠错（旧服务器没有）
  speechFixes?: SpeechFix[];
  vocabulary: string[];
  excludedVocabulary: string[];
}
interface SearchHit { id: string; kind: "memory" | "chunk"; memory?: MemoryItem; chunk?: KnowledgeChunk; score: number }

const isKnowledge = (m: MemoryItem) => m.kind === "knowledge";
const pageName = (path: string) => (path.split("/").pop() ?? path).replace(/\.md$/i, "");
const linkText = (path: string, anchor: string) => `${pageName(path)}${anchor ? `#${anchor}` : ""}`;
/// 毫秒 → 本地日期 YYYY-MM-DD（到期时间是那一天结束时）
const dateInput = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const formatDate = (ms: number) => new Date(ms).toLocaleDateString(locale, { month: "numeric", day: "numeric" });

/// 打开笔记，跳到那一节（anchor 为空 = 整篇）
function useOpenNote() {
  const [, navigate] = useLocation();
  return (noteId: string, anchor = "") => {
    if (anchor) setPendingSub(noteId, anchor);
    navigate(`/notes/${noteId}`);
  };
}

export function MemoryPage({ menu }: { menu: ReactNode }) {
  const version = useStore((s) => s.memoryVersion);
  const [state, setState] = useState<MemoryState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"personal" | "knowledge" | "speech" | "log">("personal");
  const [editing, setEditing] = useState<Partial<MemoryItem> | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<{ hits: SearchHit[]; degraded: string | null } | null>(null);
  const [migrationDismissed, setMigrationDismissed] = useState(() => localStorage.getItem(MIGRATION_DISMISS_KEY) === "1");
  const confirm = useConfirm();

  const searchSeq = useRef(0);
  const invalidateSearch = useCallback(() => { ++searchSeq.current; setHits(null); }, []);
  const request = useRef(0);
  const load = useCallback(() => {
    invalidateSearch();
    const id = ++request.current;
    return api<MemoryState>("GET", "/memory").then(data => {
      if (id === request.current) setState(data);
    }).catch(e => { if (id === request.current) setError(errorText(e)); });
  }, [invalidateSearch]);
  useEffect(() => { void load(); }, [load, version]);
  // 迁移进行中：服务端每处理一批会广播 memory_changed；再加一个慢轮询兜底
  const migrating = state?.migration?.state === "running";
  useEffect(() => {
    if (!migrating) return;
    const timer = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(timer);
  }, [migrating, load]);

  const mergeMemory = useCallback((item: MemoryItem) => {
    setState((prev) => {
      if (!prev) return prev;
      const exists = prev.memories.some((x) => x.id === item.id);
      const memories = exists
        ? prev.memories.map((x) => (x.id === item.id ? item : x))
        : [item, ...prev.memories];
      const coreChars = memories.filter((m) => !isKnowledge(m) && m.core).reduce((n, m) => n + m.content.length, 0);
      return { ...prev, memories, coreChars };
    });
  }, []);

  const act = async (f: () => Promise<unknown>, deleting = false) => {
    setError(null);
    try { await f(); void load(); } catch (e) {
      setError(deleting && e instanceof APIError && e.status === 409 && e.code === "memory_changed"
        ? t("记忆已变化，本次未删除。请刷新列表，核对最新内容后重新确认删除。") : errorText(e));
    }
  };

  const search = async () => {
    invalidateSearch();
    if (!query.trim()) return;
    const seq = searchSeq.current;
    try {
      const result = await api<NonNullable<typeof hits>>("POST", "/memory/search", { query: query.trim(), scope: "all", limit: 20 });
      if (seq === searchSeq.current) setHits(result);
    } catch (e) { if (seq === searchSeq.current) setError(errorText(e)); }
  };

  const personal = useMemo(() => state?.memories.filter((m) => !isKnowledge(m)) ?? [], [state]);
  const knowledge = useMemo(() => state?.memories.filter(isKnowledge) ?? [], [state]);
  const grouped = useMemo(() => ({ core: personal.filter((m) => m.core), rest: personal.filter((m) => !m.core) }), [personal]);
  const filterKey = query.trim().toLowerCase();
  const matchesFilter = useCallback((m: MemoryItem) => {
    if (!filterKey) return true;
    const text = `${m.content} ${m.category ?? ""} ${catLabel(m.category) ?? ""} ${m.source?.path ?? ""} ${m.source?.anchor ?? ""}`.toLowerCase();
    return text.includes(filterKey);
  }, [filterKey]);
  const filteredCore = useMemo(() => grouped.core.filter(matchesFilter), [grouped.core, matchesFilter]);
  const filteredRest = useMemo(() => grouped.rest.filter(matchesFilter), [grouped.rest, matchesFilter]);
  const filteredKnowledge = useMemo(() => knowledge.filter(matchesFilter), [knowledge, matchesFilter]);
  const full = grouped.core.length >= 20;
  const indexed = state?.indexed && state.indexed !== "—" ? state.indexed : null;
  const last = state?.lastConsolidation ? formatTime(state.lastConsolidation) : null;
  const indexSummary = indexed && last ? t("已索引 {n}，上次整理 {time}。", { n: indexed, time: last })
    : indexed ? t("已索引 {n}。", { n: indexed }) : last ? t("上次整理 {time}。", { time: last }) : null;
  const migration = state?.migration;
  const showMigration = !!migration && ((migration.state === "none" && personal.length > 0 && !migrationDismissed) || migration.state === "running");

  return (
    <>
      <TopBar menu={menu} title="" capsule={t("记忆")} />
      <div className="page">
        <div className="page-inner memory-page">
          <h1 className="page-title">{t("记忆")}</h1>
          <p className="page-sub">
            {t("助理会在每次对话中参考核心资料，按需查找其他记忆和工作知识。")}
            {indexSummary && <span className="memory-index">{indexSummary}</span>}
          </p>
          {error && <p className="error-text" role="alert">{error} <button className="btn sm" onClick={() => { setError(null); void load(); }}>{t("刷新列表")}</button></p>}
          {state?.status && <p className="hint">{state.status}</p>}
          {state?.lastError && <p className="error-text">{state.lastError}</p>}

          {showMigration && migration && (
            <div className="memory-banner">
              {migration.state === "running" ? <>
                <RefreshCw size={15} className="spin" />
                <div className="grow">{t("正在整理旧记忆（{done}/{total}）。关于人、组织、项目的事实会变成页面修改建议，出现在下面的待确认列表里。", { done: migration.done, total: migration.total })}</div>
              </> : <>
                <Sparkles size={15} />
                <div className="grow">{t("关于人、组织、项目的事实现在写进知识库页面。可以把旧记忆整理一遍：关于你的留在记忆里，工作上的事实生成页面修改建议，确认后才写进页面。")}</div>
                <button className="btn ghost sm" onClick={() => { localStorage.setItem(MIGRATION_DISMISS_KEY, "1"); setMigrationDismissed(true); }}>{t("以后再说")}</button>
                <button className="btn sm" onClick={() => act(() => api("POST", "/memory/migrate"))}>{t("整理旧记忆")}</button>
              </>}
            </div>
          )}

          <div className="memory-search">
            <div style={{ position: "relative", flex: 1 }}>
              <Search size={15} style={{ position: "absolute", left: 11, top: 11, color: "var(--ink-3)" }} />
              <input className="input" style={{ paddingLeft: 32 }} placeholder={t("搜索记忆和资料索引")} value={query}
                onChange={(e) => { setQuery(e.target.value); invalidateSearch(); }}
                onKeyDown={(e) => e.key === "Enter" && search()} />
            </div>
            <button className="btn primary" onClick={() => { setTab("personal"); setEditing({ category: "其他", core: false, content: "" }); }}><Plus size={15} />{t("添加")}</button>
          </div>

          {hits && (
            <div className="section">
              <div className="section-head"><h2>{t("搜索结果")}</h2><button className="btn ghost sm" onClick={() => { invalidateSearch(); setQuery(""); }}>{t("清除")}</button></div>
              {hits.degraded && <p className="hint">{hits.degraded}</p>}
              <div className="list">
                {hits.hits.length === 0 && <div className="empty">{t("没有找到")}</div>}
                {hits.hits.map((h) => (
                  <div className="row" key={h.id}>
                    <div className="row-main">
                      <div className="row-title">{h.memory?.content ?? h.chunk?.content.slice(0, 220)}</div>
                      <div className="row-meta">
                        <span className="chip">{h.kind === "memory"
                          ? (h.memory && isKnowledge(h.memory) && h.memory.source ? linkText(h.memory.source.path, h.memory.source.anchor) : catLabel(h.memory?.category))
                          : h.chunk?.title}</span>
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
                {state!.pending.map((p) => p.kind === "page" && p.page
                  ? <PendingPageRow key={p.id} p={p} page={p.page} onChanged={load} />
                  : <PendingMemoryRow key={p.id} p={p} onChanged={load} />)}
              </div>
            </div>
          )}

          <div className="tabs memory-tabs" role="tablist" aria-label={t("记忆")}>
            <button role="tab" aria-selected={tab === "personal"} className={tab === "personal" ? "on" : ""} onClick={() => setTab("personal")}>{t("关于你")}{state && <span>{personal.length}</span>}</button>
            <button role="tab" aria-selected={tab === "knowledge"} className={tab === "knowledge" ? "on" : ""} onClick={() => setTab("knowledge")}>{t("工作知识")}{state && <span>{knowledge.length}</span>}</button>
            <button role="tab" aria-selected={tab === "speech"} className={tab === "speech" ? "on" : ""} onClick={() => setTab("speech")}>{t("语音词库")}</button>
            <button role="tab" aria-selected={tab === "log"} className={tab === "log" ? "on" : ""} onClick={() => setTab("log")}>{t("修改记录")}</button>
          </div>

          {tab === "personal" && state && (
            <>
              {full && <p className="hint">{t("核心资料已满 20 条，请先取消一条核心资料。")}</p>}
              {(state.coreChars ?? 0) > CORE_CHARS_LIMIT && (
                <p className="hint" style={{ color: "var(--danger)" }}>{t("核心资料共 {n} 字，每次对话都会带上。建议精简到 {max} 字以内：合并相近的条目，或取消不常用的核心资料。", { n: state.coreChars!, max: CORE_CHARS_LIMIT })}</p>
              )}
              {([["core", t("核心资料"), filteredCore], ["rest", t("其他记忆"), filteredRest]] as const).map(([key, label, list]) => (
                <div className="section" key={key}>
                  <div className="section-head memory-section">
                    {key === "core" ? <Star size={16} aria-hidden="true" /> : <Layers size={16} aria-hidden="true" />}
                    <h2>{label}</h2>
                  </div>
                  <div className="list">
                    {list.length === 0 && <div className="empty">{filterKey ? t("没有找到") : key === "core" ? t("把最重要的几条设为核心资料，每次对话都会带上") : t("还没有记忆")}</div>}
                    {list.map((m) => (
                      <div className="row" key={m.id}>
                        <div className="row-main">
                          <div className="row-title">{m.content}</div>
                          <div className="row-meta">
                            <span className="chip">{catLabel(m.category)}</span>
                            {m.expires != null && <span className={m.expires < Date.now() ? "chip danger" : "chip accent"}>{t("到期 {date}", { date: formatDate(m.expires) })}</span>}
                            <span>{formatTime(m.updated)}</span>
                          </div>
                        </div>
                        <div className="row-actions">
                          <button className="icon-btn" disabled={full && !m.core} title={m.core ? t("取消核心资料") : full ? t("核心资料已满 20 条，请先取消一条核心资料。") : t("设为核心资料")} aria-label={m.core ? t("取消核心资料") : t("设为核心资料")} style={m.core ? { color: "var(--accent)" } : undefined}
                            onClick={() => act(async () => {
                              const updated = await api<MemoryItem>("PATCH", `/memory/${m.id}`, { core: !m.core, base: { core: m.core } });
                              mergeMemory(updated);
                            })}><Star size={15} fill={m.core ? "currentColor" : "none"} /></button>
                          <button className="icon-btn" title={t("编辑")} aria-label={t("编辑")} onClick={() => setEditing(m)}><Pencil size={15} /></button>
                          <button className="icon-btn" title={t("删除")} aria-label={t("删除")} onClick={async () => {
                            if (await confirm.ask(t("删除这条记忆？"), { body: m.content, confirm: t("删除"), danger: true })) act(async () => {
                              await api("DELETE", `/memory/${m.id}?updated=${m.updated ?? 0}`);
                              setState((prev) => prev ? { ...prev, memories: prev.memories.filter((x) => x.id !== m.id) } : prev);
                            }, true);
                          }}><Trash2 size={15} /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              <div className="section" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button className="btn sm" onClick={() => act(() => api("POST", "/memory/consolidate"))}><RefreshCw size={14} />{t("立即整理")}</button>
                {migration?.state === "done" && personal.length > 0 && (
                  <button className="btn sm" onClick={() => act(() => api("POST", "/memory/migrate", { force: true }))}><Sparkles size={14} />{t("整理旧记忆")}</button>
                )}
                {migration?.state === "none" && migrationDismissed && personal.length > 0 && (
                  <button className="btn sm" onClick={() => act(() => api("POST", "/memory/migrate"))}><Sparkles size={14} />{t("整理旧记忆")}</button>
                )}
                <button className="btn sm danger" onClick={async () => {
                  if (await confirm.ask(t("清空全部记忆？"), { body: t("所有记忆（包括工作知识）、修改记录和待确认条目都会被删除，无法恢复。"), confirm: t("清空"), danger: true })) act(() => api("POST", "/memory/wipe", { memories: true, knowledge: false }));
                }}>{t("清空记忆")}</button>
              </div>
            </>
          )}

          {tab === "knowledge" && state && (
            <KnowledgeTab items={filteredKnowledge} filtered={!!filterKey} stats={state.knowledge} onRebuild={async () => {
              if (await confirm.ask(t("重建工作知识？"), { body: t("清空现有的工作知识，从知识库里人、组织、项目的页面重新提炼一遍。页面本身不会改动。"), confirm: t("重建") }))
                act(() => api("POST", "/memory/knowledge/rebuild"));
            }} />
          )}

          {tab === "speech" && state && <SpeechVocabulary
            words={state.vocabulary}
            excluded={state.excludedVocabulary ?? []}
            fixes={state.speechFixes ?? []}
            onUpdatedFixes={(speechFixes) => setState((prev) => prev ? { ...prev, speechFixes } : prev)}
            onChanged={load}
          />}

          {tab === "log" && <MemoryLog version={version} onUndo={load} />}
        </div>
      </div>
      {editing && <MemoryEditor key={editing.id ?? "new"} full={full} open={setEditing} item={editing} onClose={() => setEditing(null)} onSaved={(saved) => { setEditing(null); mergeMemory(saved); void load(); }} />}
      {confirm.node}
    </>
  );
}

// MARK: - 工作知识（只读，按来源页面分组）

function KnowledgeTab({ items, filtered = false, stats, onRebuild }: { items: MemoryItem[]; filtered?: boolean; stats?: KnowledgeStats; onRebuild: () => void }) {
  const openNote = useOpenNote();
  const groups = useMemo(() => {
    const map = new Map<string, { noteId: string; path: string; category: string; items: MemoryItem[] }>();
    for (const m of items) {
      const key = m.source?.noteId ?? "";
      let g = map.get(key);
      if (!g) map.set(key, g = { noteId: key, path: m.source?.path ?? "", category: m.category, items: [] });
      g.items.push(m);
    }
    for (const g of map.values()) {
      // 同一节的放在一起（按第一次出现的顺序）
      const order = new Map<string, number>();
      g.items.forEach((m) => { const a = m.source?.anchor ?? ""; if (!order.has(a)) order.set(a, order.size); });
      g.items.sort((a, b) => order.get(a.source?.anchor ?? "")! - order.get(b.source?.anchor ?? "")!);
    }
    return [...map.values()].sort((a, b) => pageName(a.path).localeCompare(pageName(b.path), locale));
  }, [items]);

  return (
    <>
      <div className="section" style={{ marginTop: 0 }}>
        <p className="hint" style={{ marginTop: 0 }}>{t("从知识库里人、组织、项目的页面提炼的常用事实，助理对话时按需带上。这里只读：要修改就打开来源页面去改，页面改了以后这里会自动更新。")}</p>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          {stats && <span className="hint grow">
            {t("{n} / {max} 条", { n: stats.items, max: stats.max })}
            {stats.stale > 0 && <> · {t("{n} 条更新中", { n: stats.stale })}</>}
            {stats.queued > 0 && <> · {t("{n} 个页面等待提炼", { n: stats.queued })}</>}
          </span>}
          <button className="btn sm" disabled={stats ? !stats.available : false} title={stats && !stats.available ? t("服务器现在访问不了知识库") : undefined} onClick={onRebuild}>
            <RefreshCw size={14} />{t("重建")}
          </button>
        </div>
      </div>
      {groups.length === 0 && <div className="list"><div className="empty">{filtered ? t("没有找到") : t("还没有工作知识。在知识库里写人、组织、项目的页面，或者在对话里确认页面修改建议，这里就会出现提炼出的事实。")}</div></div>}
      {groups.map((g) => (
        <div className="section" key={g.noteId || "_"}>
          <div className="section-head">
            <h2>
              {g.noteId
                ? <a href={`/notes/${g.noteId}`} onClick={(e) => { e.preventDefault(); openNote(g.noteId); }} title={g.path}>{pageName(g.path)}</a>
                : t("没有来源")}
            </h2>
            {g.category && <span className="chip">{g.category}</span>}
          </div>
          <div className="list">
            {g.items.map((m) => (
              <div className="row" key={m.id} style={m.stale ? { opacity: 0.7 } : undefined}>
                <div className="row-main">
                  <div className="row-title">{m.content}</div>
                  <div className="row-meta">
                    {m.source && <a href={`/notes/${m.source.noteId}`} title={t("打开来源")} onClick={(e) => { e.preventDefault(); openNote(m.source!.noteId, m.source!.anchor); }}>
                      [[{linkText(m.source.path, m.source.anchor)}]]{m.source.rev ? ` · v${m.source.rev}` : ""}
                    </a>}
                    {m.stale && <span className="chip accent">{t("更新中")}</span>}
                    {(m.hits ?? 0) > 0 && <span>{t("用过 {n} 次", { n: m.hits! })}{m.lastUsed ? ` · ${t("最近 {time}", { time: formatTime(m.lastUsed) })}` : ""}</span>}
                  </div>
                </div>
                {m.source && <div className="row-actions">
                  <button className="icon-btn" title={t("到来源页面修改")} aria-label={t("到来源页面修改")} onClick={() => openNote(m.source!.noteId, m.source!.anchor)}><Pencil size={15} /></button>
                </div>}
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

// MARK: - 待确认

function PendingMemoryRow({ p, onChanged }: { p: PendingOp; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const run = async (action: "approve" | "reject") => {
    setError(null);
    try { await api("POST", `/memory/pending/${p.id}/${action}`); } catch (e) { setError(errorText(e)); }
    onChanged();
  };
  return (
    <div className="row">
      <div className="row-main">
        <div className="row-title" style={{ whiteSpace: "pre-wrap" }}>{p.detail ?? p.op.op}</div>
        <div className="row-meta">
          {p.op.category && <span className="chip">{catLabel(p.op.category)}</span>}
          {p.op.expires != null && <span className="chip accent">{t("到期 {date}", { date: formatDate(p.op.expires) })}</span>}
          <span>{formatTime(p.ts)}</span>
        </div>
        {error && <p className="error-text" style={{ margin: "6px 0 0" }}>{error}</p>}
      </div>
      <div className="row-actions" style={{ opacity: 1 }}>
        <button className="icon-btn" title={t("丢弃")} aria-label={t("丢弃")} onClick={() => run("reject")}><X size={16} /></button>
        <button className="icon-btn" title={t("保存")} aria-label={t("保存")} style={{ color: "var(--accent)" }} onClick={() => run("approve")}><Check size={16} /></button>
      </div>
    </div>
  );
}

function PendingPageRow({ p, page, onChanged }: { p: PendingOp; page: PageSuggestion; onChanged: () => void }) {
  const openNote = useOpenNote();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ text: string; anchor: string; action: "append" | "replace" } | null>(null);
  const pv = p.preview;
  const diff = useMemo(() => pv ? compactDiff(lineDiff(pv.before, pv.after), 3) : [], [pv]);
  const target = linkText(pv?.path ?? page.page, pv?.anchor ?? page.anchor);

  const run = async (f: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await f(); } catch (e) { setError(errorText(e)); }
    setBusy(false);
    onChanged();
  };
  const saveDraft = () => run(async () => {
    await api("PATCH", `/memory/pending/${p.id}`, draft);
    setDraft(null);
  });

  return (
    <div className="row" style={{ display: "block" }}>
      <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
        <FileText size={17} strokeWidth={1.6} style={{ marginTop: 3, color: "var(--ink-3)", flexShrink: 0 }} />
        <div className="row-main">
          <div className="row-title">
            {page.action === "replace" ? t("改写页面") : t("写进页面")}{" "}
            {(p.noteId ?? pv?.noteId)
              ? <a href={`/notes/${p.noteId ?? pv!.noteId}`} title={t("在页面上查看")} onClick={(e) => { e.preventDefault(); openNote((p.noteId ?? pv!.noteId)!, pv?.anchorMissing ? "" : (pv?.anchor ?? page.anchor)); }}>[[{target}]]</a>
              : <span>[[{target}]]</span>}
          </div>
          <div className="row-meta">
            {pv?.newPage && <span className="chip accent">{page.newPage?.type ? t("新建{type}页面", { type: page.newPage.type }) : t("新建页面")}</span>}
            {pv?.anchorMissing && <span className="chip">{t("小节已不在")}</span>}
            {page.from && <span>{t("来自对话「{title}」", { title: page.from })}</span>}
            {!page.from && page.sourceIds?.length ? <span>{t("来自 {n} 条旧记忆", { n: page.sourceIds.length })}</span> : null}
            <span>{formatTime(p.ts)}</span>
          </div>
          {page.reason && <div className="hint" style={{ marginTop: 4 }}>{page.reason}</div>}
        </div>
        {!draft && <div className="row-actions" style={{ opacity: 1 }}>
          <button className="icon-btn" title={t("修改这条建议")} aria-label={t("修改这条建议")} disabled={busy} onClick={() => setDraft({ text: page.text, anchor: page.anchor, action: page.action })}><Pencil size={15} /></button>
          <button className="icon-btn" title={t("丢弃")} aria-label={t("丢弃")} disabled={busy} onClick={() => run(() => api("POST", `/memory/pending/${p.id}/reject`))}><X size={16} /></button>
          <button className="icon-btn" title={t("写进页面")} aria-label={t("写进页面")} disabled={busy || !!pv?.error} style={{ color: "var(--accent)" }}
            onClick={() => run(() => api("POST", `/memory/pending/${p.id}/approve`))}><Check size={16} /></button>
        </div>}
      </div>

      <div style={{ marginTop: 10 }}>
        {draft ? <>
          <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 10 }}>
            <label className="field"><span>{t("小节")}</span>
              <input className="input" value={draft.anchor} placeholder={t("留空 = 页面末尾")} onChange={(e) => setDraft({ ...draft, anchor: e.target.value })} />
            </label>
            <label className="field"><span>{t("方式")}</span>
              <select className="select" value={draft.action} onChange={(e) => setDraft({ ...draft, action: e.target.value as "append" | "replace" })}>
                <option value="append">{t("追加到这一节末尾")}</option>
                <option value="replace">{t("替换这一节的正文")}</option>
              </select>
            </label>
          </div>
          <label className="field"><span>{t("写进页面的文字")}</span>
            <textarea className="textarea mono" autoFocus value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
          </label>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button className="btn ghost sm" onClick={() => setDraft(null)}>{t("取消")}</button>
            <button className="btn primary sm" disabled={busy || !draft.text.trim()} onClick={saveDraft}>{t("更新预览")}</button>
          </div>
        </> : pv && !pv.error && (
          <div className="ai-diff">
            {diff.map((d, i) => d.kind === "skip"
              ? <div key={i} className="ai-diff-skip">⋯ {t("{n} 行没变", { n: d.count })}</div>
              : <div key={i} className={`ai-diff-line ${d.kind}`}><span>{d.kind === "add" ? "+" : d.kind === "del" ? "−" : " "}</span>{d.text || " "}</div>)}
          </div>
        )}
        {pv?.error && <p className="error-text" style={{ margin: "6px 0 0" }}>{pv.error}</p>}
        {error && <p className="error-text" style={{ margin: "6px 0 0" }}>{error}</p>}
      </div>
    </div>
  );
}

// MARK: - 编辑个人记忆

function MemoryEditor({ item, onClose, onSaved, full, open }: { full: boolean; open: (m: MemoryItem) => void; item: Partial<MemoryItem>; onClose: () => void; onSaved: (saved: MemoryItem) => void }) {
  const [baseline, setBaseline] = useState<Partial<MemoryItem>>(item);
  const [content, setContent] = useState(baseline.content ?? "");
  const [category, setCategory] = useState(baseline.category ?? "其他");
  const [core, setCore] = useState(!!baseline.core);
  const [expires, setExpires] = useState(baseline.expires != null ? dateInput(baseline.expires) : "");
  const [error, setError] = useState<string | null>(null);
  const [latest, setLatest] = useState<MemoryItem | null>(null);
  const showExpires = category === RECENT || baseline.expires != null;
  const [busy, setBusy] = useState(false);
  const [duplicate, setDuplicate] = useState<string>();
  const discard = useConfirm();
  const clearFailure = () => { setError(null); setDuplicate(undefined); };
  const exp = showExpires && expires ? expires : null;
  const patch = {
    ...(content !== (baseline.content ?? "") && { content }),
    ...(category !== (baseline.category ?? "其他") && { category }),
    ...(core !== !!baseline.core && { core }),
    ...(exp !== (baseline.expires != null ? dateInput(baseline.expires) : null) && { expires: exp }),
  };
  const close = useDraftClose(Object.keys(patch).length > 0, busy, onClose);
  const blocked = full && !baseline.core;
  const loadLatest = (fresh: MemoryItem) => {
    setBaseline(fresh);
    setContent(fresh.content);
    setCategory(fresh.category);
    setCore(!!fresh.core);
    setExpires(fresh.expires != null ? dateInput(fresh.expires) : "");
    setLatest(null);
    setError(null);
  };
  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setDuplicate(undefined);
    setLatest(null);
    try {
      let saved: MemoryItem;
      if (baseline.id) {
        const base = Object.fromEntries(Object.keys(patch).map(k => [k, baseline[k as keyof MemoryItem]]));
        saved = await api<MemoryItem>("PATCH", `/memory/${baseline.id}`, { ...patch, base });
      } else saved = await api<MemoryItem>("POST", "/memory", { content, category, core, expires: exp });
      onSaved(saved);
    } catch (e) {
      if (e instanceof APIError && e.code === "memory_duplicate") setDuplicate(e.existingId);
      if (baseline.id && e instanceof APIError && e.code === "memory_changed") {
        try { setLatest(await api<MemoryItem>("GET", `/memory/${baseline.id}`)); } catch { /* 保持错误提示 */ }
      }
      setError(e instanceof APIError && e.code === "memory_duplicate" ? t("已有相同记忆，请编辑原条目。")
        : e instanceof APIError && e.code === "memory_changed" ? t("记忆已更新，请核对最新内容后再保存。")
        : e instanceof APIError && e.code === "core_full" ? t("核心资料已满 20 条，请先取消一条核心资料。")
        : errorText(e));
      setBusy(false);
    }
  };
  const openDuplicate = async () => {
    if (!duplicate || busy || !await discard.ask(t("放弃未保存的修改？"), { confirm: t("放弃"), danger: true })) return;
    setBusy(true);
    try { open(await api<MemoryItem>("GET", `/memory/${duplicate}`)); }
    catch (e) { setError(errorText(e)); setBusy(false); }
  };
  return (
    <Modal title={baseline.id ? t("编辑记忆") : t("添加记忆")} onClose={close} actions={<>
      <button className="btn ghost" disabled={busy} onClick={close}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || !content.trim() || (blocked && core)} onClick={save}>{busy ? t("正在保存…") : t("保存")}</button>
    </>}>
      <label className="field"><span>{t("内容")}</span><textarea className="textarea" autoFocus disabled={busy} value={content} onChange={(e) => { clearFailure(); setContent(e.target.value); }} /></label>
      <label className="field"><span>{t("类别")}</span>
        <select className="select" disabled={busy} value={category} onChange={(e) => { clearFailure(); setCategory(e.target.value); }}>
          {(CATEGORIES.includes(category) ? CATEGORIES : [...CATEGORIES, category]).map((c) => <option key={c} value={c}>{catLabel(c)}</option>)}
        </select>
      </label>
      {showExpires && (
        <label className="field"><span>{t("到期日期（那一天结束后自动删除；留空 = 不过期）")}</span>
          <input className="input" type="date" disabled={busy} value={expires} onChange={(e) => { clearFailure(); setExpires(e.target.value); }} />
        </label>
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}><Toggle label={t("核心资料")} disabled={busy || (blocked && !core)} checked={core} onChange={v => { clearFailure(); setCore(v); }} /><span>{t("核心资料（每次对话都带上，最多 20 条）")}</span></div>
      {blocked && <p className="hint">{t("核心资料已满 20 条，请先取消一条核心资料。")}</p>}
      {error && <p role="alert" className="error-text">{error}</p>}
      {latest && (
        <div className="hint" style={{ marginTop: 8, padding: 10, borderRadius: "var(--r-md)", border: "1px solid var(--hairline)", background: "var(--panel)" }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("服务器上的最新版本")}</div>
          <div style={{ whiteSpace: "pre-wrap" }}>{latest.content}</div>
          <div style={{ marginTop: 4 }}>{t("类别")}：{catLabel(latest.category)}{latest.core ? ` · ${t("核心资料")}` : ""}{latest.expires != null ? ` · ${dateInput(latest.expires)}` : ""}</div>
          <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn sm" onClick={() => { setBaseline(latest); setLatest(null); setError(null); }}>{t("保留我的修改并基于最新版保存")}</button>
            <button type="button" className="btn ghost sm" onClick={() => loadLatest(latest)}>{t("载入最新版内容")}</button>
          </div>
        </div>
      )}
      {discard.node}
      {duplicate && <button className="btn" disabled={busy} onClick={openDuplicate}>{t("编辑原条目")}</button>}
    </Modal>
  );
}

// MARK: - 修改记录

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
  const label = { add: t("新增"), update: t("修改"), delete: t("已删除") } as Record<string, string>;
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
                    <span className="chip" style={{ marginRight: 6 }}>{label[l.action] ?? l.action}</span>{" "}
                    {(l.after ?? l.before)?.content}
                  </div>
                ))}
                <div className="row-meta">{formatTime(b.items[0].ts)} · {t(b.items[0].note)}</div>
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

// MARK: - 资料索引（设置 → 记忆 → 高级）

/// 聊天里发过的文件和对话片段；从记忆页挪到了设置里
export function SearchIndexPanel() {
  const version = useStore((s) => s.memoryVersion);
  const [state, setState] = useState<Pick<MemoryState, "documents" | "conversationChunks"> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const load = useCallback(() => {
    const id = ++request.current;
    api<MemoryState>("GET", "/memory").then(data => {
      if (id === request.current) setState(data);
    }).catch(e => { if (id === request.current) setError(errorText(e)); });
  }, []);
  useEffect(load, [load, version]);
  const remove = async (id: string) => {
    try { await api("DELETE", `/memory/documents/${encodeURIComponent(id)}`); load(); } catch (e) { setError(errorText(e)); }
  };
  return (
    <div style={{ margin: "4px 0 14px" }}>
      <div style={{ fontSize: 14 }}>{t("资料索引")}</div>
      <p className="hint" style={{ margin: "2px 0 8px" }}>{state
        ? t("聊天里发过的文件会自动加入资料索引；对话本身也会切成片段（{n} 段），之后可以被检索到。", { n: state.conversationChunks })
        : "…"}</p>
      {error && <p className="error-text">{error}</p>}
      {state && <div className="list">
        {state.documents.length === 0 && <div className="empty">{t("还没有文档")}</div>}
        {state.documents.map((d) => (
          <div className="row" key={d.id}>
            <FileText size={17} strokeWidth={1.6} style={{ marginTop: 3, color: "var(--ink-3)" }} />
            <div className="row-main"><div className="row-title">{d.title}</div><div className="row-meta">{t("{n} 段", { n: d.chunks })} · {formatTime(d.created)}</div></div>
            <div className="row-actions">
              <button className="icon-btn" title={t("从资料索引删除")} aria-label={t("从资料索引删除")} onClick={() => void remove(d.id)}><Trash2 size={15} /></button>
            </div>
          </div>
        ))}
      </div>}
    </div>
  );
}
