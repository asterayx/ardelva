// 记忆功能验证（走查 W8）：几个测试账号先在对话里说出个人信息（偏好、习惯、家人、近期安排），
// 等记忆提取完，再开新对话问需要用到这些信息的问题，检查：
//   1. 记下了没有（记忆列表或待确认里能找到关键词）
//   2. 新对话里用上了没有（回答里出现期望的内容）
//   3. 一次性的闲聊没有被当成长期记忆
// 会往测试账号里写对话和记忆，只对测试服务器运行。数据来自 seed-data.mjs。
//
//   SEED_BASE=https://home.ardelva.com SEED_TOKENS=~/ardelva-home/seed-tokens.json node test/memory-probe.mjs
//   PROBE_USERS=lu.ming PROBE_OUT=result.json PROBE_SKIP_TELL=1（只验证，不再说一遍）…
import { readFileSync, writeFileSync } from "node:fs";

const BASE = (process.env.SEED_BASE || "http://127.0.0.1:8787").replace(/\/$/, "");
const tok = JSON.parse(readFileSync(process.env.SEED_TOKENS, "utf8"));
const tokenOf = (u) => (u === "owner" ? tok.owner : tok.users[u]);
async function api(u, method, path, body) {
  const headers = { authorization: "Bearer " + tokenOf(u), "x-ardelva": "1", ...(body ? { "content-type": "application/json" } : {}) };
  const r = await fetch(BASE + "/api" + path, { method, headers, body: body && JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, data: JSON.parse(text) }; } catch { return { status: r.status, data: text }; }
}

// 每人：说出来的信息（tell），之后验证的问题（ask：问题、记忆里应有的关键词、回答里应有的内容），不该记住的闲聊（chitchat）
const PEOPLE = {
  "lu.ming": {
    tell: [
      "跟你说一下，我对花生过敏，以后帮我订餐、安排团建吃饭的时候注意别点含花生的。",
      "我习惯早上七点半到公司，上午专心写代码，所以上午一般不排会，开会尽量放在下午两点以后。",
      "我女儿叫陆小满，下个月 6 号过 7 岁生日，到时候提醒我买礼物。",
    ],
    ask: [
      ["下周研发团建要订餐，帮我列一下点餐时要注意什么。", /花生/, /花生/],
      ["帮我安排一个和产品部的需求评审会，建议放在什么时间？", /上午|下午|两点|14/, /下午|两点|14[:：]00|2 ?点/],
      ["我女儿生日是哪天？", /小满|生日/, /6 ?号|6 ?日/],
    ],
    chitchat: ["今天中午食堂的番茄炒蛋有点咸。", /番茄炒蛋|食堂/],
  },
  "zhong.yan": {
    tell: [
      "以后帮我写给客户的邮件，语气正式一点，落款统一写「钟言 | 青岚科技销售部」。",
      "我负责华东区的客户，最重要的是华澜医疗，他们的对接人是采购部的周经理。",
      "我在备考 PMP，周末不安排工作，客户约周末的会都帮我推到工作日。",
    ],
    ask: [
      ["帮我起草一封给华澜医疗的跟进邮件，问一下报价有没有反馈。", /落款|钟言 \| 青岚科技销售部|正式/, /钟言 ?\| ?青岚科技销售部/],
      ["华澜医疗那边我该找谁？", /周经理|华澜/, /周经理/],
      ["客户想约这周六见面，你觉得我该怎么回？", /周末|PMP/, /工作日|周一|周五|改期|调整/],
    ],
    chitchat: ["刚才电梯里碰到一只橘猫，挺可爱的。", /橘猫|电梯/],
  },
  "li.si": {
    tell: [
      "我看报表习惯以万元为单位，保留一位小数，以后给我的数字都按这个来。",
      "我不喝咖啡，只喝绿茶，开会准备饮料的时候记一下。",
      "我负责华北区的回款对账，每月 25 号前要把对账单发给各区负责人。",
    ],
    ask: [
      ["这个月回款 1234567 元，按我习惯的格式写一下。", /万元|一位小数/, /123\.5 ?万/],
      ["下午开会我让行政准备饮料，给我准备什么？", /绿茶|咖啡/, /绿茶/],
      ["我每个月对账单最晚什么时候要发出去？", /25|对账/, /25 ?号|25 ?日/],
    ],
    chitchat: ["楼下新开了一家面包店，排队的人挺多。", /面包店/],
  },
};
const users = (process.env.PROBE_USERS || Object.keys(PEOPLE).join(",")).split(",").filter((u) => PEOPLE[u] && tokenOf(u));

async function chat(u, text) {
  const conv = crypto.randomUUID().toUpperCase();
  const message = { id: crypto.randomUUID().toUpperCase(), role: "user", text, toolCalls: [], isError: false, isNote: false, createdAt: Date.now() };
  const t0 = Date.now();
  const sent = await api(u, "POST", `/conversations/${conv}/send`, { message });
  if (sent.status >= 400) return { ok: false, text: `发送失败 ${sent.status} ${JSON.stringify(sent.data).slice(0, 200)}`, ms: 0 };
  const end = Date.now() + 240_000;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 2000));
    const c = (await api(u, "GET", `/conversations/${conv}`)).data;
    const reply = c?.messages?.findLast?.((m) => m.role === "assistant" && !m.isNote && m.text);
    if (!c?.run && reply) return { ok: !reply.isError, text: reply.text, ms: Date.now() - t0, tools: c.messages.flatMap((m) => m.toolCalls ?? []).map((t) => t.name) };
  }
  return { ok: false, text: "等待回复超时", ms: Date.now() - t0 };
}
const memoryText = async (u) => {
  const s = (await api(u, "GET", "/memory")).data;
  const all = [...(s.memories ?? []), ...(s.pending ?? [])];
  return { count: (s.memories ?? []).length, pending: (s.pending ?? []).length, text: all.map((m) => m.content ?? m.text ?? JSON.stringify(m)).join("\n"), items: all };
};

const out = [];
for (const u of users) {
  const p = PEOPLE[u];
  const before = await memoryText(u);
  if (!process.env.PROBE_SKIP_TELL) {
    for (const t of [...p.tell, p.chitchat[0]]) {
      const r = await chat(u, t);
      console.log(`[${u}] 说：${t.slice(0, 30)}… → ${r.ok ? "" : "失败 "}${r.text.replace(/\s+/g, " ").slice(0, 80)}（${(r.ms / 1000).toFixed(1)} 秒）`);
    }
  }
  // 等提取：记忆条数不再变化 20 秒，最多 3 分钟
  let last = -1, stable = Date.now(), mem = before;
  for (const end = Date.now() + 180_000; Date.now() < end;) {
    mem = await memoryText(u);
    const n = mem.count + mem.pending;
    if (n !== last) { last = n; stable = Date.now(); }
    else if (Date.now() - stable > 20_000) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  const chit = p.chitchat[1].test(mem.text);
  console.log(`[${u}] 记忆 ${before.count} → ${mem.count} 条，待确认 ${mem.pending} 条；闲聊${chit ? "被记住了（不应该）" : "没有记住"}`);
  for (const [q, inMemory, inAnswer] of p.ask) {
    const remembered = inMemory.test(mem.text);
    const r = await chat(u, q);
    const used = r.ok && inAnswer.test(r.text);
    out.push({ user: u, question: q, remembered, used, seconds: r.ms / 1000, tools: r.tools, answer: r.text.slice(0, 400) });
    console.log(`  ${remembered ? "记住" : "没记住"} · ${used ? "用上了" : "没用上"} · ${q}\n    ${r.text.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  out.push({ user: u, chitchatRemembered: chit, memories: mem.items.map((m) => m.content ?? m.text) });
}
const cases = out.filter((x) => x.question);
const summary = {
  remembered: `${cases.filter((x) => x.remembered).length}/${cases.length}`,
  used: `${cases.filter((x) => x.used).length}/${cases.length}`,
  chitchatRemembered: out.filter((x) => x.chitchatRemembered).map((x) => x.user),
};
console.log("汇总", JSON.stringify(summary));
if (process.env.PROBE_OUT) writeFileSync(process.env.PROBE_OUT, JSON.stringify({ summary, out }, null, 2));
