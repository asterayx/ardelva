import { test } from "node:test";
import assert from "node:assert/strict";
import { SkillSandboxSync } from "../src/skills/sync";
import {
  ASK_USER_QUESTION_TOOL,
  askUserQuestionTool,
  formatAskUserQuestionDetail,
  parseAskUserQuestion,
} from "../src/tools/ask-user";
import { Runner, type RunHost } from "../src/runner";
import type { SandboxEntry, SandboxHandle } from "../src/tools/sandbox";
import type { RunRecord } from "../src/types";

// MARK: Content-Addressed Sandbox Skill Sync

test("SkillSandboxSync：相同字节长度的修改触发重写，未改文件在热容器跳过，已删文件自动清理", async () => {
  const files = new Map<string, Uint8Array>();
  let writeCount = 0;
  let cold = true;
  const removedPaths: string[] = [];

  const box: SandboxHandle = {
    prepare: async () => {
      const wasCold = cold;
      cold = false;
      return wasCold;
    },
    writeFile: async (path, data) => {
      writeCount += 1;
      files.set(path, data.slice());
    },
    listFiles: async (dir): Promise<SandboxEntry[]> => {
      const prefix = dir.endsWith("/") ? dir : dir + "/";
      const out: SandboxEntry[] = [];
      for (const [p, b] of files) {
        if (p.startsWith(prefix)) out.push({ path: p.slice(prefix.length), size: b.byteLength, mtime: 0 });
      }
      return out;
    },
    readFile: async (p) => files.get(p) ?? new Uint8Array(),
    runPython: async (_id, code) => {
      // Simulate deleting rel paths passed in json.loads("...")
      if (code.includes("os.remove")) {
        const m = code.match(/rels = json\.loads\((.+)\)/);
        if (m) {
          const rels = JSON.parse(JSON.parse(m[1])) as string[];
          for (const r of rels) {
            const full = `/workspace/skills/demo/${r}`;
            if (files.delete(full)) removedPaths.push(r);
          }
        }
      }
      return { exitCode: 0, stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, timedOut: false, durationMs: 1 };
    },
    abort: async () => undefined,
  };

  const sync = new SkillSandboxSync();
  const enc = (s: string) => new TextEncoder().encode(s);
  const sig = new AbortController().signal;

  // 1. Cold start: writes both files
  const r1 = await sync.sync(box, "c1", "/workspace/skills/demo", [
    { rel: "SKILL.md", read: async () => enc("color=#112233") },
    { rel: "scripts/old.py", read: async () => enc("print(1)") },
  ], sig);
  assert.deepEqual(r1, { written: 2, skipped: 0, removed: 0 });
  assert.equal(writeCount, 2);

  // 2. Warm container, identical content -> 0 writes, 2 skipped
  const r2 = await sync.sync(box, "c1", "/workspace/skills/demo", [
    { rel: "SKILL.md", read: async () => enc("color=#112233") },
    { rel: "scripts/old.py", read: async () => enc("print(1)") },
  ], sig);
  assert.deepEqual(r2, { written: 0, skipped: 2, removed: 0 });
  assert.equal(writeCount, 2);

  // 3. Same-length edit (#112233 -> #445566) + removed file (scripts/old.py)
  const r3 = await sync.sync(box, "c1", "/workspace/skills/demo", [
    { rel: "SKILL.md", read: async () => enc("color=#445566") },
  ], sig);
  assert.deepEqual(r3, { written: 1, skipped: 0, removed: 1 });
  assert.equal(new TextDecoder().decode(files.get("/workspace/skills/demo/SKILL.md")), "color=#445566");
  assert.deepEqual(removedPaths, ["scripts/old.py"]);
  assert.equal(files.has("/workspace/skills/demo/scripts/old.py"), false);
});

// MARK: ask_user_question Tool Validation & Runner Integration

test("parseAskUserQuestion：校验问题与 2–5 个去重选项，格式化可读回退文本", () => {
  assert.equal(parseAskUserQuestion({}).ok, false);
  assert.equal(parseAskUserQuestion({ question: "选一个", options: ["唯一项"] }).ok, false);
  assert.equal(parseAskUserQuestion({ question: "选一个", options: ["A", "A"] }).ok, false);

  const ok = parseAskUserQuestion({
    question: "  输出哪种格式？ ",
    options: [" Markdown 笔记 ", "Word 文档", "Word 文档"],
    multi_select: true,
    allow_custom: false,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.payload, {
      question: "输出哪种格式？",
      options: ["Markdown 笔记", "Word 文档"],
      multi_select: true,
      allow_custom: false,
    });
    const detail = formatAskUserQuestionDetail(ok.payload);
    assert.match(detail, /输出哪种格式？/);
    assert.match(detail, /1\. Markdown 笔记/);
    assert.match(detail, /2\. Word 文档/);
  }
});

test("Runner.executeCalls：ask_user_question 网页端与声明能力的 iOS/Mac 绑定发起会话、旧版原生端优雅降级、定时任务被拦截", async () => {
  const makeRunner = (
    run: RunRecord,
    originDevice: { id: string; platform: string; name: string; capabilities?: string[] } | null = null,
  ) => new Runner({
    store: {
      runs: () => [run], run: () => run, messages: () => [], saveRun: () => undefined, saveToolResult: () => undefined,
      upsertMessage: () => undefined, queued: () => [], takeQueued: () => [], conversation: () => ({ id: "c", title: "t" }),
      summary: () => ({ text: "" }), runLog: () => null, saveRunLog: () => undefined,
      config: () => ({ settings: { language: "zh", confirmAllTools: false }, providers: [] }),
      message: () => null,
      lastUserMessage: () => (originDevice ? { id: "u1", role: "user", deviceId: originDevice.id } : null),
      conversationAttachments: () => [],
    },
    memory: { coreSection: () => "" },
    env: {}, emit: () => undefined, schedule: () => undefined, finished: () => undefined,
    userId: () => "U", hasClients: () => true, isOnline: () => true, pickDevice: () => ({ id: "dev-1", name: "iPhone" }),
    deviceName: (id: string) => (originDevice?.id === id ? originDevice.name : null),
    devicePlatform: (id: string) => (originDevice?.id === id ? originDevice.platform : null),
    deviceCapabilities: (id: string) => (originDevice?.id === id ? (originDevice.capabilities ?? null) : null),
    secret: async () => "", saveFile: async () => { throw new Error("unused"); }, readBlob: async () => null,
    push: () => undefined, extraTools: () => [],
  } as unknown as RunHost) as unknown as {
    executeCalls(run: RunRecord, tools: typeof askUserQuestionTool[], signal: AbortSignal): Promise<void>;
  };

  // Web interactive run: valid question -> binds originating web session so deployed iOS/Mac apps ignore it
  const webRun: RunRecord = {
    convId: "c", state: "running", step: 1, tainted: false, status: "", trigger: "user",
    pending: [], calls: [{
      id: "q1",
      name: ASK_USER_QUESTION_TOOL,
      arguments: JSON.stringify({ question: "先做哪一项？", options: ["方案 A", "方案 B"] }),
    }], results: {}, updatedAt: Date.now(),
  };
  await makeRunner(webRun, { id: "web-session-1", platform: "web", name: "Chrome · Mac" })
    .executeCalls(webRun, [askUserQuestionTool], new AbortController().signal);
  assert.equal(webRun.pending.length, 1);
  assert.equal(webRun.pending[0].kind, "client_tool");
  assert.equal(webRun.pending[0].deviceId, "web-session-1");
  assert.equal(webRun.pending[0].deviceName, "Chrome · Mac");
  assert.equal(webRun.pending[0].confirm, false);
  assert.match(webRun.pending[0].detail ?? "", /1\. 方案 A/);

  // Updated native iOS run declaring ask_user_question capability: receives PendingCall bound to its session
  const modernIosRun: RunRecord = {
    convId: "c", state: "running", step: 1, tainted: false, status: "", trigger: "user",
    pending: [], calls: [{
      id: "q-ios-modern",
      name: ASK_USER_QUESTION_TOOL,
      arguments: JSON.stringify({ question: "先做哪一项？", options: ["方案 A", "方案 B"] }),
    }], results: {}, updatedAt: Date.now(),
  };
  await makeRunner(modernIosRun, { id: "ios-modern-1", platform: "ios", name: "iPhone", capabilities: ["ask_user_question"] })
    .executeCalls(modernIosRun, [askUserQuestionTool], new AbortController().signal);
  assert.equal(modernIosRun.pending.length, 1);
  assert.equal(modernIosRun.pending[0].deviceId, "ios-modern-1");
  assert.equal(modernIosRun.pending[0].deviceName, "iPhone");

  // Legacy native iOS run without capabilities: falls back cleanly to plain-text prompt
  const iosRun: RunRecord = {
    convId: "c", state: "running", step: 1, tainted: false, status: "", trigger: "user",
    pending: [], calls: [{
      id: "q-ios",
      name: ASK_USER_QUESTION_TOOL,
      arguments: JSON.stringify({ question: "先做哪一项？", options: ["方案 A", "方案 B"] }),
    }], results: {}, updatedAt: Date.now(),
  };
  await makeRunner(iosRun, { id: "ios-session-1", platform: "ios", name: "iPhone" })
    .executeCalls(iosRun, [askUserQuestionTool], new AbortController().signal);
  assert.equal(iosRun.pending.length, 0);
  assert.equal(iosRun.results["q-ios"].isError, true);
  assert.match(iosRun.results["q-ios"].text, /暂不支持交互式问题卡片/);

  // Scheduled run: blocked immediately with clear error
  const scheduledRun: RunRecord = {
    convId: "c", state: "running", step: 1, tainted: false, status: "", trigger: "scheduled",
    pending: [], calls: [{
      id: "q2",
      name: ASK_USER_QUESTION_TOOL,
      arguments: JSON.stringify({ question: "先做哪一项？", options: ["方案 A", "方案 B"] }),
    }], results: {}, updatedAt: Date.now(),
  };
  await makeRunner(scheduledRun).executeCalls(scheduledRun, [askUserQuestionTool], new AbortController().signal);
  assert.equal(scheduledRun.pending.length, 0);
  assert.equal(scheduledRun.results.q2.isError, true);
  assert.match(scheduledRun.results.q2.text, /定时任务/);
});

test("内置自省技能 ardelva-guide：中英文标题、描述长度与内容无失效双链", async () => {
  const { builtinSkill, builtinFiles } = await import("../src/skills/builtin");
  const { parseSkillHeader } = await import("../src/skills");
  const { parseLinks } = await import("../src/notes/paths");
  const spec = builtinSkill("ardelva-guide");
  assert.ok(spec);
  for (const lang of ["zh", "en"] as const) {
    const files = builtinFiles(spec!, lang);
    assert.equal(files.length, 1);
    assert.equal(files[0].rel, "SKILL.md");
    const md = new TextDecoder().decode(files[0].data);
    const header = parseSkillHeader(md);
    assert.equal(header.name, spec!.folder[lang]);
    assert.ok(header.description.length > 20 && header.description.length <= 600);
    assert.deepEqual(parseLinks(md), []);
  }
});

