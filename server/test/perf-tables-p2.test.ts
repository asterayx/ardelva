import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables";
import { makeXlsx, WorkbookCell } from "../src/export/xlsx";
import { xlsxSheets } from "../src/attach/office";
import { readZip } from "../src/attach/zip";

function makeSvc() {
  const sql = fakeSql();
  const svc = new TablesService({
    sql,
    timeZone: () => "Asia/Shanghai",
    note: (id) => (id.startsWith("NOTE-") ? { id, path: `${id}.md`, title: id } : null),
    findNote: () => null,
    searchNotes: () => [],
    changed: () => undefined,
  });
  svc.init();
  return svc;
}

test("PERF-07：Engine.findByTitle 与 commit 批量写入（>30 行跨多批 INSERT）序号连续且关联准确", () => {
  const svc = makeSvc();
  const target = svc.createTable({
    name: "客户",
    columns: [{ name: "名称", type: "text" }],
  });
  const inserted = svc.insertRows(
    target.id,
    Array.from({ length: 30 }, (_, i) => ({ 名称: `客户-${i + 1}` })),
  );
  assert.equal(inserted.length, 30);
  // 连续 seq
  for (let i = 1; i < inserted.length; i++) {
    assert.equal(inserted[i].seq, inserted[i - 1].seq + 1);
  }

  const orders = svc.createTable({
    name: "订单",
    columns: [
      { name: "单号", type: "text" },
      { name: "客户", type: "relation", target: { table: target.id } },
    ],
  });
  const relCol = orders.columns[1];
  const eng = svc.engine();
  assert.equal(svc.resolveLink(eng, relCol, "客户-15"), inserted[14].id);
  assert.equal(svc.resolveLink(eng, relCol, "  客户-30 "), inserted[29].id);
  assert.equal(svc.resolveLink(eng, relCol, "不存在"), null);
});

test("PERF-08：backlinks 直接按 SQL 过滤不污染 TablesService.cache，makeXlsx 使用 sharedStrings 显著压缩并无损往返", async () => {
  const svc = makeSvc();
  const t = svc.createTable({
    name: "项目",
    columns: [
      { name: "标题", type: "text" },
      { name: "关联笔记", type: "relation", target: { note: true } },
    ],
  });
  svc.insertRows(t.id, [
    { 标题: "P1", 关联笔记: ["NOTE-AAA"] },
    { 标题: "P2", 关联笔记: ["NOTE-BBB"] },
  ]);
  (svc as any).cache.clear();
  const bl = svc.backlinks("NOTE-AAA");
  assert.equal(bl.length, 1);
  assert.deepEqual(bl[0].rows.map((r) => r.title), ["P1"]);
  // backlinks 不应把整表缓存进内存
  assert.equal((svc as any).cache.size, 0);

  // makeXlsx 应写入 xl/sharedStrings.xml，重复字符串只存一份，并能被 xlsxSheets 无损读回
  const repeated = "华东区核心大客户标准报价条目-重复文案";
  const rows = [
    ["分类", "说明", "金额", "公式"],
    ...Array.from({ length: 120 }, (_, i) => [
      new WorkbookCell(repeated),
      repeated,
      i + 1,
      new WorkbookCell((i + 1) * 2, `C${i + 2}*2`),
    ]),
  ];
  const buf = makeXlsx([{ name: "报价", rows }], "测试导出");
  const zip = readZip(buf);
  const sstXml = await zip.text("xl/sharedStrings.xml");
  assert.ok(sstXml && sstXml.includes(repeated), "should emit xl/sharedStrings.xml");
  const sheetXml = await zip.text("xl/worksheets/sheet1.xml");
  assert.ok(sheetXml && !sheetXml.includes('t="inlineStr"'), "should reference sharedStrings instead of inlineStr");
  const parsed = await xlsxSheets(buf);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].rows.length, 121);
  assert.equal(parsed[0].rows[1][0], repeated);
  assert.equal(parsed[0].rows[120][1], repeated);
  assert.equal(parsed[0].rows[120][2], "120");
});
