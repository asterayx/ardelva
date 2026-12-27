import { htmlBody, markdownToSafeHtml } from "../src/mail/delivery";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { Campaigns, normalizeThreadId, parseAllowlist, parseOutboundMode } from "../src/mail/campaigns";
import type { MailAccount, MailDeps } from "../src/mail";
import { parseMail } from "../src/mail/mime";
import { SecretBox } from "../src/secure";
import { TablesService } from "../src/tables";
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
  assert.equal(r.redirect, "error");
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

test("Gate 0：默认 sandbox 仅允许发件人本人和白名单，off 彻底阻断审批与队列", async () => {
  assert.equal(parseOutboundMode(undefined), "sandbox");
  assert.equal(parseOutboundMode("live"), "live");
  assert.equal(parseOutboundMode("off"), "off");
  assert.deepEqual(parseAllowlist(" @internal.test, qa@partner.org "), ["@internal.test", "qa@partner.org"]);

  const { c, call, approve, deps, requests } = fixture();
  let mode: "off" | "sandbox" | "live" = "sandbox";
  deps.outboundMode = () => mode;
  deps.allowlist = () => ["@internal.test", "qa@partner.org"];
  await call("configure", { ...sender, limit: 10 });

  const sandboxPreview = await call("preview", {
    ...draft,
    letters: [
      { ...letter, email: ses.from },
      { ...letter, email: "alice@internal.test" },
      { ...letter, email: "qa@partner.org" },
      { ...letter, email: "external@customer.com" },
    ],
  });
  assert.equal(sandboxPreview.letters.length, 3);
  assert.equal(sandboxPreview.excluded.length, 1);
  assert.equal(sandboxPreview.excluded[0].email, "external@customer.com");
  assert.match(sandboxPreview.excluded[0].reason, /沙盒模式/);
  assert.equal(sandboxPreview.gates.mode, "sandbox");

  // 审批时 live，随后切回 sandbox，process() 仍会拦截外部地址
  mode = "live";
  const livePreview = await call("preview", draft);
  assert.equal(livePreview.letters.length, 1);
  await approve(livePreview.id);
  mode = "sandbox";
  await c.tick(5);
  assert.equal(requests.length, 0);
  assert.equal(c.details(livePreview.id)[0].state, "skipped");
  assert.match(c.details(livePreview.id)[0].reason ?? "", /沙盒模式/);

  // off 模式拒绝审批并跳过 tick
  mode = "live";
  const p2 = await call("preview", draft);
  mode = "off";
  await call("approve", { id: p2.id, confirm: true }, 400);
  mode = "live";
  const p3 = await call("preview", draft);
  await approve(p3.id);
  mode = "off";
  await c.tick(5);
  assert.equal(requests.length, 0);
  assert.equal(c.details(p3.id)[0].state, "queued");
});

test("Gate 1：渠道验活门禁（unverified -> proof_only -> live_ready）与非凭据编辑不失效", async () => {
  const { c, call, approve, deps } = fixture();
  deps.requireChannelGate = true;
  await call("configure", { ...sender, limit: 10 });

  const setup0 = await (await c.handle(new Request(base), base)).json() as any;
  assert.equal(setup0.senders[0].status, "unverified");

  const blocked = await call("preview", draft);
  assert.equal(blocked.gates.channelReady, false);
  await call("approve", { id: blocked.id, confirm: true }, 400);

  const tested = await call("test_sender", { id: "own" });
  assert.equal(tested.ok, true);
  const setup1 = await (await c.handle(new Request(base), base)).json() as any;
  assert.equal(setup1.senders[0].status, "proof_only");

  // 试发给自己放行，发送后升级为 live_ready
  const proof = await call("preview", { ...draft, proof: true });
  await approve(proof.id);
  await c.tick(5);
  const setup2 = await (await c.handle(new Request(base), base)).json() as any;
  assert.equal(setup2.senders[0].status, "live_ready");

  const live = await call("preview", draft);
  assert.equal(live.gates.channelReady, true);
  await approve(live.id);

  // 非凭据编辑（签名/上限/发送间隔）保留 revision、状态与进行中活动，不暂停
  const edited = await call("configure", { ...sender, limit: 20, signature: "Best", intervalSec: 30 });
  assert.equal(edited.status, "live_ready");
  assert.equal(c.activities().find((a) => a.id === live.id)?.state, "active");
});

test("Gate 2：占位符拦截、推测邮箱告警、SSOT 服务端回读与表版本校验、Newsletter Markdown 笔记与 >100 校样门禁", async () => {
  const { c, call, approve, deps, requests } = fixture();
  deps.requireChannelGate = true;
  let seq = 10;
  deps.readTableRows = (tableId, rowIds, expectedSeq) => {
    assert.equal(tableId, "customers");
    if (expectedSeq !== undefined && expectedSeq !== seq) return null;
    return {
      seq,
      rows: rowIds.map((id) => ({
        id,
        values: {
          邮箱: id === "r1" ? address : "extrap@example.org",
          邮件主题: id === "r1" ? "关于合作" : "Hello {{first_name}}",
          邮件正文: id === "r1" ? "正式内容，无占位符" : "正文含【待补充】",
          邮箱状态: id === "r1" ? "verified" : "extrapolated",
          姓名: "Alice Chen",
          公司: "Acme",
        },
      })),
    };
  };
  deps.readNote = (noteId, expectedRev) => {
    if (noteId !== "note-1") return null;
    if (expectedRev !== undefined && expectedRev !== 3) return null;
    return {
      id: "note-1",
      path: "Newsletter/四月产品月报.md",
      rev: 3,
      content: "---\nsubject: 四月产品月报\ntopic: product\n---\n\n# 核心更新\n\n- 支持 **Markdown** 与 [官网](https://example.org)\n- 防御 <script>alert(1)</script>\n",
    };
  };

  await call("configure", { ...sender, limit: 200 });
  // 完成一次试发达到 live_ready
  const p0 = await call("preview", { ...draft, proof: true });
  await approve(p0.id);
  await c.tick(5);

  // 表版本不一致时拒绝
  await call("preview", {
    sender: "own",
    title: "SSOT",
    purpose: "outreach",
    table: "customers",
    tableSeq: 9,
    rowIds: ["r1"],
    emailCol: "邮箱",
    subjectCol: "邮件主题",
    bodyCol: "邮件正文",
    statusCol: "邮箱状态",
    nameCol: "姓名",
    companyCol: "公司",
  }, 400);

  // SSOT 回读 + 占位符拦截
  const ssotPreview = await call("preview", {
    sender: "own",
    title: "SSOT",
    purpose: "outreach",
    table: "customers",
    tableSeq: 10,
    rowIds: ["r1", "r2"],
    emailCol: "邮箱",
    subjectCol: "邮件主题",
    bodyCol: "邮件正文",
    statusCol: "邮箱状态",
    nameCol: "姓名",
    companyCol: "公司",
  });
  assert.equal(ssotPreview.letters.length, 1);
  assert.equal(ssotPreview.letters[0].firstName, "Alice");
  assert.equal(ssotPreview.letters[0].lastName, "Chen");
  assert.equal(ssotPreview.letters[0].company, "Acme");
  assert.equal(ssotPreview.excluded.length, 1);
  assert.match(ssotPreview.excluded[0].reason, /占位符/);

  // 推测邮箱发出软警告但不拦截
  const extrapPreview = await call("preview", {
    ...draft,
    letters: [{ ...letter, emailStatus: "extrapolated" }],
  });
  assert.equal(extrapPreview.letters.length, 1);
  assert.ok(extrapPreview.warnings.some((w: string) => w.includes("extrapolated")));

  // Newsletter 绑定知识库 Markdown 笔记 + 版本校验 + 安全 HTML
  const mdHtml = markdownToSafeHtml("# 标题\n\n- **加粗** 与 `code` 与 [链接](https://example.org) 与 <script>x</script>\n");
  assert.match(mdHtml, /<h2>标题<\/h2>/);
  assert.match(mdHtml, /<strong>加粗<\/strong>/);
  assert.ok(mdHtml.includes('href="https://example.org/"'));
  assert.ok(!mdHtml.includes("<script>"));

  await call("permission", { emails: [address], topic: "product", allow: true, evidence: "opt-in" });
  await call("preview", {
    sender: "own",
    title: "月报",
    purpose: "newsletter",
    topic: "product",
    table: "customers",
    noteId: "note-1",
    noteRev: 2,
    letters: [{ email: address, subject: "", body: "" }],
  }, 400);

  const notePreview = await call("preview", {
    sender: "own",
    title: "月报",
    purpose: "newsletter",
    topic: "product",
    table: "customers",
    noteId: "note-1",
    noteRev: 3,
    rowIds: ["r1"],
    emailCol: "邮箱",
  });
  assert.equal(notePreview.letters.length, 1);
  assert.equal(notePreview.letters[0].subject, "四月产品月报");
  assert.ok(!notePreview.letters[0].body.includes("topic: product"));
  assert.ok(notePreview.letters[0].body.includes("# 核心更新"));
  await approve(notePreview.id);
  const reqCountBefore = requests.length;
  await c.tick(5);
  assert.equal(requests.length, reqCountBefore + 1);
  const sentRaw = Buffer.from((await requests[requests.length - 1].json()).raw, "base64url").toString();
  const htmlPartMatch = /Content-Type: text\/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(sentRaw);
  assert.ok(htmlPartMatch);
  const decodedHtml = Buffer.from(htmlPartMatch![1].replace(/\r\n/g, ""), "base64").toString("utf8");
  assert.match(decodedHtml, /<h2>核心更新<\/h2>/);
  assert.ok(!decodedHtml.includes("<script>alert(1)</script>"));

  // >100 人的 Newsletter 在无 24h 试发时触发 proofRequired（切换全新 ses 渠道测试）
  await call("configure", { ...ses, limit: 200 });
  const emails105 = Array.from({ length: 105 }, (_, i) => `reader${i}@example.org`);
  await call("permission", { emails: emails105, topic: "product", allow: true, evidence: "import" });
  const bigPreview = await call("preview", {
    sender: "ses",
    title: "大批量月报",
    purpose: "newsletter",
    topic: "product",
    table: "customers",
    letters: emails105.map((email) => ({ email, subject: "月报", body: "内容" })),
  });
  assert.equal(bigPreview.gates.proofRequired, true);
  await call("approve", { id: bigPreview.id, confirm: true }, 400);
});

test("Gate 3 & Gate 4：Step 2 已回复自动停发与同线程续发、纯文本冷邮件、发送间隔、Gmail threadId 别名回复、OOO、退订回复、DSN 退信与熔断恢复", async () => {
  const { c, call, approve, deps, requests, now, advance } = fixture();
  assert.equal(normalizeThreadId("18f0a"), String(BigInt("0x18f0a")));
  assert.equal(normalizeThreadId(String(BigInt("0x18f0a"))), String(BigInt("0x18f0a")));

  let seq = 0;
  deps.dispatch = async (input: RequestInfo, init: RequestInit) => {
    requests.push(new Request(input, init));
    seq++;
    return Response.json({ id: `gmail-${seq}`, threadId: `18f0${seq}` });
  };

  await call("configure", { ...sender, limit: 50, intervalSec: 45 });
  const a1 = "alice@acme.test", a2 = "bob@acme.test", a3 = "carol@acme.test";
  const step1 = await call("preview", {
    ...draft,
    plainTextOnly: true,
    step: 1,
    letters: [
      { email: a1, subject: "合作沟通", body: "Hi Alice", row: "r1" },
      { email: a2, subject: "合作沟通", body: "Hi Bob", row: "r2" },
      { email: a3, subject: "合作沟通", body: "Hi Carol", row: "r3" },
    ],
  });
  await approve(step1.id);
  // 首次 tick 受 intervalSec=45 控制，第 1 封发出，第 2 封延后 45 秒
  await c.tick(10);
  assert.equal(requests.length, 1);
  const raw1 = Buffer.from((await requests[0].json()).raw, "base64url").toString();
  assert.match(raw1, /Content-Type: text\/plain/);
  assert.doesNotMatch(raw1, /multipart\/alternative/);
  assert.doesNotMatch(raw1, /List-Unsubscribe-Post:/);

  advance(45000);
  await c.tick(10);
  assert.equal(requests.length, 2);
  advance(45000);
  await c.tick(10);
  assert.equal(requests.length, 3);

  // Alice 的同事用不同邮箱在同一 Gmail threadId 回复（Message-ID 被改写）
  c.reply(parseMail("From: colleague@acme.test\r\nSubject: Re: 合作沟通\r\n\r\nSounds great, let's schedule a call!"), "18f01");
  const d1 = c.details(step1.id);
  const rAlice = d1.find((x) => x.email === a1)!;
  assert.equal(rAlice.replied, now());
  assert.equal(rAlice.reply_intent, "正向·待约");
  assert.match(rAlice.reply_snippet ?? "", /schedule a call/);

  // Bob 自动休假回复（OOO）：记 auto_replied，不标 replied
  c.reply({ ...parseMail("From: " + a2 + "\r\nSubject: Re: 合作沟通\r\n\r\nOut of office"), auto: true }, "18f02");
  const rBob = c.details(step1.id).find((x) => x.email === a2)!;
  assert.equal(rBob.replied, null);
  assert.equal(rBob.auto_replied, now());

  // Carol 回复退订：自动写入全局停发名单
  c.reply(parseMail("From: " + a3 + "\r\nSubject: Re: 合作沟通\r\n\r\nPlease unsubscribe me from your list"), "18f03");
  const rCarol = c.details(step1.id).find((x) => x.email === a3)!;
  assert.equal(rCarol.reply_intent, "拒绝/退订");
  assert.equal(rCarol.blocked, "unsubscribe");

  // Step 2：Alice（已回复）与 Carol（已退订）自动排除，Bob 继承 In-Reply-To 与 threadId
  const step2 = await call("preview", {
    ...draft,
    step: 2,
    parentCampaign: step1.id,
    letters: [
      { email: a1, subject: "Re: 合作沟通", body: "跟进 Alice", row: "r1" },
      { email: a2, subject: "Re: 合作沟通", body: "跟进 Bob", row: "r2" },
      { email: a3, subject: "Re: 合作沟通", body: "跟进 Carol", row: "r3" },
    ],
  });
  assert.equal(step2.letters.length, 1);
  assert.equal(step2.letters[0].email, a2);
  assert.ok(step2.letters[0].inReplyTo);
  assert.equal(step2.letters[0].threadId, normalizeThreadId("18f02"));
  assert.equal(step2.excluded.length, 2);

  await approve(step2.id);
  advance(45000);
  await c.tick(10);
  const sentStep2 = await requests[3].json();
  assert.equal(sentStep2.threadId, normalizeThreadId("18f02"));
  const rawStep2 = Buffer.from(sentStep2.raw, "base64url").toString();
  assert.match(rawStep2, /In-Reply-To:/);
  assert.match(rawStep2, /References:/);

  // DSN 硬退信回传（mailer-daemon 550）自动标记 bounce 并全局拉黑
  const bobToken = String(deps.sql.exec("SELECT token FROM mail_deliveries WHERE email=? ORDER BY rowid DESC LIMIT 1", a2).toArray()[0].token);
  c.reply(
    parseMail(
      `From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>\r\nSubject: Delivery Status Notification (Failure)\r\n\r\n550 5.1.1 The email account that you tried to reach does not exist.\r\nFinal-Recipient: rfc822; ${a2}\r\nOriginal-Message-ID: <${bobToken}@example.org>\r\n`,
    ),
  );
  assert.equal(c.details(step2.id)[0].blocked, "bounce");
  assert.equal((await call("preview", { ...draft, letters: [{ ...letter, email: a2 }] })).letters.length, 0);

  // Tracking API 与助理 mail_campaign_recipients 工具
  const trackingRes = await c.handle(new Request(base + "?view=tracking&table=customers"), base);
  const trackingRows = (await trackingRes.json()) as any[];
  assert.ok(trackingRows.length >= 4);
  const recipientsTool = c.tools().find((t) => t.name === "mail_campaign_recipients")!;
  assert.ok(recipientsTool);
  const toolCtx = { signal: new AbortController().signal } as any;
  const repliedOnly = JSON.parse((await recipientsTool.run({ filter: "replied", table: "customers" }, toolCtx)).text);
  assert.ok(repliedOnly.recipients.some((r: any) => r.email === a1));
  const blockedOnly = JSON.parse((await recipientsTool.run({ filter: "blocked", table: "customers" }, toolCtx)).text);
  assert.ok(blockedOnly.recipients.some((r: any) => r.email === a2 && r.blocked === "bounce"));

  // 投诉触发熔断暂停，reset_breaker 后可恢复
  await call("configure", { ...ses, limit: 10 });
  await call("permission", { emails: [address, "next@example.org"], topic: "news", allow: true, evidence: "opt-in" });
  const ses1 = await call("preview", {
    sender: "ses",
    title: "SES 1",
    purpose: "newsletter",
    topic: "news",
    table: "customers",
    letters: [
      { email: address, subject: "新闻", body: "正文" },
      { email: "next@example.org", subject: "新闻", body: "正文" },
    ],
  });
  await approve(ses1.id);
  await c.tick(1);
  const sesToken = String(deps.sql.exec("SELECT token FROM mail_deliveries WHERE campaign_id=? AND email=?", ses1.id, address).toArray()[0].token);
  const cb = await c.callback(
    new Request(base, {
      method: "POST",
      headers: { "x-ardelva-event-key": ses.webhook },
      body: JSON.stringify({ detail: { eventType: "Complaint", mail: { tags: { ardelva: [sesToken] } } } }),
    }),
    "events",
    "ses",
  );
  assert.equal(cb.status, 204);
  assert.equal(c.activities().find((a) => a.id === ses1.id)?.state, "paused");
  await call("resume", { id: ses1.id }, 400);
  await call("reset_breaker", { id: "ses" });
  await call("resume", { id: ses1.id });
  assert.equal(c.activities().find((a) => a.id === ses1.id)?.state, "active");
});

test("独立商业 SMTP（587 STARTTLS + AUTH PLAIN）与多 Smartlead 活动、LeadSkipped 与 open_count/click_count", async () => {
  const { c, call, approve, deps, requests, now } = fixture();
  let startTlsCalls = 0;
  let sentWire = "";
  const makeSocket = (responses: string) => ({
    readable: new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(responses));
        ctrl.close();
      },
    }),
    writable: new WritableStream({
      write(chunk) {
        sentWire += new TextDecoder().decode(chunk);
      },
    }),
    close() {},
  });
  deps.connect = (_host, _port, tls) => {
    assert.equal(tls, "starttls");
    return {
      ...makeSocket("220 smtp.mailgun.org\r\n250-smtp.mailgun.org\r\n250-STARTTLS\r\n250 AUTH PLAIN LOGIN\r\n220 Ready\r\n"),
      startTls() {
        startTlsCalls++;
        return makeSocket(
          "250-smtp.mailgun.org\r\n250 AUTH PLAIN LOGIN\r\n235 Auth ok\r\n250 ok\r\n250 ok\r\n354 data\r\n250 queued\r\n221 bye\r\n",
        );
      },
    };
  };

  const created = await call("configure", {
    id: "smtp:mailgun-us",
    name: "Mailgun US",
    host: "smtp.mailgun.org",
    port: 587,
    security: "starttls",
    authMode: "plain",
    username: "postmaster@mg.example.org",
    from: "sales@mg.example.org",
    password: "mg-secret-password",
    outreach: true,
    newsletter: false,
    limit: 50,
  });
  assert.equal(created.id, "smtp:mailgun-us");

  const testRes = await call("test_sender", { id: "smtp:mailgun-us" });
  assert.equal(testRes.ok, true);
  assert.equal(startTlsCalls, 1);
  assert.match(sentWire, /STARTTLS/);
  assert.match(sentWire, /AUTH PLAIN /);

  const p = await call("preview", { ...draft, sender: "smtp:mailgun-us" });
  await approve(p.id);
  await c.tick(5);
  assert.equal(startTlsCalls, 2);
  assert.equal(c.details(p.id)[0].state, "accepted");

  // 多 Smartlead 活动 + sl_lead_email + open_count/click_count + LeadSkipped
  const sl2 = await call("configure", {
    ...smart,
    id: "smartlead:eu-ops",
    name: "Smartlead EU",
    campaign: "999",
    limit: 10,
    webhook: "whsec_" + btoa("eu-test!".repeat(4)),
  });
  assert.equal(sl2.id, "smartlead:eu-ops");

  deps.dispatch = async (input: RequestInfo, init: RequestInit) => {
    const req = new Request(input, init);
    requests.push(req);
    if (req.url.includes("/campaigns/999/webhooks")) {
      return Response.json([
        {
          email_campaign_id: 999,
          webhook_url: base + "/events/smartlead",
          event_types: ["EMAIL_SENT", "EMAIL_OPEN", "EMAIL_LINK_CLICK", "EMAIL_REPLY", "EMAIL_BOUNCE", "LEAD_UNSUBSCRIBED"],
          secret_key: "whsec_" + btoa("eu-test!".repeat(4)),
          is_active: true,
        },
      ]);
    }
    if (req.url.endsWith("/campaigns/999")) {
      return Response.json({ id: 999, status: "PAUSED" });
    }
    // 第一次导入正常，第二次模拟 duplicate_count 跳过
    const body = await req.clone().json() as any;
    if (body.lead_list?.[0]?.email === "dup@example.org") {
      return Response.json({ ok: true, upload_count: 0, duplicate_count: 1 });
    }
    return Response.json({ ok: true, upload_count: 1 });
  };

  const slInspect = await call("test_sender", { id: "smartlead:eu-ops" });
  assert.equal(slInspect.ok, true);

  const slPreview = await call("preview", {
    ...draft,
    sender: "smartlead:eu-ops",
    letters: [
      { email: address, subject: "EU", body: "Hi", firstName: "Jane", lastName: "Doe", company: "Nordic", linkedin: "https://linkedin.com/in/jane" },
      { email: "dup@example.org", subject: "EU", body: "Hi" },
    ],
  });
  await approve(slPreview.id);
  await c.tick(5);
  const slDetails = c.details(slPreview.id);
  assert.equal(slDetails.find((x) => x.email === address)?.state, "imported");
  assert.equal(slDetails.find((x) => x.email === "dup@example.org")?.state, "skipped");

  // 验证 Smartlead Webhook 使用 sl_lead_email 累加 open_count 和 click_count
  const secretBytes = Buffer.from("eu-test!".repeat(4));
  const postSlEvent = async (eventId: string, payload: object) => {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(now() / 1000));
    const sig = "v1," + createHmac("sha256", secretBytes).update(`${eventId}.${ts}.${body}`).digest("base64");
    return c.callback(
      new Request(base, {
        method: "POST",
        headers: { "webhook-id": eventId, "webhook-timestamp": ts, "webhook-signature": sig },
        body,
      }),
      "events",
      "smartlead",
    );
  };
  assert.equal((await postSlEvent("ev-1", { event_type: "EMAIL_OPEN", campaign_id: "999", sl_lead_email: address })).status, 204);
  assert.equal((await postSlEvent("ev-2", { event_type: "EMAIL_OPEN", campaign_id: "999", sl_lead_email: address })).status, 204);
  assert.equal((await postSlEvent("ev-3", { event_type: "EMAIL_LINK_CLICK", campaign_id: "999", sl_lead_email: address })).status, 204);
  const updated = c.details(slPreview.id).find((x) => x.email === address)!;
  assert.equal(updated.open_count, 2);
  assert.equal(updated.click_count, 1);
});

test("Apollo 多条件搜索、批量补全（含审批卡与禁止私人邮箱/电话）及连通性测试", async () => {
  const { c, call, deps } = fixture();
  const apolloRequests: { url: string; body: any }[] = [];
  deps.dispatch = async (input: RequestInfo, init: RequestInit) => {
    const req = new Request(input, init);
    const body = req.method === "POST" ? await req.json() : null;
    apolloRequests.push({ url: req.url, body });
    if (req.url.includes("mixed_people/api_search")) {
      return Response.json({
        pagination: { total_entries: 42, page: 1, per_page: 2 },
        people: [
          {
            id: "p1",
            first_name: "Elena",
            last_name: "Rostova",
            title: "VP Supply Chain",
            city: "Chicago",
            country: "US",
            email_status: "verified",
            organization: { name: "CargoFlow", primary_domain: "cargoflow.io", website_url: "https://cargoflow.io", estimated_num_employees: 450, industry: "Logistics" },
          },
        ],
      });
    }
    if (req.url.includes("people/bulk_match")) {
      return Response.json({
        matches: [
          {
            id: "p1",
            name: "Elena Rostova",
            title: "VP Supply Chain",
            email: "elena@cargoflow.io",
            email_status: "verified",
            organization: { name: "CargoFlow", primary_domain: "cargoflow.io", website_url: "https://cargoflow.io", estimated_num_employees: 450, industry: "Logistics" },
          },
          null,
        ],
      });
    }
    return Response.json({ ok: true });
  };

  await call("apollo", { password: "apollo-test-key" });
  const ping = await call("test_apollo", {});
  assert.equal(ping.ok, true);

  const tools = c.tools();
  const searchTool = tools.find((t) => t.name === "apollo_people_search")!;
  const batchTool = tools.find((t) => t.name === "apollo_enrich_people")!;
  assert.ok(searchTool && batchTool);
  const toolCtx = { signal: new AbortController().signal } as any;

  const searchOut = JSON.parse(
    (
      await searchTool.run(
        {
          titles: ["VP Supply Chain", "Head of Logistics"],
          locations: ["United States"],
          employee_ranges: ["201,500"],
          email_status: ["verified"],
          limit: 2,
        },
        toolCtx,
      )
    ).text,
  );
  assert.equal(searchOut.total, 42);
  assert.equal(searchOut.people[0].website, "https://cargoflow.io");
  assert.equal(searchOut.people[0].employees, 450);
  assert.equal(searchOut.people[0].email, undefined);

  const approval = batchTool.prepareApproval!({
    people: [
      { id: "p1" },
      { first_name: "Mark", last_name: "Lee", domain: "acme.com" },
    ],
  });
  assert.match(approval.detail, /2 位联系人/);
  const batchOut = JSON.parse(
    (
      await batchTool.run(
        {
          people: [
            { id: "p1" },
            { first_name: "Mark", last_name: "Lee", domain: "acme.com" },
          ],
        },
        toolCtx,
      )
    ).text,
  );
  assert.equal(batchOut.length, 2);
  assert.equal(batchOut[0].email, "elena@cargoflow.io");
  assert.equal(batchOut[1], null);
  const bulkReq = apolloRequests.find((r) => r.url.includes("people/bulk_match"))!;
  assert.equal(bulkReq.body.reveal_personal_emails, false);
  assert.equal(bulkReq.body.reveal_phone_number, false);
});

test("统一 TextAnchor 协议：TablesService.contextFor 支持 output='cell' 表格单元格选区改写提示", () => {
  const svc = new TablesService({
    sql: fakeSql(),
    changed() {},
    timeZone: () => "Asia/Shanghai",
    note: () => null,
    findNote: () => null,
    searchNotes: () => [],
  });
  svc.init();
  const table = svc.createTable({
    name: "客户名单",
    columns: [
      { name: "姓名", type: "text" },
      { name: "邮件正文", type: "text" },
    ],
  });
  const inserted = svc.insertRows(table.id, [{ 姓名: "Alice", 邮件正文: "Hi Alice, we help automate warehousing." }]);
  const rowId = inserted[0].id;
  const bodyCol = table.columns.find((c) => c.name === "邮件正文")!;
  const prompt = svc.contextFor({
    output: "cell",
    anchor: { before: "Hi Alice, ", selected: "we help automate warehousing.", after: "" },
    table: { id: table.id, name: table.name, rows: [rowId], cell: { rowId, column: bodyCol.id } },
  });
  assert.match(prompt, /邮件正文/);
  assert.match(prompt, /⟨这里⟩/);
  assert.match(prompt, /不要调用 table_update/);
});

