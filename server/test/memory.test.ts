import { readAttachmentTool } from "../src/tools/attachments";
// 记忆系统测试：node:sqlite 模拟 SqlStorage，本地 HTTP 服务模拟 /embeddings 和 /rerank，complete() 返回预设的 JSON。
// 运行：npx tsx --test test/memory.test.ts
import { test, before, after } from "node:test";
import { configureNetGuard } from "../src/netguard";
import assert from "node:assert/strict";
import { MemoryService, recallQuery, parseOps, parseTerms, chunkText, KeywordScorer, type MemoryItem } from "../src/memory";
import { withoutCompanyTurns } from "../src/memory/service";
import { retryConfig } from "../src/memory/http";
import { RerankClient } from "../src/memory/retrieval";
import { consolidateSystem, docSummarySystem, chunkContextSystem, extractSystem, vocabSystem } from "../src/memory/prompts";
import { emptyConfig, type Attachment, type ChatMessage, type UserConfig } from "../src/types";
import type { ToolContext } from "../src/tool";
import { fakeSql, startMockServer, type MockServer } from "./memory-helpers";
import { editCandidates, editFixesSystem, parseEditFixes, MAX_EDIT_CANDIDATES } from "../src/memory/speechEdits";

// 测试用本机的模拟服务器
configureNetGuard({ ALLOW_PRIVATE_HOSTS: "localhost,127.0.0.1" });

let mock: MockServer;
before(async () => {
  mock = await startMockServer();
  retryConfig.baseDelayMs = 10;
});
after(async () => { await mock.close(); });

// MARK: 测试环境

function baseConfig(url: string): UserConfig {
  const c = emptyConfig();
  c.providers = [{
    id: "P1", name: "自建", format: "openai", baseURL: `${url}/v1/chat/completions`, model: "qwen", maxTokens: 4096,
    stream: true, extraHeaders: "", anthropicVersion: "", authStyle: "bearer", thinkingSummary: false, effort: "",
    refusalFallback: false, serverWebSearch: false,
  }];
  c.selectedProviderID = "P1";
  c.services = [
    { id: "S-SPEECH", name: "Apple", kind: "appleSpeech", baseURL: "", model: "", language: "", extraHeaders: "" },
    { id: "E1", name: "向量", kind: "openaiEmbedding", baseURL: `${url}/v1/`, model: "qwen3-emb", language: "", extraHeaders: "X-Test: 1" },
    { id: "R1", name: "重排", kind: "rerankAPI", baseURL: `${url}/v1/rerank`, model: "qwen3-rerank", language: "", extraHeaders: "" },
  ];
  c.activeServiceIDs = {};
  return c;
}

type Complete = (system: string, user: string) => string | Promise<string>;

function harness(opts: { config?: (c: UserConfig) => void; sql?: SqlStorage } = {}) {
  const sql = opts.sql ?? fakeSql();
  const config = baseConfig(mock.url);
  opts.config?.(config);
  const secrets: Record<string, string> = { "provider.P1": "pk-123" };
  const notes: { convId: string | null; text: string }[] = [];
  const texts = new Map<string, string>();
  const calls: { system: string; user: string }[] = [];
  let changed = 0;
  const h = {
    sql, config, secrets, notes, texts, calls,
    get changed() { return changed; },
    complete: ((s: string) => (s === vocabSystem ? '{"terms":[]}' : '{"operations":[]}')) as Complete,
    svc: null as unknown as MemoryService,
  };
  h.svc = new MemoryService({
    sql,
    config: () => config,
    secret: async (k) => secrets[k] ?? "",
    complete: async (system, user) => { calls.push({ system, user }); return h.complete(system, user); },
    readText: async (k) => texts.get(k) ?? null,
    note: (convId, text) => { notes.push({ convId, text }); },
    changed: () => { changed++; },
    timeZone: () => "Asia/Shanghai",
  });
  h.svc.init();
  return h;
}

let t0 = Date.now() - 100000;
function msg(role: "user" | "assistant", text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: crypto.randomUUID().toUpperCase(), role, text, toolCalls: [], isError: false, isNote: false,
    createdAt: (t0 += 1000), ...extra,
  };
}

const snapshot = (h: ReturnType<typeof harness>) => h.svc.snapshot();
const memByContent = (h: ReturnType<typeof harness>, s: string): MemoryItem | undefined =>
  snapshot(h).memories.find((m) => m.content.includes(s));

async function http(h: ReturnType<typeof harness>, method: string, sub: string, body?: unknown) {
  const req = new Request(`http://x/api/memory${sub}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
  });
  const res = await h.svc.handleHTTP(req, sub.split("?")[0]);
  return { status: res.status, body: (await res.json()) as any };
}

// MARK: 纯函数

test("parseOps 容忍代码块、过滤非法 op、修正类别", () => {
  const ops = parseOps('好的：\n```json\n{"operations":[{"op":"ADD","content":" 用户喜欢猫 ","category":"宠物","core":true},'
    + '{"op":"merge","id":"x"},{"op":"delete","id":"ab12","reason":"过期"}]}\n```');
  assert.deepEqual(ops, [
    { op: "add", id: null, content: "用户喜欢猫", category: "其他", core: true, reason: null },
    { op: "delete", id: "ab12", content: null, category: null, core: null, reason: "过期" },
  ]);
  assert.equal(parseOps("没有 JSON"), null);
  assert.deepEqual(parseOps('{"operations":[]}'), []);
});

test("parseTerms 去重、去空、限长", () => {
  const terms = parseTerms('```json\n{"terms":["张三","Ardelva","ardelva","  ","小米",42,"一二三四五六七八九十一二三四五六七八九十一"]}\n```');
  assert.deepEqual(terms, ["张三", "Ardelva", "小米"]);
  assert.equal(parseTerms("{}"), null);
});

test("chunkText 按段落切块并重叠", () => {
  const para = (n: number, ch: string) => ch.repeat(n);
  const text = [para(500, "甲"), para(500, "乙"), para(500, "丙"), para(2600, "丁")].join("\n");
  const cs = chunkText(text);
  assert.ok(cs.length >= 4, `chunks=${cs.length}`);
  for (const c of cs) assert.ok([...c].length <= 1200 + 2, `chunk too long: ${[...c].length}`);
  // 相邻块有重叠
  assert.ok(cs[1].startsWith("乙".repeat(10)) || cs[1].includes("甲"));
  assert.deepEqual(chunkText("短文"), ["短文"]);
});

test("KeywordScorer 中文二元组 + IDF", () => {
  assert.deepEqual(KeywordScorer.tokens("我爱Swift编程!"), ["我", "我爱", "swift", "编", "编程"]);
  const s = KeywordScorer.scores("女儿小米", ["用户的女儿叫小米", "用户喜欢咖啡", "小米手机"]);
  assert.ok(s[0] > s[2] && s[2] > s[1] && s[1] === 0);
});

test("recallQuery 带上一轮助理的话和附件名", () => {
  const ms = [msg("user", "你好"), msg("assistant", "你好，我是助理"), msg("assistant", "提示", { isNote: true }),
    msg("user", "看看这个", { attachments: [{ id: "a", kind: "pdf", filename: "合同.pdf", mimeType: "application/pdf" }] })];
  assert.equal(recallQuery(ms), "（上一轮助理说：你好，我是助理）\n看看这个\n附件：合同.pdf");
});

test("空账号召回和维护不建记忆表，首次写入后可跨重启召回", async () => {
  const { svc, sql } = harness();
  const tables = () => sql.exec("PRAGMA table_info(memories)").toArray().length;
  assert.equal(tables(), 0);
  assert.equal((await svc.recall("C", "你好")).memories.length, 0);
  assert.equal(svc.coreSection(), "");
  await svc.runDue();
  await svc.consolidateIfDue();
  assert.equal(svc.nextDueAt(), null);
  assert.equal(svc.nextMaintenanceAt(), null);
  assert.equal(tables(), 0);
  const item = await svc.add("用户喜欢猫", "偏好");
  assert.ok(item && tables() > 0);
  assert.equal(svc.getMemory(item.id)?.content, "用户喜欢猫");
  const restarted = harness({ sql });
  assert.equal(restarted.svc.getMemory(item.id)?.content, "用户喜欢猫");
  await restarted.svc.settled();
});

// MARK: 提取 / 修改记录 / 撤销

test("每轮对话后提取：add → update/delete → 撤销", async () => {
  const h = harness();
  const conv = "CONV-1";
  h.complete = (s) => s === extractSystem ? JSON.stringify({ operations: [
    { op: "add", evidence:"我叫张三", content: "用户名叫张三", category: "个人信息", core: true },
    { op: "add", evidence:"住在杭州西湖区", content: "用户住在杭州西湖区", category: "个人信息" },
  ] }) : '{"operations":[]}';
  const m1 = [msg("user", "我叫张三，住在杭州西湖区"), msg("assistant", "好的，记住了")];
  await h.svc.afterTurn(conv, m1);
  let snap = snapshot(h);
  assert.equal(snap.memories.length, 2);
  const name = memByContent(h, "张三")!;
  const city = memByContent(h, "杭州")!;
  assert.equal(name.core, true);
  assert.equal(city.core, false);
  assert.equal(name.category, "个人信息");
  assert.equal(name.sourceConv, conv);
  assert.match(name.id, /^[0-9a-f]{8}$/);
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0].convId, conv);
  assert.match(h.notes[0].text, /^已更新记忆：新增「用户名叫张三」；新增「用户住在杭州西湖区」（可在 设置 > 记忆 > 修改记录 中撤销）$/);
  const extractInput = h.calls.find((c) => c.system === extractSystem)!.user;
  assert.match(extractInput, /^当前时间：\d{4}-\d\d-\d\d \d\d:\d\d 周./);
  assert.match(extractInput, /## 已有的相关记忆\n（无）/);
  assert.match(extractInput, /## 最近一轮对话\n用户：我叫张三，住在杭州西湖区\n助理：好的，记住了$/);
  const logs1 = h.svc.logs();
  assert.equal(logs1.length, 2);
  assert.equal(logs1[0].batch, logs1[1].batch);
  assert.equal(logs1[0].note, `从对话「我叫张三，住在杭州西湖区」中提取`);
  assert.equal(logs1[0].action, "add");
  // 对话片段也已入库
  assert.equal(snap.conversationChunks, 1);

  // 第二轮：搬家 + 删除名字
  h.calls.length = 0;
  h.complete = (s, u) => {
    if (s !== extractSystem) return '{"operations":[]}';
    assert.ok(u.includes(`[${name.id}]（个人信息，核心，更新于 `), "已有记忆应带 id");
    assert.ok(u.includes(`[${city.id}]`));
    assert.ok(u.includes("## 之前的对话（仅作上下文）\n用户：我叫张三，住在杭州西湖区\n助理：好的，记住了"));
    return JSON.stringify({ operations: [
      { op: "update", id: city.id, evidence:"搬到上海浦东", content: "用户住在上海浦东" },
      { op: "delete", id: name.id, evidence:"别记我的名字", reason: "用户要求忘掉" },
      { op: "update", id: "nonexist", content: "x" },
    ] });
  };
  const m2 = [...m1, msg("user", "我从杭州搬到上海浦东了，另外别记我的名字"), msg("assistant", "好的")];
  await h.svc.afterTurn(conv, m2, "搬家");
  assert.equal(snapshot(h).lastError, null);
  snap = snapshot(h);
  assert.deepEqual(snap.memories.map((m) => m.content), ["用户住在上海浦东"]);
  assert.equal(snap.memories[0].id, city.id);
  assert.match(h.notes[1].text, /修改「用户住在杭州西湖区」→「用户住在上海浦东」；删除「用户名叫张三」/);
  const logs2 = h.svc.logs();
  assert.equal(logs2.length, 4);
  assert.equal(logs2[0].action, "delete");
  assert.equal(logs2[0].note, "从对话「搬家」中提取：用户要求忘掉");
  assert.equal(logs2[1].action, "update");
  assert.equal(logs2[1].before?.content, "用户住在杭州西湖区");
  assert.equal(logs2[1].after?.content, "用户住在上海浦东");

  // 撤销第二批：恢复原样
  const r = await http(h, "POST", "/undo", { batch: logs2[0].batch });
  assert.equal(r.status, 200);
  assert.deepEqual(snapshot(h).memories.map((m) => m.content).sort(), ["用户住在杭州西湖区", "用户名叫张三"].sort());
  assert.ok(memByContent(h, "张三")!.core);
  assert.ok(h.svc.logs().filter((l) => l.batch === logs2[0].batch).every((l) => l.undone));
  // 撤销后向量也补上了
  assert.equal(snapshot(h).indexed, "4/4"); // 2 条记忆 + 2 段对话
  // 撤销第一批：全部删除
  await h.svc.undo(logs1[0].batch);
  assert.equal(snapshot(h).memories.length, 0);
});

test("autoMemory 关闭时不提取；重复内容不新增", async () => {
  const h = harness({ config: (c) => { c.settings.memoryAuto = false; } });
  await h.svc.afterTurn("C", [msg("user", "记住我喜欢猫"), msg("assistant", "好")]);
  assert.equal(h.calls.filter((c) => c.system === extractSystem).length, 0);
  assert.ok(await h.svc.add("用户喜欢猫", "偏好"));
  assert.equal(await h.svc.add("用户喜欢猫", "偏好").then((m) => m?.content), "用户喜欢猫");
  assert.equal(snapshot(h).memories.length, 1);
});

test("confirmMemory：待确认 → 确认 / 拒绝", async () => {
  const h = harness({ config: (c) => { c.settings.memoryConfirm = true; } });
  h.complete = (s) => s === extractSystem ? JSON.stringify({ operations: [
    { op: "add", evidence:"下周五去北京出差", content: "用户下周五去北京出差", category: "计划日程" },
    { op: "add", evidence:"帮我订靠窗", content: "用户喜欢靠窗的座位", category: "偏好" },
  ] }) : '{"operations":[]}';
  await h.svc.afterTurn("C2", [msg("user", "下周五去北京出差，帮我订靠窗"), msg("assistant", "好的")]);
  assert.equal(snapshot(h).memories.length, 0);
  const pending = snapshot(h).pending;
  assert.equal(pending.length, 2);
  assert.equal(pending[0].convID, "C2");
  assert.equal(pending[0].detail, "新增：用户下周五去北京出差");
  assert.equal(h.notes[0].text, "有 2 条记忆等待确认，到 设置 > 记忆 中查看。");

  const ok = await http(h, "POST", `/pending/${pending[0].id}/approve`);
  assert.equal(ok.status, 200);
  const rej = await http(h, "POST", `/pending/${pending[1].id}/reject`);
  assert.equal(rej.status, 200);
  assert.equal((await http(h, "POST", `/pending/${pending[1].id}/reject`)).status, 404);
  const snap = snapshot(h);
  assert.equal(snap.pending.length, 0);
  assert.deepEqual(snap.memories.map((m) => m.content), ["用户下周五去北京出差"]);
  assert.equal(h.svc.logs()[0].note, "确认后保存");
  assert.equal(h.svc.logs()[0].batch, pending[0].batch);
});

test("核心资料最多 20 条", async () => {
  const h = harness();
  const distinct = (i: number) => Array.from({ length: 6 }, (_, k) => String.fromCodePoint(0x4e00 + i * 97 + k * 13)).join("");
  const ops = Array.from({ length: 25 }, (_, i) => ({ op: "add", content: `核心事实${i}：${distinct(i)}`, core: true }));
  await h.svc.apply(ops, undefined, null, "测试");
  const mems = snapshot(h).memories;
  assert.equal(mems.length, 25);
  assert.equal(mems.filter((m) => m.core).length, 20);
  // 已满时 update 设为核心不生效，取消一个后可以
  const nonCore = mems.find((m) => !m.core)!;
  assert.equal(await h.svc.update(nonCore.id, null, null, true), false);
  const core = mems.find((m) => m.core)!;
  assert.equal(await h.svc.update(core.id, null, null, false), true);
  assert.equal(await h.svc.update(nonCore.id, null, null, true), true);
  assert.equal(snapshot(h).memories.filter((m) => m.core).length, 20);
  // 核心资料总在 recall 里
  const r = await h.svc.recall("X", "随便问问");
  assert.equal(r.core.length, 20);
  assert.ok(h.svc.promptSection(r).startsWith("\n\n## 关于用户的核心资料\n- ["));
});

// MARK: 检索

const FACTS = [
  ["用户住在杭州西湖区", "个人信息"],
  ["用户喜欢喝美式咖啡，不加糖", "偏好"],
  ["用户的女儿叫小米，今年五岁", "人际关系"],
  ["用户在一家芯片公司做软件工程师", "工作"],
  ["用户对花生过敏", "健康"],
  ["用户每天早上六点跑步", "习惯"],
];

async function seed(h: ReturnType<typeof harness>) {
  for (const [c, cat] of FACTS) await h.svc.add(c, cat);
  await h.svc.add("用户名叫李雷", "个人信息", true);
}

test("混合检索 + 重排：召回相关记忆，按阈值过滤", async () => {
  const h = harness();
  await seed(h);
  assert.equal(snapshot(h).indexed, "7/7");
  const r = await h.svc.recall("C", "我女儿小米最近喜欢什么");
  assert.equal(r.degraded, null);
  assert.equal(r.core.length, 1);
  assert.ok(r.memories.length >= 1);
  assert.equal(r.memories[0].item.content, "用户的女儿叫小米，今年五岁");
  assert.ok(!r.memories.some((m) => m.item.content.includes("花生")), "重排分数低于 0.1 的不要");
  assert.ok(!r.memories.some((m) => m.item.core), "核心资料不重复出现在相关记忆里");
  const s = h.svc.promptSection(r);
  assert.ok(s.includes("## 关于用户的核心资料\n- ["));
  assert.ok(s.includes("## 可能相关的记忆（按相关度排序）\n- ["));
  assert.ok(s.includes("）用户的女儿叫小米，今年五岁"));
  assert.ok(s.endsWith("需要更多信息时可以用 memory_search。"));
  // 鉴权：服务没有 Key，借用同主机服务商的 Key；附加头部也带上
  assert.equal(mock.state.embedCalls.at(-1)!.auth, "Bearer pk-123");
  assert.equal(mock.state.rerankCalls.at(-1)!.auth, "Bearer pk-123");
  assert.equal(mock.state.rerankCalls.at(-1)!.query, "我女儿小米最近喜欢什么");
  h.secrets["service.E1"] = "sk-own";
  await h.svc.search("咖啡");
  assert.equal(mock.state.embedCalls.at(-1)!.auth, "Bearer sk-own");
  // 没有重排服务时用融合分数
  h.config.services = h.config.services.filter((s) => s.kind !== "rerankAPI");
  const r2 = await h.svc.recall("C", "芯片公司的工作");
  assert.equal(r2.memories[0].item.content, "用户在一家芯片公司做软件工程师");
  assert.ok(r2.memories[0].score > 0 && r2.memories[0].score < 0.05);
});

test("检索每一步有时限：向量、重排服务慢时按时退回关键词 / 融合排序，不等满 60 秒", async () => {
  const h = harness();
  await seed(h);
  mock.state.embedDelayMs = 800;
  mock.state.rerankDelayMs = 800;
  try {
    const t0 = Date.now();
    const { hits, degraded } = await h.svc.search("花生过敏要注意什么", { stageTimeoutMs: { embed: 150, rerank: 150 } });
    assert.ok(Date.now() - t0 < 700, `用了 ${Date.now() - t0} ms`);
    assert.equal(degraded, "向量服务 0.15 秒没有响应，已退回关键词检索；重排服务 0.15 秒没有响应，按融合排序返回");
    assert.equal(hits[0].memory?.content, "用户对花生过敏");
    assert.equal(hits[0].rerank, null);
    // 不给时限时照常等到结果
    const slow = await h.svc.search("花生过敏要注意什么");
    assert.equal(slow.degraded, null);
    assert.ok(slow.hits[0].rerank != null);
  } finally {
    mock.state.embedDelayMs = 0;
    mock.state.rerankDelayMs = 0;
  }
});

test("向量服务不可用时退回关键词检索；重排失败也降级", async () => {
  const h = harness();
  await seed(h);
  mock.state.embedDown = true;
  mock.state.rerankDown = true;
  try {
    const { hits, degraded } = await h.svc.search("花生过敏要注意什么");
    assert.match(degraded!, /^向量服务不可用，已退回关键词检索（HTTP 503/);
    assert.match(degraded!, /；重排服务不可用（HTTP 500/);
    assert.equal(hits[0].memory?.content, "用户对花生过敏");
    assert.equal(hits[0].vector, -1);
    assert.ok(hits[0].keyword > 0);
    assert.equal(hits[0].rerank, null);
    // 不可用期间新增的记忆没有向量，之后补上
    await h.svc.add("用户养了一只橘猫", "其他");
    assert.equal(snapshot(h).indexed, "7/8");
  } finally {
    mock.state.embedDown = false;
    mock.state.rerankDown = false;
  }
  await h.svc.ensureEmbeddings();
  assert.equal(snapshot(h).indexed, "8/8");

  // 完全没配置向量服务
  const h2 = harness({ config: (c) => { c.services = c.services.filter((s) => s.kind !== "openaiEmbedding"); } });
  await seed(h2);
  const r = await h2.svc.recall("C", "跑步");
  assert.equal(r.degraded, "未配置向量服务，只用关键词检索");
  assert.equal(r.memories[0].item.content, "用户每天早上六点跑步");
  // 地址连不上（网络错误）
  const h3 = harness({ config: (c) => { c.services.find((s) => s.id === "E1")!.baseURL = "http://127.0.0.1:1/v1"; } });
  await seed(h3);
  const r3 = await h3.svc.search("咖啡");
  assert.match(r3.degraded!, /向量服务不可用，已退回关键词检索（无法连接到服务/);
  assert.equal(r3.hits[0].memory?.content, "用户喜欢喝美式咖啡，不加糖");
});

test("429/5xx 重试一次", async () => {
  const h = harness();
  mock.state.embedFailOnce = true;
  const n = mock.state.embedCalls.length;
  await h.svc.add("用户喜欢爵士乐", "偏好");
  assert.equal(snapshot(h).indexed, "1/1");
  assert.equal(mock.state.embedCalls.length, n + 1);
});

test("Qwen 模板、MRL 截断、向量签名变化后重建", async () => {
  const h = harness();
  await seed(h);
  const blobLen = () => {
    const r = h.sql.exec<{ n: number }>("SELECT length(embedding) AS n FROM memories LIMIT 1").one();
    return r.n;
  };
  assert.equal(blobLen(), 256 * 4);
  const before = mock.state.embedCalls.length;
  // 改维度 → 签名变化 → 所有向量失效并重算
  h.config.services.find((s) => s.id === "E1")!.dimensions = 64;
  h.config.services.forEach((s) => { s.qwenTemplate = true; });
  assert.equal(snapshot(h).indexed, "0/7");
  await h.svc.idle();
  assert.equal(snapshot(h).indexed, "7/7");
  assert.equal(blobLen(), 64 * 4);
  assert.deepEqual(JSON.parse(h.sql.exec<{ s: string }>("SELECT embed_sig AS s FROM memories LIMIT 1").one().s),
    ["v2","E1",null,h.config.services.find(s=>s.id==="E1")!.baseURL,"openaiEmbedding","qwen3-emb",64,true,"l2"]);
  // 文档不加指令
  assert.ok(!mock.state.embedCalls[before].input[0].startsWith("Instruct:"));
  // 查询加指令
  const r = await h.svc.recall("C", "咖啡口味");
  const q = mock.state.embedCalls.at(-1)!.input[0];
  assert.ok(q.startsWith("Instruct: Given a user's message to a personal assistant, retrieve"));
  assert.ok(q.endsWith("\nQuery:咖啡口味"));
  const rc = mock.state.rerankCalls.at(-1)!;
  assert.ok(rc.query.startsWith(RerankClient.prefix + "<Instruct>: " + RerankClient.instruction + "\n<Query>: 咖啡口味\n"));
  assert.ok(rc.documents.every((d) => d.startsWith("<Document>: ") && d.endsWith(RerankClient.suffix)));
  assert.equal(r.memories[0].item.content, "用户喜欢喝美式咖啡，不加糖");
  // rebuild 接口
  const n = mock.state.embedCalls.length;
  assert.equal((await http(h, "POST", "/rebuild")).status, 202);
  await h.svc.idle();
  assert.ok(mock.state.embedCalls.length > n);
  assert.equal(snapshot(h).indexed, "7/7");
});

// MARK: 知识库

const DOC = [
  "Ardelva 项目季度报告",
  "第一部分：财务。" + "本季度营收为一千二百万元，同比增长百分之三十，毛利率保持稳定。".repeat(18),
  "第二部分：研发。" + "研发团队完成了语音识别模块的重构，识别准确率提升明显。".repeat(18),
  "第三部分：招聘。" + "下季度计划招聘五名后端工程师和两名设计师，预算已经批准。".repeat(18),
].join("\n");

test("个人 RAG 命中后按当前对话附件 ID 核对原文，不串同名文件，不扩大索引", async () => {
  const h = harness();
  const a: Attachment = { id: "draft", filename: "合同.txt", kind: "text", mimeType: "text/plain",
    fileKey: "u/U/att/f/合同.txt", textKey: "u/U/att/f/合同.txt.txt" };
  h.texts.set(a.textKey!, "青岚合同交付计划".repeat(15));
  await h.svc.indexDocument(a, "C");
  const search = h.svc.tools().find(t => t.name === "memory_search")!;
  const ctx = { userId: "U", convId: "C", attachments: () => [a, { ...a, id: "other" }],
    readBlob: async (key: string) => key === a.fileKey ? new TextEncoder().encode("甲".repeat(200050) + "终版标记") : null,
  } as unknown as ToolContext;
  const args = { scope: "documents", query: "青岚合同交付计划" };
  const result = (await search.run!(args, ctx)).text;
  assert.match(result, /read_attachment\(attachment_id="draft"\)/);
  assert.doesNotMatch(result, /终版标记|attachment_id="other"/);
  const recall = await h.svc.recall("C", args.query);
  assert.match(h.svc.recallSection(recall, { convId: "C", uploads: new Set([a.id]) }), /read_attachment/);
  assert.doesNotMatch(h.svc.recallSection(recall, { convId: "C", uploads: new Set() }), /read_attachment/);
  for (const change of [{ convId: "other" }, { userId: "other" }, { attachments: () => [] }])
    assert.doesNotMatch((await search.run!(args, { ...ctx, ...change })).text, /read_attachment/);
  const count = snapshot(h).documents[0].chunks;
  const id = /attachment_id="([^"]+)"/.exec(result)![1];
  assert.match((await readAttachmentTool.run!({ attachment_id: id, query: "终版标记" }, ctx)).text, /第 1 行 .*终版标记/);
  assert.equal(snapshot(h).documents[0].chunks, count);
  await h.svc.indexNote("N", "资料/样本.pdf", "项目交付核对资料".repeat(10));
  assert.match((await search.run!({ ...args, query: "项目交付核对资料" }, ctx)).text, /note_read\(path="资料\/样本.pdf"\)/);
});

test("对话片段和文档入库（上下文增强），检索文档片段", async () => {
  const h = harness();
  h.texts.set("r2/text/att1", DOC);
  let ctxCalls = 0;
  h.complete = (s, u) => {
    if (s === docSummarySystem) { assert.ok(u.startsWith("文档：季度报告.txt\n\n")); return "这是 Ardelva 项目的季度报告。"; }
    if (s === chunkContextSystem) {
      ctxCalls++;
      assert.ok(u.includes("文档概要：这是 Ardelva 项目的季度报告。"));
      return `  这一段属于季度报告的${u.includes("招聘") ? "招聘计划" : "其他部分"}。  `;
    }
    return '{"operations":[]}';
  };
  const att: Attachment = { id: "att1", kind: "text", filename: "季度报告.txt", mimeType: "text/plain", textKey: "r2/text/att1" };
  const img: Attachment = { id: "img1", kind: "image", filename: "a.jpg", mimeType: "image/jpeg", textKey: "nope" };
  const user = msg("user", "帮我看看这份报告", { attachments: [att, img] });
  await h.svc.afterTurn("CONV-D", [user, msg("assistant", "报告显示营收增长三成。"), msg("assistant", "已记住", { isNote: true })]);
  const snap = snapshot(h);
  assert.equal(snap.conversationChunks, 1);
  assert.equal(snap.documents.length, 1);
  const doc = snap.documents[0];
  assert.equal(doc.id, "att1");
  assert.equal(doc.title, "季度报告.txt");
  assert.ok(doc.chunks >= 2);
  assert.equal(ctxCalls, doc.chunks);
  const total = 1 + doc.chunks;
  assert.equal(snap.indexed, `${total}/${total}`);

  // 对话片段内容
  const conv = await h.svc.search("帮我看看这份报告", { scope: "conversations" });
  assert.equal(conv.hits[0].chunk?.id, user.id);
  assert.equal(conv.hits[0].chunk?.content, "用户：帮我看看这份报告（附件：季度报告.txt、a.jpg）\n助理：报告显示营收增长三成。");
  assert.equal(conv.hits[0].chunk?.title, "对话「帮我看看这份报告」");

  // 文档片段：带上下文说明
  const d = await h.svc.search("下季度招聘几个后端工程师", { scope: "documents", limit: 3 });
  assert.ok(d.hits[0].chunk?.content.includes("招聘"));
  assert.equal(d.hits[0].chunk?.context, "这一段属于季度报告的招聘计划。");
  assert.ok(d.hits[0].text.startsWith("季度报告.txt\n这一段属于季度报告的招聘计划。\n"));

  // recall：同一对话的对话片段不带，文档片段带
  const r = await h.svc.recall("CONV-D", "下季度招聘计划是什么");
  assert.ok(r.chunks.length >= 1);
  assert.ok(r.chunks.every((c) => !(c.chunk.source === "conversation" && c.chunk.convID === "CONV-D")));
  assert.ok(h.svc.promptSection(r).includes("来源：文档「季度报告.txt」，"));
  const r2 = await h.svc.recall("OTHER", "这份报告 营收增长");
  assert.ok(r2.chunks.some((c) => c.chunk.source === "conversation"));
  assert.ok(h.svc.promptSection(r2).includes("来源：对话「帮我看看这份报告」，"));

  // 同一附件不重复入库
  const n = ctxCalls;
  await h.svc.afterTurn("CONV-D", [user, msg("assistant", "好")]);
  assert.equal(ctxCalls, n);
  assert.equal(snapshot(h).documents[0].chunks, doc.chunks);

  // 删除对话：只删对话片段
  h.svc.forgetConversation("CONV-D");
  await h.svc.idle();
  assert.equal(snapshot(h).conversationChunks, 0);
  assert.equal(snapshot(h).documents.length, 1);
  // 删除文档
  assert.equal((await http(h, "DELETE", "/documents/att1")).status, 200);
  assert.equal(snapshot(h).documents.length, 0);
  assert.equal(snapshot(h).indexed, "—");
});

test("indexConversations / contextualDocs 关闭", async () => {
  const h = harness({ config: (c) => { c.settings.memoryIndexConversations = false; c.settings.memoryContextualDocs = false; } });
  h.texts.set("k", DOC);
  await h.svc.afterTurn("C", [msg("user", "看看", { attachments: [{ id: "A", kind: "pdf", filename: "r.pdf", mimeType: "application/pdf", textKey: "k" }] }), msg("assistant", "好")]);
  assert.equal(snapshot(h).conversationChunks, 0);
  assert.ok(snapshot(h).documents[0].chunks >= 2);
  assert.equal(h.calls.filter((c) => c.system === chunkContextSystem || c.system === docSummarySystem).length, 0);
  // 短文档也可能只含一条编号，需要进入全文检索
  h.texts.set("short", "很短的文字");
  await h.svc.queueDocument({ id: "B", filename: "s.txt", textKey: "short" });
  assert.equal(snapshot(h).documents.length, 2);
  assert.ok((await h.svc.search("很短的文字", { scope: "documents", localOnly: true })).hits.some(h => h.chunk?.sourceID === "B"));
});

test("backfillConversations 把历史对话逐轮入库", async () => {
  const h = harness();
  assert.equal(h.svc.needsConversationBackfill(), true);
  await h.svc.backfillConversations([{ id: "H1", title: "旧对话", messages: [
    msg("user", "第一问"), msg("assistant", "第一答"), msg("user", "第二问"), msg("assistant", "第二答"),
    msg("user", "不要记住这次测试"), msg("assistant", "好的"),
  ] }]);
  assert.equal(snapshot(h).conversationChunks, 2);
  assert.equal(h.svc.needsConversationBackfill(), false);
  const r = await h.svc.search("第二问", { scope: "conversations" });
  assert.equal(r.hits[0].chunk?.content, "用户：第二问\n助理：第二答");
});

// MARK: 定期整理 / 热词

test("每日整理：合并重复、20 小时内不重复整理；顺便生成热词", async () => {
  const h = harness();
  const items = Array.from({ length: 11 }, (_, i) => `用户的第${i}个习惯：${String.fromCodePoint(0x4e00 + i * 211)}${String.fromCodePoint(0x4e80 + i * 131)}${String.fromCodePoint(0x5000 + i * 71)}`);
  for (const c of items) await h.svc.add(c, "习惯");
  await h.svc.add("李雷喜欢使用 Ardelva", "偏好");
  const mems = snapshot(h).memories;
  const a = mems.find((m) => m.content === items[0])!;
  const b = mems.find((m) => m.content === items[1])!;
  h.complete = (s, u) => {
    if (s === consolidateSystem) {
      assert.ok(u.includes("## 当前的核心资料（供参考）"));
      assert.ok(u.includes("## 待整理的记忆\n["));
      return JSON.stringify({ operations: [
        { op: "update", id: a.id, content: "用户的两个习惯合并" },
        { op: "delete", id: b.id, reason: "重复" },
      ] });
    }
    if (s === vocabSystem) return '{"terms":["李雷","Ardelva"]}';
    return '{"operations":[]}';
  };
  await h.svc.consolidateIfDue();
  await h.svc.idle();
  const consolidateCalls = h.calls.filter((c) => c.system === consolidateSystem).length;
  assert.equal(consolidateCalls, 2); // 两个类别各一组
  const snap = snapshot(h);
  assert.equal(snap.memories.length, 11);
  assert.ok(snap.memories.some((m) => m.content === "用户的两个习惯合并"));
  assert.ok(!snap.memories.some((m) => m.id === b.id));
  assert.equal(snap.status, "整理完成：2 处修改");
  assert.ok(snap.lastConsolidation! > Date.now() - 5000);
  assert.ok(h.svc.logs().slice(0, 2).every((l) => l.note.startsWith("定期整理")));
  assert.deepEqual(snap.vocabulary, ["李雷", "Ardelva"]);
  // 再调用一次：不到 20 小时，不整理；热词刚生成，也不刷新
  await h.svc.consolidateIfDue();
  await h.svc.idle();
  assert.equal(h.calls.filter((c) => c.system === consolidateSystem).length, consolidateCalls);
  assert.equal(h.calls.filter((c) => c.system === vocabSystem).length, 1);
  // 关闭每日整理时不整理
  const h2 = harness({ config: (c) => { c.settings.memoryDailyConsolidate = false; c.settings.speechMemoryHints = false; } });
  for (const c of items) await h2.svc.add(c, "习惯");
  await h2.svc.consolidateIfDue();
  assert.equal(h2.calls.length, 0);
});

test("语音热词：解析、合并自定义词、5 条变化后刷新", async () => {
  const h = harness({ config: (c) => { c.settings.speechCustomWords = "OpenAI，张三; Qwen\n"; } });
  h.complete = (s) => s === vocabSystem ? '```json\n{"terms":["张三","Ardelva","小米"]}\n```' : '{"operations":[]}';
  await seed(h);
  await h.svc.add("张三在小米使用 Ardelva", "人际关系");
  await h.svc.refreshVocabularyIfNeeded();
  assert.deepEqual(h.svc.vocabulary(), ["张三", "Ardelva", "小米"]);
  assert.deepEqual(h.svc.speechHints(), ["OpenAI", "张三", "Qwen", "Ardelva", "小米"]);
  assert.deepEqual(h.svc.speechHints(2), ["OpenAI", "张三"]);
  const vocabInput = h.calls.find((c) => c.system === vocabSystem)!.user;
  assert.ok(vocabInput.startsWith("用户名叫李雷\n"), "核心资料在前");
  // 没有变化：不刷新
  await h.svc.refreshVocabularyIfNeeded();
  assert.equal(h.calls.filter((c) => c.system === vocabSystem).length, 1);
  // 5 条变化：刷新
  await new Promise((r) => setTimeout(r, 5));
  for (let i = 0; i < 5; i++) await h.svc.add(`用户认识第${i}位朋友${String.fromCodePoint(0x6000 + i * 301)}${String.fromCodePoint(0x6100 + i * 17)}`, "人际关系");
  h.complete = (s) => s === vocabSystem ? "无法解析" : '{"operations":[]}';
  await h.svc.refreshVocabularyIfNeeded();
  assert.equal(h.calls.filter((c) => c.system === vocabSystem).length, 2);
  assert.equal(snapshot(h).lastError, "生成语音热词失败：模型输出无法解析");
  assert.deepEqual(h.svc.vocabulary(), ["张三", "Ardelva", "小米"]);
  // 关闭后不给热词
  h.config.settings.speechMemoryHints = false;
  assert.deepEqual(h.svc.speechHints(), []);
  // 热词持久化：新的服务实例从数据库读出
  const svc2 = new MemoryService({
    sql: h.sql, config: () => h.config, secret: async () => "", complete: async () => "", readText: async () => null,
    note: () => {}, changed: () => {}, timeZone: () => "UTC",
  });
  svc2.init();
  assert.deepEqual(svc2.vocabulary(), ["张三", "Ardelva", "小米"]);
  assert.equal(svc2.snapshot().memories.length, 13);
});

// MARK: 工具

test("memory_* 工具", async () => {
  const h = harness();
  await seed(h);
  const tools = h.svc.tools();
  assert.deepEqual(tools.map((t) => t.name), ["memory_search", "memory_save", "memory_update", "memory_delete"]);
  assert.ok(tools.every((t) => t.where === "server"));
  const ctx = { convId: "CT" } as unknown as ToolContext;
  const run = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run!(args, ctx);
  const saved = await run("memory_save", { content: "用户的车是蓝色的特斯拉", category: "其他" });
  const id = /id: ([0-9a-f]{8})/.exec(saved.text)![1];
  assert.equal(h.svc.getMemory(id)?.sourceConv, "CT");
  // 与 iOS 一致：完全相同的内容返回已有的那条；几乎相同（向量相似度 > 0.95）的不保存
  assert.equal((await run("memory_save", { content: "用户的车是蓝色的特斯拉" })).text, `已记住（id: ${id}）`);
  assert.equal((await run("memory_save", { content: "用户的车是蓝色的特斯拉。" })).text, "已有相同的记忆，没有重复保存。");
  const found = await run("memory_search", { query: "特斯拉是什么颜色", scope: "memories", limit: "3" });
  assert.match(found.text, /^\n1\. \[记忆\] \[[0-9a-f]{8}\]（其他，更新于 \d{4}-\d\d-\d\d）用户的车是蓝色的特斯拉\n   相关度：\d\.\d\d/);
  assert.equal((await run("memory_update", { id, content: "用户的车是白色的特斯拉" })).text, "已修改");
  assert.equal((await run("memory_update", { id, content: "用户的车是白色的特斯拉" })).text, "没有找到该记忆，或者内容没有变化");
  assert.equal((await run("memory_delete", { id })).text, "已删除");
  assert.equal((await run("memory_delete", { id })).text, "没有找到该记忆");
  assert.equal((await run("memory_search", { query: "火星基地" })).text, "没有找到相关内容。");
  await assert.rejects(() => run("memory_search", { query: "" }), /query 为空/);
});

// MARK: HTTP

test("HTTP 接口", async () => {
  const h = harness();
  // 新增
  let r = await http(h, "POST", "", { content: "  用户是素食者 ", category: "健康", core: true });
  assert.equal(r.status, 200);
  const item = r.body as MemoryItem;
  assert.equal(item.content, "用户是素食者");
  assert.equal(item.category, "健康");
  assert.equal(item.core, true);
  assert.equal(typeof item.created, "number");
  assert.equal((await http(h, "POST", "", { content: "" })).status, 400);
  r = await http(h, "POST", "", { content: "用户会说日语", category: "不存在的类别" });
  assert.equal(r.body.category, "其他");
  // 列表
  r = await http(h, "GET", "");
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(),
    ["conversationChunks", "coreChars", "documents", "excludedVocabulary", "indexed", "knowledge", "lastConsolidation", "lastError", "memories", "migration", "pending", "speechFixes", "status", "vocabulary"]);
  assert.equal(r.body.memories.length, 2);
  assert.equal(r.body.indexed, "2/2");
  // 修改
  r = await http(h, "PATCH", `/${item.id}`, { content: "用户是严格的素食者", core: false });
  assert.equal(r.status, 200);
  assert.equal(r.body.content, "用户是严格的素食者");
  assert.equal(r.body.core, false);
  assert.ok(r.body.updated >= item.updated);
  assert.equal((await http(h, "PATCH", "/nope0000", { content: "x" })).status, 404);
  // 记录与撤销
  r = await http(h, "GET", "/logs");
  assert.equal(r.body.length, 3);
  assert.equal(r.body[0].action, "update");
  assert.equal(r.body[0].note, "手动修改");
  assert.equal(r.body[0].before.content, "用户是素食者");
  assert.equal(typeof r.body[0].seq, "number");
  assert.equal((await http(h, "POST", "/undo", { batch: r.body[0].batch })).status, 200);
  assert.equal(h.svc.getMemory(item.id)?.content, "用户是素食者");
  assert.equal(h.svc.getMemory(item.id)?.core, true);
  assert.equal((await http(h, "POST", "/undo", {})).status, 400);
  // 搜索
  r = await http(h, "POST", "/search", { query: "日语", scope: "memories", limit: 5 });
  assert.equal(r.status, 200);
  assert.equal(r.body.degraded, null);
  assert.equal(r.body.hits[0].kind, "memory");
  assert.equal(r.body.hits[0].memory.content, "用户会说日语");
  assert.equal(r.body.hits[0].id, `m:${r.body.hits[0].memory.id}`);
  for (const k of ["text", "vector", "keyword", "fused", "rerank", "score"]) assert.ok(k in r.body.hits[0], k);
  // 文档
  h.texts.set("doc-key", DOC);
  r = await http(h, "POST", "/documents", { attachmentId: "AT9", filename: "报告.md", textKey: "doc-key" });
  assert.equal(r.status, 202);
  await h.svc.idle();
  r = await http(h, "GET", "");
  assert.equal(r.body.documents[0].id, "AT9");
  assert.equal(r.body.documents[0].title, "报告.md");
  r = await http(h, "POST", "/search", { query: "招聘后端工程师", scope: "knowledge" });
  assert.equal(r.body.hits[0].kind, "chunk");
  assert.equal(r.body.hits[0].chunk.sourceID, "AT9");
  assert.equal(r.body.hits[0].chunk.source, "document");
  r = await http(h, "POST", "/search", { query: "招聘后端工程师", scope: "memories" });
  assert.ok(r.body.hits.every((x: any) => x.kind === "memory"));
  r = await http(h, "POST", "/documents", { attachmentId: "AT8", filename: "b.md", textKey: "doc-key", wait: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.document.id, "AT8");
  assert.equal((await http(h, "DELETE", "/documents/AT8")).status, 200);
  // 整理 / 热词
  h.complete = (s) => s === vocabSystem ? '{"terms":["日语"]}' : '{"operations":[]}';
  assert.equal((await http(h, "POST", "/vocabulary/refresh")).status, 202);
  assert.equal((await http(h, "POST", "/consolidate")).status, 202);
  await h.svc.idle();
  assert.deepEqual((await http(h, "GET", "")).body.vocabulary, ["日语"]);
  assert.equal(h.calls.filter((c) => c.system === consolidateSystem).length, 2);
  // 删除
  assert.equal((await http(h, "DELETE", `/${item.id}?updated=${h.svc.getMemory(item.id)!.updated}`)).status, 200);
  assert.equal((await http(h, "DELETE", `/${item.id}`)).status, 404);
  // 清空
  assert.equal((await http(h, "POST", "/wipe", { memories: false, knowledge: true })).status, 200);
  r = await http(h, "GET", "");
  assert.equal(r.body.documents.length, 0);
  assert.equal(r.body.memories.length, 1);
  await http(h, "POST", "/wipe", { memories: true, knowledge: false });
  r = await http(h, "GET", "");
  assert.equal(r.body.memories.length, 0);
  assert.deepEqual(r.body.vocabulary, []);
  assert.equal((await http(h, "GET", "/logs")).body.length, 0);
  // 未知路由
  r = await http(h, "GET", "/what/is/this");
  assert.equal(r.status, 404);
  assert.ok(r.body.error);
  assert.equal((await http(h, "PUT", "")).status, 404);
  assert.ok(h.changed > 0);
});

test("下一次整理的时间：没有记忆时不用醒；对账、每日整理按上次的时间往后排", async () => {
  const h = harness();
  assert.equal(h.svc.nextMaintenanceAt(), null);
  await h.svc.add("用户喜欢猫", "偏好");
  const before = Date.now();
  assert.ok(h.svc.nextMaintenanceAt()! <= Date.now()); // 从没对过账：马上
  await h.svc.consolidateIfDue();
  const next = h.svc.nextMaintenanceAt()!;
  assert.ok(next >= before + 19 * 3600_000 && next <= Date.now() + 20 * 3600_000 + 1000, `下一次 ${new Date(next).toISOString()}`);
});

test("语音识别纠错：对话里说的「错 → 对」进待确认，正确写法马上进热词；保存后进纠错表，删除、手动添加", async () => {
  const h = harness();
  h.complete = (s) => s.startsWith(extractSystem)
    ? JSON.stringify({ operations: [], pages: [], speech: [{ wrong: "安德瓦", right: "Ardelva" }] })
    : s === vocabSystem ? '{"terms":[]}' : '{"operations":[]}';
  const user = msg("user", "转写里的 安德瓦 → Ardelva", { context: { note: { id: "N1", path: "会议/2026-12-11 转写.md" } } });
  await h.svc.afterTurn("C", [user, msg("assistant", "好的，已经改了")]);
  // 提取时告诉模型是在哪篇笔记旁边说的
  assert.match(h.calls.find((c) => c.system.startsWith(extractSystem))!.user, /会议\/2026-12-11 转写\.md/);
  const pending = snapshot(h).pending;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, "speech");
  assert.deepEqual(pending[0].op, { op: "speech", content: "安德瓦 → Ardelva" }); // 旧客户端照常显示
  assert.match(pending[0].detail!, /「安德瓦」→「Ardelva」/);
  assert.match(h.notes.at(-1)!.text, /记下了语音识别纠错：「安德瓦」→「Ardelva」/);
  // 待确认时：热词里已经有了，但还不替换
  assert.equal(h.svc.speechHints()[0], "Ardelva");
  assert.deepEqual(h.svc.speechFixes(), []);
  assert.deepEqual(h.svc.allSpeechFixes(), [{ wrong: "安德瓦", right: "Ardelva", confirmed: false }]);
  // 同一对再说一次：不重复
  await h.svc.afterTurn("C", [user, msg("assistant", "好的")]);
  assert.equal(snapshot(h).pending.length, 1);

  assert.ok(await h.svc.approve(pending[0].id));
  assert.equal(snapshot(h).pending.length, 0);
  assert.deepEqual(snapshot(h).speechFixes!.map((f) => [f.wrong, f.right]), [["安德瓦", "Ardelva"]]);
  assert.deepEqual(h.svc.allSpeechFixes().map((f) => f.confirmed), [true]);

  // 接口：手动添加（直接算确认过）、删除
  const post = await h.svc.handleHTTP(new Request("https://x/memory/speech-fixes", { method: "POST", body: JSON.stringify({ wrong: "K8", right: "K8s" }) }), "/speech-fixes");
  assert.equal(post.status, 200);
  assert.deepEqual(h.svc.speechFixes().map((f) => f.wrong), ["安德瓦", "K8"]);
  assert.equal((await h.svc.handleHTTP(new Request("https://x/memory/speech-fixes", { method: "POST", body: JSON.stringify({ wrong: "x", right: "x" }) }), "/speech-fixes")).status, 400);
  assert.equal((await h.svc.handleHTTP(new Request("https://x", { method: "DELETE" }), `/speech-fixes/${encodeURIComponent("安德瓦")}`)).status, 200);
  assert.deepEqual(h.svc.speechFixes().map((f) => f.wrong), ["K8"]);
  assert.equal((await h.svc.handleHTTP(new Request("https://x", { method: "DELETE" }), "/speech-fixes/nope")).status, 404);
});

// 纠错词从对话里提取的条件，逐条覆盖（service.ts afterTurn / extract 的门槛）
test("热词生成：条数和长度上限、全角半角去重、优先级和截断、关闭开关、清空记忆", async () => {
  // 解析：最多 100 个、每个最多 20 个字；大小写、全角半角算同一个词
  const many = Array.from({ length: 101 }, (_, i) => "词" + i);
  assert.equal(parseTerms(JSON.stringify({ terms: many }))!.length, 100);
  assert.equal(parseTerms(JSON.stringify({ terms: many }))!.at(-1), "词99");
  assert.deepEqual(parseTerms('{"terms":["' + "长".repeat(20) + '","' + "长".repeat(21) + '"]}'), ["长".repeat(20)]);
  assert.deepEqual(parseTerms('{"terms":["Ardelva","ＡＲＤＥＬＶＡ","ardelva"," 青岚 "]}'), ["Ardelva", "青岚"]);
  assert.equal(parseTerms('{"words":["x"]}'), null);
  assert.equal(parseTerms("不是 JSON"), null);

  // 识别时的顺序：纠错的正确写法 → 自定义热词 → 自动热词；超过上限时截掉后面的
  const h = harness({ config: (c) => { c.settings.speechCustomWords = "浪潮，HarborLight、青岚"; } });
  await h.svc.add("项目代号 Ardelva，合作方是青岚和 K8s 团队，还有 HarborLight", "工作");
  await h.svc.add("用户在华澜医疗做销售", "工作");
  await h.svc.add("用户的同事叫钟言", "人际关系");
  h.complete = (s) => s === vocabSystem ? '{"terms":["Ardelva","青岚","华澜医疗","钟言"]}' : '{"operations":[]}';
  await h.svc.refreshVocabulary();
  await h.svc.handleHTTP(new Request("https://x/memory/speech-fixes", { method: "POST", body: JSON.stringify({ wrong: "卡八", right: "K8s" }) }), "/speech-fixes");
  assert.deepEqual(h.svc.speechHints(), ["K8s", "浪潮", "HarborLight", "青岚", "Ardelva", "华澜医疗", "钟言"]);
  assert.deepEqual(h.svc.speechHints(3), ["K8s", "浪潮", "HarborLight"]);
  assert.deepEqual(h.svc.speechHints(0), []);

  // 关掉「启用个人热词」：一个热词都不给，但确认过的纠错照常替换，也不再自动生成
  h.config.settings.speechMemoryHints = false;
  assert.deepEqual(h.svc.speechHints(), []);
  assert.deepEqual(h.svc.speechFixes().map((f) => f.right), ["K8s"]);
  const calls = h.calls.length;
  for (let i = 0; i < 6; i++) await h.svc.add("新认识的合作方" + i + "号", "工作");
  await h.svc.refreshVocabularyIfNeeded();
  assert.equal(h.calls.length, calls);
  h.config.settings.speechMemoryHints = true;

  // 清空记忆：自动热词跟着清空；手动加的纠错、自定义热词是用户自己写的，保留
  assert.ok(h.svc.setExcluded("钟言", true));
  h.svc.wipe(true, false);
  assert.deepEqual(h.svc.vocabulary(), []);
  assert.deepEqual(h.svc.speechFixes().map((f) => f.right), ["K8s"]);
  assert.deepEqual(h.svc.speechHints(), ["K8s", "浪潮", "HarborLight", "青岚"]);
});

test("语音识别纠错的提取条件：哪些说法、哪些笔记、哪些轮次会记下，哪些不会", async () => {
  const pair = { wrong: "安德瓦", right: "Ardelva" };
  type Case = [string, string, { path?: string; extra?: Partial<ChatMessage>; settings?: Record<string, unknown>; company?: boolean; untrusted?: boolean; speech?: unknown }, boolean];
  const cases: Case[] = [
    ["提到转写", "转写里的 安德瓦 应该是 Ardelva", {}, true],
    ["提到听写", "刚才听写把 Ardelva 写成了 安德瓦", {}, true],
    ["提到字幕", "字幕里 安德瓦 是 Ardelva", {}, true],
    ["提到录音", "录音里说的 安德瓦 其实是 Ardelva", {}, true],
    ["英文 transcript", "The transcript says 安德瓦 but it should be Ardelva", {}, true],
    ["英文 misheard", "You misheard Ardelva as 安德瓦", {}, true],
    ["英文 transcription", "In the transcription 安德瓦 should be Ardelva", {}, true],
    ["会议记录旁边不提转写", "把 安德瓦 改成 Ardelva", { path: "会议/2026-12-21 周会.md" }, true],
    ["英文会议文件夹", "Change 安德瓦 to Ardelva", { path: "Meetings/2026-12-21 Weekly.md" }, true],
    ["会议记录旁边但说是打字错", "打字把 Ardelva 打成了 安德瓦", { path: "会议/2026-12-21 周会.md" }, false],
    ["提到识别又说是笔误", "识别没问题，是我笔误：安德瓦 → Ardelva", {}, false],
    ["英文 typo", "Dictation is fine, it was a typo: 安德瓦 → Ardelva", {}, false],
    ["灵感旁边不提转写", "把 安德瓦 改成 Ardelva", { path: "灵感/2026-12-21 想法.md" }, true],
    ["英文灵感文件夹", "Change 安德瓦 to Ardelva", { path: "Inspiration/2026-12-21 Idea.md" }, true],
    ["设置里改过的会议文件夹", "把 安德瓦 改成 Ardelva", { path: "工作/会议/2026-12-21 周会.md", settings: { notesMeetingFolder: "工作/会议" } }, true],
    ["名字只是开头像会议文件夹", "把 安德瓦 改成 Ardelva", { path: "会议室预订.md" }, false],
    ["普通笔记旁边不提转写", "把 安德瓦 改成 Ardelva", { path: "笔记/随手记.md" }, false],
    ["没在笔记旁边也不提转写", "把 安德瓦 改成 Ardelva", {}, false],
    ["关了自动记忆", "转写里的 安德瓦 应该是 Ardelva", { settings: { memoryAuto: false } }, false],
    ["分享进来的消息", "转写里的 安德瓦 应该是 Ardelva", { extra: { fromShare: true } }, false],
    ["定时任务", "转写里的 安德瓦 应该是 Ardelva", { extra: { origin: "scheduled" } }, false],
    ["要求不要记住", "不要记住这次：转写里的 安德瓦 应该是 Ardelva", {}, false],
    ["这轮用了企业检索", "转写里的 安德瓦 应该是 Ardelva", { company: true }, false],
    ["外部输入", "转写里的 安德瓦 应该是 Ardelva", { untrusted: true }, false],
    ["模型改了大小写，和原话对不上", "转写里的 安德瓦 应该是 Ardelva", { speech: [{ wrong: "安德瓦", right: "ARDELVA" }] }, false],
    ["模型只给了一半在原话里", "转写里的 安德瓦 应该改一下", {}, false],
    ["speech 不是数组", "转写里的 安德瓦 应该是 Ardelva", { speech: "安德瓦 → Ardelva" }, false],
    ["条目缺字段或不是字符串", "转写里的 安德瓦 应该是 Ardelva", { speech: [{ wrong: "安德瓦" }, { wrong: 1, right: 2 }, null] }, false],
    ["错的和对的一样", "转写里的 Ardelva 应该是 Ardelva", { speech: [{ wrong: "Ardelva", right: "Ardelva" }] }, false],
  ];
  for (const [name, text, o, expected] of cases) {
    const h = harness({ config: (c) => Object.assign(c.settings, o.settings ?? {}) });
    h.complete = (s) => s.startsWith(extractSystem)
      ? JSON.stringify({ operations: [], pages: [], speech: o.speech ?? [pair] })
      : s === vocabSystem ? '{"terms":[]}' : '{"operations":[]}';
    const user = msg("user", text, { ...(o.path ? { context: { note: { id: "N1", path: o.path } } } : {}), ...o.extra });
    const reply = o.company
      ? [msg("assistant", "", { toolCalls: [{ id: "k", name: "company_search", arguments: "{}" }] } as Partial<ChatMessage>), msg("assistant", "好的")]
      : [msg("assistant", "好的，记下了")];
    await h.svc.afterTurn("C", [user, ...reply], undefined, { untrusted: !!o.untrusted });
    const got = h.svc.allSpeechFixes();
    assert.equal(got.length > 0, expected, `${name}：${JSON.stringify(got)}`);
    if (expected) assert.deepEqual(got, [{ wrong: "安德瓦", right: "Ardelva", confirmed: false }], name);
  }
});

test("语音识别纠错：同一个错词换了新写法、拒绝后再说、多对一起说、模型出错", async () => {
  const h = harness();
  let speech: unknown = [{ wrong: "安德瓦", right: "Ardelva" }];
  let fail = false;
  h.complete = (s) => {
    if (!s.startsWith(extractSystem)) return s === vocabSystem ? '{"terms":[]}' : '{"operations":[]}';
    if (fail) throw new Error("模型服务 503");
    return typeof speech === "string" ? speech : JSON.stringify({ operations: [], pages: [], speech });
  };
  const say = (t: string) => h.svc.afterTurn("C", [msg("user", t), msg("assistant", "好的")]);
  await say("转写里的 安德瓦 应该是 Ardelva");
  const first = snapshot(h).pending[0];
  assert.ok(await h.svc.approve(first.id));
  // 同一个错词说成另一个写法：再进一条待确认；确认过的仍然生效
  speech = [{ wrong: "安德瓦", right: "ARDELVA" }];
  await say("转写里的 安德瓦 应该是大写的 ARDELVA");
  assert.deepEqual(h.svc.speechFixes().map((f) => f.right), ["Ardelva"]);
  assert.deepEqual(h.svc.allSpeechFixes().map(({ wrong, right, confirmed }) => ({ wrong, right, confirmed })), [{ wrong: "安德瓦", right: "Ardelva", confirmed: true }]);
  assert.equal(snapshot(h).pending.length, 1);
  // 热词不分大小写去重：两种写法只占一个位置
  assert.equal(h.svc.speechHints().filter((w) => w.toLowerCase() === "ardelva").length, 1);
  // 确认新写法：替换旧的，同一个错词只留一条
  assert.ok(await h.svc.approve(snapshot(h).pending[0].id));
  assert.deepEqual(h.svc.speechFixes().map((f) => [f.wrong, f.right]), [["安德瓦", "ARDELVA"]]);
  // 删掉后再说一次：会重新进待确认（不记拒绝）
  assert.equal((await h.svc.handleHTTP(new Request("https://x", { method: "DELETE" }), `/speech-fixes/${encodeURIComponent("安德瓦")}`)).status, 200);
  await say("转写里的 安德瓦 应该是大写的 ARDELVA");
  assert.equal(snapshot(h).pending.length, 1);
  assert.ok(h.svc.reject(snapshot(h).pending[0].id));
  assert.deepEqual(h.svc.allSpeechFixes(), []);
  // 一句话里说几对：都进待确认，各自确认；同一批里同一个错词只留第一对
  speech = [{ wrong: "青兰", right: "青岚" }, { wrong: "卡八", right: "K8s" }, { wrong: "青兰", right: "清澜" }];
  await say("录音转写里 青兰 是 青岚，卡八 是 K8s，不是清澜");
  assert.deepEqual(h.svc.allSpeechFixes().map((f) => [f.wrong, f.right]), [["青兰", "青岚"], ["卡八", "K8s"]]);
  // 模型出错或输出不是 JSON：不留下半截记录，之后照常工作
  const before = snapshot(h).pending.length;
  fail = true;
  await say("转写里的 安德瓦 应该是 Ardelva").catch(() => undefined);
  fail = false;
  speech = "抱歉，我没法输出 JSON";
  await say("转写里的 安德瓦 应该是 Ardelva").catch(() => undefined);
  assert.equal(snapshot(h).pending.length, before);
  speech = [{ wrong: "安德瓦", right: "Ardelva" }];
  await say("转写里的 安德瓦 应该是 Ardelva");
  assert.equal(snapshot(h).pending.length, before + 1);
});

test("手动修改里的识别纠错：只挑短词替换，重写、加删段落、标点、数字、改动太多都不算", () => {
  const pairs = (a: string, b: string) => editCandidates(a, b).map((c) => [c.removed, c.added]);
  // 中文按改动的字，模型再扩成整个词；英文、数字按整个词
  assert.deepEqual(pairs("今天和华南医疗的张总开会。", "今天和华澜医疗的张总开会。"), [["南", "澜"]]);
  assert.deepEqual(pairs("我们用 Ardleva 做知识库", "我们用 Ardelva 做知识库"), [["Ardleva", "Ardelva"]]);
  assert.deepEqual(pairs("阿德尔瓦的方案不错", "Ardelva的方案不错"), [["阿德尔瓦", "Ardelva"]]);
  assert.deepEqual(pairs("会上 Lunch 说了算力", "会上浪潮说了算力"), [["Lunch", "浪潮"]]);
  // 上下文交给模型：改前、改后各带一段
  const [c] = editCandidates("今天和华南医疗的张总开会。", "今天和华澜医疗的张总开会。");
  assert.ok(c.before.includes("华南医疗") && c.after.includes("华澜医疗"));
  // 不算的
  assert.deepEqual(pairs("第一行\n第二行", "第一行\n第二行\n新加的一段"), [], "加段落");
  assert.deepEqual(pairs("第一行\n第二行\n第三行", "第一行\n第三行"), [], "删段落");
  assert.deepEqual(pairs("好的，我们下周见", "好的。我们下周见！"), [], "只改标点");
  assert.deepEqual(pairs("hello world", "Hello World"), [], "只改大小写");
  assert.deepEqual(pairs("预算是 100 万", "预算是 120 万"), [], "数字");
  assert.deepEqual(pairs("一样", "一样"), []);
  assert.deepEqual(pairs("整句话完全换掉了，意思也已经完全不一样了", "这是另外一句非常长的新内容，和原来的那句没有关系"), [], "长段改写");
  // 同一处替换改了很多遍：算一处
  const same = Array.from({ length: MAX_EDIT_CANDIDATES + 1 }, (_, i) => `第${i}行 甲方`).join("\n");
  assert.deepEqual(pairs(same, same.replace(/甲/g, "乙")), [["甲", "乙"]]);
  const many = Array.from({ length: MAX_EDIT_CANDIDATES + 1 }, (_, i) => `第${i}行 w${i}a`).join("\n");
  assert.deepEqual(pairs(many, many.replace(/a$/gm, "b")), [], "改动太多当成重写");
  const lines = Array.from({ length: 60 }, (_, i) => `行${i}`);
  assert.deepEqual(pairs(lines.join("\n"), lines.map((l) => l + "改").join("\n")), [], "改了很多行");
  // 模型的回答：必须真在改前、改后里，包含改动的字，至少两个字
  const cands = editCandidates("今天和华南医疗的张总开会。", "今天和华澜医疗的张总开会。");
  const fixes = (out: unknown) => parseEditFixes(JSON.stringify(out), cands)?.map((f) => [f.wrong, f.right]);
  assert.deepEqual(fixes({ fixes: [{ wrong: "华南医疗", right: "华澜医疗" }] }), [["华南医疗", "华澜医疗"]]);
  assert.deepEqual(fixes({ fixes: [{ wrong: "南", right: "澜" }] }), [], "单个字到处替换会出错");
  assert.deepEqual(fixes({ fixes: [{ wrong: "北京", right: "南京" }] }), [], "原文里没有");
  assert.deepEqual(fixes({ fixes: [{ wrong: "张总", right: "王总" }] }), [], "不包含改动的字");
  assert.deepEqual(fixes({ fixes: [] }), []);
  assert.equal(parseEditFixes("抱歉", cands), null);
});

test("手动修改里的识别纠错：会议、灵感笔记接连几次修改合成一段，停手后交模型判断，进待确认", async () => {
  const h = harness();
  h.svc.speechEditDelayMs = 0;
  let answer: unknown = { fixes: [{ wrong: "华南医疗", right: "华澜医疗" }] };
  let fail = false;
  h.complete = (s) => {
    if (s === editFixesSystem) { if (fail) throw new Error("模型服务 503"); return typeof answer === "string" ? answer : JSON.stringify(answer); }
    return s === vocabSystem ? '{"terms":[]}' : '{"operations":[]}';
  };
  const asked = () => h.calls.filter((c) => c.system === editFixesSystem);
  const meeting = "会议/2026-12-21 华澜周会.md";
  const v0 = "# 周会\n\n今天和华南医疗的张总开会，讨论预算。\n", v1 = v0.replace("华南", ""), v2 = v0.replace("华南", "华澜");
  // 别的笔记不看
  h.svc.noteEdited("N0", "笔记/随手记.md", v0, v2);
  await h.svc.runDue();
  assert.equal(asked().length, 0);
  // 输入法分两次保存（先删后打）：接成一段比较
  h.svc.noteEdited("N1", meeting, v0, v1);
  h.svc.noteEdited("N1", meeting, v1, v2);
  await h.svc.runDue();
  assert.equal(asked().length, 1);
  assert.match(asked()[0].user, /华南医疗/);
  assert.match(asked()[0].user, /华澜医疗/);
  assert.deepEqual(h.svc.allSpeechFixes().map(({ wrong, right, confirmed }) => [wrong, right, confirmed]), [["华南医疗", "华澜医疗", false]]);
  assert.equal(snapshot(h).pending[0].kind, "speech");
  // 正确写法马上进热词；处理过的不再处理
  assert.ok(h.svc.speechHints().includes("华澜医疗"));
  await h.svc.runDue();
  assert.equal(asked().length, 1);
  // 同一对已经在等确认：不重复
  h.svc.noteEdited("N2", "灵感/2026-12-21 想法.md", "去华南医疗拜访", "去华澜医疗拜访");
  await h.svc.runDue();
  assert.equal(snapshot(h).pending.length, 1);
  // 只改措辞（模型说不是）：不记
  answer = { fixes: [] };
  h.svc.noteEdited("N3", meeting, "大家觉得可以", "大家认为可以");
  await h.svc.runDue();
  assert.equal(snapshot(h).pending.length, 1);
  // 重写、加段落：不调模型
  const n = asked().length;
  h.svc.noteEdited("N3", meeting, "第一段", "第一段\n\n新写的一大段总结");
  await h.svc.runDue();
  assert.equal(asked().length, n);
  // 中间别处改过（接不上）：之前攒的一段先处理，这次另起
  answer = { fixes: [{ wrong: "青兰", right: "青岚" }] };
  h.svc.speechEditDelayMs = 60_000;
  h.svc.noteEdited("N4", meeting, "青兰项目", "青岚项目");
  h.svc.noteEdited("N4", meeting, "助理加了一行\n青岚项目", "助理加了一行\n青岚项目二期");
  await h.svc.idle();
  assert.ok(h.svc.allSpeechFixes().some((f) => f.wrong === "青兰"));
  h.svc.speechEditDelayMs = 0;
  // 模型出错、输出不是 JSON：记下错误，不留半截
  const before = snapshot(h).pending.length;
  fail = true;
  h.svc.noteEdited("N5", meeting, "卡八集群", "K8s集群");
  await h.svc.runDue();
  fail = false;
  answer = "抱歉";
  h.svc.noteEdited("N5", meeting, "卡八集群", "K8s集群");
  await h.svc.runDue();
  assert.equal(snapshot(h).pending.length, before);
  assert.match(h.svc.snapshot().lastError ?? "", /识别纠错/);
  // 关了自动记忆：不学
  h.config.settings.memoryAuto = false;
  answer = { fixes: [{ wrong: "卡八", right: "K8s" }] };
  h.svc.noteEdited("N5", meeting, "卡八集群", "K8s集群");
  await h.svc.runDue();
  assert.equal(snapshot(h).pending.length, before);
});

test("拒绝过的识别纠错不再提：对话里再说也不提；亲手又改一次、手动添加、确认时解除；清空记忆时清掉", async () => {
  const h = harness();
  h.svc.speechEditDelayMs = 0;
  h.complete = (s) => s === editFixesSystem ? JSON.stringify({ fixes: [{ wrong: "安德瓦", right: "Ardelva" }] })
    : s.startsWith(extractSystem) ? JSON.stringify({ operations: [], pages: [], speech: [{ wrong: "安德瓦", right: "Ardelva" }] })
    : s === vocabSystem ? '{"terms":[]}' : '{"operations":[]}';
  const say = () => h.svc.afterTurn("C", [msg("user", "转写里的 安德瓦 应该是 Ardelva"), msg("assistant", "好的")]);
  await say();
  assert.ok(h.svc.reject(snapshot(h).pending[0].id));
  assert.deepEqual(h.svc.rejectedSpeechFixes().map((f) => [f.wrong, f.right]), [["安德瓦", "Ardelva"]]);
  // 对话里再说：不提，也不进热词
  await say();
  assert.equal(snapshot(h).pending.length, 0);
  assert.ok(!h.svc.speechHints().includes("Ardelva"));
  // 同一个错词换一个写法：不是同一对，照常提
  h.complete = (s) => s.startsWith(extractSystem) ? JSON.stringify({ operations: [], pages: [], speech: [{ wrong: "安德瓦", right: "ARDELVA" }] })
    : s === editFixesSystem ? JSON.stringify({ fixes: [{ wrong: "安德瓦", right: "Ardelva" }] }) : '{"operations":[]}';
  await h.svc.afterTurn("C", [msg("user", "转写里的 安德瓦 应该是 ARDELVA"), msg("assistant", "好的")]);
  assert.equal(snapshot(h).pending.length, 1);
  assert.ok(h.svc.reject(snapshot(h).pending[0].id));
  // 亲手在会议记录里又改了一次：解除，重新提
  h.svc.noteEdited("N1", "会议/周会.md", "安德瓦的方案", "Ardelva的方案");
  await h.svc.runDue();
  assert.deepEqual(h.svc.allSpeechFixes().map((f) => [f.wrong, f.right]), [["安德瓦", "Ardelva"]]);
  assert.deepEqual(h.svc.rejectedSpeechFixes().map((f) => f.right), ["ARDELVA"]);
  // 手动添加（或确认）拒绝过的：解除
  assert.equal((await http(h, "POST", "/speech-fixes", { wrong: "安德瓦", right: "ARDELVA" })).status, 200);
  assert.deepEqual(h.svc.rejectedSpeechFixes(), []);
  // 清空记忆：拒绝记录一起清掉
  h.svc.reject(snapshot(h).pending[0].id);
  assert.equal(h.svc.rejectedSpeechFixes().length, 1);
  h.svc.wipe(true, false);
  assert.deepEqual(h.svc.rejectedSpeechFixes(), []);
});

test("在会议记录旁边说「把 X 改成 Y」也算语音识别纠错（不用提「转写」）；别的笔记旁边不算", async () => {
  const h = harness();
  h.complete = (s) => s.startsWith(extractSystem)
    ? JSON.stringify({ operations: [], pages: [], speech: [{ wrong: "Lunch", right: "浪潮" }] })
    : s === vocabSystem ? '{"terms":[]}' : '{"operations":[]}';
  const at = (path: string) => msg("user", "把 Lunch 改成 浪潮", { context: { note: { id: "N1", path } } });
  await h.svc.afterTurn("A", [at("笔记/随手记.md"), msg("assistant", "好的，已经改了")]);
  assert.equal(snapshot(h).pending.length, 0);
  await h.svc.afterTurn("B", [at("会议/2026-12-21 会议 02.03.md"), msg("assistant", "好的，已经改了")]);
  assert.match(h.calls.filter((c) => c.system.startsWith(extractSystem)).at(-1)!.user, /这篇是会议记录/);
  assert.deepEqual(snapshot(h).pending.map((p) => p.kind), ["speech"]);
  assert.deepEqual(h.svc.allSpeechFixes(), [{ wrong: "Lunch", right: "浪潮", confirmed: false }]);
});

test("抽取遵守不记忆指令，忽略过期、错日期、敏感内容和批内重复", async () => {
  const h = harness();
  h.complete = () => JSON.stringify({ operations: [
    { op:"add", evidence:"我住在苏州", content:"用户住在苏州" }, { op:"add", evidence:"我住在苏州", content:"用户住在苏州。" },
    { op:"add", evidence:"我住在苏州", content:"用户密码是 abc" }, { op:"add", evidence:"我住在苏州", content:"已过期", expires:"2020-01-01" },
    { op:"add", evidence:"我住在苏州", content:"时间不明", expires:"not-a-date" },
  ] });
  await h.svc.afterTurn("T", [msg("user","不要记住这次对话"), msg("assistant","好的")]);
  assert.equal(h.calls.length, 0);
  await h.svc.afterTurn("T", [msg("user","我住在苏州"), msg("assistant","好的")]);
  assert.deepEqual(snapshot(h).memories.map(m => m.content), ["用户住在苏州"]);
});
test("热词必须有有效来源，删除后立即消失；普通打字修正、臆造的纠错和外部输入不进入热词", async () => {
  const h = harness();
  h.complete = s => s === vocabSystem ? '{"terms":["青岚","虚构词"]}' :
    JSON.stringify({operations:[], speech:[{ wrong:"青兰", right:"青岚" },{wrong:"错词",right:"臆造"}]});
  await h.svc.add("项目叫青岚", "其他");
  await h.svc.refreshVocabulary();
  assert.deepEqual(h.svc.vocabulary(), ["青岚"]);
  await h.svc.delete(memByContent(h, "青岚")!.id);
  assert.deepEqual(h.svc.speechHints(), []);
  for (const [q, untrusted] of [["打字把青岚写成青兰", false], ["转写青兰改成青岚", true], ["语音里有别的错字", false]] as const)
    await h.svc.afterTurn("T", [msg("user", q), msg("assistant", "青兰 → 青岚")], undefined, { untrusted });
  assert.equal(snapshot(h).pending.length, 0);
});

test("自动记忆须有本轮用户原话；助理和历史中的猜测不能作依据",async()=>{
  const h=harness();
  h.complete=()=>JSON.stringify({operations:[
    {op:"add",content:"用户住在温州",evidence:"住在温州"},
    {op:"add",content:"用户是记者",evidence:"我是记者"},
    {op:"add",content:"用户曾住在东京"},
    {op:"add",content:"用户喜欢看原文",evidence:"喜欢看原文"},
  ]});
  await h.svc.afterTurn("E",[msg("user","我是记者"),msg("assistant","了解"),msg("user","我喜欢看原文"),msg("assistant","你住在温州")]);
  assert.deepEqual(snapshot(h).memories.map(x=>x.content),["用户喜欢看原文"]);
});

test("排除自动热词跨重启和重新生成保留，手动来源独立，恢复时仍须有有效来源", async () => {
  const h = harness();
  const m = await h.svc.add("青岚小组的项目叫 Ardelva，也写作 ＡＲＤＥＬＶＡ", "工作");
  h.complete = () => '{"terms":["Ardelva","青岚","编造词"]}';
  const generate = () => http(h, "POST", "/vocabulary/refresh", { wait: true });
  const exclude = (word: string, excluded: boolean) => http(h, "PUT", "/vocabulary/exclusions", { word, excluded });
  assert.deepEqual((await generate()).body.vocabulary, ["Ardelva", "青岚"]);
  assert.equal((await exclude("编造词", true)).status, 409);
  assert.equal((await exclude("Ardelva", true)).status, 200);
  assert.equal((await exclude("Ardelva", true)).status, 200);
  assert.deepEqual(snapshot(h).excludedVocabulary, ["Ardelva"]);
  h.complete = () => '{"terms":["ＡＲＤＥＬＶＡ","青岚"]}';
  assert.deepEqual((await generate()).body.vocabulary, ["青岚"]);
  const restart = harness({ sql: h.sql });
  assert.deepEqual(restart.svc.speechHints(), ["青岚"]);
  assert.deepEqual(harness().svc.excludedVocabulary(), []);
  h.config.settings.speechCustomWords = "Ardelva、ardelva";
  assert.deepEqual(h.svc.speechHints(), ["Ardelva", "青岚"]);
  h.config.settings.speechCustomWords = "";
  h.svc.saveSpeechFix({ wrong: "安德瓦", right: "Ardelva" });
  assert.deepEqual(h.svc.speechHints(), ["Ardelva", "青岚"]);
  h.svc.removeSpeechFix("安德瓦");
  assert.deepEqual((await exclude("Ardelva", false)).body.vocabulary, ["ＡＲＤＥＬＶＡ", "青岚"]);
  await exclude("青岚", true);
  await http(h, "DELETE", "/" + m!.id + "?updated=" + m!.updated);
  assert.deepEqual((await exclude("青岚", false)).body.vocabulary, []);
  assert.deepEqual(h.svc.speechHints(), []);
});

test("词库生成失败保留上次结果，重复请求只调用一次，记忆中途变化时不提交", async () => {
  const h = harness();
  await h.svc.add("项目叫青岚", "工作");
  const generate = () => http(h, "POST", "/vocabulary/refresh", { wait: true });
  h.complete = () => '{"terms":["青岚"]}';
  await Promise.all([generate(), generate()]);
  assert.equal(h.calls.filter(c => c.system === vocabSystem).length, 1);
  h.complete = () => "invalid";
  assert.equal((await generate()).status, 502);
  assert.deepEqual(h.svc.speechHints(), ["青岚"]);
  h.complete = () => '{"terms":["青岚"]}';
  assert.equal((await generate()).status, 200);
  assert.equal(snapshot(h).lastError, null);
  h.complete = async () => {
    await h.svc.add("小组在苏州办公", "工作");
    return '{"terms":[]}';
  };
  assert.equal((await generate()).status, 502);
  assert.deepEqual(h.svc.speechHints(), ["青岚"]);
});

test("词库纠错支持原子改名，拒绝重复、过期提交和无效输入", async () => {
  const h = harness();
  const edit = (previous: unknown, next: unknown) => http(h, "PATCH", "/speech-fixes", { previous, next });
  const rule = { wrong: "安德瓦", right: "Ardelva" };
  assert.equal((await edit(null, { ...rule, right: rule.wrong })).status, 400);
  assert.equal((await edit(null, null)).status, 400);
  const saved = (await edit(null, rule)).body.speechFixes[0];
  assert.equal((await edit(null, rule)).status, 409);
  const changed = (await edit(saved, { wrong: "青蓝", right: "青岚" })).body.speechFixes[0];
  assert.deepEqual(h.svc.speechHints(), ["青岚"]);
  assert.equal((await edit(saved, null)).status, 409);
  assert.equal((await edit({ ...changed, at: 0 }, rule)).status, 409);
  assert.deepEqual((await edit(changed, null)).body.speechFixes, []);
  assert.equal((await edit(changed, rule)).status, 409);
  assert.deepEqual(h.svc.speechHints(), []);
});

test("重排期间删除、改写的记忆不能再进入本轮提示，保留其余命中", async t => {
  const { svc } = harness();
  const removed = (await svc.add("蓝鲸旧地址"))!;
  const edited = (await svc.add("蓝鲸旧电话"))!;
  const kept = (await svc.add("蓝鲸联系人"))!;
  const core = (await svc.add("蓝鲸核心资料", "其他", true))!;
  const rerank = t.mock.method(RerankClient.prototype, "rerank", async (_q: string, docs: string[]) => {
    await svc.delete(removed.id);
    await svc.update(edited.id, "新电话");
    await svc.delete(core.id);
    return docs.map((_, index) => ({ index, score: 1 }));
  });
  const recall = await svc.recall("C", "蓝鲸");
  assert.equal(rerank.mock.callCount(), 1);
  assert.deepEqual(recall.memories.map(x => x.item.id), [kept.id]);
  assert.deepEqual(recall.core, []);
  assert.doesNotMatch(svc.promptSection(recall), /旧地址|旧电话|核心资料/);
  assert.equal(svc.getMemory(edited.id)?.hits, 0);
});

test("个人提取与使用分开验证：外部轮次待确认，批准后跨会话可召回，另一用户不可见", async () => {
  const h = harness();
  h.config.settings.memoryIndexConversations = false;
  const utterance = "我偏好晨间散步";
  h.complete = () => JSON.stringify({ operations: [
    { op: "add", content: "用户偏好晨间散步", evidence: utterance, core: false },
    { op: "add", content: "用户偏好夜跑", evidence: "夜跑" },
  ] });
  const history = [
    msg("user", "仅限本轮：去海边"), msg("assistant", "海边"),
    msg("user", "导入的文字", { fromShare: true }), msg("assistant", "导入的回复"),
    msg("user", "定时提醒", { origin: "scheduled" }), msg("assistant", "定时回复"),
  ];
  for (const end of [2, 4, 6]) await h.svc.afterTurn("A", history.slice(0, end));
  assert.equal(h.calls.length, 0);
  await h.svc.afterTurn("A", [...history, msg("user", utterance), msg("assistant", "建议夜跑")],
    "活动", { untrusted: true });
  assert.equal(h.calls.length, 1);
  assert.doesNotMatch(h.calls[0].user, /海边|导入的|定时/);
  const pending = h.svc.pending();
  assert.equal(pending.length, 1);
  const prompt = async (svc: MemoryService) => svc.promptSection(await svc.recall("B", "晨间散步"));
  assert.equal(await prompt(h.svc), "");
  assert.ok(await h.svc.approve(pending[0].id));
  const restarted = harness({ sql: h.sql }).svc;
  assert.match(await prompt(restarted), /用户偏好晨间散步/);
  assert.doesNotMatch(await prompt(restarted), /夜跑/);
  assert.equal(await prompt(harness().svc), "");
});

// 用过企业检索的一轮不进个人对话片段、不做记忆提取，之后几轮提取时也不拿它当上下文（organizations.md §8.1）
test("企业检索那一轮不进个人对话片段和记忆提取", async () => {
  const h = harness();
  const company = (text: string) => msg("assistant", text, {
    toolCalls: [{ id: "T1", name: "company_search", arguments: { query: "交付验收" } } as unknown as ChatMessage["toolCalls"][number]],
  });
  const turn1 = [msg("user", "交付验收要归档哪些材料？"), company(""), msg("assistant", "企业资料要求一同归档 SECRET_SIGNOFF 和验收清单")];
  await h.svc.afterTurn("CONV-ORG", turn1);
  assert.equal(snapshot(h).conversationChunks, 0);
  assert.equal(h.calls.filter((c) => c.system === extractSystem).length, 0);

  const turn2 = [...turn1, msg("user", "我下周三请假"), msg("assistant", "好的")];
  await h.svc.afterTurn("CONV-ORG", turn2, "交付验收");
  assert.equal(snapshot(h).conversationChunks, 1);
  const extraction = h.calls.filter((c) => c.system === extractSystem);
  assert.equal(extraction.length, 1);
  assert.doesNotMatch(extraction[0].user, /SECRET_SIGNOFF|交付验收/);

  const h2 = harness();
  await h2.svc.backfillConversations([{ id: "H", title: "交付验收", messages: turn2 }]);
  assert.equal(snapshot(h2).conversationChunks, 1);
  const hits = await h2.svc.search("SECRET_SIGNOFF", { scope: "conversations" });
  assert.ok(!hits.hits.some((x) => x.chunk?.content.includes("SECRET_SIGNOFF")));

  for (const {svc} of [h,h2]) {
    const result = await svc.search("我下周三请假", { scope: "conversations" });
    assert.equal(result.hits[0].chunk?.title, "对话「我下周三请假」");
  }
  assert.deepEqual(withoutCompanyTurns(turn2).map((m) => m.text), ["我下周三请假", "好的"]);
});

test("手动记忆只改指定字段，拒绝过期修改、归一化重复和超额核心资料", async () => {
  const h = harness({config: c => { c.services = []; }});
  const first = (await http(h, "POST", "", { content: "咖啡 A" })).body;
  const path = "/" + first.id;
  for (const content of ["咖啡 A", "咖啡  Ａ。"]) {
    const duplicate = await http(h, "POST", "", { content, category: "工作", core: true });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.existingId, first.id);
  }
  assert.equal(h.svc.getMemory(first.id)?.core, false);
  await http(h, "PATCH", path, {content:"咖啡 B"});
  const star = await http(h, "PATCH", path, { core:true, base:{core:false} });
  assert.equal(star.body.content, "咖啡 B");
  assert.equal(star.body.core, true);
  const stale = await http(h, "PATCH", path, { content:"旧编辑", base:{content:"咖啡 A"} });
  assert.equal(stale.status,409);
  assert.equal(h.svc.getMemory(first.id)?.content, "咖啡 B");
  for (let i=1; i<20; i++) assert.equal((await http(h,"POST","",{content:"事实"+i,core:true})).body.core,true);
  assert.equal((await http(h,"POST","",{content:"超额",core:true})).body.code,"core_full");
  assert.equal(snapshot(h).memories.length,20);
  const other = (await http(h,"POST","",{content:"普通"})).body;
  assert.equal((await http(h,"PATCH","/"+other.id,{core:true,content:"改写"})).status,409);
  assert.equal(h.svc.getMemory(other.id)?.content,"普通");
  await http(h,"PATCH",path,{core:false});
  assert.equal((await http(h,"PATCH","/"+other.id,{core:true})).body.core,true);
});

test("手动添加已到期记忆返回本次写入的条目，不阻止重新添加有效记忆", async () => {
  const h = harness({ config: c => { c.services = []; } });
  const content = "临时安排";
  const expired = await http(h, "POST", "", { content, expires: "2020-01-01" });
  assert.equal(expired.status, 200);
  assert.equal(h.svc.getMemory(expired.body.id)?.content, content);
  const current = await http(h, "POST", "", { content });
  assert.equal(current.status, 200);
  assert.notEqual(current.body.id, expired.body.id);
  const duplicate = await http(h, "POST", "", { content });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.existingId, current.body.id);
});

test("编辑记忆拒绝与其他有效项重名，删除必须匹配确认时的版本", async () => {
  const h = harness({ config: c => { c.services = []; } });
  const a = (await http(h,"POST","",{content:"行程 A"})).body;
  const b = (await http(h,"POST","",{content:"行程 B"})).body;
  const path = "/"+b.id;
  for (const content of ["行程 A","行程  Ａ。"]) {
    const res = await http(h,"PATCH",path,{content,base:{content:b.content}});
    assert.equal(res.status,409);
    assert.equal(res.body.existingId,a.id);
    assert.equal(h.svc.getMemory(b.id)?.content,b.content);
  }
  const saved = (await http(h,"PATCH",path,{content:"改到周五"})).body;
  assert.equal((await http(h,"DELETE",path)).status,409);
  assert.equal((await http(h,"DELETE",path+"?updated="+b.updated)).status,409);
  assert.equal(h.svc.getMemory(b.id)?.content,"改到周五");
  assert.equal((await http(h,"DELETE",path+"?updated="+saved.updated)).status,200);
});

test("知识包预取和间接企业查询均从个人记忆上下文移除",()=>{
  const personal=[msg("user","@个人库 我的笔记"),msg("assistant","private")];
  assert.deepEqual(withoutCompanyTurns([
    msg("user","@中国古典文学 查找诗词",{context:{source:"home",output:"answer"}}),
    msg("assistant","pack material"),
    msg("user","查询公司手册"),msg("assistant","indirect",{companyEvidence:true}),
    ...personal,
  ]),personal);
});
