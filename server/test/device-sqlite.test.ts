import { test } from "node:test";
import assert from "node:assert/strict";
import initSqlJs from "sql.js/dist/sql-asm.js";
import {
  configureSqlEngine,
  evictWarmSession,
  executeLocalCore,
  warmSessionGeneration,
  type Store,
} from "../web/lib/deviceCore";

const engine = configureSqlEngine(initSqlJs());

function fakeVaultStore(vaultName: string) {
  const data = new Map<string, unknown>();
  let sqliteReads = 0;
  let readManyCalls = 0;
  let singleReads = 0;
  let committed: { generation: unknown; pages: Uint8Array } | undefined;

  const makeStore = (): Store => ({
    vaultName,
    lastCommit: () => committed,
    async read(key) {
      singleReads++;
      if (key === "sqlite") sqliteReads++;
      return data.get(key);
    },
    async readMany(keys) {
      readManyCalls++;
      if (keys.includes("sqlite")) sqliteReads++;
      return new Map(keys.map((k) => [k, data.get(k)]));
    },
    async write(changes) {
      const nextGen = crypto.randomUUID();
      const bytes = changes.get("sqlite");
      for (const [k, v] of changes) {
        if (v == null) data.delete(k);
        else data.set(k, v);
      }
      data.set("generation", nextGen);
      if (bytes instanceof Uint8Array) {
        committed = { generation: nextGen, pages: bytes };
      }
    },
  });

  return {
    data,
    makeStore,
    stats: () => ({ sqliteReads, readManyCalls, singleReads }),
    resetStats: () => { sqliteReads = 0; readManyCalls = 0; singleReads = 0; },
  };
}

test("warm SQL.Database session: 连续读写命中内存实例不重复读取 sqlite 全量字节，跨标签页版本变更自动失效重载，失败请求不污染会话", async () => {
  const vaultName = "ardelva.library.test-warm-user";
  evictWarmSession(vaultName);
  try {
    const vault = fakeVaultStore(vaultName);

    // 1. 首次写入：冷启动读一次 sqlite（undefined），提交后建立热会话
    const save1 = await executeLocalCore(
      vault.makeStore(),
      "/notes/file",
      { method: "PUT", body: JSON.stringify({ path: "周报.md", content: "# 第一版", baseRev: 0 }) },
      "UTC",
    );
    assert.equal(save1.response.status, 200);
    const gen1 = vault.data.get("generation");
    assert.ok(typeof gen1 === "string" && gen1.length > 0);
    assert.equal(warmSessionGeneration(vaultName), gen1);
    assert.equal(vault.stats().sqliteReads, 1);

    // 2. 连续读取目录、笔记正文与再次写入：全部命中热会话，sqlite 全量读取次数保持 0！
    vault.resetStats();
    const list1 = await executeLocalCore(vault.makeStore(), "/notes", { method: "GET" }, "UTC");
    assert.equal(list1.response.status, 200);
    const file1 = await executeLocalCore(vault.makeStore(), `/notes/file?path=${encodeURIComponent("周报.md")}`, { method: "GET" }, "UTC");
    assert.equal((await file1.response.json() as { content: string }).content, "# 第一版");
    assert.equal(vault.stats().sqliteReads, 0, "warm read hits must not reload sqlite bytes");

    const save2 = await executeLocalCore(
      vault.makeStore(),
      "/notes/file",
      { method: "PUT", body: JSON.stringify({ path: "周报.md", content: "# 第二版", baseRev: 1 }) },
      "UTC",
    );
    assert.equal(save2.response.status, 200);
    assert.equal(vault.stats().sqliteReads, 0, "warm write hits must reuse in-memory SQL.Database");
    const gen2 = vault.data.get("generation");
    assert.notEqual(gen2, gen1);
    assert.equal(warmSessionGeneration(vaultName), gen2);

    // 3. 写入落盘失败（SQLite 已在内存中改写，但 IndexedDB write 抛错）：必须立即驱逐脏热会话，后续读取仍返回已提交的「# 第二版」
    const failingStore: Store = {
      ...vault.makeStore(),
      async write() {
        throw new Error("Simulated IndexedDB quota exceeded");
      },
    };
    await assert.rejects(
      executeLocalCore(
        failingStore,
        "/notes/file",
        { method: "PUT", body: JSON.stringify({ path: "周报.md", content: "# 未落盘脏数据", baseRev: 2 }) },
        "UTC",
      ),
      /quota exceeded/,
    );
    assert.equal(warmSessionGeneration(vaultName), undefined, "failed commit must evict dirty warm session");
    const fileAfterFailure = await executeLocalCore(vault.makeStore(), `/notes/file?path=${encodeURIComponent("周报.md")}`, { method: "GET" }, "UTC");
    assert.equal((await fileAfterFailure.response.json() as { content: string }).content, "# 第二版");

    // 4. 模拟另一标签页提交新版本（外部替换 sqlite 与 generation）：自动失效旧热会话并加载新数据
    const SQL = await engine;
    const externalDb = new SQL.Database(vault.data.get("sqlite") as Uint8Array);
    try {
      externalDb.run("UPDATE notes SET content = '# 来自另一标签页' WHERE path = '周报.md'");
      vault.data.set("sqlite", externalDb.export());
      vault.data.set("generation", "external-gen-3");
    } finally {
      externalDb.close();
    }
    vault.resetStats();
    const afterExternal = await executeLocalCore(vault.makeStore(), `/notes/file?path=${encodeURIComponent("周报.md")}`, { method: "GET" }, "UTC");
    assert.equal((await afterExternal.response.json() as { content: string }).content, "# 来自另一标签页");
    assert.equal(vault.stats().sqliteReads, 1, "generation mismatch must reload sqlite once");
    assert.equal(warmSessionGeneration(vaultName), "external-gen-3");
  } finally {
    evictWarmSession(vaultName);
  }
});

test("commitLocal 使用 readMany 单次批量读取所有 .table.json 定义，避免 N+1 IndexedDB 事务", async () => {
  const vaultName = "ardelva.library.test-batch-tables";
  evictWarmSession(vaultName);
  try {
    const vault = fakeVaultStore(vaultName);
    for (let i = 1; i <= 5; i++) {
      const res = await executeLocalCore(
        vault.makeStore(),
        "/tables",
        { method: "POST", body: JSON.stringify({ name: `表${i}`, columns: [{ name: "名称", type: "text" }] }) },
        "UTC",
      );
      assert.equal(res.response.status, 200);
    }
    vault.resetStats();
    const res6 = await executeLocalCore(
      vault.makeStore(),
      "/tables",
      { method: "POST", body: JSON.stringify({ name: "表6", columns: [{ name: "名称", type: "text" }] }) },
      "UTC",
    );
    assert.equal(res6.response.status, 200);
    assert.equal(vault.stats().readManyCalls, 1, "all table definitions must be read in 1 batched readMany call");
    assert.equal(vault.stats().sqliteReads, 0, "warm SQL.Database reused across table creation");
    assert.ok((vault.data.get("definitions") as string[]).length >= 6);
  } finally {
    evictWarmSession(vaultName);
  }
});
