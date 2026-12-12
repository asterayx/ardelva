import { test } from "node:test";
import assert from "node:assert/strict";
import { lazyToolService } from "../src/lazyService";
import { TablesService } from "../src/tables";
import { fakeSql } from "./memory-helpers";
import type { ToolContext } from "../src/tool";

test("空账号仅列工具不建库，实际调用会初始化，失败可重试，初始化后参与后台维护", async () => {
  let attempts = 0;
  const get = lazyToolService(() => ({
    init() { if (++attempts === 1) throw new Error("busy"); },
    tools() { return [{ name: "create", schema: {}, description: "", where: "server" as const, run: async () => ({ text: "ok" }) }]; },
  }), () => false);
  const tool = get.tools()[0];
  assert.equal(attempts, 0);
  assert.equal(get.existing(), undefined);
  await assert.rejects(tool.run!({}, {} as ToolContext), /busy/);
  assert.equal((await tool.run!({}, {} as ToolContext)).text, "ok");
  assert.equal(get.existing(), get());
  assert.equal(attempts, 2);
});

test("已有数据的服务无需打开页面即可参与后台维护", () => {
  let initialized = false;
  const get = lazyToolService(() => ({ init() { initialized = true; }, tools: () => [] }), () => true);
  assert.ok(get.existing());
  assert.ok(initialized);
});

test("新账号列工具时不查表，首次创建后重新列出目录", async () => {
  const sql = fakeSql();
  const tables = lazyToolService(() => new TablesService({
    sql, changed() {}, timeZone: () => "Asia/Shanghai",
    note: () => null, findNote: () => null, searchNotes: () => [],
  }), () => sql.exec("PRAGMA table_info(tbl_tables)").toArray().length > 0);
  const tools = tables.tools();
  assert.match(tools.find(t => t.name === "table_list")!.description, /还没有表格/);
  assert.equal(tables.existing(), undefined);
  await tools.find(t => t.name === "table_create")!.run!({
    name: "书单", columns: [{ name: "书名", type: "text" }],
  }, {} as ToolContext);
  assert.match(tables.tools().find(t => t.name === "table_list")!.description, /书单/);
});
