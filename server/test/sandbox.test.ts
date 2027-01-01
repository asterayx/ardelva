// run_python 工具测试：用内存里的假沙箱代替 Cloudflare Container。
// 运行：npx tsx --test test/sandbox.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ToolContext } from "../src/tool";
import { emptyConfig, type Attachment, type Env, type OutputFile } from "../src/types";
import { sandboxTool, sandboxName, defaultSandboxGetter, SANDBOX_STUCK, pickAttachments, mimeType, withPrelude, shiftTraceback, type RunResult, type SandboxEntry, type SandboxHandle } from "../src/tools/sandbox";
import { serverTools } from "../src/tools";
import { withApiSink } from "../src/apilog";
import type { ApiCall } from "../src/protocol";

/// 假沙箱：文件存在 Map 里；runPython 交给测试提供的脚本模拟
class FakeSandbox implements SandboxHandle {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  writes: string[] = [];
  prepared = 0;
  aborted: string[] = [];
  clock = 1000;
  constructor(public script: (box: FakeSandbox, code: string, timeout: number, runId: string) => Promise<Partial<RunResult>> | Partial<RunResult> = () => ({})) {}

  async prepare() { this.prepared++; }
  async writeFile(path: string, data: Uint8Array) { this.writes.push(path); this.put(path, data); }
  put(path: string, data: Uint8Array | string) {
    this.files.set(path, { data: typeof data === "string" ? new TextEncoder().encode(data) : data, mtime: ++this.clock });
  }
  async listFiles(dir: string): Promise<SandboxEntry[]> {
    return [...this.files].filter(([p]) => p.startsWith(dir + "/"))
      .map(([p, f]) => ({ path: p.slice(dir.length + 1), size: f.data.byteLength, mtime: f.mtime }));
  }
  async readFile(path: string) {
    const f = this.files.get(path);
    if (!f) throw new Error("ENOENT " + path);
    return f.data;
  }
  async runPython(runId: string, code: string, timeoutSec: number): Promise<RunResult> {
    const r = await this.script(this, code, timeoutSec, runId);
    return { exitCode: 0, stdout: "", stderr: "", stdoutBytes: r.stdout?.length ?? 0, stderrBytes: r.stderr?.length ?? 0, timedOut: false, durationMs: 5, ...r };
  }
  async abort(runId: string) { this.aborted.push(runId); }
}

const blobs: Record<string, string> = {
  "u/a1.xlsx": "XLSXDATA",
  "u/a2.csv.txt": "a,b\n1,2",
  "u/a3.pdf": "%PDF",
  "u/a3.txt": "pdf text",
  "u/doc.txt": "文档内容",
};
const att = (id: string, filename: string, kind: Attachment["kind"], fileKey?: string, textKey?: string): Attachment =>
  ({ id, filename, kind, mimeType: "", fileKey: fileKey ?? null, textKey: textKey ?? null });
const attachments: Attachment[] = [
  att("1", "销售.xlsx", "office", "u/a1.xlsx", "u/a1.txt"),
  att("2", "data.csv", "text", undefined, "u/a2.csv.txt"),
  att("3", "报告.pdf", "pdf", "u/a3.pdf", "u/a3.txt"),
  att("4", "说明.docx", "office", undefined, "u/doc.txt"),
];

function makeCtx(signal = new AbortController().signal) {
  const saved: { filename: string; mime: string; bytes: Uint8Array }[] = [];
  const ctx: ToolContext = {
    env: { SANDBOX: {} } as unknown as Env,
    userId: "me", convId: "C1", config: emptyConfig(),
    secret: async () => "",
    saveFile: async (bytes, filename, mime): Promise<OutputFile> => {
      saved.push({ filename, mime, bytes });
      return { id: `f${saved.length}`, filename, size: bytes.byteLength, remoteKey: `out/${filename}` };
    },
    signal, timeZone: "Asia/Shanghai",
    readBlob: async (k) => (k in blobs ? new TextEncoder().encode(blobs[k]) : null),
    attachments: () => attachments,
  };
  return { ctx, saved };
}

function tool(box: FakeSandbox, names: string[] = []) {
  const t = sandboxTool({ SANDBOX: {} } as unknown as Env, (_env, name) => { names.push(name); return box; });
  assert.ok(t);
  return t;
}

test("没有 SANDBOX 绑定时不提供工具", () => {
  assert.equal(sandboxTool({} as Env), null);
  assert.ok(!serverTools(emptyConfig(), {} as Env).some((t) => t.name === "run_python"));
  assert.ok(!serverTools(emptyConfig()).some((t) => t.name === "run_python"));
});

test("有绑定时在 code 内置工具下提供，可以被 disabledBuiltins 关掉", () => {
  const env = { SANDBOX: {} } as unknown as Env;
  const t = serverTools(emptyConfig(), env).find((x) => x.name === "run_python");
  assert.ok(t);
  assert.equal(t.where, "server");
  assert.equal(t.sideEffect, false);
  assert.equal(t.untrusted, false);
  assert.deepEqual((t.schema as { required: string[] }).required, ["code"]);
  const cfg = emptyConfig();
  cfg.settings.disabledBuiltins = ["code"];
  assert.ok(!serverTools(cfg, env).some((x) => x.name === "run_python"));
});

test("默认复制全部附件到 input/：原件优先，只有文字的写成 .txt", async () => {
  const box = new FakeSandbox();
  const names: string[] = [];
  const { ctx } = makeCtx();
  const out = await tool(box, names).run!({ code: "print(1)" }, ctx);
  assert.deepEqual(names, [sandboxName("me", "C1")]);
  assert.equal(box.prepared, 1);
  assert.deepEqual(box.writes.sort(), [
    "/workspace/input/data.csv", "/workspace/input/报告.pdf", "/workspace/input/说明.docx.txt", "/workspace/input/销售.xlsx",
  ].sort());
  assert.equal(new TextDecoder().decode(box.files.get("/workspace/input/销售.xlsx")!.data), "XLSXDATA");
  assert.equal(new TextDecoder().decode(box.files.get("/workspace/input/说明.docx.txt")!.data), "文档内容");
  assert.match(out.text, /input\/销售\.xlsx/);

  // 再运行一次：同名同大小的文件不重复写入
  box.writes = [];
  await tool(box).run!({ code: "print(2)" }, ctx);
  assert.deepEqual(box.writes, []);
});

test("files 参数只复制指定的附件，找不到的给出提示", async () => {
  const box = new FakeSandbox();
  const { ctx } = makeCtx();
  const out = await tool(box).run!({ code: "x", files: ["销售.xlsx", "不存在.csv"] }, ctx);
  assert.deepEqual(box.writes, ["/workspace/input/销售.xlsx"]);
  assert.match(out.text, /未找到附件：不存在\.csv/);
});

test("pickAttachments：同名保留最新、最多 10 个、文件名不能带路径", () => {
  const many = Array.from({ length: 14 }, (_, i) => att(String(i), `f${i}.csv`, "office", `k${i}`));
  const { picks } = pickAttachments([...many, att("x", "f13.csv", "office", "newer"), att("y", "../../etc/passwd", "office", "evil")]);
  assert.equal(picks.length, 10);
  assert.equal(picks.find((p) => p.name === "f13.csv")!.key, "newer");
  assert.ok(picks.every((p) => !p.name.includes("/")));
  assert.equal(picks[picks.length - 1].name, "_.._etc_passwd");
});

test("收集 output/ 里新增和修改的文件，带正确的 MIME", async () => {
  const box = new FakeSandbox((b, code, timeout) => {
    assert.equal(code, "import re, os, sys, json, math, csv, glob\nimport matplotlib"); // 预先导入常用标准库
    assert.equal(timeout, 60);
    b.put("/workspace/output/chart.png", new Uint8Array([137, 80, 78, 71]));
    b.put("/workspace/output/sub/结果.xlsx", "xlsx");
    b.put("/workspace/output/old.csv", "changed");
    return { stdout: "完成\n", exitCode: 0 };
  });
  box.put("/workspace/output/old.csv", "a");
  box.put("/workspace/output/keep.txt", "unchanged");
  const { ctx, saved } = makeCtx();
  const out = await tool(box).run!({ code: "import matplotlib" }, ctx);
  assert.equal(out.isError, false);
  assert.deepEqual(saved.map((s) => [s.filename, s.mime]), [
    ["chart.png", "image/png"],
    ["old.csv", "text/csv"],
    ["结果.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ]);
  assert.equal(out.files?.length, 3);
  assert.match(out.text, /退出码：0/);
  assert.match(out.text, /\[stdout\]\n完成/);
  assert.match(out.text, /output\/chart\.png/);
  assert.doesNotMatch(out.text, /keep\.txt/);
});

test("输出文件数量和大小限制", async () => {
  const box = new FakeSandbox((b) => {
    for (let i = 0; i < 12; i++) b.put(`/workspace/output/p${String(i).padStart(2, "0")}.png`, "x");
    b.put("/workspace/output/huge.bin", new Uint8Array(21 * 1024 * 1024));
    return {};
  });
  const { ctx, saved } = makeCtx();
  const out = await tool(box).run!({ code: "x" }, ctx);
  assert.equal(saved.length, 10);
  assert.ok(!saved.some((s) => s.filename === "huge.bin"));
  assert.match(out.text, /huge\.bin 有 21\.0 MB，超过 20 MB/);
  assert.match(out.text, /新文件超过 10 个/);
});

test("超时、非零退出码和 stderr", async () => {
  const box = new FakeSandbox((_b, _c, timeout) => ({ exitCode: 124, timedOut: true, stderr: "Traceback...\nKeyboardInterrupt", stdout: "partial" }));
  const { ctx } = makeCtx();
  const out = await tool(box).run!({ code: "while True: pass", timeout_seconds: 999 }, ctx);
  assert.equal(out.isError, true);
  assert.match(out.text, /运行超时（300 秒）/);
  assert.match(out.text, /\[stderr\]\nTraceback/);
  assert.match(out.text, /partial/);

  const box2 = new FakeSandbox(() => ({ exitCode: 1, stderr: "NameError: x" }));
  const out2 = await tool(box2).run!({ code: "x", timeout_seconds: 5 }, makeCtx().ctx);
  assert.equal(out2.isError, true);
  assert.match(out2.text, /退出码：1（出错）/);
  assert.match(out2.text, /没有生成新文件/);
});

test("超长 stdout 截断并标明总大小", async () => {
  const big = "x".repeat(50000);
  const box = new FakeSandbox(() => ({ stdout: big, stdoutBytes: 5 * 1024 * 1024 }));
  const out = await tool(box).run!({ code: "x" }, makeCtx().ctx);
  assert.ok(out.text.length < 20000);
  assert.match(out.text, /输出过长，只显示开头，共 5\.0 MB/);
});

test("取消任务时终止沙箱里的进程", async () => {
  const ac = new AbortController();
  const box = new FakeSandbox(async (b, _c, _t, runId) => {
    ac.abort();
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(b.aborted, [runId]);
    return { exitCode: 143 };
  });
  await assert.rejects(tool(box).run!({ code: "x" }, makeCtx(ac.signal).ctx));
});

test("缺少 code 报错", async () => {
  await assert.rejects(tool(new FakeSandbox()).run!({ code: "  " }, makeCtx().ctx), /缺少参数 code/);
});

test("mimeType", () => {
  assert.equal(mimeType("a.JPG"), "image/jpeg");
  assert.equal(mimeType("a.svg"), "image/svg+xml");
  assert.equal(mimeType("noext"), "application/octet-stream");
});

test("每次运行记一条沙盒调用统计：冷 / 热启动、状态、输入输出字节", async () => {
  const calls: ApiCall[] = [];
  const sink = { record: (c: ApiCall) => calls.push(c) };
  let cold = true;
  const box = new FakeSandbox((b) => { b.put("/workspace/output/a.svg", "<svg/>"); return {}; });
  box.prepare = async () => { box.prepared++; const c = cold; cold = false; return c; };
  const { ctx } = makeCtx();
  ctx.prepareSandbox=async ready=>{
    assert.equal(ready,box);assert.equal(box.prepared,1);
    await ready.writeFile("/workspace/company-skills/test/SKILL.md",new TextEncoder().encode("CURRENT"));
  };
  await withApiSink(sink, () => tool(box).run!({ code: "print(1)" }, ctx));
  assert.equal(box.prepared,1);
  delete ctx.prepareSandbox;
  const box2 = new FakeSandbox(() => ({ exitCode: 1, stderr: "Traceback\nNameError: x" }));
  box2.prepare = async () => false;
  await withApiSink(sink, () => tool(box2).run!({ code: "x" }, ctx));
  const box3 = new FakeSandbox();
  box3.prepare = async () => { throw new Error("no capacity"); };
  await assert.rejects(withApiSink(sink, () => tool(box3).run!({ code: "x" }, ctx)));

  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((c) => [c.kind, c.service, c.note, c.status, c.ok]), [
    ["sandbox", "Cloudflare 沙盒", "冷启动", 200, true],
    ["sandbox", "Cloudflare 沙盒", "热启动 · 脚本退出码 1", 200, true],
    ["sandbox", "Cloudflare 沙盒", "run_python", 0, false],
  ]);
  assert.ok(calls[0].bytesOut > 0, "复制进去的附件字节");
  assert.equal(calls[0].bytesIn, 6);
  assert.equal(calls[1].error, null);
  assert.match(calls[2].error!, /启动失败：no capacity/);
});

test("run_python：每次预先导入常用标准库，报错的行号对得上模型写的代码", () => {
  const p = withPrelude("note = re.sub(r'a', 'b', 'abc')\nprint(note)");
  assert.equal(p.offset, 1);
  assert.match(p.code, /^import re, os, sys, json, math, csv, glob\nnote = re\.sub/);
  // from __future__ 必须在最前面：不加
  assert.deepEqual(withPrelude("from __future__ import annotations\nx = 1"), { code: "from __future__ import annotations\nx = 1", offset: 0 });
  const err = 'Traceback (most recent call last):\n  File "/workspace/.runs/c7e8.py", line 140, in <module>\n  File "/usr/lib/python3/re.py", line 9, in sub\nNameError';
  assert.equal(shiftTraceback(err, 1), 'Traceback (most recent call last):\n  File "/workspace/.runs/c7e8.py", line 139, in <module>\n  File "/usr/lib/python3/re.py", line 9, in sub\nNameError');
  assert.equal(shiftTraceback(err, 0), err);
});

test("沙箱卡住后，同名沙箱改用新的 Durable Object；其他错误不换", async () => {
  const names: string[] = [];
  let fail: Error | null = null;
  const stub = (name: string) => ({
    prepare: async () => { names.push(name); if (fail) throw fail; return false; },
  });
  const env = { SANDBOX: { getByName: stub } } as unknown as Env;
  const name = `att:stuck-${crypto.randomUUID()}`;

  await defaultSandboxGetter(env, name).prepare();
  fail = new Error("普通错误");
  await assert.rejects(defaultSandboxGetter(env, name).prepare());
  // 卡住的那次照样失败，下一次换成 name#1
  fail = new Error(`${SANDBOX_STUCK}（读取文件超时）`);
  const stuck = defaultSandboxGetter(env, name);
  await assert.rejects(stuck.prepare(), /没有响应/);
  // 同一个句柄后面的调用再报卡住，也只往后换一代
  await assert.rejects(stuck.prepare());
  fail = null;
  await defaultSandboxGetter(env, name).prepare();
  await defaultSandboxGetter(env, `${name}-other`).prepare();
  assert.deepEqual(names, [name, name, name, name, `${name}#1`, `${name}-other`]);
});

test("图集导出只在启用离线代码沙箱时提供，文本不作为源码执行", async () => {
  const { pageScript } = await import("../src/tools/pages-render");
  const env = { SANDBOX: {} } as unknown as Env;
  const cfg = emptyConfig();
  const tools = serverTools(cfg, env);
  assert.deepEqual(tools.filter(t => t.offline).map(t => t.name), ["run_python", "render_pages"]);
  cfg.settings.disabledBuiltins = ["code"];
  assert.ok(!serverTools(cfg, env).some(t => t.name === "render_pages"));
  for (const pages of [[], [null], [" "], Array(21).fill("标题"), ["字".repeat(4001)]])
    assert.throws(() => pageScript(pages));
  const pages = ['第一张\n中文 & <元素>', '");\nraise ValueError() #'];
  const literal = pageScript(pages).split("\n")[1].slice("pages = json.loads(".length, -1);
  assert.deepEqual(JSON.parse(JSON.parse(literal)), pages);
});

test("图集校对限定本轮，按页精确替换，失败不覆盖上一版", async () => {
  const { renderPagesTool } = await import("../src/tools/sandbox");
  const { ctx } = makeCtx();
  let draft = "", fail = false;
  ctx.draft = { get: () => draft, set: (_, value) => { draft = value ?? ""; } };
  const calls: string[] = [];
  const box = new FakeSandbox((b, code) => {
    calls.push(code);
    if (fail) return {exitCode:1};
    for (const ext of ["svg","png"]) b.put("/workspace/output/pages-"+ext+".zip", code);
    return {};
  });
  const run = renderPagesTool(tool(box)).run!;
  const edits = [{page:2,find:"旧",replace:"新$&"}];
  await assert.rejects(run({edits},ctx), /首次/);
  await run({pages:["首页","旧译文","重重复"]},ctx);
  const original = draft;
  for (const edit of [{page:4,find:"",replace:"a"},{page:3,find:"重",replace:"a"},{page:1,find:"错",replace:"a"}])
    await assert.rejects(run({edits:[...edits,edit]},ctx));
  assert.equal(draft,original);
  fail = true;
  assert.ok((await run({edits},ctx)).isError);
  assert.equal(draft,original);
  fail = false;
  await run({edits},ctx);
  assert.deepEqual(JSON.parse(draft).pages, ["首页","新$&译文","重重复"]);
  assert.match(calls.at(-1)!, /reuse = json.loads\("\[1,3\]"\)/);
  await run({pages:JSON.parse(draft).pages},ctx);
  assert.equal(calls.length,3);
  await run({edits:[{page:3,find:"",replace:"替换整页"}]},ctx);
  assert.deepEqual(JSON.parse(draft).pages,["首页","新$&译文","替换整页"]);
  await run({pages:["首页","新$&译文"]},ctx);
  assert.match(calls.at(-1)!, /reuse = json.loads\("\[\]"\)/);
});

test("图集跨轮追问校对、null 可选参数、同秒同大小收集与半成品零残留", async () => {
  const { renderPagesTool } = await import("../src/tools/sandbox");
  const turn1 = makeCtx();
  turn1.ctx.convId = "C2-multiturn";
  let draft1 = "";
  turn1.ctx.draft = { get: () => draft1, set: (_, value) => { draft1 = value ?? ""; } };
  let mode: "normal" | "partial" | "same-mtime" = "normal";
  const calls: string[] = [];
  const box = new FakeSandbox((b, code) => {
    calls.push(code);
    if (mode === "partial") {
      b.put("/workspace/output/pages-svg.zip", "ONLY_SVG");
      b.files.delete("/workspace/output/pages-png.zip");
      return {};
    }
    if (mode === "same-mtime") {
      for (const ext of ["svg", "png"]) {
        const key = `/workspace/output/pages-${ext}.zip`;
        const prev = b.files.get(key)!;
        // 保持字节长度和 mtime 完全不变，只改内容：也必须重新采集并计算最新 SHA-256
        const next = new Uint8Array(prev.data.byteLength);
        next.fill(ext === "svg" ? 65 : 66);
        b.files.set(key, { data: next, mtime: prev.mtime });
      }
      return {};
    }
    for (const ext of ["svg", "png"]) b.put(`/workspace/output/pages-${ext}.zip`, "ZIP_V1_DATA");
    return {};
  });
  const run = renderPagesTool(tool(box)).run!;

  // 严格 JSON Schema 下模型常将未填可选字段传为 null
  const r1 = await run({ pages: ["第一页\n原译文", "第二页\n保持不变"], edits: null }, turn1.ctx);
  assert.ok(!r1.isError);
  assert.equal(turn1.saved.length, 2);

  // 另一会话不能串读草稿
  const other = makeCtx();
  other.ctx.convId = "C3-isolated";
  await assert.rejects(run({ edits: [{ page: 1, find: "原", replace: "改" }] }, other.ctx), /首次/);

  // 缺少其中一个压缩包时报错，不写入任何 R2 文件，也不覆盖草稿
  mode = "partial";
  const turnFail = makeCtx();
  turnFail.ctx.convId = "C2-multiturn";
  turnFail.ctx.draft = { get: () => "", set: () => {} };
  const bad = await run({ pages: null, edits: [{ page: 1, find: "原译文", replace: "坏改动" }] }, turnFail.ctx);
  assert.equal(bad.isError, true);
  assert.equal(bad.files, undefined);
  assert.equal(turnFail.saved.length, 0);

  // 下一轮新消息（run.drafts 为空）仍可对上一轮成功版本提交增量 edits，且同大小同 mtime 仍被完整采集
  for (const ext of ["svg", "png"]) box.put(`/workspace/output/pages-${ext}.zip`, "ZIP_V1_DATA");
  mode = "same-mtime";
  const turn2 = makeCtx();
  turn2.ctx.convId = "C2-multiturn";
  let draft2 = "";
  turn2.ctx.draft = { get: () => draft2, set: (_, value) => { draft2 = value ?? ""; } };
  const r2 = await run({ pages: null, edits: [{ page: 1, find: "原译文", replace: "新译文" }] }, turn2.ctx);
  assert.ok(!r2.isError);
  assert.equal(turn2.saved.length, 2);
  assert.deepEqual(JSON.parse(draft2).pages, ["第一页\n新译文", "第二页\n保持不变"]);
  assert.match(calls.at(-1)!, /reuse = json.loads\("\[2\]"\)/);
});

test("图集元数据复用大小写无关与 /i/status 兜底，无协议头与中文紧邻链接也能识别整组图片请求", async () => {
  const { galleryMetadata } = await import("../src/tools/http");
  const { requestedGallery } = await import("../src/tools/web");

  const base = "https://api.fxtwitter.com";
  const named = { "gallery:987:Alice_Dev": "共 8 张" };
  assert.equal(galleryMetadata({ url: "https://API.fxtwitter.com/alice_dev/status/987/" }, base, named), "共 8 张");
  assert.equal(galleryMetadata({ url: `${base}/2/status/987` }, base, named), "共 8 张");
  assert.equal(galleryMetadata({ url: `${base}/i/status/987` }, base, named), "共 8 张");
  assert.equal(galleryMetadata({ url: `${base}/bob/status/987` }, base, named), undefined);

  // 用户通过 /i/status/<id> 打开原帖时，后续按具体作者 handle 或 /i/web/status 查询也命中本地缓存
  const generic = { "gallery:654:i": "共 4 张" };
  assert.equal(galleryMetadata({ url: `${base}/RealAuthor/status/654` }, base, generic), "共 4 张");
  assert.equal(galleryMetadata({ url: `${base}/i/web/status/654/` }, base, generic), "共 4 张");

  const post = new URL("https://x.com/alice/status/321");
  assert.equal(requestedGallery(post, "x.com/alice/status/321 把全部图片翻译成中文"), true);
  assert.equal(requestedGallery(post, "把https://x.com/i/status/321里的所有页面抽出来"), true);
  assert.equal(requestedGallery(post, "（mobile.twitter.com/alice/status/321）all slides"), true);
  assert.equal(requestedGallery(post, "https://evilx.com/alice/status/321 所有图片"), false);
  assert.equal(requestedGallery(post, "https://example.com/x.com/alice/status/321 所有图片"), false);
});


test("sandbox identity separates user, conversation and generation delimiters", () => {
  assert.notEqual(sandboxName("a:b", "c"), sandboxName("a", "b:c"));
  assert.notEqual(sandboxName("a", "b#1"), sandboxName("a", "b") + "#1");
  assert.notEqual(sandboxName("a", "b%231"), sandboxName("a", "b#1"));
  assert.equal(sandboxName("alice", "abc"), "py:alice:abc");
});
