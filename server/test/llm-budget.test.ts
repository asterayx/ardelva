import assert from "node:assert/strict";
import test from "node:test";
import { estimateRequest, fitRequest, inputBudget } from "../src/llm/budget";
import { OpenAIClient } from "../src/llm/openai";
import { AnthropicClient } from "../src/llm/anthropic";
import { newMessage, type Provider } from "../src/types";

const provider = (format:Provider["format"] = "openai") => ({
  format, model:"test", baseURL:"https://example.org", extraHeaders:"",
  contextWindow:16384, maxTokens:2048, stream:false,
} as Provider);

test("mandatory evidence is never sliced, even one token over the allowance", () => {
  const p = provider();
  assert.equal(inputBudget(p),13824);
  for (const size of [7023,7024,7025]) {
    const current = newMessage("user",{text:"q",contextBlock:"x".repeat(size)});
    const fit = () => fitRequest(p,[current],{id:current.id},messages => messages,
      ([message]) => 6800 + message.contextBlock!.length);
    if (size <= 7024) assert.deepEqual(fit(), [current]);
    else assert.throws(fit, /缩小范围/);
  }
  const conflict = newMessage("user",{text:"q",contextBlock:"a".repeat(3600)+"b".repeat(3600)});
  assert.throws(()=>fitRequest(p,[conflict],{id:conflict.id},m=>m,
    ([m])=>6800+m.contextBlock!.length),/缩小范围/);
});

test("budget is recomputed after tool result and drops the whole optional group", () => {
  const block = "a".repeat(750)+"b".repeat(750)+"p".repeat(5500);
  const current = newMessage("user",{text:"q",contextBlock:block});
  const call = newMessage("assistant",{toolCalls:[{id:"t",name:"tool",arguments:"{}"}]});
  const output = newMessage("tool",{toolCallId:"t",text:"x".repeat(1200)});
  const fit = (tools:boolean) => fitRequest(provider(),tools ? [current,call,output] : [current],
    {id:current.id,recall:[0,1500]},m=>m,
    messages=>6800+messages[0].contextBlock!.length+(messages[2]?.text.length??0));
  assert.equal(fit(false)[0].contextBlock,block);
  const result=fit(true);
  assert.deepEqual(result.slice(1),[call,output]);
  assert.ok(result[0].contextBlock!.endsWith("p".repeat(5500)));
  assert.doesNotMatch(result[0].contextBlock!,/[ab]/);
  assert.equal(current.contextBlock,block);
});

test("trim only at user boundaries before the initiating question", () => {
  const old = newMessage("user",{text:"old"});
  const recent = newMessage("user",{text:"recent"});
  const trigger = newMessage("user",{text:"initiating question"});
  const additional = newMessage("user",{text:"during tool run"});
  const input=[old,newMessage("assistant",{text:"old reply"}),recent,trigger,additional];
  const fit=(count:number)=>fitRequest(provider(),input,{id:trigger.id},m=>m,
    rows=>rows.length<=count ? 100 : 20000);
  assert.deepEqual(fit(4),[recent,trigger,additional]);
  assert.deepEqual(fit(2),[trigger,additional]);
  assert.throws(()=>fit(1),/缩小范围/);
});

test("output allowance, binary charge and legacy long document", () => {
  assert.equal(inputBudget({...provider("anthropic"),maxTokens:0,contextWindow:65536}),49024);
  assert.equal(inputBudget({...provider(),maxTokens:0}),11776);
  assert.throws(()=>inputBudget({...provider(),maxTokens:16384}), /总窗口/);
  assert.throws(()=>inputBudget({...provider(),contextWindow:-1}), /总窗口/);
  const image = {messages:[{role:"user",content:[{type:"image_url", image_url:{url:"data:image/jpeg;base64,"+"a".repeat(50000)}}]}]};
  assert.ok(estimateRequest(image,true) >= 2048 && estimateRequest(image,true)<3000);
  assert.ok(estimateRequest({tools:[{type:"base64",media_type:"image/jpeg",data:"x".repeat(50000)}]},true)>50000);
  const long = {text:"甲".repeat(100000)+"TAIL-918"};
  assert.equal(fitRequest({...provider(),contextWindow:null},[],undefined,()=>long),long);
});

for (const format of ["openai","anthropic"] as const) {
  test(format + " budgets actual adapter payload, rejects too-large final body before fetch", async t => {
    const p=provider(format);
    const client=new (format==="openai" ? OpenAIClient : AnthropicClient)(p,"");
    const bodies:string[]=[];
    t.mock.method(globalThis,"fetch",async (_:string,init:RequestInit)=>{
      bodies.push(init.body as string);
      return Response.json(format==="openai" ? {choices:[{message:{content:"ok"}}]} : {content:[{type:"text",text:"ok"}]});
    });
    const question=newMessage("user",{text:"QUESTION",contextBlock:"CONTEXT",attachments:[
      {id:"a",kind:"text",filename:"a.txt",mimeType:"text/plain",textKey:"k"},
    ]});
    const opts={
      system:"SYSTEM", tools:[{name:"t",description:"TOOL",schema:{type:"object"}}],
      messages:[question],
      attachments:{text:()=>"DOCUMENT",base64:()=>undefined},
    };
    await client.complete(opts);
    for (const label of ["SYSTEM","TOOL","QUESTION","CONTEXT","DOCUMENT"]) assert.match(bodies[0],new RegExp(label));
    // Size the input to reproduce +/- 1 byte on both rendered templates.
    const extra=inputBudget(p)-Buffer.byteLength(bodies[0]);
    for (const n of [-1,0,1]) {
      const attempt=client.complete({...opts,system:"SYSTEM"+"z".repeat(extra+n)});
      if (n>0) await assert.rejects(attempt,/缩小范围/);
      else await attempt;
    }
    await assert.rejects(client.complete({...opts,tools:[{name:"t",description:"TOOL",schema:{description:"x".repeat(15000)}}]}), /缩小范围/);
    await assert.rejects(client.complete({...opts,attachments:{...opts.attachments,text:()=>"甲".repeat(5000)}}),/缩小范围/);
    await assert.rejects(client.complete({...opts,messages:[{...question,contextBlock:"甲".repeat(5000)}]}),/缩小范围/);
    assert.equal(bodies.length,3);
    assert.ok(bodies.every(b=>Buffer.byteLength(b)<=inputBudget(p)));
  });
}
