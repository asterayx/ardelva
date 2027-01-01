import { CalAPI, type CalSetup, type EventDraft } from "../lib/calendar";
import { EventDialog, newEventFromDraft } from "./Calendar";
import { useStore } from "../lib/store";
import { useState } from "react";
import { api, auth } from "../lib/api";
import { useTodos, type TaskItem } from "../lib/todo";
import { t } from "../lib/i18n";
import { Modal, errorText } from "./common";
import { stageOf, stages, details, type Stage, type Action } from "../../src/notes/gtd";
import { stamp, wall } from "../../src/calendar/personal";
import { ZonePicker } from "./ZonePicker";
export const labels: Record<Stage, string> = {
  inbox: "收件箱",
  next: "下一步行动",
  waiting: "等待跟进",
  someday: "将来再做",
  reference: "参考资料",
};
export async function organizeTask(task: TaskItem | undefined, fields: Partial<Action>) {
  const block = task?.blockId ?? fields.block ?? crypto.randomUUID();
  await api("POST", "/notes/tasks/organize", { id: task?.noteId, line: task?.line, raw: task?.raw, ...fields, block });
  await useTodos.getState().refresh();
  return block;
}
export function ActionEditor({ task, close }: { task?: TaskItem; close: () => void }) {
  const key = "ardelva.inbox." + auth.userId;
  const [captured] = useState(() => new Date().toISOString());
  const [preview, setPreview] = useState<{ setup: CalSetup; draft: EventDraft }>();
  const [block] = useState(() => crypto.randomUUID());
  const [inbox, setInbox] = useState(() => localStorage.getItem(key) || "Inbox.md");
  const [text, setText] = useState("");
  const [stage, setStage] = useState<Stage>(stageOf(task?.raw ?? "") ?? "next");
  const [attr, setAttr] = useState(() => details(task?.raw ?? ""));
  const [tz, setZone] = useState(
    () => attr.deadline.split("|")[1] || attr.remind.split("|")[1] || Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [suggestion, suggest] = useState("");
  async function clarify() {
    if (!task) return;
    setBusy(true);
    try {
      const r = await api<{ stage: Stage; reason: string; action: string; project: string }>("POST", "/calendar/clarify", {
        text: task.text,
      });
      setStage(r.stage);
      suggest(r.reason + " · " + r.action);
      if (r.project && !attr.project) setAttr({ ...attr, project: r.project });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function plan() {
    if (!task) return;
    setBusy(true);
    setError("");
    try {
      const time = task.raw.match(/@captured\(([^)]+)\)/)?.[1];
      if (!time || !Number.isFinite(Date.parse(time))) throw Error(t("缺少原始时间，请在计划页顶部输入日程"));
      const setup = await CalAPI.setup();
      const { draft } = await api<{ draft: EventDraft }>("POST", "/calendar/draft", {
        text: task.text.replace(/\s#gtd\/\w+/g, ""),
        captured: Date.parse(time),
      });
      setPreview({ setup, draft });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (preview && task)
    return (
      <EventDialog
        value={{ ...newEventFromDraft(preview.draft), task }}
        setup={preview.setup}
        beforeCreate={async () => {
          const fresh = await api<{ tasks: TaskItem[] }>("GET", "/notes/tasks");
          if (!fresh.tasks.some((x) => x.noteId === task.noteId && x.raw === task.raw && x.line === task.line))
            throw Error(t("请刷新后重试"));
        }}
        onClose={() => setPreview(undefined)}
        onDone={() => {
          useStore.setState((s) => ({ calendarVersion: s.calendarVersion + 1 }));
          close();
        }}
      />
    );
  const save = async () => {
    setBusy(true);
    try {
      const exact = (v: string) => (v ? stamp(wall(v.slice(0, 10), v.slice(11, 16), tz), tz) + "|" + tz : "");
      await organizeTask(
        task,
        task
          ? { stage, ...attr, deadline: exact(attr.deadline), remind: exact(attr.remind) }
          : { inbox, text, block, captured },
      );
      if (!task) {
        const todo = useTodos.getState(),
          groups = new Set(todo.closed);
        groups.delete("nodate");
        todo.setClosed(groups);
        try {
          localStorage.setItem(key, inbox);
        } catch {}
      }
      close();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t(task ? "理清待办" : "收集到收件箱")}
      onClose={close}
      actions={
        <button className="btn primary" disabled={busy} onClick={save}>
          {t("保存")}
        </button>
      }
    >
      {!task ? (
        <>
          <label className="field">
            {t("待办")}
            <input autoFocus className="input" value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <label className="field">
            {t("收件箱笔记")}
            <input className="input" value={inbox} onChange={(e) => setInbox(e.target.value)} />
          </label>
        </>
      ) : (
        <>
          <small>
            {task.path} · {task.line + 1}
          </small>
          <p>{task.text}</p>
          <button className="btn sm" disabled={busy} onClick={clarify}>
            {t("将这条待办交给助理分析")}
          </button>
          <button className="btn sm" disabled={busy} onClick={plan}>
            {t("请助理按收集时间预览日程")}
          </button>
          {suggestion && <p>{suggestion}</p>}
          <select className="select" value={stage} onChange={(e) => setStage(e.target.value as Stage)}>
            {stages.map((k) => (
              <option key={k} value={k}>
                {t(labels[k])}
              </option>
            ))}
          </select>
          <ZonePicker label={t("时区")} value={tz} change={setZone} />
          {(
            [
              ["project", "项目", "text"],
              ["deadline", "精确截止时间", "datetime-local"],
              ["follow", "跟进日期", "date"],
              ["remind", "提醒时间", "datetime-local"],
              ["estimate", "预计分钟数", "number"],
              ["context", "情境", "text"],
              ["energy", "精力", "text"],
              ["owner", "负责人", "text"],
            ] as const
          ).map(([k, label, type]) => (
            <label key={k} className="field">
              {t(label)}
              <input
                className="input"
                type={type}
                value={type === "datetime-local" ? attr[k].slice(0, 16) : attr[k]}
                onChange={(e) => setAttr({ ...attr, [k]: e.target.value })}
              />
            </label>
          ))}
        </>
      )}
      {error && <p className="error-text">{error}</p>}
    </Modal>
  );
}
