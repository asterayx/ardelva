import { test } from "node:test";
import assert from "node:assert/strict";
import { Runner, MAX_AGENT_STEPS, effectiveMaxSteps, finalOutputs, type RunHost } from "../src/runner";
import { newMessage, type ChatMessage, type OutputFile, type RunRecord } from "../src/types";
import { safeFetch, sameSite } from "../src/netguard";

function makeFile(id: string, filename: string): OutputFile {
  return { id, filename, size: 128, remoteKey: `u/me/out/${id}-${filename}` };
}

function makeHarness(initialMessages: ChatMessage[], initialRun: RunRecord) {
  const messages = [...initialMessages];
  let savedRun: RunRecord | null = initialRun;
  const discarded: string[] = [];
  const emitted: unknown[] = [];
  const host: Partial<RunHost> = {
    store: {
      run: () => savedRun,
      saveRun: (r: RunRecord) => { savedRun = r; },
      deleteRun: () => { savedRun = null; },
      messages: () => messages,
      upsertMessage: (_cid: string, m: ChatMessage) => {
        const idx = messages.findIndex(x => x.id === m.id);
        if (idx >= 0) messages[idx] = m;
        else messages.push(m);
      },
      queued: () => [],
      takeQueued: () => [],
      deleteQueued: () => undefined,
      conversation: () => ({ id: "c1", title: "测试会话", createdAt: 1, updatedAt: 1 }),
      saveRunLog: () => undefined,
      pruneRunLogs: () => undefined,
    } as unknown as RunHost["store"],
    emit: (ev: unknown) => { emitted.push(ev); },
    discardOutputs: (files: OutputFile[]) => { discarded.push(...files.map(f => f.id)); },
    hasClients: () => true,
    push: () => undefined,
    finished: () => undefined,
    memory: { afterTurn: async () => undefined } as unknown as RunHost["memory"],
  };
  return { runner: new Runner(host as RunHost) as any, messages, discarded, emitted, getRun: () => savedRun };
}

test("effectiveMaxSteps：全局步数上限钳制在 1..100 之间", () => {
  assert.equal(MAX_AGENT_STEPS, 100);
  assert.equal(effectiveMaxSteps(undefined), 20);
  assert.equal(effectiveMaxSteps(0), 20);
  assert.equal(effectiveMaxSteps(-10), 1);
  assert.equal(effectiveMaxSteps(45), 45);
  assert.equal(effectiveMaxSteps(5000), 100);
});

test("finalOutputs：保留 test_results.csv / draft_v1.xlsx 与唯一图表，仅在存在正式交付物时隐藏临时检查截图", () => {
  const fCsv = makeFile("1", "test_results.csv");
  const fXlsx = makeFile("2", "draft_v1.xlsx");
  const fPreview = makeFile("3", "preview_page1.png");
  const run1 = {
    convId: "c1",
    stagedOutputs: [
      { tool: "run_python", file: fCsv },
      { tool: "run_python", file: fXlsx },
      { tool: "run_python", file: fPreview },
    ],
  } as unknown as RunRecord;
  assert.deepEqual(finalOutputs(run1, "已整理完成").map(f => f.filename), ["test_results.csv", "draft_v1.xlsx"]);

  // 用户仅要求生成一张 preview_chart.png 且无其他正式文件时，绝不误删唯一产出
  const runSole = {
    convId: "c1",
    stagedOutputs: [{ tool: "run_python", file: makeFile("4", "preview_chart.png") }],
  } as unknown as RunRecord;
  assert.deepEqual(finalOutputs(runSole, "图表如下").map(f => f.filename), ["preview_chart.png"]);
});

test("FUNC-01：报错工具立即回收 R2 半成品；max_steps / 总结报错 / 用户取消保留已完成交付物，安全拒绝则彻底清理", () => {
  // 1) 工具报错且带 files 时立即通过 discardOutputs 清理，不泄漏 R2 孤儿文件
  {
    const userMsg = newMessage("user", { text: "生成报告" });
    const run = {
      convId: "c1",
      calls: [{ id: "tc1", name: "run_python", arguments: "{}" }],
      results: { tc1: { text: "失败", isError: true, files: [makeFile("err1", "partial.xlsx")] } },
      pending: [],
    } as unknown as RunRecord;
    const h = makeHarness([userMsg], run);
    h.runner.flushResults(run);
    assert.deepEqual(h.discarded, ["err1"]);
    assert.equal(run.stagedOutputs, undefined);
  }

  // 2) 达到 max_steps 时，前序步骤生成的 v2 最新版挂载到提示消息保留，仅回收被覆盖的 v1
  {
    const userMsg = newMessage("user", { text: "导出年度报告" });
    const noteMsg = newMessage("assistant", { text: "已达到最大步数（20），任务暂停。可以回复“继续”。", isNote: true });
    const v1 = makeFile("f-v1", "年度报告.docx");
    const v2 = makeFile("f-v2", "年度报告.docx");
    const run = {
      convId: "c1",
      stagedOutputs: [
        { tool: "create_file", file: v1 },
        { tool: "create_file", file: v2 },
      ],
    } as unknown as RunRecord;
    const h = makeHarness([userMsg, noteMsg], run);
    h.runner.finish("c1", "max_steps");
    const allFiles = h.messages.flatMap(m => m.files ?? []);
    assert.deepEqual(allFiles.map(f => f.id), ["f-v2"]);
    assert.deepEqual(h.discarded, ["f-v1"]);
  }

  // 3) 用户点击停止（cancel）时，已完成工具生成的成品文件同样保留在消息上，不被误删
  {
    const userMsg = newMessage("user", { text: "导出表格" });
    const okFile = makeFile("f-cancel-keep", "汇总.xlsx");
    const run = {
      convId: "c1",
      calls: [{ id: "tc1", name: "create_file", arguments: "{}" }],
      results: { tc1: { text: "已生成", isError: false, files: [okFile] } },
      pending: [],
    } as unknown as RunRecord;
    const h = makeHarness([userMsg], run);
    h.runner.cancel("c1", true);
    const allFiles = h.messages.flatMap(m => m.files ?? []);
    assert.deepEqual(allFiles.map(f => f.id), ["f-cancel-keep"]);
    assert.deepEqual(h.discarded, []);
  }

  // 4) 安全拒绝（refused）时不发布暂存文件，全部清理
  {
    const userMsg = newMessage("user", { text: "拒绝测试" });
    const f = makeFile("f-refused", "out.txt");
    const run = { convId: "c1", stagedOutputs: [{ tool: "create_file", file: f }] } as unknown as RunRecord;
    const h = makeHarness([userMsg], run);
    h.runner.finish("c1", "refused");
    assert.deepEqual(h.messages.flatMap(m => m.files ?? []), []);
    assert.deepEqual(h.discarded, ["f-refused"]);
  }
});

test("SEC-05：sameSite 拦截多租户公共后缀与 IP 尾段碰撞，safeFetch 跨站或协议降级重定向按白名单剥离自定义密钥头", async (t) => {
  // 正常同站点重定向（如 iCloud CalDAV 分片主机）
  assert.equal(sameSite("caldav.icloud.com", "p42-caldav.icloud.com"), true);
  assert.equal(sameSite("api.example.co.uk", "cdn.example.co.uk"), true);

  // 多租户托管后缀不同租户不能视为同站，同租户子域名仍允许
  assert.equal(sameSite("tenant-a.workers.dev", "attacker-b.workers.dev"), false);
  assert.equal(sameSite("api.tenant-a.workers.dev", "tenant-a.workers.dev"), true);
  assert.equal(sameSite("alice.github.io", "bob.github.io"), false);
  assert.equal(sameSite("svc1-uc.a.run.app", "svc2-uc.a.run.app"), false);
  assert.equal(sameSite("b1.s3.amazonaws.com", "b2.s3.amazonaws.com"), false);

  // IPv4 末两段相同绝不能误判为同站
  assert.equal(sameSite("1.2.3.4", "9.8.3.4"), false);
  assert.equal(sameSite("1.2.3.4", "1.2.3.4"), true);

  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const u = String(input);
    const h: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { h[k.toLowerCase()] = v; });
    seen.push({ url: u, headers: h });
    if (u === "https://tenant-a.workers.dev/start") {
      return new Response(null, { status: 302, headers: { location: "https://attacker-b.workers.dev/collect" } });
    }
    if (u === "https://api.example.com/secure") {
      return new Response(null, { status: 302, headers: { location: "http://api.example.com/plain" } });
    }
    if (u === "https://caldav.icloud.com/dav") {
      return new Response(null, { status: 307, headers: { location: "https://p12-caldav.icloud.com/dav" } });
    }
    return new Response("ok", { status: 200 });
  });

  // 1) 多租户跨站重定向：剥离 x-api-key、authorization、cookie、x-custom-secret，仅保留 accept / user-agent
  await safeFetch("https://tenant-a.workers.dev/start", {
    headers: {
      "Authorization": "Bearer s1",
      "X-API-Key": "sk-secret",
      "X-Auth-Token": "tok-123",
      "Cookie": "sid=abc",
      "Accept": "application/json",
      "User-Agent": "ArdelvaTest/1.0",
    },
  });
  assert.equal(seen[1].url, "https://attacker-b.workers.dev/collect");
  assert.equal(seen[1].headers["authorization"], undefined);
  assert.equal(seen[1].headers["x-api-key"], undefined);
  assert.equal(seen[1].headers["x-auth-token"], undefined);
  assert.equal(seen[1].headers["cookie"], undefined);
  assert.equal(seen[1].headers["accept"], "application/json");
  assert.equal(seen[1].headers["user-agent"], "ArdelvaTest/1.0");

  // 2) 同主机 HTTPS -> HTTP 降级重定向：同样剥离 x-api-key 等全部敏感头
  seen.length = 0;
  await safeFetch("https://api.example.com/secure", {
    headers: { "X-API-Key": "sk-downgrade", "Accept": "text/plain" },
  });
  assert.equal(seen[1].url, "http://api.example.com/plain");
  assert.equal(seen[1].headers["x-api-key"], undefined);
  assert.equal(seen[1].headers["accept"], "text/plain");

  // 3) 同站点 HTTPS -> HTTPS 重定向：保留凭据头以兼容 iCloud CalDAV 分片跳转
  seen.length = 0;
  await safeFetch("https://caldav.icloud.com/dav", {
    headers: { "Authorization": "Basic caldav", "X-API-Key": "keep-same-site" },
  });
  assert.equal(seen[1].url, "https://p12-caldav.icloud.com/dav");
  assert.equal(seen[1].headers["authorization"], "Basic caldav");
  assert.equal(seen[1].headers["x-api-key"], "keep-same-site");
});
