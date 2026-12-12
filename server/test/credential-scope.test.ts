import { test } from "node:test";
import assert from "node:assert/strict";
import { RetrievalHTTP } from "../src/memory/retrieval";
import type { ServiceConfig, UserConfig } from "../src/types";

test("服务借用模型密钥要求同源、同一管理方，服务自己的密钥优先", async () => {
  const org = { id: "org-a", name: "Org" };
  const config = { providers: [{ id: "P", baseURL: "https://model.example/v1", managedBy: org }] } as UserConfig;
  const service = { id: "S", baseURL: "https://model.example:443/embed", managedBy: org } as ServiceConfig;
  const key = (patch: Partial<ServiceConfig>, own = "") => RetrievalHTTP.key({ ...service, ...patch }, config,
    async k => k === "provider.P" ? "model" : own);
  assert.equal(await key({}), "model");
  assert.equal(await key({ managedBy: undefined }), "");
  assert.equal(await key({ managedBy: { ...org, id: "org-b" } }), "");
  assert.equal(await key({ baseURL: "http://model.example" }), "");
  assert.equal(await key({ baseURL: "https://model.example:8000" }), "");
  assert.equal(await key({ managedBy: undefined }, "service"), "service");
});
