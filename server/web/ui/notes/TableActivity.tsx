import { downloadRun } from "../../lib/appFile";
import { canMakeApp, openApps } from "../../lib/lightApps";
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { ChevronDown, ChevronRight, Table2 } from "lucide-react";
import type { ActivityPage, TableActivity } from "../../../src/tables/types";
import { dailyPath, formatDate, addDays, type NoteSettings } from "../../../src/notes/template";
import { api, auth } from "../../lib/api";
import { useTablesVersion } from "../../lib/tables";
import { t } from "../../lib/i18n";
import { askConfirm } from "../common";
import { today } from "./Templates";
import "./table-activity.css";

export function dayFor(path: string, settings: NoteSettings) {
  const date = today();
  for (let i = 0; i <= 90; i++) {
    const d = addDays(date, -i);
    if (dailyPath(settings, d) === path) return formatDate("YYYY-MM-DD", d);
  }
  return null;
}

function summary(item: TableActivity) {
  return [
    item.imported ? t("导入 {n} 条", { n: item.added }) : item.created && t("新建表格"),
    !item.imported && item.added > 0 && t("新增 {n} 条", { n: item.added }),
    item.updated > 0 && t("修改 {n} 条", { n: item.updated }),
    item.removed > 0 && t("删除 {n} 条", { n: item.removed }),
  ].filter(Boolean).join(" · ");
}

export function TableActivityPanel({ noteId, day }: { noteId:string; day: string | null }) {
  return day && !auth.localLibrary ? <ActivityList key={day} noteId={noteId} day={day} /> : null;
}

function ActivityList({ day, noteId }: { day: string; noteId:string }) {
  const [open, setOpen] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) body.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [open]);
  const [page, setPage] = useState<ActivityPage>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const version = useTablesVersion();
  const url = "/journal/table-activity?day=" + day;
  useEffect(() => {
    const reload = () => setRefresh(n => n + 1);
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, []);
  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api<ActivityPage>("GET", url, undefined, { signal: controller.signal }).then(data => {
        if (!controller.signal.aborted) { setPage(data); setError(false); }
      }).catch(() => { if (!controller.signal.aborted) setError(true); });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [url, version, refresh, busy]);

  async function download(run:string) {
    try {
      await downloadRun(run);
    } catch { setError(true); }
  }
  async function change(clear: boolean) {
    if (!page || busy || (clear && !(await askConfirm(t("清除当天的表格动态？原表、修改历史和手帐正文都会保留。"), { confirm: t("清除"), danger: true })))) return;
    setBusy(true);
    try {
      setPage(await api<ActivityPage>(clear ? "DELETE" : "POST", url, clear ? undefined : { enabled: !page.enabled }));
      setError(false);
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  return <section className="journal-tables">
    <button className="backlinks-toggle" aria-expanded={open} onClick={() => {
      if (!open) setRefresh(n => n + 1);
      setOpen(!open);
    }}>
      <Table2 size={13} />{t("表格动态")}
      {page && <span>{page.items.length + (page.results?.length ?? 0)}</span>}
      {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
    </button>
    {open && <div className="journal-activity-body" ref={body}>
      {error && <button className="btn sm" onClick={() => setRefresh(n => n + 1)}>{t("重试")}</button>}
      {page && <>
        <div className="journal-actions">
          {canMakeApp() && <button className="btn sm" onClick={()=>openApps({kind:"journal",noteId,day})}>{t("做成小应用")}</button>}
          <label><input type="checkbox" checked={page.enabled} disabled={busy} onChange={() => void change(false)}/> {t("记录表格动态")}</label>
          <button className="btn sm" disabled={busy} onClick={() => void change(true)}>{t("清除当天动态")}</button>
        </div>
        {page.results?.map(r=><div key={r.run} className="journal-event">
          <time>{r.clock}</time><Link href={"/c/"+r.conv}>{r.name}</Link>
          {r.file && <button className="btn sm" onClick={()=>void download(r.run)}>{t("下载")} · {r.file}</button>}
        </div>)}
        {!page.results?.length && page.items.length === 0 && <p>{t("这一天还没有表格动态")}</p>}
        {page.items.map(item => <div className="journal-event" key={item.id + item.table}>
          <time>{item.start}{item.end !== item.start && "–" + item.end}</time>
          <Link href={"/tables/" + encodeURIComponent(item.table)}>{item.name}</Link>
          <span>{summary(item)}</span>
          {item.conv && <Link href={"/c/" + encodeURIComponent(item.conv)}>{t("查看对话")}</Link>}
        </div>)}
      </>}
    </div>}
  </section>;
}
