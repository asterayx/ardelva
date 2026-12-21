import { AnswerBlocks } from "../web/lib/answerBlocks";
import test from "node:test";
import assert from "node:assert/strict";
import { checkedAnswer } from "../src/org/answerStream";
import { knowledgeEffort,evidenceLimit,relevantEnough,calibratedRerank } from "../src/org/knowledge";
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
  // 按资料作答的一般问题默认 low（high 慢一倍，答案几乎一样）
  assert.equal(knowledgeEffort("一个消费者实例挂掉后，它原来负责的分区是怎么交给组里其他实例的？"),"low");
  assert.equal(knowledgeEffort("合同要盖公章需要走什么流程？"),"low");
  for(const q of ["为什么要先加后减节点","帮我起草一份采购合同","算一下三个项目的工时合计","汇总各部门的预算"])
    assert.equal(knowledgeEffort(q),"medium",q);
});

test("calibrated rerank drops unrelated passages unless named or matched by code",()=>{
  assert.equal(calibratedRerank({model:"Qwen3-Reranker-4B",qwenTemplate:true}),true);
  assert.equal(calibratedRerank({model:"Qwen3-Reranker-4B",qwenTemplate:false}),false);
  assert.equal(calibratedRerank({model:"rerank-v3.5"}),false);
  const q="一个消费者实例挂掉后，分区怎么交给别人？";
  assert.equal(relevantEnough(q,"消息与流/Kafka 消费者组与分区再均衡",0.90),true);
  assert.equal(relevantEnough(q,"分布式/一致性哈希",0.076),true);
  assert.equal(relevantEnough(q,"渠道合作伙伴管理办法",0.0023),false);
  assert.equal(relevantEnough(q,"渠道合作伙伴管理办法",0.0023,1),true);
  assert.equal(relevantEnough("渠道合作伙伴管理办法里讲了什么分区？","渠道合作伙伴管理办法",0.001),true);
  assert.equal(relevantEnough("一致性哈希怎么迁移数据","分布式/一致性哈希",0.001),true);
  // 分数不在 0–1 之间说明不是校准过的分数，不过滤
  for(const score of [-2,7,NaN])assert.equal(relevantEnough(q,"x",score),true);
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

test("only trim the separated noise tail of high-confidence fact lookups",()=>{
  const ranked=[.98,.91,.85,.72,.03,.02,.01,0].map((score,i)=>({id:String(i),title:"来源"+i,score}));
  assert.equal(evidenceLimit("预算余额是多少？",ranked),4);
  for(const q of ["分析余额","列出所有编号","列出来源4的单号","比较五篇报告中的余额","如何预测余额"])
    assert.equal(evidenceLimit(q,ranked),8);
  for(const changes of [{id:"0"},{score:.1},{score:-1},{score:NaN}]){
    const copy=structuredClone(ranked);
    Object.assign(copy[changes.id?3:4],changes);
    assert.equal(evidenceLimit("列出余额",copy),8);
  }
});

test("streaming paragraphs survive arbitrary boundaries, CRLF, tables and nested fence markers",()=>{
  const preview=new AnswerBlocks();
  const table="|指标|数值|\r\n|---|---|\r\n|总数|7|";
  const code="````js\n\n```\n\nlet x=1;\n````";
  for(const ch of table+"\r\n\r\n"+code+"\n\n~~")preview.push(ch);
  const snapshot=preview.snapshot();
  preview.push("~\na\n\nb\n~~~\n\n中文");
  assert.deepEqual(snapshot,{blocks:[table,code],tail:"~~"});
  assert.deepEqual(preview.snapshot(),{blocks:[table,code,"~~~\na\n\nb\n~~~"],tail:"中文"});
});
