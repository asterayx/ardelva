import assert from "node:assert/strict";
import { test } from "node:test";
import { Snapshot, analyze } from "../src/org/analytics";
import { SpaceError } from "../src/org/spaceError";
import type { Env } from "../src/types";

const resolve = () => new Snapshot("t", "Sales", "space", "rev", false);
const binding = (respond: () => Response) =>
  ({ ANALYTICS: { fetch: async () => respond() } }) as unknown as Env;

test("分析引擎的参数、资源、超时和协议错误可区分", async () => {
  for (const [error, status] of Object.entries({
    BUSY: 429,
    TIMEOUT: 504,
    SNAPSHOT_UNAVAILABLE: 503,
    RESOURCE_LIMIT: 503,
    INVALID_QUERY: 400,
    NUMERIC_OVERFLOW: 400,
    QUERY_LIMIT: 400,
    OUTPUT_LIMIT: 400,
  })) {
    const env = binding(() => Response.json({ error }));
    await assert.rejects(analyze(env, "o", resolve, "t", "page", {}), { status, extra: { code: error } });
  }
  for (const respond of [
    () => new Response("bad gateway", { status: 502 }),
    () => Response.json({}),
    () => {
      throw Error("private runtime detail");
    },
  ]) {
    await assert.rejects(
      analyze(binding(respond), "o", resolve, "t", "page", {}),
      (e: unknown) => e instanceof SpaceError && e.status === 503 && !e.message.includes("private"),
    );
  }
});

test("分析视图报告不支持的排序和分页，拒绝过期游标和数据源", async () => {
  const env = binding(() => {
    throw Error("unexpected query");
  });
  const render = (query: object, tableId = "sales") =>
    analyze(env, "o", resolve, "t", "renderView", {
      spec: {
        version: 1,
        source: { kind: "table", tableId },
        query: { kind: "rows", ...query },
        presentation: { kind: "table" },
      },
    });
  await assert.rejects(render({}, "other"), { status: 400 });
  for (const query of [{ pageSize: 101 }, { sorts: [{ column: "price" }, { column: "date" }] }])
    await assert.rejects(render(query), {
      status: 400,
      extra: { code: "QUERY_LIMIT_EXCEEDED", path: "sorts" in query ? "query.sorts" : "query.pageSize" },
    });
  await assert.rejects(analyze(env, "o", resolve, "t", "page", { after: [], cursor: { stamp: "old" } }), {
    status: 409,
  });
  await assert.rejects(analyze(env, "o", resolve, "t", "page", { filters: [], cursor: { stamp: "old" } }), {
    status: 409,
  });
});

test("校验筛选期间失去权限时优先丢弃旧页面", async () => {
  let allowed = true;
  const env = binding(() => {
    allowed = false;
    return Response.json({ error: "INVALID_QUERY" });
  });
  const current = () => {
    if (!allowed) throw new SpaceError("没有操作权限", 403);
    return resolve();
  };
  await assert.rejects(analyze(env, "o", current, "t", "page", {}), { status: 403 });
});
