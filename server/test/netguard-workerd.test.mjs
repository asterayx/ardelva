// Runs safeFetch and its self-host DNS guard with the real workerd fetch. netguard.test.ts runs
// on Node, which accepts options (redirect: "error") that workerd rejects.
// All outbound traffic is answered locally.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const TARGET = "https://public.example.com/ok";
const GUARD = "http://guard.test/resolve?host=public.example.com";

let mf;
let guard; // answers the DNS guard request
let target; // answers every other request
const outbound = [];

before(async () => {
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    format: "esm",
    external: ["cloudflare:*", "node:*"],
    stdin: {
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      contents: `
        import { configureNetGuard, NetGuardError, safeFetch } from "./src/netguard";
        configureNetGuard({ SELFHOST_DNS_GUARD: "http://guard.test/resolve" });
        export default {
          async fetch(req) {
            const { url, init } = await req.json();
            try {
              const res = await safeFetch(url, init);
              return Response.json({ status: res.status, text: await res.text() });
            } catch (e) {
              return Response.json({ error: e.message, guarded: e instanceof NetGuardError });
            }
          },
        };`,
    },
  });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      cf: false,
      modules: true,
      compatibilityDate: "2026-11-01",
      compatibilityFlags: ["nodejs_compat"],
      script: outputFiles[0].text,
      outboundService: (req) => {
        outbound.push(req.url);
        return new URL(req.url).hostname === "guard.test" ? guard() : target();
      },
    }),
  );
});
after(() => mf?.dispose());

const resolvesTo = (...addresses) => () => Response.json({ ok: true, addresses });

async function run(guardReply, { init, targetReply = () => new Response("reached") } = {}) {
  outbound.length = 0;
  guard = guardReply;
  target = targetReply;
  const res = await mf.dispatchFetch("http://localhost/", { method: "POST", body: JSON.stringify({ url: TARGET, init }) });
  return { ...(await res.json()), outbound: [...outbound] };
}

test("workerd：域名解析到公网地址时放行", async () => {
  assert.deepEqual(await run(resolvesTo("93.184.216.34")), { status: 200, text: "reached", outbound: [GUARD, TARGET] });
});

test("workerd：域名解析到内网地址时拦截，不发出请求", async () => {
  for (const addresses of [["127.0.0.1"], ["169.254.169.254"], ["fd00::1"], ["93.184.216.34", "10.0.0.5"]]) {
    const r = await run(resolvesTo(...addresses));
    assert.match(r.error, /内网或本机地址/, addresses.join());
    assert.equal(r.guarded, true);
    assert.deepEqual(r.outbound, [GUARD]);
  }
});

test("workerd：DNS 检查返回 3xx 时拦截，不跟随跳转", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    // The body looks like an approval, so only the status can make it fail.
    const redirect = () =>
      new Response(resolvesTo("93.184.216.34")().body, { status, headers: { Location: "http://elsewhere.test/" } });
    assert.deepEqual(await run(redirect), {
      error: `DNS 安全检查失败（HTTP ${status}）`,
      guarded: true,
      outbound: [GUARD],
    });
  }
});

test('workerd：safeFetch 接受 redirect: "error"，3xx 原样返回给调用方，不跟随', async () => {
  const targetReply = () => new Response("moved", { status: 302, headers: { Location: "https://elsewhere.example.org/" } });
  assert.deepEqual(await run(resolvesTo("93.184.216.34"), { init: { redirect: "error" }, targetReply }), {
    status: 302,
    text: "moved",
    outbound: [GUARD, TARGET],
  });
});
