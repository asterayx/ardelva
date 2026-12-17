// 定时任务没有人在场时：等确认、等设备不能一直等下去；一次性任务到点时对话正忙也不能直接作废
// 运行：npx tsx --test test/scheduled-wait.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { Runner, SCHEDULED_WAIT_MS, type RunHost } from "../src/runner";
import { TaskService, type TaskHost } from "../src/tasks";
import type { RunRecord, ScheduledTask } from "../src/protocol";

function waitingRun(trigger: "user" | "scheduled", updatedAt: number): RunRecord {
  return {
    convId: "c-" + trigger, state: "waiting_approval", step: 1, tainted: true, status: "", trigger, updatedAt,
    calls: [{ id: "call1", name: "calendar_create", arguments: "{}" }, { id: "call2", name: "get_location", arguments: "{}" }],
    pending: [
      { kind: "approval", callId: "call1", name: "calendar_create", arguments: "{}", detail: "" },
      { kind: "client_tool", callId: "call2", name: "get_location", arguments: "{}" },
    ],
    results: {},
  } as unknown as RunRecord;
}

function runner(runs: RunRecord[]) {
  const saved: RunRecord[] = [], messages: { role: string; text: string }[] = [];
  let scheduled = 0;
  const r = new Runner({
    store: {
      runs: () => runs, run: (id: string) => runs.find((x) => x.convId === id) ?? null,
      saveRun: (x: RunRecord) => { saved.push(structuredClone(x)); },
      upsertMessage: (_: string, m: { role: string; text: string }) => { messages.push(m); },
      runLog: () => null, saveRunLog: () => undefined, config: () => ({ settings: {} }),
    },
    emit: () => undefined, schedule: () => { scheduled += 1; }, lang: () => "zh", userId: () => "U",
  } as unknown as RunHost);
  return { r, saved, messages, scheduled: () => scheduled };
}

test("定时任务等确认超过 30 分钟：未决的调用记为未执行，任务继续收尾", () => {
  const now = Date.now();
  const stale = waitingRun("scheduled", now - SCHEDULED_WAIT_MS - 1000);
  const { r, messages, scheduled } = runner([stale]);
  assert.equal(r.nextWaitExpiry(), stale.updatedAt + SCHEDULED_WAIT_MS);
  r.expireWaiting(now);
  assert.equal(stale.state, "running");
  assert.equal(stale.pending.length, 0);
  assert.equal(scheduled(), 1);
  const results = messages.filter((m) => m.role === "tool").map((m) => m.text);
  assert.equal(results.length, 2);
  assert.match(results[0], /没有人确认/);
  assert.match(results[1], /设备一直不在线/);
});

test("没到期限的定时任务、用户自己发起的任务照常等", () => {
  const now = Date.now();
  const fresh = waitingRun("scheduled", now - 60_000);
  const mine = waitingRun("user", now - SCHEDULED_WAIT_MS * 10);
  const { r, scheduled } = runner([fresh, mine]);
  r.expireWaiting(now);
  assert.equal(fresh.state, "waiting_approval");
  assert.equal(mine.pending.length, 2);
  assert.equal(scheduled(), 0);
  assert.equal(r.nextWaitExpiry(), fresh.updatedAt + SCHEDULED_WAIT_MS);
});

test("一次性任务到点时对话正忙：过几分钟再试，一天之后才放弃", () => {
  const at = Date.UTC(2026, 11, 16, 1, 0);
  const task = { id: "t1", convId: "c1", title: "提醒", prompt: "提醒我开会", enabled: true,
    schedule: { type: "once", at }, nextRunAt: at, lastRunAt: null, lastStatus: null } as unknown as ScheduledTask;
  let busy = true, fired = 0;
  const service = new TaskService({
    store: { dueTasks: (now: number) => (task.enabled && task.nextRunAt != null && task.nextRunAt <= now ? [task] : []), saveTask: () => undefined },
    timeZone: () => "Asia/Shanghai", fire: () => { if (busy) return false; fired += 1; return true; }, emit: () => undefined,
  } as unknown as TaskHost);
  service.fireDue(at + 1000);
  assert.equal(task.enabled, true);
  assert.equal(task.lastStatus, "skipped");
  assert.equal(task.nextRunAt, at + 1000 + 5 * 60_000);
  busy = false;
  service.fireDue(task.nextRunAt!);
  assert.equal(fired, 1);
  assert.equal(task.enabled, false);

  // 一直轮不到：一天后放弃，不再每五分钟醒一次
  const late = { ...task, enabled: true, nextRunAt: at } as ScheduledTask;
  busy = true;
  const stuck = new TaskService({
    store: { dueTasks: () => [late], saveTask: () => undefined },
    timeZone: () => "Asia/Shanghai", fire: () => false, emit: () => undefined,
  } as unknown as TaskHost);
  stuck.fireDue(at + 25 * 3600_000);
  assert.equal(late.enabled, false);
});
