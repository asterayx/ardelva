import { test } from "node:test";
import assert from "node:assert/strict";
import { applyOps, obsoleteSecrets, publicConfig } from "../src/configsync";
import { emptyConfig } from "../src/protocol";

const p = (id: string, name: string) => ({ id, name } as any);

test("put 新增、同 id 覆盖、id 统一大写", () => {
  let c = applyOps(emptyConfig(), [{ op: "put", coll: "providers", item: p("a-1", "A") }]).config;
  c = applyOps(c, [{ op: "put", coll: "providers", item: p("A-1", "A2") }, { op: "put", coll: "providers", item: p("B", "B") }]).config;
  assert.deepEqual(c.providers.map((x) => [x.id, x.name]), [["A-1", "A2"], ["B", "B"]]);
});

test("delete 清掉密钥、当前选择和启用的服务", () => {
  const base = { ...emptyConfig(), providers: [p("A", "A"), p("B", "B")], selectedProviderID: "A",
    services: [p("S", "S")], activeServiceIDs: { search: "S" } } as any;
  const r = applyOps(base, [{ op: "delete", coll: "providers", id: "a" }, { op: "delete", coll: "services", id: "S" }]);
  assert.equal(r.config.selectedProviderID, "B");
  assert.deepEqual(r.config.activeServiceIDs, {});
  assert.deepEqual(r.deletedSecrets, ["provider.A", "service.S"]);
});

test("settings 按字段合并，时区由服务端维护", () => {
  const base = { ...emptyConfig(), settings: { ...emptyConfig().settings, timeZone: "Asia/Shanghai", maxSteps: 20 } };
  const c = applyOps(base, [{ op: "settings", patch: { systemPrompt: "x", timeZone: "UTC" } }]).config;
  assert.equal(c.settings.systemPrompt, "x");
  assert.equal(c.settings.maxSteps, 20);
  assert.equal(c.settings.timeZone, "Asia/Shanghai");
});

test("move 排序，没列出的条目排在后面", () => {
  const base = { ...emptyConfig(), mcpServers: [p("A", ""), p("B", ""), p("C", "")] } as any;
  const c = applyOps(base, [{ op: "move", coll: "mcpServers", ids: ["C", "A"] }]).config;
  assert.deepEqual(c.mcpServers.map((x) => x.id), ["C", "A", "B"]);
});

test("非法操作报错，不改原配置；publicConfig 去掉设备工具", () => {
  const base = { ...emptyConfig(), clientTools: [{ name: "t", description: "", schema: {} }] };
  const r = applyOps(base, [{ op: "put", coll: "nope", item: p("A", "") } as any, { op: "put", coll: "providers", item: { name: "无 id" } } as any]);
  assert.equal(r.errors.length, 2);
  assert.equal(base.providers.length, 0);
  assert.equal(publicConfig(base).clientTools, undefined);
});

test("更换模型服务地址清除旧密钥，同一地址更换模型保留密钥", () => {
  const baseURL = "https://service.example/v1";
  const base = { ...emptyConfig(), providers: [{ ...p("A","A"), baseURL }] };
  const change = (url: string) => applyOps(base, [{ op:"put", coll:"providers", item: { id:"A", model:"new", baseURL:url } }]).deletedSecrets;
  assert.deepEqual(change(baseURL + "/"), []);
  assert.deepEqual(change(baseURL + "/different"), ["provider.A"]);
  assert.deepEqual(change("https://other.example/v1"), ["provider.A"]);
});

test("组织配置隐藏请求头，改址清理服务、工具和 MCP 密钥", () => {
  const next = emptyConfig();
  const base = emptyConfig();
  const keys = [];
  for (const [coll, field, prefix] of [
    ["services", "baseURL", "service"], ["providers", "baseURL", "provider"],
    ["mcpServers", "url", "mcp"], ["customTools", "urlTemplate", "tool"],
  ] as const) {
    const header = field === "baseURL" ? "extraHeaders" : "headers";
    const item = { ...p("A","test"), [field]: "https://old.invalid", [header]: "X-Test: placeholder" };
    base[coll].push(item);
    next[coll].push({ ...item, [field]: "https://new.invalid" });
    const key = prefix + ".A";
    keys.push(key);
    assert.deepEqual(applyOps(base, [{op:"put",coll,item:next[coll][0] as any}]).deletedSecrets, [key]);
    next[coll][0].managedBy = {id:"org",name:"example"};
  }
  assert.deepEqual(obsoleteSecrets(base,next).sort(),keys.sort());
  assert.ok(!JSON.stringify(publicConfig(next)).includes("placeholder"));
  assert.ok(JSON.stringify(next).includes("placeholder"));
  assert.ok(JSON.stringify(publicConfig(base)).includes("placeholder"));
});
