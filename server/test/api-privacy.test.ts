import test from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { ApiLog, type ApiCall } from "../src/apilog";

test("API 统计不保留动态路径和异常原文，兼容旧行",()=>{
  const sql=fakeSql(), log=new ApiLog(sql);
  log.init();
  const row:ApiCall={ts:Date.now(),kind:"llm",service:"test",host:"example.test",model:null,
    path:"/private/SENSITIVE/chat/completions",error:"token=SENSITIVE",ok:false,status:0,
    method:"POST",bytesIn:0,bytesOut:0,inputTokens:null,outputTokens:null,cacheReadTokens:null,
    ttfbMs:0,durationMs:3,note:null};
  log.record(row);
  assert.doesNotMatch(JSON.stringify(sql.exec("select * from api_calls").toArray()),/SENSITIVE/);
  assert.equal(log.list({})[0].path,"/chat/completions");
  sql.exec("update api_calls set path='/SENSITIVE',error='SENSITIVE',status=429");
  assert.equal(log.list({})[0].error,"HTTP 429");
  assert.doesNotMatch(JSON.stringify([log.list({}),log.summary(0)]),/SENSITIVE/);
});

test("沙盒统计保留两种固定用途，仍过滤动态路径和外部同名路由", () => {
  const sql = fakeSql(), log = new ApiLog(sql);
  log.init();
  const row: ApiCall = {
    ts: Date.now(), kind: "sandbox", service: "test", host: "sandbox", model: null,
    method: "RUN", path: "/attachment", status: 0, ok: false, error: "SENSITIVE",
    bytesIn: 0, bytesOut: 0, inputTokens: null, outputTokens: null, cacheReadTokens: null,
    ttfbMs: 0, durationMs: 1, note: null,
  };
  for (const path of ["/attachment", "/run_python", "/SENSITIVE/attachment"]) log.record({...row, path});
  log.record({...row, kind: "other"});
  assert.deepEqual(log.list({kind:"sandbox"}).map(c=>c.path).sort(), ["/", "/attachment", "/run_python"]);
  assert.equal(log.list({kind:"other"})[0].path, "/");
  assert.doesNotMatch(JSON.stringify(sql.exec("SELECT * FROM api_calls").toArray()), /SENSITIVE/);
});
