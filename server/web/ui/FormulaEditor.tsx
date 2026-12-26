import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Sparkles } from "lucide-react";
import { FORMULA_FUNCTIONS, parseFormula, type FormulaFuncDoc, type RefResolver } from "../../src/tables/formula";
import { formulaRefs } from "../../src/tables/formulaNames";
import { Tables, type Column, type TableMeta } from "../lib/tables";
import { lang, t } from "../lib/i18n";

type HighlightKind = "ref" | "fn" | "str" | "num" | "op" | "plain";

function highlightTokens(src: string): { text: string; kind: HighlightKind }[] {
  const out: { text: string; kind: HighlightKind }[] = [];
  let i = 0;
  const push = (text: string, kind: HighlightKind) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ text, kind });
  };
  while (i < src.length) {
    const ch = src[i];
    if (ch === "{") {
      const j = src.indexOf("}", i + 1);
      if (j > i) {
        push(src.slice(i, j + 1), "ref");
        i = j + 1;
        continue;
      }
      push(src.slice(i), "ref");
      break;
    }
    if (ch === '"' || ch === "'" || ch === "“" || ch === "”") {
      const close = ch === "“" ? "”" : ch;
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "\\" && j + 1 < src.length) { j += 2; continue; }
        if (src[j] === close || (close === "”" && src[j] === '"')) { j++; break; }
        j++;
      }
      push(src.slice(i, j), "str");
      i = j;
      continue;
    }
    const num = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      push(num[0], "num");
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) {
      const after = src.slice(i + id[0].length);
      const isFn = /^\s*[(\uFF08]/.test(after);
      const upper = id[0].toUpperCase();
      push(id[0], isFn || upper === "TRUE" || upper === "FALSE" ? "fn" : "plain");
      i += id[0].length;
      continue;
    }
    if ("+-*/^&=<>%!(),;（），".includes(ch)) {
      push(ch, "op");
      i++;
      continue;
    }
    push(ch, "plain");
    i++;
  }
  return out;
}

interface CompletionItem {
  kind: "col" | "fn";
  label: string;
  insert: string;
  sub: string;
  doc?: FormulaFuncDoc;
}

function activeFuncAtCursor(src: string, cursor: number): FormulaFuncDoc | null {
  let depth = 0;
  let inStr: string | null = null;
  let inRef = false;
  // Walk backwards from cursor to find enclosing open paren
  for (let i = cursor - 1; i >= 0; i--) {
    const ch = src[i];
    if (inStr) {
      if (ch === inStr && src[i - 1] !== "\\") inStr = null;
      continue;
    }
    if (inRef) {
      if (ch === "{") inRef = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === "}") { inRef = true; continue; }
    if (ch === ")" || ch === "）") { depth++; continue; }
    if (ch === "(" || ch === "（") {
      if (depth > 0) { depth--; continue; }
      const before = src.slice(0, i).trimEnd();
      const m = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(before);
      if (!m) return null;
      const upper = m[1].toUpperCase();
      const norm = upper === "AVG" ? "AVERAGE" : upper === "CONCATENATE" ? "CONCAT" : upper;
      return FORMULA_FUNCTIONS.find((f) => f.name === norm) ?? null;
    }
  }
  return null;
}

function completionContext(src: string, cursor: number): { mode: "col" | "fn"; start: number; query: string; hasClosingBrace?: boolean } | null {
  const before = src.slice(0, cursor);
  // Check if inside an unclosed `{...`
  const openBrace = before.lastIndexOf("{");
  const closeBrace = before.lastIndexOf("}");
  if (openBrace > closeBrace) {
    return {
      mode: "col",
      start: openBrace,
      query: before.slice(openBrace + 1).trim(),
      hasClosingBrace: src[cursor] === "}",
    };
  }
  // Check if inside string literal
  let quote: string | null = null;
  for (let i = 0; i < before.length; i++) {
    const ch = before[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    }
  }
  if (quote) return null;
  const fnMatch = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(before);
  if (fnMatch && fnMatch[1].length >= 1) {
    return {
      mode: "fn",
      start: cursor - fnMatch[1].length,
      query: fnMatch[1].toUpperCase(),
    };
  }
  return null;
}

const CAT_LABEL: Record<FormulaFuncDoc["cat"], () => string> = {
  logic: () => t("逻辑"),
  math: () => t("数学与统计"),
  array: () => t("列表与查找"),
  text: () => t("文本与正则"),
  date: () => t("日期与工作日"),
};

export function FormulaEditor({
  table,
  tables,
  editingCol,
  value,
  onChange,
  onValidityChange,
}: {
  table: TableMeta;
  tables: TableMeta[];
  editingCol?: Column | null;
  value: string;
  onChange: (next: string) => void;
  onValidityChange?: (valid: boolean) => void;
}) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const [cursor, setCursor] = useState(0);
  const [focused, setFocused] = useState(false);
  const [pickIdx, setPickIdx] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [catFilter, setCatFilter] = useState<FormulaFuncDoc["cat"] | "all">("all");
  const [fnSearch, setFnSearch] = useState("");
  const [preview, setPreview] = useState<{
    ok: boolean;
    error?: string;
    items: { rowId: string; title: string; value: string; error?: string }[];
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const byId = useMemo(() => new Map(tables.map((x) => [x.id, x])), [tables]);

  // Available column references (local + relation target sub-columns)
  const colOptions = useMemo<CompletionItem[]>(() => {
    const out: CompletionItem[] = [];
    for (const c of table.columns) {
      if (c.id === editingCol?.id) continue;
      out.push({
        kind: "col",
        label: `{${c.name}}`,
        insert: `{${c.name}}`,
        sub: c.type,
      });
      if (c.type === "relation" && c.target && "table" in c.target) {
        const targetTable = byId.get(c.target.table);
        if (targetTable) {
          for (const tc of targetTable.columns) {
            out.push({
              kind: "col",
              label: `{${c.name}.${tc.name}}`,
              insert: `{${c.name}.${tc.name}}`,
              sub: `${targetTable.name} · ${tc.type}`,
            });
          }
        }
      }
    }
    return out;
  }, [table.columns, editingCol?.id, byId]);

  // Local instant syntax & reference check
  const localCheck = useMemo<{ ok: boolean; error?: string }>(() => {
    const trimmed = value.trim();
    if (!trimmed) return { ok: false };
    const refs: RefResolver = {
      column: (name) => table.columns.find((c) => c.id === name || c.name === name) ?? null,
      targetColumn: (rel, name) => {
        if (!rel.target || !("table" in rel.target)) return null;
        const target = byId.get(rel.target.table);
        return target?.columns.find((c) => c.id === name || c.name === name) ?? null;
      },
    };
    try {
      const ast = parseFormula(trimmed, refs);
      if (editingCol) {
        // Quick direct self-ref detection
        const stack = [ast];
        while (stack.length) {
          const n = stack.pop()!;
          if (n.k === "col" && n.id === editingCol.id) {
            return { ok: false, error: t("公式不能引用自身") };
          }
          if (n.k === "un") stack.push(n.a);
          else if (n.k === "bin") { stack.push(n.a, n.b); }
          else if (n.k === "call") stack.push(...n.args);
        }
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }, [value, table.columns, byId, editingCol]);

  useEffect(() => {
    onValidityChange?.(localCheck.ok);
  }, [localCheck.ok, onValidityChange]);

  // Debounced live 3-row evaluation via Tables.previewFormula (SSOT)
  useEffect(() => {
    const trimmed = value.trim();
    if (!trimmed || !localCheck.ok) {
      setPreview(null);
      setPreviewLoading(false);
      return;
    }
    let alive = true;
    setPreviewLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const canonical = formulaRefs(trimmed, table, tables, true);
        const res = await Tables.previewFormula(table.id, canonical, editingCol?.id, 3);
        if (alive) setPreview(res);
      } catch {
        if (alive) setPreview(null);
      } finally {
        if (alive) setPreviewLoading(false);
      }
    }, 220);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [value, localCheck.ok, table, tables, editingCol?.id]);

  // Autocomplete context
  const ctx = useMemo(() => (focused ? completionContext(value, cursor) : null), [focused, value, cursor]);
  const suggestions = useMemo<CompletionItem[]>(() => {
    if (!ctx || dismissedAt === ctx.start) return [];
    if (ctx.mode === "col") {
      const q = ctx.query.toLowerCase();
      return colOptions
        .filter((item) => !q || item.label.toLowerCase().includes(q))
        .slice(0, 10);
    }
    const q = ctx.query;
    return FORMULA_FUNCTIONS
      .filter((f) => f.name.startsWith(q) || f.name.includes(q))
      .slice(0, 8)
      .map((f) => ({
        kind: "fn",
        label: f.name,
        insert: `${f.name}(`,
        sub: lang === "en" ? f.en : f.zh,
        doc: f,
      }));
  }, [ctx, dismissedAt, colOptions]);

  useEffect(() => {
    setPickIdx(0);
  }, [suggestions.length, ctx?.query, ctx?.mode]);

  const activeFn = useMemo(() => activeFuncAtCursor(value, cursor), [value, cursor]);
  const tokens = useMemo(() => highlightTokens(value), [value]);

  const syncScroll = () => {
    if (taRef.current && preRef.current) {
      preRef.current.scrollTop = taRef.current.scrollTop;
      preRef.current.scrollLeft = taRef.current.scrollLeft;
    }
  };

  const applyCompletion = (item: CompletionItem) => {
    if (!ctx) return;
    const end = ctx.mode === "col" && ctx.hasClosingBrace ? cursor + 1 : cursor;
    const next = value.slice(0, ctx.start) + item.insert + value.slice(end);
    const nextPos = ctx.start + item.insert.length;
    onChange(next);
    setDismissedAt(null);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextPos, nextPos);
        setCursor(nextPos);
      }
    });
  };

  const insertAtCursor = (snippet: string) => {
    const el = taRef.current;
    if (!el) {
      onChange(value + snippet);
      return;
    }
    const a = el.selectionStart ?? value.length;
    const b = el.selectionEnd ?? value.length;
    const next = value.slice(0, a) + snippet + value.slice(b);
    const nextPos = a + snippet.length;
    onChange(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextPos, nextPos);
      setCursor(nextPos);
    });
  };

  const filteredDocs = useMemo(() => {
    const q = fnSearch.trim().toLowerCase();
    return FORMULA_FUNCTIONS.filter((f) => {
      if (catFilter !== "all" && f.cat !== catFilter) return false;
      if (!q) return true;
      return f.name.toLowerCase().includes(q) || f.zh.toLowerCase().includes(q) || f.en.toLowerCase().includes(q);
    });
  }, [catFilter, fnSearch]);

  const diagError = localCheck.error ?? (preview && !preview.ok ? preview.error : undefined);

  return (
    <div className="dt-fstudio">
      <div className={`dt-feditor${diagError ? " invalid" : ""}`}>
        <pre ref={preRef} className="dt-feditor-hi" aria-hidden="true">
          {value ? tokens.map((tok, idx) => (
            <span key={idx} className={tok.kind === "plain" ? undefined : `dt-ftok-${tok.kind}`}>{tok.text}</span>
          )) : <span className="dt-feditor-ph">{"{单价} * {数量}"}</span>}
          {"\n"}
        </pre>
        <textarea
          ref={taRef}
          className="dt-feditor-ta"
          rows={3}
          value={value}
          spellCheck={false}
          aria-label={t("公式表达式")}
          onFocus={(e) => { setFocused(true); setCursor(e.currentTarget.selectionStart ?? 0); }}
          onBlur={() => setTimeout(() => setFocused(false), 120)}
          onScroll={syncScroll}
          onChange={(e) => {
            onChange(e.target.value);
            setCursor(e.target.selectionStart ?? e.target.value.length);
            setDismissedAt(null);
          }}
          onClick={(e) => setCursor(e.currentTarget.selectionStart ?? 0)}
          onKeyUp={(e) => setCursor(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (suggestions.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setPickIdx((i) => (i + 1) % suggestions.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setPickIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                applyCompletion(suggestions[pickIdx] ?? suggestions[0]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                if (ctx) setDismissedAt(ctx.start);
                return;
              }
            }
          }}
        />
        {suggestions.length > 0 && (
          <div className="dt-fcomplete" role="listbox" aria-label={t("公式自动补全")}>
            {suggestions.map((item, idx) => (
              <button
                key={`${item.kind}:${item.label}`}
                type="button"
                role="option"
                aria-selected={idx === pickIdx}
                className={`dt-fcomplete-item${idx === pickIdx ? " on" : ""}`}
                onMouseDown={(e) => { e.preventDefault(); applyCompletion(item); }}
              >
                <span className={`dt-fcomplete-tag ${item.kind}`}>{item.kind === "col" ? t("列") : "fx"}</span>
                <span className="dt-fcomplete-label">{item.label}</span>
                <span className="dt-fcomplete-sub">{item.sub}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {activeFn && (
        <div className="dt-fsig">
          <code className="dt-fsig-code">{activeFn.sig}</code>
          <span className="dt-fsig-desc">{lang === "en" ? activeFn.en : activeFn.zh}</span>
        </div>
      )}

      {diagError ? (
        <div className="dt-fdiag err" role="alert">
          <AlertCircle size={13} />
          <span>{diagError}</span>
        </div>
      ) : value.trim() ? (
        <div className="dt-fpreview">
          <div className="dt-fpreview-head">
            <CheckCircle2 size={13} />
            <span>{previewLoading ? t("正在试算…") : t("实时试算预览")}</span>
          </div>
          {preview?.ok && preview.items.length > 0 && (
            <div className="dt-fpreview-rows">
              {preview.items.map((it) => (
                <div key={it.rowId} className="dt-fpreview-row">
                  <span className="dt-fpreview-title">{it.title || t("（无名称）")}</span>
                  <span className={`dt-fpreview-val${it.error ? " err" : ""}`}>{it.value || "—"}</span>
                </div>
              ))}
            </div>
          )}
          {preview?.ok && preview.items.length === 0 && (
            <span className="hint">{t("语法正确（表内暂无数据可试算）")}</span>
          )}
        </div>
      ) : null}

      <div className="dt-chips dt-formula-cols">
        {table.columns.filter((c) => c.id !== editingCol?.id).map((c) => (
          <button key={c.id} type="button" className="dt-chip c-gray" onClick={() => insertAtCursor(`{${c.name}}`)}>{c.name}</button>
        ))}
      </div>

      <details className="hint dt-formula-help">
        <summary><Sparkles size={12} /> {t("函数库与写法")} ({FORMULA_FUNCTIONS.length})</summary>
        <p>{t("输入 { 自动补全列与关联子列，输入字母自动补全函数。支持 + - * / ^ & 与比较运算。")}</p>
        <div className="dt-fref-bar">
          <input
            className="input"
            value={fnSearch}
            onChange={(e) => setFnSearch(e.target.value)}
            placeholder={t("搜索函数…")}
          />
          <div className="dt-fref-cats">
            {(["all", "logic", "math", "array", "text", "date"] as const).map((cat) => (
              <button
                key={cat}
                type="button"
                className={`dt-fref-cat${catFilter === cat ? " on" : ""}`}
                onClick={() => setCatFilter(cat)}
              >
                {cat === "all" ? t("全部") : CAT_LABEL[cat]()}
              </button>
            ))}
          </div>
        </div>
        <div className="dt-fref-list">
          {filteredDocs.map((f) => (
            <button
              key={f.name}
              type="button"
              className="dt-fref-item"
              onClick={() => insertAtCursor(`${f.name}(`)}
              title={f.ex}
            >
              <code>{f.sig}</code>
              <span>{lang === "en" ? f.en : f.zh}</span>
            </button>
          ))}
        </div>
      </details>
    </div>
  );
}
