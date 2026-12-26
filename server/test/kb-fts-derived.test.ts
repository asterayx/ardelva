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
