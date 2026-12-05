// 快速切换（⌘O：按名字、路径、别名模糊查找笔记，Enter 打开，Shift+Enter 用输入的名字新建）
// 和命令面板（⌘P：笔记相关的操作）。
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FilePlus, FileText, Search } from "lucide-react";
import { baseName, type NoteMeta } from "../../lib/notes";

const RECENT_KEY = "ardelva.notes.recent";

/// 最近打开的笔记 id（最新的在前）
export function recentNotes(): string[] {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as string[]; } catch { return []; }
}

export function touchRecent(id: string) {
  const list = [id, ...recentNotes().filter((x) => x !== id)].slice(0, 50);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list));
}

/// 模糊匹配打分：连续命中、命中开头、命中词首分高；没命中返回 -1。空格分开的每个词都要命中
export function fuzzyScore(query: string, text: string): number {
  const t = text.toLowerCase();
  let total = 0;
  for (const term of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = t.indexOf(term);
    if (at >= 0) { total += 100 - Math.min(at, 50) + (at === 0 ? 50 : 0) + term.length * 4; continue; }
    // 不连续：按顺序逐字命中
    let i = 0, score = 0, last = -2;
    for (const ch of term) {
      const j = t.indexOf(ch, i);
      if (j < 0) return -1;
      score += j === last + 1 ? 6 : 1;
      if (j === 0 || /[\s/_\-（(]/.test(t[j - 1])) score += 4;
      last = j; i = j + 1;
    }
    total += score;
  }
  return total;
}

export interface Command { id: string; label: string; hint?: string; icon?: ReactNode; run: () => void }

interface Item { key: string; title: string; sub?: string; icon: ReactNode; run: (shift: boolean) => void }

function PaletteShell({ placeholder, items, onClose, footer, onQuery }: {
  placeholder: string; items: (q: string) => Item[]; onClose: () => void; footer?: ReactNode; onQuery?: (q: string) => void;
}) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const list = useMemo(() => items(q), [items, q]);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { setSel(0); onQuery?.(q); }, [q, onQuery]);
  useEffect(() => { box.current?.querySelector(".active")?.scrollIntoView({ block: "nearest" }); }, [sel]);
  const key = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) { e.preventDefault(); setSel((s) => Math.min(s + 1, list.length - 1)); }
    else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); const it = list[sel]; if (it) { onClose(); it.run(e.shiftKey); } }
    else if (e.key === "Escape") { e.preventDefault(); onClose(); }
  };
  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()} role="dialog">
        <div className="palette-input"><Search size={16} /><input autoFocus placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={key} /></div>
        <div className="palette-list" ref={box}>
          {list.length === 0 && <div className="palette-empty">没有匹配的结果</div>}
          {list.map((it, i) => (
            <button key={it.key} className={i === sel ? "active" : ""} onMouseEnter={() => setSel(i)} onClick={(e) => { onClose(); it.run(e.shiftKey); }}>
              {it.icon}<span className="t">{it.title}</span>{it.sub && <small>{it.sub}</small>}
            </button>
          ))}
        </div>
        {footer && <div className="palette-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function QuickSwitcher({ notes, onOpen, onCreate, onClose }: {
  notes: NoteMeta[]; onOpen: (n: NoteMeta) => void; onCreate: (name: string) => void; onClose: () => void;
}) {
  const items = useMemo(() => {
    const recent = recentNotes();
    const rank = new Map(recent.map((id, i) => [id, i]));
    const files = notes.filter((n) => n.kind !== "dir");
    return (q: string): Item[] => {
      const query = q.trim();
      let list: { n: NoteMeta; score: number; alias?: string }[];
      if (!query) {
        list = files.map((n) => ({ n, score: rank.has(n.id) ? 1000 - rank.get(n.id)! : n.mtime / 1e13 }));
      } else {
        list = [];
        for (const n of files) {
          const name = n.kind === "md" ? baseName(n.path) : n.path.split("/").pop()!;
          let best = fuzzyScore(query, name) * 2;
          let alias: string | undefined;
          for (const a of n.aliases ?? []) { const s = fuzzyScore(query, a) * 2; if (s > best) { best = s; alias = a; } }
          best = Math.max(best, fuzzyScore(query, n.path), n.title !== name ? fuzzyScore(query, n.title) : -1);
          if (best < 0) continue;
          list.push({ n, score: best + (rank.has(n.id) ? 30 - Math.min(rank.get(n.id)!, 30) : 0) + (n.kind === "md" ? 5 : 0), alias });
        }
      }
      list.sort((a, b) => b.score - a.score);
      const out: Item[] = list.slice(0, 60).map(({ n, alias }) => ({
        key: n.id,
        title: alias ? `${alias}` : n.kind === "md" ? baseName(n.path) : n.path.split("/").pop()!,
        sub: alias ? `别名 · ${n.path}` : n.path.includes("/") ? n.path : undefined,
        icon: <FileText size={15} />,
        run: (shift) => (shift && query ? onCreate(query) : onOpen(n)),
      }));
      const exact = files.some((n) => n.kind === "md" && baseName(n.path).toLowerCase() === query.toLowerCase());
      if (query && !exact) out.push({ key: "__new", title: `新建「${query}」`, icon: <FilePlus size={15} />, run: () => onCreate(query) });
      return out;
    };
  }, [notes, onOpen, onCreate]);
  return <PaletteShell placeholder="查找或新建笔记…" items={items} onClose={onClose}
    footer={<><span><kbd>↑↓</kbd> 选择</span><span><kbd>Enter</kbd> 打开</span><span><kbd>Shift</kbd>+<kbd>Enter</kbd> 新建</span><span><kbd>Esc</kbd> 关闭</span></>} />;
}

export function CommandPalette({ commands, onClose }: { commands: Command[]; onClose: () => void }) {
  const items = useMemo(() => (q: string): Item[] => {
    const query = q.trim();
    const list = query ? commands.map((c) => ({ c, s: fuzzyScore(query, c.label) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s).map((x) => x.c) : commands;
    return list.map((c) => ({ key: c.id, title: c.label, sub: c.hint, icon: c.icon ?? <span className="palette-dot" />, run: () => c.run() }));
  }, [commands]);
  return <PaletteShell placeholder="输入命令…" items={items} onClose={onClose} />;
}
