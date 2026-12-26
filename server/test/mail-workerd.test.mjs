// Runs the production mail requests with the real workerd fetch. Unit tests inject a
// dispatch stub on Node, which accepts options (redirect: "error") that workerd rejects.
// All outbound traffic is answered locally.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

let mf;
let reply;
const outbound = [];

before(async () => {
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    format: "esm",
    external: ["cloudflare:*", "node:*"],
    stdin: {
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      contents: `
        import { deliver, Rejected } from "./src/mail/delivery";
        import { prospectingTools } from "./src/mail/prospecting";
        const secret = { password: "test-secret", webhook: "" };
        const sender = { from: "sender@example.org", username: "ABCDEF1234567890", region: "us-east-1",
          configurationSet: "events", campaign: "241", tracking: false };
        const mail = { email: "person@example.org", subject: "Hi", body: "Hello", token: "abc", base: "https://mail.example.org" };
        const args = { apollo_people_search: { title: "CEO" }, apollo_enrich_person: { id: "a01" } };
        export default {
          async fetch(req) {
            const name = new URL(req.url).pathname.slice(1);
            try {
              const tool = prospectingTools(async () => "test-key").find((t) => t.name === name);
              const value = tool
                ? (await tool.run(args[name], { signal: AbortSignal.timeout(10000) })).text
                : await deliver({ ...sender, channel: name }, secret, mail);
              return Response.json({ value });
            } catch (e) {
              return Response.json({ error: e.message, rejected: e instanceof Rejected });
            }
          },
        };`,
    },
  });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      cf: false,
      modules: true,
      compatibilityDate: "2026-11-01",
      compatibilityFlags: ["nodejs_compat"],
      script: outputFiles[0].text,
      outboundService: (req) => {
        outbound.push(req.url);
        return reply();
      },
    }),
  );
});
after(() => mf?.dispose());

async function run(name, response) {
  outbound.length = 0;
  reply = response;
  const result = await (await mf.dispatchFetch("http://localhost/" + name)).json();
  return { ...result, hosts: outbound.map((url) => new URL(url).hostname) };
}

const channels = {
  gmail: "gmail.googleapis.com",
  ses: "email.us-east-1.amazonaws.com",
  smartlead: "server.smartlead.ai",
};
const tools = ["apollo_people_search", "apollo_enrich_person"];
const success = () =>
  Response.json({ id: "a01", MessageId: "a01", ok: true, upload_count: 1, people: [], person: { id: "a01" } });

test("workerd 接受邮件和 Apollo 请求的全部 fetch 选项", async () => {
  for (const [channel, host] of Object.entries(channels))
    assert.deepEqual(await run(channel, success), { value: channel === "smartlead" ? "" : "a01", hosts: [host] });
  for (const tool of tools) {
    const result = await run(tool, success);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.hosts, ["api.apollo.io"]);
  }
});

test("3xx 不跟随也不算成功：投递结果不明（不是拒绝），Apollo 报错", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    // The body looks like success, so only the status can make it fail.
    const redirect = () =>
      new Response(success().body, { status, headers: { Location: "https://elsewhere.example.org/" } });
    for (const [channel, host] of Object.entries(channels))
      assert.deepEqual(await run(channel, redirect), { error: "Uncertain delivery", rejected: false, hosts: [host] });
    for (const tool of tools)
      assert.deepEqual(await run(tool, redirect), {
        error: "Apollo HTTP " + status,
        rejected: false,
        hosts: ["api.apollo.io"],
      });
  }
});
