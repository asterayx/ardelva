// 通话纪要只分享给参会人（真实 Chromium + 真实 Worker / DO，识别和大模型是假的）：
// 1. 谁先点谁记录，其他参会人看到提示、不能再开一份；没加入的人不能记录
// 2. 录制人直接挂断（不点停止）也会转写、整理，在会话里发一张卡片，卡片里没有内容
// 3. 接通过的人（包括开始记录以后才加入、已经先离开的）打得开；群里没参会的人、没登录的人打不开
// 4. 只读：结尾「我的原始记录」和转写稿不给别人看；录制人能从分享页回到原笔记；撤销以后谁都打不开
import assert from "node:assert/strict";
import http from "node:http";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const PORT = 19257, LLM = 19258;
const A = "call-notes-alice", B = "call-notes-bob", C = "call-notes-carol", D = "call-notes-dave";
const prompts = [];
const llm = http.createServer((req, res) => {
  const parts = [];
  req.on("data", d => parts.push(d));
  req.on("end", () => {
    const body = Buffer.concat(parts).toString("utf8");
    if (req.url.endsWith("/audio/transcriptions")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ text: body.includes("OTHERS") ? "下周三上线新版本" : "什么时候上线" }));
    }
    const j = JSON.parse(body || "{}");
    const text = JSON.stringify(j.messages ?? "");
    if (text.includes("会议纪要助手")) prompts.push(text);
    const out = "## 结论\n\n- 下周三上线\n";
    if (!j.stream) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: out }, finish_reason: "stop" }] })); }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: out } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
});
await new Promise(r => llm.listen(LLM, "127.0.0.1", r));
const dev = await startDevServer(PORT, A, { [B]: "bob", [C]: "carol", [D]: "dave" },
  "ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=sync\nDEFAULT_RTC_PROVIDER=livekit\nDEFAULT_RTC_URL=ws://127.0.0.1:9\nDEFAULT_RTC_API_KEY=devkey\nDEFAULT_RTC_API_SECRET=devsecret-devsecret-devsecret-devsecret\n");
const raw = (token, method, path, body, type = "application/json") => fetch(`${dev.base}/api${path}`, {
  method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": type },
  body: body === undefined || body instanceof Uint8Array ? body : JSON.stringify(body),
});
const api = async (...args) => {
  const res = await raw(...args), text = await res.text();
  if (!res.ok) throw new Error(`${args[1]} ${args[2]} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
};
const until = async (what, test, ms = 60_000) => {
  for (const end = Date.now() + ms; ;) {
    const v = await test();
    if (v) return v;
    if (Date.now() > end) throw new Error(`等不到：${what}\n${dev.output().slice(-1500)}`);
    await new Promise(r => setTimeout(r, 300));
  }
};

let browser;
try {
  const { org } = await api(A, "POST", "/orgs", { name: "纪要测试" });
  const invite = await api(A, "POST", `/o/${org.id}/invite-links`, { days: 7, maxUses: 5 });
  for (const t of [B, C, D]) await api(t, "POST", "/orgs/join", { code: invite.code });
  const { config } = await api(A, "GET", "/config");
  const llmId = crypto.randomUUID().toUpperCase(), sttId = crypto.randomUUID().toUpperCase();
  await api(A, "PUT", "/config", {
    config: {
      ...config, selectedProviderID: llmId, activeServiceIDs: { ...config.activeServiceIDs, speech: sttId },
      providers: [{ id: llmId, name: "Mock", format: "openai", baseURL: `http://127.0.0.1:${LLM}/v1`, model: "m", stream: true, temperature: 0, maxTokens: 1000, effort: "auto", anthropicVersion: "", authStyle: "bearer", extraHeaders: "" }],
      services: [{ id: sttId, name: "STT", kind: "openaiTranscription", baseURL: `http://127.0.0.1:${LLM}/v1`, model: "", language: "", extraHeaders: "" }],
    },
    secrets: { [`provider.${llmId}`]: "k", [`service.${sttId}`]: "k" },
  });
  const { channel } = await api(A, "POST", `/o/${org.id}/im/channels`, { kind: "group", name: "上线群", memberIds: ["bob", "carol", "dave"] });
  const im = `/o/${org.id}/im/channels/${channel.id}`;

  // 1. 谁先点谁记录
  const call = await api(A, "POST", `${im}/meetings`, { kind: "group_meeting", platform: "desktop" });
  const at = `${im}/meetings/${call.meeting.id}`;
  const bobJoin = await api(B, "POST", `${at}/join`, { platform: "desktop" });
  assert.equal((await raw(D, "POST", `${at}/notes`, {})).status, 403, "没加入通话的人不能记录");
  const [one, two] = await Promise.all([raw(A, "POST", `${at}/notes`, { rtcIdentity: call.rtc.identity }), raw(A, "POST", `${at}/notes`, { rtcIdentity: call.rtc.identity })]);
  assert.deepEqual([one.status, two.status], [200, 200], "同一个人连点两次，还是同一份");
  const { note, meeting } = await one.json();
  assert.equal((await two.json()).note.id, note.id);
  assert.equal(meeting.notesBy, "u:tester");
  const refused = await raw(B, "POST", `${at}/notes`, { rtcIdentity: bobJoin.rtc.identity });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /正在记录纪要，结束后自动分享给参会人/);
  assert.equal((await api(B, "GET", `${im}/meetings/active`)).meeting.notesBy, "u:tester");
  await api(C, "POST", `${at}/join`, { platform: "desktop" });
  await api(C, "POST", `${at}/leave`, {});
  console.log("✓ 一通电话只有一个人记录，其他参会人看得到是谁");

  const now = Date.now();
  const chunk = (track, body) => api(A, "POST", `/meetings/${note.id}/chunks?session=s1&track=${track}&seq=0&at=${now - 8000}&start=${now - 9000}&duration=4000`, new TextEncoder().encode(body), "audio/wav");
  await chunk("me", "MINE"); await chunk("others", "OTHERS");
  const mine = await api(A, "GET", `/notes/file?id=${note.noteId}`);
  await api(A, "PUT", "/notes/file", { id: note.noteId, path: mine.note.path, baseRev: mine.note.rev, content: mine.content + "- 只给自己看的随手记\n" });

  // 2. 直接挂断
  await api(A, "POST", `${at}/leave`, { rtcIdentity: call.rtc.identity });
  assert.equal((await api(B, "GET", `${im}/meetings/active`)).meeting.notesBy, null, "录制人离开后就不在记录了");
  const cards = async () => (await api(D, "GET", `${im}/state`)).messages.filter(m => m.kind === "call_card" && m.content.includes("通话纪要"));
  const card = await until("纪要卡片", async () => (await cards())[0]);
  assert.match(card.content, /已整理好，只有参会人能查看/);
  assert.doesNotMatch(card.content, /上线/, "卡片全群可见，不能带内容");
  const key = /\/l\/#([\w.-]+)/.exec(card.content)[1];
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /其他参会人：下周三上线新版本/);
  assert.match(prompts[0], /carol/i, "开始记录以后才加入的也算参会人");
  console.log("✓ 录制人直接挂断，服务器接着转写、整理、发卡片");

  // 3. 只有接通过的人打得开
  const read = (token) => raw(token, "POST", "/links/read", { key });
  for (const t of [A, B, C]) {
    const r = await read(t);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /下周三上线/);
    assert.doesNotMatch(text, /只给自己看的随手记|什么时候上线/);
    assert.equal(!!JSON.parse(text).own, t === A);
  }
  const denied = await read(D);
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, "participants");
  assert.equal((await raw(null, "POST", "/link/read", { key })).status, 401);
  assert.notEqual((await raw(D, "GET", `/notes/file?id=${note.noteId}`)).status, 200);
  console.log("✓ 参会人打得开；没参会的群成员、没登录的人打不开");

  // 4. 网页：在会话里就地打开
  browser = await launchBrowser();
  const open = async token => {
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(`${dev.base}/team/${org.id}/c/${channel.id}`);
    await page.getByPlaceholder("访问令牌").fill(token);
    await page.getByRole("button", { name: "进入", exact: true }).click();
    await page.evaluate(() => { window.samePage = true; });
    // 会话列表的预览只留文字，不露出链接地址
    const preview = (await api(D, "GET", `/o/${org.id}/im/channels`)).channels.find(c => c.id === channel.id).lastPreview;
    assert.match(preview, /查看纪要$/); assert.doesNotMatch(preview, /[[\]]|\/l\//);
    await page.locator(".team-feed").getByRole("link", { name: "查看纪要" }).click();
    return page;
  };
  const [alice, bob, dave] = await Promise.all([open(A), open(B), open(D)]);
  const dialog = page => page.getByRole("dialog", { name: "通话纪要" });
  await dialog(bob).getByText("下周三上线").waitFor();
  assert.equal(await dialog(bob).getByRole("link", { name: "打开原笔记" }).count(), 0);
  await dialog(dave).getByText("只有参会人能查看这份纪要").waitFor();
  if (process.env.SHOTS) for (const [n, p] of [["bob", bob], ["dave", dave]]) await p.screenshot({ path: `${process.env.SHOTS}/${n}.png` });
  await dialog(alice).getByRole("link", { name: "打开原笔记" }).click();
  await alice.waitForURL(`**/notes/${note.noteId}`);
  assert.equal(await alice.evaluate(() => window.samePage), true, "不能重新载入页面，否则通话会断");
  assert.equal((await cards()).length, 1);

  const { links } = await api(A, "GET", "/links");
  assert.equal(links.length, 1);
  assert.equal(links[0].participants, true);
  await api(A, "DELETE", `/links/${links[0].id}`);
  assert.equal((await read(B)).status, 404);
  console.log("✓ 会话里就地打开，录制人能回到原笔记，撤销后打不开");
} finally {
  await browser?.close();
  await dev.stop();
  llm.close();
}
