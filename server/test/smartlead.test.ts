import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSmartlead } from "../scripts/check-smartlead";
import { verifySmartlead } from "../src/mail/events";

const env = {
  SMARTLEAD_API_KEY: "private-test-key",
  SMARTLEAD_CAMPAIGN_ID: "241",
  SMARTLEAD_WEBHOOK_URL: "https://app.example.org/api/outbound/" + "c".repeat(64) + "/events/smartlead",
  SMARTLEAD_WEBHOOK_SECRET: "whsec_" + btoa("test".repeat(8)),
};
const campaign = { id: 241, status: "PAUSED" };
const hook = {
  email_campaign_id: 241,
  webhook_url: env.SMARTLEAD_WEBHOOK_URL,
  signing_secret: env.SMARTLEAD_WEBHOOK_SECRET,
  event_types: ["EMAIL_SENT", "EMAIL_OPEN", "EMAIL_LINK_CLICK", "EMAIL_REPLY", "EMAIL_BOUNCE", "LEAD_UNSUBSCRIBED"],
};
async function run(config: NodeJS.ProcessEnv, ...responses: unknown[]) {
  const requests: Request[] = [];
  const logs: string[] = [];
  const ok = await checkSmartlead(
    config,
    async (url, init) => {
      requests.push(new Request(url, init));
      const value = responses.shift();
      if (value instanceof Error) throw value;
      return value instanceof Response ? value : Response.json(value);
    },
    (line) => logs.push(line),
  );
  const output = logs.join("\n");
  for (const value of [
    env.SMARTLEAD_API_KEY,
    env.SMARTLEAD_WEBHOOK_SECRET,
    env.SMARTLEAD_WEBHOOK_URL,
    "private@example.org",
  ])
    assert.ok(!output.includes(value));
  return { ok, requests, output };
}

test("Smartlead 验收只访问两个固定 GET 接口，密钥不出现在 URL 或输出中", async () => {
  const { ok, requests, output } = await run(env, campaign, [hook]);
  assert.equal(ok, true);
  assert.match(output, /未验证实际回调签名/);
  const url = "https://server.smartlead.ai/api/v1/campaigns/241";
  assert.deepEqual(
    requests.map((r) => r.url),
    [url, url + "/webhooks"],
  );
  for (const r of requests) {
    assert.equal(r.method, "GET");
    assert.equal(r.body, null);
    assert.equal(r.redirect, "manual");
    assert.equal(r.headers.get("X-API-Key"), env.SMARTLEAD_API_KEY);
  }
});

test("Smartlead 验收缺少凭据或参数非法时不联网，鉴权失败不会回退 URL 密钥或输出错误正文", async () => {
  for (const config of [
    {},
    { ...env, SMARTLEAD_CAMPAIGN_ID: "123?x" },
    { ...env, SMARTLEAD_WEBHOOK_SECRET: "invalid" },
  ]) {
    const result = await run(config);
    assert.equal(result.ok, false);
    assert.equal(result.requests.length, 0);
  }
  const failure = await run(env, new Response("private@example.org", { status: 401 }));
  assert.equal(failure.ok, false);
  assert.equal(failure.requests.length, 1);
  assert.match(failure.output, /HTTP 401/);
  assert.equal((await run(env, new Error(env.SMARTLEAD_API_KEY))).ok, false);
});

test("Smartlead 验收拒绝错误活动、未暂停、停用回调、缺失事件或不匹配的签名密钥", async () => {
  for (const value of [
    { ...campaign, id: 42 },
    { ...campaign, status: "ACTIVE" },
  ]) {
    const result = await run(env, value, [hook]);
    assert.equal(result.ok, false);
    assert.equal(result.requests.length, 1);
  }
  for (const value of [
    { email_campaign_id: 42 },
    { webhook_url: "https://other.test" },
    { enabled: false },
    { event_types: ["EMAIL_SENT"] },
    { signing_secret: "whsec_" + btoa("x".repeat(32)) },
    { signing_secret: null },
  ]) {
    assert.equal((await run(env, campaign, [{ ...hook, ...value }])).ok, false);
  }
});

test("签名样本只在本地按原始正文验签，不能重放、篡改或跨活动使用", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ardelva-verify-"));
  const file = join(dir, "sample.json");
  t.after(async () => {
    await unlink(file);
    await rmdir(dir);
  });
  const config = { ...env, SMARTLEAD_WEBHOOK_SAMPLE: file };
  const check = async (id: number, extra = "") => {
    const raw = JSON.stringify({ campaign_id: id, to_email: "private@example.org" }, null, 2);
    const ts = "1699000000";
    const sig = createHmac("sha256", Buffer.from(hook.signing_secret.slice(6), "base64"))
      .update("w." + ts + "." + raw)
      .digest("base64");
    const headers = { "webhook-id": "w", "webhook-timestamp": ts, "webhook-signature": "v1," + sig };
    assert.equal(
      await verifySmartlead(new Headers(headers), raw, hook.signing_secret, Number(ts) * 1000 + 301000),
      false,
    );
    await writeFile(file, JSON.stringify({ headers, body: raw + extra }));
    return (await run(config, campaign, [hook])).ok;
  };
  assert.equal(await check(241), true);
  assert.equal(await check(241, " "), false);
  assert.equal(await check(242), false);
});
