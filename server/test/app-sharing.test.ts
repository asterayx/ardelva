import {test} from "node:test";
import assert from "node:assert/strict";
import {fakeSql} from "./memory-helpers";
import {TablesService} from "../src/tables";
import {LightApps} from "../src/apps";
import {exportCopy,installCopy} from "../src/apps/sharing";
import {specialize,type SavedApp} from "../src/apps/types";
import {validMode} from "../src/shareContent";

const original:SavedApp={
  id:"owner-app",version:3,
  definition:{name:"项目统计",output:"document",instructions:"从内部项目清单按客户汇总，不展示 view-private、row-private 和 owner-table",
    inputs:[{label:"客户",kind:"text",value:"敏感客户信息"},{label:"地址",kind:"text",value:"secret@example.com"}]},
  bindings:[{id:"owner-table",view:"view-private",name:"内部项目清单",seq:1039,rows:["row-private"]}],
};
function recipient() {
  const sql=fakeSql();
  const tables=new TablesService({sql,timeZone:()=>"UTC",note:()=>null,findNote:()=>null,searchNotes:()=>[],changed:()=>{}});
  tables.init();
  const apps=new LightApps({sql,tables:()=>tables,messages:()=>assert.fail(),complete:async()=>assert.fail()});
  const create=(name:string,columns:{name:string;type?:"text"|"number"}[])=>{
    const table=tables.createTable({name,columns});
    return {id:table.id,view:table.views[0].id,seq:tables.seq(),rows:[],name:"client label"};
  };
  return {tables,apps,create};
}

test("固定副本只保留定义、版本和所需表数，清除默认值和私人引用",()=>{
  const copy=exportCopy(original);
  assert.deepEqual(Object.keys(copy).sort(),["definition","tables","version"]);
  assert.equal(copy.version,3);
  assert.equal(copy.tables,1);
  assert.doesNotMatch(JSON.stringify(copy),/敏感客户|secret|owner-|private|内部项目清单|1039/);
  assert.ok(copy.definition.inputs.every(i=>i.value===""));
  assert.equal(original.definition.inputs[0].value,"敏感客户信息");
  assert.ok(validMode("app","fixed"));
  assert.ok(!validMode("app","live") && !validMode("app","publish"));
});
test("应用名、参数及说明中的联系方式、凭证和隐形字符在发布前拦截",()=>{
  for(const sample of ["Bearer private_key","abc@corp.example","https://company.example","138 0000 1122","密钥：abcdef","sk-1234abcd","a\u200bb"]) {
    const d=original.definition;
    for(const patch of [{name:sample},{instructions:sample},{inputs:[{label:sample,value:"",kind:"text" as const}]}])
      assert.throws(()=>exportCopy({...original,definition:{...d,...patch}}),/凭证/);
  }
});

test("接收只绑定本人已提交视图，拒绝缺失、伪造、过期或跨选区的资料",()=>{
  const {apps,tables,create}=recipient();
  const copy=exportCopy(original);
  const b=create("本地项目",[{name:"名称"}]);
  for(const refs of [[],original.bindings,[{...b,view:"wrong"}],[{...b,rows:["other"]}],[b,b]])
    assert.throws(()=>installCopy(apps,tables,copy,refs));
  tables.insertRows(b.id,[{名称:"个人记录"}]);
  assert.throws(()=>installCopy(apps,tables,copy,[b]));
  assert.equal(apps.list().length,0);
  const saved=installCopy(apps,tables,copy,[{...b,seq:tables.seq()}]);
  assert.equal(saved.bindings[0].name,"本地项目");
  assert.equal(saved.version,1);
  assert.notEqual(saved.id,original.id);
});

test("报价与获客校验可用列，不匹配时不创建应用，周报无需绑定即可独立保存",()=>{
  const {apps,tables,create}=recipient();
  const b=create("普通表",[{name:"名称"}]);
  for(const scenario of ["quote","leads"] as const){
    const copy=exportCopy({...original,definition:specialize(original.definition,scenario)});
    assert.throws(()=>installCopy(apps,tables,copy,[b]),/目录价|来源链接/);
  }
  assert.equal(apps.list().length,0);
  const weekly=exportCopy({...original,definition:specialize(original.definition,"weekly"),bindings:[]});
  assert.equal(installCopy(apps,tables,weekly,[]).definition.scenario,"weekly");
});

test("短表名和默认值不破坏参数名和说明",()=>{
  const copy=exportCopy({...original,bindings:[{...original.bindings[0],name:"客户"}],
    definition:{...original.definition,instructions:"用德语撰写德国客户的邮件",inputs:[
      {label:"客户类型",kind:"text",value:"德国"},{label:"语言",kind:"text",value:"德语"}]}});
  assert.equal(copy.definition.inputs[0].label,"客户类型");
  assert.equal(copy.definition.instructions,"用德语撰写德国客户的邮件");
  assert.ok(copy.definition.inputs.every(i=>!i.value));
});
