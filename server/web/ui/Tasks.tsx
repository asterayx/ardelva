import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { Plus, Play, Pencil, Trash2, AlarmClock, Clock3, Pause } from "lucide-react";
import { API, APIError, auth, type ScheduledTask, type Schedule } from "../lib/api";
import { useStore } from "../lib/store";
import { Modal, TopBar, Toggle, errorText, formatTime, useDraftClose, useConfirm } from "./common";
import { t, tx, lang, locale } from "../lib/i18n";

/// 周一到周日的短名（2024-01-01 是周一）
const WEEK = lang === "zh" ? ["一", "二", "三", "四", "五", "六", "日"]
  : Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(locale, { weekday: "short" }));

function canonicalSchedule(s: Schedule): Schedule {
  const until = s.type !== "once" && s.until?.trim() ? s.until.trim() : undefined;
  if (s.type === "daily") {
    const w = s.weekdays?.length ? [...new Set(s.weekdays)].sort((a, b) => a - b) : null;
    return { type: "daily", time: s.time, weekdays: !w || w.length === 7 ? null : w, ...(until ? { until } : {}) };
  }
  if (s.type === "monthly") return { type: "monthly", day: s.day, time: s.time, ...(until ? { until } : {}) };
  if (s.type === "interval") return { type: "interval", minutes: s.minutes, ...(until ? { until } : {}) };
  return s;
}

export function describe(s: Schedule): string {
  const until = s.type !== "once" && s.until?.trim() ? s.until.trim() : null;
  const withUntil = (base: string) => (until ? `${base} · ${t("至 {date}", { date: until })}` : base);
  switch (s.type) {
    case "once": return t("{when}（一次）", { when: new Date(s.at).toLocaleString(locale, { month: lang === "zh" ? "numeric" : "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) });
    case "daily": {
      const w = s.weekdays;
      if (!w || w.length === 7) return withUntil(t("每天 {time}", { time: s.time }));
      if (w.join() === "1,2,3,4,5") return withUntil(t("工作日 {time}", { time: s.time }));
      if (w.join() === "6,7") return withUntil(t("周末 {time}", { time: s.time }));
      return withUntil(t("每周{days} {time}", { days: w.map((d) => WEEK[d - 1]).join(lang === "zh" ? "、" : ", "), time: s.time }));
    }
    case "monthly": return withUntil(t("每月 {day} 日 {time}", { day: s.day, time: s.time }));
    // 用最大的整单位说：10080 分钟是「每周」，不是「每 168 小时」
    case "interval": {
      const weeks = s.minutes / 10080, days = s.minutes / 1440, hours = s.minutes / 60;
      if (Number.isInteger(weeks)) return withUntil(weeks === 1 ? t("每周") : t("每 {n} 周", { n: weeks }));
      if (Number.isInteger(days)) return withUntil(days === 1 ? t("每天") : t("每 {n} 天", { n: days }));
      if (Number.isInteger(hours)) return withUntil(hours === 1 ? t("每小时") : t("每 {n} 小时", { n: hours }));
      return withUntil(t("每 {n} 分钟", { n: s.minutes }));
    }
  }
}

export function TasksPage({ menu }: { menu: ReactNode }) {
  const version = useStore((s) => s.tasksVersion);
  const configVersion = useStore(s => s.configVersion);
  const [needsModel, setNeedsModel] = useState(false);
  useEffect(() => {
    let current = true;
    API.config().then(({config}) => {
      const provider = config.providers.find(p => p.id === config.selectedProviderID) ?? config.providers[0];
      if (current) setNeedsModel(!provider?.model);
    }).catch(() => {});
    return () => { current = false; };
  }, [configVersion]);
  const conversations = useStore(s => s.conversations);
  const complete = useStore(s => s.listComplete);
  const [tasks, setTasks] = useState<ScheduledTask[] | null>(null);
  const [editing, setEditing] = useState<ScheduledTask | "new" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();
  const request = useRef(0);
  const load = useCallback(() => {
    const id = ++request.current;
    API.tasks().then(list => {
      if (id === request.current) { setTasks(list); setError(null); }
    }).catch(e => { if (id === request.current) setError(errorText(e)); });
  }, []);
  useEffect(load, [load, version]);
  /// 服务器返回的最新版本先用上，再拉列表：拉回来之前接着操作（删除、开关）不会拿旧版本去提交
  const saved = (task: ScheduledTask) => {
    setTasks(list => list && (list.some(x => x.id === task.id) ? list.map(x => x.id === task.id ? task : x) : [...list, task]));
    load();
  };
  const act = async (f: () => Promise<unknown>, deleting = false) => {
    try { await f(); load(); } catch (e) {
      setError(deleting && e instanceof APIError && e.status === 409
        ? t("任务已变化，本次未删除。请刷新列表，核对最新内容后重新确认删除。") : errorText(e));
    }
  };

  return (
    <>
      <TopBar menu={menu} title="" capsule={t("定时任务")} />
      <div className="page">
        <div className="page-inner task-list">
          <div className="task-heading">
            <div style={{ flex: 1 }}>
              <h1 className="page-title">{t("定时任务")}</h1>
              <p className="page-sub">{t("助理会按时执行任务，把结果发到对应的对话里。")}</p>
            </div>
            <button className="btn primary" onClick={() => setEditing("new")}><Plus size={15} />{t("新建")}</button>
          </div>
          {needsModel && <p className="hint"><Link href="/settings#providers">{t("运行任务前，请在设置 → 模型服务商中配置模型。")}</Link></p>}
          {error && <p className="error-text" role="alert">{error} <button className="btn sm" onClick={load}>{t("刷新列表")}</button></p>}
          <div className="list">
            {!tasks && !error && <div className="empty" role="status">{t("正在加载…")}</div>}
            {tasks && tasks.length === 0 && <div className="empty tasks-empty">
              <AlarmClock size={30} strokeWidth={1.5} aria-hidden="true" />
              <strong>{t("还没有定时任务")}</strong>
              <span>{tx("试着在对话里说{example}", { example: <span>{t("「每天早上 8 点，帮我整理新闻」")}</span> })}</span>
            </div>}
            {tasks?.map((task) => (
              <div className="row" key={task.id}>
                <div className="task-summary">
                  <span className={task.enabled ? "task-status" : "task-status paused"} aria-hidden="true">
                    {task.enabled ? <Clock3 size={19} /> : <Pause size={17} />}
                  </span>
                  <div className="row-main">
                    <div className="row-title">
                      {complete && !conversations.some(c => c.id === task.convId)
                        ? <>{task.title} <small>{t("下次执行时创建新对话")}</small></>
                        : <Link href={`/c/${task.convId}`} style={{ color: "inherit" }}>{task.title}</Link>}
                    </div>
                    <div className="row-meta">
                      <span>{describe(task.schedule)}</span>
                      {task.timeZone && <span>{task.timeZone}</span>}
                      {!task.enabled && <span className="chip">{t("已停用")}</span>}
                      {task.enabled && task.nextRunAt && <span>{t("下次 {time}", { time: formatTime(task.nextRunAt) })}</span>}
                      {task.lastRunAt != null && <span>{t("上次 {time}", { time: formatTime(task.lastRunAt) })}</span>}
                      {task.lastStatus && <span className={`chip ${task.lastStatus === "ok" ? "ok" : task.lastStatus === "error" ? "danger" : ""}`}>
                        {task.lastStatus === "ok" ? t("上次成功") : task.lastStatus === "error" ? t("上次出错") : task.lastStatus === "cancelled" ? t("上次已取消") : t("上次跳过（对话忙或未能启动）")}
                      </span>}
                    </div>
                  </div>
                </div>
                <div className="row-actions" style={{ alignItems: "center" }}>
                  <button className="icon-btn" title={t("立即运行")} aria-label={t("立即运行")} onClick={() => act(() => API.runTask(task.id))}><Play size={15} /></button>
                  <button className="icon-btn" title={t("编辑")} aria-label={t("编辑")} onClick={() => setEditing(task)}><Pencil size={15} /></button>
                  <button className="icon-btn" title={t("删除")} aria-label={t("删除")} onClick={async () => {
                    if (await confirm.ask(t("删除「{title}」？", { title: task.title }), { body: t("任务的对话会保留。"), confirm: t("删除"), danger: true })) act(() => API.deleteTask(task), true);
                  }}><Trash2 size={15} /></button>
                  <Toggle label={task.title} checked={task.enabled} onChange={(v) => act(async () => saved(await API.updateTask(task.id, { enabled: v, base: { enabled: task.enabled } })))} />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {editing && <TaskEditor task={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={(task) => { setEditing(null); saved(task); }} />}
      {confirm.node}
    </>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
const localInput = (ts: number) => { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function TaskEditor({ task, onClose, onSaved }: { task: ScheduledTask | null; onClose: () => void; onSaved: (task: ScheduledTask) => void }) {
  const [baseline, setBaseline] = useState<ScheduledTask | null>(task);
  const s0 = canonicalSchedule(baseline?.schedule ?? { type: "daily", time: "08:00", weekdays: null });
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [title, setTitle] = useState(baseline?.title ?? "");
  const [prompt, setPrompt] = useState(baseline?.prompt ?? "");
  const [notify, setNotify] = useState(baseline?.notify ?? true);
  const [timeZone, setTimeZone] = useState(baseline?.timeZone ?? browserTz);
  const [type, setType] = useState<Schedule["type"]>(s0.type);
  const [time, setTime] = useState("time" in s0 ? s0.time : "08:00");
  const [weekdays, setWeekdays] = useState<number[]>(s0.type === "daily" && s0.weekdays ? s0.weekdays : [1, 2, 3, 4, 5, 6, 7]);
  const [day, setDay] = useState(s0.type === "monthly" ? s0.day : 1);
  const [minutes, setMinutes] = useState(s0.type === "interval" ? s0.minutes : 120);
  const [until, setUntil] = useState(s0.type !== "once" && s0.until ? s0.until : "");
  const [initialAt, setInitialAt] = useState(() => localInput(s0.type === "once" ? s0.at : Date.now() + 3600_000));
  const [at, setAt] = useState(initialAt);
  const [error, setError] = useState<string | null>(null);
  const [latest, setLatest] = useState<ScheduledTask | null>(null);

  const schedule = (): Schedule => {
    const end = until.trim() ? until.trim() : null;
    switch (type) {
      case "once": return { type, at: new Date(at).getTime() };
      case "daily": return canonicalSchedule({ type, time, weekdays: weekdays.length === 7 ? null : [...weekdays].sort((a, b) => a - b), until: end });
      case "monthly": return canonicalSchedule({ type, day, time, until: end });
      case "interval": return canonicalSchedule({ type, minutes, until: end });
    }
  };
  const untilValid = type === "once" || !until.trim() || /^\d{4}-\d{2}-\d{2}$/.test(until.trim());
  const valid = untilValid && (type === "daily" ? !!time && weekdays.length > 0
    : type === "monthly" ? !!time && Number.isInteger(day) && day >= 1 && day <= 31
    : type === "interval" ? Number.isInteger(minutes) && minutes >= 30
    : (baseline?.enabled === false && s0.type === "once" && at === initialAt) || new Date(at).getTime() > Date.now());
  const [busy, setBusy] = useState(false);
  const dirty = title !== (baseline?.title ?? "") || prompt !== (baseline?.prompt ?? "") || notify !== (baseline?.notify ?? true)
    || (baseline?.timeZone ? timeZone !== baseline.timeZone : false)
    || type !== s0.type || time !== ("time" in s0 ? s0.time : "08:00") || at !== initialAt
    || day !== (s0.type === "monthly" ? s0.day : 1) || minutes !== (s0.type === "interval" ? s0.minutes : 120)
    || (type !== "once" && until.trim() !== (s0.type !== "once" && s0.until ? s0.until : ""))
    || [...weekdays].sort().join() !== [...(s0.type === "daily" && s0.weekdays || [1,2,3,4,5,6,7])].sort().join();
  const close = useDraftClose(dirty, busy, onClose);
  const loadLatest = (fresh: ScheduledTask) => {
    const cs = canonicalSchedule(fresh.schedule);
    const freshAt = localInput(cs.type === "once" ? cs.at : Date.now() + 3600_000);
    setBaseline(fresh);
    setTitle(fresh.title);
    setPrompt(fresh.prompt);
    setNotify(fresh.notify);
    setTimeZone(fresh.timeZone ?? browserTz);
    setType(cs.type);
    setTime("time" in cs ? cs.time : "08:00");
    setWeekdays(cs.type === "daily" && cs.weekdays ? cs.weekdays : [1, 2, 3, 4, 5, 6, 7]);
    setDay(cs.type === "monthly" ? cs.day : 1);
    setMinutes(cs.type === "interval" ? cs.minutes : 120);
    setUntil(cs.type !== "once" && cs.until ? cs.until : "");
    setInitialAt(freshAt);
    setAt(freshAt);
    setLatest(null);
    setError(null);
  };
  const save = async (enableNow = false) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setLatest(null);
    try {
      if (baseline) {
        const next = schedule();
        const patch = {
          ...(title !== baseline.title && { title }),
          ...(prompt !== baseline.prompt && { prompt }),
          ...(notify !== baseline.notify && { notify }),
          ...(timeZone && timeZone !== baseline.timeZone && { timeZone }),
          ...(enableNow && !baseline.enabled && { enabled: true }),
          ...((next.type === "once" && s0.type === "once" ? at !== initialAt
            : JSON.stringify(next) !== JSON.stringify(s0)) && { schedule: next }),
        };
        const base = Object.fromEntries(Object.keys(patch).map(k => [k, baseline[k as keyof ScheduledTask]]));
        onSaved(await API.updateTask(baseline.id, { ...patch, base }));
      }
      else onSaved(await API.createTask({ title, prompt, notify, enabled: true, schedule: schedule(), timeZone }));
    } catch (e) {
      if (baseline && e instanceof APIError && e.status === 409) {
        try { setLatest(await API.task(baseline.id)); } catch { /* 保持错误提示 */ }
      }
      setError(errorText(e));
      setBusy(false);
    }
  };
  const pushReady = auth.pushConfigured;

  return (
    <Modal title={baseline ? t("编辑定时任务") : t("新建定时任务")} onClose={close} actions={<>
      <button className="btn ghost" disabled={busy} onClick={close}>{t("取消")}</button>
      {baseline && !baseline.enabled && (
        <button className="btn" disabled={busy || !title.trim() || !prompt.trim() || !valid} onClick={() => void save(true)}>{t("保存并启用")}</button>
      )}
      <button className="btn primary" disabled={busy || !title.trim() || !prompt.trim() || !valid} onClick={() => void save(false)}>{busy ? t("正在保存…") : t("保存")}</button>
    </>}>
      <fieldset className="modal-scroll editor-fields" disabled={busy}>
        {baseline && !baseline.enabled && (
          <p className="hint" style={{ marginTop: 0 }}>{t("该任务当前已停用，直接点「保存」仍会保持停用；如需恢复执行，请点「保存并启用」。")}</p>
        )}
        <label className="field"><span>{t("名称")}</span><input className="input" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("早间新闻")} /></label>
        <label className="field"><span>{t("每次发给助理的内容")}</span><textarea className="textarea" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={t("汇总今天的科技新闻，三条以内")} /></label>
        <div className="field"><span>{t("时间")}</span>
          <div className="segmented schedule-choice">
            {([["daily", t("每天/每周")], ["monthly", t("每月")], ["interval", t("间隔")], ["once", t("一次")]] as const).map(([k, l]) =>
              <button key={k} type="button" aria-pressed={type === k} className={type === k ? "on" : ""} onClick={() => setType(k)}>{l}</button>)}
          </div>
        </div>
        {(type === "daily" || type === "monthly") && (
          <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14, flexWrap: "wrap" }}>
            {type === "monthly" && tx("{input} 日", { input: <input className="input" type="number" min={1} max={31} value={day} onChange={(e) => setDay(Number(e.target.value))} style={{ width: 80 }} /> })}
            <input className="input" type="time" aria-label={t("时间")} value={time} onChange={(e) => setTime(e.target.value)} style={{ width: 130 }} />
            {type === "daily" && (
              <div className="segmented schedule-days">
                {WEEK.map((w, i) => (
                  <button key={w} type="button" aria-pressed={weekdays.includes(i + 1)} className={weekdays.includes(i + 1) ? "on" : ""}
                    onClick={() => setWeekdays(weekdays.includes(i + 1) ? weekdays.filter((x) => x !== i + 1) : [...weekdays, i + 1])}>{w}</button>
                ))}
              </div>
            )}
          </div>
        )}
        {type === "interval" && (
          <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14 }}>
            {tx("每 {input} 分钟（最少 30）", { input: <input className="input" type="number" min={30} step={1} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} style={{ width: 100 }} /> })}
          </div>
        )}
        {type === "once" && <input className="input" type="datetime-local" aria-label={t("时间")} value={at} onChange={(e) => setAt(e.target.value)} style={{ width: 240, marginBottom: 14 }} />}
        {type !== "once" && (
          <label className="field">
            <span>{t("结束日期（可选）")}</span>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input className="input" type="date" value={until} onChange={(e) => setUntil(e.target.value)} style={{ width: 180 }} />
              {until && <button type="button" className="btn ghost sm" onClick={() => setUntil("")}>{t("清除")}</button>}
            </div>
          </label>
        )}
        <div className="hint" style={{ marginBottom: 12, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span>{t("执行时区：{tz}", { tz: timeZone })}</span>
          {browserTz && timeZone !== browserTz && (
            <button type="button" className="btn ghost sm" onClick={() => setTimeZone(browserTz)}>{t("改为当前时区（{tz}）", { tz: browserTz })}</button>
          )}
        </div>
        {!valid && <p className="error-text" role="alert">{t("请检查执行日期、时间或间隔，一次性任务需设在未来。")}</p>}
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}><Toggle label={t("完成后推送到手机")} disabled={busy || !pushReady} checked={pushReady && notify} onChange={setNotify} /><span>{t("完成后推送到手机")}</span></div>
        {!pushReady && <p className="hint" style={{ marginTop: 4 }}>{t("服务器未配置推送密钥，配置后才会推送到手机")}</p>}
        {error && <p role="alert" className="error-text">{error}</p>}
        {latest && (
          <div className="hint" style={{ marginTop: 8, padding: 10, borderRadius: "var(--r-md)", border: "1px solid var(--hairline)", background: "var(--panel)" }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("服务器上的最新版本")}</div>
            <div>{t("名称")}：{latest.title}</div>
            <div>{t("时间")}：{describe(latest.schedule)}{latest.timeZone ? ` · ${latest.timeZone}` : ""}</div>
            <div>{t("状态")}：{latest.enabled ? t("启用") : t("已停用")}</div>
            <div style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>{latest.prompt}</div>
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
              <button type="button" className="btn sm" onClick={() => { setBaseline(latest); setLatest(null); setError(null); }}>{t("保留我的修改并基于最新版保存")}</button>
              <button type="button" className="btn ghost sm" onClick={() => loadLatest(latest)}>{t("载入最新版内容")}</button>
            </div>
          </div>
        )}
      </fieldset>
    </Modal>
  );
}
