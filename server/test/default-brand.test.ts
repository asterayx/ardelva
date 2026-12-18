import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { normalizeBrand } from "../src/notes/brand";

// Exercise the production resolver without starting a Cloudflare runtime.
const hooks = registerHooks({
  // Match Workers' compiled module import without linking WASI in Node.
  load(url, context, next) {
    if (!url.endsWith("/@evan/opus/wasm/opus.wasm")) return next(url, context);
    return {
      shortCircuit: true, format: "module",
      source: `import { readFileSync } from "node:fs";
        export default new WebAssembly.Module(readFileSync(new URL(import.meta.url)));`,
    };
  },
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers" || specifier === "cloudflare:sockets") {
      return { shortCircuit: true, url: "data:text/javascript,export class DurableObject {} export function connect(){throw Error('Unexpected socket')}" };
    }
    return next(specifier, context);
  },
});
const { UserAgent } = await import("../src/agent");
hooks.deregister();

function fixture(mode = "separate") {
  const user = { userId: "member", email: null, emailVerified: false, name: null };
  const org = "o-" + "a".repeat(20);
  const logo = { hash: "test-logo", mime: "image/svg+xml", name: "logo.svg" };
  const publication = { rev: 1, allowPersonal: true, required: false,
    brand: normalizeBrand({ company: "Team", enabled: true, logo: { light: logo } }) };
  const state = { orgs: [{ id: org }], publication, status: 200, directoryReads: 0, settings: {} as Record<string, unknown> };
  const namespace = (fetch: (url: string, init: RequestInit) => Promise<Response>) => ({ idFromName: (id: string) => id, get: () => ({ fetch }) });
  const agent = {
    env: {
      ORG_SERVICE_MODE: mode,
      DIRECTORY: namespace(async (url, init) => {
        assert.equal(new URL(url).pathname, "/internal/me");
        assert.deepEqual(JSON.parse(init.body as string), { user });
        state.directoryReads++;
        return Response.json({ orgs: state.orgs });
      }),
      ORG: namespace(async (url, init) => {
        assert.equal(new Headers(init.headers).get("x-user-id"), user.userId);
        if (url.endsWith("/logo/" + logo.hash)) return new Response("organization-logo");
        return Response.json(state.publication, { status: state.status });
      }),
    },
    store: { config: () => ({ settings: state.settings }), overlay: () => null },
    caller: () => user, demoVisitor: false,
    brandLogos: { read: async () => { throw Error("Unexpected personal logo read"); } },
  };
  // TypeScript private methods remain callable at runtime, as in the proxy tests.
  const resolve = (skill = false) => (UserAgent.prototype as any).defaultBrand.call(agent, skill);
  return { state, resolve, org, logo };
}

for (const mode of ["separate", "managed"]) {
  test(`server auto brand uses directory membership without a policy overlay (${mode})`, async () => {
    const f = fixture(mode);
    for (const skill of [false, true]) {
      const source = await f.resolve(skill);
      assert.equal(source.brand?.company, "Team");
      assert.equal(new TextDecoder().decode(await source.readLogo(f.logo)), "organization-logo");
    }
    assert.equal(f.state.directoryReads, 2);
    f.state.orgs = [];
    assert.equal((await f.resolve()).brand, null);
  });
}

test("server auto brand requires exactly one currently usable publication", async () => {
  const f = fixture();
  f.state.orgs.push({ id: "o-" + "b".repeat(20) });
  assert.equal((await f.resolve()).brand, null);
  f.state.orgs.pop();
  f.state.publication.allowPersonal = false;
  assert.equal((await f.resolve()).brand, null);
  f.state.publication.allowPersonal = true;
  f.state.status = 403;
  assert.equal((await f.resolve()).brand, null);
});

test("personal and explicit defaults do not query automatic organization candidates", async () => {
  const f = fixture();
  f.state.settings = { brand: { company: "Personal", enabled: true } };
  assert.equal((await f.resolve()).brand.company, "Personal");
  f.state.settings = { defaultBrand: "none" };
  assert.equal((await f.resolve()).brand, null);
  f.state.settings = { defaultBrand: f.org };
  assert.equal((await f.resolve()).brand.company, "Team");
  assert.equal(f.state.directoryReads, 0);
});
