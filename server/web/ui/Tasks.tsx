import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { Plus, Play, Pencil, Trash2 } from "lucide-react";
import { API, type ScheduledTask, type Schedule } from "../lib/api";
import { useStore } from "../lib/store";
import { Modal, TopBar, Toggle, errorText, formatTime, useConfirm } from "./common";

const WEEK = ["一", "二", "三", "四", "五", "六", "日"];

export function describe(s: Schedule): string {
  switch (s.type) {
    case "once": return `${new Date(s.at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}（一次）`;
    case "daily": {
      const w = s.weekdays;
      if (!w || w.length === 7) return `每天 ${s.time}`;
      if (w.join() === "1,2,3,4,5") return `工作日 ${s.time}`;
      if (w.join() === "6,7") return `周末 ${s.time}`;
      return `每周${w.map((d) => WEEK[d - 1]).join("、")} ${s.time}`;
    }
    case "monthly": return `每月 ${s.day} 日 ${s.time}`;
    case "interval": return s.minutes % 60 === 0 ? `每 ${s.minutes / 60} 小时` : `每 ${s.minutes} 分钟`;
  }
}

export function TasksPage({ menu }: { menu: ReactNode }) {
  const version = useStore((s) => s.tasksVersion);
  const [tasks, setTasks] = useState<ScheduledTask[] | null>(null);
  const [editing, setEditing] = useState<ScheduledTask | "new" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();
  const load = useCallback(() => { API.tasks().then(setTasks).catch((e) => setError(errorText(e))); }, []);
  useEffect(load, [load, version]);
  const act = async (f: () => Promise<unknown>) => { try { await f(); load(); } catch (e) { setError(errorText(e)); } };

  return (
    <>
      <TopBar menu={menu} title="" />
      <div className="page">
        <div className="page-inner">
          <div style={{ display: "flex", alignItems: "flex-end", gap: 12 }}>
            <div style={{ flex: 1 }}>
              <h1 className="page-title">定时任务</h1>
              <p className="page-sub">到点后服务端自动把内容发给助理，结果追加在任务自己的对话里。也可以直接在对话里说「每天早上 8 点……」。</p>
            </div>
            <button className="btn" style={{ marginBottom: 22 }} onClick={() => setEditing("new")}><Plus size={15} />新建</button>
          </div>
          {error && <p className="error-text">{error}</p>}
          <div className="list">
            {tasks && tasks.length === 0 && <div className="empty">还没有定时任务</div>}
            {tasks?.map((t) => (
              <div className="row" key={t.id}>
                <div className="row-main">
                  <div className="row-title" style={{ color: t.enabled ? undefined : "var(--ink-3)" }}>
                    <Link href={`/c/${t.convId}`} style={{ color: "inherit" }}>{t.title}</Link>
                  </div>
                  <div className="row-meta">
                    <span>{describe(t.schedule)}</span>
                    {t.enabled && t.nextRunAt && <span>下次 {formatTime(t.nextRunAt)}</span>}
                    {t.lastStatus && <span className={`chip ${t.lastStatus === "ok" ? "ok" : t.lastStatus === "error" ? "danger" : ""}`}>
                      上次{t.lastStatus === "ok" ? "成功" : t.lastStatus === "error" ? "出错" : "跳过"}
                    </span>}
                  </div>
                </div>
                <div className="row-actions" style={{ alignItems: "center" }}>
                  <button className="icon-btn" title="立即运行" onClick={() => act(() => API.runTask(t.id))}><Play size={15} /></button>
                  <button className="icon-btn" title="编辑" onClick={() => setEditing(t)}><Pencil size={15} /></button>
                  <button className="icon-btn" title="删除" onClick={async () => {
                    if (await confirm.ask(`删除「${t.title}」？`, { body: "任务的对话会保留。", confirm: "删除", danger: true })) act(() => API.deleteTask(t.id));
                  }}><Trash2 size={15} /></button>
                  <span style={{ width: 6 }} />
                  <Toggle checked={t.enabled} onChange={(v) => act(() => API.updateTask(t.id, { enabled: v }))} />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {editing && <TaskEditor task={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {confirm.node}
    </>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
const localInput = (ts: number) => { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function TaskEditor({ task, onClose, onSaved }: { task: ScheduledTask | null; onClose: () => void; onSaved: () => void }) {
  const s0 = task?.schedule ?? { type: "daily", time: "08:00", weekdays: null };
  const [title, setTitle] = useState(task?.title ?? "");
  const [prompt, setPrompt] = useState(task?.prompt ?? "");
  const [notify, setNotify] = useState(task?.notify ?? true);
  const [type, setType] = useState<Schedule["type"]>(s0.type);
  const [time, setTime] = useState("time" in s0 ? s0.time : "08:00");
  const [weekdays, setWeekdays] = useState<number[]>(s0.type === "daily" && s0.weekdays ? s0.weekdays : [1, 2, 3, 4, 5, 6, 7]);
  const [day, setDay] = useState(s0.type === "monthly" ? s0.day : 1);
  const [minutes, setMinutes] = useState(s0.type === "interval" ? s0.minutes : 120);
  const [at, setAt] = useState(localInput(s0.type === "once" ? s0.at : Date.now() + 3600_000));
  const [error, setError] = useState<string | null>(null);

  const schedule = (): Schedule => {
    switch (type) {
      case "once": return { type, at: new Date(at).getTime() };
      case "daily": return { type, time, weekdays: weekdays.length === 7 ? null : [...weekdays].sort() };
      case "monthly": return { type, day, time };
      case "interval": return { type, minutes: Math.max(30, minutes) };
    }
  };
  const save = async () => {
    try {
      if (task) await API.updateTask(task.id, { title, prompt, notify, schedule: schedule() });
      else await API.createTask({ title, prompt, notify, enabled: true, schedule: schedule() });
      onSaved();
    } catch (e) { setError(errorText(e)); }
  };

  return (
    <Modal title={task ? "编辑定时任务" : "新建定时任务"} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>取消</button>
      <button className="btn primary" disabled={!title.trim() || !prompt.trim() || (type === "daily" && !weekdays.length)} onClick={save}>保存</button>
    </>}>
      <label className="field"><span>名称</span><input className="input" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="早间新闻" /></label>
      <label className="field"><span>每次发给助理的内容</span><textarea className="textarea" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="汇总今天的科技新闻，三条以内" /></label>
      <div className="field"><span>时间</span>
        <div className="segmented" style={{ justifySelf: "start" }}>
          {([["daily", "每天/每周"], ["monthly", "每月"], ["interval", "间隔"], ["once", "一次"]] as const).map(([k, l]) =>
            <button key={k} type="button" className={type === k ? "on" : ""} onClick={() => setType(k)}>{l}</button>)}
        </div>
      </div>
      {(type === "daily" || type === "monthly") && (
        <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14, flexWrap: "wrap" }}>
          {type === "monthly" && <><input className="input" type="number" min={1} max={31} value={day} onChange={(e) => setDay(Number(e.target.value))} style={{ width: 80 }} /><span>日</span></>}
          <input className="input" type="time" value={time} onChange={(e) => setTime(e.target.value)} style={{ width: 130 }} />
          {type === "daily" && (
            <div className="segmented">
              {WEEK.map((w, i) => (
                <button key={w} type="button" className={weekdays.includes(i + 1) ? "on" : ""}
                  onClick={() => setWeekdays(weekdays.includes(i + 1) ? weekdays.filter((x) => x !== i + 1) : [...weekdays, i + 1])}>{w}</button>
              ))}
            </div>
          )}
        </div>
      )}
      {type === "interval" && (
        <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14 }}>
          <span>每</span><input className="input" type="number" min={30} step={30} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} style={{ width: 100 }} /><span>分钟（最少 30）</span>
        </div>
      )}
      {type === "once" && <input className="input" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} style={{ width: 240, marginBottom: 14 }} />}
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}><Toggle checked={notify} onChange={setNotify} /><span>完成后推送到手机</span></div>
      {error && <p className="error-text">{error}</p>}
    </Modal>
  );
}
