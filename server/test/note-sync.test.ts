// 运行：npx tsx --test test/note-sync.test.ts
// 设备和服务器的同步（core/sync.ts，App 里用的就是这一份）：内存里的笔记库对着真正的 NotesService 跑，
// 离线时在设备上写、别处同时也改了，联网后同步的各种情况。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { forgetMissing, runSync, type SyncDone, type SyncFile, type SyncFiles, type SyncReply, type SyncRequest, type SyncState } from "../core/sync";
import { NotesService } from "../src/notes/index";
import { noteSettings } from "../src/notes/template";
import { MailService, type MailDeps } from "../src/mail";
import { fakeConnector, makeMail } from "./imap-fake.mjs";
import { fakeSql } from "./memory-helpers";

const enc = new TextEncoder(), dec = new TextDecoder("utf-8", { fatal: true });
const sha = (d: Uint8Array) => createHash("sha256").update(d).digest("hex");

/// 假的 R2：只要 put / get / delete
function fakeBucket() {
  const m = new Map<string, { data: Uint8Array; type?: string }>();
  return {
    put: async (k: string, d: Uint8Array, o?: { httpMetadata?: { contentType?: string } }) => { m.set(k, { data: new Uint8Array(d), type: o?.httpMetadata?.contentType }); },
    get: async (k: string) => {
      const o = m.get(k);
      return o ? { body: o.data, httpMetadata: { contentType: o.type }, arrayBuffer: async () => o.data.buffer } : null;
    },
    delete: async (k: string | string[]) => { for (const x of [k].flat()) m.delete(x); },
  } as unknown as R2Bucket;
}

function server() {
  const sql = fakeSql(), notifications: number[] = [];
  const s = new NotesService({
    sql, bucket: fakeBucket(), blobPrefix: () => "u/U/notes/", changed: seq => notifications.push(seq),
    index: async () => undefined, unindex: () => undefined, timeZone: () => "Asia/Shanghai", conversation: () => null,
    settings: () => noteSettings({ language: "zh" }),
  });
  s.init();
  const http = async (method: string, path: string, body?: BodyInit, type = "application/json", device = "设备") => {
    const url = new URL("http://x/api" + path);
    return s.handleHTTP(new Request(url, { method, body, headers: { "content-type": type } }), url.pathname.split("/").slice(2), url, device);
  };
  return { s, http, sql, notifications };
}
type Server = ReturnType<typeof server>;

/// 一台设备：内存里的笔记库 + 同步状态
function device(sv: Server, name: string) {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  /// 同步写入时设的修改时间（毫秒）
  const mtimes = new Map<string, number>();
  const parents = (p: string) => { const a = p.split("/"); for (let i = 1; i < a.length; i++) dirs.add(a.slice(0, i).join("/")); };
  const fs: SyncFiles = {
    list() {
      const out: SyncFile[] = [];
      for (const [path, d] of files) out.push({ path, dir: false, size: d.length });
      for (const d of dirs) out.push({ path: d, dir: true, size: 0 });
      return out;
    },
    hash: (p) => (files.has(p) ? sha(files.get(p)!) : null),
    read: (p) => { try { return files.has(p) ? dec.decode(files.get(p)!) : null; } catch { return null; } },
    write: (p, c, t) => { parents(p); files.set(p, enc.encode(c)); if (t) mtimes.set(p, t); else mtimes.delete(p); },
    remove: (p) => { files.delete(p); dirs.delete(p); },
    move: (a, b) => {
      if (!files.has(a) && !dirs.has(a)) return false;
      parents(b);
      if (dirs.has(a)) {
        dirs.delete(a); dirs.add(b);
        for (const [p, d] of [...files]) if (p.startsWith(a + "/")) { files.delete(p); files.set(b + p.slice(a.length), d); }
        for (const d of [...dirs]) if (d.startsWith(a + "/")) { dirs.delete(d); dirs.add(b + d.slice(a.length)); }
      } else { files.set(b, files.get(a)!); files.delete(a); }
      return true;
    },
    mkdir: (p) => { parents(p + "/x"); },
    isEmptyDir: (p) => dirs.has(p) && ![...files.keys(), ...dirs].some((x) => x.startsWith(p + "/")),
  };
  let state: SyncState = { seq: 0, entries: {} };
  let allow = false;
  /// 同步一次。hook：每个请求发出、服务器答完之后调用（模拟「上传期间本机又改了」「断网」）
  const sync = async (hook?: (req: SyncRequest, n: number) => SyncReply | void | Promise<void>, opts: { filesLater?: boolean; laterBudget?: number } = {}): Promise<SyncDone & { requests: SyncRequest[] }> => {
    const run = runSync(fs, { state: structuredClone(state), allowMassDelete: allow, ...opts });
    const requests: SyncRequest[] = [];
    let step = run.next();
    while (!step.done) {
      const req = step.value;
      requests.push(req);
      let reply: SyncReply;
      const forced = await hook?.(req, requests.length);
      if (forced && (forced.error !== undefined || forced.cancelled)) {
        reply = forced;
      } else if (req.kind === "json") {
        const res = await sv.http(req.method, req.path, req.body, "application/json", name);
        reply = { status: res.status, body: await res.text() };
      } else if (req.kind === "download") {
        const res = await sv.http("GET", req.path, undefined, "application/json", name);
        if (res.status >= 300) reply = { status: res.status, body: await res.text() };
        else {
          const data = new Uint8Array(await res.arrayBuffer());
          if (req.check && fs.hash(req.to) !== req.expect) reply = { status: 200, written: false };
          else { parents(req.to); files.set(req.to, data); if (req.mtime) mtimes.set(req.to, req.mtime); reply = { status: 200, written: true }; }
        }
      } else {
        const res = await sv.http("PUT", req.path, files.get(req.from)!, req.contentType, name);
        reply = { status: res.status, body: await res.text() };
      }
      step = run.next(reply);
    }
    state = step.value.state;
    allow = step.value.allowMassDelete;
    return { ...step.value, requests };
  };
  return {
    fs, files, dirs, mtimes, sync,
    get state() { return state; },
    put: (p: string, c: string | Uint8Array) => { parents(p); files.set(p, typeof c === "string" ? enc.encode(c) : c); },
    text: (p: string) => fs.read(p),
    paths: () => [...files.keys()].sort(),
    confirmMassDelete: () => { allow = true; },
    restoreMissing: () => { state = forgetMissing(fs, state); },
  };
}

const live = (sv: Server) => sv.s.changes(0).changes.filter((n) => !n.deleted && n.kind !== "dir").map((n) => n.path).sort();
const onServer = (sv: Server, path: string) => sv.s.read({ path }).content;

test("离线写的笔记传上去，别的设备拉下来；再同步一次什么都不用传", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  a.put("日记/今天.md", "# 今天\n\n- [ ] 买菜\n");
  a.put("附件/图.png", new Uint8Array([1, 2, 3, 250]));
  a.fs.mkdir("空文件夹");
  const r = await a.sync();
  assert.equal(r.error, undefined);
  assert.deepEqual(live(sv), ["日记/今天.md", "附件/图.png"]);
  assert.equal(onServer(sv, "日记/今天.md"), "# 今天\n\n- [ ] 买菜\n");
  await b.sync();
  assert.deepEqual(b.paths(), ["日记/今天.md", "附件/图.png"]);
  assert.deepEqual([...b.files.get("附件/图.png")!], [1, 2, 3, 250]);
  assert.ok(b.dirs.has("空文件夹"));
  const again = await a.sync();
  assert.deepEqual(again.requests.map((q) => q.kind === "json" ? q.method : q.kind), ["GET"], "没有变化时只问一次有没有新东西");
  assert.deepEqual(again.written, []);
});

test("拉下来的笔记和附件带上服务器记录的修改时间（「最近打开」显示真正改过的时间，不是下载的时间）", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  a.put("会议/周会.md", "# 周会\n");
  a.put("附件/图.png", new Uint8Array([9, 8, 7]));
  await a.sync();
  const meta = (p: string) => sv.s.changes(0).changes.find((n) => n.path === p)!;
  await b.sync();
  for (const p of ["会议/周会.md", "附件/图.png"]) {
    assert.ok(meta(p).mtime > 0, p);
    assert.equal(b.mtimes.get(p), meta(p).mtime, p);
  }
});

test("两台设备离线改了同一篇的不同段落：自动合并，两边最后一样", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  const base = "# 计划\n\n第一段\n\n第二段\n\n第三段\n";
  a.put("计划.md", base);
  await a.sync(); await b.sync();
  a.put("计划.md", base.replace("第一段", "第一段（手机改的）"));
  b.put("计划.md", base.replace("第三段", "第三段（电脑改的）"));
  await a.sync();
  const r = await b.sync();
  assert.equal(r.conflictPath, undefined);
  const merged = "# 计划\n\n第一段（手机改的）\n\n第二段\n\n第三段（电脑改的）\n";
  assert.equal(b.text("计划.md"), merged);
  assert.deepEqual(r.written, ["计划.md"]);
  await a.sync();
  assert.equal(a.text("计划.md"), merged);
  assert.equal(onServer(sv, "计划.md"), merged);
});

test("两边改了同一行：服务器上的留在原处，本机的另存为冲突副本，两份都在", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  a.put("会议.md", "# 会议\n\n时间：周一\n");
  await a.sync(); await b.sync();
  a.put("会议.md", "# 会议\n\n时间：周二\n");
  b.put("会议.md", "# 会议\n\n时间：周三\n");
  await a.sync();
  const r = await b.sync();
  assert.ok(r.conflictPath && /冲突副本/.test(r.conflictPath));
  assert.deepEqual(r.notices, [{ kind: "conflict", path: "会议.md", copy: r.conflictPath }]);
  assert.equal(b.text("会议.md"), "# 会议\n\n时间：周二\n");
  assert.equal(b.text(r.conflictPath!), "# 会议\n\n时间：周三\n");
  await a.sync();
  assert.equal(a.text(r.conflictPath!), "# 会议\n\n时间：周三\n");
  assert.equal((await b.sync()).requests.length, 1, "冲突处理完之后不再反复上传");
});

test("改名和移动：本机改名按内容认出来（不是删了再建），别处改名本机跟着移动", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  a.put("草稿.md", "# 草稿\n\n内容\n");
  await a.sync(); await b.sync();
  const id = Object.values(a.state.entries).find((e) => e.path === "草稿.md")!.id;
  a.fs.move("草稿.md", "归档/定稿.md");
  const r = await a.sync();
  assert.ok(r.requests.some((q) => q.kind === "json" && q.path === "/notes/move"));
  assert.ok(!r.requests.some((q) => q.kind === "json" && q.method === "DELETE"));
  assert.equal(a.state.entries[id].path, "归档/定稿.md", "还是同一篇（历史版本、对话都跟着）");
  const rb = await b.sync();
  assert.deepEqual(b.paths(), ["归档/定稿.md"]);
  assert.deepEqual(rb.moved, { "草稿.md": "归档/定稿.md" });
});

test("删除：本机删了服务器跟着删；别处删了而本机没改过的跟着删，本机改过的移入恢复区", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  a.put("一.md", "一\n"); a.put("二.md", "二\n"); a.put("三.md", "三\n");
  await a.sync(); await b.sync();
  a.fs.remove("一.md"); a.fs.remove("二.md");
  b.put("二.md", "二\n\n电脑上接着写的\n");
  await a.sync();
  assert.deepEqual(live(sv), ["三.md"]);
  const result = await b.sync();
  const recovery = result.notices[0];
  assert.ok(recovery.kind === "recovery");
  assert.match(recovery.copy,/^\.ardelva-recovery\//);
  await b.sync();
  assert.equal(b.text("二.md"), null);
  assert.deepEqual(live(sv), ["三.md"]);
  assert.equal(b.text(recovery.copy), "二\n\n电脑上接着写的\n");
});

test("本机删了、别处刚好改了：不删，把最新内容取回来", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  a.put("稿.md", "第一版\n");
  await a.sync(); await b.sync();
  b.put("稿.md", "第二版\n");
  a.fs.remove("稿.md");
  // 手机拉取时还不知道电脑的修改，轮到删除时电脑刚好传上去了
  const r = await a.sync(async (q) => {
    if (q.kind === "json" && q.method === "DELETE") await b.sync();
  });
  assert.ok(r.requests.some((q) => q.kind === "json" && q.method === "DELETE"));
  assert.equal(r.error, undefined);
  assert.equal(a.text("稿.md"), "第二版\n");
  assert.deepEqual(live(sv), ["稿.md"]);
});

test("本机一下子少了很多文件：先不在服务器上删除，确认后才删；不确认可以重新下载", async () => {
  const sv = server(), a = device(sv, "手机");
  for (let i = 0; i < 30; i++) a.put(`笔记/${i}.md`, `第 ${i} 篇\n`);
  await a.sync();
  for (let i = 0; i < 25; i++) a.fs.remove(`笔记/${i}.md`);
  const r = await a.sync();
  assert.equal(r.pendingMassDelete, 25);
  assert.equal(live(sv).length, 30, "服务器上一篇都没删");
  assert.equal((await a.sync()).pendingMassDelete, 25, "没确认之前每次同步都不删");
  a.confirmMassDelete();
  const done = await a.sync();
  assert.equal(done.allowMassDelete, false, "确认只管这一次");
  assert.equal(live(sv).length, 5);
  assert.equal((await a.sync()).pendingMassDelete, null);
});

test("少了很多文件、选「不删除」：重新下载回来", async () => {
  const sv = server(), a = device(sv, "手机");
  for (let i = 0; i < 30; i++) a.put(`笔记/${i}.md`, `第 ${i} 篇\n`);
  await a.sync();
  for (let i = 0; i < 25; i++) a.fs.remove(`笔记/${i}.md`);
  assert.equal((await a.sync()).pendingMassDelete, 25);
  a.restoreMissing();
  const r = await a.sync();
  assert.equal(r.pendingMassDelete, null);
  assert.equal(a.paths().length, 30);
  assert.equal(a.text("笔记/3.md"), "第 3 篇\n");
  assert.equal(live(sv).length, 30);
});

test("刚传上去的笔记马上在本机删掉：下次同步是删除，不会又被下载回来", async () => {
  const sv = server(), a = device(sv, "手机");
  a.put("临时.md", "写错了\n");
  a.fs.mkdir("空的");
  await a.sync();
  a.fs.remove("临时.md"); a.fs.remove("空的");
  await a.sync();
  assert.deepEqual(a.paths(), []);
  assert.ok(!a.dirs.has("空的"));
  assert.deepEqual(live(sv), []);
});

test("上传到一半断网：已经做完的记下来，下次接着传，不重复、不出冲突副本", async () => {
  const sv = server(), a = device(sv, "手机");
  a.put("a.md", "甲\n"); a.put("b.md", "乙\n"); a.put("c.md", "丙\n");
  let puts = 0;
  const r = await a.sync((q) => (q.kind === "json" && q.method === "PUT" && ++puts === 2 ? { error: "The Internet connection appears to be offline." } : undefined));
  assert.deepEqual(r.error, { message: "The Internet connection appears to be offline." });
  assert.equal(Object.keys(r.state.entries).length, 1);
  const again = await a.sync();
  assert.equal(again.error, undefined);
  assert.equal(again.requests.filter((q) => q.kind === "json" && q.method === "PUT").length, 2);
  assert.deepEqual(live(sv), ["a.md", "b.md", "c.md"]);
  // 取消也一样：停在那里，状态留着
  a.put("d.md", "丁\n");
  const c = await a.sync((q) => (q.kind === "json" && q.method === "PUT" ? { cancelled: true } : undefined));
  assert.equal(c.cancelled, true);
  assert.equal(c.error, undefined);
});

test("上传期间本机又接着写：不覆盖正在写的内容，下一轮把新写的也传上去，不出冲突副本", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  const base = "# 稿\n\n开头\n\n中间\n\n结尾\n";
  a.put("稿.md", base);
  await a.sync(); await b.sync();
  b.put("稿.md", base.replace("结尾", "结尾（电脑）"));
  await b.sync();
  a.put("稿.md", base.replace("开头", "开头（手机）"));
  let typed = false;
  const r = await a.sync((q) => {
    // 手机还没拉到电脑的修改就开始上传（拉取那一步假装在电脑上传之前发生），上传回来之前又打了几个字
    if (q.kind === "json" && q.method === "PUT" && !typed) { typed = true; a.put("稿.md", a.text("稿.md")!.replace("中间", "中间（手机接着写）")); }
  });
  assert.equal(r.error, undefined);
  assert.equal(r.conflictPath, undefined);
  const final = "# 稿\n\n开头（手机）\n\n中间（手机接着写）\n\n结尾（电脑）\n";
  assert.equal(a.text("稿.md"), final);
  assert.equal(onServer(sv, "稿.md"), final);
  assert.deepEqual(a.paths(), ["稿.md"]);
});

test("下载期间本机新建了同名文件：不覆盖", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  b.put("新.md", "电脑上的\n");
  b.put("图.png", new Uint8Array([9, 9]));
  await b.sync();
  const r = await a.sync((q) => {
    // 正文可能随清单到达（content=1），也可能逐篇下载：两种时机都在拉取开始之后写入
    if (q.kind === "json" && (q.path.startsWith("/notes/file?id=") || q.path.startsWith("/notes?since="))) a.put("新.md", "手机上刚写的\n");
    if (q.kind === "download") a.put("图.png", new Uint8Array([7]));
  });
  assert.equal(r.error, undefined);
  assert.ok(a.text("新.md")!.includes("手机上刚写的") || a.paths().some((p) => /冲突副本/.test(p)), "手机上刚写的还在");
  assert.ok(!r.written.includes("图.png"));
});

test("太大的、不是文本的 .md 不上传，告诉用户；附件改了重新上传", async () => {
  const sv = server(), a = device(sv, "手机");
  a.put("大.md", "x".repeat(1024 * 1024 + 1));
  a.put("坏.md", new Uint8Array([0xff, 0xfe, 0x00]));
  a.put("图.jpg", new Uint8Array([1]));
  const r = await a.sync();
  assert.deepEqual(r.notices.sort((x, y) => x.path.localeCompare(y.path)), [{ kind: "notText", path: "坏.md" }, { kind: "noteTooBig", path: "大.md" }].sort((x, y) => x.path.localeCompare(y.path)));
  assert.deepEqual(live(sv), ["图.jpg"]);
  const up = r.requests.find((q) => q.kind === "upload");
  assert.equal(up?.kind === "upload" && up.contentType, "image/jpeg");
  a.put("图.jpg", new Uint8Array([1, 2]));
  const r2 = await a.sync();
  assert.equal(r2.requests.filter((q) => q.kind === "upload").length, 1);
  assert.equal(sv.s.read({ path: "图.jpg" }).note.rev, 2);
});

test("服务器报错（不是断网）：带着状态码结束", async () => {
  const sv = server(), a = device(sv, "手机");
  a.put("a.md", "甲\n");
  const run = runSync(a.fs, { state: { seq: 0, entries: {} } });
  run.next();
  const done = run.next({ status: 401, body: JSON.stringify({ error: "登录已过期" }) });
  assert.ok(done.done);
  assert.deepEqual((done.value as SyncDone).error, { status: 401, message: "登录已过期" });
  void sv;
});

test("同内容的 25 个文件只配对一次，剩余 24 项等待确认", async () => {
  const sv = server(), a = device(sv, "手机");
  for (let i = 0; i < 25; i++) a.put(i + ".md", "");
  await a.sync();
  a.files.clear();
  a.put("新.md", "");
  const r = await a.sync();
  assert.equal(r.pendingMassDelete, 24);
  assert.equal(r.requests.filter(q => q.kind === "json" && q.method === "DELETE").length, 0);
  assert.equal(live(sv).length, 25);
  a.confirmMassDelete();
  await a.sync();
  assert.deepEqual(live(sv), ["新.md"]);
});

test("整目录改名保留 ID 和另一端正在编辑的子文件", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  a.fs.mkdir("旧"); await a.sync();
  a.put("旧/a.md", "v1"); await a.sync(); await b.sync();
  const id = sv.s.read({path: "旧/a.md"}).note.id;
  b.put("旧/a.md", "正在编辑");
  a.fs.move("旧", "新");
  assert.equal((await a.sync()).error, undefined);
  assert.equal(sv.s.read({path: "新/a.md"}).note.id, id);
  assert.equal((await b.sync()).error, undefined);
  assert.equal(b.text("新/a.md"), "正在编辑");
  assert.equal(onServer(sv, "新/a.md"), "正在编辑");
  assert.equal(sv.s.read({path: "新/a.md"}).note.id, id);
});

test("删除空文件夹时另一端写入子文件，撤销删除并拉回", async () => {
  const sv = server(), a = device(sv, "手机");
  a.fs.mkdir("目录"); await a.sync();
  a.fs.remove("目录");
  const r = await a.sync(async q => {
    if (q.kind === "json" && q.method === "DELETE") await sv.s.saveMd({path:"目录/a.md",content:"新内容"},null);
  });
  assert.equal(r.error, undefined);
  assert.equal(a.text("目录/a.md"), "新内容");
});

test("分页同步遵守 Durable Object 的 100 个绑定参数上限，保留正文、图标和别名", async () => {
  const sv = server(), a = device(sv, "手机");
  for (let i = 0; i < 257; i++) await sv.s.saveMd({ path: i + ".md", content: "---\nicon: 🍎\naliases: [Apple]\n---\n" }, null);
  // node:sqlite permits more variables than workerd. Enforce the deployed limit here.
  const exec = sv.sql.exec.bind(sv.sql);
  sv.sql.exec = (query, ...bindings) => {
    assert.ok(bindings.length <= 100, `too many SQL variables: ${bindings.length}`);
    return exec(query, ...bindings);
  };
  const first = sv.s.changes(0, 256), last = sv.s.changes(first.seq, 256);
  assert.equal(first.more, true);
  assert.equal(last.changes.length, 1);
  assert.equal(last.changes[0].icon, "🍎");
  assert.deepEqual(first.changes[0].aliases, ["Apple"]);
  const result = await a.sync();
  assert.equal(result.error, undefined);
  assert.equal(result.requests.filter(q => q.kind === "json" && q.path.startsWith("/notes/file?")).length, 0);
  assert.equal(a.paths().length, 257);
  assert.equal(a.text("256.md"), "---\nicon: 🍎\naliases: [Apple]\n---\n");
});

test("子文件和父目录的遍历顺序不会改变移动结果", async () => {
  const { planChanges } = await import("../core/syncPlan");
  const dir = { id: "d", path: "旧", kind: "dir", rev: 1, hash: "" };
  const file = { id: "a", path: "旧/a.md", kind: "md", rev: 1, hash: "a" };
  const fresh = [{ path: "新", dir: true, size: 0 }, { path: "新/a.md", dir: false, size: 1 }];
  for (const entries of [[dir, file], [file, dir]]) {
    for (const list of [fresh, [...fresh].reverse()]) {
      const plan = planChanges(entries, new Map(list.map(f => [f.path, f])), new Map([["新/a.md", "a"]]));
      assert.deepEqual([...plan.moves], [[dir, "新"]]);
      assert.deepEqual(plan.newFiles, []);
      assert.deepEqual(plan.removals, []);
    }
  }
});

test("邮件只写一份 Markdown：两台设备收到待办与详情，跟进不新建待办也通知，本地完成回传", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  const now = Date.UTC(2026, 11, 14, 4);
  const message = (uid: number) => ({
    uid, date: now, thrid: "123", raw: makeMail({
      from: "张三 <sender@example.invalid>", subject: "项目报价", body: "模拟来信 " + uid, messageId: "<test" + uid + "@example.invalid>",
    }),
  });
  const box = { users: { "test@example.invalid": "pw" }, gmail: true, messages: [message(1)] };
  const mail = new MailService({
    sql: sv.sql, notes: sv.s, connect: fakeConnector(box, []) as MailDeps["connect"],
    now: () => now, timeZone: () => "Asia/Shanghai", secret: async () => "pw", setSecret: async () => {},
    changed: () => {}, google: {} as MailDeps["google"],
    complete: async () => JSON.stringify([{ i: 1, track: true, priority: "high", category: "报价要求", title: "核对报价", summary: "报价", reason: "询价" }]),
  });
  mail.init();
  await mail.addAccount({ preset: "gmail", username: "test@example.invalid", password: "pw" });
  assert.equal((await mail.checkAll()).todos, 1);
  const path = "邮件/邮件待办.md";
  const detail = mail.log()[0].notePath!;
  for (const client of [a, b]) {
    assert.equal((await client.sync()).error, undefined);
    assert.match(client.text(path)!, /核对报价/);
    assert.match(client.text(detail)!, /模拟来信 1/);
  }
  a.put(path, a.text(path)!.replace("- [ ]", "- [x]"));
  box.messages.push(message(2));
  assert.deepEqual(await mail.checkAll(), { processed: 1, todos: 0 });
  assert.equal(sv.notifications.at(-1), sv.s.seq(), "跟进只改了详情，仍须触发同步");
  assert.equal((await a.sync()).error, undefined);
  assert.equal((await b.sync()).error, undefined);
  assert.match(b.text(detail)!, /模拟来信 2/);
  assert.match(b.text(path)!, /- \[x\] 核对报价/);
  assert.equal(b.text(path), onServer(sv, path));
  assert.equal(sv.s.allTasks().filter(t => t.path === path).length, 1);
  assert.equal((await b.sync()).requests.length, 1);
});

test("纯 Markdown 文件导入可唤醒同步，部分写入后中断仍通知已提交的版本", async () => {
  const { s, http, notifications } = server();
  const res = await http("POST", "/notes/import?name=test.md", "# 导入", "text/markdown");
  assert.equal(res.status, 200);
  assert.ok(s.seq() > 0);
  assert.deepEqual(notifications, [s.seq()]);
  const before = s.seq();
  await assert.rejects(s.publishChanges(async () => {
    await s.saveMd({ path: "已完成.md", content: "已提交" }, null);
    throw new Error("后续批次失败");
  }), /后续批次失败/);
  assert.deepEqual(notifications, [before, s.seq()]);
});

test("purged vs offline",async()=>{
 const sv=server(),a=device(sv,"A"),b=device(sv,"B");
 a.put("D.md","initial");await a.sync();await b.sync();
 const id=sv.s.read({path:"D.md"}).note.id;
 b.put("D.md","offline edit");
 a.fs.remove("D.md");await a.sync();await sv.s.purge();

 await b.sync(); assert.deepEqual(live(sv),[],"清空后旧设备离线修改不得直接重新发布")
});
test("late same body save after move",async()=>{
 const {s}=server();
 const {note}=await s.saveMd({path:"A.md",content:"first",baseRev:0},"desktop");
 await s.move({id:note.id},"B.md","desktop");
 const r=await s.saveMd({path:"A.md",content:"first",baseRev:note.rev,id:note.id},"late");
 assert.equal(r.note.path,"B.md","旧保存请求不得撤销新路径")
});
test("native rename + edit", async()=>{
 const sv=server(), d=device(sv,"Apple");
 d.put("old.md","first");await d.sync();const id=sv.s.read({path:"old.md"}).note.id;
 d.fs.move("old.md","new.md");d.put("new.md","second");
 d.state.identities={"new.md":id};
 assert.equal((await d.sync()).error,undefined);
 assert.equal(sv.s.read({path:"new.md"}).note.id,id,"改名和编辑后仍应保留原对象标识")
});
test("concurrent first daily",async()=>{
 const sv=server(), a=device(sv,"A"),b=device(sv,"B");
 a.put("today.md","## TODAY\n- [ ] Buy milk");b.put("today.md","## TODAY\n- [ ] Buy fruit");
 await a.sync(); await b.sync(); await a.sync(); assert.match(onServer(sv,"today.md"),/Buy fruit/,"两端追加的待办应共同出现在当日手帐")
});
test("duplicate retry of shared revision",async()=>{
 const sv=server(), {s}=sv;
 const {note}=await s.saveMd({path:"draft.md",content:"first",baseRev:0},"A");
 await s.saveMd({id:note.id,path:note.path,content:"changed by A",baseRev:note.rev,client:"A"},"A");
 const request={id:note.id,path:note.path,content:"changed by B",baseRev:note.rev,client:"B"};
 const initial=await s.saveMd(request,"B"), retry=await s.saveMd(request,"B");
 assert.equal(initial.conflict?.id,retry.conflict?.id,"相同请求重放不得生成第二个副本")
});
test("remote purge plus stale PUT retaining browser id", async()=>{
 const sv=server(), {s}=sv;
 const {note}=await s.saveMd({path:"draft.md",content:"first",baseRev:0},"A");
 await s.remove({id:note.id},note.rev,"A");await s.purge();
 await assert.rejects(s.saveMd({id:note.id,path:note.path,content:"changed by B",baseRev:note.rev,client:"B"},"B"), {status:409});
 assert.deepEqual(live(sv),[],"旧 ID 的普通保存不得当作恢复操作")
});

test("首次手帐按实际模板合并两台设备的独立待办", async () => {
  const remote = server(), a = device(remote,"A"), b = device(remote,"B");
  const task = async (name:string) => {
    const {s}=server();
    const {note}=await s.addTask(name,null,null);
    return {path:note.path, text:s.read({id:note.id}).content!};
  };
  const first=await task("复核预算"), second=await task("确认交期");
  a.put(first.path,first.text);
  b.put(second.path,second.text);
  await a.sync();
  await b.sync();
  await a.sync();
  assert.deepEqual(live(remote),[first.path]);
  assert.equal(a.text(first.path),b.text(second.path));
  assert.match(a.text(first.path)!,/复核预算/);
  assert.match(a.text(first.path)!,/确认交期/);
});

test("移动推进版本，旧命令、旧改名、旧附件写入被拒绝", async () => {
  const {s}=server();
  const {note}=await s.saveMd({path:"原文.md",content:"初版"},"A");
  const expected={[note.id]:note.rev};
  assert.equal(s.matchesVersions(expected),true);
  await s.move({id:note.id,from:note.path,baseRev:note.rev},"新名.md","A");
  assert.equal(s.matchesVersions(expected),false);
  await assert.rejects(s.move({id:note.id,from:note.path,baseRev:note.rev},"旧名.md","B"),{status:409});
  await assert.rejects(s.saveMd({id:note.id,path:note.path,baseRev:note.rev,content:"旧写入"},"B"),{status:409});
  const file=await s.saveBlob("a.png",new Uint8Array([1]),"image/png","A");
  await s.remove({id:file.id},file.rev);
  await assert.rejects(s.saveBlob(file.path,new Uint8Array([2]),"image/png","B",file.id,0),{status:409});
});

test("丢回执后重放旧修改不会覆盖同设备后续提交", async () => {
  const {s}=server();
  const {note}=await s.saveMd({path:"笔记.md",content:"v1"},"A");
  const request={id:note.id,path:note.path,baseRev:note.rev,client:"A",content:"v2",
    operation:[note.id,note.rev,sha(enc.encode("v2"))].join(":")};
  const saved=await s.saveMd(request,"A");
  const next=await s.saveMd({id:note.id,path:note.path,baseRev:saved.note.rev,client:"A",content:"v3"},"A");
  const replay=await s.saveMd(request,"A");
  assert.equal(replay.note.rev,next.note.rev);
  assert.equal(replay.content,"v3");
  await assert.rejects(s.saveMd({...request,content:"v4"},"A"),{status:409});
});

test("SSOT 同名重建保留两个身份及旧回收记录", async () => {
  const sv=server(), d=device(sv,"B");
  const {note}=await sv.s.saveMd({path:"A.md",content:"original"},"A");
  await d.sync();
  d.fs.remove(note.path);
  d.put(note.path,"replacement");
  const id=crypto.randomUUID().toUpperCase();
  d.state.identities={[note.path]:id};
  assert.equal((await d.sync()).error,undefined);
  assert.equal(sv.s.read({path:note.path}).note.id,id);
  assert.equal(sv.s.trash().entries[0].items[0].id,note.id);
  assert.equal((await d.sync()).error,undefined);
  assert.equal(onServer(sv,note.path),"replacement");
});

test("SSOT 删除被拒后不能覆盖刚创建的同名文件", async () => {
  const sv=server(), d=device(sv,"B");
  const {note}=await sv.s.saveMd({path:"A.md",content:"original"},"A");
  await d.sync();
  d.fs.remove(note.path);
  const r=await d.sync(async req=>{
    if(req.kind==="json" && req.method==="DELETE"){
      d.put(note.path,"new local draft");
      await sv.s.saveMd({...note,baseRev:note.rev,content:"remote"},"A");
    }
  });
  assert.equal(r.error?.status,409);
  assert.equal(d.text(note.path),"new local draft");
  assert.equal(onServer(sv,note.path),"remote");
});

test("SSOT 保留本机改名和远端改文，包括大小写", async () => {
  for (const to of ["B.md","a.md"]) {
    const sv=server(), d=device(sv,"B");
    const {note}=await sv.s.saveMd({path:"A.md",content:"original"},"A");
    await d.sync();
    d.fs.move(note.path,to);
    d.state.identities={[to]:note.id};
    await sv.s.saveMd({...note,baseRev:note.rev,content:"remote edit"},"A");
    assert.equal((await d.sync()).error,undefined);
    assert.deepEqual(live(sv),[to]);
    assert.equal(d.text(to),"remote edit");
    assert.equal(sv.s.read({path:to}).note.id,note.id);
  }
});

test("SSOT 助理只读取受理时确认的版本",async()=>{
  const sv=server();
  const {note}=await sv.s.saveMd({path:"A.md",content:"original"},"A");
  const ctx={note:{id:note.id,path:note.path},revisions:{[note.id]:note.rev}};
  assert.ok(sv.s.matchesVersions(ctx.revisions));
  assert.match(sv.s.contextFor(ctx,[]),/original/);
  await sv.s.saveMd({...note,baseRev:note.rev,content:"changed"},"B");
  assert.throws(()=>sv.s.contextFor(ctx,[]),/已变化/);
});

test("首次关联同名同内容的本机模板沿用服务器身份，不删除再创建", async () => {
  const sv = server(), d = device(sv, "iPhone");
  const path = "模板/日记.md", content = "# 日记";
  const {note} = await sv.s.saveMd({path,content},"Web");
  d.put(path,content);
  d.state.identities = {[path]:crypto.randomUUID().toUpperCase()};
  const result = await d.sync();
  assert.equal(result.error, undefined);
  assert.deepEqual(result.requests.filter(r => r.kind !== "json" || r.method !== "GET"), []);
  assert.equal(sv.s.read({path}).note.id, note.id);
  assert.equal(sv.s.trash().entries.length, 0);
});

test("历史附件本机移动、同步、按确切版本撤销后再次同步",async()=>{
  const sv=server(), a=device(sv,"手机");
  const from="待整理/文档.pdf", to="项目/文档.pdf";
  a.put(from,new Uint8Array([1,2,3]));
  await a.sync();
  const before=sv.s.read({path:from}).note;
  a.fs.move(from,to);
  await a.sync();
  const moved=sv.s.read({path:to}).note;
  assert.equal(moved.id,before.id);
  assert.equal(moved.rev,before.rev+1);
  assert.equal(moved.hash,before.hash);
  a.fs.move(to,from);
  await a.sync();
  const restored=sv.s.read({path:from}).note;
  assert.equal(restored.id,before.id);
  assert.equal(restored.rev,moved.rev+1);
  assert.equal(restored.hash,before.hash);
});

test("首次同步：小篇笔记的正文随清单返回，不逐篇请求；大篇和附件照旧单独下载", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  for (let i = 0; i < 40; i++) a.put(`笔记/${i}.md`, `# 第 ${i} 篇\n\n正文 ${i}\n`);
  const big = "# 大篇\n\n" + "长".repeat(100 * 1024); // 约 300 KB，超过每篇 256 KB 的上限
  a.put("笔记/大篇.md", big);
  a.put("附件/图.png", new Uint8Array([9, 8, 7]));
  assert.equal((await a.sync()).error, undefined);
  const r = await b.sync();
  assert.equal(r.error, undefined);
  const gets = r.requests.filter((q) => q.kind === "json" && q.path.startsWith("/notes/file?"));
  assert.equal(gets.length, 1, "只有超过上限的那一篇单独请求");
  assert.equal(r.requests.filter((q) => q.kind === "download").length, 1, "附件仍然单独下载");
  assert.equal(b.text("笔记/7.md"), "# 第 7 篇\n\n正文 7\n");
  assert.equal(b.text("笔记/大篇.md"), big);
  assert.equal(b.paths().length, 42);
  assert.deepEqual(b.state.entries, a.state.entries, "两台设备记下的版本一样");
  // 正文不进同步状态
  assert.ok(!JSON.stringify(b.state).includes("正文 7"));
});

test("首次同步可以先不下载附件（filesLater）：笔记先到，下一轮再下载附件；期间服务器改了、删了、移动了附件都按最新的", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  a.put("笔记/一.md", "# 一\n\n![](../附件/图.png)\n");
  a.put("附件/图.png", new Uint8Array([1, 2, 3]));
  a.put("附件/删.png", new Uint8Array([4]));
  a.put("附件/改.png", new Uint8Array([5]));
  a.put("附件/移.png", new Uint8Array([6]));
  assert.equal((await a.sync()).error, undefined);

  const first = await b.sync(undefined, { filesLater: true });
  assert.equal(first.error, undefined);
  assert.equal(first.requests.filter((q) => q.kind === "download").length, 0, "第一轮一个附件都不下载");
  assert.deepEqual(b.paths(), ["笔记/一.md"]);
  assert.deepEqual(Object.keys(b.state.later ?? {}).length, 4);
  assert.ok(!Object.values(b.state.entries).some((e) => e.kind === "file"), "没下载的附件不记进 entries（上传时不会当成本机删了）");
  assert.equal(b.state.seq, sv.s.changes(0).seq, "清单已经确认到最新");

  // 期间别的设备删了、改了、移动了附件
  a.files.delete("附件/删.png");
  a.put("附件/改.png", new Uint8Array([7, 7]));
  a.fs.move("附件/移.png", "附件/新/移.png");
  assert.equal((await a.sync()).error, undefined);

  // 第一轮之后什么都不传；再带 filesLater 也不下载
  const idle = await b.sync(undefined, { filesLater: true });
  assert.equal(idle.requests.filter((q) => q.kind !== "json" || q.method !== "GET").length, 0);
  assert.equal(live(sv).length, 4, "服务器上的附件没有因为本机没有而被删除");

  const second = await b.sync();
  assert.equal(second.error, undefined);
  assert.deepEqual(b.paths(), ["笔记/一.md", "附件/图.png", "附件/改.png", "附件/新/移.png"]);
  assert.deepEqual([...b.files.get("附件/改.png")!], [7, 7], "下载的是改过的那一版");
  assert.equal(b.state.later, undefined);
  assert.deepEqual(b.state.entries, a.state.entries);
  const again = await b.sync();
  assert.deepEqual(again.requests.map((q) => q.kind === "json" ? q.method : q.kind), ["GET"]);
});

test("filesLater：下载前本机同路径出现了不同的文件，另存冲突副本，两份都在", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  a.put("附件/图.png", new Uint8Array([1]));
  assert.equal((await a.sync()).error, undefined);
  assert.equal((await b.sync(undefined, { filesLater: true })).error, undefined);
  b.put("附件/图.png", new Uint8Array([2]));
  const r = await b.sync();
  assert.equal(r.error, undefined);
  assert.equal(r.notices.filter((n) => n.kind === "conflict").length, 1);
  assert.deepEqual([...b.files.get("附件/图.png")!], [1]);
  assert.equal(b.paths().length, 2);
  await b.sync();
  assert.equal(live(sv).length, 2, "本机那份作为副本传上去");
});

test("先前没下载的附件按 laterBudget 分批下载：每轮一批，期间别处新写的笔记下一轮就到", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  for (let i = 0; i < 5; i++) a.put(`附件/${i}.bin`, new Uint8Array(10).fill(i));
  a.put("附件/大.bin", new Uint8Array(100).fill(9));
  assert.equal((await a.sync()).error, undefined);
  assert.equal((await b.sync(undefined, { filesLater: true })).error, undefined);
  assert.equal(Object.keys(b.state.later ?? {}).length, 6);

  const downloads = (r: { requests: SyncRequest[] }) => r.requests.filter((q) => q.kind === "download").length;
  const r1 = await b.sync(undefined, { laterBudget: 25 });
  assert.equal(r1.error, undefined);
  assert.ok(downloads(r1) >= 1 && downloads(r1) <= 2, "一轮只下一批：" + downloads(r1));
  const left1 = Object.keys(b.state.later ?? {}).length;
  assert.equal(left1, 6 - downloads(r1));

  // 下载期间别的设备写了一篇笔记：下一轮先拉到它
  a.put("笔记/新.md", "# 新\n");
  assert.equal((await a.sync()).error, undefined);
  const r2 = await b.sync(undefined, { laterBudget: 25 });
  assert.equal(b.text("笔记/新.md"), "# 新\n");
  assert.ok(downloads(r2) >= 1);

  // 超过预算的大文件单独成一批，不会卡住
  let rounds = 2;
  while (b.state.later && rounds < 20) { assert.equal((await b.sync(undefined, { laterBudget: 25 })).error, undefined); rounds++; }
  assert.equal(b.state.later, undefined);
  assert.equal(b.paths().length, 7);
  assert.deepEqual([...b.files.get("附件/大.bin")!], new Array(100).fill(9));
  assert.deepEqual(b.state.entries, a.state.entries);
});

test("清单正文每页合计不超过 2 MB，超出的逐篇请求", async () => {
  const sv = server(), b = device(sv, "电脑");
  const body = "# x\n\n" + "a".repeat(200 * 1024);
  for (let i = 0; i < 12; i++) await sv.s.saveMd({ path: `大/${i}.md`, content: body + i }, null);
  const page = sv.s.changes(0, 256, true);
  const inline = page.changes.filter((c) => typeof (c as { content?: string }).content === "string").length;
  assert.equal(inline, 10, "200 KB × 10 = 2 MB 之内");
  const r = await b.sync();
  assert.equal(r.error, undefined);
  assert.equal(r.requests.filter((q) => q.kind === "json" && q.path.startsWith("/notes/file?")).length, 2);
  assert.equal(b.text("大/11.md"), body + 11);
});

test("老服务器不带正文：退回逐篇下载，结果一样", async () => {
  const sv = server(), a = device(sv, "手机"), b = device(sv, "电脑");
  for (let i = 0; i < 5; i++) a.put(`${i}.md`, `第 ${i} 篇\n`);
  await a.sync();
  const http = sv.http;
  sv.http = (method, path, ...rest) => http(method, path.replace("&content=1", ""), ...rest);
  const r = await b.sync();
  sv.http = http;
  assert.equal(r.error, undefined);
  assert.equal(r.requests.filter((q) => q.kind === "json" && q.path.startsWith("/notes/file?")).length, 5);
  assert.equal(b.text("3.md"), "第 3 篇\n");
});


test("#574 旧方括号路径下载后仍可编辑同步，不能误判为本机删除", async () => {
  const sv=server(), a=device(sv,"电脑");
  const {note}=await sv.s.saveMd({path:"old.md",content:"原文",baseRev:0},null);
  const path="[旧目录]/报告.md";
  sv.sql.exec("UPDATE notes SET path=?,path_key=? WHERE id=?",path,path.toLowerCase(),note.id);
  assert.equal((await a.sync()).error,undefined);
  assert.equal(a.text(path),"原文");
  a.put(path,"本机编辑");
  assert.equal((await a.sync()).error,undefined);
  assert.equal(onServer(sv,path),"本机编辑");
  a.restoreMissing();
  assert.ok(a.state.entries[note.id]);
  // NFD 组合字符形式的旧方括号路径也不应被误判为本机删除
  const nfcPath = "[旧目录]/caf\u00e9.md";
  const {note: nfcNote} = await sv.s.saveMd({path:"cafe.md",content:"v1",baseRev:0},null);
  sv.sql.exec("UPDATE notes SET path=?,path_key=? WHERE id=?",nfcPath,nfcPath.toLowerCase(),nfcNote.id);
  assert.equal((await a.sync()).error,undefined);
  const nfdKey = "[旧目录]/cafe\u0301.md";
  const rawContent = a.files.get(nfcPath)!;
  a.files.delete(nfcPath);
  a.files.set(nfdKey, rawContent);
  assert.equal((await a.sync()).error,undefined);
  assert.equal(onServer(sv,nfcPath),"v1");
});
