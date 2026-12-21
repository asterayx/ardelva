import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { newMessage } from "../src/protocol";
import { Store } from "../src/store";
import { TablesService } from "../src/tables";
import { LightApps } from "../src/apps";
import { AppRuns } from "../src/apps/runs";
import type { Definition } from "../src/apps/types";

function setup(output:Definition["output"]="document") {
  const sql=fakeSql();
  const store=new Store(sql);
  store.init();
  const tables=new TablesService({sql,journal:true,timeZone:()=>"UTC",note:()=>null,findNote:()=>null,searchNotes:()=>[],changed:()=>{}});
  tables.init();
  const table=tables.createTable({name:"产品",columns:[{name:"名称"},{name:"数量",type:"number"}]});
  const rows=tables.insertRows(table.id,[{名称:"样品",数量:1},{名称:"未选中",数量:2}]);
  const apps=new LightApps({sql,tables:()=>tables,messages:()=>[],complete:async()=>""});
  const app=apps.save({definition:{name:"周报",instructions:"汇总",inputs:[{label:"周期",kind:"text",value:"本周"}],output},
    bindings:output==="document"?[]:[{id:table.id,name:table.name,view:table.views[0].id,rows:[rows[0].id],seq:tables.seq()}]});
  const request={run:crypto.randomUUID(),id:app.id,version:app.version,values:["下周"],trial:false};
  const calls:string[]=[];
  const host:ConstructorParameters<typeof AppRuns>[0]={
    sql,tables,atomic(work){
      sql.exec("BEGIN");
      try { const value=work();sql.exec("COMMIT");return value; }
      catch(e){sql.exec("ROLLBACK");throw e;}
    },
    execute:async(data,validate)=>{
      validate();calls.push(data);
      return output==="table"?JSON.stringify([{名称:"新产品",数量:5}]):JSON.parse(data).inputs[0].value+"报告";
    },
    record:({id,version,run,conv,text},title,inputs)=>{store.recordAppRun(conv!,{id,version,run},title,inputs,text!);},
  };
  return {apps,app,request,calls,store,host,tables,table,runs:new AppRuns(host)};
}

test("删除原对话后可换参数试跑，再正式运行，重开恢复结果和版本，不更改默认参数",async()=>{
  const {app:sample,store,runs,host,request,calls}=setup();
  store.createConversation("old");
  const q=newMessage("user",{text:"每周帮我汇总报告"});
  store.upsertMessage("old",q);
  store.upsertMessage("old",newMessage("assistant",{text:"示例报告正文"}));
  const apps=new LightApps({sql:host.sql,tables:()=>host.tables,messages:id=>store.messages(id),
    complete:async()=>JSON.stringify(sample.definition)});
  const app=apps.save(await apps.generate({request:"",sources:{questions:[{conv:"old",id:q.id}],activities:[],tables:[]}}));
  request.id=app.id;
  store.deleteConversation("old");
  const trial=await runs.start({...request,trial:true,values:["本月"]});
  assert.equal(trial.text,"本月报告");
  assert.equal(trial.conv,undefined);
  assert.equal(runs.latest(app.id,1),null);
  const r=await runs.start(request);
  assert.equal(r.text,"下周报告");
  assert.equal(store.messages(r.conv!)[1].appRun?.run,request.run);
  assert.equal(apps.list()[0].definition.inputs[0].value,"本周");
  const reopened=new AppRuns(host);
  assert.deepEqual(reopened.latest(app.id,1),r);
  assert.deepEqual(await reopened.start(request),r);
  assert.equal(calls.length,2);
  assert.doesNotMatch(calls.join(""),/示例报告正文|每周帮我汇总报告/);
  await assert.rejects(runs.start({...request,values:["不同"]}),/参数已变化/);
  store.deleteConversation(r.conv!);
  assert.equal(runs.latest(app.id,1),null);
});

test("非法参数及过期版本在调用模型前被拦截",async()=>{
  const {app,apps,runs,request,calls}=setup();
  await assert.rejects(runs.start({...request,values:[" "]}));
  apps.save({...app,definition:{...app.definition,inputs:[{label:"日期",kind:"date",value:""}]}});
  await assert.rejects(runs.start(request),/更新/);
  await assert.rejects(runs.start({...request,version:2,values:["2025-02-29"]}));
  assert.equal(calls.length,0);
});

test("仅传选区，试跑不可写，修改后旧批准失效，重启和重复确认仅追加一次",async()=>{
  const {runs,host,request,table,tables,calls}=setup("table");
  const trial=await runs.start({...request,trial:true});
  assert.equal(trial.proposal,undefined);
  assert.match(calls[0],/样品/);
  assert.doesNotMatch(calls[0],/未选中/);
  const r=await runs.start(request);
  const old={run:r.run,token:r.proposal!.token,rows:r.proposal!.rows,confirm:true};
  const rows=[{名称:"修订",数量:7}];
  assert.throws(()=>runs.review({...old,rows}),/更新预览/);
  const edited=runs.review({...old,rows,confirm:false});
  assert.throws(()=>runs.review(old),/重新审核/);
  assert.equal(tables.query(table.id,{}).total,2);
  const approval={...old,rows,token:edited.proposal!.token};
  assert.ok(runs.review(approval).proposal?.committed);
  assert.ok(new AppRuns(host).review(approval).proposal?.committed);
  assert.equal(tables.query(table.id,{}).total,3);
  assert.equal(tables.query(table.id,{search:"修订"}).total,1);
});

test("表格在模型返回前或提交前变化均暂停，再次运行自动使用最新数据",async()=>{
  const {apps,app,runs,host,request,table,tables}=setup("table");
  const r=await runs.start(request);
  const execute=host.execute;
  host.execute=async(...args)=>{
    const response=await execute(...args);
    tables.insertRows(table.id,[{名称:"新记录"}]);
    return response;
  };
  await assert.rejects(runs.start({...request,run:crypto.randomUUID()}),/重新运行/);
  assert.equal(runs.latest(app.id,1)?.status,"failed");
  assert.throws(()=>runs.review({run:r.run,token:r.proposal!.token,rows:r.proposal!.rows,confirm:true}),/重新运行/);
  host.execute=execute;
  apps.save(app);
  assert.equal((await runs.start({...request,run:crypto.randomUUID(),version:2})).status,"done");
  tables.deleteTable(table.id);
  await assert.rejects(runs.start({...request,run:crypto.randomUUID(),version:2}),/重新绑定/);
});

test("并发重试不重复调用，错误结果不可写表",async()=>{
  const {runs,host,request,calls}=setup("table");
  const [one,two]=await Promise.all([runs.start(request),runs.start(request)]);
  assert.equal(one.status,"done");
  assert.equal(two.status,"running");
  assert.equal(calls.length,1);
  host.execute=async()=>'{"tool":"mail_send"}';
  await assert.rejects(runs.start({...request,run:crypto.randomUUID()}),/表格结果无效/);
});

test("删除清理全部版本、运行、手帐成果和领取凭据，保留原表及其他应用",async()=>{
  const {apps,app,host,request,runs,tables,table}=setup();
  const other=apps.save({definition:app.definition,bindings:[]});
  const r=await runs.start(request);
  apps.save(app);
  host.sql.exec("INSERT INTO light_app_imports VALUES(?,?)","receipt",app.id);
  assert.throws(()=>host.atomic(()=>apps.remove(app.id,1)),/已更新/);
  host.atomic(()=>apps.remove(app.id,2));
  assert.equal(apps.latest(app.id),null);
  assert.equal(runs.result(r.run),undefined);
  assert.equal(host.sql.exec("SELECT * FROM light_app_imports").toArray().length,0);
  assert.equal(host.sql.exec("SELECT * FROM tbl_app_results").toArray().length,0);
  assert.ok(apps.latest(other.id));
  assert.ok(tables.get(table.id));
});

test("解释和代码块中的表格允许空格及数字文本，选区追加后仍可运行和修改",async()=>{
  const {runs,request,host,apps,app,tables,table}=setup("table");
  host.execute=async()=> '结果如下\n```json\n[{"名称":"A[]","数量":".5"},{"名称":null,"数量":"1e3"},{"名称":"B","数量":null}]\n```\n结束';
  const r=await runs.start(request),p=r.proposal!;
  assert.deepEqual(p.rows,[{名称:"A[]",数量:0.5},{名称:"",数量:1000},{名称:"B",数量:""}]);
  runs.review({run:r.run,token:p.token,rows:p.rows,confirm:true});
  assert.equal(tables.query(table.id,{}).total,5);
  assert.equal((await runs.start({...request,run:crypto.randomUUID()})).status,"done");
  assert.equal(apps.save({...app,definition:{...app.definition,name:"改名"}}).version,2);
  host.execute=async()=>'[{"未知列":"值"}]';
  const mismatch=await runs.start({...request,version:2,run:crypto.randomUUID()});
  assert.equal(mismatch.proposal,undefined);
  assert.match(mismatch.appendIssue!,/未知列/);
});

test("数字空格可填数、清空并重新审核，确认必须匹配最新的类型和值",async()=>{
  const {host,runs,request}=setup("table");
  host.execute=async()=> '[{"名称":"型号","数量":null}]';
  const {run,proposal}=await runs.start(request);
  const rows=[{名称:"型号",数量:"5"}];
  const update=(token:string,values=rows)=>runs.review({run,rows:values,token,confirm:false}).proposal!;
  const first=update(proposal!.token);
  assert.deepEqual(first.rows,[{名称:"型号",数量:5}]);
  const cleared=update(first.token,[{名称:"型号",数量:""}]);
  assert.equal(cleared.rows[0].数量,"");
  const last=update(cleared.token);
  assert.throws(()=>runs.review({run,token:last.token,rows,confirm:true}),/更新预览/);
  assert.ok(runs.review({run,token:last.token,rows:last.rows,confirm:true}).proposal?.committed);
});

test("忽略模型前言中的引用和表头，将文本列里的数字转为字符串",async()=>{
  const {host,runs,request}=setup("table");
  host.execute=async()=> '参考[1]，列为["名称","数量"]，结果如下：[{"名称":2024,"数量":null}]';
  const p=(await runs.start(request)).proposal!;
  assert.deepEqual(p.rows,[{名称:"2024",数量:""}]);
  assert.deepEqual(p.numericColumns,["数量"]);
});
