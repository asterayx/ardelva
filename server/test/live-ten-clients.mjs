// Opt-in. NO_PROXY=localhost,127.0.0.1 node --use-env-proxy test/live-ten-clients.mjs
// Isolated workerd, ten distinct users, synthetic prompts only. No production accounts.
import { startDevServer } from "./embed/host.mjs";
import { createServer } from "node:http";
import assert from "node:assert/strict";

const users = Array.from({length: 10}, (_, i) => "client" + i);
const dev = await startDevServer(19036, users[0], Object.fromEntries(users.slice(1).map(k => [k, "user" + k])), "PERSONAL_STORAGE=local\n");
const calls = [];
let active = 0, peak = 0;
const relay = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const data = JSON.parse(body);
  const call = {code: body.match(/KB-\d+/)?.[0], model: data.model, capped: "max_tokens" in data || "max_completion_tokens" in data};
  calls.push(call);
  peak = Math.max(peak, ++active);
  try {
    const upstream = await fetch("https://tg.ardelva.ai" + req.url, {
      method:"POST", headers:{"content-type":"application/json"}, body,
      signal: AbortSignal.timeout(180000), redirect:"error",
    });
    call.status = upstream.status;
    res.writeHead(upstream.status, {"content-type":upstream.headers.get("content-type") || "application/json"});
    for await (const chunk of upstream.body) res.write(chunk);
    res.end();
  } catch (e) {
    call.error = e.message;
    res.writeHead(502).end();
  } finally { active--; }
});
await new Promise(r => relay.listen(0, "127.0.0.1", r));
const provider = {id:"MODEL",name:"Inkling",model:"inkling-2-small",baseURL:"http://127.0.0.1:" + relay.address().port + "/v1",
  maxTokens:0,stream:true,format:"openai",extraHeaders:"",authStyle:"xApiKey"};
async function api(token, path, data) {
  const response = await fetch(dev.base + "/api/" + path, {
    method: data ? "POST" : "GET", headers:{authorization:"Bearer " + token, "content-type":"application/json"},
    body:JSON.stringify(data), signal:AbortSignal.timeout(200000),
  });
  if (!response.ok) throw Error(path + " " + response.status + " " + (await response.text()).slice(0,120));
  return response;
}
async function run(token, i, wave) {
  const code = "KB-" + (wave * 100 + i), marker = "【完成" + code + "】";
  const [task, prompt, check] = [
    ["会议纪要", code + " 例会：小林周五提交设计稿，预算 36 万元，小李负责验收。整理成行动表，保留编号。", t => ["小林","周五","小李","36"].every(s => t.includes(s))],
    ["翻译", code + " The library will open on Friday. The pilot includes 48 readers and two schools. Keep all data in the local archive.", t => /周五|星期五|礼拜五/.test(t) && t.includes("48")],
    ["资料问答", code + " 项目：立项表批准 83 万元，采购清单已支付 27 万元，审计单冻结 12 万元。根据三份材料算出可用余额，列算式并保留项目编号。", t => t.includes("44")],
    ["改写", code + " 把以下通知改写成简洁的正式公告，保留编号和时间：大伙儿记得，今天 15:30 开始更新，最迟 16:00 结束。", t => /15[:：]30/.test(t) && /16[:：]00/.test(t)],
    ["文档", "为图书馆撰写不少于 500 个汉字的知识库管理指南，分四节，包含采集、审阅、发布和归档的案例。必须以" + marker + "结尾。", t => t.trimEnd().endsWith(marker) && (t.match(/\p{Script=Han}/gu) || []).length >= 500],
  ][i % 5];
  const result = { code, task };
  const start = Date.now();
  try {
    const response = task === "翻译" ? await api(token, "translate", {text:prompt,document:true,target:"zh",providerId:"MODEL"})
      : await api(token, "ask", {prompt,providerId:"MODEL"});
    let buffer = "", answer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const e = JSON.parse(line);
        if (e.error) throw Error(e.error);
        if (e.delta?.trim() && result.first == null) result.first = Date.now() - start;
        if (e.done) answer = e.text;
      }
    }
    result.chars = answer.length;
    result.cross = (answer.match(/KB-\d+/g) || []).some(k => k !== code);
    result.pass = check(answer) && answer.includes(code) && !result.cross;
    if (!result.pass) result.sample = answer.slice(-140);
    if (!answer || result.first == null) throw Error("Missing final text or delta");
  } catch(e) { result.error = e.message; }
  result.ms = Date.now() - start;
  return result;
}
try {
  const ids = await Promise.all(users.map(async k => {
    const {userId} = await (await api(k, "me")).json();
    await (await api(k, "config/ops", {ops:[{op:"put",coll:"providers",item:provider},{op:"select",providerID:"MODEL"}]})).json();
    return userId;
  }));
  assert.equal(new Set(ids).size, 10);
  for (let wave = 1; wave <= 3; wave++) {
    peak = 0;
    const offset = calls.length, start = Date.now();
    const rows = await Promise.all(users.map((k,i) => run(k,i,wave)));
    const upstream = calls.slice(offset);
    console.log(JSON.stringify({wave, peak, wall:Date.now()-start, rows, upstream}));
    if (peak !== 10 || rows.some(r => r.error || !r.pass) || upstream.some(c => c.capped || c.status !== 200)) process.exitCode = 1;
    if (rows.every(r => r.error)) break;
  }
} finally { relay.close(); dev.stop(); }
