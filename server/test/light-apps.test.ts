import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables";
import { newMessage } from "../src/protocol";
import { definition, LightApps } from "../src/apps";
import type { Definition, Sources } from "../src/apps/types";

const weekly:Definition = { name:"周报", inputs:[{label:"部门",kind:"text",value:""}], instructions:"根据已确认的规则写周报", output:"document" };
const empty:Sources = {questions:[],tables:[],activities:[]};
function setup() {
  const sql=fakeSql();
  const tables=new TablesService({sql,journal:true,timeZone:()=>"UTC",note:()=>null,findNote:()=>null,searchNotes:()=>[],changed:()=>{}});
  tables.init();
  const chat=[
    newMessage("user",{text:"查私人航班"}),
    newMessage("assistant",{text:"登机信息"}),
    newMessage("user",{text:"整理周报"}),
    newMessage("tool",{text:"原始工具输出"}),
    newMessage("assistant",{text:"包括营销部门"}),
    newMessage("user",{text:"去掉营销部门，先审核"}),
    newMessage("assistant",{text:"收到"}),
  ];
  const prompts:string[]=[];
  const apps=new LightApps({sql,tables:()=>tables,messages:id=>id==="a"?chat:[],
    complete:async(_,data)=>{prompts.push(data);return JSON.stringify(data.includes("目录价")?{...weekly,name:"报价",output:"pdf"}:weekly);}});
  const questions=[2,5].map(i=>({conv:"a",id:chat[i].id}));
  return {sql,tables,apps,prompts,questions,chat};
}

test("只提取勾选的问题及其回答，包含纠正，不混入工具输出、前后话题或来源记录",async()=>{
  const {apps,prompts,questions,chat}=setup();
  const preview=await apps.generate({sources:{...empty,questions},request:""});
  assert.match(prompts[0],/去掉营销部门，先审核/);
  assert.doesNotMatch(prompts[0],/私人航班|登机信息|原始工具输出/);
  await apps.generate({sources:{...empty,questions:questions.slice(0,1)},request:""});
  assert.doesNotMatch(prompts[1],/去掉营销部门/);
  assert.deepEqual(apps.list(),[]);
  const saved=apps.save(preview);
  chat.length=0;
  assert.deepEqual(apps.list(),[saved]);
  assert.doesNotMatch(JSON.stringify(saved),/营销部门|私人航班/);
  await assert.rejects(apps.generate({sources:{...empty,questions},request:""}),/找不到/);
});

test("产品表无需对话，模型仅见结构、视图与选中行数，绑定由服务器核验",async()=>{
  const {apps,prompts,tables}=setup();
  const table=tables.createTable({name:"产品",columns:[{name:"名称"},{name:"目录价",type:"number"}]});
  const [row]=tables.insertRows(table.id,[{"名称":"秘密产品","目录价":177}]);
  const ref={id:table.id,name:"伪造",seq:tables.seq(),view:table.views[0].id,rows:[row.id]};
  const draft=await apps.generate({sources:{...empty,tables:[ref]},request:"报价"});
  assert.equal(draft.definition.output,"pdf");
  assert.doesNotMatch(prompts[0],/秘密产品|伪造/);
  assert.ok(!prompts[0].includes(row.id));
  assert.equal(draft.bindings[0].name,"产品");
  tables.deleteRows(table.id,[row.id]);
  assert.throws(()=>apps.save(draft),/选区/);
});

test("手帐混选只取指定活动，不能从手动删除推断筛选规则",async()=>{
  const {apps,tables,questions,prompts}=setup();
  const t=tables.createTable({name:"客户"});
  const rows=tables.insertRows(t.id,[{"名称":"A"},{"名称":"B"}]);
  tables.deleteRows(t.id,rows.map(r=>r.id));
  tables.createTable({name:"无关资金表"});
  const day=new Date().toISOString().slice(0,10);
  const item=tables.journal!.page(day).items.find(a=>a.removed)!;
  const sources={...empty,questions,activities:[{day,id:item.id,table:t.id}]};
  await assert.rejects(apps.generate({sources,request:""}),/整理/);
  assert.equal(prompts.length,0);
  const draft=await apps.generate({sources,request:"排除制造商"});
  assert.equal(draft.bindings.length,1);
  assert.doesNotMatch(prompts[0],/无关资金表/);
  assert.match(prompts[0],/排除制造商/);
  tables.journal!.clear(day);
  await assert.rejects(apps.generate({sources,request:"继续"}),/失效/);
});

test("定义拒绝非法工具、缺失字段、重复标签和可执行输入",()=>{
  for(const input of [{...weekly,tools:["mail_send"]},{...weekly,inputs:[]},{...weekly,inputs:[...weekly.inputs,...weekly.inputs]},
    {...weekly,inputs:[{label:"输入",kind:"script",value:""}]}, {...weekly,instructions:undefined}])
    assert.throws(()=>definition(input));
});

test("修订仅携带当前版本，另存与更新独立，旧窗口不能覆盖新版本",async()=>{
  const {apps,prompts,sql}=setup();
  const first=apps.save({definition:weekly,bindings:[]});
  await apps.generate({previous:first.definition,sources:empty,request:"增加日期"});
  assert.match(prompts[0],/增加日期/);
  const second=apps.save({...first,definition:{...weekly,name:"新的周报"}});
  assert.equal(second.version,2);
  assert.throws(()=>apps.save(first),/其他窗口/);
  assert.equal(apps.list()[0].definition.name,"新的周报");
  assert.notEqual(apps.save({definition:weekly,bindings:[]}).id,first.id);
  assert.equal(sql.exec("SELECT id FROM light_app_versions").toArray().length,3);
});

test("整视图写入后可以更新、另存和重新生成，选区仅在原行或视图失效后拒绝",async()=>{
  const {apps,tables}=setup();
  const t=tables.createTable({name:"客户",columns:[{name:"名称"}]});
  const [row]=tables.insertRows(t.id,[{名称:"原客户"}]);
  const ref={id:t.id,name:t.name,seq:tables.seq(),view:t.views[0].id,rows:[] as string[]};
  const saved=apps.save({definition:weekly,bindings:[ref]});
  tables.insertRows(t.id,[{名称:"新客户"}]);
  const updated=apps.save({...saved,definition:{...weekly,name:"新版"}});
  assert.equal(updated.bindings[0].seq,tables.seq());
  const copy=apps.save({definition:weekly,bindings:saved.bindings});
  assert.notEqual(copy.id,saved.id);
  const generate=(binding:typeof ref)=>apps.generate({
    previous:weekly,sources:{...empty,tables:[binding]},request:"调整说明"});
  assert.equal((await generate(ref)).bindings[0].seq,tables.seq());
  const selected={...ref,rows:[row.id]};
  assert.equal((await generate(selected)).bindings[0].seq,tables.seq());
  tables.deleteRows(t.id,[row.id]);
  for(const invalid of [{...ref,rows:[row.id]},{...ref,view:"missing"}]){
    assert.throws(()=>apps.save({definition:weekly,bindings:[invalid]}),/重新绑定/);
    await assert.rejects(generate(invalid),/重新绑定/);
  }
});

test("数字参数支持小数及科学计数，非法数字和日期指出字段",()=>{
  const parse=(value:string,kind:"number"|"date"="number")=>definition({...weekly,inputs:[{label:"参数甲",kind,value}]});
  for(const n of [".5","1e3","-2.5E-4"])assert.equal(parse(n).inputs[0].value,n);
  for(const n of ["Infinity","1e309","12x","  "])assert.throws(()=>parse(n),/参数甲.*数字/);
  assert.throws(()=>parse("2025-02-29","date"),/参数甲.*日期/);
});

test("仅模型草稿容忍未知场景，保存仍校验场景",async()=>{
  const {sql,tables}=setup();
  for(const scenario of [null,"","other"]){
    const value={...weekly,scenario};
    const apps=new LightApps({sql,tables:()=>tables,messages:()=>[],complete:async()=>JSON.stringify(value)});
    assert.deepEqual((await apps.generate({sources:empty,request:"修改",previous:weekly})).definition,weekly);
    assert.throws(()=>definition(value));
  }
});

test("超出选区限制时明确提示行数",()=>{
  const {apps,tables}=setup();
  const t=tables.createTable({name:"表",columns:[{name:"名称"}]});
  assert.throws(()=>apps.save({definition:weekly,bindings:[{id:t.id,name:t.name,seq:tables.seq(),rows:Array.from({length:51},(_,i)=>String(i))}]}),/50/);
});
