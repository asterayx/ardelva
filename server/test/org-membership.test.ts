import { test } from "node:test";
import assert from "node:assert/strict";
import { Membership } from "../src/org/membership";
import { emptyOrgConfig, type OrgOverlay } from "../src/org/model";
import { emptyConfig, type Env } from "../src/types";

function fixture() {
  const user = { userId: "member", email: null, name: null, emailVerified: false };
  const summary = { id: "org", role: "member", name: "Team" } as const;
  const entry = { ...summary, configRev: 7, ownProviders: false, secretKeys: ["provider.A"],
    config: { ...emptyOrgConfig(), providers: [{ id: "A" }] } };
  let overlay: OrgOverlay | null = null;
  let writes = 0;
  const source = {
    read: async (): Promise<unknown> => ({ entry }),
    key: async (request: unknown) => {
      assert.deepEqual(request, { userId: "member", key: "provider.A", rev: 7, managedPersonal: true });
      return Response.json({ value: "secret" });
    },
  };
  const stub = {
    idFromName: (id: string) => id,
    get: () => ({
      async fetch(url: string, options: { body: string }) {
        switch (new URL(url).pathname) {
          case "/internal/me": return Response.json({ orgs: [summary], invites: [], canCreate: false });
          case "/internal/overlay":
            assert.deepEqual(JSON.parse(options.body), {userId:"member", managedPersonal:true});
            return Response.json(await source.read());
          case "/internal/secrets": return source.key(JSON.parse(options.body));
          default: throw new Error("Unexpected request");
        }
      },
    }),
  };
  const membership = new Membership({ ORG: stub, DIRECTORY: stub, ORG_SERVICE_MODE: "managed" } as unknown as Env,
    { overlay: () => overlay, setOverlay: o => { overlay = o; }, personalConfig: emptyConfig },
    () => user.userId, () => user, () => { writes++; });
  return { membership, source, entry, overlay: () => overlay, writes: () => writes };
}

test("刷新期间收到政策变化必须重读，只提交最后一次结果", async () => {
  const f = fixture();
  let reads = 0;
  f.source.read = async () => {
    if (++reads === 1) {
      void f.membership.refresh("org");
      return { entry: { ...f.entry, ownProviders: true } };
    }
    return { entry: f.entry };
  };
  await Promise.all([f.membership.ensure(), f.membership.ensure()]);
  assert.equal(reads, 2);
  assert.equal(f.writes(), 1);
  assert.equal(f.overlay()?.orgs[0].ownProviders, false);
});

test("组织返回缺字段时保留原策略并返回 503，显式退组后才清除", async t => {
  t.mock.method(console, "error", () => {});
  const f = fixture();
  await f.membership.ensure();
  f.source.read = async () => ({});
  await assert.rejects(f.membership.refresh("org"), { status: 503 });
  assert.equal(f.overlay()?.orgs[0].ownProviders, false);
  f.source.read = async () => ({ entry: null });
  await f.membership.ensure();
  assert.equal(f.overlay(), null);
});

test("组织密钥按需读取，通知尚未送达也不会复用旧密钥", async () => {
  const f = fixture();
  await f.membership.ensure();
  assert.equal(await f.membership.secret("provider.personal"), null);
  assert.equal(await f.membership.secret("provider.A"), "secret");
  f.source.key = async () => Response.json({ error: "removed" }, { status: 403 });
  await assert.rejects(f.membership.secret("provider.A"), { status: 403 });
  f.source.read = async () => ({ entry: null });
  await f.membership.ensure();
  assert.equal(f.overlay(), null);
});

test("读取密钥期间组织配置已变化，丢弃在途响应", async () => {
  const f = fixture();
  await f.membership.ensure();
  f.source.key = async () => {
    f.source.read = async () => ({ entry: { ...f.entry, configRev: 8 } });
    await f.membership.refresh("org");
    return Response.json({ value: "obsolete" });
  };
  await assert.rejects(f.membership.secret("provider.A"), { status: 409 });
});
