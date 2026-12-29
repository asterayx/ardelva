// App 里的通话（网页一侧）：媒体由原生 LiveKit 做，网页负责服务器状态。用假的 App 一侧（window.webkit 收消息、发
// ardelva-native-huddle 事件）在真实 Chromium + 真实 Worker / DO 上检查两边的约定：
// 1. 没有 WebRTC 的网页组件（Mac App）也能拨打，交给原生的 connect 带齐参数和参会人名字
// 2. 断线后重试：重新加入服务器、换新凭证，不发 disconnect（否则通话界面和系统通话会被关掉）
// 3. 纪要：服务器建会议笔记、原生录音、停止后服务器整理、发卡片；别人在记录时提示是谁
// 4. 共享申请有回音；挂断通知服务器；通话已经结束时重试给出原因
// 5. 通话中的来电交给原生提示：拒绝、接听后换到新通话
// 6. iPhone（incomingUI）：没在通话时的来电也交给原生，网页不画来电卡片
// 7. 服务器：1:1 的一方断线后不回来，通话会结束，不把另一个人留在里面
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const OWNER = "native-huddle-owner-token", BOB = "native-huddle-bob-token";
const TTL = 6000;
const dev = await startDevServer(19253, OWNER, { [BOB]: "bob" },
  `ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=sync\nIM_MEETING_TTL_MS=${TTL}\nDEFAULT_RTC_PROVIDER=livekit\nDEFAULT_RTC_URL=ws://127.0.0.1:9\nDEFAULT_RTC_API_KEY=devkey\nDEFAULT_RTC_API_SECRET=devsecret-devsecret-devsecret-devsecret\n`);
const api = async (token, method, path, body) => {
  const res = await fetch(`${dev.base}/api${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
};

let browser;
const beats = [];
try {
  const { org } = await api(OWNER, "POST", "/orgs", { name: "通话测试" });
  const link = await api(OWNER, "POST", `/o/${org.id}/invite-links`, { days: 7, maxUses: 5 });
  await api(BOB, "POST", "/orgs/join", { code: link.code });
  const { channel: room } = await api(OWNER, "POST", `/o/${org.id}/im/channels`, { kind: "group", name: "通话群", memberIds: ["bob"] });
  const { channel: dm } = await api(OWNER, "POST", `/o/${org.id}/im/channels`, { kind: "dm", peerUserId: "bob" });
  const active = async ch => (await api(BOB, "GET", `/o/${org.id}/im/channels/${ch}/meetings/active`)).meeting;
  const until = async (what, test, ms = 15_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await test();
      if (v) return v;
      if (Date.now() > end) throw new Error(`等不到：${what}`);
      await new Promise(r => setTimeout(r, 200));
    }
  };

  browser = await launchBrowser();
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.native = [];
    window.__ardelvaNativeHuddle = { supported: true, platform: "desktop", canScreenShare: true, callWaiting: true };
    window.RTCPeerConnection = undefined;
    const quiet = { postMessage() {} };
    window.webkit = { messageHandlers: { ardelvaNativeHuddle: { postMessage: m => window.native.push(JSON.parse(JSON.stringify(m))) }, ardelvaCallResult: quiet, ardelvaTeam: quiet } };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(`${dev.base}/team/${org.id}/c/${room.id}`);
  await page.getByPlaceholder("访问令牌").fill(OWNER);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  const emit = detail => page.evaluate(d => window.dispatchEvent(new CustomEvent("ardelva-native-huddle", { detail: d })), detail);
  const sentCount = () => page.evaluate(() => window.native.length);
  const next = (action, from = 0) => page.waitForFunction(([a, f]) => window.native.slice(f).find(m => m.action === a), [action, from]).then(h => h.jsonValue());

  // 1. 拨打
  await page.getByRole("button", { name: "发起群组通话" }).click();
  const first = await next("connect");
  const meetingId = first.meetingId;
  assert.equal(first.channelName, "通话群");
  assert.ok(first.rtcUrl && first.rtcToken && first.canEndAll);
  assert.deepEqual(Object.keys(first.names), [first.rtcIdentity.split("#")[0]], "带上参会人的名字，断线后界面不显示内部编号");
  assert.equal(await page.locator(".huddle-overlay").count(), 0, "通话界面由原生画");
  await emit({ type: "connected", meetingId });
  console.log("✓ 没有 WebRTC 的网页组件把通话交给原生");

  // 2. 断线、重试
  let mark = await sentCount();
  await emit({ type: "error", meetingId, error: "连不上通话服务，请检查网络后重试" });
  await emit({ type: "retry", meetingId });
  const again = await next("connect", mark);
  assert.equal(again.meetingId, meetingId);
  assert.notEqual(again.rtcIdentity, first.rtcIdentity, "重试拿到新的连接编号");
  assert.notEqual(again.rtcToken, first.rtcToken);
  assert.equal(await page.evaluate(f => window.native.slice(f).some(m => m.action === "disconnect"), mark), false, "同一个通话换凭证时不能先断开");
  assert.equal(await page.getByText("连不上通话服务").count(), 0, "原因只在原生界面显示，不重复弹提示");
  await emit({ type: "connected", meetingId });
  console.log("✓ 重试重新加入服务器，换新凭证");

  // 3. 纪要
  mark = await sentCount();
  await emit({ type: "notesStart", meetingId });
  const notes = await next("notesStart", mark);
  assert.ok(notes.noteMeetingId);
  assert.equal(notes.message, "已开始记录纪要，参会人都会看到提示");
  const { meetings } = await api(OWNER, "GET", "/meetings");
  assert.ok(meetings.some(m => m.id === notes.noteMeetingId && m.title.includes("通话纪要")));
  await page.waitForFunction(f => window.native.slice(f).some(m => m.action === "updateMeta" && m.notesNotice.startsWith("你正在记录纪要") && !m.notesByOther), mark);
  await emit({ type: "notesStop", meetingId });
  const result = await next("notesResult", mark);
  assert.equal(result.message, "正在整理纪要，完成后自动分享给参会人");
  // 别人在记录：原生显示是谁，自己不能再开一份
  mark = await sentCount();
  const roomPath = `/o/${org.id}/im/channels/${room.id}/meetings/${meetingId}`;
  const bobIn = await api(BOB, "POST", `${roomPath}/join`, { platform: "desktop" });
  await api(BOB, "POST", `${roomPath}/notes`, { rtcIdentity: bobIn.rtc.identity });
  await page.waitForFunction(f => window.native.slice(f).some(m => m.action === "updateMeta" && m.notesByOther && m.notesNotice === "bob 正在记录纪要，结束后自动分享给参会人"), mark);
  await api(BOB, "POST", `${roomPath}/leave`, {});
  await page.waitForFunction(() => window.native.filter(m => m.action === "updateMeta").at(-1).notesNotice === "");
  console.log("✓ 纪要：建笔记、停止后整理发卡片；别人在记录时提示是谁");

  // 4. 共享申请：媒体服务器连不上也要有回音，不能让原生一直等
  mark = await sentCount();
  await emit({ type: "claimScreenShare", meetingId, requestId: "r1", force: false });
  const claim = await next("screenShareClaimResult", mark);
  assert.equal(claim.requestId, "r1");
  assert.equal(claim.ok, false);

  // 挂断
  await emit({ type: "disconnected", meetingId, userInitiated: true });
  await until("群通话结束", async () => !(await active(room.id)));
  console.log("✓ 共享申请有回音，挂断通知服务器");
  await until("会话里有纪要卡片", async () => (await api(BOB, "GET", `/o/${org.id}/im/channels/${room.id}/state`)).messages.some(m => JSON.stringify(m).includes("通话纪要")), 40_000);

  // 5. 群通话中 bob 打来：网页的来电卡片会被通话界面盖住，由原生提示
  await page.getByRole("button", { name: "发起群组通话" }).click();
  await page.waitForFunction(id => window.native.at(-1)?.meetingId !== id && window.native.some(m => m.action === "connect" && m.meetingId !== id), meetingId);
  const busy = await active(room.id);
  await emit({ type: "connected", meetingId: busy.id });
  const ring = () => api(BOB, "POST", `/o/${org.id}/im/channels/${dm.id}/meetings`, { kind: "direct_audio", platform: "desktop" });
  mark = await sentCount();
  await ring();
  let incoming = await next("incoming", mark);
  assert.equal(incoming.callerName, "bob");
  assert.equal(incoming.kind, "direct_audio");
  assert.equal(await page.locator(".huddle-ring").count(), 0, "由原生画，网页不再画一份");
  await emit({ type: "declineIncoming", meetingId: incoming.meetingId });
  await next("incomingEnded", mark);
  await until("拒绝后来电结束", async () => !(await active(dm.id)));
  assert.equal((await active(room.id))?.id, busy.id, "拒绝不影响现在的通话");
  mark = await sentCount();
  await ring();
  incoming = await next("incoming", mark);
  await emit({ type: "acceptIncoming", meetingId: incoming.meetingId });
  assert.equal((await next("connect", mark)).meetingId, incoming.meetingId);
  await until("离开原来的通话", async () => !(await active(room.id)));
  await emit({ type: "disconnected", meetingId: incoming.meetingId, userInitiated: true });
  await until("来电的通话结束", async () => !(await active(dm.id)));
  console.log("✓ 通话中的来电：原生提示、拒绝、挂断并接听");

  // 6. iPhone：没在通话时的来电也交给系统来电界面
  assert.equal(await page.evaluate(() => window.__ardelvaNativeHuddle.incomingUI), undefined);
  await ring();
  await page.locator(".huddle-ring").waitFor();
  await page.locator(".huddle-ring").getByRole("button", { name: "拒绝" }).click();
  await until("拒绝后来电结束", async () => !(await active(dm.id)));
  await page.evaluate(() => { window.__ardelvaNativeHuddle.incomingUI = true; });
  mark = await sentCount();
  await ring();
  incoming = await next("incoming", mark);
  assert.deepEqual([incoming.orgId, incoming.channelId], [org.id, dm.id], "系统来电界面接听时要用");
  assert.equal(await page.locator(".huddle-ring").count(), 0);
  await api(BOB, "POST", `/o/${org.id}/im/channels/${dm.id}/meetings/${incoming.meetingId}/end`, {});
  await next("incomingEnded", mark);
  await page.evaluate(() => { window.__ardelvaNativeHuddle.incomingUI = undefined; });
  console.log("✓ iPhone 上没在通话时的来电交给系统来电界面，对方取消后停铃");
  mark = await sentCount();

  // 7. 1:1：bob 接听，之后我这边断线不回来
  await page.goto(`${dev.base}/team/${org.id}/c/${dm.id}`);
  await page.getByRole("button", { name: "语音通话" }).first().click();
  const call = await next("connect");
  const joined = await api(BOB, "POST", `/o/${org.id}/im/channels/${dm.id}/meetings/${call.meetingId}/join`, { platform: "desktop" });
  beats.push(setInterval(() => void api(BOB, "POST", `/o/${org.id}/im/channels/${dm.id}/meetings/${call.meetingId}/heartbeat`, { rtcIdentity: joined.rtc.identity }).catch(() => undefined), 1000));
  await emit({ type: "connected", meetingId: call.meetingId });
  await emit({ type: "error", meetingId: call.meetingId, error: "x" });
  assert.equal((await active(dm.id))?.status, "active", "刚断线时还留着，可以重试");
  await until("对方断线不回来，1:1 结束", async () => !(await active(dm.id)), TTL + 20_000);
  await next("disconnect");
  console.log("✓ 1:1 一方断线后不回来，通话结束，两边都收起");
} finally {
  beats.forEach(clearInterval);
  await browser?.close();
  await dev.stop();
}
