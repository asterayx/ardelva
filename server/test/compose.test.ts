import {test} from "node:test";
import assert from "node:assert/strict";
import {newMessage} from "../src/types";
import {readPages} from "../src/llm/pages";
import type {LLMClient} from "../src/llm/core";
import {article,chunks,editions,translations,checkedPage,translatePage,minutes,longForm} from "../web/lib/compose";

function pages(n=12){
  const files=Array.from({length:n},(_,i)=>({kind:"image" as const,id:String(i),filename:i+".png",mimeType:"image/png",fileKey:String(i)}));
  return {system:"",messages:[newMessage("user",{text:"read",attachments:files})],tools:[],attachments:{base64:()=>"data",text:()=>undefined}};
}
test("12 pictures: retry only malformed batch, keep order and source, record progress and usage",async()=>{
  const request=pages(),progress:number[]=[];
  let calls=0;
  const client:LLMClient={async complete(o){
    const files=o.messages[0].attachments!;
    const rows=files.map(f=>({page:Number(f.id)+1,text:f.filename}));
    if(++calls===2)rows.reverse();
    return {text:JSON.stringify(rows),toolCalls:[],reasoning:"",usage:{input:4,output:2}};
  }};
  const r=await readPages(client,request,n=>progress.push(n));
  assert.deepEqual(progress,[0,4,6,8,12]);
  assert.deepEqual(r.pageUsage,{input:20,output:10});
  assert.deepEqual(JSON.parse(r.messages[0].text.split("\n").at(-1)!).map((p:{page:number})=>p.page),Array.from({length:12},(_,i)=>i+1));
  assert.equal(request.messages[0].attachments?.length,12);
});
test("missing files and unreadable pages fail closed, permissions do not retry",async()=>{
  let calls=0;
  const client={async complete(){calls++;throw Object.assign(Error("forbidden"),{status:403})}};
  await assert.rejects(readPages(client,{...pages(),attachments:undefined}),/第 1 页/);
  await assert.rejects(readPages(client,pages(61)),/60/);
  await assert.rejects(readPages(client,pages()),/forbidden/);
  assert.equal(calls,1);
  await assert.rejects(readPages({async complete(){return {text:"[]",reasoning:"",toolCalls:[]}}},pages()),/第 1 页/);
});
test("reader removes duplicate navigation and preserves a long paragraph including Unicode",()=>{
  const s="[Menu](https://example.org)\n".repeat(3)+"# Mars\n\n[Wind](https://test/#wind)\n\n## Wind\n\nA gust\n\nA storm\n\nKeep Exploring\nfooter";
  assert.equal(article(s),"# Mars\n\n## Wind\n\nA gust\n\nA storm");
  const raw="a".repeat(2399)+"🌎"+"红".repeat(3800);
  const parts=chunks(raw);
  assert.equal(parts.join(""),raw);
  assert.ok(parts.every(x=>x.length<=2400&&!/[\uD800-\uDBFF]$/.test(x)));
  assert.throws(()=>translations(["a","b"],'["甲"]'),/漏译/);
});
test("12 pages in 3 editions: escape SVG, preserve figures and refuse incomplete pairs",async()=>{
  const en=checkedPage({title:"Sun",before:["Summer"],after:["Wind"],figure:{title:"<script>",unit:"v",rows:[["Coast","39"]]}});
  const zh=await translatePage(en,async()=>JSON.stringify(["太阳","夏天","风","图","单位","海岸","四十"]));
  assert.equal(zh.figure!.rows[0][1],"39");
  const {docs,figures}=editions(Array(12).fill({en,zh}),12);
  assert.equal(figures.length,36);
  for(const f of figures){assert.doesNotMatch(f.body,/<script>/);assert.match(f.body,/>39</);}
  for(const doc of docs)assert.equal(doc.body.match(/figures\//g)?.length,12);
  assert.doesNotMatch(docs[1].body,/夏天/);
  assert.doesNotMatch(docs[2].body,/Summer/);
  assert.throws(()=>editions([{en,zh}],12),/缺页/);
  assert.throws(()=>editions([{en,zh:{...zh,after:[]}}],1),/未对齐/);
});
test("minutes independently review the draft against all user turns",async()=>{
  const qs:string[]=[];
  const result=await minutes([{user:"周四",answer:"好"},{user:"改为周五",answer:"好"}],async p=>{qs.push(p);return qs.length===1?"草稿":"复核版"});
  assert.equal(qs.length,2);
  for(const s of ["草稿","周四","改为周五"])assert.ok(qs[1].includes(s));
  assert.equal(result.docs[0].body,"复核版");
});
test("short chapters continue independently, persistent shortfall rejects the draft",async()=>{
  const write=(n:number)=>longForm("示例",2,50,async q=>q.startsWith("为主题")?'["甲","乙"]':"文".repeat(n),()=>{});
  const doc=await write(25);
  assert.equal(doc.docs[0].body.match(/文/g)?.length,100);
  await assert.rejects(write(10),/第 1 节字数不足/);
});
