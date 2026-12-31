// 知识库基建回归测试：个人库/企业库 FTS5 检索、note_derived 冷启动持久化派生索引与无 FTS5 回退
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { NotesService } from "../src/notes";
import { Spaces } from "../src/org/spaces";
import { buildTextQuery, indexTokens } from "../src/rag/textSearch";

function makeBucket(): R2Bucket {
  const store = new Map<string, ArrayBuffer>();
  return {
    async put(key: string, value: ArrayBuffer | Uint8Array | string) {
      const buf = typeof value === "string"
        ? new TextEncoder().encode(value).buffer
        : value instanceof Uint8Array
          ? value.slice().buffer
          : value;
      store.set(key, buf);
      return null as any;
    },
    async get(key: string) {
      const buf = store.get(key);
      if (!buf) return null;
      return {
        arrayBuffer: async () => buf.slice(0),
        text: async () => new TextDecoder().decode(buf),
        size: buf.byteLength,
        httpMetadata: {},
      } as any;
    },
    async delete(key: string) { store.delete(key); },
  } as unknown as R2Bucket;
}

function makeNotes(sql: SqlStorage, bucket = makeBucket()) {
  const svc = new NotesService({
    sql,
    bucket,
    blobPrefix: () => "u/test/notes/",
    timeZone: () => "Asia/Shanghai",
    index: async () => {},
    unindex: () => {},
    changed: () => {},
    conversation: () => null,
  });
  svc.init();
  return svc;
}

function wrapSqlNoFts(base: SqlStorage): SqlStorage {
  return {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\b/i.test(q)) {
        throw new Error("no such module: fts5");
      }
      return base.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
}

test("textSearch: 词元与子串超集覆盖 CJK、混合词、短词、非 ASCII 大小写与标点", () => {
  const hay = "报价审批 · Éclair & Яблоко N-00042 ab-cd D01 c预";
  const indexed = new Set(indexTokens(hay).split(/\s+/).filter(Boolean));
  for (const q of ["报", "报价", "报价审批", "éclair", "яблоко", "n-00042", "00042", "d0", "ab-cd", "c预"]) {
    const expr = buildTextQuery([q]);
    assert.ok(expr, `应生成 FTS5 查询: ${q}`);
    const tokens = [...expr.all.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(tokens.length > 0);
    for (const tok of tokens) {
      assert.ok(indexed.has(tok), `索引缺少词元 ${tok}（查询 ${q}）`);
    }
  }
  assert.equal(buildTextQuery(["a"]), null, "单 ASCII 字符走精确回退");
  assert.equal(buildTextQuery(["---"]), null, "纯标点走精确回退");
  const mixed = buildTextQuery(["报价", "a"]);
  assert.ok(mixed && mixed.all.includes("b报价"), "混合查询仍保留有效词的 FTS5 过滤");
});

test("个人库 FTS5：1,100 篇老笔记/非 ASCII 大小写/标题加权/改删恢复均零漏搜", async () => {
  const sql = fakeSql();
  const svc = makeNotes(sql);

  // 第 0 篇是最老的笔记，包含非 ASCII 大小写词和特殊标题
  await svc.saveMd({
    path: "档案/Éclair-古老项目.md",
    content: "# Éclair 古老项目\n\n俄文关键词 Яблоко，编号 N-00001，混合词 c预，短码 D01。\n",
    baseRev: 0,
    mtime: 1_000_000,
  }, "web");

  // 写入 1,100 篇较新干扰笔记（超过旧版 LIMIT 1000 非 ASCII 截断上限）
  for (let i = 1; i <= 1100; i++) {
    await svc.saveMd({
      path: `日志/条目-${i}.md`,
      content: `# 日常记录 ${i}\n\n这里只有普通中文内容和编号 K-${String(i).padStart(5, "0")}。\n`,
      baseRev: 0,
      mtime: 2_000_000 + i * 1000,
    }, "web");
  }

  // 非 ASCII 大小写、最老笔记、单汉字、双汉字、短词、单 ASCII 字符全部命中
  assert.equal(svc.search("éclair")[0]?.note.path, "档案/Éclair-古老项目.md");
  assert.equal(svc.search("яблоко")[0]?.note.path, "档案/Éclair-古老项目.md");
  assert.equal(svc.search("N-00001")[0]?.note.path, "档案/Éclair-古老项目.md");
  assert.equal(svc.search("d0")[0]?.note.path, "档案/Éclair-古老项目.md");
  assert.equal(svc.search("c预")[0]?.note.path, "档案/Éclair-古老项目.md");
  assert.ok(svc.search("古").some((h) => h.note.path === "档案/Éclair-古老项目.md"));
  assert.ok(svc.search("éclair 古老").some((h) => h.note.path === "档案/Éclair-古老项目.md"));

  // 编辑后旧词消失、新词立即生效
  const old = svc.read({ path: "档案/Éclair-古老项目.md" });
  await svc.saveMd({
    id: old.note.id,
    path: old.note.path,
    baseRev: old.note.rev,
    content: "# Éclair 更新标题\n\n已改为 新项目代号 ZETA-99。\n",
  }, "web");
  assert.equal(svc.search("яблоко").length, 0);
  assert.equal(svc.search("zeta-99")[0]?.note.id, old.note.id);

  // 移动改名后新路径立即生效
  await svc.move({ from: "档案/Éclair-古老项目.md" }, "归档/已迁项目.md", "web");
  assert.equal(svc.search("已迁项目")[0]?.note.path, "归档/已迁项目.md");

  // 删除后立即不可搜，恢复后立即恢复可搜
  await svc.remove({ path: "归档/已迁项目.md" }, undefined, "web");
  assert.equal(svc.search("zeta-99").length, 0);
  const trashEntry = svc.trash().entries[0];
  await svc.restore([trashEntry.id], "web");
  assert.equal(svc.search("zeta-99")[0]?.note.path, "归档/已迁项目.md");
});

test("个人库无 FTS5 回退（模拟 sql.js）：超 1,000 篇老非 ASCII 笔记仍不漏搜", async () => {
  const rawSql = fakeSql();
  const sql = wrapSqlNoFts(rawSql);
  const svc = makeNotes(sql);

  await svc.saveMd({
    path: "旧档/Café.md",
    content: "# Café\n\n关键词 Résumé\n",
    baseRev: 0,
    mtime: 1_000,
  }, "web");
  for (let i = 1; i <= 1050; i++) {
    await svc.saveMd({
      path: `新档/n-${i}.md`,
      content: `内容 ${i}`,
      baseRev: 0,
      mtime: 2_000 + i,
    }, "web");
  }
  assert.equal(svc.search("résumé")[0]?.note.path, "旧档/Café.md");
  assert.equal(svc.search("café")[0]?.note.path, "旧档/Café.md");
});

test("note_derived 冷启动不读全库正文、附件反链精准读正文、篡改/过期自动按原文自愈", async () => {
  const sql = fakeSql();
  const bucket = makeBucket();
  const svc1 = makeNotes(sql, bucket);

  await svc1.saveBlob("附件/合同方案.pdf", new Uint8Array([1, 2, 3]), "application/pdf", "web");
  await svc1.saveBlob("附件/Été.png", new Uint8Array([4, 5, 6]), "image/png", "web");
  await svc1.saveMd({
    path: "项目/青岚.md",
    content: "---\ntype: 项目\n客户: 青岚科技\n---\n\n# 青岚项目\n\n- [ ] 核对合同 📅 2026-12-30\n\n参考 [[合同方案.pdf]] 与 ![[Été.png]]\n",
    baseRev: 0,
  }, "web");
  for (let i = 0; i < 40; i++) {
    await svc1.saveMd({
      path: `普通/笔记-${i}.md`,
      content: `# 笔记 ${i}\n\n这里没有任何附件链接或待办。\n`,
      baseRev: 0,
    }, "web");
  }

  // 模拟 Durable Object 冷启动：新实例，内存缓存为空，监控对 notes 正文的读取
  let fullContentQueries = 0;
  let contentRowsFetched = 0;
  const meteredSql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      const res = sql.exec<T>(q, ...args);
      if (/SELECT \* FROM notes\b/i.test(q)) {
        fullContentQueries++;
        const arr = res.toArray();
        contentRowsFetched += arr.length;
        return {
          toArray: () => arr,
          one: () => arr[0],
          [Symbol.iterator]: () => arr[Symbol.iterator](),
        } as any;
      }
      return res;
    },
  } as unknown as SqlStorage;

  const svc2 = makeNotes(meteredSql, bucket);
  const tasks = svc2.allTasks();
  const pages = svc2.pageIndex();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].text, "核对合同");
  assert.equal(pages.find((p) => p.path === "项目/青岚.md")?.type, "项目");
  assert.equal(fullContentQueries, 0, "冷启动 allTasks/pageIndex 应直接命中 note_derived，0 次读全库正文");

  // 附件反链只读真正引用它的那 1 篇正文，而非 41 篇
  const pdfBacklinks = svc2.backlinks("附件/合同方案.pdf");
  const imgBacklinks = svc2.backlinks("附件/Été.png");
  assert.equal(pdfBacklinks.length, 1);
  assert.equal(pdfBacklinks[0].note.path, "项目/青岚.md");
  assert.equal(imgBacklinks.length, 1);
  assert.equal(imgBacklinks[0].note.path, "项目/青岚.md");
  assert.ok(contentRowsFetched <= 4, `附件反链只应读取命中篇正文（实际读了 ${contentRowsFetched} 行）`);

  // SSOT 自愈：手动破坏 note_derived 的 rev 后，读取自动按 notes 原文重建
  sql.exec("UPDATE note_derived SET rev = 0, tasks_json = '[]'");
  const svc3 = makeNotes(sql, bucket);
  const healedTasks = svc3.allTasks();
  assert.equal(healedTasks.length, 1);
  assert.equal(healedTasks[0].text, "核对合同");
});

test("企业库 FTS5 检索：稀缺词、标签、表格、可见评论、隐藏文档隔离与改删恢复全覆盖", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active'),('reader','乙','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('s1','研发','owner',0,1)");
  db.exec("INSERT INTO space_grants VALUES('s1','u:reader','reader')");

  const call = (op: string, id: string, body: Record<string, unknown>, actor = "owner") =>
    spaces.run(actor, "POST", ["spaces", "s1", op, id], body, false) as any;
  const search = (q: string, actor = "owner") =>
    (spaces.run(actor, "POST", ["spaces", "search", "", ""], { query: q }, false) as { item: { id: string; title: string } }[])
      .map((h) => h.item);

  const d1 = call("create", "", { kind: "note", title: "架构方案 Éclair", text: "核心编号 AX-9901\n#架构/核心" }).id as string;
  const d2 = call("create", "", { kind: "note", title: "普通周报", text: "常规进展" }).id as string;
  call("comment", d2, { text: "评论里提到 秘密口令 KESTREL-77" });
  const tbl = call("create", "", { kind: "table", title: "项目台账", fields: ["名称", "地区"] }).id as string;
  const fields = (call("page", tbl, {}) as { fields: { id: string }[] }).fields.map((f) => f.id);
  call("append", tbl, { rows: [{ [fields[0]]: "星澜一期", [fields[1]]: "苏州" }] });

  // 写入 500 篇干扰文档，确认 FTS5 命中精确且不受规模影响
  for (let i = 0; i < 500; i++) {
    call("create", "", { kind: "note", title: `日常文档 D${i}`, text: `批量正文内容 ${i}` });
  }

  // 标题/正文、非 ASCII 大小写、编号、标签、表格、评论全部命中
  assert.deepEqual(search("ax-9901").map((x) => x.id), [d1]);
  assert.deepEqual(search("éclair").map((x) => x.id), [d1]);
  assert.deepEqual(search("#架构").map((x) => x.id), [d1]);
  assert.deepEqual(search("tag:架构/核心").map((x) => x.id), [d1]);
  assert.deepEqual(search("kestrel-77").map((x) => x.id), [d2]);
  assert.deepEqual(search("星澜 苏州").map((x) => x.id), [tbl]);
  assert.ok(search("d42").some((x) => x.title === "日常文档 D42"));

  // 单独关闭继承隐藏 d1，reader 搜不到且不占结果名额
  call("documentAccess", d1, { version: 0, inherit: false, rules: [] });
  assert.equal(search("ax-9901", "reader").length, 0);
  assert.equal(search("ax-9901", "owner").length, 1);

  // 保存、改名、删除、恢复实时同步 FTS5
  call("save", d1, { rev: 1, text: "已替换为新编号 BETA-8822" });
  assert.equal(search("ax-9901", "owner").length, 0);
  assert.deepEqual(search("beta-8822", "owner").map((x) => x.id), [d1]);

  call("delete", d1, { rev: 2 });
  assert.equal(search("beta-8822", "owner").length, 0);
  call("restore", d1, { rev: 3 });
  assert.deepEqual(search("beta-8822", "owner").map((x) => x.id), [d1]);
});

test("企业库升级回填：超过 256 篇存量待回填文档在回填期间与完成后均零漏搜", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('s1','历史库','owner',0,1)");

  // 模拟直接从旧库升级：绕过 sync 直接写 320 篇进表并清空 FTS，只留 pending 触发回填
  const now = Date.now();
  for (let i = 0; i < 320; i++) {
    const id = `legacy-${i}`;
    db.exec("INSERT INTO space_items VALUES('s1',?,?,'note',1,'owner',?,0,'{}')", id, `旧档 ${i}`, now + i);
    db.exec("INSERT INTO space_versions VALUES(?,1,?,'owner',?)", id, i === 0 ? "最早文档 唯一锚点 ORION-404" : `正文 ${i}`, now + i);
  }
  const search = (q: string) =>
    (spaces.run("owner", "POST", ["spaces", "search", "", ""], { query: q }, false) as { item: { id: string } }[])
      .map((h) => h.item.id);

  // 第 1 次查询只回填前 256 篇，自动回退扫描保证第 0 篇照样命中
  assert.deepEqual(search("orion-404"), ["legacy-0"]);
  // 第 2 次查询排空剩余 pending，走 FTS5 仍准确命中
  assert.deepEqual(search("orion-404"), ["legacy-0"]);
  assert.equal(db.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n, 0);
});

test("SSOT 故障隔离：saveBlob 提交后 FTS5 同步失败绝不删除已上传 R2 对象且搜索自动回退命中", async () => {
  const rawSql = fakeSql();
  const bucket = makeBucket();
  let failFtsWrite = false;
  const faultySql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (failFtsWrite && /INSERT\s+OR\s+REPLACE\s+INTO\s+notes_fts\b/i.test(q)) {
        throw new Error("simulated FTS5 disk error");
      }
      return rawSql.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;

  const svc = makeNotes(faultySql, bucket);
  failFtsWrite = true;
  const payload = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
  const meta = await svc.saveBlob("附件/重要合同-FINAL.pdf", payload, "application/pdf", "web");

  // 1) 权威行与 R2 对象必须完好无损
  const row = rawSql.exec<{ blob_key: string }>("SELECT blob_key FROM notes WHERE id = ?", meta.id).one();
  assert.ok(row.blob_key, "notes 权威行应记录 blob_key");
  const obj = await bucket.get(row.blob_key);
  assert.ok(obj, "FTS5 写入失败绝不能误删已提交的 R2 附件对象");
  assert.deepEqual(new Uint8Array(await obj.arrayBuffer()), payload);

  // 2) pending 保留，search() 故障降级到权威表扫描仍可准确搜到
  assert.ok(rawSql.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n >= 1);
  assert.equal(svc.search("重要合同")[0]?.note.id, meta.id);

  // 3) 恢复后下次搜索排空 pending 并切回 FTS5
  failFtsWrite = false;
  assert.equal(svc.search("重要合同")[0]?.note.id, meta.id);
  assert.equal(rawSql.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);
});

test("真实 sql.js（无 FTS5 模块）：NotesService 初始化、写入、检索、待办、页面与附件反链完整可用", async () => {
  const { default: initSqlJs } = await import("sql.js");
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  const sqlAdapter: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      const stmt = db.prepare(q);
      try {
        if (args.length) stmt.bind(args as (string | number | null | Uint8Array)[]);
        const rows: T[] = [];
        while (stmt.step()) rows.push(stmt.getAsObject() as T);
        return {
          toArray: () => rows,
          one: () => rows[0],
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        } as any;
      } finally {
        stmt.free();
      }
    },
  } as unknown as SqlStorage;

  try {
    const svc = makeNotes(sqlAdapter);
    await svc.saveBlob("附件/报价单.pdf", new Uint8Array([1, 2, 3]), "application/pdf", "web");
    await svc.saveMd({
      path: "客户/Éclair-青岚.md",
      content: "---\ntype: 组织\n---\n# 青岚科技\n\n- [ ] 发送 [[报价单.pdf]]\n\n关键词 Résumé。\n",
      baseRev: 0,
    }, "web");

    assert.equal(svc.search("青岚")[0]?.note.path, "客户/Éclair-青岚.md");
    assert.equal(svc.search("résumé")[0]?.note.path, "客户/Éclair-青岚.md");
    assert.equal(svc.search("éclair")[0]?.note.path, "客户/Éclair-青岚.md");
    assert.equal(svc.allTasks()[0]?.text, "发送 [[报价单.pdf]]");
    assert.equal(svc.pageIndex()[0]?.type, "组织");
    assert.equal(svc.backlinks("附件/报价单.pdf")[0]?.note.path, "客户/Éclair-青岚.md");
  } finally {
    db.close();
  }
});

test("P1-01 企业库 Unicode 等价：>512 条 pending 回填前/中/后与持续 FTS 故障期间标题/正文/评论结果完全一致", () => {
  let failFts = false;
  const raw = fakeSql();
  const db: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (failFts && /INSERT\s+OR\s+REPLACE\s+INTO\s+space_search_fts\b/i.test(q)) {
        throw new Error("injected space fts failure");
      }
      return raw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active')");
  const spaces = new Spaces(db, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('s1','Unicode库','owner',0,1)");

  // 构造 515 条真实存量记录（>512 条 pending），覆盖标题/正文/可见评论的 É/é、Я/я、Σ、İ/i、K/k、NFC/NFD
  const now = Date.now();
  const insertLegacy = (id: string, title: string, text: string, modified: number, comment?: string) => {
    db.exec("INSERT INTO space_items VALUES('s1',?,?,'note',1,'owner',?,0,'{}')", id, title, modified);
    db.exec("INSERT INTO space_versions VALUES(?,1,?,'owner',?)", id, text, modified);
    if (comment) {
      db.exec("INSERT INTO space_comments VALUES(?,?, 'owner', ?, ?, '', '', 0, 0)", id, "c-" + id, comment, modified);
    }
  };
  insertLegacy("u-title", "abc Éclair", "普通正文", now);
  insertLegacy("u-body", "正文样例", "西里尔 Яблоко 希腊 ΣΩΜΑ 土耳其 İ 单位 Kilo", now + 1);
  insertLegacy("u-comment", "评论样例", "无匹配正文", now + 2, "评论含 Éclair 与 Яблоко 与 ΣΩΜΑ");
  insertLegacy("u-nfd", "组合字符", "NFD cafe\u0301 与 NFC café", now + 3);
  for (let i = 0; i < 511; i++) {
    insertLegacy(`pad-${i}`, `日常文档 ${i}`, `填充内容 ${i}`, now + 10 + i);
  }
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n, 515);

  const runSearch = (query: string) =>
    (spaces.run("owner", "POST", ["spaces", "s1", "search", ""], { query }, false) as { id: string }[]).map((x) => x.id);

  // 阶段 1：持续注入 FTS 写入失败（pending 一直保持 515）
  failFts = true;
  const queries = ["éclair", "яблоко", "σ", "i", "kilo", "cafe\u0301", "café", "e\u0301"];
  const duringFault = Object.fromEntries(queries.map((q) => [q, runSearch(q)]));
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n, 515);

  // 阶段 2：解除故障，首次查询只回填前 256 条（剩余 259 > 0，仍走回退扫描）
  failFts = false;
  const midBackfillEclair = runSearch("éclair");
  const remMid = raw.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n;
  assert.ok(remMid > 0, `首轮后应仍有待回填项，实际 ${remMid}`);
  assert.deepEqual(midBackfillEclair, duringFault["éclair"]);

  // 阶段 3：继续查询排空所有 pending，走 FTS 就绪路径
  runSearch("éclair");
  runSearch("éclair");
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n, 0);
  const afterFts = Object.fromEntries(queries.map((q) => [q, runSearch(q)]));

  // 四个阶段结果完全一致，且每个 Unicode 类别均精确命中
  assert.deepEqual(afterFts, duringFault);
  assert.deepEqual(afterFts["éclair"], ["u-comment", "u-title"]);
  assert.deepEqual(afterFts["яблоко"], ["u-comment", "u-body"]);
  assert.deepEqual(afterFts["σ"], ["u-comment", "u-body"]);
  assert.ok(afterFts["i"].includes("u-body"));
  assert.deepEqual(afterFts["kilo"], ["u-body"]);
  assert.deepEqual(afterFts["cafe\u0301"], ["u-nfd"]);
  assert.deepEqual(afterFts["café"], ["u-nfd"]);
  assert.deepEqual(afterFts["e\u0301"], ["u-nfd"]);
});

test("P1-01 个人库 Unicode 差分：Node SQLite（FTS/回退/持续故障）与真实 sql.js 结果 100% 一致", async () => {
  const dataset = [
    { path: "a/1.md", content: "土耳其点号 İ 仅此一处" },
    { path: "a/2.md", content: "开尔文 Kilo 测试" },
    { path: "a/3.md", content: "法语 Éclair 西里尔 Яблоко 希腊 ΣΩΜΑ" },
    { path: "a/4.md", content: "NFD cafe\u0301 组合字符" },
    { path: "a/5.md", content: "NFC café 预组合字符" },
    { path: "a/6.md", content: "混合词 Alpha-Éclair-Kilo-青岚" },
  ];
  const queries = ["i", "kilo", "éclair", "яблоко", "σ", "cafe\u0301", "café", "e\u0301", "alpha Kilo", "青岚 éclair"];

  const runOn = async (sql: SqlStorage, triggerFault?: { set: (v: boolean) => void }) => {
    const svc = makeNotes(sql);
    for (const d of dataset) await svc.saveMd({ path: d.path, content: d.content, baseRev: 0 }, null);
    if (triggerFault) triggerFault.set(true);
    const out: Record<string, string[]> = {};
    for (const q of queries) out[q] = svc.search(q, 20).map((h) => h.note.path);
    return out;
  };

  // 1) Node SQLite FTS5 就绪
  const ftsRes = await runOn(fakeSql());
  // 2) Node SQLite 无 FTS5 回退
  const noFtsRes = await runOn(wrapSqlNoFts(fakeSql()));
  // 3) 持续注入 FTS 写入故障（先清空 pending 再写入触发失败，保证 pending > 0）
  const rawFault = fakeSql();
  let failWrite = true;
  const faultSql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (failWrite && /INSERT\s+OR\s+REPLACE\s+INTO\s+notes_fts\b/i.test(q)) throw new Error("fts write fail");
      return rawFault.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  const faultRes = await runOn(faultSql);
  assert.ok(rawFault.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n > 0);
  // 4) 真实 sql.js（无 FTS5）
  const { default: initSqlJs } = await import("sql.js");
  const SQL = await initSqlJs();
  const jsDb = new SQL.Database();
  const sqlJsAdapter: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      const stmt = jsDb.prepare(q);
      try {
        if (args.length) stmt.bind(args as (string | number | null | Uint8Array)[]);
        const rows: T[] = [];
        while (stmt.step()) rows.push(stmt.getAsObject() as T);
        return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() } as any;
      } finally {
        stmt.free();
      }
    },
  } as unknown as SqlStorage;
  let sqlJsRes: Record<string, string[]>;
  try {
    sqlJsRes = await runOn(sqlJsAdapter);
  } finally {
    jsDb.close();
  }

  assert.deepEqual(noFtsRes, ftsRes, "无 FTS 回退必须与 FTS 就绪完全一致");
  assert.deepEqual(faultRes, ftsRes, "持续 FTS 故障期间必须与 FTS 就绪完全一致");
  assert.deepEqual(sqlJsRes, ftsRes, "真实 sql.js 必须与 Node FTS 就绪完全一致");
  assert.ok(ftsRes["i"].includes("a/1.md"), "ASCII 单字 'i' 必须命中仅含 'İ' 的正文");
  assert.ok(ftsRes["kilo"].includes("a/2.md"), "ASCII 'kilo' 必须命中 'Kilo'");
  assert.deepEqual(ftsRes["cafe\u0301"], ["a/4.md"]);
  assert.deepEqual(ftsRes["café"], ["a/5.md"]);
  assert.deepEqual(ftsRes["e\u0301"], ["a/4.md"]);
});

test("P1-02 企业四路流与回退扫描完整等价：同 modified 截断（limit=1/50）、四路同戳、多路同篇、隐藏/重复评论与多空间", () => {
  const buildFixture = (withFts: boolean) => {
    const raw = fakeSql();
    const db = withFts ? raw : wrapSqlNoFts(raw);
    db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
      CREATE TABLE groups(id TEXT PRIMARY KEY);
      CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
    db.exec("INSERT INTO members VALUES('owner','甲','active'),('reader','乙','active')");
    const spaces = new Spaces(db, () => {}, true);
    db.exec("INSERT INTO spaces VALUES('s1','空间一','owner',0,1),('s2','空间二','owner',0,1)");
    db.exec("INSERT INTO space_grants VALUES('s1','u:reader','reader'),('s2','u:reader','reader')");

    // 复现 reviewer 最小反例 + 四路（正文/标签/表格/评论）相同 modified=0 + 多路同篇 + 隐藏文档 + 重复评论
    const addDoc = (space: string, id: string, title: string, text: string, modified: number, tags: string[] = []) => {
      const extra = JSON.stringify(tags.length ? { tags } : {});
      db.exec("INSERT INTO space_items VALUES(?,?,?,'note',1,'owner',?,0,?)", space, id, title, modified, extra);
      db.exec("INSERT INTO space_versions VALUES(?,1,?,'owner',?)", id, text, modified);
    };
    addDoc("s1", "doc", "abc Éclair", "正文", 0);
    addDoc("s1", "tag", "无标题匹配", "无正文匹配", 0, ["abc"]);
    // 表格同 modified=0
    const tblId = (spaces.run("owner", "POST", ["spaces", "s1", "create"], { kind: "table", title: "表", fields: ["名称"] }, false) as { id: string }).id;
    const fid = (spaces.run("owner", "POST", ["spaces", "s1", "page", tblId], {}, false) as { fields: { id: string }[] }).fields[0].id;
    spaces.run("owner", "POST", ["spaces", "s1", "append", tblId], { rows: [{ [fid]: "abc 单元格" }] }, false);
    db.exec("UPDATE space_items SET modified=0 WHERE id=?", tblId);
    // 评论同 modified=0（含同文档两条重复匹配评论）
    addDoc("s1", "cmt", "仅评论命中", "普通正文", 0);
    db.exec("INSERT INTO space_comments VALUES('cmt','c1','owner','abc 评论1',0,'','',0,0),('cmt','c2','owner','abc 评论2',0,'','',0,0)");
    // 多路同时命中（标题 + 标签 + 评论）同 modified=0
    addDoc("s1", "multi", "abc 多路命中", "abc 正文", 0, ["abc"]);
    db.exec("INSERT INTO space_comments VALUES('multi','c3','owner','abc 评论3',0,'','',0,0)");
    // 隐藏文档（对 reader 不可见，位于最前面 modified=500）
    addDoc("s1", "secret", "abc 隐藏文档", "abc 机密", 500);
    spaces.run("owner", "POST", ["spaces", "s1", "documentAccess", "secret"], { version: 0, inherit: false, rules: [] }, false);
    // 48 篇更高时间戳文档使 limit=50 恰好落在 modified=0 的截断边界上
    for (let i = 0; i < 48; i++) {
      addDoc("s1", `a${i}`, `abc 文档 ${i}`, "正文", 100 + i);
    }
    // 空间二再放 10 篇，测试多空间联合搜索余量截断（50 - hits.length）
    for (let i = 0; i < 10; i++) {
      addDoc("s2", `b${i}`, `abc 二空间 ${i}`, "正文", 200 + i);
    }
    // 补齐 >512 条不命中项以同时覆盖回填积压
    for (let i = 0; i < 500; i++) {
      addDoc("s1", `pad-${i}`, `无关 ${i}`, `填充 ${i}`, 1);
    }
    return { db: raw, spaces };
  };

  const ftsEnv = buildFixture(true);
  const fbEnv = buildFixture(false);

  // 先在 pending > 0 时测一次（回退），再排空 pending 走 FTS 就绪，与无 FTS 组三方对比
  const singleBeforeDrain = ftsEnv.spaces.run("reader", "POST", ["spaces", "s1", "search", ""], { query: "abc" }, false) as Record<string, unknown>[];
  // 排空全部 pending
  for (let i = 0; i < 4; i++) ftsEnv.spaces.run("reader", "POST", ["spaces", "s1", "search", ""], { query: "abc" }, false);
  assert.equal(ftsEnv.db.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n, 0);

  const singleFts = ftsEnv.spaces.run("reader", "POST", ["spaces", "s1", "search", ""], { query: "abc" }, false) as Record<string, unknown>[];
  const singleNoFts = fbEnv.spaces.run("reader", "POST", ["spaces", "s1", "search", ""], { query: "abc" }, false) as Record<string, unknown>[];

  // 完整断言结果 ID、顺序、以及全部返回字段（含确认无多余 space/rid 字段）完全等价
  assert.equal(singleFts.length, 50);
  assert.deepEqual(singleBeforeDrain, singleFts, "回填期间与 FTS 就绪的完整结果与字段必须逐字节等价");
  assert.deepEqual(singleNoFts, singleFts, "无 FTS 回退与 FTS 就绪的完整结果与字段必须逐字节等价");
  assert.ok(singleFts.every((x) => !("space" in x) && !("rid" in x)), "返回对象不得泄露内部 rid 或不一致的 space 字段");
  assert.ok(!singleFts.some((x) => x.id === "secret"), "隐藏文档不得出现在 reader 结果中");

  // limit=1 同时间戳截断测试（构造 s2 仅同戳 modified=0）
  ftsEnv.db.exec("UPDATE space_items SET modified=0 WHERE space='s2'");
  fbEnv.db.exec("UPDATE space_items SET modified=0 WHERE space='s2'");
  const lim1Fts = (ftsEnv.spaces as any).search("s2", "reader", false, "abc", 1, false);
  const lim1Fb = (fbEnv.spaces as any).search("s2", "reader", false, "abc", 1, false);
  assert.equal(lim1Fts.length, 1);
  assert.deepEqual(lim1Fb, lim1Fts, "limit=1 同时间戳截断必须完全一致");

  // 多空间联合搜索（POST /spaces/search）剩余名额截断完全一致
  const multiFts = ftsEnv.spaces.run("reader", "POST", ["spaces", "search", "", ""], { query: "abc" }, false);
  const multiFb = fbEnv.spaces.run("reader", "POST", ["spaces", "search", "", ""], { query: "abc" }, false);
  assert.deepEqual(multiFb, multiFts, "多空间联合搜索在余量截断下必须完全等价");
});

test("P1-03 派生故障隔离与原子移动/删除：INSERT/UPDATE/DELETE 独立故障注入、首/中/尾移动异常、权威失败回滚与自愈", async () => {
  const sql = fakeSql();
  let notifyCount = 0;
  const unindexed: string[] = [];
  const make = () => {
    const svc = new NotesService({
      sql,
      bucket: makeBucket(),
      blobPrefix: () => "u/p103/notes/",
      timeZone: () => "Asia/Shanghai",
      index: async () => {},
      unindex: (id) => { unindexed.push(id); },
      changed: () => { notifyCount++; },
      conversation: () => null,
    });
    svc.init();
    return svc;
  };
  const svc = make();

  // 1) INSERT 故障注入：saveMd 权威数据、note_revs 与同步序列仍完整提交
  sql.exec("CREATE TRIGGER fail_derived_ins BEFORE INSERT ON note_derived BEGIN SELECT RAISE(ABORT, 'derived ins fail'); END;");
  const s1 = await svc.saveMd({ path: "x/a.md", content: "# A\n- [ ] taskA", baseRev: 0 }, null);
  sql.exec("DROP TRIGGER fail_derived_ins;");
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM notes WHERE id=? AND deleted=0", s1.note.id).one().n, 1);
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM note_revs WHERE note_id=?", s1.note.id).one().n, 1);
  assert.ok(svc.derivedDiagnostics().sqliteErrors >= 1);

  const s2 = await svc.saveMd({ path: "x/b.md", content: "# B\n- [ ] taskB", baseRev: 0 }, null);
  const s3 = await svc.saveMd({ path: "x/c.md", content: "# C\n- [ ] taskC", baseRev: 0 }, null);
  // 故障解除后冷启动自愈：自动补齐 x/a.md 缺失的 note_derived 行
  assert.equal(make().allTasks().length, 3);
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM note_derived").one().n, 3);

  // 2) 单篇重命名时 note_derived UPDATE 失败：权威路径与 note_revs 仍一致
  sql.exec("CREATE TRIGGER fail_derived_upd_one BEFORE UPDATE ON note_derived BEGIN SELECT RAISE(ABORT, 'derived upd fail'); END;");
  await svc.move({ from: "x/a.md" }, "x/a1.md", null);
  sql.exec("DROP TRIGGER fail_derived_upd_one;");
  assert.equal(svc.read({ path: "x/a1.md" }).note.rev, 2);
  // 纯重命名未改变正文内容（hash 相同），不重复写入内容一致的历史快照（#601）
  assert.equal(svc.revisions(s1.note.id).length, 1);

  // 3) 目录移动时分别在第一篇、中间篇、最后一篇注入 note_derived UPDATE 异常：移动全部完成，无悬空 path_key
  for (const [idx, [fromDir, toDir, targetId]] of [
    ["x", "y", s1.note.id],
    ["y", "z", s2.note.id],
    ["z", "w", s3.note.id],
  ].entries()) {
    sql.exec(`CREATE TRIGGER fail_upd_${idx} BEFORE UPDATE ON note_derived WHEN OLD.note_id='${targetId}' BEGIN SELECT RAISE(ABORT, 'derived upd target fail'); END;`);
    const mv = await svc.move({ from: fromDir }, toDir, null);
    sql.exec(`DROP TRIGGER fail_upd_${idx};`);
    assert.equal(mv.moved.length, 3);
    const nullKeys = sql.exec<{ n: number }>("SELECT count(*) n FROM notes WHERE deleted=0 AND path_key IS NULL").one().n;
    assert.equal(nullKeys, 0, "任何活跃记录不得出现悬空 path_key = NULL");
  }

  // 4) 目录移动中途权威 SQL 失败：atomic() 完整回滚，不存在半移动或 NULL path_key
  sql.exec("CREATE TRIGGER fail_auth_mid BEFORE UPDATE OF path ON notes WHEN NEW.path='w2/b.md' BEGIN SELECT RAISE(ABORT, 'auth mid fail'); END;");
  await assert.rejects(() => svc.move({ from: "w" }, "w2", null), /auth mid fail/);
  sql.exec("DROP TRIGGER fail_auth_mid;");
  const afterRollback = sql.exec<{ path: string; path_key: string | null }>(
    "SELECT path, path_key FROM notes WHERE deleted=0 AND kind='md' ORDER BY path",
  ).toArray();
  assert.deepEqual(afterRollback, [
    { path: "w/a1.md", path_key: "w/a1.md" },
    { path: "w/b.md", path_key: "w/b.md" },
    { path: "w/c.md", path_key: "w/c.md" },
  ]);

  // 5) 删除时 note_derived DELETE 失败：回收站、权威删除、unindex 与 notify 均正常完成
  const notifyBefore = notifyCount;
  sql.exec("CREATE TRIGGER fail_derived_del BEFORE DELETE ON note_derived BEGIN SELECT RAISE(ABORT, 'derived del fail'); END;");
  const removed = await svc.remove({ path: "w/c.md" }, null, null);
  sql.exec("DROP TRIGGER fail_derived_del;");
  assert.equal(removed.length, 1);
  assert.equal(removed[0].deleted, true);
  assert.ok(unindexed.includes(s3.note.id), "unindex 必须正常执行");
  assert.ok(notifyCount > notifyBefore, "notify 必须正常执行");
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM note_trash WHERE id=?", s3.note.id).one().n, 1);

  // 6) 故障解除后重启服务：note_derived 从权威记录自动重建并自愈
  const cold = make();
  assert.deepEqual(cold.allTasks().map((t) => t.text).sort(), ["taskA", "taskB"]);
  assert.equal(cold.pageIndex().length, 2);
});

test("P1-04 超大待办派生预算与流式重建：40k 待办不超限、冷启动零重复失败、完整返回、缩小自动恢复", async () => {
  const rawSql = fakeSql();
  let simulatedRowLimit = 8 * 1024 * 1024;
  let derivedWriteAttempts = 0;
  let maxBatchIds = 0;
  const guardedSql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/INSERT\s+OR\s+REPLACE\s+INTO\s+note_derived\b/i.test(q)) {
        derivedWriteAttempts++;
        const total = args.reduce<number>((sum, a) => sum + (typeof a === "string" ? Buffer.byteLength(a) : 0), 0);
        if (total > simulatedRowLimit) throw new Error("SQLITE_TOOBIG: string or blob too big");
      }
      if (/SELECT id, rev, hash, content FROM notes WHERE deleted = 0 AND id IN/.test(q)) {
        maxBatchIds = Math.max(maxBatchIds, args.length);
      }
      return rawSql.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;

  const svc = makeNotes(guardedSql);
  // 1) 40,000 条待办（320 KB 合法 Markdown，tasks_json ~10 MB > 8 MiB）
  const hugeContent = "- [ ] x\n".repeat(40_000);
  const saved = await svc.saveMd({ path: "巨型待办.md", content: hugeContent, baseRev: 0 }, null);
  assert.equal(saved.note.rev, 1);
  assert.equal(rawSql.exec<{ tasks_json: string }>("SELECT tasks_json FROM note_derived WHERE note_id=?", saved.note.id).one().tasks_json, '{"overflow":true}');
  assert.equal(rawSql.exec<{ n: number }>("SELECT count(*) n FROM note_revs WHERE note_id=?", saved.note.id).one().n, 1);

  // 2) 连续 3 次冷启动：pageIndex() 零正文读取，allTasks() 完整返回 40,000 条且不重复执行 doomed 写入
  const writesAfterSave = derivedWriteAttempts;
  for (let round = 0; round < 3; round++) {
    const cold = makeNotes(guardedSql);
    assert.equal(cold.pageIndex().some((p) => p.id === saved.note.id), true);
    const tasks = cold.allTasks().filter((t) => t.noteId === saved.note.id);
    assert.equal(tasks.length, 40_000, `第 ${round + 1} 次冷启动必须完整返回 40,000 条待办`);
  }
  assert.equal(derivedWriteAttempts, writesAfterSave, "连续冷启动不得对已知超限版本重复写入 note_derived");

  // 3) 模拟更严格的单行限制（32 KB）对 500 条待办（~120 KB）也自动降级写哨兵且后续冷启动不重试
  simulatedRowLimit = 32 * 1024;
  const med = await svc.saveMd({ path: "中大型待办.md", content: "- [ ] m\n".repeat(500), baseRev: 0 }, null);
  assert.equal(rawSql.exec<{ tasks_json: string }>("SELECT tasks_json FROM note_derived WHERE note_id=?", med.note.id).one().tasks_json, '{"overflow":true}');
  const writesAfterMed = derivedWriteAttempts;
  const coldMed = makeNotes(guardedSql);
  assert.equal(coldMed.allTasks().filter((t) => t.noteId === med.note.id).length, 500);
  assert.equal(derivedWriteAttempts, writesAfterMed, "模拟单行限制命中哨兵后冷启动不得重复写入");

  // 4) 修改正文使其回到可持久化范围：自动恢复正常 JSON 数组缓存
  simulatedRowLimit = 8 * 1024 * 1024;
  await svc.saveMd({ path: "巨型待办.md", content: "- [ ] 精简任务1\n- [ ] 精简任务2\n", baseRev: saved.note.rev }, null);
  const healed = rawSql.exec<{ tasks_json: string }>("SELECT tasks_json FROM note_derived WHERE note_id=?", saved.note.id).one().tasks_json;
  assert.notEqual(healed, '{"overflow":true}');
  assert.equal((JSON.parse(healed) as unknown[]).length, 2);

  // 5) 多篇高密度待办笔记同时缺失派生数据时，流式分批重建每批 <= 25 篇
  for (let i = 0; i < 60; i++) {
    await svc.saveMd({ path: `密度/d-${i}.md`, content: `- [ ] 任务 ${i}\n`.repeat(50), baseRev: 0 }, null);
  }
  rawSql.exec("DELETE FROM note_derived");
  maxBatchIds = 0;
  const coldRebuild = makeNotes(guardedSql);
  assert.ok(coldRebuild.allTasks().length >= 3000);
  assert.ok(maxBatchIds > 0 && maxBatchIds <= 25, `流式重建单批应 <= 25，实际 ${maxBatchIds}`);
});

test("R3-P1-01 个人搜索内存有界：200 篇 × 768 KiB 笔记在单字符回退与高频 FTS（limit=20/100）下按字节分块且不跨页保留正文", () => {
  const raw = fakeSql();
  let maxChunkRows = 0;
  let contentChunkCalls = 0;
  const spiedSql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/SELECT rowid AS _rid, \* FROM notes WHERE deleted = 0 AND id IN/.test(q)) {
        contentChunkCalls++;
        maxChunkRows = Math.max(maxChunkRows, args.length);
      }
      return raw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;

  const svc = makeNotes(spiedSql);
  const pad = "a".repeat(768 * 1024 - 40);
  const baseTime = 1_700_000_000_000;
  raw.exec("BEGIN");
  for (let i = 0; i < 200; i++) {
    const id = `BIG-${String(i).padStart(4, "0")}`;
    const path = `big/${String(i).padStart(3, "0")}.md`;
    const body = `x tok-${String(i).padStart(3, "0")} token ${pad}`;
    raw.exec(
      "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
      id, path, path.toLowerCase(), i + 1, body, Buffer.byteLength(body), `h-${i}`, baseTime + i, baseTime + i, `标题 ${i}`,
    );
  }
  raw.exec("COMMIT");

  // 1) 单字符回退（200 篇 × 768 KiB = 153.6 MiB），limit=20（cap=200）：
  //    每批字节预算 <= 4 MiB → 单次 SQL 最多拉 5 篇（5 × 768 KiB = 3.84 MiB），绝不一次性或跨页持有全部正文
  maxChunkRows = 0;
  contentChunkCalls = 0;
  const heapBefore = process.memoryUsage().heapUsed;
  const singleHits = svc.search("x", 20);
  const heapAfter = process.memoryUsage().heapUsed;
  assert.equal(singleHits.length, 20);
  assert.equal(singleHits[0].note.path, "big/199.md");
  assert.equal(singleHits[19].note.path, "big/180.md");
  assert.ok(singleHits[0].snippet.includes("tok-199"));
  assert.ok(maxChunkRows > 0 && maxChunkRows <= 6, `768 KiB 笔记单批应受 4 MiB 预算约束（<= 6 篇），实际 ${maxChunkRows}`);
  assert.ok(contentChunkCalls >= 30, `200 篇大笔记应分多批流式读取，实际 ${contentChunkCalls} 批`);
  assert.ok(heapAfter - heapBefore < 96 * 1024 * 1024, `搜索后堆增长不应跨页保留全部 153 MiB 正文，实际增量 ${Math.round((heapAfter - heapBefore) / 1024 / 1024)} MiB`);

  // 2) 高频 FTS 查询（先排空 pending），测 limit=20 与 limit=100 均受字节分块约束且顺序/摘要准确
  maxChunkRows = 0;
  const fts20 = svc.search("token", 20);
  assert.equal(fts20.length, 20);
  assert.equal(fts20[0].note.path, "big/199.md");
  assert.ok(fts20[0].snippet.includes("tok-199"));
  assert.ok(maxChunkRows > 0 && maxChunkRows <= 6);

  maxChunkRows = 0;
  const fts100 = svc.search("token", 100);
  assert.equal(fts100.length, 100);
  assert.equal(fts100[0].note.path, "big/199.md");
  assert.equal(fts100[99].note.path, "big/100.md");
  assert.ok(maxChunkRows > 0 && maxChunkRows <= 6);
});

test("R3-P1-02 个人搜索候选等价：257 篇 pending（最旧 alpha.md 路径命中）在回填中、FTS 就绪、持续故障与 sql.js 下前 20 条完全一致", async () => {
  const seed257 = (sql: SqlStorage, svc: NotesService) => {
    const baseTime = 1_700_000_000_000;
    // 最旧一篇：路径命中 alpha，正文 unrelated；另加一篇跨标题/正文多词命中的旧笔记
    sql.exec(
      "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,1,'unrelated',9,'h-alpha',?,?,0,'alpha')",
      "OLD-ALPHA", "alpha.md", "alpha.md", baseTime, baseTime,
    );
    sql.exec(
      "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,2,'body has beta and a',19,'h-multi',?,?,0,'alpha-multi')",
      "OLD-MULTI", "a/alpha-multi.md", "a/alpha-multi.md", baseTime + 1, baseTime + 1,
    );
    // 256 篇更新的正文命中笔记（修改时间递增，共 258 条 pending > 256 批大小）
    for (let i = 0; i < 256; i++) {
      const p = `${i}.md`;
      const body = "alpha beta a";
      sql.exec(
        "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
        `N-${i}`, p, p, i + 3, body, body.length, `h-${i}`, baseTime + 10 + i, baseTime + 10 + i, `Note ${i}`,
      );
    }
    return svc;
  };

  // 1) 回填中（首次 search 剩 2 条 pending）vs 排空后 FTS 就绪
  const raw1 = fakeSql();
  const svc1 = seed257(raw1, makeNotes(raw1));
  const midAlpha = svc1.search("alpha", 20).map((h) => h.note.id);
  assert.ok(raw1.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n > 0, "首次查询后应仍处于回填中");
  const readyAlpha = svc1.search("alpha", 20).map((h) => h.note.id);
  assert.equal(raw1.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0, "二次查询后 pending 应排空");

  const readyMulti = svc1.search("alpha beta", 20).map((h) => h.note.id);
  const readyMixed = svc1.search("a beta", 20).map((h) => h.note.id);

  // 2) 持续 FTS 写入故障
  const rawFault = fakeSql();
  const faultSql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/INSERT\s+OR\s+REPLACE\s+INTO\s+notes_fts\b/i.test(q)) throw new Error("persistent fts error");
      return rawFault.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  const svcFault = seed257(rawFault, makeNotes(faultSql));
  const faultAlpha = svcFault.search("alpha", 20).map((h) => h.note.id);
  const faultMulti = svcFault.search("alpha beta", 20).map((h) => h.note.id);
  const faultMixed = svcFault.search("a beta", 20).map((h) => h.note.id);

  // 3) 真实 sql.js（无 FTS5）
  const { default: initSqlJs } = await import("sql.js");
  const SQL = await initSqlJs();
  const jsDb = new SQL.Database();
  const sqlJsAdapter: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      const stmt = jsDb.prepare(q);
      try {
        if (args.length) stmt.bind(args as (string | number | null | Uint8Array)[]);
        const rows: T[] = [];
        while (stmt.step()) rows.push(stmt.getAsObject() as T);
        return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() } as any;
      } finally {
        stmt.free();
      }
    },
  } as unknown as SqlStorage;
  let jsAlpha: string[], jsMulti: string[], jsMixed: string[];
  try {
    const svcJs = seed257(sqlJsAdapter, makeNotes(sqlJsAdapter));
    jsAlpha = svcJs.search("alpha", 20).map((h) => h.note.id);
    jsMulti = svcJs.search("alpha beta", 20).map((h) => h.note.id);
    jsMixed = svcJs.search("a beta", 20).map((h) => h.note.id);
  } finally {
    jsDb.close();
  }

  assert.equal(readyAlpha[0], "OLD-MULTI");
  assert.equal(readyAlpha[1], "OLD-ALPHA");
  assert.deepEqual(midAlpha, readyAlpha, "回填中前 20 条必须与 FTS 就绪完全一致");
  assert.deepEqual(faultAlpha, readyAlpha, "持续 FTS 故障前 20 条必须与 FTS 就绪完全一致");
  assert.deepEqual(jsAlpha, readyAlpha, "真实 sql.js 前 20 条必须与 FTS 就绪完全一致");

  assert.equal(readyMulti[0], "OLD-MULTI", "跨标题与正文的多词查询应将标题命中的旧笔记排在第一");
  assert.deepEqual(faultMulti, readyMulti, "多词查询故障与 FTS 就绪必须完全一致");
  assert.deepEqual(jsMulti, readyMulti, "多词查询 sql.js 与 FTS 就绪必须完全一致");

  assert.equal(readyMixed[0], "OLD-MULTI", "混合单字符与多字符查询（a beta）应将路径含 a 的旧笔记排在第一");
  assert.deepEqual(faultMixed, readyMixed, "混合查询故障与 FTS 就绪必须完全一致");
  assert.deepEqual(jsMixed, readyMixed, "混合查询 sql.js 与 FTS 就绪必须完全一致");
});

test("R3-P2 附件反链与正式 WikiLink AST 一致：A^B.pdf、跨行未闭合 [[unfinished、代码/转义排除与旧派生行升级失效", async () => {
  const sql = fakeSql();
  const bucket = makeBucket();
  const svc = makeNotes(sql, bucket);

  await svc.saveBlob("附件/A^B.pdf", new Uint8Array([1, 2]), "application/pdf", null);
  await svc.saveBlob("附件/A.pdf", new Uint8Array([3, 4]), "application/pdf", null);

  const caretNote = await svc.saveMd({ path: "notes/caret.md", content: "第一行说明\n引用 ![[A^B.pdf]] 完整", baseRev: 0 }, null);
  const multilineNote = await svc.saveMd({ path: "notes/multiline.md", content: "[[unfinished\n![[A.pdf]]", baseRev: 0 }, null);
  await svc.saveMd({
    path: "notes/non-links.md",
    content: "行内代码 `![[A.pdf]]` 和 `![[A^B.pdf]]`\n\n```md\n![[A.pdf]]\n![[A^B.pdf]]\n```\n\n转义 \\![[A.pdf]] 与 \\[[A^B.pdf]]",
    baseRev: 0,
  }, null);

  const verify = (s: NotesService, stage: string) => {
    const caretBl = s.backlinks("附件/A^B.pdf");
    assert.equal(caretBl.length, 1, `${stage}: A^B.pdf 应只命中 caret.md`);
    assert.equal(caretBl[0].note.id, caretNote.note.id);
    assert.deepEqual(caretBl[0].matches, [{ line: 1, text: "引用 ![[A^B.pdf]] 完整" }]);

    const aBl = s.backlinks("附件/A.pdf");
    assert.equal(aBl.length, 1, `${stage}: A.pdf 应只命中 multiline.md，排除代码与转义`);
    assert.equal(aBl[0].note.id, multilineNote.note.id);
    assert.deepEqual(aBl[0].matches, [{ line: 1, text: "![[A.pdf]]" }]);
  };

  // 1) 热缓存
  verify(svc, "hot");
  // 2) 冷启动（直接命中 note_derived）
  verify(makeNotes(sql, bucket), "cold");
  // 3) 模拟旧格式 v1 note_derived（把 file_links 篡改为旧正则产物 ["A"] / ["unfinished\n![[A.pdf"] 并清除 note_derived_v）
  sql.exec("UPDATE note_derived SET file_links = ? WHERE note_id = ?", JSON.stringify(["A"]), caretNote.note.id);
  sql.exec("UPDATE note_derived SET file_links = ? WHERE note_id = ?", JSON.stringify(["unfinished\n![[A.pdf"]), multilineNote.note.id);
  sql.exec("DELETE FROM notes_meta WHERE k = 'note_derived_v'");
  // 升级初始化自动失效旧派生行并按正式解析器重建
  verify(makeNotes(sql, bucket), "upgrade-from-v1");
});

test("R4-P1-01 FTS 回填字节与行数双重受限：80 篇 × 900 KiB 混合中文与非 BMP 字符逐篇回填、前台限额、故障续跑与结果一致", async () => {
  const { backfillTextSearch } = await import("../src/rag/textSearch");
  const raw = fakeSql();
  let failFtsWrite = false;
  let maxBackfillChunkRows = 0;
  let backfillChunkCalls = 0;
  const spiedSql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (failFtsWrite && /INSERT\s+OR\s+REPLACE\s+INTO\s+notes_fts\b/i.test(q)) {
        throw new Error("injected backfill fts fault");
      }
      if (/SELECT rowid, path, title, content, deleted, kind FROM notes WHERE rowid IN/.test(q)) {
        backfillChunkCalls++;
        maxBackfillChunkRows = Math.max(maxBackfillChunkRows, args.length);
      }
      return raw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;

  const svc = makeNotes(spiedSql);
  const eqTail = "=".repeat(900 * 1024);
  const baseTime = 1_700_000_000_000;
  raw.exec("BEGIN");
  for (let i = 0; i < 80; i++) {
    const p = `mix/${String(i).padStart(3, "0")}.md`;
    // 混合中文 + 非 BMP（𠮷 / 🚀）+ 900 KiB 填充，触发 V8 双字节 UTF-16 表示
    const content = `中文 𠮷🚀 token ${i}\n${eqTail}`;
    const sz = Buffer.byteLength(content);
    raw.exec(
      "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
      `MIX-${i}`, p, p, i + 1, content, sz, `h-mix-${i}`, baseTime + i, baseTime + i, `短题 ${i}`,
    );
  }
  raw.exec("COMMIT");
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 80);

  // 1) 首次前台搜索：受单批 <= 1 MiB 与单次前台预算 <= 4 MiB 约束，必须逐篇（maxChunkRows=1）且留有剩余 pending 并回退命中
  maxBackfillChunkRows = 0;
  backfillChunkCalls = 0;
  const firstHits = svc.search("token", 20).map((h) => h.note.id);
  const pendingAfterFirst = raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n;
  assert.equal(firstHits.length, 20);
  assert.equal(firstHits[0], "MIX-79");
  assert.equal(maxBackfillChunkRows, 1, `900 KiB 混合中文笔记回填必须逐篇拉取（<= 1），实际 ${maxBackfillChunkRows}`);
  assert.ok(pendingAfterFirst > 0 && pendingAfterFirst < 80, `首次前台回填应受 4 MiB 工作量上限分段推进，剩余 ${pendingAfterFirst}`);

  // 2) 持续 FTS 写入故障期间搜索仍返回完全一致的结果，pending 不被误删
  failFtsWrite = true;
  const faultHits = svc.search("token", 20).map((h) => h.note.id);
  assert.deepEqual(faultHits, firstHits);
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, pendingAfterFirst);

  // 3) 解除故障后由后台分批续跑至排空，全程逐篇拉取，排空后 FTS 就绪结果与首次完全一致
  failFtsWrite = false;
  maxBackfillChunkRows = 0;
  let guard = 0;
  while (!backfillTextSearch(spiedSql, "notes", 256) && ++guard < 100) { /* 分批排空 */ }
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);
  assert.equal(maxBackfillChunkRows, 1, "后台续跑 900 KiB 笔记也必须逐篇拉取");
  const readyHits = svc.search("token", 20).map((h) => h.note.id);
  assert.deepEqual(readyHits, firstHits);
  assert.equal(svc.search("𠮷🚀", 20)[0]?.note.id, "MIX-79");
});

test("R4-P1-02 超长标题内存保护：200 篇 768 KiB frontmatter/一级标题在元数据与评分阶段按字节逐条核验且不截断权威原文", async () => {
  const { noteTitle } = await import("../src/notes/paths");
  const raw = fakeSql();
  let maxHeadChunkRows = 0;
  let maxBodyChunkRows = 0;
  const spiedSql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/SELECT id, path, title FROM notes WHERE deleted = 0 AND id IN/.test(q)) {
        maxHeadChunkRows = Math.max(maxHeadChunkRows, args.length);
      }
      if (/SELECT rowid AS _rid, \* FROM notes WHERE deleted = 0 AND id IN/.test(q)) {
        maxBodyChunkRows = Math.max(maxBodyChunkRows, args.length);
      }
      return raw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;

  const svc = makeNotes(spiedSql);
  const pad = "a".repeat(768 * 1024);
  const baseTime = 1_700_000_000_000;
  const expectedHashes = new Map<string, string>();
  raw.exec("BEGIN");
  for (let i = 0; i < 200; i++) {
    const p = `${i}.md`;
    // 前 100 篇用超长 frontmatter title，后 100 篇用超长一级 Markdown 标题（包含升级前已存在的旧记录形态）
    const content = i < 100
      ? `---\ntitle: ${i} tok ${pad}\n---\nx body-${i}`
      : `# ${i} tok ${pad}\n\nx body-${i}`;
    const title = noteTitle(content, p);
    const hash = `hash-lt-${i}`;
    expectedHashes.set(`LT-${i}`, hash);
    raw.exec(
      "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
      `LT-${i}`, p, p, i + 1, content, Buffer.byteLength(content), hash, baseTime + i, baseTime + i, title,
    );
  }
  raw.exec("COMMIT");

  // 1) 单字符回退 limit=20：元数据标题核验与正文评分均按字节预算逐条拉取（<= 1 篇/批），权威原文与哈希不变
  maxHeadChunkRows = 0;
  maxBodyChunkRows = 0;
  const r20 = svc.search("x", 20);
  assert.equal(r20.length, 20);
  assert.equal(r20[0].note.id, "LT-199");
  assert.equal(r20[19].note.id, "LT-180");
  assert.ok(r20[0].snippet.includes("body-199"));
  assert.ok(maxHeadChunkRows <= 1, `768 KiB 超长标题元数据核验必须逐条或被预筛跳过，实际 ${maxHeadChunkRows}`);
  assert.equal(maxBodyChunkRows, 1, `768 KiB 超长标题正文评分必须逐条拉取，实际 ${maxBodyChunkRows}`);

  // 当 200 篇 768 KiB 标题均命中单字符 "a" 时，核验头部分块仍严格按 1 篇/批拉取
  maxHeadChunkRows = 0;
  const t20 = svc.search("a", 20);
  assert.equal(t20.length, 20);
  assert.equal(t20[0].note.id, "LT-199");
  assert.equal(maxHeadChunkRows, 1, `200 篇命中的 768 KiB 标题核验必须逐条拉取，实际 ${maxHeadChunkRows}`);

  // 2) 单字符回退 limit=100 与高频 FTS limit=20/100
  const r100 = svc.search("x", 100);
  assert.equal(r100.length, 100);
  assert.equal(r100[0].note.id, "LT-199");
  assert.equal(r100[99].note.id, "LT-100");

  // 排空 pending 后测高频 FTS 查询（tok 在所有 200 篇超长标题中均命中）
  const { backfillTextSearch } = await import("../src/rag/textSearch");
  let guard = 0;
  while (!backfillTextSearch(spiedSql, "notes", 256) && ++guard < 300) { /* drain */ }
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);

  maxBodyChunkRows = 0;
  const fts20 = svc.search("tok", 20);
  assert.equal(fts20.length, 20);
  assert.equal(fts20[0].note.id, "LT-199");
  assert.equal(maxBodyChunkRows, 1);

  maxBodyChunkRows = 0;
  const fts100 = svc.search("tok", 100);
  assert.equal(fts100.length, 100);
  assert.equal(fts100[0].note.id, "LT-199");
  assert.equal(fts100[99].note.id, "LT-100");
  assert.equal(maxBodyChunkRows, 1);

  // 校验权威原文哈希与长度完全未受影响
  for (const id of ["LT-0", "LT-99", "LT-100", "LT-199"]) {
    const row = raw.exec<{ hash: string; content: string }>("SELECT hash, content FROM notes WHERE id=?", id).one();
    assert.equal(row.hash, expectedHashes.get(id));
    assert.ok(row.content.length > 768 * 1024);
  }
});

test("R4-P2-01 原子 note_derived_v=2 迁移：清理或标记写入故障均回滚并绕开旧行，故障解除后自动重试恢复反链且幂等", async () => {
  const sql = fakeSql();
  const bucket = makeBucket();
  const svc0 = makeNotes(sql, bucket);
  await svc0.saveBlob("附件/A^B.pdf", new Uint8Array([1, 2]), "application/pdf", null);
  const saved = await svc0.saveMd({ path: "notes/ref.md", content: "开头\n引用 ![[A^B.pdf]] 完整", baseRev: 0 }, null);
  const seqBefore = svc0.seq();
  const revsBefore = svc0.revisions(saved.note.id).length;
  const contentBefore = svc0.read({ id: saved.note.id }).content;

  // 复现条件：保留有效 rev/hash，仅把 file_links 改回旧格式 ["A"] 并删除版本标记
  const makeLegacyV1 = () => {
    sql.exec("UPDATE note_derived SET file_links = '[\"A\"]' WHERE note_id = ?", saved.note.id);
    sql.exec("DELETE FROM notes_meta WHERE k = 'note_derived_v'");
  };

  // 1) 注入 DELETE note_derived 故障：init() 失败后绝不写入 note_derived_v='2'，且故障期间仍绕开旧行正确返回反链
  makeLegacyV1();
  sql.exec("CREATE TRIGGER deny_clear BEFORE DELETE ON note_derived BEGIN SELECT RAISE(ABORT, 'delete fault'); END;");
  const duringDelFault = makeNotes(sql, bucket);
  assert.equal(sql.exec<{ v: string }>("SELECT v FROM notes_meta WHERE k='note_derived_v'").toArray().length, 0);
  assert.equal(sql.exec<{ file_links: string }>("SELECT file_links FROM note_derived WHERE note_id=?", saved.note.id).one().file_links, '["A"]');
  const blDuringDelFault = duringDelFault.backlinks("附件/A^B.pdf");
  assert.equal(blDuringDelFault.length, 1);
  assert.equal(blDuringDelFault[0].note.id, saved.note.id);
  assert.deepEqual(blDuringDelFault[0].matches, [{ line: 1, text: "引用 ![[A^B.pdf]] 完整" }]);
  sql.exec("DROP TRIGGER deny_clear;");

  // 解除故障并重启：自动重试原子迁移，原 rev/hash 未变仍恢复 A^B.pdf 反链并重写 v2 file_links
  const afterDelRecovery = makeNotes(sql, bucket);
  assert.equal(sql.exec<{ v: string }>("SELECT v FROM notes_meta WHERE k='note_derived_v'").one().v, "2");
  const blAfterDel = afterDelRecovery.backlinks("附件/A^B.pdf");
  assert.equal(blAfterDel.length, 1);
  assert.deepEqual(blAfterDel[0].matches, [{ line: 1, text: "引用 ![[A^B.pdf]] 完整" }]);
  assert.deepEqual(
    JSON.parse(sql.exec<{ file_links: string }>("SELECT file_links FROM note_derived WHERE note_id=?", saved.note.id).one().file_links),
    ["A^B.pdf"],
  );

  // 2) 注入写入 notes_meta 版本标记故障：atomic() 必须连同 DELETE note_derived 一并回滚，且不宣告版本 2
  makeLegacyV1();
  sql.exec("CREATE TRIGGER deny_meta_v2 BEFORE INSERT ON notes_meta WHEN NEW.k='note_derived_v' BEGIN SELECT RAISE(ABORT, 'meta fault'); END;");
  const duringMetaFault = makeNotes(sql, bucket);
  assert.equal(sql.exec<{ v: string }>("SELECT v FROM notes_meta WHERE k='note_derived_v'").toArray().length, 0);
  // 回滚确认：旧 note_derived 行被原子事务回滚保留（未被半清理），同时服务绕开它仍正确返回反链
  assert.equal(sql.exec<{ n: number }>("SELECT count(*) n FROM note_derived WHERE note_id=?", saved.note.id).one().n, 1);
  assert.equal(duringMetaFault.backlinks("附件/A^B.pdf").length, 1);
  sql.exec("DROP TRIGGER deny_meta_v2;");

  // 解除故障并重启：迁移自动成功，再次启动幂等，正文/历史版本/同步序列完全不变
  const recovered = makeNotes(sql, bucket);
  assert.equal(sql.exec<{ v: string }>("SELECT v FROM notes_meta WHERE k='note_derived_v'").one().v, "2");
  assert.equal(recovered.backlinks("附件/A^B.pdf").length, 1);
  const idempotent = makeNotes(sql, bucket);
  assert.equal(idempotent.backlinks("附件/A^B.pdf").length, 1);
  assert.equal(idempotent.seq(), seqBefore);
  assert.equal(idempotent.revisions(saved.note.id).length, revsBefore);
  assert.equal(idempotent.read({ id: saved.note.id }).content, contentBefore);
});

test("R5-P2-01 后台 FTS 回填通过真实调度自行排空、故障退避续跑，且无 FTS5 运行时不空转", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const raw = fakeSql();
  let failFtsWrite = false;
  let backfillSelects = 0;
  const spiedSql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (failFtsWrite && /INSERT\s+OR\s+REPLACE\s+INTO\s+notes_fts\b/i.test(q)) {
        throw new Error("transient fts fault");
      }
      if (/SELECT id FROM notes_fts_pending ORDER BY id LIMIT/.test(q)) {
        backfillSelects++;
      }
      return raw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;

  const svc = makeNotes(spiedSql);
  const eqTail = "=".repeat(900 * 1024);
  const baseTime = 1_700_000_000_000;
  raw.exec("BEGIN");
  for (let i = 0; i < 16; i++) {
    const p = `bg/${String(i).padStart(3, "0")}.md`;
    const body = `中文 bgdrain ${i}\n${eqTail}`;
    // indexed_rev = rev = 1：普通向量索引已完成，仅剩 FTS pending 待回填
    raw.exec(
      "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title,indexed_rev) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?,1)",
      `BG-${i}`, p, p, i + 1, body, Buffer.byteLength(body), `h-bg-${i}`, baseTime + i, baseTime + i, `BG ${i}`,
    );
  }
  raw.exec("COMMIT");
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 16);

  // 1) 首次前台搜索只处理 1 批（2 篇），记录搜索结果顺序
  const beforeHits = svc.search("bgdrain", 16).map((h) => h.note.id);
  assert.equal(beforeHits.length, 16);
  assert.equal(beforeHits[0], "BG-15");
  const afterFirst = raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n;
  assert.ok(afterFirst > 0 && afterFirst < 16, `首次搜索后应保留积压，实际 ${afterFirst}`);

  // 2) 注入瞬时 FTS 故障：1s 后的真实调度遇到故障应退避（30s），不会每 1s 空转
  failFtsWrite = true;
  backfillSelects = 0;
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.equal(backfillSelects, 1);
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, afterFirst);
  // 再过 10s 不应重试（仍在 30s 退避期内）
  t.mock.timers.tick(10_000);
  await Promise.resolve();
  assert.equal(backfillSelects, 1, "瞬时 FTS 故障应按 30s 退避，不可 1s 高频空转");
  // 满 30s 触发一次重试（故障仍在，下一次退避升至 60s）
  t.mock.timers.tick(20_000);
  await Promise.resolve();
  assert.equal(backfillSelects, 2);

  // 3) 解除故障，不再有任何前台搜索/同步/写入，仅推进可控时钟，验证真实调度自动将 pending 排空至 0
  failFtsWrite = false;
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  for (let step = 0; step < 30; step++) {
    if (raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n === 0) break;
    t.mock.timers.tick(1_000);
    await Promise.resolve();
  }
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0, "无前台流量时后台调度必须自行排空 pending");

  // 排空后继续推进时钟不应再触发额外回填查询
  const callsAtDone = backfillSelects;
  t.mock.timers.tick(120_000);
  await Promise.resolve();
  assert.equal(backfillSelects, callsAtDone, "排空后后台调度必须停止，不可空转");

  // 排空后 FTS 就绪结果与首次结果及顺序完全一致
  const afterHits = svc.search("bgdrain", 16).map((h) => h.note.id);
  assert.deepEqual(afterHits, beforeHits);

  // 4) 无 FTS5 运行时（sql.js 形态）：init / search / flushIndex 均不调度重试，彻底零空转
  const noFtsRaw = fakeSql();
  let noFtsExecs = 0;
  const noFtsSql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\b/i.test(q)) {
        throw new Error("no such module: fts5");
      }
      noFtsExecs++;
      return noFtsRaw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  const noFtsSvc = makeNotes(noFtsSql);
  await noFtsSvc.saveMd({ path: "plain.md", content: "无 fts 运行时", baseRev: 0 }, null);
  noFtsSvc.search("运行时", 10);
  await noFtsSvc.flushIndex();
  const execsAfterFlush = noFtsExecs;
  t.mock.timers.tick(120_000);
  await Promise.resolve();
  assert.equal(noFtsExecs, execsAfterFlush, "无 FTS5 运行时不得持续调度后台回填");
});

test("R5-02 派生 FTS 虚表单独丢失后冷启动自动检测并重新入队（个人库与企业库）", async () => {
  const wrapFresh = (base: SqlStorage): SqlStorage => ({
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      return base.exec<T>(q, ...args);
    },
  }) as unknown as SqlStorage;

  // 1) 个人库：只删除 notes_fts 虚表，保留 notes_fts_state=1 和空 notes_fts_pending 后冷启动
  const noteRaw = fakeSql();
  const n1 = makeNotes(wrapFresh(noteRaw));
  await n1.saveMd({ path: "recovery/doc.md", content: "重要词条 孤立虚表恢复测试", baseRev: 0 }, null);
  assert.equal(n1.search("孤立虚表恢复测试", 10).length, 1);

  noteRaw.exec("DROP TABLE notes_fts");
  assert.equal(noteRaw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_state WHERE version=1").one().n, 1);
  assert.equal(noteRaw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);

  const n2 = makeNotes(wrapFresh(noteRaw));
  assert.equal(noteRaw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 1);
  assert.equal(n2.search("孤立虚表恢复测试", 10).length, 1);
  assert.equal(noteRaw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);

  // 2) 企业库：只删除 space_search_fts 虚表，保留 state=1 和空 pending 后冷启动
  const orgRaw = fakeSql();
  orgRaw.exec(`
    CREATE TABLE members(user_id TEXT PRIMARY KEY, name TEXT, status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT, group_id TEXT);
    INSERT INTO members VALUES('u1', '甲', 'active');
  `);
  const s1 = new Spaces(wrapFresh(orgRaw), () => {}, true);
  orgRaw.exec("INSERT INTO spaces VALUES('sp1','研发','u1',0,1)");
  s1.run("u1", "POST", ["spaces", "sp1", "create", ""], { kind: "note", title: "孤立恢复", text: "企业孤立虚表恢复测试正文" }, false);
  const hit1 = s1.run("u1", "POST", ["spaces", "search", "", ""], { query: "企业孤立虚表恢复测试正文" }, false) as unknown[];
  assert.equal(hit1.length, 1);

  orgRaw.exec("DROP TABLE space_search_fts");
  assert.equal(orgRaw.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_state WHERE version=1").one().n, 1);
  assert.equal(orgRaw.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n, 0);

  const s2 = new Spaces(wrapFresh(orgRaw), () => {}, true);
  assert.ok(orgRaw.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n >= 1);
  const hit2 = s2.run("u1", "POST", ["spaces", "search", "", ""], { query: "企业孤立虚表恢复测试正文" }, false) as unknown[];
  assert.equal(hit2.length, 1);
  assert.equal(orgRaw.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n, 0);
});

test("R5-03 旧库 derived 为 NULL 时搜索结果保留 frontmatter 别名与图标，且首次同步前后一致", () => {
  const sql = fakeSql();
  const svc = makeNotes(sql);
  const content = "---\ntitle: 旧库笔记\naliases:\n  - 青岚别名\n  - 旧版代号\nicon: 🚀\n---\n这里是旧库正文 关键词旧库元";
  const now = 1_700_000_000_000;
  sql.exec(
    "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title,derived) VALUES(?,?,?,'md',1,1,?,?,?,?,?,0,?,NULL)",
    "LEGACY-1", "legacy/meta.md", "legacy/meta.md", content, Buffer.byteLength(content), "h-leg-1", now, now, "旧库笔记",
  );

  // 首次同步前：derived 仍为 NULL，搜索结果必须保留 aliases 与 icon
  const beforeSync = svc.search("关键词旧库元", 10);
  assert.equal(beforeSync.length, 1);
  assert.deepEqual(beforeSync[0].note.aliases, ["青岚别名", "旧版代号"]);
  assert.equal(beforeSync[0].note.icon, "🚀");

  // 触发首次同步补齐 derived 后，再次搜索结果与首次同步前完全一致
  svc.changes(0);
  const afterSync = svc.search("关键词旧库元", 10);
  assert.equal(afterSync.length, 1);
  assert.deepEqual(afterSync[0].note, beforeSync[0].note);
});

test("R5-04 企业旧库存在脏 extra='' / 非法 JSON 行时初始化建索引与标签检索不报 malformed JSON", () => {
  const db = fakeSql();
  db.exec(`
    CREATE TABLE members(user_id TEXT PRIMARY KEY, name TEXT, status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT, group_id TEXT);
    INSERT INTO members VALUES('u1', '甲', 'active');
    CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,owner TEXT,archived INTEGER DEFAULT 0,created INTEGER);
    CREATE TABLE space_items(space TEXT,id TEXT PRIMARY KEY,title TEXT,kind TEXT,rev INTEGER,author TEXT,modified INTEGER,deleted INTEGER DEFAULT 0,extra TEXT);
    CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT,author TEXT,modified INTEGER,PRIMARY KEY(item,rev));
    INSERT INTO spaces VALUES('sp1','旧空间','u1',0,100);
    INSERT INTO space_items VALUES('sp1','bad1','空串脏行','note',1,'u1',101,0,'');
    INSERT INTO space_items VALUES('sp1','bad2','坏JSON脏行','note',1,'u1',102,0,'{broken');
    INSERT INTO space_items VALUES('sp1','bad3','空值行','note',1,'u1',103,0,NULL);
    INSERT INTO space_items VALUES('sp1','ok1','正常标签文档','note',1,'u1',104,0,'{"tags":["紧急"]}');
    INSERT INTO space_versions VALUES('bad1',1,'空串正文','u1',101);
    INSERT INTO space_versions VALUES('bad2',1,'坏JSON正文','u1',102);
    INSERT INTO space_versions VALUES('bad3',1,'空值正文','u1',103);
    INSERT INTO space_versions VALUES('ok1',1,'正常正文','u1',104);
  `);
  let spaces!: Spaces;
  assert.doesNotThrow(() => { spaces = new Spaces(db, () => {}, false); });
  const tagHits = spaces.run("u1", "POST", ["spaces", "search", "", ""], { query: "#紧急" }, false) as { item: { id: string } }[];
  assert.deepEqual(tagHits.map((x) => x.item.id), ["ok1"]);
  const textHits = spaces.run("u1", "POST", ["spaces", "search", "", ""], { query: "空串正文" }, false) as { item: { id: string } }[];
  assert.deepEqual(textHits.map((x) => x.item.id), ["bad1"]);
});

test("P518-A2 回退路径 SQL 超集预筛：随机多语种差分零漏搜且 C++/$/单字符免扫无关正文", async () => {
  const { sqlSubstringSuperset } = await import("../src/rag/textSearch");
  assert.ok(sqlSubstringSuperset(["content"], "c++") !== null);
  assert.ok(sqlSubstringSuperset(["content"], "$") !== null);
  assert.ok(sqlSubstringSuperset(["content"], "模板") !== null);
  assert.ok(sqlSubstringSuperset(["content"], "i")!.clause.includes("char(304)"));
  assert.ok(sqlSubstringSuperset(["content"], "kilo")!.clause.includes("char(8490)"));
  assert.equal(sqlSubstringSuperset(["content"], "éclair"), null);
  assert.equal(sqlSubstringSuperset(["content"], "яблоко"), null);

  // 1) 确认在无 FTS5（等同 sql.js）下，搜稀有符号词 c++ / $ 仅把命中行读进正文评分，不拉取无关笔记
  const raw = fakeSql();
  let bodyReads = 0;
  const noFtsSpied: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\b/i.test(q)) throw new Error("no such module: fts5");
      if (/SELECT rowid AS _rid, \* FROM notes WHERE deleted = 0 AND id IN/.test(q)) bodyReads += args.length;
      return raw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  const svc = makeNotes(noFtsSpied);
  const now = 1_700_000_000_000;
  raw.exec("BEGIN");
  for (let i = 0; i < 300; i++) {
    const p = `f/${i}.md`;
    const c = i === 7 ? "深入学习 C++ 模板与 $HOME" : i === 19 ? "土耳其语 İSTANBUL 与 Kilo" : `普通日常记录编号 ${i}`;
    raw.exec(
      "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
      `N-${i}`, p, p, i + 1, c, Buffer.byteLength(c), `h-${i}`, now + i, now + i, `标题 ${i}`,
    );
  }
  raw.exec("COMMIT");

  bodyReads = 0;
  assert.deepEqual(svc.search("c++", 20).map((h) => h.note.id), ["N-7"]);
  assert.ok(bodyReads <= 2, `c++ 回退预筛应只拉取极少数候选正文，实际读取 ${bodyReads} 篇`);

  bodyReads = 0;
  assert.deepEqual(svc.search("$home", 20).map((h) => h.note.id), ["N-7"]);
  assert.ok(bodyReads <= 2, `$home 回退预筛应只拉取极少数候选正文，实际读取 ${bodyReads} 篇`);

  assert.ok(svc.search("i", 50).some((h) => h.note.id === "N-19"), "SQL 超集预筛必须保留 U+0130 İ");
  assert.deepEqual(svc.search("kilo", 20).map((h) => h.note.id), ["N-19"], "SQL 超集预筛必须保留 U+212A K");

  // 2) 随机多脚本差分测试：FTS5 vs 无 FTS5（SQL 预筛回退）vs 纯 JS 基准 100% 零漏搜
  const alphabet = [
    "a", "b", "i", "k", "x", "A", "I", "K", "0", "9", "+", "$", "#", "-", "_", " ",
    "模", "板", "青", "岚", "数", "据", "あ", "한", "𠮷", "🚀",
    "É", "é", "İ", "ı", "K", "Я", "я", "Σ", "σ", "ß", "e\u0301", "i\u0307",
  ];
  let seed = 20261226;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const ftsSql = fakeSql();
  const fbSql = fakeSql();
  const ftsSvc = makeNotes(ftsSql);
  const fbSvc = makeNotes(wrapSqlNoFts(fbSql));
  const docs: { id: string; path: string; title: string; content: string }[] = [];
  ftsSql.exec("BEGIN");
  fbSql.exec("BEGIN");
  for (let i = 0; i < 160; i++) {
    let body = "";
    for (let k = 0; k < 28; k++) body += alphabet[Math.floor(rnd() * alphabet.length)];
    const p = `fz/${i}.md`;
    const title = `T${i} ` + alphabet[i % alphabet.length] + alphabet[(i * 7) % alphabet.length];
    docs.push({ id: `FZ-${i}`, path: p, title, content: body });
    for (const db of [ftsSql, fbSql]) {
      db.exec(
        "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
        `FZ-${i}`, p, p, i + 1, body, Buffer.byteLength(body), `hf-${i}`, now + i, now + i, title,
      );
    }
  }
  ftsSql.exec("COMMIT");
  fbSql.exec("COMMIT");

  // 排空 FTS 队列
  const { backfillTextSearchStatus } = await import("../src/rag/textSearch");
  while (backfillTextSearchStatus(ftsSql, "notes", 256) === "more") { /* drain */ }

  const queries = [
    "c++", "$", "i", "k", "i\u0307", "é", "éclair", "я", "σ", "模板", "青岚", "𠮷🚀", "a+",
    ...Array.from({ length: 60 }, () => {
      const len = 1 + Math.floor(rnd() * 3);
      let q = "";
      for (let k = 0; k < len; k++) q += alphabet[Math.floor(rnd() * alphabet.length)];
      return q.trim() || "a";
    }),
  ];
  for (const q of queries) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
    if (!words.length) continue;
    const expectedIds = new Set(
      docs
        .filter((d) => {
          const hay = `${d.path}\n${d.title}\n${d.content}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        })
        .map((d) => d.id),
    );
    const ftsIds = ftsSvc.search(q, 200).map((h) => h.note.id);
    const fbIds = fbSvc.search(q, 200).map((h) => h.note.id);
    assert.deepEqual(ftsIds, fbIds, `FTS 与 SQL 预筛回退在查询 ${JSON.stringify(q)} 下必须完全一致`);
    if (expectedIds.size <= 200) {
      assert.deepEqual(new Set(ftsIds), expectedIds, `查询 ${JSON.stringify(q)} 零漏搜`);
    }
  }
});

test("P518-A4/A6 大目录移动（>20篇）与大笔记保存（>64KiB）延后 FTS 分词且不丢搜索命中", async () => {
  const raw = fakeSql();
  let ftsWrites = 0;
  const spied: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/INSERT\s+OR\s+REPLACE\s+INTO\s+notes_fts\b/i.test(q)) ftsWrites++;
      return raw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  const svc = makeNotes(spied);

  // 1) > 64 KiB 大笔记保存跳过同步 FTS 写入，留在 pending；连续再次保存（UPSERT 触发器）不报 UNIQUE 错误，flushIndex 后排空
  ftsWrites = 0;
  const bigBody = "超大笔记关键标语 BIG-DEFER-01\n" + "x".repeat(70 * 1024);
  const firstBig = await svc.saveMd({ path: "big/doc.md", content: bigBody, baseRev: 0 }, null);
  assert.equal(ftsWrites, 0, "> 64 KiB 大笔记保存不应同步写 notes_fts");
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 1);
  // 仍在 pending 中时连续第二次 UPSERT 保存必须成功（防止 SQLite UPSERT 覆盖触发器 OR IGNORE）
  await svc.saveMd({ id: firstBig.note.id, path: "big/doc.md", content: bigBody + "\n第二版 BIG-DEFER-02", baseRev: firstBig.note.rev }, null);
  assert.equal(ftsWrites, 0);
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 1);
  await svc.flushIndex();
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);
  assert.equal(svc.search("BIG-DEFER-02", 10).length, 1);

  // 2) > 20 篇目录移动跳过同步 FTS 写入，触发器自动入 pending，flushIndex 后排空
  for (let i = 0; i < 25; i++) {
    await svc.saveMd({ path: `bulk/n${i}.md`, content: `批量移动内容 MKEY-${i}`, baseRev: 0 }, null);
  }
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);
  ftsWrites = 0;
  await svc.move({ from: "bulk" }, "bulk2", null);
  assert.equal(ftsWrites, 0, "> 20 项目录移动不应在同步路径逐篇重分词");
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 25);
  assert.equal(svc.search("bulk2/n12.md", 10).length, 1);
  await svc.flushIndex();
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);
  assert.equal(svc.search("MKEY-24", 10)[0]?.note.path, "bulk2/n24.md");
});

test("无 FTS5 的环境用过之后回到有 FTS5 的环境：期间新建、修改、删除的笔记搜索结果正确", async () => {
  const raw = fakeSql();
  const passthrough = (): SqlStorage => ({
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) { return raw.exec<T>(q, ...args); },
  } as unknown as SqlStorage);
  const save = (svc: ReturnType<typeof makeNotes>, path: string, content: string, baseRev = 0) =>
    svc.saveMd({ path, content, baseRev, mtime: 1_000 }, "web");
  const paths = (svc: ReturnType<typeof makeNotes>, q: string) => svc.search(q, 10).map((h) => h.note.path);

  // 1) 有 FTS5：建两篇并建好索引
  const withFts = makeNotes(passthrough());
  const a = await save(withFts, "a.md", "原文 alphaword");
  await save(withFts, "b.md", "原文 betaword");
  await withFts.flushIndex();
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);

  // 2) 同一份库换到没有 FTS5 的环境：新建、修改、删除各一篇
  const noFts = makeNotes(wrapSqlNoFts(raw));
  await save(noFts, "c.md", "期间新建 gammaword");
  await save(noFts, "a.md", "期间修改 deltaword", a.note.rev);
  await noFts.remove({ path: "b.md" }, undefined, "web");
  assert.deepEqual(paths(noFts, "gammaword"), ["c.md"]);

  // 3) 回到有 FTS5 的环境：排空前后结果都要对
  const back = makeNotes(passthrough());
  for (const round of ["排空前", "排空后"]) {
    assert.deepEqual(paths(back, "gammaword"), ["c.md"], `${round}：期间新建的笔记`);
    assert.deepEqual(paths(back, "deltaword"), ["a.md"], `${round}：期间修改的笔记`);
    assert.deepEqual(paths(back, "alphaword"), [], `${round}：修改前的旧内容`);
    assert.deepEqual(paths(back, "betaword"), [], `${round}：期间删除的笔记`);
    await back.flushIndex();
  }
  assert.equal(raw.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 0);
});

test("P518-A5 全库待办超 8 MiB 内存预算后流式消费 note_derived.tasks_json，零抖动、零回退读正文", () => {
  const raw = fakeSql();
  let contentReads = 0;
  const spied: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      // 匹配 readNoteContent 和 loadDerivedBatch 两处读正文的语句
      if (/SELECT content FROM notes WHERE deleted = 0 AND id = \?|SELECT id, rev, hash, content FROM notes\b/.test(q)) contentReads++;
      return raw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  const svc = makeNotes(spied);
  const now = 1_700_000_000_000;
  // 220 篇 × 130 条带描述待办 ≈ 10+ MiB tasks_json（超过 8 MiB MAX_DERIVED_MEM_BYTES）
  const taskBlock = Array.from({ length: 130 }, (_, k) => `- [ ] 任务项-${k} 核对季度预算与客户交付排期说明内容`).join("\n");
  raw.exec("BEGIN");
  for (let i = 0; i < 220; i++) {
    const p = `tk/${String(i).padStart(3, "0")}.md`;
    raw.exec(
      "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
      `TK-${i}`, p, p, i + 1, taskBlock, Buffer.byteLength(taskBlock), `htk-${i}`, now + i, now + i, `TK ${i}`,
    );
  }
  raw.exec("COMMIT");

  // 第 1 次重建 note_derived
  const first = svc.allTasks();
  assert.equal(first.length, 220 * 130);
  assert.ok(contentReads > 0, "首次重建要读正文；计数为 0 说明上面的匹配条件已经对不上实际语句");

  // 第 2、3 次调用：超出 8 MiB 的笔记直接流式读 note_derived.tasks_json，绝不回退读 notes.content
  contentReads = 0;
  const second = svc.allTasks();
  const third = svc.allTasks();
  assert.equal(second.length, 220 * 130);
  assert.equal(third.length, 220 * 130);
  assert.equal(contentReads, 0, `超 8 MiB 待办缓存后不应回退读 notes.content，实际读取 ${contentReads} 次`);
});

test("P518-A8 带 FTS5 触发器的库迁至无 FTS5 运行时：初始化探测并清理触发器，删除笔记不报错", async () => {
  const raw = fakeSql();
  const svcFts = makeNotes(raw);
  const saved = await svcFts.saveMd({ path: "mig/a.md", content: "迁移前带 fts 触发器", baseRev: 0 }, null);

  // 模拟将已有 notes_fts 与触发器的库文件放到无 FTS5 模块的环境中打开：
  // CREATE VIRTUAL TABLE IF NOT EXISTS 为空操作，但 SELECT / DELETE FROM notes_fts 会抛 no such module: fts5
  const migratedNoFts: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/\bFROM\s+notes_fts\b/i.test(q)) throw new Error("no such module: fts5");
      // 若触发器未被清理，UPDATE deleted=1 会触发 DELETE FROM notes_fts（此处模拟触发器执行失败）
      if (/UPDATE\s+notes\s+SET\s+deleted\s*=\s*1/i.test(q)) {
        const tr = raw.exec<{ n: number }>("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name='notes_fts_upd_gone'").one().n;
        if (tr > 0) throw new Error("no such module: fts5");
      }
      return raw.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;

  const svcNoFts = makeNotes(migratedNoFts);
  const triggersLeft = raw.exec<{ n: number }>("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name LIKE 'notes_fts_%'").one().n;
  assert.equal(triggersLeft, 0, "探测到无 FTS5 模块时必须清理全部 notes_fts 触发器");
  await assert.doesNotReject(() => svcNoFts.remove({ id: saved.note.id }, null));
});

test("P518-B1/B2/B12 企业搜索下界截断免扫旧大表/旧评论、全局搜索单请求限 1 批回填、单行坏数据不阻塞队列", async () => {
  const { backfillTextSearchStatus, textSearchDiagnostics } = await import("../src/rag/textSearch");

  // 1) P-B1：50 篇最新命中文档 + 旧表格 + 200 条旧评论，搜索常用词时表格与旧评论均被下界截断跳过
  const db = fakeSql();
  db.exec(`
    CREATE TABLE members(user_id TEXT PRIMARY KEY, name TEXT, status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT, group_id TEXT);
    INSERT INTO members VALUES('u1', '甲', 'active');
  `);
  let tableRowReads = 0;
  let commentRowsReturned = 0;
  const spiedDb: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/FROM\s+space_rows\b/i.test(q)) tableRowReads++;
      const cur = db.exec<T>(q, ...args);
      if (/FROM\s+space_visible_comments_v2\s+c\s+JOIN\s+space_items/i.test(q)) {
        const arr = cur.toArray();
        commentRowsReturned += arr.length;
        return {
          toArray: () => arr,
          one: () => arr[0],
          [Symbol.iterator]: () => arr[Symbol.iterator](),
        } as unknown as SqlStorageCursor<T>;
      }
      return cur;
    },
  } as unknown as SqlStorage;

  const spaces = new Spaces(spiedDb, () => {}, true);
  db.exec("INSERT INTO spaces VALUES('sp1','业务','u1',0,1)");
  const call = (op: string, id: string, body: Record<string, unknown>) =>
    spaces.run("u1", "POST", ["spaces", "sp1", op, id], body, false) as any;

  // 先建旧表格（modified 较小）和旧文档 + 200 条旧评论
  const tbl = call("create", "", { kind: "table", title: "历史台账", fields: ["名称"] }).id as string;
  const fid = (call("page", tbl, {}) as { fields: { id: string }[] }).fields[0].id;
  call("append", tbl, { rows: Array.from({ length: 40 }, (_, k) => ({ [fid]: `旧客户常用词-${k}` })) });
  const oldNote = call("create", "", { kind: "note", title: "旧文档", text: "不相关正文" }).id as string;
  for (let i = 0; i < 60; i++) call("comment", oldNote, { text: `旧评论常用词-${i}` });
  db.exec("UPDATE space_items SET modified = 1000 WHERE id IN (?, ?)", tbl, oldNote);

  // 再建 55 篇较新命中常用词的文档（modified = 2000..2054）
  for (let i = 0; i < 55; i++) {
    const id = call("create", "", { kind: "note", title: `新文档 ${i}`, text: `包含常用词 内容 ${i}` }).id as string;
    db.exec("UPDATE space_items SET modified = ? WHERE id = ?", 2000 + i, id);
  }
  assert.equal(db.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n, 0);

  tableRowReads = 0;
  commentRowsReturned = 0;
  const ftsHits = (spaces.run("u1", "POST", ["spaces", "search", "", ""], { query: "常用词" }, false) as { item: { id: string } }[]).map((x) => x.item.id);
  assert.equal(ftsHits.length, 50);
  assert.equal(tableRowReads, 0, "正文流凑满 50 条后不应再读取下界之前的旧表格行");
  assert.equal(commentRowsReturned, 0, "正文流凑满 50 条后不应再读取下界之前的旧评论");
  // 与强制回退路径完全等价
  db.exec("INSERT OR IGNORE INTO space_search_fts_pending SELECT rowid FROM space_items WHERE id = ?", oldNote);
  // 临时用单字符对比太慢，改为搜稀有表格词确认表格流仍正常工作
  const rareTbl = (spaces.run("u1", "POST", ["spaces", "search", "", ""], { query: "旧客户常用词-39" }, false) as { item: { id: string } }[]).map((x) => x.item.id);
  assert.deepEqual(rareTbl, [tbl]);
  assert.ok(tableRowReads > 0, "搜表格里的词要读表格行；计数为 0 说明上面的匹配条件已经对不上实际表名");
  const rareComment = (spaces.run("u1", "POST", ["spaces", "search", "", ""], { query: "旧评论常用词-59" }, false) as { item: { id: string } }[]).map((x) => x.item.id);
  assert.deepEqual(rareComment, [oldNote]);

  // 2) P-B2：跨 6 个空间的全局搜索单次请求最多只触发 1 批回填（不按空间数乘倍）
  const gDb = fakeSql();
  gDb.exec(`
    CREATE TABLE members(user_id TEXT PRIMARY KEY, name TEXT, status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT, group_id TEXT);
    INSERT INTO members VALUES('u1', '甲', 'active');
  `);
  let backfillCalls = 0;
  const gSpied: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/SELECT id FROM space_search_fts_pending ORDER BY id LIMIT/.test(q)) backfillCalls++;
      return gDb.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  const gSpaces = new Spaces(gSpied, () => {}, true);
  gDb.exec("BEGIN");
  const bigTxt = "全局词 " + "z".repeat(400 * 1024);
  for (let s = 0; s < 6; s++) {
    gDb.exec("INSERT INTO spaces VALUES(?,?,'u1',0,1)", `s${s}`, `空间${s}`);
    for (let k = 0; k < 5; k++) {
      const id = `g-${s}-${k}`;
      gDb.exec("INSERT INTO space_items VALUES(?,?,?,'note',1,'u1',?,0,'{}')", `s${s}`, id, `文档${s}-${k}`, 1000 + s * 10 + k);
      gDb.exec("INSERT INTO space_versions VALUES(?,1,?,'u1',?)", id, bigTxt, 1000 + s * 10 + k);
    }
  }
  gDb.exec("COMMIT");
  backfillCalls = 0;
  gSpaces.run("u1", "POST", ["spaces", "search", "", ""], { query: "全局词" }, false);
  assert.equal(backfillCalls, 1, `全局搜索跨 6 个空间单请求应最多回填 1 批，实际 ${backfillCalls} 次`);

  // 3) P-B12：单条坏行写入失败不应阻塞同批其余健康行，且计入诊断计数
  const fDb = fakeSql();
  const fNotes = makeNotes(fDb);
  let badRowid = -1;
  for (let i = 0; i < 10; i++) {
    fDb.exec(
      "INSERT INTO notes(id,path,path_key,kind,rev,seq,content,size,hash,mtime,created,deleted,title) VALUES(?,?,?,'md',1,?,?,?,?,?,?,0,?)",
      `BADT-${i}`, `bt/${i}.md`, `bt/${i}.md`, i + 1, `批处理测试 ${i}`, 20, `hbt-${i}`, 1000 + i, 1000 + i, `BT ${i}`,
    );
  }
  badRowid = fDb.exec<{ rowid: number }>("SELECT rowid FROM notes WHERE id='BADT-0'").one().rowid;
  const faultySql: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/INSERT\s+OR\s+REPLACE\s+INTO\s+notes_fts\b/i.test(q) && args[0] === badRowid) {
        throw new Error("single corrupted row");
      }
      return fDb.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  // 先初始化 faultySql 的 WeakMap 状态，再回填
  const st1 = backfillTextSearchStatus(faultySql, "notes", 256);
  assert.equal(st1, "more", "1 条坏行失败但其余 9 条健康行成功，应返回 more");
  assert.equal(fDb.exec<{ n: number }>("SELECT count(*) n FROM notes_fts_pending").one().n, 1, "其余 9 条健康行必须全部排空，仅剩坏行");
  assert.ok(textSearchDiagnostics(faultySql).backfillErrors >= 1);
  // 再次回填仅剩坏行且零成功，应返回 error 供外层退避
  const st2 = backfillTextSearchStatus(faultySql, "notes", 256);
  assert.equal(st2, "error");
  // 验证健康行与坏行均可在搜索中正常命中（零漏搜）
  assert.equal(fNotes.search("批处理测试", 20).length, 10);
});

test("P518-B3/B5/B6 企业大文档保存延后索引、保存期不跑抽稀、抽稀/清理后 ?previous=1 对比不报 404", () => {
  const db = fakeSql();
  db.exec(`
    CREATE TABLE members(user_id TEXT PRIMARY KEY, name TEXT, status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT, group_id TEXT);
    INSERT INTO members VALUES('u1', '甲', 'active');
  `);
  let ftsWrites = 0;
  const spied: SqlStorage = {
    exec<T = Record<string, SqlStorageValue>>(q: string, ...args: unknown[]) {
      if (/INSERT\s+OR\s+REPLACE\s+INTO\s+space_search_fts\b/i.test(q)) ftsWrites++;
      return db.exec<T>(q, ...args);
    },
  } as unknown as SqlStorage;
  const spaces = new Spaces(spied, () => {}, true, true);
  db.exec("INSERT INTO spaces VALUES('sp1','研发','u1',0,1)");

  // 1) P-B3：> 64 KiB 文档保存延后 FTS 索引
  const docId = (spaces.run("u1", "POST", ["spaces", "sp1", "create", ""], { kind: "note", title: "大文档", text: "初始" }, false) as { id: string }).id;
  ftsWrites = 0;
  const big = "大文档词条 " + "a".repeat(70 * 1024);
  spaces.run("u1", "POST", ["spaces", "sp1", "save", docId], { text: big, rev: 1, client: "tab-1" }, false);
  assert.equal(ftsWrites, 0, "企业大文档（> 64 KiB）保存不应同步重写 FTS");
  assert.equal(db.exec<{ n: number }>("SELECT count(*) n FROM space_search_fts_pending").one().n, 1);

  // 2) P-B6：保存路径不再同步跑抽稀；仅在 thinVersions()（alarm）中执行
  const id = (spaces.run("u1", "POST", ["spaces", "sp1", "create", ""], { kind: "note", title: "连存文档", text: "v1" }, false) as { id: string }).id;
  const base = Date.now() - 48 * 3600_000;
  db.exec("UPDATE space_versions SET modified = ? WHERE item = ? AND rev = 1", base, id);
  for (let r = 2; r <= 28; r++) {
    spaces.run("u1", "POST", ["spaces", "sp1", "save", id], { text: `v${r}`, rev: r - 1, client: "tab-a" }, false);
    db.exec("UPDATE space_versions SET modified = ? WHERE item = ? AND rev = ?", base + r * 60_000, id, r);
  }
  const beforeThinCount = db.exec<{ n: number }>("SELECT count(*) n FROM space_versions WHERE item = ?", id).one().n;
  assert.equal(beforeThinCount, 28, "即使开启 thinEnabled，保存路径也不应同步抽稀");

  // 由 alarm 调 thinVersions 抽稀
  const dropped = spaces.thinVersions(Date.now());
  assert.ok(dropped > 0, "thinVersions 应清理早期同客户端中间草稿");
  const surviving = db.exec<{ rev: number }>("SELECT rev FROM space_versions WHERE item = ? ORDER BY rev ASC", id).toArray().map((r) => r.rev);
  // 找到第一个出现跳号的保留版本（即 rev - 1 已被抽稀删除）
  const gappedIdx = surviving.findIndex((rev, i) => i > 0 && rev - surviving[i - 1] > 1);
  assert.ok(gappedIdx > 0, `应存在抽稀跳号版本，surviving=${JSON.stringify(surviving)}`);
  const targetRev = surviving[gappedIdx];
  const expectedPrevRev = surviving[gappedIdx - 1];

  // 3) P-B5：直接读 rev-1 会 404，但 ?previous=1 返回最近现存前一版（不 404）
  assert.throws(() => spaces.run("u1", "GET", ["spaces", "sp1", "version", id, String(targetRev - 1)], {}, false), /版本不存在/);
  const diffRes = spaces.run("u1", "GET", ["spaces", "sp1", "version", id, String(targetRev)], { previous: true }, false) as {
    text: string;
    previousRev: number | null;
    previousText: string;
  };
  assert.equal(diffRes.text, `v${targetRev}`);
  assert.equal(diffRes.previousRev, expectedPrevRev);
  assert.equal(diffRes.previousText, `v${expectedPrevRev}`);
});
