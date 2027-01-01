import { AnalyticsSheet,type AnalysisPage } from "./AnalyticsSheet";
import {paintStyle,useTablePaint} from "./TablePaint";
import { SheetMembers } from "./MemberTree";
import {TableGrid, useGridDensity} from "./TableGrid";
import { fitContentWidths } from "./contentWidths";
import { RosterEditor } from "./RosterEditor";
import { Link } from "wouter";
import { Pencil, Plus, Users, SlidersHorizontal } from "lucide-react";
import { post } from "../embed/bridge";
import { TeamBatch } from "./TeamBatch";
import { TeamActivity } from "./TeamActivity";
import { TeamInput, AddColumn } from "./TeamColumns";
import { TeamInsights } from "./TeamInsights";
import { TeamCalendar } from "./TeamCalendar";
import { TYPE_ICON, CellView } from "./TableCells";
import { useEffect, useMemo, useState, useRef } from "react";
import { isReadOnlyColumn } from "../../src/tables/types";
import type { SpaceData, Entry, Field, Sheet } from "../../src/org/spaceTypes";
import type { Send } from "./TeamSpaces";
import { api, APIError } from "../lib/api";
import { Modal, errorText, formatTime, useConfirm } from "./common";
import { t } from "../lib/i18n";
import { laneOrder } from "../lib/boardLanes";

function parseMultiCell(raw?: string): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

type Draft = {
  row: string;
  field: string;
  value: string;
  version: number;
  latest?: string;
  latestVersion?: number;
};
type Props = {
  base: string;
  item: Entry;
  s: SpaceData;
  submit: Send;
  admin: boolean;
  editor: boolean;
  counter: number;
  native: boolean;
};
type PageOptions = AnalysisPage;
type Change =
  | Sheet
  | { unchanged: true; cursor: Sheet["cursor"] }
  | { delta: true; cursor: Sheet["cursor"]; rows: Sheet["rows"]; changes: Sheet["changes"] };
function reconcile(prev: Sheet | undefined, d: Change): Sheet {
  if ("unchanged" in d) return prev!;
  if (!("delta" in d)) return d;
  const updated = new Map(d.rows.map((r) => [r.id, r]));
  return {
    ...prev!,
    cursor: d.cursor,
    rows: prev!.rows.map((r) => updated.get(r.id) ?? r),
    changes: [...d.changes, ...prev!.changes].slice(0, 100),
  };
}
const initialPage: PageOptions = { query: "", offset: 0, sort: "", desc: false, view: "" };

export function TeamSheet(props: Props) {
  const { base, item, s } = props;
  // A snapshot cursor and filter form are scoped to exactly one access context.
  // Collaborative sheets keep their existing draft lifetime.
  const scope = item.analyticalRevision
    ? JSON.stringify([base, item.id, s.actor, s.role, s.version, item.documentRole, item.rev, item.analyticalRevision])
    : "collaborative";
  return <SheetSession key={scope} {...props} />;
}

function SheetSession(props: Props) {
  const { base, item, s, counter } = props;
  const [draft, setDraft] = useState<Draft>();
  const [page, show] = useState<Sheet>();
  const [params, change] = useState<PageOptions>(initialPage);
  const [refresh, reload] = useState(0);
  const [error, fail] = useState<{ message: string; invalidFilter: boolean }>();
  const [loading, load] = useState(false);
  const [rev, remember] = useState("");
  const identity = [base, item.id, s.actor, s.role, s.version, item.rev].join(":");
  const last = useRef<{ page: Sheet; identity: string } | undefined>(undefined);
  useEffect(() => {
    const c = new AbortController();
    const prev = last.current?.identity === identity ? last.current.page : undefined;
    load(true);
    api<Change>("POST", base + "/page/" + item.id, { ...params, cursor: prev?.cursor }, { signal: c.signal })
      .then((r) => {
        if (c.signal.aborted) return;
        const next = reconcile(prev, r);
        last.current = { page: next, identity };
        show(next);
        remember(identity);
        fail(undefined);
        if (!next.analytics && params.offset === 20000) change({ ...params, offset: next.offset });
        else if (!prev && next.view && !params.query) change({ ...params, query: next.view });
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          if (item.analyticalRevision && e instanceof APIError && e.status === 409 && params !== initialPage) {
            last.current = undefined;
            show(undefined);
            fail(undefined);
            change(initialPage);
            return;
          }
          // Keep rejected filters editable, but don't export the previous result as a new one.
          fail({ message: errorText(e), invalidFilter: !!prev?.analytics && e instanceof APIError && e.status === 400 });
          if (e instanceof APIError && ([403, 404].includes(e.status) ||
              (item.analyticalRevision && e.status === 409))) {
            last.current = undefined;
            setDraft(undefined);
            show(undefined);
          }
        }
      })
      .finally(() => {
        if (!c.signal.aborted) load(false);
      });
    return () => c.abort();
  }, [params, refresh, counter, identity]);
  const patch = (options: Partial<PageOptions>) => change((p) => ({ ...p, offset: 0, after: undefined, ...options }));
  const submit: Send = async (op, data) => {
    if (["columns", "addField", "view"].includes(op)) await props.submit(op, data);
    else await api("POST", base + "/" + op + "/" + item.id, data);
    if (op === "addRow")
      patch({ query: "", view: "", sort: "", offset: params.query || params.view ? 20000 : Math.floor((page?.total ?? 0) / 50) * 50 });
    reload((r) => r + 1);
  };
  return (
    <>
      {error && (
        <p className="error-text" role="alert">
          {error.message}{" "}
          {!error.invalidFilter && <button className="btn sm" onClick={() => {
            if (item.analyticalRevision) change(initialPage);
            reload((r) => r + 1);
          }}>
            {t("重试")}
          </button>}
        </p>
      )}
      {page && rev === identity ? (
        page.analytics ? <AnalyticsSheet key={identity} sheet={page} invalidFilter={!!error?.invalidFilter} {...{params,patch,loading}}/> :
        <SheetEditor onDirectorySave={(created)=>{
          last.current=undefined;
          if(created)patch({query:"",view:""});
          reload(r=>r+1);
        }} {...props} sheet={page} {...{ params, patch, loading, submit, draft, setDraft }} />
      ) : (
        !error && <small>{t("正在加载…")}</small>
      )}
    </>
  );
}
function SheetEditor({
  native,
  base,
  item,
  s,
  sheet,
  editor,
  admin,
  submit,
  params,
  patch,
  loading, draft, setDraft, onDirectorySave,
}: Props & { onDirectorySave:(created:boolean)=>void; draft?: Draft; setDraft: (next?: Draft) => void; sheet: Sheet; params: PageOptions; patch: (p: Partial<PageOptions>) => void; loading: boolean }) {
  const readOnlySpace = s.demoReader || s.readOnlyKnowledge;
  const [reasons, reason] = useState<Record<string, string>>({});
  useEffect(() => {
    if (
      draft &&
      (!editor ||
        !sheet.rows.some((r) => r.id === draft.row && !r.deleted) ||
        !sheet.fields.some((f) => f.id === draft.field && (admin || f.access === "edit")))
    )
      setDraft(undefined);
  }, [sheet, admin, editor, draft]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [q, filter] = useState(params.query);
  useEffect(() => filter(params.query), [params.query]);
  useEffect(() => {
    if (q !== params.query) {
      const timer = setTimeout(() => patch({ query: q }), 300);
      return () => clearTimeout(timer);
    }
  }, [q, params.query]);
  const [remind, reminder] = useState(sheet.remind ?? "");
  const [approval, requires] = useState<Record<string, boolean>>(
    Object.fromEntries(sheet.fields.map((f) => [f.id, !!f.approval])),
  );
  const [own, toggle] = useState(sheet.ownOnly);
  const [access, setAccess] = useState<Record<string, Field["access"]>>(
    Object.fromEntries(sheet.fields.map((f) => [f.id, f.access])),
  );
  useEffect(() => {
    toggle(sheet.ownOnly);
    reminder(sheet.remind ?? "");
    requires(Object.fromEntries(sheet.fields.map((f) => [f.id, !!f.approval])));
    setAccess(Object.fromEntries(sheet.fields.map((f) => [f.id, f.access])));
  }, [item.rev, admin]);
  const { node, ask } = useConfirm();
  const run = async (op: string, data: object = {}) => {
    setError("");
    setBusy(true);
    try {
      await submit(op, data);
      setDraft(undefined);
    } catch (e) {
      if (draft && e instanceof APIError && e.conflict?.version !== undefined) {
        const attempted = (data as { value?: string }).value;
        setDraft({ ...draft, value: attempted ?? draft.value, latest: e.conflict.current, latestVersion: e.conflict.version });
      } else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const failure = error && (
    <p className="error-text" role="alert">
      {error}
    </p>
  );
  const rows = sheet.rows;
  const rowIndexMap = useMemo(() => new Map(rows.map((r, i) => [r.id, i])), [rows]);
  const manage=!!item.directory&&s.manager&&!s.archived;
  const [roster,openRoster]=useState<string>();
  const [selectedId, selectRow] = useState<string>();
  const selected = item.directory && selectedId ? rows.find(row=>row.id===selectedId) : undefined;
  const visibleFields = useMemo(() => {
    const hidden = sheet.views.find((v) => v.id === params.view)?.hidden;
    return hidden?.length ? sheet.fields.filter((f) => !hidden.includes(f.id)) : sheet.fields;
  }, [sheet.fields, sheet.views, params.view]);
  const cell = (r: Sheet["rows"][number], f: Field) => r.display?.[f.id] ?? r.cells[f.id];
  const editable = (f: Field) => editor && !isReadOnlyColumn(f) && !f.reverse && (admin || f.access === "edit");
  const hasFieldDefault = (f: Field) =>
    f.defaultValue !== undefined &&
    f.defaultValue !== null &&
    f.defaultValue !== "" &&
    !(Array.isArray(f.defaultValue) && f.defaultValue.length === 0);
  const canFillOnAdd = (f: Field) =>
    editor && !isReadOnlyColumn(f) && !f.reverse && (admin || (!f.approval && f.access === "edit"));
  const addRowFields = useMemo(() => sheet.fields.filter(
    (f) => canFillOnAdd(f) && ((f.required && !hasFieldDefault(f)) || (f.unique && hasFieldDefault(f))),
  ), [sheet.fields, editor, admin]);
  const initialAddValue = (f: Field): string => {
    if (!hasFieldDefault(f)) return "";
    if (Array.isArray(f.defaultValue)) return JSON.stringify(f.defaultValue);
    return String(f.defaultValue);
  };
  const [adding, setAdding] = useState<Record<string, string> | null>(null);
  const [addError, setAddError] = useState("");
  const submitAddRow = async () => {
    if (!adding || busy) return;
    setAddError("");
    setBusy(true);
    try {
      await submit("addRow", { cells: adding });
      filter("");
      setAdding(null);
      setAddError("");
    } catch (e) {
      setAddError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const [batch, paste] = useState(false);
  const [tools, expand] = useState(false);
  const [threshold, thresholdAt] = useState(""),
    [highlight, mark] = useState("");
  const density=useGridDensity();
  const [firstRow, scrolled]=useState(0);
  const grid = useRef<HTMLDivElement>(null);
  const scrollRaf = useRef(0);
  useEffect(() => () => { if (scrollRaf.current) cancelAnimationFrame(scrollRaf.current); }, []);
  const onGridScroll = (el: HTMLDivElement) => {
    if (scrollRaf.current) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = 0;
      const next = Math.floor(el.scrollTop / density.height);
      scrolled((prev) => (prev === next ? prev : next));
    });
  };
  const dragged = useRef<Draft | null>(null);
  const [menu, context] = useState<Draft>();
  const [compact,setCompact]=useState(()=>window.matchMedia("(max-width:560px)").matches);
  useEffect(()=>{
    const query=window.matchMedia("(max-width:560px)");
    const resize=()=>setCompact(query.matches);
    query.addEventListener("change",resize);
    return ()=>query.removeEventListener("change",resize);
  },[]);
  const gridFields = useMemo(() => (
    compact && item.directory === "departments" ? visibleFields.filter(f=>f.id!=="name") : visibleFields
  ), [compact, item.directory, visibleFields]);
  const selectedView=sheet.views.find(v=>v.id===params.view);
  const [widths,resize]=useState<Record<string,number>>(sheet.presentation?.widths??{});
  const [contentWidths, setContentWidths] = useState<Record<string, number>>({});
  // Compact defaults are display-only. Never save device widths into a shared view.
  const displayWidths=useMemo(()=>compact?{
    ...Object.fromEntries(visibleFields.map(f=>[f.id,["number","formula"].includes(f.type)?94:118])),
    ...(item.directory==="departments"?{path:112,members:120}:{}),
    ...widths
  }:{...contentWidths, ...widths},[compact,visibleFields,item.directory,widths,contentWidths]);
  const [layout, mode] = useState<string>(() => {
    if (item.directory === "people" && !sheet.presentation?.layout) return "tree";
    const initial=sheet.presentation?.layout??"grid";
    return item.directory&&["calendar","board"].includes(initial)?"grid":initial;
  });
  useEffect(() => {
    const container = grid.current?.parentElement;
    if (!container || compact || layout !== "grid") return;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return;
    const measure = () => {
      const style = getComputedStyle(container);
      const family = style.fontFamily;
      const size = style.fontSize || "13px";
      const natural = Object.fromEntries(visibleFields.map(f => {
        context.font = `600 ${size} ${family}`;
        let width = context.measureText(f.name).width + 54; // padding, type and sort icons
        context.font = `400 ${size} ${family}`;
        for (const r of rows) {
          const value = cell(r, f) || "—";
          for (const line of value.split(/\r?\n/))
            width = Math.max(width, context.measureText(line).width + 24);
        }
        return [f.id, Math.ceil(Math.max(60, width))];
      }));
      const chrome = (manage ? 40 : item.directory ? 48 : 138) + (admin ? 78 : 0);
      const next = fitContentWidths(natural, widths, container.clientWidth - chrome);
      setContentWidths(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    measure();
    let live = true;
    void document.fonts.ready.then(() => { if (live) measure(); });
    return () => { live = false; observer.disconnect(); };
  }, [sheet, params.view, widths, compact, layout, manage, admin, item.directory]);
  const bulkFields = useMemo(() => visibleFields.filter((f) => editable(f) && f.type !== "relation"), [visibleFields, editor, admin]);
  const selectFields = useMemo(() => visibleFields.filter((f) => ["number", "formula"].includes(f.type)), [visibleFields]);
  const low = (r: Sheet["rows"][number], f: Field) =>
    !!r.cells[f.id] &&
    (highlight
      ? highlight === f.id && threshold !== "" && Number(r.cells[f.id]) < Number(threshold)
      : f.format?.style === "percent" && Number(r.cells[f.id]) < 0.5);
  const undo = sheet.changes.find(
    (c) =>
      c.author === s.actor &&
      rows.some((r) => r.id === c.rowId && !r.deleted && r.versions[c.field] === c.seq) &&
      bulkFields.some((f) => f.id === c.field),
  );
  useEffect(() => {
    scrolled(0);
    if (grid.current) grid.current.scrollTop = 0;
  }, [sheet.offset, layout, params.query, params.sort, params.desc, params.view]);
  // Enough rows for the tallest allowed viewport (1050px) plus overscan.
  const windowSize=Math.ceil(1050/density.height)+10;
  const windowStart=Math.max(0,Math.min(rows.length-windowSize,firstRow-5));
  const windowEnd=Math.min(rows.length,windowStart+windowSize);
  useEffect(()=>{
    if(grid.current)grid.current.scrollTop=firstRow*density.height;
  },[density.height]);
  const [group, groupBy] = useState(sheet.presentation?.groupBy??"");
  const [colors,setColors]=useState(sheet.presentation?.paint);
  const presentation={layout,groupBy:group,widths,paint:colors};
  const paint=useTablePaint(colors,next=>{
    setColors(next);
    void run("view",{query:sheet.view??"",presentation:{...sheet.presentation,paint:next}});
  });
  const groupField =
    visibleFields.find((f) => f.id === group) ??
    visibleFields.find((f) => (layout === "calendar" ? f.type === "date" : f.type === "select")) ??
    visibleFields[0];
  const groups = useMemo(() => {
    const map = new Map<string, Sheet["rows"]>();
    if (groupField)
      for (const r of rows)
        if (!r.deleted) {
          const key = cell(r, groupField) || "";
          if (!map.has(key)) map.set(key, []);
          map.get(key)!.push(r);
        }
    if (groupField?.type === "select" && layout === "board" && editable(groupField))
      for (const option of groupField.choices ?? []) if (!map.has(option.name)) map.set(option.name, []);
    return map;
  }, [rows, groupField, layout, editor, admin]);
  const [hovered, hover] = useState<string>();
  const caption = visibleFields.find((f) => f.type === "number" && f.id !== groupField?.id);
  const drag = (r: Sheet["rows"][number], f: Field) => {
    dragged.current = { row: r.id, field: f.id, value: r.cells[f.id] ?? "", version: r.versions[f.id] ?? 0 };
  };
  const drop = (value: string) => {
    const d = dragged.current;
    dragged.current = null;
    if (d && !busy && d.field === groupField?.id && value !== d.value) void run("cell", { ...d, value });
  };
  const edit = (r: Sheet["rows"][number], f: Field) =>
    item.directory ? (manage && item.directory !== "people" ? openRoster(r.id.slice(2)) : selectRow(r.id)) :
      setDraft({ row: r.id, field: f.id, value: r.cells[f.id] ?? "", version: r.versions[f.id] ?? 0 });
  const column = (id: string) => sheet.fields.find((f) => f.id === id)!;
  const closeDraft = () => {
    if (busy) return;
    setDraft(undefined);
    setError("");
  };
  const saveDraft = (value: string) => {
    if (!draft || busy) return;
    void run("cell", {
      row: draft.row, field: draft.field, value,
      version: draft.latestVersion ?? draft.version,
    });
  };
  const who = (id: string) => s.people.find((p) => p.id === id)?.name ?? id;
  return (
    <section className="network-grid">
      {node}
      {manage&&item.directory&&roster!==undefined&&<RosterEditor endpoint={base.slice(0,base.lastIndexOf("/"))+"/directory"} kind={item.directory}
        id={roster} close={()=>openRoster(undefined)} saved={()=>{
          openRoster(undefined);
          onDirectorySave(!roster);
        }}/>}
      {selected && item.directory !== "people" && <Modal title={cell(selected, sheet.fields[0])} onClose={()=>selectRow(undefined)}>
        <div className="team-card">
          {visibleFields.slice(1).map(f=><div key={f.id}>
            <small>{f.name}</small>
            <div style={{overflowWrap:"anywhere"}}>{cell(selected,f)||"—"}</div>
          </div>)}
          <TeamActivity {...{ base, item, s, row: selected, fields: visibleFields }} />
        </div>
      </Modal>}
      <div className="team-line sheet-views">
        {layout !== "tree" && <strong>{t("共 {n} 行", { n: sheet.total })}</strong>}
        {manage ? item.directory==="departments"?
          <button className="btn sm primary" onClick={()=>openRoster("")}><Plus size={15}/>{t("新增部门")}</button>:
          <Link className="btn sm" href={`/team/${base.split("/")[2]}/admin?tab=members&returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`}><Users size={15}/>{t("管理成员")}</Link>
          :item.directory&&<small>{t("由组织通讯录自动更新")}</small>}
        {item.directory && <Link className="btn sm ghost" href={"/team/"+base.split("/")[2]+"/contacts"}>{t("前往团队通讯录")}</Link>}
        <TeamActivity base={base} s={s} item={{ ...item, tableVersion: sheet.cursor.tableVersion }} />
        <div className="dt-views">
          {[
            ...(item.directory === "people" ? [["tree", t("组织架构")]] : []),
            ["grid", t("表格")],
            ["cards", t("卡片")],
            ["board", t("看板")],
            ["calendar", t("日历")],
            ["stats", t("仪表盘")],
          ].filter(([k])=>!item.directory||["tree","grid","cards","stats"].includes(k)).map(([k, n]) => (
            <button
              key={k}
              className={layout===k?"dt-view on":"dt-view"}
              aria-pressed={layout === k}
              onClick={() => {
                mode(k);
                groupBy("");
              }}
            >
              {n}
            </button>
          ))}
        </div>
      </div>
      {item.directory === "people" && (layout === "tree" || selected) && <SheetMembers
        key={base} org={decodeURIComponent(base.split("/")[2])} revision={sheet.cursor.stamp + ":" + sheet.cursor.seq}
        edit={manage ? openRoster : undefined} onSaved={() => onDirectorySave(false)} selected={selected?.id.slice(2)} close={() => selectRow(undefined)}>
        {selected && <TeamActivity {...{ base, item, s, row: selected, fields: visibleFields }} />}
      </SheetMembers>}
      {layout !== "tree" && <>
      <div className="team-line team-filter">
        {!!sheet.views.length && (
          <select
            className="select"
            value={params.view}
            aria-label={t("视图")}
            onChange={(e)=>{
              const v=sheet.views.find(x=>x.id===e.target.value);
              mode(v?.layout??"grid");groupBy(v?.groupBy??"");resize(v?.widths??{});setColors(v?.paint??sheet.presentation?.paint);
              patch({view:e.target.value});
            }}
          >
            <option value="">{t("全部")}</option>
            {sheet.views.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        )}
        <input
          type="search"
          className="input"
          value={q}
          placeholder={t("筛选记录")}
          onChange={(e) => filter(e.target.value)}
        />
        {layout==="grid" && !readOnlySpace && !item.directory && paint.control}
        {layout==="grid" && density.control}
        {(!readOnlySpace||!!selectFields.length)&&<button type="button" className="btn sm team-tool-toggle" aria-expanded={tools}
          aria-label={t("表格工具")} title={t("表格工具")} onClick={() => expand(!tools)}>
          <SlidersHorizontal size={16} />
        </button>}
        {editor && (
          <button
            className="btn primary"
            disabled={busy}
            onClick={() => {
              if (addRowFields.length > 0) {
                setAddError("");
                setAdding(Object.fromEntries(addRowFields.map((f) => [f.id, initialAddValue(f)])));
                return;
              }
              filter("");
              void run("addRow");
            }}
          >
            {t("添加记录")}
          </button>
        )}
      </div>
      {paint.dialog}
      <div className="team-line team-tools" data-open={tools}>
        {!readOnlySpace&&<button className="btn sm" onClick={() => run("view", { query: q,presentation })}>
          {t("保存个人筛选")}
        </button>}
        {admin && (
          <button className="btn sm" onClick={() => run("view", { query: q,presentation, shared: true, rev: item.rev })}>
            {t("设为共享筛选")}
          </button>
        )}
        {!!bulkFields.length && (
          <>
            <button className="btn sm" onClick={() => paste(true)}>
              {t("批量粘贴")}
            </button>
            {batch && <TeamBatch {...{ sheet, fields: bulkFields, admin, submit }} close={() => paste(false)} />}
            {undo && (
              <button
                className="btn sm"
                disabled={busy}
                onClick={async () => {
                  if (
                    await ask(t("撤销修改"), {
                      confirm: t("撤销修改"),
                      body: column(undo.field).name + " · " + undo.value + " → " + undo.old,
                    })
                  )
                    void run("cell", { row: undo.rowId, field: undo.field, value: undo.old, version: undo.seq });
                }}
              >
                {t("撤销修改")}
              </button>
            )}
          </>
        )}
        {!!selectFields.length && (
          <>
            <select className="select" aria-label={t("条件格式")} value={highlight} onChange={(e) => mark(e.target.value)}>
              <option value="">{t("条件格式")}</option>
              {selectFields.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
            {highlight && (
              <input
                className="input"
                type="number"
                placeholder={t("低于此值时标记")}
                value={threshold}
                onChange={(e) => thresholdAt(e.target.value)}
              />
            )}
          </>
        )}
      </div>
      {menu && (
        <Modal protect title={column(menu.field)?.name ?? t("单元格内容")} onClose={() => context(undefined)}>
          <div className="team-card">
            <pre>{menu.value}</pre>
            <div className="team-line">
              <button
                className="btn"
                onClick={() => {
                  void (async () => {
                    try {
                      if (native) post("copy", { text: menu.value });
                      else await navigator.clipboard.writeText(menu.value);
                      context(undefined);
                    } catch (e) {
                      context(undefined);
                      setError(errorText(e));
                    }
                  })();
                }}
              >
                {t("复制")}
              </button>
              {column(menu.field) && editable(column(menu.field)) && (
                <button
                  className="btn"
                  onClick={() => {
                    setDraft(menu);
                    context(undefined);
                  }}
                >
                  {t("编辑")}
                </button>
              )}
              <button className="btn" onClick={() => context(undefined)}>
                {t("关闭")}
              </button>
            </div>
          </div>
        </Modal>
      )}
      {admin && <AddColumn {...{ s, item, busy }} save={(field) => run("addField", { field, rev: item.rev })} />}
      {layout === "stats" ? (
        <TeamInsights {...{ base, item, sheet, params }} />
      ) : layout === "cards" ? (
        <div className="team-grid">
          {rows
            .filter((r) => !r.deleted)
            .map((r) => (
              <article key={r.id} className="team-card team-record">
                <div className="team-line">
                  {/* 标题和看板一样用第一列；行归属放在下面的小字里 */}
                  <span className="team-card-title">
                    <b>{cell(r, visibleFields[0]) || "#" + (sheet.offset + (rowIndexMap.get(r.id) ?? 0) + 1)}</b>
                    {!item.directory&&<small title={t("行归属")}>{who(r.owner)}</small>}
                  </span>
                  <TeamActivity {...{ base, item, s, row: r, fields: visibleFields }} />
                </div>
                {visibleFields.map((f) => (
                  <button
                    className={low(r, f) ? "team-low" : ""}
                    key={f.id}
                    disabled={!item.directory && !editable(f)}
                    onClick={() => edit(r, f)}
                  >
                    <small>{f.name}</small>
                    <span>{cell(r, f) || "—"}</span>
                  </button>
                ))}
              </article>
            ))}
        </div>
      ) : layout !== "grid" ? (
        <>
          <div className="team-line">
            <small>{t("按当前页分组")}</small>
            <select
              className="select"
              aria-label={t("分组字段")}
              value={groupField?.id ?? ""}
              onChange={(e) => groupBy(e.target.value)}
            >
              {visibleFields
                .filter((f) => layout !== "calendar" || f.type === "date")
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
            </select>
          </div>
          {layout === "calendar" ? (
            groupField?.type !== "date" ? (
              <small>{t("请先添加日期字段")}</small>
            ) : (
              <TeamCalendar
                key={groupField.id}
                rows={rows}
                drag={(r) => drag(r, groupField)}
                drop={drop}
                end={() => {
                  dragged.current = null;
                }}
                date={groupField}
                title={visibleFields[0]}
                editable={editable(groupField)}
                edit={(r) => edit(r, groupField)}
              />
            )
          ) : (
            <div className={"team-lanes " + layout}>
              {laneOrder(groups.keys(), groupField?.type === "select" ? groupField.choices : [])
                .map((k) => [k, groups.get(k)!] as const)
                .map(([k, list]) => (
                  <div
                    className="team-lane"
                    data-hover={hovered === k}
                    key={k}
                    onDragOver={(e) => {
                      if (dragged.current) {
                        e.preventDefault();
                        hover(k);
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      drop(k);
                      hover(undefined);
                    }}
                  >
                    <strong>
                      {k || t("未分组")} <span>{list.length}</span>
                    </strong>
                    {list.map((r) => (
                      <button
                        className="team-lane-row"
                        draggable={editable(groupField) && groupField.type === "select"}
                        onDragStart={(e) => {
                          e.dataTransfer.setData("text/plain", k);
                          drag(r, groupField);
                        }}
                        onDragEnd={() => {
                          dragged.current = null;
                          hover(undefined);
                        }}
                        key={r.id}
                        disabled={!groupField || !editable(groupField)}
                        onClick={() => edit(r, groupField)}
                      >
                        <b>{cell(r, visibleFields[0]) || "#" + (sheet.offset + (rowIndexMap.get(r.id) ?? 0) + 1)}</b>
                        {caption && cell(r, caption) && (
                          <span>
                            {caption.name} · {cell(r, caption)}
                          </span>
                        )}
                        {!item.directory&&<small>{who(r.owner)}</small>}
                      </button>
                    ))}
                  </div>
                ))}
            </div>
          )}
        </>
      ) : (
        <div
          className="team-table"
          data-density={density.mode}
          ref={grid}
          style={{"--dt-height":density.height+"px"} as React.CSSProperties}
          onScroll={(e) => onGridScroll(e.currentTarget)}
          onKeyDown={(e) => {
            if(e.nativeEvent.isComposing)return;
            if(e.key==="F2" && (e.target as HTMLElement).matches("td[data-kind] button")){
              e.preventDefault();
              (e.target as HTMLElement).click();
              return;
            }
            if (!e.key.startsWith("Arrow")) return;
            const cell = (e.target as HTMLElement).closest("td");
            if (!cell) return;
            const delta = ["ArrowLeft", "ArrowUp"].includes(e.key) ? -1 : 1;
            const horizontal = ["ArrowLeft", "ArrowRight"].includes(e.key);
            const row = cell.parentElement as HTMLTableRowElement;
            let targetRow: Element | undefined = row;
            if (!horizontal) {
              const siblings = row.parentElement?.children;
              let idx = row.sectionRowIndex + delta;
              while (siblings && idx >= 0 && idx < siblings.length && siblings[idx].getAttribute("aria-hidden") === "true") {
                idx += delta;
              }
              targetRow = siblings?.[idx];
            }
            const next = targetRow?.children[
              cell.cellIndex + (horizontal ? delta : 0)
            ]?.querySelector("button");
            if (next && !next.disabled) {
              e.preventDefault();
              next.focus();
            }
          }}
        >
          <TableGrid columns={gridFields} rows={rows.slice(windowStart,windowEnd)}
            view={{id:params.view,name:"",hidden:[],filters:[],sorts:params.sort?[{column:params.sort,desc:params.desc}]:selectedView?.sorts??[],widths:displayWidths}}
            indexWidth={manage?40:compact||item.directory?48:138} endWidth={admin?78:0} indexHeader={<th aria-label={compact||item.directory?t("行记录"):t("行归属")}>{manage?t("编辑"):compact||item.directory?"#":t("行归属")}</th>} endHeader={admin?<th/>:undefined}
            onColumnMenu={(_,f)=>paint.active?paint.open({col:f.id,label:f.name}):patch({sort:f.id,desc:params.sort===f.id&&!params.desc})}
            onResize={(id,w)=>resize(old=>({...old,[id]:w}))}
            before={!!windowStart && <tr aria-hidden="true" style={{height:windowStart*density.height}}><td colSpan={gridFields.length + 1 + (admin ? 1 : 0)} style={{padding:0,border:0}}/></tr>}
            footer={windowEnd<rows.length&&<tr aria-hidden="true" style={{height:(rows.length-windowEnd)*density.height}}><td colSpan={gridFields.length + 1 + (admin ? 1 : 0)} style={{padding:0,border:0}}/></tr>}
            row={(r,index)=>{
              const i=index+windowStart;
              return <>
                    <td title={item.directory?undefined:t("行归属")+" · "+who(r.owner)}>
                      {manage?<button className="roster-edit" aria-label={t("编辑")+" "+cell(r,sheet.fields[0])}
                        onClick={()=>openRoster(r.id.slice(2))}><Pencil size={14}/></button>:
                        item.directory?sheet.offset+i+1:!compact&&who(r.owner)}
                      {!item.directory && !r.deleted && <TeamActivity {...{ base, item, s, row: r, fields: visibleFields }} />}
                    </td>
                    {gridFields.map((f) => (
                      <td key={f.id} data-kind={f.type} style={paintStyle(colors,r.id,f.id)}>
                        <button
                          aria-label={f.name + " " + (sheet.offset+i + 1)}
                          disabled={!!r.deleted || (!paint.active && !item.directory && !editable(f))}
                          title={cell(r, f)}
                          onContextMenu={(e) => {
                            if(item.directory)return;
                            e.preventDefault();
                            context({
                              row: r.id,
                              field: f.id,
                              value: r.cells[f.id] ?? "",
                              version: r.versions[f.id] ?? 0,
                            });
                          }}
                          className={low(r, f) ? "team-low" : ""}
                          onClick={() => paint.active?paint.open({row:r.id,col:f.id,label:f.name+" · "+String(cell(r,f)??"")}):edit(r,f)}
                        >
                          {["select", "multi", "checkbox"].includes(f.type) ? (
                            <CellView
                              col={f}
                              row={{
                                id: r.id,
                                rev: 0,
                                seq: 0,
                                mtime: 0,
                                created: 0,
                                links: {},
                                values: {
                                  [f.id]:
                                    f.type === "checkbox"
                                      ? r.cells[f.id] === "true"
                                      : f.type === "multi"
                                        ? parseMultiCell(r.cells[f.id])
                                        : (r.cells[f.id] ?? null),
                                },
                              }}
                            />
                          ) : (
                            cell(r, f) || "—"
                          )}
                        </button>
                      </td>
                    ))}
                    {admin && (
                      <td>
                        <button
                          className="btn sm"
                          disabled={busy}
                          onClick={async () => {
                            if (!r.deleted && !(await ask(t("删除记录"), { danger: true }))) return;
                            await run(r.deleted ? "restoreRow" : "deleteRow", {
                              row: r.id,
                              deleted: r.deleted,
                              rev: Math.max(0, ...Object.values(r.versions)),
                            });
                          }}
                        >
                          {r.deleted ? t("恢复") : t("删除")}
                        </button>
                      </td>
                    )}
              </>;
            }}/>

        </div>
      )}
      {layout !== "stats" && sheet.total > sheet.limit && (
        <div className="team-line">
          <button
            className="btn sm"
            disabled={loading || !sheet.offset}
            onClick={() => patch({ offset: sheet.offset - sheet.limit })}
          >
            {t("上一页")}
          </button>
          <input
            className="input team-jump"
            type="number"
            aria-label={t("跳至页码")}
            min={1}
            max={Math.ceil(sheet.total / sheet.limit)}
            key={sheet.offset}
            defaultValue={sheet.offset / sheet.limit + 1}
            onKeyDown={(e) => {
              if (e.key === "Enter" && e.currentTarget.validity.valid && e.currentTarget.value)
                patch({ offset: (Number(e.currentTarget.value) - 1) * sheet.limit });
            }}
          />
          <small>
            {sheet.offset + 1}–{sheet.offset + rows.length} / {sheet.total}
          </small>
          <button
            className="btn sm"
            disabled={loading || sheet.offset + sheet.limit >= sheet.total}
            onClick={() => patch({ offset: sheet.offset + sheet.limit })}
          >
            {t("下一页")}
          </button>
        </div>
      )}
      {!!sheet.pending.length && (
        <div className="team-card">
          <strong>{t("待审批")}</strong>
          {sheet.pending.map((p) => (
            <div className="team-line" key={p.id}>
              {who(p.author)} · {column(p.field).name} ·{" "}
              {rows.find((r) => r.id === p.rowId)?.cells[p.field] || "—"} → {p.value || "—"}
              {admin && (
                <>
                  <input
                    className="input"
                    placeholder={t("处理意见")}
                    maxLength={2000}
                    value={reasons[p.id] ?? ""}
                    onChange={(e) => reason({ ...reasons, [p.id]: e.target.value })}
                  />
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => run("acceptCell", { id: p.id, reason: reasons[p.id] })}
                  >
                    {t("批准")}
                  </button>
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => run("rejectCell", { id: p.id, reason: reasons[p.id] })}
                  >
                    {t("拒绝")}
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      {!rows.length && <small>{t("这里暂无内容")}</small>}
      {!draft && failure}
      {admin && (
        <details>
          <summary>{t("行列权限")}</summary>
          {sheet.fields.some((f) => f.type === "date") && (
            <label>
              {t("提前七天提醒行所有者")}
              <select value={remind} className="select" onChange={(e) => reminder(e.target.value)}>
                <option value="">{t("关闭")}</option>
                {sheet.fields
                  .filter((f) => f.type === "date" && access[f.id] !== "hidden")
                  .map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <label>
            <input type="checkbox" checked={own} onChange={(e) => toggle(e.target.checked)} />{" "}
            {t("普通成员仅可查看归属自己的行")}
          </label>
          {sheet.fields.map((f) => (
            <div className="team-line" key={f.id}>
              {f.name}
              <select
                className="select"
                aria-label={f.name}
                value={access[f.id]}
                onChange={(e) => setAccess({ ...access, [f.id]: e.target.value as Field["access"] })}
              >
                <option value="edit">{t("可编辑")}</option>
                <option value="read">{t("只读")}</option>
                <option value="hidden">{t("仅管理员")}</option>
              </select>
              {f.type !== "formula" && f.type !== "relation" && (
                <label>
                  <input
                    type="checkbox"
                    checked={!!approval[f.id]}
                    onChange={(e) => requires({ ...approval, [f.id]: e.target.checked })}
                  />{" "}
                  {t("修改需审批")}
                </label>
              )}
            </div>
          ))}
          <button
            className="btn"
            disabled={busy}
            onClick={() => run("columns", { ownOnly: own, access, approval, remind, rev: item.rev })}
          >
            {t("保存权限")}
          </button>
        </details>
      )}
      </>}
      {!item.directory&&<details>
        <summary>{t("修改记录")}</summary>
        {sheet.changes.map((c) => {
          const row = sheet.rows.find((r) => r.id === c.rowId);
          return (
            <div className="team-line" key={c.seq}>
              <small>
                {formatTime(c.created)} · {who(c.author)}
              </small>
              {column(c.field)?.name ?? t("已删除字段")} · {c.old || "—"} → {c.value || "—"}
              {row && !row.deleted && column(c.field) && editable(column(c.field)) && (
                <button
                  className="btn sm"
                  onClick={() =>
                    setDraft({
                      row: row.id,
                      field: c.field,
                      value: c.old,
                      version: row.versions[c.field] ?? 0,
                      latest: row.cells[c.field] ?? "",
                      latestVersion: row.versions[c.field] ?? 0,
                    })
                  }
                >
                  {t("恢复")}
                </button>
              )}
            </div>
          );
        })}
      </details>}
      {draft && column(draft.field) && editable(column(draft.field)) && (
        <TeamDraftModal
          key={`${draft.row}:${draft.field}:${draft.latestVersion ?? draft.version}`}
          base={base}
          field={column(draft.field)}
          draft={draft}
          rowNumber={sheet.offset + (rowIndexMap.get(draft.row) ?? 0) + 1}
          busy={busy}
          admin={admin}
          failure={failure}
          onClose={closeDraft}
          onSave={saveDraft}
        />
      )}
      {adding && (
        <Modal
          protect
          title={t("添加记录")}
          onClose={() => { if (!busy) { setAdding(null); setAddError(""); } }}
          actions={
            <>
              <button className="btn ghost" disabled={busy} onClick={() => { setAdding(null); setAddError(""); }}>
                {t("取消")}
              </button>
              <button className="btn primary" disabled={busy} onClick={() => void submitAddRow()}>
                {t("保存")}
              </button>
            </>
          }
        >
          <div
            className="modal-scroll sheet-cell-editor"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.key !== "Enter") return;
              if (
                (e.target as HTMLElement).matches("input[type=number],input[type=date],input[type=datetime-local]") ||
                ((e.metaKey || e.ctrlKey) && (e.target as HTMLElement).matches("textarea"))
              ) {
                e.preventDefault();
                void submitAddRow();
              }
            }}
          >
            {addRowFields.map((f, idx) => (
              <div key={f.id} className="team-field">
                <label>
                  <strong>{f.name}{f.required ? " *" : ""}</strong>
                </label>
                <TeamInput
                  base={base}
                  field={f}
                  label={f.name}
                  autoFocus={idx === 0}
                  value={adding[f.id] ?? ""}
                  change={(value) => setAdding((prev) => (prev ? { ...prev, [f.id]: value } : prev))}
                />
              </div>
            ))}
            {addError && (
              <p className="error-text" role="alert">
                {addError}
              </p>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}

function TeamDraftModal({
  base, field, draft, rowNumber, busy, admin, failure, onClose, onSave,
}: {
  base: string;
  field: Field;
  draft: Draft;
  rowNumber: number;
  busy: boolean;
  admin: boolean;
  failure: React.ReactNode;
  onClose: () => void;
  onSave: (value: string) => void;
}) {
  const [value, setValue] = useState(draft.value);
  return (
    <Modal protect title={field.name} onClose={onClose} actions={<>
      <button className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy} onClick={() => onSave(value)}>
        {draft.latest === undefined ? t("保存") : t("确认覆盖")}
      </button>
    </>}>
      <div className="modal-scroll sheet-cell-editor" onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.key !== "Enter" || draft.latest !== undefined) return;
        if ((e.target as HTMLElement).matches("input[type=number],input[type=date],input[type=datetime-local]") ||
           ((e.metaKey || e.ctrlKey) && (e.target as HTMLElement).matches("textarea"))) {
          e.preventDefault();
          onSave(value);
        }
      }}>
        <small>{t("第 {n} 行", { n: rowNumber })}</small>
        {draft.latest !== undefined && (
          <>
            <strong>{t("当前值")}</strong>
            <pre>{draft.latest || "—"}</pre>
            <small>{t("请核对后再覆盖当前值，取消将保留当前值。")}</small>
          </>
        )}
        <TeamInput
          base={base}
          field={field}
          value={value}
          change={setValue}
        />
        {field.approval && !admin && <small>{t("修改需审批")}</small>}
        {failure}
      </div>
    </Modal>
  );
}
