// 属性面板：笔记开头的 YAML 属性显示成表单（文字、列表、数字、勾选、日期），改完写回 YAML。
// 编辑器里由 blocks.ts 的 PropertiesWidget 放在笔记开头；面板不支持的写法直接显示 YAML 原文。
import { t } from "../../lib/i18n";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlignLeft, Calendar, CalendarClock, CheckSquare, ChevronDown, ChevronRight, Code2, Hash, List, Plus, SlidersHorizontal, Trash2, X } from "lucide-react";
import { convertValue, type FrontmatterEntry, type Prop, type PropType, type PropValue } from "../../../src/notes/properties";
import { useNotes } from "../../lib/notes";
import { toast } from "../common";

const TYPES: { type: PropType; label: string; icon: ReactNode }[] = [
  { type: "text", label: t("文字"), icon: <AlignLeft size={13} /> },
  { type: "list", label: t("列表"), icon: <List size={13} /> },
  { type: "number", label: t("数字"), icon: <Hash size={13} /> },
  { type: "checkbox", label: t("勾选"), icon: <CheckSquare size={13} /> },
  { type: "date", label: t("日期"), icon: <Calendar size={13} /> },
  { type: "datetime", label: t("日期和时间"), icon: <CalendarClock size={13} /> },
];

// 默认收起成一行（和反向链接一样，点了才展开）；展开 / 收起记在本机，所有笔记一样。
// 改属性时编辑器会重建面板，所以不能放在组件状态里
const OPEN_KEY = "notes.propsOpen";
export const OPEN_EVENT = "ardelva-props-open";
const readOpen = () => { try { return localStorage.getItem(OPEN_KEY) === "1"; } catch { return false; } };

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:@[\w.-]+)?$/i;
const BOOL_LABELS: Record<string, () => string> = {
  all_day: () => t("全天"),
  allday: () => t("全天"),
  busy: () => t("忙碌"),
};

/// 收起时的一行摘要：属性值连起来（标签带 #）
const summary = (props: Prop[]) =>
  props.flatMap((p) => {
    if (["writing","openAssistant","scope","writingPrompt","suggestedSkill","outputFormat"].includes(p.key)
        && props.some(x=>x.key==="writing")) return [];
    const lowKey = p.key.toLowerCase();
    const v = p.value;
    if (lowKey === "uid" || (typeof v === "string" && UUID_LIKE.test(v.trim()))) return [];
    if (v === null || v === "" || (Array.isArray(v) && !v.length)) return [];
    if (Array.isArray(v)) return v.map((x) => (/^tags$/i.test(p.key) ? `#${x}` : String(x)));
    if (typeof v === "boolean") {
      if (!v) return [];
      const localized = BOOL_LABELS[lowKey];
      return [localized ? localized() : p.key];
    }
    return [String(v)];
  }).join(" · ");

export function PropertiesPanel({ props, entries, onChange, onChangeEntries, onRaw, tags, noteId }: {
  tags?: string[];
  noteId?: string;
  props: Prop[];
  entries?: FrontmatterEntry[];
  onChange: (props: Prop[]) => void;
  onChangeEntries?: (entries: FrontmatterEntry[]) => void;
  onRaw: () => void;
}) {
  const effectiveEntries: FrontmatterEntry[] = entries ?? props.map((prop) => ({ kind: "prop", prop }));
  const visibleProps = effectiveEntries.filter((e): e is { kind: "prop"; prop: Prop } => e.kind === "prop").map((e) => e.prop);
  const complexEntries = effectiveEntries.filter((e): e is { kind: "raw"; raw: string; key?: string; comment?: boolean } => e.kind === "raw" && !e.comment && e.raw.trim() !== "");
  const totalCount = visibleProps.length + complexEntries.length;

  const [open, setOpenState] = useState(() => totalCount === 0 || readOpen());
  const setOpen = (v: boolean) => { setOpenState(v); try { localStorage.setItem(OPEN_KEY, v ? "1" : "0"); } catch { /* 无痕模式 */ } };
  const [adding, setAdding] = useState(totalCount === 0);
  // ⌘P →「添加属性」：按 noteId 精确展开，避免分屏互相串扰
  useEffect(() => {
    const h = (ev: Event) => {
      const targetId = (ev as CustomEvent<{ noteId?: string }>).detail?.noteId;
      if (targetId && noteId && targetId !== noteId) return;
      setOpen(true);
      setAdding(true);
    };
    window.addEventListener(OPEN_EVENT, h);
    return () => window.removeEventListener(OPEN_EVENT, h);
  }, [noteId]);
  const notes = useNotes((s) => tags ? undefined : s.notes);
  const allTags = useMemo(() => [...new Set(Object.values(notes??{}).flatMap((n) => n.tags ?? []))].sort(), [notes]);
  const commitEntries = (nextEntries: FrontmatterEntry[]) => {
    if (onChangeEntries) onChangeEntries(nextEntries);
    else onChange(nextEntries.filter((e): e is { kind: "prop"; prop: Prop } => e.kind === "prop").map((e) => e.prop));
  };
  const setAt = (entryIdx: number, p: Prop | null) => {
    const next = [...effectiveEntries];
    if (p) next[entryIdx] = { kind: "prop", prop: p };
    else next.splice(entryIdx, 1);
    commitEntries(next);
  };
  const takenKey = (k: string, skipEntryIdx?: number) =>
    effectiveEntries.some((e, idx) => idx !== skipEntryIdx && ((e.kind === "prop" && e.prop.key === k) || (e.kind === "raw" && e.key === k)));

  if (!open) {
    return (
      <div className="props-collapsed" onMouseDown={(e) => e.stopPropagation()}>
        <button className="backlinks-toggle" onClick={() => setOpen(true)} aria-expanded={false} title={t("查看和修改属性")}>
          <SlidersHorizontal size={13} />{t("属性")} <span>{totalCount}</span><ChevronRight size={13} />
        </button>
        <span className="props-summary">{summary(visibleProps)}</span>
      </div>
    );
  }
  return (
    <div className="props" onMouseDown={(e) => e.stopPropagation()}>
      <div className="props-head">
        <button className="backlinks-toggle" onClick={() => setOpen(false)} aria-expanded title={t("收起属性")}>
          <SlidersHorizontal size={13} />{t("属性")} <span>{totalCount}</span><ChevronDown size={13} />
        </button>
        <button className="icon-btn sm" title={t("编辑 YAML 原文")} aria-label={t("编辑 YAML 原文")} onClick={onRaw}><Code2 size={13} /></button>
      </div>
      {effectiveEntries.map((entry, idx) => {
        if (entry.kind === "prop") {
          return (
            <PropRow
              key={`${entry.prop.key}-${idx}`}
              prop={entry.prop}
              tags={tags ?? allTags}
              onChange={(np) => setAt(idx, np)}
              taken={(k) => takenKey(k, idx)}
            />
          );
        }
        if (entry.comment || !entry.raw.trim()) return null;
        return (
          <div key={`raw-${entry.key ?? idx}-${idx}`} className="props-row props-row-raw">
            <span className="props-type" title={t("复杂 YAML 字段，点击右侧源码按钮编辑")}><Code2 size={13} /></span>
            <span className="props-key props-key-static">{entry.key ?? "YAML"}</span>
            <div className="props-value">
              <button type="button" className="props-raw-badge" onClick={onRaw} title={entry.raw}>
                {t("复杂 YAML（点击编辑源码）")}
              </button>
            </div>
          </div>
        );
      })}
      {adding ? (
        <NewProp onCancel={() => setAdding(false)} taken={(k) => takenKey(k)}
          onAdd={(key) => {
            setAdding(false);
            const type: PropType = /^(tags|aliases|cssclasses)$/i.test(key) ? "list" : /^(date|created|updated|start|due|日期)$/i.test(key) ? "date" : "text";
            commitEntries([...effectiveEntries, { kind: "prop", prop: { key, type, value: type === "list" ? [] : null } }]);
          }} />
      ) : (
        <button className="props-add" onClick={() => setAdding(true)}><Plus size={13} />{t("添加属性")}</button>
      )}
      <div className="hint" style={{ marginTop: 4 }}>
        {t("type 可设为「会议」（开启录音转写）、「手帐」、「日程」、「项目」、「人」等；正文中输入的 #标签 也会在「标签」页中汇总。")}
      </div>
    </div>
  );
}

function NewProp({ onAdd, onCancel, taken }: { onAdd: (key: string) => void; onCancel: () => void; taken: (k: string) => boolean }) {
  const [key, setKey] = useState("");
  const done = () => {
    const k = key.trim();
    if (!k) { onCancel(); return; }
    if (taken(k)) return;
    onAdd(k);
  };
  return (
    <div className="props-row">
      <span className="props-type"><AlignLeft size={13} /></span>
      <input className="props-key" autoFocus placeholder={t("属性名")} value={key} list="props-keys"
        onChange={(e) => setKey(e.target.value)} onBlur={done}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) done(); if (e.key === "Escape") onCancel(); }} />
      <datalist id="props-keys">{["type", "tags", "aliases", "date", "status", "author", "due", "rating"].map((k) => <option key={k} value={k} />)}</datalist>
      {taken(key.trim()) && <span className="props-warn">{t("已有这个属性")}</span>}
    </div>
  );
}

function PropRow({ prop, onChange, taken, tags }: { prop: Prop; onChange: (p: Prop | null) => void; taken: (k: string) => boolean; tags: string[] }) {
  const [menu, setMenu] = useState(false);
  const [key, setKey] = useState(prop.key);
  const ty = TYPES.find((x) => x.type === prop.type) ?? TYPES[0];
  const update = (value: PropValue, type = prop.type) => onChange({ key: prop.key, type, value });
  const commitKey = () => {
    const k = key.trim();
    if (!k || k === prop.key || taken(k)) { setKey(prop.key); return; }
    onChange({ key: k, type: prop.type, value: prop.value });
  };
  const changeType = (x: (typeof TYPES)[number]) => {
    setMenu(false);
    if (x.type === prop.type) return;
    const hasValue = prop.value !== null && prop.value !== "" && !(Array.isArray(prop.value) && prop.value.length === 0);
    const nextVal = convertValue(prop.value, x.type);
    if (hasValue && nextVal === null) {
      toast(t("当前值无法转换为{type}，已保留原值", { type: x.label }), undefined, { error: true });
      return;
    }
    update(nextVal, x.type);
  };
  return (
    <div className="props-row">
      <span className="props-type-wrap">
        <button className="props-type" title={t("类型：{type}（点击更改）", { type: ty.label })} onClick={() => setMenu(!menu)}>{ty.icon}</button>
        {menu && (
          <div className="pop-menu props-menu" onMouseLeave={() => setMenu(false)}>
            {TYPES.map((x) => (
              <button key={x.type} className={x.type === prop.type ? "active" : ""} onClick={() => changeType(x)}>{x.icon}{x.label}</button>
            ))}
            <button className="danger" onClick={() => { setMenu(false); onChange(null); }}><Trash2 size={13} />{t("删除属性")}</button>
          </div>
        )}
      </span>
      <input className="props-key" value={key} onChange={(e) => setKey(e.target.value)} onBlur={commitKey}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) (e.target as HTMLInputElement).blur(); }} />
      <div className="props-value">
        <ValueEditor prop={prop} update={update} tags={tags} />
      </div>
    </div>
  );
}

function ValueEditor({ prop, update, tags }: { prop: Prop; update: (v: PropValue) => void; tags: string[] }) {
  const v = prop.value;
  switch (prop.type) {
    case "checkbox":
      return <input type="checkbox" checked={v === true} onChange={(e) => update(e.target.checked)} />;
    case "list":
      return <ListEditor items={Array.isArray(v) ? v : []} onChange={update} suggest={/^tags$/i.test(prop.key) ? tags : []} />;
    case "date":
      return <input className="props-input" type="date" value={typeof v === "string" ? v : ""} onChange={(e) => update(e.target.value || null)} />;
    case "datetime":
      return <input className="props-input" type="datetime-local" value={typeof v === "string" ? v.slice(0, 16) : ""} onChange={(e) => update(e.target.value || null)} />;
    case "number":
      return <TextInput value={typeof v === "number" ? String(v) : ""} placeholder={t("数字")} numeric
        onCommit={(s) => { const trimmed = s.trim(); if (!trimmed) { update(null); return; } const n = Number(trimmed); if (Number.isFinite(n)) update(n); }} />;
    default:
      return <TextInput value={typeof v === "string" ? v : v === null ? "" : String(v)} placeholder={t("空")} onCommit={(s) => update(s === "" ? null : s)} />;
  }
}

/// 文字框：失去焦点或回车时才写回（不然每个字都会改一次文件）
function TextInput({ value, onCommit, placeholder, numeric }: { value: string; onCommit: (s: string) => void; placeholder?: string; numeric?: boolean }) {
  const [s, setS] = useState(value);
  const [warn, setWarn] = useState<string | null>(null);
  const last = useRef(value);
  if (last.current !== value) { last.current = value; setS(value); if (warn) setWarn(null); }
  const commit = () => {
    if (s === value) { setWarn(null); return; }
    if (numeric) {
      const trimmed = s.trim();
      if (trimmed && !Number.isFinite(Number(trimmed))) {
        setWarn(t("请输入有效数字"));
        return;
      }
    }
    setWarn(null);
    onCommit(s);
  };
  return (
    <>
      <input className="props-input" value={s} placeholder={placeholder} inputMode={numeric ? "decimal" : undefined}
        onChange={(e) => { setS(e.target.value); if (warn) setWarn(null); }} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) (e.target as HTMLInputElement).blur(); }} />
      {warn && <span className="props-warn" role="alert">{warn}</span>}
    </>
  );
}

function ListEditor({ items, onChange, suggest }: { items: string[]; onChange: (v: string[]) => void; suggest: string[] }) {
  const [s, setS] = useState("");
  const id = useMemo(() => `props-list-${Math.random().toString(36).slice(2)}`, []);
  const add = () => {
    const vals = s.split(/[,，]/).map((x) => x.trim().replace(/^#/, "")).filter((x) => x && !items.includes(x));
    setS("");
    if (vals.length) onChange([...items, ...vals]);
  };
  return (
    <div className="props-list">
      {items.map((x, i) => (
        <span key={`${x}-${i}`} className="props-chip">{x}<button aria-label={t("删除 {name}", { name: x })} onClick={() => onChange(items.filter((_, j) => j !== i))}><X size={11} /></button></span>
      ))}
      <input className="props-input" value={s} placeholder={items.length ? "" : t("添加…")} list={suggest.length ? id : undefined}
        onChange={(e) => setS(e.target.value)} onBlur={add}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === ",") && !e.nativeEvent.isComposing) { e.preventDefault(); add(); }
          if (e.key === "Backspace" && !s && items.length) onChange(items.slice(0, -1));
        }} />
      {suggest.length > 0 && <datalist id={id}>{suggest.filter((t) => !items.includes(t)).map((t) => <option key={t} value={t} />)}</datalist>}
    </div>
  );
}
