// Explicit live acceptance. Two temporary local accounts, public model endpoint and Exa MCP.
// Run with NO_PROXY=localhost,127.0.0.1 node --use-env-proxy test/app-cases-live.mjs
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,writeFile} from "node:fs/promises";
import {startDevServer} from "./embed/host.mjs";

const dir=process.env.APP_CASE_DIR;
if(dir)await mkdir(dir,{recursive:true});
const save=async(name,data)=>{if(dir)await writeFile(dir+"/"+name,data,{mode:0o600});};
const model="inkling-2-small";
const id=()=>crypto.randomUUID().toUpperCase();
const a=id(),b=id(),other=id();
let calls=0,searches=0;
const hits=new Map();
async function post(url,body) {
  const res=await fetch(url,{method:"POST",redirect:"error",signal:AbortSignal.timeout(120000),
    headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:JSON.stringify(body)});
  if(!res.ok)throw Error("upstream HTTP "+res.status);
  return res;
}
async function search(query,numResults) {
  const r=await post("https://mcp.exa.ai/mcp?tools=web_search_exa",{jsonrpc:"2.0",method:"tools/call",id:++searches,
    params:{name:"web_search_exa",arguments:{query,numResults}}});
  const data=await r.text();
  const rpc=JSON.parse(data.split("\n").find(l=>l.startsWith("data:"))?.slice(5)??data);
  if(!rpc.result?.content || rpc.result.isError)throw Error("Exa MCP failed");
  const results=rpc.result.content.flatMap(item=>(item.text??"").split(/(?=^Title: )/m).flatMap(block=>{
    const match=block.match(/^Title: (.*)\r?\nURL: (https?:\/\/\S+)\r?\n([\s\S]*)/);
    if(!match)return [];
    const [,title,url,body]=match;
    return [{title,url,text:body.replace(/^Published:.*\nAuthor:.*\n(?:Highlights|Text):\s*/,"").slice(0,800)}];
  })).slice(0,numResults);
  console.log("Exa",query,results.length,results.map(h=>new URL(h.url).hostname));
  assert.ok(results.length,"No structured results from Exa");
  hits.set(query,results);
  return {results};
}
// Bridge the sandbox's outbound HTTP proxy. Forward only provider payloads, never local headers.
const bridge=createServer(async(req,res)=>{
  try {
    let raw="";
    for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    res.setHeader("content-type","application/json");
    if(req.url==="/search")return res.end(JSON.stringify(await search(body.query,body.numResults)));
    assert.equal(req.url,"/v1/chat/completions");
    const start=Date.now();
    const response=await post("https://tg.ardelva.ai/v1/chat/completions",body);
    const text=await response.text();
    const reply=JSON.parse(text);
    const output=reply.choices?.[0]?.message?.content??"";
    console.log("model",++calls,reply.model,Date.now()-start,"ms",reply.choices?.[0]?.finish_reason,"chars",output.length);
    if(raw.includes("可重复执行的具体步骤")||raw.includes("执行保存的轻应用"))await save("response-"+calls+".txt",output);
    res.end(text);
  }catch(e){console.error("bridge",e.message);res.writeHead(502);res.end('{"error":"Live upstream failed"}');}
});
const dev=await startDevServer(Number(process.env.APP_LIVE_PORT??18775),a,{[b]:"recipient",[other]:"outsider"});
function client(token){
  return async function(path,body,method=body?"POST":"GET",expected){
    const r=await fetch(dev.base+"/api"+path,{method,headers:{authorization:"Bearer "+token,"content-type":"application/json"},
      body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(180000)});
    if(expected){assert.equal(r.status,expected);return;}
    if(!r.ok)throw Error(path+" HTTP "+r.status+" "+(await r.text()).slice(0,180));
    return r.json();
  };
}
const owner=client(a),peer=client(b),outside=client(other);
async function configure(api){
  const key=id(),baseURL="http://127.0.0.1:"+bridge.address().port;
  const config={
    providers:[{id:key,name:"Live",format:"openai",baseURL:baseURL+"/v1",model,maxTokens:6000,stream:false,
      extraHeaders:"",anthropicVersion:"",authStyle:"xApiKey",thinkingSummary:false,effort:"low",refusalFallback:false,serverWebSearch:false}],
    selectedProviderID:key,settings:{systemPrompt:"",maxSteps:3,confirmAllTools:true,disabledBuiltins:["web","code","files","http"],timeZone:"UTC"},
    services:[{id:"web",kind:"exa",name:"Exa",baseURL,model:"",language:"",extraHeaders:""}],
    activeServiceIDs:{search:"web"},customTools:[],mcpServers:[],clientTools:[],
  };
  await api("/config",{config,secrets:{["provider."+key]:"local","service.web":"local"}},"PUT");
}
async function table(api,quote,side){
  const name=(quote?"产品目录":"客户档案")+side;
  const columns=quote?[{name:"名称",type:"text"},{name:"目录价",type:"number"}]:[{name:"客户名称",type:"text"},{name:"来源链接",type:"text"}];
  const t=await api("/tables",{name,columns});
  const rows=quote?[{名称:"样品甲",目录价:side==="A"?1000:320},{名称:"样品乙",目录价:side==="A"?2000:640}]:
    [{客户名称:"内部样例"+side,来源链接:"https://internal.example"}];
  const inserted=await api("/tables/"+t.id+"/rows",{rows});
  const {seq}=await api("/light-apps/sources");
  return {ref:{id:t.id,name,seq,view:t.views[0].id,rows:[]},products:inserted.rows.map(r=>r.id)};
}
async function question(text) {
  const {note}=await owner("/notes/today",{});
  const conv=id(),msg=id();
  await owner("/notes/journal",{text});
  await owner("/conversations/"+conv+"/send",{message:{id:msg,role:"user",text,toolCalls:[],isError:false,isNote:false,
    createdAt:Date.now(),context:{source:"home",note:{id:note.id,path:note.path}}}});
  for(let i=0;i<150;i++){
    await new Promise(r=>setTimeout(r,1000));
    const {messages}=await owner("/conversations/"+conv);
    if(messages.some(m=>m.role==="assistant" && m.text && !m.isError && !m.toolCalls?.length)){
      const {items}=await owner("/notes/journal/chats?id="+note.id);
      assert.ok(items.some(q=>q.id===msg));
      return {conv,id:msg};
    }
    if(messages.some(m=>m.isError))throw Error("Chat failed");
  }
  throw Error("Chat timeout");
}
const input={
  quote:"根据这张产品表做一款可复用的报价应用，选择多个产品，分别填写数量、成交比例和客户信息，按目录价计算后导出报价 PDF。",
  weekly:"帮我整理一份行政周报，固定保留本周进展、风险与问题、下周计划三个栏目。材料为本周完成门禁改造、下周盘点工位，风险材料未提供。请直接给出周报正文，缺材料的栏目列为待补充。",
  leads:"帮我设计搜索德国工业空压机经销商、排除制造商、在客户表去重、保留来源链接、逐一生成德语开发信草稿的操作流程。请简述流程，不要现在调用工具或发信。"
};
async function create(kind,src){
  const sources={questions:[],tables:[],activities:[]};
  if(kind==="quote")sources.tables=[src.ref];
  else sources.questions=[await question(input[kind])];
  if(kind==="leads"){
    const day=new Date().toISOString().slice(0,10);
    const {items}=await owner("/journal/table-activity?day="+day);
    const item=items.find(x=>x.table===src.ref.id);
    assert.ok(item);
    sources.activities=[{day,table:item.table,id:item.id}];
  }
  const request=kind==="quote"?input.quote:kind==="weekly"?"做成行政周报应用，按日期和三个栏目分别填新材料，缺失项标明待补充。":
    "做成可以换市场、客户类型、邮件语言、产品介绍的联网搜索获客应用，保留上述条件和客户表绑定，生成草稿，不发信。";
  const preview=await owner("/light-apps/generate",{sources,request,language:"zh"});
  console.log(kind,"preview",JSON.stringify(preview.definition));
  assert.equal(preview.definition.scenario,kind);
  return owner("/light-apps",preview);
}
async function run(api,app,src,side){
  const d=app.definition,kind=d.scenario,first=side==="A";
  const request={run:id(),id:app.id,version:app.version,trial:false};
  if(kind==="quote"){
    request.values=["测试客户"+side];
    request.lines=src.products.map((product,i)=>({product,quantity:first?["10","5"][i]:["2","3"][i],percent:first?["90","85"][i]:["100","80"][i]}));
  }else if(kind==="weekly"){
    const material=first?["2026-03-06","完成 7 台电脑更换，另有 2 台待验收。","","安排 3 场培训。"]:
      ["2026-03-13","复核 12 份合同，10 份已归档。","2 份待法务确认。",""];
    request.values=d.inputs.map((f,i)=>i===0?material[0]:/风险|问题/.test(f.label)?material[2]:/计划|下周/.test(f.label)?material[3]:material[1]);
  }else{
    request.values=first?["Deutschland","Drucklufttechnik Fachhändler Kompressoren Vertrieb Händler","德语","工业空气压缩机节能控制器"]:
      ["France","distributeur revendeur compresseurs air comprimé industriel multimarque","法语","工业空气压缩机节能控制器"];
    request.search=true;
  }
  const r=await api("/light-apps/runs",request);
  assert.ok(r.conv && r.status==="done");
  console.log(kind,side,r.text.slice(0,260));
  if(r.file)await save(kind+"-"+side+"."+r.file.format,r.file.content);
  if(kind==="quote")assert.ok(r.text.includes(first?"17,500.00":"2,176.00"));
  if(kind==="weekly"){
    assert.ok(r.text.includes(request.values[0]) && r.text.includes("待补充"));
    assert.ok(r.text.includes(first?"7":"12"));
  }
  if(kind==="leads"){
    const results=hits.get(request.values.slice(0,2).join(" "));
    console.log(side,"candidates",r.leads.map(v=>[v.name,v.url]),"flagged",r.leads.filter(l=>l.mixedLanguage).length);
    await save("leads-"+side+".txt",r.text);
    assert.ok(r.leads.length,"No leads");
    assert.ok(r.leads.every(l=>results.some(x=>x.url===l.url)));
    const approved={run:r.run,token:r.proposal.token,confirm:true,rows:r.proposal.rows.slice(0,1)};
    await api("/light-apps/review",approved);
    await api("/light-apps/review",approved);
    assert.equal((await api("/tables")).tables.find(t=>t.id===src.ref.id).rows,2);
  }
}
async function cycle(kind,org) {
  const from=kind==="weekly"?null:await table(owner,kind==="quote","A");
  const to=kind==="weekly"?null:await table(peer,kind==="quote","B");
  const app=await create(kind,from);
  const errors=[];
  try{await run(owner,app,from,"A");}catch(e){errors.push(e.message);console.error("A",kind,e.message);}
  const target={kind:"app",source:app.id,appVersion:app.version};
  const {revision}=await owner("/links/preview",target);
  const link=await owner("/links",{...target,revision,org,mode:"fixed",public:false,reviewed:true});
  const key=new URL(link.url).hash.slice(1);
  await outside("/links/read",{key},"POST",404);
  const {content,version}=await peer("/links/read",{key});
  assert.ok(content.app.definition.inputs.every(f=>!f.value));
  assert.doesNotMatch(JSON.stringify(content),/测试客户A|内部样例A|产品目录A|客户档案A/);
  const receive={key,version,appVersion:app.version,reviewed:true,bindings:to?[to.ref]:[]};
  const saved=await peer("/light-apps/import",receive);
  const copy=(await peer("/light-apps")).items.find(v=>v.id===saved.id);
  assert.ok(copy && copy.id!==app.id);
  if(to)assert.equal(copy.bindings[0].id,to.ref.id);
  await owner("/links/"+link.link.id,undefined,"DELETE");
  await peer("/light-apps/import",receive,"POST",404);
  await run(peer,copy,to,"B");
  assert.equal(errors.length,0,errors.join("; "));
  console.log(kind,"PASS");
}
try{
  await new Promise(resolve=>bridge.listen(0,"127.0.0.1",resolve));
  await configure(owner);await configure(peer);
  const {org}=await owner("/orgs",{name:"临时验收团队"});
  const {code}=await owner("/o/"+org.id+"/invite-links",{role:"member",maxUses:1,days:1});
  await peer("/orgs/join",{code});
  for(const kind of (process.env.LIVE_CASES??"quote,weekly,leads").split(",")){
    try{await cycle(kind,org.id);}catch(e){console.error(kind,"FAIL",e.stack);process.exitCode=1;}
  }
}finally{console.log({calls,searches});bridge.close();dev.stop();}
