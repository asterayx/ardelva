import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { auth, APIError, saveBlob } from "../lib/api";
import { CalAPI, calendarBlockReason, eventTarget, fmtDay, fmtTime, type CalSetup, type EventDraft } from "../lib/calendar";
import { t } from "../lib/i18n";
import { useStore } from "../lib/store";
import { addPlannedTasks } from "../lib/todo";
import { EventDialog, newEventFromDraft } from "./Calendar";
import { errorText, Modal, toast } from "./common";

type PlanSource = { body: string; validate?: () => void };

// 灵感和计划使用同一次识别、待办写入、日程确认和重试流程。
// 计划在整批完成后清空输入，灵感保留原文，重复点击时跳过已保存的事项。
export function usePlanCapture(read: () => PlanSource | Promise<PlanSource>, onComplete?: () => void) {
  const [setup, setSetup] = useState<CalSetup>();
  const [events, setEvents] = useState<EventDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const [needsModel, setNeedsModel] = useState(false);
  const added = useRef<{source: string; remaining: EventDraft[]} | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  function complete() {
    if (onComplete) {
      added.current = null;
      onComplete();
    }
  }

  async function schedule(refresh = false) {
    if (busy) return;
    let account = auth.userId;
    const current = () => {
      if (!account && auth.userId) account = auth.userId;
      return alive.current && account === auth.userId;
    };
    setBusy(true);
    setNeedsModel(false);
    try {
      const {body, validate} = await read();
      if (!current()) return;
      // Resume an unfinished event preview without writing the same tasks again.
      if (added.current?.source !== body) {
        const result = await CalAPI.inspiration(body);
        if (!current()) return;
        validate?.();
        const tasks = result.kind === "batch" ? result.tasks : result.kind === "task" ? [{text:result.text, due:result.due}] : [];
        const remaining = result.kind === "batch" ? result.events : result.kind === "event" ? [result.draft] : [];
        if (tasks.length) {
          if (tasks.some(item => !item.text)) throw Error(t("未识别到明确的日程或待办"));
          await addPlannedTasks(tasks);
          if (!current()) return;
          toast(tasks.length === 1 ? t("已添加待办") + " · " + tasks[0].text + (tasks[0].due ? " · " + tasks[0].due : "")
            : t("已添加 {n} 条待办", {n:tasks.length}));
        }
        added.current = {source:body, remaining};
        if (!remaining.length) return complete();
      }
      const pending = added.current.remaining;
      if (!pending.length) return toast(t("已添加到计划"));
      if (refresh) await CalAPI.sync();
      if (!current()) return;
      let calendars = await CalAPI.setup();
      if (!current()) return;
      // Recheck pre-upgrade CalDAV rows once. A normal setup read returns
      // immediately, before the background refresh has finished.
      if (!refresh && !calendars.calendars.some(eventTarget) && calendars.calendars.some(c =>
        c.enabled && c.creation == null && calendars.accounts.some(a => a.id === c.account && a.kind === "caldav"))) {
        await CalAPI.sync();
        if (!current()) return;
        calendars = await CalAPI.setup();
      }
      if (!current()) return;
      validate?.();
      setSetup(calendars);
      setEvents(pending);
    } catch (e) {
      if (current() && e instanceof APIError && e.code === "model_required") setNeedsModel(true);
      else if (current()) toast(errorText(e), undefined, { error: true });
    } finally {
      if (current()) setBusy(false);
    }
  }
  const dialogs = <>
    {needsModel && <Modal title={t("自动识别需要模型")} onClose={() => setNeedsModel(false)}
      actions={<Link className="btn primary" href="/settings#providers">{t("设置 → 模型服务商")}</Link>}>
      <p>{t("尚未添加。请先配置模型，然后重新提交。")}</p>
    </Modal>}
    {events.length > 0 && setup && !setup.calendars.some(eventTarget) &&
      <PendingEvents setup={setup} events={events} busy={busy} close={() => setEvents([])} retry={() => void schedule(true)} />}
    {events.length > 0 && setup?.calendars.some(eventTarget) && <EventDialog key={events.length} value={newEventFromDraft(events[0])} setup={setup}
      onClose={() => setEvents([])}
      onDone={() => {
        const remaining = events.slice(1);
        if (added.current) added.current.remaining = remaining;
        setEvents(remaining);
        useStore.setState(s => ({calendarVersion: s.calendarVersion + 1}));
        toast(t("已添加日程"));
        if (!remaining.length) complete();
      }} />}
  </>;
  return {busy, schedule, dialogs};
}

function PendingEvents({setup, events, busy, close, retry}: {
  setup: CalSetup; events: EventDraft[]; busy: boolean; close: () => void; retry: () => void;
}) {
  const [ids] = useState(() => events.map(() => crypto.randomUUID() + "@ardelva"));
  const download = async () => {
    try {
      const {eventsICS} = await import("../../src/calendar/ics");
      const {localParts} = await import("../../src/calendar/time");
      const time = (ms: number) => ({ms, tz:"UTC", local:{...localParts(ms, "UTC"), s:0}});
      const text = eventsICS(events.map((event,i) => ({
        uid: ids[i], title:event.title, location:event.location,
        description:[event.description, event.attendees.length ? t("参与人：{names}", {names:event.attendees.join("、")}) : ""].filter(Boolean).join("\n"),
        start:event.allDay ? {date:event.startDate!} : time(event.start!),
        end:event.allDay ? {date:event.endDate!} : time(event.end!),
      })));
      saveBlob(new Blob([text], {type:"text/calendar;charset=utf-8"}), "Ardelva.ics");
    } catch (e) { toast(errorText(e)); }
  };
  return <Modal title={t("日程尚未写入")} onClose={busy ? () => {} : close} actions={<>
    <button className="btn ghost" disabled={busy} onClick={close}>{t("关闭")}</button>
    <button className="btn" disabled={busy} onClick={download}>{t("下载 .ics")}</button>
    <button className="btn primary" disabled={busy} onClick={retry}>{busy ? t("正在同步…") : t("重试")}</button>
  </>}>
    <p>{calendarBlockReason(setup)} <a href="/settings#calendar" target="_blank" rel="noopener noreferrer">{t("日历设置")}</a></p>
    {events.map((event,i) => <div key={ids[i]}>
      <strong>{event.title}</strong>
      <p className="cal-hint">{event.allDay ? event.startDate : fmtDay(event.start!) + " " + fmtTime(event.start!)}
        {event.location && " · " + event.location}</p>
    </div>)}
    <p className="cal-hint">{t("调整日历权限后可直接重试，也可下载日程文件自行导入。")}</p>
  </Modal>;
}
