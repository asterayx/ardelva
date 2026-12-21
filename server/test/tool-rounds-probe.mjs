// 助理多步任务的轮数（测试计划 3.6）：问几个要查多处资料的问题，从运行记录读出每一轮发了几个工具调用、
// 模型和工具各花了多少时间。改系统提示前后各跑一次对比。会往测试账号写对话，只对测试服务器运行。
//
//   SEED_BASE=https://home.ardelva.com SEED_TOKENS=~/ardelva-home/seed-tokens.json node test/tool-rounds-probe.mjs
//   PROBE_REPEAT=3（每个问题问几次）PROBE_OUT=result.json
import { readFileSync, writeFileSync } from "node:fs";

const BASE = (process.env.SEED_BASE || "http://127.0.0.1:8787").replace(/\/$/, "");
const tok = JSON.parse(readFileSync(process.env.SEED_TOKENS, "utf8"));
const REPEAT = Number(process.env.PROBE_REPEAT) || 3;
async function api(u, method, path, body) {
  const headers = { authorization: "Bearer " + tok.users[u], "x-ardelva": "1", ...(body ? { "content-type": "application/json" } : {}) };
  const r = await fetch(BASE + "/api" + path, { method, headers, body: body && JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, data: JSON.parse(text) }; } catch { return { status: r.status, data: text }; }
}

// 走查 M2 的问题，加两个同样要查好几处的
const QUESTIONS = [
  ["zhong.yan", "帮我起草一封给华澜医疗的跟进邮件，问一下报价有没有反馈。"],
  ["zhong.yan", "下周要去拜访华澜医疗，帮我整理一份背景：对接人、之前的报价、最近的沟通。"],
  ["lu.ming", "帮我准备下周研发团建的安排：时间、订餐注意事项、要通知的人。"],
].filter(([u]) => tok.users[u]);

async function ask(u, text) {
  const conv = crypto.randomUUID().toUpperCase();
  const message = { id: crypto.randomUUID().toUpperCase(), role: "user", text, toolCalls: [], isError: false, isNote: false, createdAt: Date.now() };
  const sent = await api(u, "POST", `/conversations/${conv}/send`, { message });
  if (sent.status >= 400) throw new Error(`发送失败 ${sent.status}`);
  for (const end = Date.now() + 300_000; Date.now() < end;) {
    await new Promise((r) => setTimeout(r, 2000));
    const c = (await api(u, "GET", `/conversations/${conv}`)).data;
    if (!c?.run && c?.messages?.some((m) => m.role === "assistant" && !m.isNote && m.text)) break;
  }
  const [head] = (await api(u, "GET", `/runs?convId=${conv}&limit=1`)).data ?? [];
  if (!head) throw new Error("没有运行记录");
  const log = (await api(u, "GET", `/runs/${head.id}`)).data;
  const rounds = (log.stepDetails ?? []).map((s) => s.tools.map((t) => t.name));
  return {
    status: log.status, model: log.model, seconds: +(((log.endedAt ?? Date.now()) - log.startedAt) / 1000).toFixed(1),
    llmSeconds: +(log.llmMs / 1000).toFixed(1), toolSeconds: +(log.toolMs / 1000).toFixed(1),
    rounds, calls: rounds.flat().length, toolRounds: rounds.filter((r) => r.length).length,
  };
}

const out = [];
for (const [u, q] of QUESTIONS) for (let i = 0; i < REPEAT; i++) {
  try {
    const r = await ask(u, q);
    out.push({ user: u, question: q, ...r });
    console.log(`[${u}] ${q.slice(0, 20)}… ${r.seconds} 秒（模型 ${r.llmSeconds}，工具 ${r.toolSeconds}），${r.calls} 次调用分 ${r.toolRounds} 轮：${r.rounds.filter((x) => x.length).map((x) => x.join("+")).join(" → ")}`);
  } catch (e) { console.log(`[${u}] ${q.slice(0, 20)}… 失败：${e.message}`); }
}
const avg = (k) => +(out.reduce((a, r) => a + r[k], 0) / (out.length || 1)).toFixed(1);
console.log(`\n平均 ${avg("seconds")} 秒，${avg("calls")} 次调用，${avg("toolRounds")} 轮`);
if (process.env.PROBE_OUT) writeFileSync(process.env.PROBE_OUT, JSON.stringify(out, null, 2));
