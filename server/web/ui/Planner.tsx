import { CalendarDays, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { NotesAPI } from "../lib/notes";
import { api } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { CalAPI, type CalSetup, type CalEvent } from "../lib/calendar";
import { addDays, clock, fromYmd, intervalText, startOfWeek, ymd } from "../lib/clock";
import { plainTask, useTodoSync, type TaskItem } from "../lib/todo";
import { useStore } from "../lib/store";
import { EventDialog } from "./Calendar";
import { Toggle, Modal, errorText, toast } from "./common";
import { ZonePicker } from "./ZonePicker";
import { Tables } from "../lib/tables";
import { people, recommend, review, reviewNote, type Person } from "../../src/calendar/planning";
import { details } from "../../src/notes/gtd";
import type { PageEntry } from "../../src/notes/pages";

interface Suggestion {
  start: number;
  end: number;
  task?: TaskItem;
  outside: number[];
}
function incomplete(result: Awaited<ReturnType<typeof CalAPI.events>>, setup: CalSetup) {
  return ("offline" in result && result.offline) || setup.accounts.some(a => a.error) ||
    (result.incomplete && setup.calendars.some(c => c.id === "internal" && c.enabled && c.busy));
}
function busy(events: CalEvent[], setup: CalSetup) {
  return events.filter(
    (e) =>
      !e.allDay &&
      !e.transparent &&
      e.status !== "CANCELLED" &&
      e.selfStatus !== "DECLINED" &&
      setup.calendars.some((c) => c.id === e.calendar && c.enabled && c.busy),
  );
}
export function Planner({ open }: { open: (task: TaskItem) => void }) {
  const [tab, setTab] = useState<"review" | "group" | null>(null);
  return (
    <>
      <div className="plan-tools">
        <button className="btn sm" aria-label={t("今日建议与周回顾")} title={t("今日建议与周回顾")} onClick={() => setTab("review")}>
          <CalendarDays size={17} aria-hidden="true" /><span>{t("今日建议与周回顾")}</span>
        </button>
        <button className="btn sm" aria-label={t("多人排期")} title={t("多人排期")} onClick={() => setTab("group")}>
          <Users size={17} aria-hidden="true" /><span>{t("多人排期")}</span>
        </button>
      </div>
      {tab && <PlanningDialog group={tab === "group"} close={() => setTab(null)} open={open} />}
    </>
  );
}
function PlanningDialog({ group, open, close }: { group: boolean; open: (task: TaskItem) => void; close: () => void }) {
  const { tasks, loaded, error: taskError } = useTodoSync();
  const [saving, setSaving] = useState(false),
    [saved, setSaved] = useState("");
  const [setup, configure] = useState<CalSetup>();
  const [pages, setPages] = useState<PageEntry[]>([]);
  const [exclude, setExclude] = useState<string[]>([]);
  const [tableContacts, setTableContacts] = useState<Person[]>([]);
  const [events, setEvents] = useState<CalEvent[]>([]);
  const [error, fail] = useState(""),
    [ready, setReady] = useState(false);
  const [members, change] = useState<Person[]>([]);
  const [soft, relax] = useState(false),
    [duration, length] = useState(60);
  const [date, select] = useState(() => ymd(group ? Date.now() : startOfWeek(Date.now())));
  const [chosen, choose] = useState<Suggestion>();
  const reportFolder = lang === "zh" ? "回顾/" : "Reviews/";
  const tz = clock().main;
  const from = date ? fromYmd(date) : startOfWeek(Date.now()),
    to = addDays(from, 7);
  useEffect(() => {
    let live = true;
    setReady(false);
    fail("");
    const loadPeopleTable = async (): Promise<Person[]> => {
      if (!group) return [];
      try {
        const { tables } = await Tables.list();
        const tbl = tables.find((t) => /^(人|联系人|people|contacts?)$/i.test(t.name.trim()));
        if (!tbl) return [];
        const nameCol = tbl.columns.find((c) => /^(姓名|名字|名称|人名|name|title)$/i.test(c.name.trim())) ?? tbl.columns[0];
        const tzCol = tbl.columns.find((c) => /^(时区|timezone|tz)$/i.test(c.name.trim()));
        const hoursCol = tbl.columns.find((c) => /^(工作时间|working_hours|hours)$/i.test(c.name.trim()));
        if (!nameCol) return [];
        const res = await Tables.query(tbl.id, { limit: 200 });
        return res.rows.flatMap((row) => {
          const name = String(row.values[nameCol.id] ?? "").trim();
          if (!name) return [];
          return [{
            id: "table:" + row.id,
            name,
            tz: tzCol ? String(row.values[tzCol.id] ?? "").trim() : "",
            hours: hoursCol ? String(row.values[hoursCol.id] ?? "").trim() : "",
          }];
        });
      } catch {
        return [];
      }
    };
    Promise.all([
      CalAPI.setup(),
      api<{ pages: PageEntry[]; exclude?: string[] }>("GET", "/notes/pages"),
      CalAPI.events(from, to, tz),
      loadPeopleTable(),
    ])
      .then(([s, p, r, tc]) => {
        if (!live) return;
        configure(s);
        setEvents(busy(r.events, s));
        setPages(p.pages);
        setExclude(p.exclude ?? []);
        setTableContacts(tc);
        if (incomplete(r, s)) fail(t("部分日历不可用，忙闲信息不完整"));
        else setReady(true);
      })
      .catch((e) => {
        if (live) fail(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [from, to, tz, group]);
  const data = review(tasks, events, from, to, tz, Date.now());
  const pageContacts = people(pages, exclude);
  const contacts = [
    ...pageContacts,
    ...tableContacts.filter((c) => !pageContacts.some((p) => p.name.toLowerCase() === c.name.toLowerCase())),
  ];
  const stalled = pages.filter(
    (p) => p.type === "项目" && !data.actions.some((a) => details(a.raw).project === p.title || a.noteId === p.id),
  );
  async function saveReport() {
    setSaving(true);
    try {
      const path = reportFolder + ymd(from) + ".md";
      const fresh = await api<{ pages: PageEntry[] }>("GET", "/notes/pages");
      const page = fresh.pages.find((p) => p.path === path);
      const old = page ? await NotesAPI.read(page.id) : null;
      if (old && old.note.path !== path) throw Error(t("请刷新后重试"));
      const lines = (items: TaskItem[]) => items.map((x) => plainTask(x.text) + " · " + x.path + " L" + (x.line + 1));
      const content = reviewNote(old?.content ?? "", ymd(from), tz, [
        [t("占用分钟数") + " " + data.minutes, []],
        [t("已完成"), lines(data.completed)],
        [t("下一步行动"), lines(data.actions)],
        [t("收件箱"), lines(data.inbox)],
        [t("等待跟进"), lines(data.waiting)],
        [t("将来再做"), lines(data.later)],
        [t("缺少下一步的项目"), stalled.map((p) => p.path)],
        [t("延期历史未知"), []],
      ]);
      if (content !== old?.content) {
        const r = await NotesAPI.save({ path, id: old?.note.id, baseRev: old?.note.rev ?? 0, content });
        if (r.conflict) throw Error(t("请刷新后重试"));
      }
      setSaved(path);
    } catch (e) {
      fail(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  const list = (label: string, items: TaskItem[]) => (
    <details key={label}>
      <summary>
        {t(label)} · {items.length}
      </summary>
      {items.map((a) => (
        <p key={a.noteId + ":" + a.line}>
          <button
            className="btn sm"
            onClick={() => {
              close();
              open(a);
            }}
          >
            {plainTask(a.text)}
          </button>{" "}
          <small>{a.path}</small>
        </p>
      ))}
    </details>
  );
  const prefs = setup?.prefs;
  const me: Person = {
    id: "me",
    name: t("我"),
    tz,
    hours: prefs?.workStart + "-" + prefs?.workEnd,
    week: prefs?.workDays,
    lunch: prefs?.lunchStart + "-" + prefs?.lunchEnd,
    busy: events,
  };
  const team = [me, ...members];
  const picks: Suggestion[] = [];
  let problem = "";
  if (ready && prefs) {
    try {
      if (group && members.length && members.every((p) => p.tz && p.hours && p.week?.length) && duration > 0)
        picks.push(...recommend(team, Math.max(Date.now(), from), to, duration, soft, prefs.buffer));
      if (!group && Date.now() >= from && Date.now() < to) {
        const end = addDays(fromYmd(ymd(Date.now())), 1);
        const blocks = [...events.map(({ start, end }) => ({ start, end }))];
        const sorted = [...data.actions].sort((a, b) =>
          (details(a.raw).deadline || a.due || "z").localeCompare(details(b.raw).deadline || b.due || "z"),
        );
        for (const task of sorted.slice(0, 30)) {
          const len = Number(details(task.raw).estimate) || 30;
          const slot = recommend([{ ...me, busy: blocks }], Date.now(), end, len, false, prefs.buffer)[0];
          if (slot) {
            picks.push({ ...slot, task });
            blocks.push(slot);
          }
          if (picks.length === 3) break;
        }
      }
    } catch (e) {
      problem = errorText(e);
    }
  }
  async function recheck(s: { start: number; end: number }) {
    const [r, fresh] = await Promise.all([CalAPI.events(s.start, s.end, tz), CalAPI.setup()]);
    if (incomplete(r, fresh)) throw Error(t("部分日历不可用，忙闲信息不完整"));
    if (busy(r.events, fresh).some((x) => x.start < s.end && x.end > s.start))
      throw Error(t("忙闲已变化，请重新排期"));
  }
  async function check(s: Suggestion) {
    try {
      await recheck(s);
      choose(s);
    } catch (e) {
      setReady(false);
      fail(errorText(e));
    }
  }
  if (chosen && setup)
    return (
      <EventDialog
        value={{
          new: true,
          start: chosen.start,
          end: chosen.end,
          title: chosen.task ? plainTask(chosen.task.text) : members.map((m) => m.name || m.tz).join(" · "),
          task: chosen.task,
        }}
        setup={setup}
        beforeCreate={recheck}
        onClose={() => choose(undefined)}
        onDone={() => {
          useStore.setState((s) => ({ calendarVersion: s.calendarVersion + 1 }));
          toast(t("已添加日程"));
          close();
        }}
      />
    );
  return (
    <Modal title={t(group ? "多人排期" : "今日建议与周回顾")} onClose={close} actions={<button className="btn" onClick={close}>{t("关闭")}</button>}>
      <label className="field">
        {t("开始日期")} · {tz}
        <input className="input" type="date" value={date} onChange={(e) => select(e.target.value)} />
      </label>
      <small>
        {ymd(from)} – {ymd(addDays(to, -1))}
      </small>
      {group ? (
        <>
          <label className="field">
            {t("预计分钟数")}
            <input
              className="input"
              type="number"
              min={5}
              max={1440}
              value={duration}
              onChange={(e) => length(+e.target.value)}
            />
          </label>
          <select
            className="select"
            value=""
            onChange={(e) => {
              if (!e.target.value) return;
              const found = contacts.find((p) => p.id === e.target.value);
              change([
                ...members,
                found
                  ? { ...found, hours: found.hours || "09:00-18:00", week: found.week?.length ? found.week : [1, 2, 3, 4, 5] }
                  : { id: crypto.randomUUID(), name: "", tz: "", hours: "09:00-18:00", week: [1, 2, 3, 4, 5] },
              ]);
            }}
          >
            <option value="">{t("添加参与人")}</option>
            <option value="+">{t("手动选择城市")}</option>
            {contacts
              .filter((p) => !members.some((x) => x.id === p.id))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.tz ? `${p.name} · ${p.tz}` : p.name}
                </option>
              ))}
          </select>
          {contacts.length === 0 && (
            <p className="cal-hint">{t("可在知识库中创建「人」页面（或「人」表格）填写时区，或点上方「手动选择城市」。")}</p>
          )}
          {members.map((p, i) => {
            const update = (patch: Partial<Person>) => change(members.map((x) => (x.id === p.id ? { ...x, ...patch } : x)));
            return (
              <div className="field" key={p.id} style={{ minWidth: 0 }}>
                <ZonePicker label={p.name || t("时区")} value={p.tz} change={(tz) => update({ tz })} />
                <label className="field">
                  {t("工作时间")}
                  <input
                    className="input"
                    value={p.hours ?? ""}
                    placeholder="09:00-18:00"
                    onChange={(e) => update({ hours: e.target.value })}
                  />
                </label>
                <label className="field">
                  {t("工作日（周一至周日为 1–7）")}
                  <input
                    className="input"
                    value={p.week?.join(",") ?? ""}
                    onChange={(e) => update({ week: e.target.value.split(",").map(Number) })}
                  />
                </label>
                <button className="btn sm" onClick={() => change(members.filter((_, k) => i !== k))}>
                  {t("移除")}
                </button>
              </div>
            );
          })}
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Toggle checked={soft} onChange={relax} label={t("允许工作时间以外的候选")} />
            <span>{t("允许工作时间以外的候选")}</span>
          </div>
          <p className="cal-hint">{t("他人忙闲和节假日未知。只创建自己的日程，不发送邀请。")}</p>
        </>
      ) : (
        <>
          <p>
            {t("占用分钟数")} · {data.minutes}
          </p>
          <p className="cal-hint">{t("回顾含私人信息，分享前请检查。手写内容请放在自动生成区域外。")}</p>
          <button
            className="btn sm"
            disabled={!date || !loaded || !!taskError || saving || !ready || !!error}
            onClick={saveReport}
          >
            {t("保存周回顾")}
          </button>
          {saved === reportFolder + ymd(from) + ".md" && <p>{saved}</p>}
          {taskError && <p className="error-text">{taskError}</p>}
          {list("已完成", data.completed)}
          {list("收件箱", data.inbox)}
          {list("等待跟进", data.waiting)}
          {list("将来再做", data.later)}
          {list("下一步行动", data.actions)}
          <details>
            <summary>
              {t("缺少下一步的项目")} · {stalled.length}
            </summary>
            {stalled.map((p) => (
              <p key={p.id}>{p.path}</p>
            ))}
          </details>
        </>
      )}
      {(error || problem) && <p className="error-text">{error || problem}</p>}
      {ready &&
        !picks.length &&
        (!group || (members.length > 0 && members.every((p) => p.tz && p.hours && p.week?.length))) && (
          <p>{t("没有符合条件的时间，请检查工作时间和时长")}</p>
        )}
      {picks.map((s) => (
        <section key={s.start}>
          {s.task && <b>{plainTask(s.task.text)}</b>}
          {team.map((m, i) => (
            <p key={m.id}>
              {m.name} {intervalText(s.start, s.end, m.tz)}
              {s.outside[i] > 0
                ? " · " + t("工作时间外（分钟）") + s.outside[i]
                : s.outside[i] < 0
                  ? " · " + t("工作时间未知")
                  : ""}
            </p>
          ))}
          <button className="btn sm" onClick={() => check(s)}>
            {t("检查并安排")}
          </button>
        </section>
      ))}
    </Modal>
  );
}
