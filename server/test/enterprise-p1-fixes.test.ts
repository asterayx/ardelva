import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { Spaces } from "../src/org/spaces";
import { copyTables } from "../src/org/tableCopy";
import { TeamEngine } from "../src/org/teamEngine";
import { CompanySkills } from "../src/skills/company";
import { userIdFor } from "../src/oidc";
import type { Env } from "../src/types";
import type { TableMeta, TableRow } from "../src/tables/types";

function makeSpaceDb() {
  const db = fakeSql();
  db.exec(`CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','Owner','active'),('reader','Reader','active')");
  const spaces = new Spaces(db, () => {}, true);
  spaces.ensureCommon("owner");
  spaces.ensureCompanyBrand("owner");
  const common = db.exec<{ space: string }>("SELECT space FROM space_categories WHERE category='common'").one().space;
  return { db, spaces, common };
}

test("FUNC-03 copyTables: 无损物化 choiceRange 选项、剥离 sheetRange 辅助列并将跨表/混合工作簿公式转为静态值、重映射视图 merges 与 paint 行 ID", () => {
  const { db, common } = makeSpaceDb();
  const dictMeta: TableMeta = {
    id: "t000000001",
    name: "品类字典",
    description: "",
    columns: [
      { id: "c100001", name: "品类", type: "text" },
      { id: "c100002", name: "单价", type: "number" },
    ],
    views: [{ id: "v1", name: "全部", filters: [], sorts: [], hidden: [] }],
    rev: 1,
    seq: 1,
    created: 1,
    mtime: 1,
    rows: 2,
  };
  const dictRows: TableRow[] = [
    { id: "r000000001", rev: 1, seq: 1, created: 1, mtime: 1, values: { c100001: "硬件", c100002: 1200 } },
    { id: "r000000002", rev: 1, seq: 2, created: 1, mtime: 1, values: { c100001: "软件", c100002: 800 } },
  ];

  const orderMeta: TableMeta = {
    id: "t000000002",
    name: "采购单",
    description: "",
    columns: [
      { id: "c200001", name: "项目", type: "text" },
      {
        id: "c200002",
        name: "所选品类",
        type: "select",
        choiceRange: { table: "t000000001", column: "c100001", start: 1, end: 2 },
      },
      { id: "c200003", name: "品类字典 · 关联", type: "relation", target: { table: "t000000001" }, sheetRange: true },
      {
        id: "c200004",
        name: "引用单价",
        type: "formula",
        formula: "XLOOKUP({c200002}, {c200003.c100001}, {c200003.c100002})",
        format: { style: "currency", symbol: "¥", decimals: 0 },
      },
      {
        id: "c200005",
        name: "混合备注",
        type: "formula",
        formula: '""',
        mixed: true,
      },
    ],
    views: [
      {
        id: "v2",
        name: "主视图",
        filters: [],
        sorts: [],
        hidden: ["c200003"],
        merges: [{ rows: ["r000000011", "r000000012"], columns: ["c200001"] }],
        paint: {
          "r/r000000011": { fill: "#eef6f6" },
          "s/r000000012/c200002": { align: "center" },
          "c/c200004": { align: "right" },
        },
      },
    ],
    rev: 1,
    seq: 1,
    created: 1,
    mtime: 1,
    rows: 2,
  };
  const orderRows: TableRow[] = [
    {
      id: "r000000011",
      rev: 1,
      seq: 1,
      created: 1,
      mtime: 1,
      values: { c200001: "一期", c200002: "硬件", c200005: "首批到货" },
    },
    {
      id: "r000000012",
      rev: 1,
      seq: 2,
      created: 1,
      mtime: 1,
      values: { c200001: "一期", c200002: "定制服务", c200004: 500, c200005: "补充协议" },
    },
  ];

  const notices: string[] = [];
  const copiedIds = copyTables(
    db,
    "owner",
    common,
    [
      { meta: dictMeta, rows: dictRows },
      { meta: orderMeta, rows: orderRows },
    ],
    notices,
  );
  assert.equal(copiedIds.length, 2);
  assert.deepEqual(notices, ["采购单.引用单价", "采购单.混合备注"]);

  const engine = new TeamEngine(db, copiedIds[1], "owner", true);
  const visible = engine.visible()!;
  // sheetRange 辅助列已剥离
  assert.equal(visible.columns.some((c) => c.id === "c200003"), false);
  // choiceRange 选项与已有单元格值一并物化保留
  const selectCol = visible.columns.find((c) => c.id === "c200002")!;
  assert.deepEqual(
    selectCol.choices?.map((x) => x.name),
    ["硬件", "软件", "定制服务"],
  );
  // XLOOKUP 跨表公式被物化为带原货币格式的 number 列，混合列被物化为 text 列
  const priceCol = visible.columns.find((c) => c.id === "c200004")!;
  assert.equal(priceCol.type, "number");
  assert.equal(priceCol.format?.style, "currency");
  const noteCol = visible.columns.find((c) => c.id === "c200005")!;
  assert.equal(noteCol.type, "text");

  const storedRows = db
    .exec<{ id: string; data: string }>("SELECT id, data FROM space_rows WHERE item=? ORDER BY rowid", copiedIds[1])
    .toArray();
  assert.equal(storedRows.length, 2);
  assert.match(storedRows[0].id, /^r[a-z0-9]{9}$/);
  assert.equal(JSON.parse(storedRows[0].data).cells.c200004, "1200");
  assert.equal(JSON.parse(storedRows[0].data).cells.c200005, "首批到货");
  assert.equal(JSON.parse(storedRows[1].data).cells.c200004, "500");

  // 视图里的 merges 与 paint 行 ID 已同步映射为新行 ID 并通过 validMerges/validPaint 校验
  const view = visible.views[0];
  assert.deepEqual(view.merges, [{ rows: [storedRows[0].id, storedRows[1].id], columns: ["c200001"] }]);
  assert.deepEqual(view.paint?.["r/" + storedRows[0].id], { fill: "#eef6f6" });
  assert.deepEqual(view.paint?.[`s/${storedRows[1].id}/c200002`], { align: "center" });
  assert.deepEqual(view.paint?.["c/c200004"], { align: "right" });
});

test("FUNC-04 CompanySkills: 企业技能中之前选中的参考文件被删除后自动降级清理，不锁死对话", async () => {
  const kv = new Map<string, string>();
  let includeRef = true;
  const stub = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/internal/me") return Response.json({ orgs: [{ id: "o-test" }] });
      if (url.pathname === "/internal/company-skills" && !body.id) {
        return Response.json([{ org: "o-test", id: "sk-1", company: "云杉", name: "投研规范", description: "规范", brand: false }]);
      }
      if (url.pathname === "/internal/company-skills" && body.id === "sk-1") {
        return Response.json({
          skill: { org: "o-test", id: "sk-1", company: "云杉", name: "投研规范", description: "规范", brand: false },
          text: "核心投研说明正文",
          revision: includeRef ? "r1" : "r2",
          files: includeRef ? [{ path: "refs/guide.md", text: "附录细则" }] : [],
        });
      }
      return new Response("not found", { status: 404 });
    },
  };
  const ns = { idFromName: (n: string) => n, get: () => stub };
  const env = { ORG_SINGLE: "on", DIRECTORY: ns, ORG: ns } as unknown as Env;
  const store = { getKV: (k: string) => kv.get(k) ?? null, setKV: (k: string, v: string) => { kv.set(k, v); } };
  const svc = new CompanySkills(env, () => ({ userId: "u1", name: null, email: null, emailVerified: false }), store);

  const loadTool = svc.tools()[0];
  await loadTool.run({ name: "company:o-test:sk-1", file: "refs/guide.md" }, { convId: "c1" } as any);
  const firstPrompt = await svc.section("c1");
  assert.match(firstPrompt, /附录细则/);

  // 企业管理员删除了 refs/guide.md 后，下一轮对话不应抛错锁死，且自动清除失效 file 引用
  includeRef = false;
  const secondPrompt = await svc.section("c1");
  assert.match(secondPrompt, /核心投研说明正文/);
  assert.match(secondPrompt, /已被移除/);
  await assert.doesNotReject(() => svc.beforeTool("c1", "web_search"));
  assert.deepEqual(JSON.parse(kv.get("company.skills.c1")!), [{ org: "o-test", id: "sk-1" }]);
});

test("SEC-04 Demo 访客只读企业边界：Demo 访客读取企业品牌页与禁止 copyTables 不改写企业库 KV 或表数据", () => {
  const { db, spaces, common } = makeSpaceDb();
  db.exec("DELETE FROM kv WHERE key='company.brand.page'");
  const page = spaces.companyBrandPage("demo-viewer", true, true, false);
  assert.ok(page.id);
  assert.equal(page.canCreate, false);
  // Demo 访客访问不得写入企业库 kv
  assert.equal(db.exec("SELECT 1 FROM kv WHERE key='company.brand.page'").toArray().length, 0);
  // Demo 访客即使伪造 internalCopy 标志也不得执行 copyTables
  assert.throws(
    () => spaces.run("demo-viewer", "POST", ["spaces", common, "copyTables"], { snapshots: [] }, false, true, true, undefined, true),
    { status: 403 },
  );
});

test("SEC-07 userIdFor: <= 61 字符短 sub 保持 100% 向后兼容，> 61 字符长 sub 附加 SHA-256 指纹杜绝前缀截断碰撞", async () => {
  const env = {} as Env;
  assert.equal(await userIdFor(env, "google-oauth2|10987654321"), "lt-google-oauth2_10987654321");
  const prefix = "arn:aws:iam::123456789012:saml-provider/CorporateIdP:user-department-";
  const userA = await userIdFor(env, prefix + "alice@example.com");
  const userB = await userIdFor(env, prefix + "bob@example.com");
  assert.equal(userA.length, 64);
  assert.equal(userB.length, 64);
  assert.notEqual(userA, userB);
  assert.match(userA, /^lt-[A-Za-z0-9_.-]{1,61}$/);
});
