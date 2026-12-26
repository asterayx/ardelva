import { htmlBody } from "../src/mail/delivery";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { Campaigns } from "../src/mail/campaigns";
import type { MailAccount, MailDeps } from "../src/mail";
import { parseMail } from "../src/mail/mime";
import { SecretBox } from "../src/secure";
import { fakeSql } from "./memory-helpers";

const base = "https://mail.example.org/api/outbound/test";
const address = "person@example.org";
const sender = { id: "own", outreach: true, newsletter: true, limit: 1, signature: "Regards", tracking: true };
const credentials = { password: "fake-test-secret", webhook: "whsec_" + btoa("test".repeat(8)) };
const ses = {
  ...sender,
  ...credentials,
  id: "ses",
  username: "ABCDEF1234567890",
  region: "us-east-1",
  configurationSet: "events",
  from: "sender@example.org",
};
const smart = { ...sender, ...credentials, id: "smartlead", campaign: "241" };
const letter = { email: address, subject: "测试", body: "正文<script>test</script>" };
const draft = { sender: "own", title: "Test", purpose: "outreach", table: "customers", letters: [letter] };
function fixture() {
  const sql = fakeSql();
  let now = 1800000000000;
  const requests: Request[] = [];
  const account = { id: "own", email: ses.from, auth: "google" } as MailAccount;
  const deps = {
    sql,
    now: () => now,
    outboundBox: new SecretBox("test-only"),
    changed() {},
    google: { has: () => true, token: async () => "token" },
    dispatch: async (input: RequestInfo, init: RequestInit) => {
      requests.push(new Request(input, init));
      return Response.json({ id: "gmail", MessageId: "ses", ok: true, upload_count: 1 });
    },
  } as unknown as MailDeps;
  const c = new Campaigns(deps, () => [account]);
  c.init();
  const call = async (action: string, fields: object, status = 200) => {
    const r = await c.handle(new Request(base, { method: "POST", body: JSON.stringify({ action, ...fields }) }), base);
    const data = (await r.json()) as any;
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  };
  const approve = async (id: string) => call("approve", { id, confirm: true });
  const token = () => sql.exec("SELECT token FROM mail_deliveries ORDER BY rowid").toArray()[0].token as string;
  return {
    c,
    call,
    approve,
    token,
    requests,
    account,
    deps,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("Gmail 仅发送审核快照，重复审批和闹钟不重发，解析回复", async () => {
  const { c, call, requests, token, approve, now } = fixture();
  await call("configure", sender);
  const r = await call("preview", { ...draft, letters: [letter, letter, { ...letter, email: "bad" }] });
  assert.equal(r.excluded.length, 2);
  await call("approve", { id: r.id }, 400);
  await c.tick();
  assert.equal(requests.length, 0);
  await call("approve", { id: r.id, confirm: true, letters: [{ ...letter, email: "different@example.org" }] });
  await approve(r.id);
  await Promise.all([c.tick(), c.tick()]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.get("Authorization"), "Bearer token");
  const raw = Buffer.from((await requests[0].json()).raw, "base64url").toString();
  assert.match(raw, /To: person@example.org/);
  assert.match(raw, /List-Unsubscribe-Post:/);
  assert.match(parseMail(raw).text, /Regards/);
  const reply = parseMail("From: " + address + "\r\nIn-Reply-To: <" + token() + "@example.org>\r\n\r\nHello");
  c.reply({ ...reply, auto: true });
  assert.equal(c.details(r.id)[0].replied, null);
  c.reply(reply);
  assert.equal(c.details(r.id)[0].replied, now());
  const open = await c.callback(new Request(base), "open", token());
  assert.equal(open.headers.get("content-type"), "image/gif");
  assert.equal(c.details(r.id)[0].opened, now());
  await c.callback(new Request(base), "unsubscribe", token());
  assert.equal((await call("preview", draft)).letters.length, 1);
  await c.callback(new Request(base, { method: "POST" }), "unsubscribe", token());
  assert.equal((await call("preview", draft)).letters.length, 0);
});

test("端点强制限制场景，Newsletter 逐主题授权，审批后撤回仍会拦截", async () => {
  const { c, call, requests, approve } = fixture();
  await call("configure", ses);
  await call("configure", smart);
  await call("preview", { ...draft, sender: "ses" }, 400);
  await call("preview", { ...draft, sender: "smartlead", purpose: "newsletter", topic: "news" }, 400);
  const newsletter = { ...draft, purpose: "newsletter", topic: "news", sender: "ses" };
  assert.equal((await call("preview", newsletter)).letters.length, 0);
  const consent = { emails: [address], topic: "news", allow: true, evidence: "test opt-in" };
  await call("permission", consent);
  const { id } = await call("preview", newsletter);
  await approve(id);
  await call("permission", { ...consent, allow: false });
  await c.tick();
  assert.equal(requests.length, 0);
  assert.equal(c.details(id)[0].state, "skipped");
});

test("SES 使用 SigV4，拒绝伪造的事件，退信后跨渠道停发", async () => {
  const { c, call, requests, approve, token } = fixture();
  await call("configure", ses);
  await call("permission", { emails: [address], topic: "news", allow: true, evidence: "form" });
  const { id } = await call("preview", { ...draft, purpose: "newsletter", topic: "news", sender: "ses" });
  await approve(id);
  await c.tick();
  const req = requests[0];
  assert.match(req.url, /^https:\/\/email.us-east-1.amazonaws.com\//);
  assert.match(req.headers.get("Authorization")!, /^AWS4-HMAC-SHA256/);
  assert.equal((await req.json()).EmailTags[0].Value, token());
  const event = (eventType: string, key = ses.webhook) =>
    c.callback(
      new Request(base, {
        method: "POST",
        headers: { "x-ardelva-event-key": key },
        body: JSON.stringify({
          detail: { eventType, mail: { tags: { ardelva: [token()] } }, bounce: { bounceType: "Permanent" } },
        }),
      }),
      "events",
      "ses",
    );
  assert.equal((await event("Open", "bad")).status, 404);
  assert.equal(c.details(id)[0].opened, null);
  await event("Delivery");
  await event("Bounce");
  await event("Open");
  await event("Open");
  assert.ok(c.details(id)[0].delivered);
  assert.equal(c.details(id)[0].blocked, "bounce");
  await call("configure", sender);
  assert.equal((await call("preview", draft)).letters.length, 0);
});

test("Smartlead 导入区别于已发送，回调须验签并绑定活动与地址", async () => {
  const { c, call, requests, approve, now } = fixture();
  await call("configure", smart);
  const setup = await (await c.handle(new Request(base), base)).text();
  assert.ok(!setup.includes(smart.password) && !setup.includes(smart.webhook));
  const { id } = await call("preview", { ...draft, sender: "smartlead" });
  await approve(id);
  await c.tick();
  assert.equal(c.details(id)[0].state, "imported");
  assert.equal(c.details(id)[0].sent, null);
  const r = requests[0];
  assert.equal(r.method, "POST");
  assert.equal(r.url, "https://server.smartlead.ai/api/v1/campaigns/241/leads");
  assert.equal(r.redirect, "manual");
  assert.equal(r.headers.get("X-API-Key"), smart.password);
  assert.match((await r.json()).lead_list[0].custom_fields.ardelva_body, /&lt;script&gt;/);
  const event = (campaign_id: number, valid = true) => {
    const body = JSON.stringify({ event_type: "EMAIL_REPLY", campaign_id, to_email: address });
    const ts = now() / 1000;
    const sig = createHmac("sha256", Buffer.from(smart.webhook.slice(6), "base64"))
      .update("w." + ts + "." + body)
      .digest("base64");
    return c.callback(
      new Request(base, {
        method: "POST",
        headers: {
          "webhook-id": "w",
          "webhook-timestamp": String(ts),
          "webhook-signature": "v1," + (valid ? sig : "bad"),
        },
        body,
      }),
      "events",
      "smartlead",
    );
  };
  assert.equal((await event(241, false)).status, 404);
  await call("remove", { id: "smartlead" });
  await event(123);
  assert.equal(c.details(id)[0].replied, null);
  await event(241);
  assert.equal(c.details(id)[0].replied, now());
});

test("排期、暂停、日上限、配置变更及取消", async () => {
  const { c, call, requests, approve, advance, now } = fixture();
  await call("configure", sender);
  const { id } = await call("preview", {
    ...draft,
    start: now() + 5000,
    letters: [letter, { ...letter, email: "b@example.org" }],
  });
  await approve(id);
  await c.tick();
  assert.equal(requests.length, 0);
  await call("pause", { id });
  advance(5000);
  await c.tick();
  assert.equal(requests.length, 0);
  await call("resume", { id });
  await c.tick();
  await c.tick();
  assert.equal(requests.length, 1);
  assert.equal(c.nextDue(), now() + 86400000);
  await call("configure", sender);
  await call("resume", { id }, 400);
  await call("cancel", { id });
  assert.equal(c.details(id)[1].state, "cancelled");
});

test("超时不自动重发，拒绝注入和过期预览", async () => {
  const { c, call, advance, approve, deps } = fixture();
  await call("configure", sender);
  await call("preview", { ...draft, letters: [{ ...letter, subject: "Hi\r\nBcc: a@example.org" }] }, 400);
  const old = await call("preview", draft);
  advance(900001);
  await call("approve", { id: old.id, confirm: true }, 400);
  let attempts = 0;
  deps.dispatch = async () => {
    attempts++;
    throw Error("timeout");
  };
  const { id } = await call("preview", draft);
  await approve(id);
  await c.tick();
  await c.tick();
  assert.equal(attempts, 1);
  assert.equal(c.details(id)[0].state, "unknown");
});

test("服务商返回重定向时结果记为不明并暂停，不自动重发", async () => {
  const { c, call, approve, deps } = fixture();
  await call("configure", sender);
  let attempts = 0;
  deps.dispatch = async () => {
    attempts++;
    return Response.json({ id: "gmail" }, { status: 302, headers: { Location: "https://elsewhere.example.org/" } });
  };
  const { id } = await call("preview", draft);
  await approve(id);
  await c.tick();
  await c.tick();
  assert.equal(attempts, 1);
  assert.equal(c.details(id)[0].state, "unknown");
  assert.equal(c.details(id)[0].sent, null);
  assert.equal(c.activities()[0].state, "paused");
});

test("Apollo 按 ID 补全并限制对外参数，搜索不返回邮箱，移除密钥后旧工具也失效", async () => {
  const { c, call, deps } = fixture();
  const seen: Request[] = [];
  const person = {
    id: "a01",
    name: "Test",
    email: address,
    personal_emails: ["private@example.org"],
    email_status: "verified",
  };
  deps.dispatch = async (input, init) => {
    seen.push(new Request(input, init));
    return Response.json({ people: [person], person });
  };
  await call("apollo", { password: credentials.password });
  const setup = await (await c.handle(new Request(base), base)).text();
  assert.ok(!setup.includes(credentials.password));
  const [search, enrich] = c.tools();
  const ctx = { signal: new AbortController().signal } as never;
  assert.ok(enrich.needsApproval?.({ id: "a01" }));
  const result = await search.run!({ title: "Director", domain: "example.org" }, ctx);
  assert.ok(!result.text.includes("@"));
  assert.equal(seen[0].headers.get("X-Api-Key"), credentials.password);
  assert.deepEqual((await seen[0].json()).person_titles, ["Director"]);
  const enriched = await enrich.run!({ id: "a01", reveal_phone_number: true }, ctx);
  assert.equal(JSON.parse(enriched.text).email, address);
  assert.ok(!enriched.text.includes("private"));
  assert.deepEqual(await seen[1].json(), { id: "a01", reveal_personal_emails: false, reveal_phone_number: false });
  await call("apollo", { remove: true });
  assert.equal(c.tools().length, 0);
  await assert.rejects(enrich.run!({ id: "a01" }, ctx));
  assert.equal(seen.length, 2);
});

test("SMTP 通过独立 TLS 连接逐封投递，活动统计工具只返回聚合值", async () => {
  const { c, call, account, deps, approve } = fixture();
  account.auth = "password";
  let raw = "";
  deps.connect = (host, port, tls) => {
    assert.deepEqual([host, port, tls], ["smtp.example.org", 465, true]);
    return {
      readable: new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              "220 OK\r\n250-test\r\n250 AUTH LOGIN\r\n334 user\r\n334 pass\r\n235 OK\r\n250 OK\r\n250 OK\r\n354 DATA\r\n250 OK\r\n",
            ),
          );
        },
      }),
      writable: new WritableStream({
        write(chunk) {
          raw += new TextDecoder().decode(chunk);
        },
      }),
      close() {},
    };
  };
  await call("configure", { ...sender, host: "smtp.example.org", username: ses.from, password: "specific" });
  const { id } = await call("preview", draft);
  await approve(id);
  await c.tick();
  assert.ok(raw.includes("AUTH LOGIN\r\n" + btoa(ses.from) + "\r\n" + btoa("specific") + "\r\n"));
  assert.ok(raw.endsWith("\r\n.\r\n"));
  assert.ok(raw.includes("RCPT TO:<" + address + ">"));
  const stats = await c.tools()[0].run!({ id }, {} as never);
  assert.equal(JSON.parse(stats.text).counts.sent, 1);
  assert.ok(!stats.text.includes(address));
});

test("千行 Newsletter 只接受本主题已授权、去重后的地址，发送前再核对撤回", async () => {
  const { c, call, approve, requests } = fixture();
  await call("configure", ses);
  const emails = Array.from({ length: 1000 }, (_, i) => "test" + i + "@example.org");
  const permission = { topic: "news", allow: true, evidence: "internal form" };
  await call("permission", { ...permission, emails: emails.slice(0, 900) });
  await call("permission", { ...permission, topic: "*", allow: false, emails: emails.slice(1, 10) });
  const letters = emails.map((email) => ({ ...letter, email }));
  letters[998].email = "TEST0@example.org";
  letters[999].email = "invalid";
  const r = await call("preview", { ...draft, sender: "ses", purpose: "newsletter", topic: "news", letters });
  assert.equal(r.letters.length, 891);
  assert.equal(r.excluded.length, 109);
  await approve(r.id);
  await call("permission", { ...permission, emails: [emails[0]], allow: false });
  await c.tick();
  assert.equal(requests.length, 0);
  assert.equal(c.details(r.id)[0].state, "skipped");
  await c.tick();
  assert.equal(requests.length, 1);
  assert.deepEqual((await requests[0].json()).Destination.ToAddresses, [emails[10]]);
});

test("同一 Smartlead 活动中已提交的客户不再导入，其他账号无法查询或取消", async () => {
  const { c, call, approve, requests, token } = fixture();
  await call("configure", smart);
  const input = { ...draft, sender: "smartlead" };
  const a = await call("preview", input),
    b = await call("preview", input);
  await approve(a.id);
  await approve(b.id);
  await c.tick();
  await c.tick();
  assert.equal(requests.length, 1);
  assert.equal(c.details(b.id)[0].state, "skipped");
  assert.equal((await call("preview", input)).letters.length, 0);
  const other = fixture();
  assert.deepEqual(other.c.details(a.id), []);
  await other.call("approve", { id: a.id, confirm: true }, 400);
  assert.equal((await other.c.callback(new Request(base), "open", token())).status, 404);
  assert.equal(c.details(a.id)[0].opened, null);
});

test("试发单独确认且只投递到发件地址，不会批准正式名单", async () => {
  const { c, call, approve, requests } = fixture();
  await call("configure", sender);
  await call("configure", smart);
  await call("preview", { ...draft, proof: true, sender: "smartlead" }, 400);
  const input = { ...draft, letters: [letter, { ...letter, email: "two@example.org" }] };
  await call("preview", input);
  const r = await call("preview", { ...input, proof: true });
  assert.equal(r.letters.length, 1);
  assert.equal(r.letters[0].email, ses.from);
  await c.tick();
  assert.equal(requests.length, 0);
  await approve(r.id);
  await c.tick();
  assert.equal(requests.length, 1);
  const raw = Buffer.from((await requests[0].json()).raw, "base64url").toString();
  assert.ok(raw.includes("To: " + ses.from));
  assert.ok(!raw.includes(address));
  assert.equal(c.activities().length, 1);
});

const optIn = { emails: [address], topic: "news", allow: true, evidence: "Signed form" };
const issue = { ...draft, purpose: "newsletter", topic: "news" };
const recovery = { email: address, topic: "news", confirm: true, evidence: "New form after opt-out" };
const unsub = (c: Campaigns, token: string) => c.callback(new Request(base, { method: "POST" }), "unsubscribe", token);

test("批量登记跳过退订，单人重新授权后同一封旧邮件仍能退订", async () => {
  const { c, call, approve, token } = fixture();
  await call("configure", sender);
  await call("permission", optIn);
  const { id } = await call("preview", issue);
  await approve(id);
  await c.tick();
  await unsub(c, token());
  const updated = await call("permission", { ...optIn, emails: [address, "second@example.org"] });
  assert.equal(updated.skipped, 1);
  assert.equal((await call("preview", issue)).letters.length, 0);
  await call("restore", { ...recovery, confirm: false }, 400);
  await call("restore", { ...recovery, emails: [address] }, 400);
  await call("restore", recovery);
  assert.equal((await call("preview", issue)).letters.length, 1);
  await unsub(c, token());
  assert.equal((await call("preview", issue)).letters.length, 0);
  assert.equal((await call("preview", draft)).letters.length, 1);
});

test("试发邮件退订不影响真实许可，解除全局停发只作用于单个地址", async () => {
  const { c, call, approve, token, deps } = fixture();
  await call("configure", sender);
  const { id } = await call("preview", { ...draft, proof: true });
  await approve(id);
  await c.tick();
  assert.match(await (await unsub(c, token())).text(), /unchanged/);
  const own = { ...draft, letters: [{ ...letter, email: ses.from }] };
  assert.equal((await call("preview", own)).letters.length, 1);
  await call("permission", { ...optIn, emails: [ses.from, address], topic: "*", allow: false, evidence: "manual" });
  await call("restore", { ...recovery, topic: "*", email: ses.from });
  assert.equal((await call("preview", own)).letters.length, 1);
  assert.equal((await call("preview", draft)).letters.length, 0);
  assert.equal(deps.sql.exec("SELECT * FROM mail_permission_log WHERE topic='*' AND allowed=1").toArray().length, 1);
});

test("停用 SES 后仍验证历史事件，旧密钥不能给新活动发事件，投诉不能被手工停发覆盖", async () => {
  const { c, call, approve, token, advance, deps } = fixture();
  await call("configure", ses);
  await call("permission", optIn);
  const first = await call("preview", { ...issue, sender: "ses" });
  await approve(first.id);
  await c.tick();
  const event = (key: string, target: string, eventType = "Complaint") =>
    c.callback(
      new Request(base, {
        method: "POST",
        headers: { "x-ardelva-event-key": key },
        body: JSON.stringify({ detail: { eventType, mail: { tags: { ardelva: [target] } } } }),
      }),
      "events",
      "ses",
    );
  await call("remove", { id: "ses" });
  assert.equal(deps.sql.exec("SELECT * FROM mail_senders").toArray().length, 0);
  assert.equal((await event("no", token())).status, 404);
  assert.equal((await event(ses.webhook, token())).status, 204);
  assert.equal(c.details(first.id)[0].blocked, "complaint");
  await call("permission", { ...optIn, topic: "*", allow: false, evidence: "manual" });
  await call("restore", { ...recovery, topic: "*" }, 400);
  const other = "second@example.org";
  await call("configure", { ...ses, webhook: "s".repeat(42), limit: 5 });
  await call("permission", { ...optIn, emails: [other] });
  const next = await call("preview", { ...issue, sender: "ses", letters: [{ ...letter, email: other }] });
  await approve(next.id);
  await c.tick();
  const otherToken = String(deps.sql.exec("SELECT token FROM mail_deliveries WHERE email=?", other).toArray()[0].token);
  assert.equal((await event(ses.webhook, otherToken)).status, 404);
  assert.equal((await event(ses.webhook, token(), "Delivery")).status, 204);
  advance(91 * 86400000);
  await c.tick();
  assert.equal((await event(ses.webhook, token(), "Click")).status, 404);
  assert.equal(deps.sql.exec("SELECT * FROM mail_callback_keys").toArray().length, 1);
});

test("删除来源表格暂停队列并拒绝恢复和旧预览，仍可从全部活动取消", async () => {
  const { c, call, approve, requests, deps } = fixture();
  await call("configure", sender);
  const a = await call("preview", draft),
    b = await call("preview", draft);
  await approve(a.id);
  deps.sourceAvailable = () => false;
  c.pauseTable(draft.table);
  assert.equal(c.activities()[0].state, "paused");
  await call("resume", { id: a.id }, 400);
  await call("approve", { id: b.id, confirm: true }, 400);
  await c.tick();
  assert.equal(requests.length, 0);
  await call("cancel", { id: a.id });
  assert.equal(c.details(a.id)[0].state, "cancelled");
});

test("429 和明确的 408 遵守 Retry-After，重试成功后清除提示", async () => {
  const { c, call, approve, deps, now, advance } = fixture();
  await call("configure", sender);
  let n = 0;
  deps.dispatch = async () => {
    n++;
    if (n === 1) return new Response(null, { status: 429, headers: { "Retry-After": "5" } });
    if (n === 2)
      return new Response(null, { status: 408, headers: { "Retry-After": new Date(now() + 10000).toUTCString() } });
    return Response.json({ id: "MsgID" });
  };
  const { id } = await call("preview", draft);
  await approve(id);
  await c.tick(10);
  assert.equal(c.nextDue(), now() + 5000);
  assert.equal(c.activities()[0].state, "active");
  advance(5000);
  await c.tick();
  assert.equal(c.nextDue(), now() + 10000);
  advance(9999);
  await c.tick();
  assert.equal(n, 2);
  advance(1);
  await c.tick();
  assert.equal(n, 3);
  assert.equal(c.details(id)[0].reason, null);
  c.reply(parseMail("From: " + address + "\r\nIn-Reply-To: <MSGID@example.org>\r\n\r\nOK"));
  assert.equal(c.details(id)[0].replied, now());
});

test("SMTP 550 只跳过单个收件人，后续同一批成功邮件复用 TLS 登录", async () => {
  const { c, call, approve, deps, account } = fixture();
  account.auth = "password";
  let sessions = 0,
    output = "";
  deps.connect = () => {
    sessions++;
    const responses =
      "220 hi\r\n250 ok\r\n334 user\r\n334 pass\r\n235 logged in\r\n" +
      (sessions === 1 ? "250 ok\r\n550 no such recipient\r\n" : "250 ok\r\n250 ok\r\n354 data\r\n250 ok\r\n".repeat(2));
    return {
      readable: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(responses));
          ctrl.close();
        },
      }),
      writable: new WritableStream({
        write(chunk) {
          output += new TextDecoder().decode(chunk);
        },
      }),
      close() {},
    };
  };
  await call("configure", { ...sender, limit: 5, host: "smtp.example.org", username: ses.from, password: "specific" });
  const { id } = await call("preview", {
    ...draft,
    letters: [1, 2, 3].map((i) => ({ ...letter, email: i + "@example.org" })),
  });
  await approve(id);
  await c.tick(10);
  assert.deepEqual(
    c.details(id).map((d) => d.state),
    ["failed", "accepted", "accepted"],
  );
  assert.equal(sessions, 2);
  assert.equal(output.match(/AUTH LOGIN/g)?.length, 2);
  assert.equal(c.activities()[0].state, "done");
});

test("正文链接排除中英文标点，保留 URL 中配对括号和转义", () => {
  const html = htmlBody(
    "详情见 https://example.org/demo，欢迎回复。 (https://example.org/wiki/A(b)). https://a.test/?x=1&y=2.",
  );
  assert.match(html, /demo">https:\/\/example.org\/demo<\/a>，欢迎回复。/);
  assert.ok(html.includes('href="https://example.org/wiki/A(b)"'));
  assert.ok(html.includes('href="https://a.test/?x=1&amp;y=2"'));
});

test("网址后紧接汉字、引号或全角符号时，链接与正文分开", () => {
  for (const suffix of ["欢迎回复", "」结束", "』详情", "…更多", "～请查收", "✨<内容>"]) {
    const url = "https://example.com/demo";
    assert.equal(
      htmlBody("详情见" + url + suffix),
      '详情见<a href="' + url + '">' + url + "</a>" + suffix.replace("<", "&lt;").replace(">", "&gt;"),
    );
  }
  const encoded = "https://example.com/%E4%B8%AD%E6%96%87";
  assert.equal(htmlBody(encoded + "详情"), '<a href="' + encoded + '">' + encoded + "</a>详情");
});
