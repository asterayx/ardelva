// 运行：npx tsx --test test/local-notes.test.ts
// 本机的 /api/notes/…（core/local.ts，App 里离线页面用）：同样的笔记、同样的请求，结果要和服务器的 NotesService 一样；
// 还有本机特有的部分：文件在别处被改、被删之后能看出来。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LocalNotes, type LocalRequest, type Vault, type VaultFile } from "../core/local";
import { NotesService } from "../src/notes/index";
import { noteSettings } from "../src/notes/template";
import { fakeSql } from "./memory-helpers";

const fx = JSON.parse(readFileSync(new URL("./fixtures/local-vault.json", import.meta.url), "utf8")) as {
  files: Record<string, string>; settings: { language: string }; now: LocalRequest["now"];
};

/// 内存里的笔记库
function memVault(init: Record<string, string>) {
  const files = new Map(Object.entries(init).map(([p, content]) => [p, { content, mtime: 1000 }]));
  let clock = 1000;
  const vault: Vault = {
    list() {
      const out: VaultFile[] = [], dirs = new Set<string>();
      for (const [path, f] of files) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
        out.push({ path, dir: false, size: new TextEncoder().encode(f.content).length, mtime: f.mtime });
      }
      for (const d of dirs) out.push({ path: d, dir: true, size: 0, mtime: 1000 });
      return out;
    },
    read: (p) => files.get(p)?.content ?? null,
    write: (p, content) => { files.set(p, { content, mtime: ++clock }); },
  };
  return { vault, files, touch: (p: string, content: string) => files.set(p, { content, mtime: ++clock }) };
}

function local(init = fx.files) {
  const v = memVault(init);
  const notes = new LocalNotes(v.vault);
  const call = <T = Record<string, unknown>>(method: string, path: string, body?: unknown, now = fx.now) => {
    const r = notes.handle({ method, path, body: body === undefined ? null : JSON.stringify(body), now, settings: fx.settings });
    return { status: r.status, body: JSON.parse(r.body) as T };
  };
  return { ...v, call };
}

/// 服务器那一份，放进同样的笔记。时间固定成对照用例里的那一刻（上海时区）
async function server() {
  const at = Date.UTC(fx.now.year, fx.now.month - 1, fx.now.day, fx.now.hour - 8, fx.now.minute, fx.now.second);
  const RealDate = Date;
  class FixedDate extends RealDate {
    constructor(...a: unknown[]) { if (a.length) super(...(a as [number])); else super(at); }
    static now() { return at; }
  }
  const s = new NotesService({
    sql: fakeSql(), bucket: {} as R2Bucket, blobPrefix: () => "u/U/notes/", changed: () => undefined,
    index: async () => undefined, unindex: () => undefined, timeZone: () => "Asia/Shanghai", conversation: () => null,
    settings: () => noteSettings(fx.settings),
  });
  s.init();
  const ids = new Map<string, string>();
  for (const [path, content] of Object.entries(fx.files)) {
    if (!path.endsWith(".md")) continue;
    ids.set(path, (await s.saveMd({ path, baseRev: 0, content }, null)).note.id);
  }
  const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => {
    const url = new URL("http://x/api" + path);
    globalThis.Date = FixedDate as DateConstructor;
    try {
      const res = await s.handleHTTP(new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } }),
        url.pathname.split("/").slice(2), url, null);
      return { status: res.status, body: await res.json() as T };
    } finally { globalThis.Date = RealDate; }
  };
  const content = (path: string) => s.read({ path }).content;
  return { s, ids, call, content };
}

type Task = { path: string; line: number; raw: string; noteId?: string; rev?: number };
const bare = (tasks: Task[]) => tasks.map(({ noteId: _n, rev: _r, ...t }) => t).sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);

test("待办清单、勾选、改期、快速添加：和服务器的结果一样", async () => {
  const l = local(), sv = await server();
  const lt = l.call<{ today: string; tasks: Task[] }>("GET", "/notes/tasks?all=1").body;
  const st = (await sv.call<{ today: string; tasks: Task[] }>("GET", "/notes/tasks?all=1")).body;
  assert.equal(lt.today, "2026-12-10");
  assert.equal(st.today, lt.today);
  assert.deepEqual(bare(lt.tasks), bare(st.tasks));
  assert.ok(lt.tasks.length >= 6);
  assert.ok(!lt.tasks.some((t) => t.path.startsWith("模板/")), "模板里的待办不算");
  assert.deepEqual(bare(l.call<{ tasks: Task[] }>("GET", "/notes/tasks").body.tasks), bare((await sv.call<{ tasks: Task[] }>("GET", "/notes/tasks")).body.tasks));

  const project = "项目/官网改版.md", daily = "日记/2026-12-09.md";
  const steps: [string, string, (id: string) => Record<string, unknown>, string][] = [
    ["POST", "/notes/tasks/toggle", (id) => ({ id, line: 10, raw: "- [ ] 定稿首页 📅 2026-12-08 ⏫" }), project],
    // 重复的待办勾掉后生成下一次；行号不对时按原文找
    ["POST", "/notes/tasks/toggle", (id) => ({ id, line: 0, raw: "- [ ] 每周例会 🔁 every week 📅 2026-12-11" }), daily],
    ["POST", "/notes/tasks/date", (id) => ({ id, line: 11, raw: "- [ ] 没有日期的事", field: "due", value: "2026-12-20" }), project],
    ["POST", "/notes/tasks/toggle", (id) => ({ id, line: 10 }), project],
  ];
  for (const [m, p, body, path] of steps) {
    const a = l.call(m, p, body(path)), b = await sv.call(m, p, body(sv.ids.get(path)!));
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.equal(l.files.get(path)!.content, sv.content(path), `${p} ${path}`);
  }
  // 出错的情况：状态码和提示一样
  for (const [p, body] of [
    ["/notes/tasks/toggle", { line: 5, raw: "- [ ] 已经不是这样了" }],
    ["/notes/tasks/toggle", { line: 0 }],
    ["/notes/tasks/date", { line: 11, field: "due", value: "明天" }],
    ["/notes/tasks/date", { line: 11, field: "done", value: null }],
  ] as const) {
    const a = l.call("POST", p, { ...body, id: project }), b = await sv.call("POST", p, { ...body, id: sv.ids.get(project) });
    assert.deepEqual(a, b, p);
    assert.ok(a.status >= 400);
  }

  // 快速添加：记进今天的手帐（没有就按日记模板新建）
  const today = "日记/2026-12-10.md";
  for (const body of [{ text: "给李四回电话 @明天" }, { text: "周五前交方案" }, { text: "没写日期", defaultDue: "2026-12-10" }, { text: "有日期", due: "2026-12-25" }]) {
    const a = l.call<{ line: string; note: { path: string } }>("POST", "/notes/tasks/add", body);
    const b = await sv.call<{ line: string; note: { path: string } }>("POST", "/notes/tasks/add", body);
    assert.equal(a.status, 200);
    assert.equal(a.body.line, b.body.line);
    assert.equal(a.body.note.path, today);
    assert.equal(b.body.note.path, today);
    assert.equal(l.files.get(today)!.content, sv.content(today));
  }
  assert.match(l.files.get(today)!.content, /- \[ \] 给李四回电话 📅 2026-12-11/);
  for (const body of [{ text: "  " }, { text: "x", due: "明天" }]) {
    assert.deepEqual(l.call("POST", "/notes/tasks/add", body), await sv.call("POST", "/notes/tasks/add", body));
  }
  assert.deepEqual(bare(l.call<{ tasks: Task[] }>("GET", "/notes/tasks?all=1").body.tasks), bare((await sv.call<{ tasks: Task[] }>("GET", "/notes/tasks?all=1")).body.tasks));
});

test("灵感待办一次写入手帐，出行时间不成为截止日，错误批次不部分写入",async () => {
  const l = local(), sv = await server();
  const path = "日记/2026-12-10.md";
  const items = [{text:"剪头发 · 16:00 前",due:"2026-12-11"},{text:"订后天去机场的车",due:null}];
  for (const batch of [items, [items[0],{text:"晚饭",due:"2026-02-30"}]]) {
    const a = l.call("POST", "/notes/tasks/add", {items:batch});
    const b = await sv.call("POST", "/notes/tasks/add", {items:batch});
    assert.equal(a.status,b.status);
    assert.equal(a.status,batch === items ? 200 : 400);
    assert.equal(l.files.get(path)!.content, sv.content(path));
    assert.match(sv.content(path)!,/- \[ \] 剪头发 · 16:00 前 📅 2026-12-11\n- \[ \] 订后天去机场的车\n/);
    assert.equal(sv.content(path)!.split("剪头发").length, 2);
  }
});

test("今天的手帐、随手记：和服务器的结果一样", async () => {
  const l = local(), sv = await server();
  const today = "日记/2026-12-10.md";
  const a = l.call<{ note: { path: string; title: string } }>("POST", "/notes/today"), b = await sv.call<{ note: { path: string; title: string } }>("POST", "/notes/today");
  assert.equal(a.body.note.path, today);
  assert.equal(a.body.note.title, b.body.note.title);
  assert.equal(l.files.get(today)!.content, sv.content(today));
  assert.match(l.files.get(today)!.content, /## 随手记/);
  l.call("POST", "/notes/journal", { text: "随手记一条\n第二行" });
  await sv.call("POST", "/notes/journal", { text: "随手记一条\n第二行" });
  assert.equal(l.files.get(today)!.content, sv.content(today));
  assert.match(l.files.get(today)!.content, /- 09:30 随手记一条/);
  assert.deepEqual(l.call("POST", "/notes/journal", { text: "" }), await sv.call("POST", "/notes/journal", { text: "" }));
});

test("页面索引、页面类型、页面查询：和服务器的结果一样", async () => {
  const l = local(), sv = await server();
  type Page = { id: string; path: string; created: number; mtime: number; date: string; props: Record<string, unknown> };
  // id、时间是各自的（本机的 id 是路径）；没写日期的页面用创建日期，这里也不比
  const norm = (pages: Page[]) => pages.map(({ id: _i, created: _c, mtime: _m, ...p }) => ({ ...p, date: p.props.date ? p.date : "" })).sort((x, y) => x.path.localeCompare(y.path));
  const a = l.call<{ today: string; exclude: string[]; pages: Page[] }>("GET", "/notes/pages").body;
  const b = (await sv.call<{ today: string; exclude: string[]; pages: Page[] }>("GET", "/notes/pages")).body;
  assert.equal(a.today, b.today);
  assert.deepEqual(a.exclude, b.exclude);
  assert.deepEqual(norm(a.pages), norm(b.pages));
  assert.equal(a.pages.find((p) => p.path === "日记/2026-12-09.md") && (a.pages.find((p) => p.path === "日记/2026-12-09.md") as unknown as { type: string }).type, "手帐");
  assert.deepEqual(l.call("GET", "/notes/types").body, (await sv.call("GET", "/notes/types")).body);

  const q = l.call<{ pages: Page[]; total: number; errors: string[] }>("POST", "/notes/pages/query", { source: "type: 项目\nwhere: 状态 = 进行中", path: "日记/2026-12-09.md" }).body;
  assert.deepEqual(q.pages.map((p) => p.path), ["项目/官网改版.md"]);
  assert.deepEqual(q.errors, []);
  assert.deepEqual(norm(q.pages), norm(sv.s.queryPages("type: 项目\nwhere: 状态 = 进行中").pages as unknown as Page[]));
});

test("笔记清单：第一次全部给，之后只给变了的；别处改了、删了文件能看出来", () => {
  const l = local();
  type List = { seq: number; changes: { id: string; path: string; kind: string; rev: number; seq: number; deleted: boolean; title: string; tags: string[]; aliases?: string[]; icon?: string }[] };
  const first = l.call<List>("GET", "/notes?since=0").body;
  assert.equal(first.changes.length, Object.keys(fx.files).length + 6, "文件和文件夹都在");
  const zhang = first.changes.find((n) => n.path === "人/张三.md")!;
  assert.deepEqual([zhang.id, zhang.kind, zhang.rev, zhang.title, zhang.tags, zhang.aliases, zhang.icon], ["人/张三.md", "md", 1, "张三", ["同事"], ["老张"], "🧑"]);
  assert.equal(first.changes.find((n) => n.path === "附件/图.png")!.kind, "file");
  assert.equal(first.changes.find((n) => n.path === "人")!.kind, "dir");
  assert.deepEqual(l.call<List>("GET", `/notes?since=${first.seq}`).body, { seq: first.seq, changes: [] });

  // 网页保存一篇
  const saved = l.call<{ note: { rev: number; title: string } }>("PUT", "/notes/file", { id: "人/张三.md", baseRev: 1, content: "# 张三丰\n" });
  assert.deepEqual([saved.status, saved.body.note.rev, saved.body.note.title], [200, 2, "张三丰"]);
  // 别的程序（同步、「文件」App）改了一篇、删了一篇、加了一篇
  l.touch("读书/思考快与慢.md", "# 思考，快与慢\n\n- [ ] 读完第三章\n");
  l.files.delete("附件/图.png");
  l.touch("新建.md", "# 新建\n");
  const next = l.call<List>("GET", `/notes?since=${first.seq}`).body;
  assert.deepEqual(next.changes.map((n) => [n.path, n.deleted, n.rev]).sort(), [
    ["人/张三.md", false, 2], ["新建.md", false, 1], ["读书/思考快与慢.md", false, 2], ["附件", true, 0], ["附件/图.png", true, 0],
  ].sort());
  assert.ok(l.call<{ tasks: { text: string }[] }>("GET", "/notes/tasks").body.tasks.some((t) => t.text === "读完第三章"), "改过的文件重新读");
  assert.equal(l.call<{ content: string }>("GET", "/notes/file?id=" + encodeURIComponent("读书/思考快与慢.md")).body.content, "# 思考，快与慢\n\n- [ ] 读完第三章\n");

  assert.equal(l.call("GET", "/notes/file?id=nope.md").status, 404);
  assert.equal(l.call("PUT", "/notes/file", { path: "../x.md", content: "" }).status, 400);
  assert.equal(l.call("PUT", "/notes/file", { path: "图.png", content: "" }).status, 400);
  assert.equal(l.call("GET", "/nope").status, 404);
});

test("完成重复任务和改期按写后版本撤销，刷新后仍有效，后来插入行则拒绝", async () => {
  const daily = "日记/2026-12-09.md";
  for (const remote of [false,true]) {
    const l=local(), sv=await server();
    const id=remote?sv.ids.get(daily)!:daily;
    const read=()=>remote?sv.content(daily):l.files.get(daily)!.content;
    const call=async (action:string,body:unknown) => (remote?sv:l).call("POST","/notes/tasks/"+action,body);
    const before=read();
    for (const action of ["toggle","date"]) {
      const change=await call(action,{id,line:7,field:"due",value:"2026-12-25"});
      assert.equal(change.status,200);
      assert.notEqual(read(),before);
      assert.equal((await call("undo",change.body.undo)).status,200);
      assert.equal(read(),before);
      assert.equal((await call("undo",change.body.undo)).status,409);
    }
    const change=await call("toggle",{id,line:7});
    const next="- [ ] 别的任务\n"+read();
    if (remote) await sv.s.saveMd({id,path:daily,baseRev:sv.s.read({id}).note.rev,content:next},null);
    else l.touch(daily,next);
    assert.equal((await call("undo",change.body.undo)).status,409);
    assert.equal(read(),next);
  }
});

test("#574 App 本机库允许读写已有方括号路径，禁止新建这类路径",()=>{
  const path="[归档]/旧笔记.md";
  const app=local({[path]:"原文"});
  assert.equal(app.call("GET","/notes/file?id="+encodeURIComponent(path)).body.content,"原文");
  assert.equal(app.call("PUT","/notes/file",{id:path,content:"修改"}).status,200);
  assert.equal(app.vault.read(path),"修改");
  assert.equal(app.call("PUT","/notes/file",{path:"[归档]/新笔记.md",content:"新增"}).status,400);
});
