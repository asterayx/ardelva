// Local model fixture drives the real agent, authorization and analytics binding.
// It supplies only tool arguments. Every returned figure comes from SQLite.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";

export async function checkAgent(
  dev,
  { org, space, id, revision, sum, expected, managed = false, skills = [] },
) {
  const prompt = "请检索企业分析表，按全部交易统计行数和交易金额。";
  const uuid = () => crypto.randomUUID().toUpperCase();
  const token = uuid();
  const replies = [];
  let context = "";
  const llm = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
    let buf = "";
    for await (const chunk of req) buf += chunk;
    const input = JSON.parse(buf);
    if (!input.stream)
      return res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: '{"operations":[]}' }, finish_reason: "stop" }],
        }),
      );
    const last = input.messages.at(-1);
    if (last.role === "tool") replies.push(last.content);
    context = JSON.stringify(input.messages);
    const skill = skills[replies.length - 2];
    const request = [{ list: true }, { org, space, tableId: id, query: sum }][replies.length] ?? skill;
    const delta = request
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call_" + replies.length,
              function: {
                name: skill ? "company_skill_load" : "company_search",
                arguments: JSON.stringify(
                  skill
                    ? { name: "company:" + org + ":" + skill.id, file: "scripts/run.py" }
                    : { query: prompt, analytics: JSON.stringify(request) },
                ),
              },
            },
          ],
        }
      : { content: "已查询。" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const choice of [{ delta }, { delta: {}, finish_reason: request ? "tool_calls" : "stop" }])
      res.write("data: " + JSON.stringify({ choices: [choice] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => llm.listen(0, "127.0.0.1", resolve));
  const call = async (method, path, body) => {
    const r = await fetch(dev.base + "/api" + path, {
      method,
      headers: { authorization: "Bearer member", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.ok(r.ok, r.ok ? "" : await r.text());
    return r.json();
  };
  try {
    const { config } = await call("GET", "/config");
    const pid = uuid();
    const provider = {
      id: pid,
      name: "Local",
      format: "openai",
      baseURL: "http://127.0.0.1:" + llm.address().port + "/v1",
      model: "mock",
      maxTokens: 1000,
      stream: true,
      extraHeaders: "",
      anthropicVersion: "",
      authStyle: "xApiKey",
      thinkingSummary: false,
      effort: "",
      refusalFallback: false,
      serverWebSearch: false,
    };
    if (managed) {
      await dev.api("POST", "/o/" + org + "/config/ops", {
        baseRev: 0,
        ops: [
          { op: "put", coll: "providers", item: provider },
          { op: "select", providerID: pid },
        ],
        secrets: { ["provider." + pid]: token },
      });
      const { config: visible } = await call("GET", "/config");
      assert.ok(visible.providers.some((p) => p.id === pid && p.managedBy?.id === org));
      await call("POST", "/config/ops", { ops: [{ op: "select", providerID: pid }] });
    } else
      await call("PUT", "/config", {
        config: { ...config, providers: [provider], selectedProviderID: pid },
        secrets: { ["provider." + pid]: token },
      });
    const path = "/conversations/" + uuid();
    await call("POST", path + "/send", {
      message: {
        id: uuid(),
        role: "user",
        text: prompt,
        toolCalls: [],
        isError: false,
        isNote: false,
        createdAt: Date.now(),
      },
    });
    let done = false;
    for (let i = 0; i < 100; ++i) {
      await wait(300);
      const conv = await call("GET", path);
      if (!conv.run && conv.messages?.length) {
        assert.equal(
          replies.length,
          2 + skills.length,
          JSON.stringify(conv.messages.map((m) => [m.role, m.text?.slice(0, 200)])),
        );
        done = true;
        break;
      }
    }
    assert.ok(done, "agent run did not finish");
    assert.ok(replies[0]?.includes(id), JSON.stringify(replies));
    assert.ok(replies[1]?.includes(revision), JSON.stringify(replies));
    assert.ok(replies[1].includes(expected.sales) && replies[1].includes(expected.n));
    assert.ok(!replies[1].includes('"cost"'));
    for (const [i, skill] of skills.entries()) {
      assert.ok(replies[i + 2].includes("company:" + org + ":" + skill.id), replies[i + 2]);
      assert.ok(context.includes(skill.marker), "missing script from " + skill.id);
    }
    const audit = await dev.api("GET", "/o/" + org + "/audit");
    assert.equal(audit.filter((a) => a.action === "assistant.knowledge" && a.detail?.includes(id)).length, 2);
  } finally {
    llm.close();
    llm.closeAllConnections();
  }
}
