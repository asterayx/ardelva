import { test } from "node:test";
import assert from "node:assert/strict";
import { checkOrigin, probeProof, resetOriginCheck } from "../src/originCheck";

const env = { PUBLIC_URL: "https://agent.example.com", MASTER_KEY: "k1" };

/// 假的对外地址：answer 按请求的随机数决定返回什么
function fake(answer: (nonce: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    calls.push(u.origin + u.pathname);
    return answer(u.searchParams.get("probe") ?? "");
  }) as typeof fetch;
  return { fetcher, calls };
}
const health = (body: object) => Response.json({ ok: true, service: "ardelva-agent", origin: "https://agent.example.com", ...body });

test("proof：同一份密钥、同一个随机数结果一样；换密钥、随机数不合格时不同或没有", async () => {
  const n = "a".repeat(24);
  assert.equal(await probeProof({ MASTER_KEY: "k1" }, n), await probeProof({ MASTER_KEY: "k1" }, n));
  assert.notEqual(await probeProof({ MASTER_KEY: "k1" }, n), await probeProof({ MASTER_KEY: "k2" }, n));
  assert.match((await probeProof({ MASTER_KEY: "k1" }, n))!, /^[0-9a-f]{32}$/);
  assert.equal(await probeProof({}, n), null);
  assert.equal(await probeProof({ MASTER_KEY: "k1" }, "short"), null);
  assert.equal(await probeProof({ MASTER_KEY: "k1" }, "a".repeat(20) + "/../"), null);
});

test("对外地址打到这台：ok；另一台 Ardelva（密钥不同）：other，带它的对外地址", async () => {
  resetOriginCheck();
  const same = fake(async (n) => health({ proof: await probeProof(env, n) }));
  const r = await checkOrigin(env, { force: true, fetcher: same.fetcher });
  assert.equal(r.result, "ok");
  assert.equal(r.configured, "https://agent.example.com");
  assert.deepEqual(same.calls, ["https://agent.example.com/api/health"]);

  const other = fake(async (n) => health({ origin: "https://old.example.com", proof: await probeProof({ MASTER_KEY: "another" }, n) }));
  const o = await checkOrigin(env, { force: true, fetcher: other.fetcher });
  assert.deepEqual([o.result, o.detail], ["other", "https://old.example.com"]);
});

test("不是 Ardelva、跳转、报错、超时、没配置", async () => {
  resetOriginCheck();
  const run = (answer: (n: string) => Response | Promise<Response>) => checkOrigin(env, { force: true, fetcher: fake(answer).fetcher });
  assert.equal((await run(() => new Response("<html>nginx</html>", { headers: { "content-type": "text/html" } }))).result, "foreign");
  const redirect = await run(() => new Response(null, { status: 301, headers: { location: "https://www.example.com/" } }));
  assert.deepEqual([redirect.result, redirect.detail], ["redirect", "https://www.example.com/"]);
  const bad = await run(() => new Response("", { status: 502 }));
  assert.deepEqual([bad.result, bad.detail], ["unreachable", "HTTP 502"]);
  const timeout = await checkOrigin(env, { force: true, fetcher: (async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }) as typeof fetch });
  assert.deepEqual([timeout.result, timeout.detail], ["unreachable", "timeout"]);
  // 没有密钥：能确认是 Ardelva，不能确认是不是这台
  const noKey = await checkOrigin({ PUBLIC_URL: env.PUBLIC_URL }, { force: true, fetcher: fake(() => health({})).fetcher });
  assert.equal(noKey.result, "unknown");
  // 云端不配 PUBLIC_URL：不验证，也不发请求
  const none = fake(() => health({}));
  assert.equal((await checkOrigin({ MASTER_KEY: "k1" }, { force: true, fetcher: none.fetcher })).result, "none");
  assert.equal(none.calls.length, 0);
  assert.deepEqual([(await checkOrigin({ PUBLIC_URL: "not a url", MASTER_KEY: "k1" }, { force: true })).detail], ["invalid"]);
});

test("结果缓存一分钟，force 才重新验证；同时点多次只发一个请求", async () => {
  resetOriginCheck();
  let now = 1_000_000;
  const f = fake(async (n) => health({ proof: await probeProof(env, n) }));
  const opts = { fetcher: f.fetcher, now: () => now };
  await Promise.all([checkOrigin(env, opts), checkOrigin(env, opts), checkOrigin(env, { ...opts, force: true })]);
  assert.equal(f.calls.length, 1);
  now += 30_000;
  await checkOrigin(env, opts);
  assert.equal(f.calls.length, 1);
  now += 31_000;
  await checkOrigin(env, opts);
  assert.equal(f.calls.length, 2);
  await checkOrigin(env, { ...opts, force: true });
  assert.equal(f.calls.length, 3);
  // 改了 PUBLIC_URL（重启后）：缓存作废
  await checkOrigin({ ...env, PUBLIC_URL: "https://new.example.com" }, opts);
  assert.equal(f.calls.at(-1), "https://new.example.com/api/health");
});
