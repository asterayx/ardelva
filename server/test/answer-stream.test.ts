import test from "node:test";
import assert from "node:assert/strict";
import { checkedAnswer } from "../src/org/answerStream";
import { knowledgeEffort } from "../src/org/knowledge";
import { writingSettings,writingTemplates } from "../src/notes/writing";
import { renderTemplate,nowParts } from "../src/notes/template";

test("first delta waits for authorization, later revocation never releases buffered text", async()=>{
  const ac=new AbortController(), out:string[]=[];
  let allow!:()=>void, count=0;
  const stream=checkedAnswer(ac.signal,async()=>{
    if(++count>1)throw Error("revoked");
    await new Promise<void>(r=>allow=r);
  },t=>out.push(t));
  stream.push("获");stream.push("准");
  assert.deepEqual(out,[]);
  allow();
  await new Promise(r=>setTimeout(r,5));
  assert.deepEqual(out,["获准"]);
  stream.push("secret");
  await assert.rejects(stream.finish(),/revoked/);
  stream.close();
  assert.deepEqual(out,["获准"]);
});

test("cancel during permission check drops the entire pending batch",async()=>{
  const ac=new AbortController(),out:string[]=[];
  const stream=checkedAnswer(ac.signal,async()=>{},t=>out.push(t));
  stream.push("hidden");ac.abort();
  await assert.rejects(stream.finish());
  assert.ok(stream.signal.aborted);
  stream.close();
  assert.deepEqual(out,[]);
});

test("automatic effort distinguishes direct retrieval from complex analysis",()=>{
  assert.equal(knowledgeEffort("列出项目单号和余额"),"low");
  assert.equal(knowledgeEffort("详细分析余额变化的原因"),"medium");
  assert.equal(knowledgeEffort("compare these two reports and list the differences"),"medium");
  assert.equal(knowledgeEffort("设计一套工作流"),"medium");
});

test("writing templates opt in via frontmatter, never via ordinary article text",()=>{
  for(const lang of ["zh","en"] as const){
    const templates=writingTemplates(lang);
    assert.deepEqual(templates.map(t=>writingSettings(renderTemplate(t.content,{title:"标题",date:nowParts("UTC")}).text)?.mode),
      ["web","images","minutes","long"]);
  }
  assert.equal(writingSettings("# Title\nwriting: web"),undefined);
  assert.equal(writingSettings("---\nwriting: unknown\n---"),undefined);
  assert.equal(writingSettings("---\nwriting: minutes\nopenAssistant: false\n---")?.open,false);
});
