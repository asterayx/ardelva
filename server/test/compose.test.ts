import {test} from "node:test";
import assert from "node:assert/strict";
import {newMessage} from "../src/types";
import {readPages} from "../src/llm/pages";
import type {LLMClient} from "../src/llm/core";
import {shieldImages,article,chunks,paragraphs,verbatim,editions,translations,checkedPage,translatePage,minutes,longForm} from "../web/lib/compose";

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
  assert.deepEqual(progress,[0,4,8,10,12]);
  assert.deepEqual(r.pageUsage,{input:20,output:10});
  assert.deepEqual(JSON.parse(r.messages[0].text.split("\n").at(-1)!).map((p:{page:number})=>p.page),Array.from({length:12},(_,i)=>i+1));
  assert.equal(request.messages[0].attachments?.length,12);
});
test("追加图片后只识别新增页，缓存按文件匹配且不重复计费", async () => {
  const request = {...pages(11), pageCache: new Map<string, string>()};
  const calls: string[][] = [];
  const client: LLMClient = {async complete(o) {
    const files = o.messages[0].attachments!;
    calls.push(files.map(f => f.filename));
    const numbers = o.messages[0].text.split(": ").at(-1)!.split(", ").map(Number);
    const rows = files.map((f, i) => ({page: numbers[i], text: f.filename}));
    return {text: JSON.stringify(rows), toolCalls: [], reasoning: "", usage: {input: 4, output: 2}};
  }};
  await readPages(client, request);
  const next = {...pages(12), pageCache: request.pageCache};
  const files = next.messages[0].attachments!;
  files.unshift(files.pop()!);
  const progress: number[] = [];
  const r = await readPages(client, next, n => progress.push(n));
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.at(-1), ["11.png"]);
  assert.deepEqual(progress, [11, 12]);
  assert.deepEqual(r.pageUsage, {input: 4, output: 2});
  const evidence = JSON.parse(r.messages[0].text.split("\n").at(-1)!);
  assert.deepEqual(evidence, files.map((f, i) => ({file: f.filename, text: f.filename, page: i + 1})));
});
test("missing files and unreadable pages fail closed, permissions do not retry",async()=>{
  let calls=0;
  const client={async complete(){calls++;throw Object.assign(Error("forbidden"),{status:403})}};
  await assert.rejects(readPages(client,{...pages(),attachments:undefined}),/第 1 页/);
  await assert.rejects(readPages(client,pages(61)),/60/);
  await assert.rejects(readPages(client,pages()),/forbidden/);
  assert.equal(calls,3); // three concurrent batches, no retry
  await assert.rejects(readPages({async complete(){return {text:"[]",reasoning:"",toolCalls:[]}}},pages()),/第 1 页/);
});
test("lazy ensureBase64/releaseBase64 bounds peak in-memory image payloads and fails closed on missing blobs", async () => {
  const live = new Map<string, number>();
  let peak = 0;
  const req = pages(24);
  req.attachments = {
    base64: (k) => (live.has(k) ? `b64-${k}` : undefined),
    text: () => undefined,
    ensureBase64: async (keys) => {
      for (const k of keys) live.set(k, (live.get(k) ?? 0) + 1);
      peak = Math.max(peak, live.size);
    },
    releaseBase64: (keys) => {
      for (const k of keys) {
        const next = (live.get(k) ?? 0) - 1;
        if (next <= 0) live.delete(k);
        else live.set(k, next);
      }
    },
  };
  const client: LLMClient = {
    async complete(o) {
      await new Promise((r) => setTimeout(r, 5));
      const files = o.messages[0].attachments!;
      for (const f of files) assert.equal(o.attachments?.base64(f.fileKey!), `b64-${f.fileKey}`);
      return { text: JSON.stringify(files.map((f) => ({ page: Number(f.id) + 1, text: f.filename }))), toolCalls: [], reasoning: "" };
    },
  };
  const out = await readPages(client, req);
  assert.ok(peak <= 12, `expected peak <= 12 images in memory, got ${peak}`);
  assert.equal(live.size, 0, "all ephemeral image Base64 payloads must be released after batch completion");
  assert.equal(JSON.parse(out.messages[0].text.split("\n").at(-1)!).length, 24);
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
test("code blocks, images and display formulas stay whole and are not sent for translation",()=>{
  const code="```python\ndef f():\n\n    return 1\n```";
  const text=["# Title","Prose one",code,"![fig](https://a.b/x.png)","$$a=b$$","Prose two"].join("\n\n");
  assert.deepEqual(paragraphs(text),["# Title","Prose one",code,"![fig](https://a.b/x.png)","$$a=b$$","Prose two"]);
  assert.deepEqual(paragraphs(text).map(verbatim),[false,false,true,true,true,false]);
  const long="```\n"+"x = 1\n\n".repeat(600)+"```";
  assert.deepEqual(chunks("Intro\n\n"+long+"\n\nEnd"),["Intro",long,"End"]);
  assert.equal(verbatim("See ![fig](https://a.b/x.png) above"),false);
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

test("代码块在去导航、截尾、去重复标题、压缩空行时逐字保留（#173 评审 R2）",()=>{
  const code="```\nRun\nDoSomething()\n\n\n\nFurther Reading\n## Run\n```";
  const md=["# Doc","## Run",code,"Text","x","x","x","x","x","x","x","x","Further Reading","footer"].join("\n\n");
  const out=article(md);
  assert.ok(out.includes(code),out);
  assert.ok(!out.includes("footer"),out);
  // 代码块外面还是照常去掉和标题同名的行
  assert.equal(article("# A\n\n## Run\n\nRun\n\nbody"),"# A\n\n## Run\n\nbody");
});
test("正文里的图片换成记号送去翻译，译完原样换回，记号丢了补在段末（#173 评审 R2、R3）",()=>{
  const s=shieldImages("See ![a](https://e.org/1.png) and ![b](https://e.org/2.png) here");
  assert.equal(s.text,"See ⟦图1⟧ and ⟦图2⟧ here");
  assert.equal(s.restore("见 ⟦图1⟧ 和 ⟦ 图2 ⟧"),"见 ![a](https://e.org/1.png) 和 ![b](https://e.org/2.png)");
  assert.equal(s.restore("只剩 ⟦图2⟧"),"只剩 ![b](https://e.org/2.png) ![a](https://e.org/1.png)");
  assert.equal(shieldImages("no image").restore("没有图"),"没有图");
});

// 和网页翻译同样的流程：分段、保护图片、（原样）翻译、还原、拼接
function pipeline(text:string,translate=(s:string)=>s){
  const sent:string[]=[],out:string[]=[];
  for (const part of chunks(article(text))) {
    const items=paragraphs(part),shields=items.filter(s=>!verbatim(s)).map(shieldImages);
    sent.push(...shields.map(s=>s.text));
    let n=0;
    out.push(...items.map(s=>verbatim(s)?s:shields[n++].restore(translate(shields[n-1].text))));
  }
  return {sent,body:out.join("\n\n")};
}

test("code fences touching prose are split out on their own and never sent to the model (PR #173 R8)",()=>{
  for (const text of ["Intro\n```\nRun\n```\nEnd","Intro\n\n```\nRun\n```\nEnd","Intro\n```\nRun\n```\n\nEnd"]) {
    assert.deepEqual(paragraphs(article(text)),["Intro","```\nRun\n```","End"],text);
    const {sent,body}=pipeline(text,s=>"译"+s);
    assert.deepEqual(sent,["Intro","End"],text);
    assert.equal(body,"译Intro\n\n```\nRun\n```\n\n译End");
  }
});

test("a long paragraph is never cut inside an image (PR #173 R9)",async()=>{
  const {fromMarkdown}=await import("mdast-util-from-markdown");
  const text="中".repeat(2385)+"![Fig](https://example.org/figure.png)图注";
  for (const part of chunks(text)) assert.ok(!/!\[[^\]]*$|\]\([^)]*$/.test(part),part.slice(-40));
  const {body}=pipeline(text);
  const images:{url:string}[]=[],texts:string[]=[];
  const walk=(n:any)=>{if(n.type==="image")images.push(n),texts.push("<img>");else if(n.type==="text")texts.push(n.value);n.children?.forEach(walk);};
  walk(fromMarkdown(body));
  assert.equal(images.length,1);
  assert.equal(images[0].url,"https://example.org/figure.png");
  const all=texts.join("");
  assert.ok(all.indexOf("<img>")<all.indexOf("图注"));
});

test("bounded OCR workers preserve page order despite late batches", async () => {
  let active = 0, peak = 0;
  const request = pages(20);
  const first = Promise.withResolvers<void>();
  const result = await readPages({async complete(o) {
    const files = o.messages[0].attachments!;
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    if (files[0].id === "0") await first.promise;
    if (files[0].id === "16") first.resolve();
    active--;
    return {text: JSON.stringify(files.map(f => ({page:Number(f.id)+1,text:f.filename}))),toolCalls:[],reasoning:""};
  }}, request);
  assert.equal(peak,3);
  const rows = JSON.parse(result.messages[0].text.split("\n").at(-1)!);
  assert.deepEqual(rows.map((r:{text:string})=>r.text), request.messages[0].attachments!.map(f=>f.filename));
});

test("OCR fatal errors cancel siblings without starting queued work or writing late results", async () => {
  const cache = new Map<string,string>();
  const signals: AbortSignal[] = [];
  const gate = Promise.withResolvers<void>();
  await assert.rejects(readPages({async complete(o) {
    signals.push(o.signal!);
    if (signals.length === 1) throw Object.assign(Error("denied"), {status:403});
    await gate.promise;
    return {text: JSON.stringify(o.messages[0].attachments!.map(f => ({page:Number(f.id)+1,text:f.filename}))),toolCalls:[],reasoning:""};
  }}, {...pages(20),pageCache:cache}), /denied/);
  assert.equal(signals.length,3);
  assert.ok(signals.every(s => s.aborted));
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.size,0);
});
