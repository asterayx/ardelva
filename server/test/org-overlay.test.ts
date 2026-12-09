// 组织配置叠加到个人配置（src/org/overlay.ts）
// 运行：npx tsx --test test/org-overlay.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyConfig, type Provider, type ServiceConfig, type UserConfig } from "../src/protocol";
import { emptyOrgConfig, type OrgOverlay } from "../src/org/model";
import { checkOps, configOrgInfo, mergeOverlay, overlaySecretKeys, secretOrg, stripOverlay } from "../src/org/overlay";

const prov = (id: string, name = id): Provider => ({
  id, name, format: "openai", baseURL: "https://x", model: "m", maxTokens: 1000, stream: true, extraHeaders: "",
  anthropicVersion: "", authStyle: "bearer", thinkingSummary: false, effort: "", refusalFallback: false, serverWebSearch: false,
});
const svc = (id: string, kind: ServiceConfig["kind"] = "openaiEmbedding"): ServiceConfig => ({ id, name: id, kind, baseURL: "https://e", model: "e", language: "", extraHeaders: "" });

const personal = (): UserConfig => ({
  ...emptyConfig(),
  providers: [prov("MINE")], selectedProviderID: "MINE",
  services: [svc("MY-EMB")], activeServiceIDs: { embedding: "MY-EMB" },
});

const overlay = (own: boolean): OrgOverlay => ({
  orgs: [{
    id: "o-aaaaaaaaaaaaaaaaaaaa", name: "Acme", role: "member", ownProviders: own, secretKeys: ["provider.ORG-P"],
    config: { ...emptyOrgConfig(), providers: [prov("ORG-P", "Acme 模型")], services: [svc("ORG-EMB")], selectedProviderID: "ORG-P", activeServiceIDs: { embedding: "ORG-EMB" } },
  }],
});

test("没有组织：原样返回", () => {
  const p = personal();
  assert.equal(mergeOverlay(p, null), p);
  assert.equal(configOrgInfo(null), null);
});

test("允许自己的服务商：组织条目在前、只读，个人的选择不变", () => {
  const c = mergeOverlay(personal(), overlay(true));
  assert.deepEqual(c.providers.map((p) => p.id), ["ORG-P", "MINE"]);
  assert.deepEqual(c.providers[0].managedBy, { id: "o-aaaaaaaaaaaaaaaaaaaa", name: "Acme" });
  assert.equal(c.providers[1].managedBy, undefined);
  assert.equal(c.selectedProviderID, "MINE");
  assert.equal(c.activeServiceIDs.embedding, "MY-EMB");
});

test("只能用组织配置：个人条目不出现，模型和服务用组织的默认", () => {
  const c = mergeOverlay(personal(), overlay(false));
  assert.deepEqual(c.providers.map((p) => p.id), ["ORG-P"]);
  assert.deepEqual(c.services.map((s) => s.id), ["ORG-EMB"]);
  assert.equal(c.selectedProviderID, "ORG-P");
  assert.equal(c.activeServiceIDs.embedding, "ORG-EMB");
  // 预置的搜索 MCP 也不出现（它们会把搜索词发到外部服务）
  assert.deepEqual(c.mcpServers, []);
  assert.deepEqual(configOrgInfo(overlay(false)), { restricted: true, orgs: [{ id: "o-aaaaaaaaaaaaaaaaaaaa", name: "Acme" }] });
});

test("个人选的模型被删了：退回组织的默认模型", () => {
  const p = { ...personal(), selectedProviderID: "GONE" };
  assert.equal(mergeOverlay(p, overlay(true)).selectedProviderID, "ORG-P");
});

test("保存：去掉组织条目，个人条目照常修改", () => {
  const o = overlay(true);
  const p = personal();
  const merged = mergeOverlay(p, o);
  const edited: UserConfig = { ...merged, providers: [...merged.providers, prov("NEW")], selectedProviderID: "ORG-P" };
  const saved = stripOverlay(edited, p, o);
  assert.deepEqual(saved.providers.map((x) => x.id), ["MINE", "NEW"]);
  assert.equal(saved.selectedProviderID, "ORG-P");
  // 客户端改了组织条目（去掉了 managedBy）：也不会存进个人配置
  const sneaky: UserConfig = { ...merged, providers: [{ ...prov("ORG-P", "改名"), managedBy: null }, ...merged.providers.slice(1)] };
  assert.deepEqual(stripOverlay(sneaky, p, o).providers.map((x) => x.id), ["MINE"]);
});

test("只能用组织配置时保存：个人条目和个人的服务选择保持原样，选组织的条目照常保存", () => {
  const o = overlay(false);
  const p = personal();
  const merged = mergeOverlay(p, o);
  const saved = stripOverlay({ ...merged, settings: { ...merged.settings, systemPrompt: "hi" } }, p, o);
  assert.deepEqual(saved.providers.map((x) => x.id), ["MINE"]);
  assert.equal(saved.selectedProviderID, "MINE");
  assert.equal(saved.activeServiceIDs.embedding, "MY-EMB");
  assert.equal(saved.settings.systemPrompt, "hi");
  // 策略重新打开后，个人的选择恢复
  assert.equal(mergeOverlay(saved, overlay(true)).selectedProviderID, "MINE");
  // 组织有两个模型时，选另一个照常保存；选不在列表里的个人条目无效
  const o2 = overlay(false);
  o2.orgs[0].config.providers.push(prov("ORG-Q"));
  const m2 = mergeOverlay(p, o2);
  assert.equal(stripOverlay({ ...m2, selectedProviderID: "ORG-Q" }, p, o2).selectedProviderID, "ORG-Q");
  assert.equal(stripOverlay({ ...m2, selectedProviderID: "OTHER" }, p, o2).selectedProviderID, "MINE");
});

test("密钥：组织条目的 Key 属于组织", () => {
  const o = overlay(true);
  assert.equal(secretOrg(o, "provider.ORG-P"), "o-aaaaaaaaaaaaaaaaaaaa");
  assert.equal(secretOrg(o, "provider.org-p"), "o-aaaaaaaaaaaaaaaaaaaa");
  assert.equal(secretOrg(o, "provider.MINE"), null);
  assert.equal(secretOrg(null, "provider.ORG-P"), null);
  assert.deepEqual(overlaySecretKeys(o), ["provider.ORG-P"]);
});

test("修改检查：组织条目不能改；只能用组织配置时不能加自己的", () => {
  assert.equal(checkOps([{ op: "put", coll: "providers", item: { id: "NEW" } }], overlay(true)), null);
  assert.match(checkOps([{ op: "put", coll: "providers", item: { id: "org-p" } }], overlay(true))!, /组织管理/);
  assert.match(checkOps([{ op: "delete", coll: "providers", id: "ORG-P" }], overlay(true))!, /组织管理/);
  assert.match(checkOps([{ op: "put", coll: "providers", item: { id: "NEW" } }], overlay(false))!, /只使用组织配置/);
  // 选择、排序、设置不受限制
  assert.equal(checkOps([{ op: "select" }, { op: "move" }, { op: "settings" }], overlay(false)), null);
  assert.equal(checkOps([{ op: "put", coll: "providers", item: { id: "NEW" } }], null), null);
});
