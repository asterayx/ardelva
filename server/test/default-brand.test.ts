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
const { Org } = await import("../src/org/org");
hooks.deregister();

function fixture(mode = "separate", demo = false, knowledgeSpace: string | null = null) {
  const user = { userId: "member", email: null, emailVerified: false, name: null };
  const org = "o-" + "a".repeat(20);
  const logo = { hash: "a".repeat(64), mime: "image/svg+xml", name: "logo.svg" };
  const publication = { rev: 1, allowPersonal: true, required: false,
    brand: normalizeBrand({ company: "Team", enabled: true, logo: { light: logo } }) };
  const state = { orgs: [{ id: org }], publication, status: 200, directoryReads: 0, settings: {} as Record<string, unknown> };
  const namespace = (fetch: (url: string, init: RequestInit) => Promise<Response>) => ({ idFromName: (id: string) => id, get: () => ({ fetch }) });
  const agent = {
    env: {
      ORG_SERVICE_MODE: mode,
      DIRECTORY: namespace(async (url, init) => {
        if (demo) {
          assert.equal(new URL(url).pathname, "/internal/demo-company");
          state.directoryReads++;
          return Response.json({id:org});
        }
        assert.equal(new URL(url).pathname, "/internal/me");
        assert.deepEqual(JSON.parse(init.body as string), { user });
        state.directoryReads++;
        return Response.json({ orgs: state.orgs });
      }),
      ORG: namespace(async (url, init) => {
        assert.equal(new Headers(init.headers).get("x-user-id"), user.userId);
        if (demo) {
          assert.equal(new Headers(init.headers).get("x-demo-read"), "1");
          return (Org.prototype as any).fetch.call(company, new Request(url,init));
        }
        if (url.endsWith("/logo/" + logo.hash)) return new Response("organization-logo");
        return Response.json(state.publication, { status: state.status });
      }),
    },
    store: { config: () => ({ settings: state.settings }), overlay: () => null },
    caller: () => user, demoVisitor: demo,
    brandLogos: { read: async () => { throw Error("Unexpected personal logo read"); } },
  };
  const company = {
    id:org, env:{DEMO_SSO:"on", ORG_SINGLE:"on"},
    kv: (key: string) => key === "knowledge.space" ? knowledgeSpace : null,
    publishedBrand:()=>state.publication,
    brandFiles:()=>({handleHTTP:async()=>new Response("organization-logo")}),
    route: (...args: unknown[]) => (Org.prototype as any).route.apply(company,args),
  };
  const request = (path:string, method="GET") => (Org.prototype as any).fetch.call(company,
    new Request("https://do/api/o/"+org+path,{method,headers:{"x-demo-read":"1"}}));
  // TypeScript private methods remain callable at runtime, as in the proxy tests.
  const resolve = (skill = false) => (UserAgent.prototype as any).defaultBrand.call(agent, skill);
  return { state, resolve, org, logo, request };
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

test("Demo exports and skills use only the designated organization's published personal-use brand", async () => {
  const f = fixture("separate", true);
  for (const skill of [false,true]) {
    const source = await f.resolve(skill);
    assert.equal(source.brand.company, "Team");
    assert.equal(new TextDecoder().decode(await source.readLogo(f.logo)), "organization-logo");
  }
  f.state.settings = {defaultBrand:"o-"+"b".repeat(20)};
  assert.equal((await f.resolve()).brand,null);
  f.state.settings = {defaultBrand:f.org};
  assert.equal((await f.resolve()).brand.company,"Team");
  f.state.publication.allowPersonal = false;
  assert.equal((await f.resolve()).brand,null);
  f.state.settings = {};
  assert.equal((await f.resolve()).brand,null);
});

test("Demo brand reads stay read-only and reject restricted publications and unpublished logos", async () => {
  const f = fixture("separate", true);
  const read = await f.request("/brand");
  assert.equal(read.status,200);
  assert.equal((await read.json()).canEdit,false);
  assert.equal((await f.request("/brand/logo/"+f.logo.hash)).status,200);
  assert.equal((await f.request("/brand/logo/"+"b".repeat(64))).status,404);
  for (const method of ["POST","PUT","PATCH","DELETE"]) {
    assert.equal((await f.request("/brand",method)).status,403);
    assert.equal((await f.request("/brand/logo",method)).status,403);
  }
  for (const change of [{allowPersonal:false},{allowPersonal:true,rev:0}]) {
    Object.assign(f.state.publication,change);
    const publication = await (await f.request("/brand")).json();
    assert.equal(publication.rev,0);
    assert.equal(publication.brand.company,undefined);
    assert.deepEqual(publication.brand.logo,{});
    assert.equal((await f.request("/brand/logo/"+f.logo.hash)).status,404);
  }
});

test("Demo reads cannot expose a private knowledge organization's brand", async () => {
  const f = fixture("separate", true, "private-space");
  assert.equal((await f.request("/brand")).status, 404);
  assert.equal((await f.request("/brand/logo/" + f.logo.hash)).status, 404);
});
