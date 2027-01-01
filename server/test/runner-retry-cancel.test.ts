// 重试时带上发起重试的设备的个人库身份；取消任务时放掉内存里流式的那份回复（src/runner.ts）
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Runner, type RunHost } from "../src/runner";
import { newMessage, type ChatMessage, type RunRecord } from "../src/protocol";

function runner(messages: ChatMessage[], runs: RunRecord[] = []) {
  const saved: RunRecord[] = [], pruned = { n: 0 };
  const r = new Runner({
    store: {
      runs: () => runs, run: (id: string) => runs.find((x) => x.convId === id) ?? null,
      messages: () => messages, deleteMessage: (id: string) => { messages.splice(messages.findIndex((m) => m.id === id), 1); },
      saveRun: (x: RunRecord) => { saved.push(structuredClone(x)); }, deleteRun: (id: string) => { runs.splice(runs.findIndex((x) => x.convId === id), 1); },
      upsertMessage: () => undefined, queued: () => [], takeQueued: () => [],
      conversation: () => ({ id: "c", title: "t" }), runLog: () => null, saveRunLog: () => undefined,
      config: () => ({ settings: {}, providers: [] }), pruneRunLogs: () => { pruned.n += 1; },
    },
    emit: () => undefined, schedule: () => undefined, finished: () => undefined, lang: () => "zh", userId: () => "U",
  } as unknown as RunHost);
  return { r, saved, pruned };
}

const failed = () => [newMessage("user", { text: "整理成会议总结，存到我的知识库" }), newMessage("assistant", { text: "请求失败", isNote: true, noteKind: "error" })];

test("重试：带上这台设备的个人库身份，重跑的任务才有本机笔记工具", () => {
  const library = "6f9619ff-8b86-d011-b42d-00c04fc964ff";
  const { r, saved } = runner(failed());
  const res = r.retry("c", library);
  assert.ok("ok" in res && res.ok === true && res.run?.state === "running");
  assert.equal(saved.at(-1)?.localLibraryId, library);
});

test("重试：没给身份（不是本机库的部署、旧客户端）时和发送时一样不带", () => {
  const { r, saved } = runner(failed());
  const res = r.retry("c");
  assert.ok("ok" in res && res.ok === true && res.run?.state === "running");
  assert.equal(saved.at(-1)?.localLibraryId, undefined);
});

test("取消：内存里流到一半的回复放掉（等工具确认时取消也一样）", () => {
  const run = { convId: "c", state: "waiting_client", step: 1, tainted: false, status: "", pending: [], calls: [], results: {}, updatedAt: Date.now(), logId: "L", trigger: "user" } as unknown as RunRecord;
  const { r } = runner([], [run]);
  (r as unknown as { live: Map<string, unknown> }).live.set("c", { messageId: "m", text: "已经流出来的一大段" });
  assert.equal(r.liveCount, 1);
  r.cancel("c");
  assert.equal(r.liveCount, 0);
});

const waiting = () => ({ convId: "c", state: "waiting_client", step: 1, tainted: false, status: "", pending: [], calls: [], results: {}, updatedAt: Date.now(), logId: "L", trigger: "user" }) as unknown as RunRecord;

test("取消：收尾时偶尔顺手清理旧的任务记录，抽中、没抽中都照常取消", () => {
  for (const [roll, expected] of [[0.01, 1], [0.5, 0]] as const) {
    const random = mock.method(Math, "random", () => roll);
    try {
      const { r, pruned } = runner([], [waiting()]);
      (r as unknown as { live: Map<string, unknown> }).live.set("c", { messageId: "m", text: "流到一半" });
      r.cancel("c");
      assert.equal(r.liveCount, 0);
      assert.equal(pruned.n, expected, "随机值 " + roll);
    } finally { random.mock.restore(); }
  }
});
