// CI only. The disposable credential comes from stdin. Never echo exceptions,
// model output, identifiers, prompts or HTTP payloads, including on failure.
import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

const origin = "https://demo.ardelva.com";
const check = value => { if (!value) throw Error(); };
const result = () => ({
  ok: false, stage: "input", askMode: "explicit-search-evidence",
  retrieved: false, answered: false, cleanup: "not-required",
});

// Accept only the fresh, personal demo profile. /ask runs without tools.
// The default search MCP entries are not called by these three APIs.
function providerId({ config, org }) {
  check(!org && config.providers.length === 1);
  const provider = config.providers[0];
  const one = kind => {
    const entries = config.services.filter(s => s.kind === kind);
    check(entries.length === 1);
    return entries[0];
  };
  const embedding = one("openaiEmbedding");
  const rerank = one("rerankAPI");
  for (const model of [provider, embedding, rerank]) {
    check(model.id && model.model && model.baseURL === "https://tg.ardelva.ai/v1" &&
      !model.extraHeaders && !model.managedBy);
  }
  check(provider.format === "openai" && provider.id === config.selectedProviderID &&
    !provider.serverWebSearch && !provider.refusalFallback);
  return provider.id;
}

export async function smoke(token, revision, request = fetch, started = performance.now()) {
  const report = result();
  let id, updated, attempted = false;
  const code = "MR" + randomBytes(10).toString("hex").toUpperCase();
  const subject = "合成样本青杉实验盒";
  const content = subject + "的封签编号是 " + code + "。";
  const owned = item => item?.content === content && item.kind === "personal" &&
    typeof item.id === "string" && /^[a-f0-9]{8}$/.test(item.id);
  const api = async (path, method = "GET", data) => {
    // Reserve 25 s of the 180 s job for cleanup, including a lost POST reply.
    const cleanup = report.cleanup === "pending";
    const remaining = (cleanup ? 179000 : 154000) - (performance.now() - started);
    check(remaining > 1);
    const headers = {};
    if (path !== "/api/health") headers.authorization = "Bearer " + token;
    if (data) headers["content-type"] = "application/json";
    const response = await request(origin + path, {
      method, headers, redirect: "error", cache: "no-store",
      body: data && JSON.stringify(data), signal: AbortSignal.timeout(Math.floor(remaining)),
    });
    check(!response.redirected);
    if (method === "GET" && id && path === "/api/memory/" + id) {
      check(response.status === 404 && ["没有这条记忆", "No such memory"].includes((await response.json()).error));
      return;
    }
    check(response.status === 200);
    if (path !== "/api/ask") return response.json();
    const events = (await response.text()).trim().split(/\r?\n/).map(line => JSON.parse(line));
    check(events.every(e => !("error" in e)) && events.filter(e => e.done).length === 1);
    const last = events.at(-1);
    check(last.done === true && last.text.trim() === code);
  };
  try {
    check(typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token));
    check(typeof revision === "string" && /^[0-9a-f]{40}$/.test(revision));
    report.stage = "health";
    const health = await api("/api/health");
    check(health.revision === revision && health.demoSSO === true && health.login === "oidc");
    report.stage = "identity";
    const expected = "mrag-smoke-" + createHash("sha256").update(token).digest("hex").slice(0, 20);
    check((await api("/api/me")).userId === expected);
    report.stage = "config";
    const provider = providerId(await api("/api/config"));
    report.stage = "empty";
    const initial = await api("/api/memory");
    check(initial.memories.length === 0 && initial.documents.length === 0 && initial.conversationChunks === 0);
    report.stage = "write";
    attempted = true;
    const item = await api("/api/memory", "POST", { content, core: false });
    check(owned(item));
    id = item.id;
    updated = item.updated;
    report.stage = "search";
    const query = subject + "的封签编号是什么？";
    const { hits, degraded } = await api("/api/memory/search", "POST", { query, scope: "memories", limit: 1 });
    const hit = hits[0];
    check(!degraded && hits.length === 1 && hit.kind === "memory" && owned(hit.memory) &&
      hit.memory.id === id && hit.text === content && Number.isFinite(hit.vector) &&
      hit.vector > -1 && Number.isFinite(hit.rerank));
    report.retrieved = true;
    // Quick Ask has no recall loop. Pass only this exact synthetic hit.
    report.stage = "ask";
    await api("/api/ask", "POST", {
      providerId: provider,
      prompt: "根据下列个人记忆回答问题。只输出编号本身，不加引号、标点或解释。\n个人记忆：" + hit.text + "\n问题：" + query,
    });
    report.answered = true;
  } catch {
    // The stage is a local constant. Do not log remote error messages.
  } finally {
    if (attempted) {
      report.cleanup = "pending";
      try {
        if (!id) {
          const matches = (await api("/api/memory")).memories.filter(owned);
          check(matches.length === 1);
          id = matches[0].id;
          updated = matches[0].updated;
        }
        check(Number.isSafeInteger(updated) && updated >= 0);
        check((await api("/api/memory/" + id + "?updated=" + updated, "DELETE")).ok === true);
        await api("/api/memory/" + id);
        report.cleanup = "verified";
      } catch { report.cleanup = "failed"; }
    }
  }
  if (report.answered) {
    report.ok = report.cleanup === "verified";
    report.stage = report.ok ? "done" : "cleanup";
  }
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const start = performance.now();
  const output = value => "MRAG_DEMO_RESULT " + JSON.stringify(value) + "\n";
  const watchdog = setTimeout(() => {
    process.stdout.write(output({ ...result(), stage: "timeout", cleanup: "unknown" }));
    process.exit(1);
  }, 180000);
  let report = result();
  try {
    let text = "";
    for await (const part of process.stdin) {
      text += part.toString("utf8");
      check(text.length <= 45);
    }
    report = await smoke(text.replace(/\r?\n$/, ""), process.env.GITHUB_SHA, fetch, start);
  } catch { /* never print input, stack traces or remote responses */ }
  clearTimeout(watchdog);
  process.stdout.write(output(report));
  process.exitCode = report.ok ? 0 : 1;
}
