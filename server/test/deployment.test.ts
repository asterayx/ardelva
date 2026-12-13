import assert from "node:assert/strict";
import { test } from "node:test";
import { canCreateOrg, managedServices, spacesEnabled } from "../src/org/deployment";
import type { Env } from "../src/types";
const env = (v: Partial<Env>) => v as Env;

test("creator allowlist uses exact user IDs and fails closed", () => {
  const selected = env({ ORG_CREATE: "allowlist", ORG_CREATORS: " alice ,Bob,lt-c" });
  for (const id of ["alice", "Bob", "lt-c"]) assert.ok(canCreateOrg(selected, id));
  for (const id of ["", "ali", "bob", "lt-cx", "alice@example.com"]) assert.ok(!canCreateOrg(selected, id));
  for (const mode of ["allowlist", "typo", "off"]) assert.ok(!canCreateOrg(env({ ORG_CREATE: mode }), "owner"));
  assert.ok(!canCreateOrg(env({ DEFAULT_ORG: "company" }), "owner"));
});

test("personal services remain separate unless the deployment is managed", () => {
  assert.ok(!managedServices(env({})));
  assert.ok(managedServices(env({ DEFAULT_ORG: "company" })));
  assert.ok(!managedServices(env({ DEFAULT_ORG: "company", ORG_SERVICE_MODE: "separate" })));
  assert.ok(spacesEnabled(env({})));
  assert.ok(!spacesEnabled(env({ TEAM_SPACES: "OFF" })));
});
