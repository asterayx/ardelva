// Local model fixture drives the real agent, authorization and analytics binding.
// It supplies only tool arguments. Every returned figure comes from SQLite.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";

export async function checkAgent(
  dev,
  { org, space, id, revision, sum, expected, managed = false, skills = [], sandbox = false, packTable },
) {
  const prompt = "请检索企业分析表，按全部交易统计行数和交易金额。";
  const uuid = () => crypto.randomUUID().toUpperCase();
  const token = uuid();
  const replies = [];
  let context = "";
  let scoped=false, firstInput;
  const note = "Sandbox-" + uuid() + ".md";
  // Pass an actual aggregate to a shared script inside the Docker sandbox.
  const extra = () => {
    const index = replies.length - 2 - skills.length;
    if (!sandbox || index < 0) return;
    const count = JSON.parse(replies[1]).data.rows[0].n;
    assert.match(String(count), /^\d+$/);
    const path = "/workspace/company-skills/" + org + "/" + skills[0].id + "/scripts/run.py";
    const code = [
      "import os, runpy",
      "assert os.getuid() != 0 and os.listdir('/sys/class/net') == ['lo']",
      "calculate = runpy.run_path(" + JSON.stringify(path) + ")['calculate']",
      'print("CHECK", calculate(' + count + "))",
    ].join("\n");
    const content = replies[2 + skills.length];
    return [
      { name: "run_python", args: { code } },
      { name: "note_create", args: { path: note, content } },
      {
        name: "table_create",
        args: { name: note, columns: [{ name: "Result", type: "text" }], rows: [{ Result: content }] },
      },
    ][index];
  };

  const llm = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
    req.setEncoding("utf8");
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
    if(scoped && !firstInput)firstInput=input;
    const skill = scoped ? undefined : skills[replies.length - 2];
    const tool = scoped ? undefined : extra();
    const request =
      [{ list: true }, { org, space, tableId: scoped ? packTable : id, query: sum }][replies.length] ?? skill ?? tool;
    const delta = request
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call_" + replies.length,
              function: {
                name: tool ? tool.name : skill ? "company_skill_load" : "company_search",
                arguments: JSON.stringify(
                  tool
                    ? tool.args
                    : skill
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
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(dev.base + "/api" + path, {
      method,
      headers: { authorization: "Bearer member", "content-type": "application/json", ...headers },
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
    for (let i = 0; i < (sandbox ? 420 : 100); ++i) {
      await wait(300);
      const conv = await call("GET", path);
      if (!conv.run && conv.messages?.length) {
        assert.equal(
          replies.length,
          2 + skills.length + (sandbox ? 3 : 0),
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
    if (sandbox) {
      const result = "CHECK " + (Number(expected.n) + 1);
      assert.ok(replies[2 + skills.length].includes(result), replies[2 + skills.length]);
      assert.ok((await call("GET", "/notes/file?path=" + note)).content.includes(result));
      const personalTable = /\/tables\/([a-z0-9]+)/.exec(replies.at(-1));
      assert.ok(personalTable, replies.at(-1));
      const rows = await call("POST", "/tables/" + personalTable[1] + "/query", {});
      assert.ok(JSON.stringify(rows).includes(result));
      assert.deepEqual(await call("POST", "/o/" + org + "/spaces/" + space + "/search", { query: note }), []);
      const preference = "旅行记录使用当地时间 " + uuid();
      await call("POST", "/memory", { content: preference, category: "偏好" });
      const memory = await call("GET", "/memory");
      assert.ok(memory.memories.some((m) => m.content === preference));
      assert.ok(!JSON.stringify(await dev.api("GET", "/memory")).includes(preference));
      const task = await call("POST", "/tasks", {
        title: "日记提醒",
        prompt: "提醒我写日记",
        schedule: { type: "once", at: Date.now() + 3000 },
      });
      for (let i = 0; i < 90; ++i) {
        await wait(500);
        const state = await call("GET", "/tasks/" + task.id);
        if (!state.enabled && state.lastRunAt) {
          const conv = await call("GET", "/conversations/" + task.convId);
          if (!conv.run && conv.messages.some((m) => m.role === "assistant" && !m.isError)) break;
        }
        assert.ok(i < 89, "scheduled conversation did not finish");
      }
      console.log("Sandbox + analytics + personal note and table + memory + scheduled conversation passed");
    }
    const audit = await dev.api("GET", "/o/" + org + "/audit");
    assert.equal(audit.filter((a) => a.action === "assistant.knowledge" && a.detail?.includes(id)).length, 2);
    if(packTable){
      scoped=true;
      // Daily chat automatically attaches today's journal, even to an explicit pack query.
      const privateMarker="private-journal-"+uuid();
      const {note:today}=await call("POST","/notes/journal",{text:privateMarker});
      for(const home of [null,{source:"home",output:"answer",note:{id:today.id,path:today.path}}]){
        firstInput=undefined;
        replies.length=0;
        const chat="/conversations/"+uuid();
        await call("POST",chat+"/send",{message:{
          id:uuid(),role:"user",text:"@易学占筮 周易",context:home,toolCalls:[],isError:false,isNote:false,createdAt:Date.now()
        }},home ? {"x-ardelva-revisions":JSON.stringify({[today.id]:today.rev})} : {});
        for(let i=0;i<100;++i){
          await wait(300);
          const conv=await call("GET",chat);
          if(!conv.run && conv.messages?.length){
            assert.equal(replies.length,2,JSON.stringify(conv.messages.map(m=>[m.role,m.text?.slice(0,150)])));
            break;
          }
          assert.ok(i<99);
        }
        assert.deepEqual(firstInput.tools.map(t=>t.function.name),["company_search"]);
        assert.ok(JSON.stringify(firstInput.messages).includes("知识包检索标记"));
        assert.ok(!JSON.stringify(firstInput.messages).includes(privateMarker));
        assert.ok(replies[0].includes(packTable) && !replies[0].includes(id));
        assert.ok(replies[1].includes(expected.sales) && replies[1].includes(expected.n));
      }
      console.log("Scoped daily chat, source evidence and table isolation passed");
      // Same model fixture and actual aggregate, this time from the space chat.
      const room="/o/"+org+"/spaces/"+space;
      firstInput=undefined;
      replies.length=0;
      const answer=await call("POST",room+"/knowledge/"+space,{scope:"current",text:prompt});
      assert.deepEqual(firstInput.tools.map(t=>t.function.name),["company_search"]);
      assert.ok(!context.includes(privateMarker));
      assert.equal(replies.length,2);
      assert.ok(replies[0].includes(packTable));
      assert.ok(replies[1].includes(expected.sales)&&replies[1].includes(expected.n));
      assert.ok(answer.sources.some(s=>s.id===packTable&&s.snapshot?.revision===revision));
      const history=await call("GET",room+"/knowledge-history");
      assert.equal(history.turns[0]?.id,answer.previous);
      assert.ok(!JSON.stringify(history).includes(privateMarker));
      console.log("Reader queried space snapshot with private, versioned history");
      return answer.previous;
    }
  } finally {
    llm.close();
    llm.closeAllConnections();
  }
}
