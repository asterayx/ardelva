// No credentials, redirects or writes. Only the demo domain is contacted.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

const base = "https://demo.ardelva.com";
const revision = process.env.GITHUB_SHA;
assert.match(revision, /^[0-9a-f]{40}$/);
const get = path => fetch(base + path, {redirect:"manual", signal:AbortSignal.timeout(10000)});
for (let attempt = 0; ; attempt++) {
  try {
    const health = await (await get("/api/health?release=" + revision + "&at=" + Date.now())).json();
    assert.equal(health.revision, revision);
    assert.equal(health.demoSSO, true);
    assert.equal(health.login, "oidc");
    console.log("Demo enterprise Parallel.ai search enabled", health.parallelSearch);
    const start = await get("/auth/login?return=%2F");
    assert.equal(start.status, 302);
    const target = new URL(start.headers.get("location"));
    assert.equal(target.origin, "https://auth.asteraix.com");
    assert.equal(target.searchParams.get("redirect_uri"), base + "/auth/callback");
    // Verify the App flow is selected without signing in or exchanging credentials.
    assert.equal((await get("/auth/login?client=ios")).status, 400);
    const app = await get("/auth/login?client=ios&challenge=" + "A".repeat(43));
    assert.equal(app.status, 302);
    const appTarget = new URL(app.headers.get("location"));
    assert.equal(appTarget.origin, target.origin);
    assert.equal(appTarget.searchParams.get("prompt"), "login");
    assert.equal((await get("/api/orgs")).status, 401);
    assert.equal((await get("/api/demo")).status, 404);
    console.log("Demo verified", revision);
    break;
  } catch (error) {
    if (attempt >= 11) throw error;
    await sleep(5000);
  }
}
