import assert from "node:assert/strict";
import {test} from "node:test";
import {fakeSql} from "./memory-helpers";
import {trError} from "../src/i18n";
import {Store} from "../src/store";
import {TablesService} from "../src/tables";
import {LightApps} from "../src/apps";
import {AppRuns} from "../src/apps/runs";
import {specialize,type Scenario} from "../src/apps/types";

function setup(scenario:Scenario){
  const sql=fakeSql(),store=new Store(sql);
  store.init();
  const tables=new TablesService({sql,journal:true,timeZone:()=>"UTC",note:()=>null,findNote:()=>null,searchNotes:()=>[],changed:()=>{}});
  tables.init();
  const t=tables.createTable({name:"资料",columns:[{name:"名称"},{name:"目录价",type:"number"},{name:"来源链接"}]});
  const [a,b]=tables.insertRows(t.id,[{名称:"Alpha",目录价:1000,来源链接:"https://alpha.example"},{名称:"Beta",目录价:2000}]);
  const apps=new LightApps({sql,tables:()=>tables,messages:()=>[],complete:async()=>""});
  const app=apps.save({definition:specialize({name:"样例",output:"document",instructions:"按栏目整理",inputs:[]},scenario),
    bindings:scenario==="weekly"?[]:[{id:t.id,name:t.name,seq:tables.seq(),rows:[]}]});
  const request={id:app.id,version:1,trial:false};
  const calls:string[]=[],queries:string[]=[];
  const host:ConstructorParameters<typeof AppRuns>[0]={
    sql,tables,atomic:work=>work(),
    search:async q=>{
      queries.push(q);
      return ["Alpha","Dealer","New","Factory","Repeated","Dealer","Existing"].map((title,i)=>({
        title,url:["https://a.example","https://dealer.example","https://new.example","https://factory.example","https://www.dealer.example/about","https://alias.example","https://alpha.example/contact"][i],
        snippet:i===3?"制造商":"经销商",
      }));
    },
    execute:async data=>{
      calls.push(data);
      const v=JSON.parse(data);
      if(v.sections)return JSON.stringify(v.sections.map((s:{id:number;material:string})=>({id:s.id,text:s.material})).reverse());
      return JSON.stringify([...v.hits.map((h:{title:string},index:number)=>({index,name:h.title,draft:v.language+" "+h.title})),
        {index:77,name:"无人",draft:"invented"}]);
    },
    record:({id,version,run,conv,text},name,inputs)=>{store.recordAppRun(conv!,{id,version,run},name,inputs,text!);},
  };
  return {host,runs:new AppRuns(host),apps,request,calls,queries,tables,t,a,b,store};
}

test("产品表五组复用、精确舍入、拒绝伪造目录价与越界选品、旧文件保持不变",async()=>{
  const {runs,request,calls,tables,t,a,b}=setup("quote");
  const line=(product:string,quantity:string,percent:string)=>({product,quantity,percent,price:1});
  const start=(lines:ReturnType<typeof line>[])=>runs.start({...request,run:crypto.randomUUID(),values:["客户"],lines});
  const first=await start([line(a.id,"10","90"),line(b.id,"5","85")]);
  assert.match(first.text!,/17,500.00/);
  assert.ok(first.file!.content.startsWith("%PDF-") && first.file!.content.includes(Buffer.from("17,500.00").toString("hex")));
  for(const [id,q,p,total] of [[a.id,"2","75","1,500.00"],[b.id,"1","100","2,000.00"],[a.id,"1","0","0.00"],[b.id,"1","85.05","1,701.00"]])
    assert.ok((await start([line(id,q,p)])).text!.includes("CNY "+total));
  assert.equal(calls.length,0);
  await assert.rejects(start([line("missing","1","90")]));
  await assert.rejects(start([line(a.id,"1","101")]));
  tables.updateRows(t.id,[{id:a.id,values:{目录价:123}}]);
  assert.match((await start([line(a.id,"1","90")])).text!,/110.70/);
  assert.deepEqual(runs.result(first.run)?.file,first.file);
});

test("对话周报换五组日期与材料，缺失栏目单列，试跑和关闭记录不回填",async()=>{
  const {runs,request,tables}=setup("weekly");
  const journal=tables.journal!,day=new Date().toISOString().slice(0,10);
  for(let i=1;i<=5;i++){
    const date="2026-03-0"+i;
    const result=await runs.start({...request,run:crypto.randomUUID(),trial:i===1,values:[date,"材料"+i,"","计划"+i]});
    assert.equal(result.text,result.file?.content);
    assert.ok(result.text?.includes(date) && result.text.includes("材料"+i) && result.text.includes("计划"+i));
    assert.match(result.text!,/## 本周进展\n材料\d.*## 风险与问题\n待补充.*## 下周计划\n计划\d/s);
    assert.match(result.text!,/缺失材料\n风险与问题/);
    if(i===2)journal.enable(false);
  }
  journal.enable(true);
  assert.equal(journal.page(day).results?.length,1);
  journal.clear(day);
  assert.equal(journal.page(day).results,undefined);
});

test("逐次授权获客，排除制造商、重复公司与来源，拒绝未审核行和重复确认",async()=>{
  const {runs,request,tables,t,calls,queries}=setup("leads");
  const start=(search:boolean,market="德国",language="德语")=>runs.start({...request,run:crypto.randomUUID(),search,values:[market,"经销商",language,"设备"]});
  await assert.rejects(start(false),/联网搜索/);
  const one=await start(true),two=await start(true,"法国","法语");
  assert.deepEqual(queries,["德国 经销商","法国 经销商"]);
  assert.doesNotMatch(calls.join(""),/Factory|alpha.example|目录价/);
  assert.deepEqual(one.leads?.map(l=>l.name),["Dealer","New"]);
  assert.match(two.leads![1].draft,/法语/);
  const p=two.proposal!,review={run:two.run,token:p.token,confirm:true};
  assert.throws(()=>runs.review({...review,rows:[{名称:"伪造"}]}));
  assert.throws(()=>runs.review({...review,rows:[p.rows[1],p.rows[1]]}));
  const chosen={...review,rows:[p.rows[1]]};
  runs.review(chosen);runs.review(chosen);
  assert.equal(tables.query(t.id,{}).total,3);
  assert.equal(tables.query(t.id,{search:"new.example"}).total,1);
  assert.throws(()=>runs.review({...review,rows:[p.rows[0]]}));
});

test("名录中不同公司可以共用来源，已确认客户仍按名称去重，异常文字触发复核",async()=>{
  const {host,runs,request}=setup("leads");
  // A known company site can also host a directory of other businesses.
  const url="https://alpha.example/de/haendler";
  host.search=async()=>[{title:"Authorized distributor of the manufacturer",url,snippet:"Nord GmbH · West GmbH · Alpha"}];
  host.execute=async()=>JSON.stringify(["Nord GmbH","West GmbH","Alpha"].map(name=>({
    index:0,name,draft:name.startsWith("Nord")?"Guten Tag, портфолио":"Guten Tag",
  })));
  const input={...request,values:["Deutschland","经销商","德语","控制器"],search:true};
  const first=await runs.start({...input,run:crypto.randomUUID()});
  assert.deepEqual(first.leads?.map(l=>l.name),["Nord GmbH","West GmbH"]);
  assert.ok(first.leads![0].mixedLanguage && !first.leads![1].mixedLanguage);
  const p=first.proposal!;
  runs.review({run:first.run,token:p.token,rows:p.rows.slice(0,1),confirm:true});
  const again=await runs.start({...input,run:crypto.randomUUID()});
  assert.deepEqual(again.leads?.map(l=>l.name),["West GmbH"]);
});

test("周报不接受模型填入的空缺栏目和重复编号",async()=>{
  const {runs,request,host}=setup("weekly");
  for(const ids of [[1,2,3],[1,1],[1],[1,2]]){
    host.execute=async()=>JSON.stringify(ids.map(id=>({id,text:"内容"})));
    await assert.rejects(runs.start({...request,run:crypto.randomUUID(),values:["2026-03-06","材料","","计划"]}),/周报栏目/);
  }
});

test("整视图运行期间和写入确认前分别校验，成功追加后可再次运行",async()=>{
  const {host,runs,request,tables,t}=setup("leads");
  const start=()=>runs.start({...request,values:["DE","dealer","de","P"],search:true,run:crypto.randomUUID()});
  const first=await start(), p=first.proposal!;
  const execute=host.execute;
  host.execute=async(...args)=>{
    tables.insertRows(t.id,[{名称:"另一个设备写入"}]);
    return execute(...args);
  };
  await assert.rejects(start(),/变化/);
  assert.throws(()=>runs.review({run:first.run,token:p.token,rows:p.rows,confirm:true}),/变化/);
  host.execute=execute;
  const retry=await start();
  runs.review({run:retry.run,token:retry.proposal!.token,rows:retry.proposal!.rows,confirm:true});
  assert.equal((await start()).leads?.length,0);
});

test("周报丢弃未使用的表，英文模板按账户语言生成",async()=>{
  const {apps,host,runs,request,tables,t}=setup("weekly");
  host.language="en";
  const app=apps.list()[0];
  const base={name:"Report",output:"document" as const,instructions:"Summarize",inputs:[]};
  const saved=apps.save({...app,definition:specialize(base,"weekly","en"),
    bindings:[{id:t.id,name:t.name,seq:tables.seq(),rows:[]}]});
  assert.deepEqual(saved.bindings,[]);
  tables.deleteTable(t.id);
  const run=await runs.start({...request,version:saved.version,run:crypto.randomUUID(),values:["2026-03-06","Done","","Plan"]});
  assert.match(run.text!,/Risks and issues\nPending.*Missing information\nRisks and issues/s);
  assert.equal(specialize(base,"leads","en").inputs[0].label,"Target market");
  assert.equal(specialize(base,"quote","en").inputs[0].label,"Customer information");
});

test("英文报价按 WinAnsi 输出西欧文字，无法表示的字符报错",async()=>{
  const {host,runs,request,a}=setup("quote");
  host.language="en";
  assert.match(trError("en","请选择有效产品并输入正整数数量"),/valid product/);
  const start=(customer:string)=>runs.start({...request,run:crypto.randomUUID(),values:[customer],lines:[{product:a.id,quantity:"1",percent:"90"}]});
  const r=await start("Müller, Köln, Straße, François");
  assert.match(r.text!,/Quotation.*Total CNY 900.00/s);
  assert.match(r.file!.content,/WinAnsiEncoding/);
  assert.ok(r.file!.content.includes(Buffer.from("Köln, Straße, François","latin1").toString("hex")));
  await assert.rejects(start("서울"),/无法显示/);
});

test("报价跳过无效产品，选中坏行时返回名称，普通符号支持 WinAnsi 和 UniGB",async()=>{
  const {runs,request,tables,t,a,b}=setup("quote");
  const [missing,bad]=tables.insertRows(t.id,[{名称:"无报价"},{名称:"精度错误",目录价:9.999},{目录价:50}]);
  tables.updateRows(t.id,[{id:a.id,values:{名称:"Φ50 钢管 ￥ ① Ⅱ ≤ 80℃ Ω ㎜ ™"}}]);
  assert.deepEqual(runs.products(request.id,1).map(p=>p.id).sort(),[a.id,b.id].sort());
  const start=(product:string,customer="Müller €")=>runs.start({...request,run:crypto.randomUUID(),values:[customer],
    lines:[{product,quantity:"1",percent:"100"}]});
  const file=(await start(a.id)).file!;
  assert.match(file.content,/fc6c6c65722080/);
  assert.match(file.content,/03a6/);
  await assert.rejects(start(missing.id),/无报价/);
  await assert.rejects(start(bad.id),/精度错误/);
  await assert.rejects(start(b.id,"客户🎵🎶"),/「🎵」/);
});

test("多家客户可共用黄页、社交站和未知平台，确认后仅排除同名企业",async()=>{
  for(const domain of ["wlw.de","www.europages.fr","de.kompass.com","facebook.com","unknown.example"]){
    const {runs,request,host}=setup("leads");
    host.search=async()=>["Nord GmbH","West GmbH"].map(title=>({title,snippet:"dealer",url:"https://"+domain+"/"+title}));
    host.execute=async data=>JSON.stringify(JSON.parse(data).hits.map((h:{title:string},index:number)=>({
      index,name:h.title,draft:"Hello",
    })));
    const start=()=>runs.start({...request,run:crypto.randomUUID(),values:["DE","dealer","en","P"],search:true});
    const r=await start(),p=r.proposal!;
    assert.equal(r.leads?.length,2);
    runs.review({run:r.run,token:p.token,rows:[p.rows[0]],confirm:true});
    assert.deepEqual((await start()).leads?.map(l=>l.name),[r.leads![1].name]);
  }
});

test("报价目录跨 1000 行分页，明细不能逃出指定行",async()=>{
  const {apps,runs,tables,t,request,a}=setup("quote");
  const rows=tables.insertRows(t.id,Array.from({length:1000},(_,i)=>({名称:"P"+i,目录价:i+1})));
  assert.equal(runs.products(request.id,1).length,1002);
  const run=(version:number)=>runs.start({...request,version,run:crypto.randomUUID(),values:["客户"],lines:[{product:rows[999].id,quantity:"1",percent:"100"}]});
  assert.match((await run(1)).text!,/1,000.00/);
  const app=apps.list()[0];
  apps.save({...app,bindings:[{...app.bindings[0],rows:[a.id]}]});
  await assert.rejects(run(2),/有效产品/);
});

test("官网深层链接对已有客户、本批线索和确认后再次搜索均按域名查重",async()=>{
  const {host,runs,request}=setup("leads");
  host.search=async()=>["Alpha Trading","Gamma Handel","Gamma GmbH"].map((title,i)=>({
    title,url:"https://"+(i?"gamma":"alpha")+".example/en/products/"+i,snippet:"dealer",
  }));
  const start=()=>runs.start({...request,values:["DE","dealer","de","P"],search:true,run:crypto.randomUUID()});
  const first=await start(),p=first.proposal!;
  assert.deepEqual(first.leads?.map(l=>l.name),["Gamma Handel"]);
  runs.review({run:first.run,token:p.token,rows:p.rows,confirm:true});
  assert.deepEqual((await start()).leads,[]);
});

test("报价客户信息长度上限为 300 字",async()=>{
  const {runs,request,a}=setup("quote");
  const start=(n:number)=>runs.start({...request,run:crypto.randomUUID(),values:["A".repeat(n)],lines:[{product:a.id,quantity:"1",percent:"90"}]});
  await assert.rejects(start(301),/300/);
  assert.equal((await start(300)).status,"done");
});
