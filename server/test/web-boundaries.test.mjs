// 本地 SQLite、对象存储和异步工具替身，覆盖取消、乱序提交及分段重试。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { TablesService } from "../src/tables/index.ts";
import { NotesService } from "../src/notes/index.ts";
import { noteSettings } from "../src/notes/template.ts";
import { fakeSql } from "./memory-helpers.ts";
import { createFileTool } from "../src/tools/files.ts";
import { Runner } from "../src/runner.ts";
import { OpenAIClient } from "../src/llm/openai.ts";
import { Store } from "../src/store.ts";
import { newMessage } from "../src/types.ts";

test("03 同一附件并发写入后，已提交的哈希和字节一致", async () => {
  const data = new Map();
  const waiting = [];
  let delay = false;
  const bucket = {
    async put(key, value) {
      data.set(key, value);
      if (delay) await new Promise(resume => waiting.push(resume));
    },
    async delete(key) { data.delete(key); },
  };
  const notes = new NotesService({
    sql: fakeSql(), bucket, blobPrefix: () => "u/test/notes/", changed() {},
    async index() {}, async unindex() {}, timeZone: () => "Asia/Shanghai", conversation: () => null,
    settings: () => noteSettings({language: "zh"}),
  });
  notes.init();
  const save = text => notes.saveBlob("test.bin", new TextEncoder().encode(text), "application/octet-stream", "mock");
  const initial = await save("initial");
  delay = true;
  async function started(n) {
    for (let i = 0; i < 100 && waiting.length < n; i++) await new Promise(r => setTimeout(r, 2));
    return waiting.length >= n;
  }
  const a = save("alpha");
  assert.ok(await started(1));
  const b = save("bravo-two");
  const results = Promise.allSettled([a, b]);
  if (await started(2)) {
    waiting[1]();
    await b.catch(() => {});
  }
  delay = false;
  waiting[0]();
  const finished = await results;
  const meta = notes.read({id: initial.id});
  const stored = data.get(meta.blobKey);
  assert.ok(stored);
  assert.equal(data.size, 1, "清除未提交的对象和旧版本");
  assert.equal(meta.note.size, stored.length);
  assert.equal(meta.note.hash, createHash("sha256").update(stored).digest("hex"));
  const revisions = finished.filter(r => r.status === "fulfilled").map(r => r.value.rev);
  assert.equal(revisions.length, 1);
  assert.equal(finished.find(r => r.status === "rejected").reason.status, 409);
  assert.equal(new Set(revisions).size, revisions.length);
});

function agent(overrides={}) {
  const store = new Store(fakeSql(), {defaultSearchMCP: false});
  store.init();
  const events = [];
  const runner = new Runner({
    store, env: {}, userId: () => "test", schedule() {}, emit(e) { events.push(e); },
    finished() {}, pickDevice: () => null, isOnline: () => false, ...overrides,
  });
  runner.start("C", newMessage("user", {text: "test"}));
  return {runner, store, events};
}

test("04 工具晚于取消返回，不应恢复已经取消的运行", async () => {
  const {runner, store} = agent();
  const run = store.run("C");
  run.calls = [{id: "test", name: "slow", arguments: "{}"}];
  store.saveRun(run);
  const abort = new AbortController();
  runner.active.set("C", {abort, promise: Promise.resolve()});
  let finish;
  const slow = {where: "server", name: "slow", run: () => new Promise(r => { finish = r; })};
  const job = runner.executeCalls(run, [slow], abort.signal);
  assert.ok(finish);
  runner.cancel("C");
  assert.equal(store.run("C"), null);
  finish({text: "ok"});
  await job;
  assert.equal(store.runLog(run.logId).status, "cancelled");
  assert.equal(store.run("C")?.state, undefined);
});

test("企业权限复核等待期间取消，不得开始工具副作用", async()=>{
  let release,executed=false;
  const {runner,store}=agent({beforeServerTool:()=>new Promise(resolve=>{release=resolve;})});
  const run=store.run("C"), abort=new AbortController();
  run.calls=[{id:"test",name:"write",arguments:"{}"}];store.saveRun(run);
  runner.active.set("C",{abort,promise:Promise.resolve()});
  const job=runner.executeCalls(run,[{where:"server",name:"write",run:async()=>{executed=true;return {text:"ok"};}}],abort.signal);
  assert.ok(release);runner.cancel("C");release();await job;
  assert.equal(executed,false);assert.equal(store.run("C"),null);
});

function exporter() {
  const drafts = new Map();
  const ctx = {
    draft: {
      get: k => drafts.get(k) ?? "",
      set: (k, value) => value === null ? drafts.delete(k) : drafts.set(k, value),
    },
    async saveFile(bytes, filename) {
      if (ctx.fail) throw new Error("simulated storage failure");
      ctx.saved = new TextDecoder().decode(bytes);
      return {filename, size: bytes.length};
    },
  };
  const part = (format, content, more = false) =>
    createFileTool.run({filename: "sample", format, content, more}, ctx);
  return {ctx, part};
}

test("05 保存失败后仅重试末段，应保留前文", async () => {
  const {ctx, part} = exporter();
  await part("md", "first", true);
  ctx.fail = true;
  await assert.rejects(part("md", "last"), /simulated storage failure/);
  ctx.fail = false;
  await part("md", "last");
  assert.equal(ctx.saved, "first\nlast");
});

test("06 已确认的分段 PDF 应交给在线设备，并保留全文", async () => {
  const {runner, store, events} = agent();
  const config = store.config();
  config.clientTools = [{name: "create_file", description: "PDF", schema: {type: "object"}}];
  config.settings.confirmAllTools = true;
  store.setConfig(config);
  runner.tools = async () => [createFileTool];
  runner.h.pickDevice = () => ({id: "device", name: "test"});
  const run = store.run("C");
  run.drafts = {"sample.pdf": "first"};
  run.calls = [{id: "c1", name: "create_file", arguments: JSON.stringify({filename: "sample", format: "pdf", content: "last"})}];
  await runner.executeCalls(run, [createFileTool], new AbortController().signal);
  assert.equal(store.run("C").pending[0]?.kind, "approval");
  assert.ok(runner.toolResult("C", "c1", {text: "premature"}).error);
  const requestId = store.run("C").pending[0].requestId;
  await runner.approval("C", "c1", true, requestId);
  await runner.approval("C", "c1", true, requestId);
  assert.equal(events.filter(e => e.type === "client_call" && e.call.kind === "client_tool").length, 1);
  const call = events.find(e => e.type === "client_call" && e.call.kind === "client_tool");
  assert.ok(call, "确认后没有设备调用");
  assert.equal(JSON.parse(call.call.arguments).content, "first\nlast");
  assert.equal(store.run("C").drafts["sample.pdf"], "first");
  runner.toolResult("C", "c1", {text: "saved"}, call.call.requestId);
  assert.equal(store.run("C").drafts["sample.pdf"], undefined);
});

test("11 JSON 分段边界不应插入换行", async () => {
  const {ctx, part} = exporter();
  await part("json", '{"message":"hello', true);
  await part("json", ' world"}');
  assert.deepEqual(JSON.parse(ctx.saved), {message: "hello world"});
});

for (const format of ["txt", "csv"]) {
  test(`${format} 分段时保留空格和原始换行`, async () => {
    const { ctx, part } = exporter();
    await part(format, '1,"a', true);
    await part(format, ' b"\r\n2,c');
    assert.equal(ctx.saved, '1,"a b"\r\n2,c');
  });
}

for (const sandbox of [false, true]) {
  test(`Web 无设备时${sandbox ? "提交完整 PDF 排版任务" : "提供可下载的 HTML 打印版"}`, async () => {
    const { ctx, part } = exporter();
    let job;
    ctx.config = { clientTools: [] };
    ctx.docDeps = () => ({ newId: () => "pdf", sandbox: () => !sandbox ? null : ({
      prepare: async () => {},
      writeFile: async (name, data) => {
        if (name.endsWith("/print.json")) job = JSON.parse(new TextDecoder().decode(data));
      },
      runPython: async () => ({ exitCode: 0 }),
      readFile: async name => new TextEncoder().encode(name.endsWith(".json") ? '{"pdf":"out.pdf"}' : "%PDF-mock"),
    }) });
    await part("pdf", "first", true);
    const out = await part("pdf", "last");
    assert.equal(out.files[0].filename, sandbox ? "sample.pdf" : "sample.html");
    if (sandbox) assert.equal(job.md, "first\nlast");
    else { assert.match(ctx.saved, /first[\s\S]*last/); assert.match(out.text, /HTML/); }
    assert.equal(ctx.draft.get("sample.pdf"), "");
  });
}

test("11 张图片生成九宫格，补传正文时不重复识别", async t => {
  const store = new Store(fakeSql(), {defaultSearchMCP: false});
  store.init();
  const config = store.config();
  config.providers = [{id: "mock", format: "openai", model: "mock"}];
  store.setConfig(config);
  const statuses = [], batches = [], saved = [], steps = [];
  const runner = new Runner({
    store, env: {}, userId: () => "test", schedule() {}, finished() {}, hasClients: () => true,
    secret: async () => "", extraTools: () => [], readBlob: async () => new Uint8Array([1]),
    memory: {tools: () => [], recall: async () => null, coreSection: () => "", afterTurn: async () => {}},
    emit(e) { if (e.type === "run" && e.run) statuses.push(e.run.status); },
    async saveFile(bytes, filename) {
      saved.push(new TextDecoder().decode(bytes));
      return {id: "file", filename, size: bytes.length};
    },
  });
  const attachments = Array.from({length: 11}, (_, i) => ({
    id: String(i + 1), fileKey: String(i + 1), kind: "image", filename: (i + 1) + ".png", mimeType: "image/png",
  }));
  const html = '<!DOCTYPE html><html><style>section{width:1080px}</style>' +
    Array.from({length: 9}, (_, i) => '<section>' + (i + 1) + '</section>').join("") + '</html>';
  t.mock.method(OpenAIClient.prototype, "complete", async o => {
    const files = o.messages[0].attachments;
    if (files?.length) {
      batches.push(files.length);
      return {text: JSON.stringify(files.map(f => ({page: Number(f.id), text: f.filename}))), toolCalls: []};
    }
    steps.push(o.messages);
    const args = {filename: "九宫格", format: "html"};
    if (steps.length === 2) args.content = html;
    return {text: "", toolCalls: steps.length > 2 ? [] : [
      {id: String(steps.length), name: "create_file", arguments: JSON.stringify(args)},
    ]};
  });
  runner.start("C", newMessage("user", {text: "生成九宫格", attachments}));
  runner.beginSlice();
  await Promise.all(runner.pump());
  assert.deepEqual(batches, [4, 4, 3]);
  assert.deepEqual(statuses.filter(s => s.includes("图片")), [
    "正在识别 11 张图片…", "已识别 4/11 张图片…", "已识别 8/11 张图片…", "图片识别完成（11/11），思考中…",
  ]);
  assert.equal(steps.length, 3);
  for (const step of steps) assert.match(step[0].text, /"page":1\}.*"page":11\}/);
  assert.match(steps[1].at(-1).text, /重新调用 create_file.*content/);
  assert.equal(steps[2].at(-1).files, null);
  const messages = store.messages("C");
  assert.ok(messages.slice(0, -1).every(m => !m.files?.length));
  assert.equal(messages.at(-1).role, "assistant");
  assert.deepEqual(messages.at(-1).files.map(f => f.filename), ["九宫格.html"]);
  assert.deepEqual(saved, [html]);
  assert.equal(store.messages("C")[0].attachments.length, 11);
  assert.equal(store.run("C"), null);
});

test("HTML 正文兼容分段 html 参数，空白或无关参数不能生成空文件", async () => {
  const {ctx, part} = exporter();
  const args = {format: "html", filename: "sample"};
  assert.ok(createFileTool.schema.required.includes("content"));
  await assert.rejects(createFileTool.run({...args, content: " ", slides: [{title: "x"}]}, ctx), /content/);
  assert.equal(ctx.saved, undefined);
  await createFileTool.run({...args, html: "<html><body>", more: true}, ctx);
  await createFileTool.run({...args, content: "", html: "正文</body></html>"}, ctx);
  assert.equal(ctx.saved, "<html><body>\n正文</body></html>");
  await part("html", "# 标题\n\n<script>alert(1)</script>");
  assert.match(ctx.saved, /<h1>标题<\/h1>/);
  assert.doesNotMatch(ctx.saved, /<script>/);
});

test("跨轮改稿复用已校验的图片转写，重启后只读新增附件，按对话隔离和清理", async t => {
  const sql = fakeSql();
  const reads = [], batches = [], answers = [], statuses = [];
  const image = n => ({id: String(n), fileKey: String(n), kind: "image", filename: n + ".png", mimeType: "image/png"});
  const images = Array.from({length: 11}, (_, i) => image(i + 1));
  t.mock.method(OpenAIClient.prototype, "complete", async o => {
    const files = o.messages[0].attachments;
    if (files?.length) {
      batches.push(files.map(f => f.fileKey));
      return {text: JSON.stringify(files.map(f => ({page: Number(f.id), text: "正文" + f.id}))), toolCalls: []};
    }
    answers.push(o.messages);
    return {text: "改稿" + answers.length, toolCalls: []};
  });
  async function turn(id, text, attachments = []) {
    // 每轮重建 Store 和 Runner，确保不依赖进程内缓存。
    const store = new Store(sql, {defaultSearchMCP: false});
    store.init();
    store.setConfig({...store.config(), providers: [{id: "mock", format: "openai", model: "mock"}]});
    const runner = new Runner({
      store, env: {}, userId: () => "test", schedule() {}, finished() {}, hasClients: () => true,
      secret: async () => "", extraTools: () => [],
      async readBlob(key) { reads.push(key); return new Uint8Array([1]); },
      memory: {tools: () => [], recall: async () => null, coreSection: () => "", afterTurn: async () => {}},
      emit(e) { if (e.type === "run" && e.run) statuses.push(e.run.status); },
    });
    runner.start(id, newMessage("user", {text, attachments}));
    runner.beginSlice();
    await Promise.all(runner.pump());
    assert.equal(store.lastMessage(id).text, "改稿" + answers.length);
    return store;
  }
  await turn("A", "写文章", images);
  assert.deepEqual(batches.map(b => b.length), [4, 4, 3]);
  reads.length = batches.length = statuses.length = 0;
  await turn("A", "把标题改得更有趣");
  assert.deepEqual(reads, []);
  assert.deepEqual(batches, []);
  assert.ok(!statuses.some(s => s.includes("识别")));
  assert.match(answers[1][0].text, /正文1".*正文11"/);
  assert.equal(answers[1][1].text, "改稿1");
  await turn("A", "加上新图", [image(12)]);
  assert.deepEqual(reads, ["12"]);
  assert.deepEqual(batches, [["12"]]);
  assert.match(answers[2].at(-1).text, /正文12"/);
  const store = await turn("B", "另一篇文章", images);
  assert.deepEqual(batches.slice(1).map(b => b.length), [4, 4, 3]);
  store.deleteConversation("A");
  assert.equal(store.imagePageCache("A").get("1"), undefined);
  assert.equal(store.imagePageCache("B").get("1"), "正文1");
});

test("表格助理同轮插入、修改后回查，不能越过其他端的写入或失效选区", async () => {
  const tables = new TablesService({sql:fakeSql(),changed() {},timeZone:()=>"UTC",note:()=>null,findNote:()=>null,searchNotes:()=>[]});
  tables.init();
  const t = tables.createTable({name:"记录",columns:[{name:"名称",type:"text"},{name:"分钟",type:"number"}]});
  const [row] = tables.insertRows(t.id,[{名称:"A",分钟:47}]);
  const table = {id:t.id,name:t.name,seq:tables.seq(),view:t.views[0].id,rows:[row.id]};
  const {runner,store} = agent({checkSources(ctx) { if (!tables.matchesSource(ctx.table)) throw Error("已变化"); }});
  const user = store.lastUserMessage("C");
  store.upsertMessage("C",{...user,context:{table}});
  const call = async (name,args={}) => {
    const run = store.run("C");
    run.sourceMessageId=user.id;
    run.calls=[{id:name,name,arguments:JSON.stringify({table:t.name,...args})}];
    run.results={};
    run.step++;
    store.saveRun(run);
    await runner.executeCalls(run,tables.tools(),new AbortController().signal);
    return store.run("C").results[name];
  };
  assert.equal((await call("table_insert",{rows:[{名称:"B",分钟:53},{名称:"C",分钟:0}]})).isError,false);
  assert.match((await call("table_query")).text,/53/);
  assert.equal((await call("table_update",{updates:[{id:row.id,values:{分钟:49}}]})).isError,false);
  assert.match((await call("table_query")).text,/49/);
  assert.equal(store.lastUserMessage("C").context.table.seq,table.seq);
  tables.updateRow(t.id,row.id,{分钟:55});
  assert.match((await call("table_query")).text,/已变化/);
  assert.match((await call("table_insert",{rows:[{名称:"重复"}]})).text,/已变化/);
  assert.equal(tables.rowsOf(t.id).length,3);
});

test("缺少模型服务商或模型 ID 时标记失败，列表能识别设置入口", async () => {
  for (const providers of [[], [{id:"test",name:"Test",model:"",format:"openai"}]]) {
    const {runner,store}=agent({hasClients:()=>true});
    store.setConfig({...store.config(),providers});
    const run=store.run("C");
    delete run.modelRoute;
    store.saveRun(run);
    await runner.loop("C",new AbortController().signal);
    assert.equal(store.lastMessage("C").noteKind,"error");
    const setup=new Set();
    store.previews(["C"],setup);
    assert.ok(setup.has("C"));
    assert.equal(store.runLog(run.logId).status,"error");
  }
});
