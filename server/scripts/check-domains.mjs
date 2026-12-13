// Public GET requests only. Never forward credentials or follow redirects to another origin.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

export async function checkDomains(gatewaysOnly, request = fetch) {
  const failures = [];
  async function check(url, validate) {
    try {
      const response = await request(url, { redirect: "manual", signal: AbortSignal.timeout(10000) });
      await validate(response);
    } catch {
      failures.push(url);
    }
  }
  for (const host of ["tg.ardelva.ai", "tg.asteraix.com"]) {
    await check("https://" + host + "/v1/models", async response => {
      assert.equal(response.status, 200);
      const ids = new Set((await response.json()).data.map(m => m.id));
      for (const model of ["inkling-2-small", "Qwen3-Embedding-8B", "Qwen3-Reranker-4B", "Qwen3-ASR-1.7B"])
        assert.ok(ids.has(model));
    });
  }
  if (!gatewaysOnly) for (const host of ["app.ardelva.com", "agent.ardelva.ai"]) {
    const origin = "https://" + host;
    await check(origin + "/api/health", async response => {
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.ok(body.ok && body.service === "ardelva-agent" && body.login === "oidc");
    });
    await check(origin + "/auth/login", response => {
      assert.equal(response.status, 302);
      const target = new URL(response.headers.get("location"));
      assert.equal(target.origin, "https://auth.asteraix.com");
      assert.equal(target.searchParams.get("redirect_uri"), origin + "/auth/callback");
      const cookie = response.headers.get("set-cookie") ?? "";
      assert.match(cookie, /;\s*Secure\b/i);
      assert.doesNotMatch(cookie, /;\s*Domain=/i);
    });
  }
  if (failures.length) throw new Error("无法访问或响应不符合预期，请检查 " + failures.join("、"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const gatewaysOnly = process.argv.includes("--gateways");
  checkDomains(gatewaysOnly).then(() => {
    console.log(gatewaysOnly ? "新旧网关的四项模型均已列出" : "新旧网关、应用健康状态和登录跳转均通过检查");
  }).catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
