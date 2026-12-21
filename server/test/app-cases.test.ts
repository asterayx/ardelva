import assert from "node:assert/strict";
import {test} from "node:test";
import {fakeSql} from "./memory-helpers";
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
  const [a,b]=tables.insertRows(t.id,[{名称:"Alpha",目录价:1000,来源链接:"https://old.example"},{名称:"Beta",目录价:2000}]);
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
        title,url:["https://a.example","https://dealer.example","https://new.example","https://factory.example","https://www.dealer.example/about","https://alias.example","https://old.example/contact"][i],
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
  await assert.rejects(start([line(a.id,"1","90")]),/重新绑定/);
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
  assert.doesNotMatch(calls.join(""),/Factory|old.example|目录价/);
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
  const {host,runs,request,apps}=setup("leads");
  const url="https://brand.example/de/haendler";
  host.search=async()=>[{title:"Dealer directory",url,snippet:"Nord GmbH · West GmbH · Alpha"}];
  host.execute=async()=>JSON.stringify(["Nord GmbH","West GmbH","Alpha"].map(name=>({
    index:0,name,draft:name.startsWith("Nord")?"Guten Tag, портфолио":"Guten Tag",
  })));
  const input={...request,values:["Deutschland","经销商","德语","控制器"],search:true};
  const first=await runs.start({...input,run:crypto.randomUUID()});
  assert.deepEqual(first.leads?.map(l=>l.name),["Nord GmbH","West GmbH"]);
  assert.ok(first.leads![0].mixedLanguage && !first.leads![1].mixedLanguage);
  const p=first.proposal!;
  runs.review({run:first.run,token:p.token,rows:p.rows.slice(0,1),confirm:true});
  const app=apps.list()[0];
  const updated=apps.save({...app,bindings:app.bindings.map(b=>({...b,seq:host.tables.seq()}))});
  const again=await runs.start({...input,version:updated.version,run:crypto.randomUUID()});
  assert.deepEqual(again.leads?.map(l=>l.name),["West GmbH"]);
});

test("周报不接受模型填入的空缺栏目和重复编号",async()=>{
  const {runs,request,host}=setup("weekly");
  for(const ids of [[1,2,3],[1,1],[1],[1,2]]){
    host.execute=async()=>JSON.stringify(ids.map(id=>({id,text:"内容"})));
    await assert.rejects(runs.start({...request,run:crypto.randomUUID(),values:["2026-03-06","材料","","计划"]}),/周报栏目/);
  }
});
