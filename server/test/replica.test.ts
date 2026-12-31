import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables";
import { applyReplicaUpload, applyTablePage, tablePage, syncTables, version } from "../src/tables/replica";

function db() {
  const sql = fakeSql();
  const tables = new TablesService({sql,changed:()=>{},timeZone:()=>"UTC",note:()=>null,findNote:()=>null,searchNotes:()=>[]});
  tables.init();
  return { sql,tables };
}
type DB = ReturnType<typeof db>;
async function sync(client:DB,server:DB,loseAck=false) {
  const result=await syncTables(client.sql,async ({since,items,batch})=>{
    if (!items) return tablePage(server.sql,since);
    const seq=applyReplicaUpload(server.sql,since,items,batch);
    server.tables.replicaCommitted();
    if (loseAck) throw Error("lost ACK");
    return {seq,items:[],more:false};
  });
  client.tables.replicaCommitted();
  return result;
}
function create(d:DB) {
  return d.tables.createTable({name:"计划",columns:[{name:"品名",type:"text"},{name:"数量",type:"number"}]});
}
test("按序分页、重放丢失的确认、空闲同步不改版本",async()=>{
  const a=db(), s=db(), b=db(), t=create(a);
  for(let n=0;n<6;n++) a.tables.insertRows(t.id,Array.from({length:100},(_,i)=>({品名:String(n*100+i)})));
  await assert.rejects(sync(a,s,true),/lost ACK/);
  await sync(a,s);
  await sync(b,s);
  const contents=(d:DB)=>d.tables.rowsOf(t.id).map(({id,values,created})=>({id,values,created}));
  assert.deepEqual(contents(b),contents(s));
  assert.equal(b.tables.rowsOf(t.id).length,600);
  assert.equal(version(s.sql),601);
  assert.equal((await sync(a,s)).changed,false);
  assert.throws(()=>applyTablePage(s.sql,0,[],true),/已更新/);
  assert.throws(()=>applyTablePage(s.sql,601,[{id:"broken"} as never],true),/无效/);
});
test("不同字段合并、同一格冲突可恢复、清空回收站后离线端不会复活记录",async()=>{
  const a=db(),s=db(),t=create(s);
  const [row]=s.tables.insertRows(t.id,[{品名:"A",数量:1}]);
  await sync(a,s);
  a.tables.updateRow(t.id,row.id,{品名:"B"});
  s.tables.updateRow(t.id,row.id,{数量:2});
  assert.equal((await sync(a,s)).conflicts.length,0);
  const expected={[t.columns[0].id]:"B",[t.columns[1].id]:2};
  assert.deepEqual(s.tables.query(t.id,{}).rows[0].values,expected);
  a.tables.updateRow(t.id,row.id,{品名:"C"});
  s.tables.updateRow(t.id,row.id,{品名:"D"});
  assert.equal((await sync(a,s)).conflicts.length,1);
  assert.match(String(a.sql.exec("SELECT v FROM tbl_meta WHERE k LIKE 'conflict.%'").one().v),/"C"/);
  s.tables.deleteRows(t.id,[row.id]);
  const future=Date.now()+40*86400000;
  s.tables.purgeExpired(future);
  await sync(a,s);
  assert.equal(a.tables.rowsOf(t.id).length,0);
  a.tables.insertRows(t.id,[{品名:"offline"}]);
  s.tables.deleteTable(t.id);
  s.tables.purgeExpired(future);
  assert.equal((await sync(a,s)).conflicts.length,1);
  assert.equal(a.tables.list().length,0);
  assert.equal(a.tables.trash().length,0);
  assert.equal((await sync(a,s)).changed,false);
});

test("建议增减不依赖行版本，角标不回传为本机编辑",async()=>{
  const a=db(), s=db(), t=create(s);
  await sync(a,s);
  const seq=version(a.sql);
  const pull=(suggestions:Record<string,number>)=>syncTables(a.sql,async ({since,items})=>{
    assert.equal(items,undefined);
    return {...tablePage(s.sql,since),suggestions};
  });
  for(const counts of [{[t.id]:2},{[t.id]:1},{}]){
    assert.deepEqual((await pull(counts)).touched,[t.id]);
    assert.deepEqual(a.tables.suggestionCounts(),counts);
    assert.equal((await pull(counts)).changed,false);
    assert.equal(version(a.sql),seq);
  }
});

test("column removed while creating row",async()=>{
 const a=db(),s=db(),t=create(s);
 await sync(a,s);
 a.tables.insertRows(t.id,[{品名:"Part A",数量:123}]);
 s.tables.deleteColumn(t.id,t.columns[1].id);
 const result=await sync(a,s);
 assert.equal(a.tables.rowsOf(t.id).length,0);
 assert.equal(s.tables.rowsOf(t.id).length,0);
 assert.match(String(a.sql.exec("SELECT v FROM tbl_meta WHERE k LIKE 'conflict.%'").one().v),/123/);
 assert.ok(result.conflicts.length>0,"删除列后离线新增行携带该列，必须明确报告或拒绝")
});
test("partial batch after response loss",async()=>{
 const a=db(),s=db(),t=create(a);
 for(let i=0;i<3;i++)a.tables.insertRows(t.id,Array.from({length:100},(_,idx)=>({品名:"item"+idx,数量:i})));
 await assert.rejects(sync(a,s,true),/lost ACK/);
 const partial=s.tables.rowsOf(t.id).length;
 await sync(a,s);
 assert.equal(s.tables.rowsOf(t.id).length,300); assert.equal(partial,0,"若对外承诺整批可见，半批不能提前呈现")
});

test("服务端拒绝不存在的列和错误类型，拒绝跨版本提交暂存分片",async()=>{
  const s=db(),t=create(s), a=db();
  await sync(a,s);
  a.tables.insertRows(t.id,[{数量:12}]);
  const item=tablePage(a.sql,0).items.find(i=>"table" in i)!;
  assert.ok("table" in item);
  const seq=version(s.sql);
  for(const values of [{c123456:123},{[t.columns[1].id]:"错列"}]) {
    assert.throws(()=>applyReplicaUpload(s.sql,seq,[{...item,values}]),{status:409});
  }
  const batch={id:crypto.randomUUID(),index:0,total:2};
  assert.equal(applyReplicaUpload(s.sql,seq,[item],batch),seq);
  s.tables.insertRows(t.id,[{数量:13}]);
  assert.throws(()=>applyReplicaUpload(s.sql,seq,[item],{...batch,index:1}),{status:409});
  assert.equal(s.tables.rowsOf(t.id).length,1);
});

test("SSOT 本机删列不能隐藏另一端新行，原有行也要恢复",async()=>{
  const a=db(),s=db(),t=create(s);
  s.tables.insertRows(t.id,[{品名:"A",数量:10}]);
  await sync(a,s);
  a.tables.deleteColumn(t.id,t.columns[1].id);
  s.tables.insertRows(t.id,[{品名:"B",数量:123}]);
  const result=await sync(a,s);
  assert.ok(result.conflicts.some(x=>x.id===t.id));
  for(const d of [a,s]) {
    assert.equal(d.tables.list()[0].columns.length,2);
    assert.deepEqual(d.tables.rowsOf(t.id).map(x=>x.values[t.columns[1].id]),[10,123]);
  }
  assert.equal((await sync(a,s)).conflicts.length,0);
});

test("SSOT 强制核对保留偏离值并重建真实记录",async()=>{
  const a=db(),s=db(),t=create(s);
  const [row]=s.tables.insertRows(t.id,[{品名:"A",数量:10}]);
  await sync(a,s);
  a.sql.exec("UPDATE tbl_rows SET data=? WHERE id=?",JSON.stringify({[t.columns[1].id]:999}),row.id);
  const res=await syncTables(a.sql,async ({since,items})=>{
    assert.equal(items,undefined);
    return tablePage(s.sql,since);
  },true);
  a.tables.replicaCommitted();
  assert.match(JSON.stringify(res.conflicts),/999/);
  assert.equal(a.tables.rowsOf(t.id)[0].values[t.columns[1].id],10);
});

test("SSOT 表格助理不能用失效的选区和视图",async()=>{
  const s=db(),t=create(s);
  const [row]=s.tables.insertRows(t.id,[{品名:"A",数量:10}]);
  const table={id:t.id,name:t.name,rows:[row.id],seq:s.tables.seq(),view:t.views[0].id};
  assert.ok(s.tables.matchesSource(table));
  assert.equal(s.tables.matchesSource({...table,rows:["missing"]}),false);
  assert.equal(s.tables.matchesSource({...table,view:"missing"}),false);
  assert.equal(s.tables.matchesSource({...table,rows:Array(51).fill(row.id)}),false);
  s.tables.updateRow(t.id,row.id,{数量:123});
  assert.throws(()=>s.tables.contextFor({table}),/已变化/);
});

test("表格来源忽略无关表，关联表修改及未知版本必须拒绝",()=>{
  const {tables}=db();
  const a=tables.createTable({name:"销售"}),b=tables.createTable({name:"客户"}),c=tables.createTable({name:"费用"});
  tables.addColumn(a.id,{name:"客户",type:"relation",target:{table:b.id}});
  const ref={id:a.id,name:a.name,seq:tables.seq()};
  tables.insertRows(c.id,[{}]);
  assert.ok(tables.matchesSource(ref));
  assert.equal(tables.matchesSource({...ref,seq:tables.seq()+1}),false);
  tables.insertRows(b.id,[{}]);
  assert.equal(tables.matchesSource(ref),false);
  assert.equal(tables.list().find(x=>x.id===c.id)?.rows,1);
});

test("200 张表一次分组读取，删列检查覆盖万行表的最后一条",()=>{
  const {sql,tables}=db(),t=create({sql,tables});
  const item=tablePage(sql,0).items[0];
  assert.ok("definition" in item);
  sql.exec(`WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<200)
    INSERT INTO tbl_tables(id,name,columns,rev,seq,created,mtime) SELECT 't'||i,'表'||i,'[]',1,i,1,1 FROM n`);
  sql.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
    INSERT INTO tbl_rows(id,table_id,ord,data,rev,seq,created,mtime)
    SELECT 'r'||i,?,i,CASE WHEN i=10000 THEN ? ELSE '{}' END,1,i+200,1,1 FROM n`,
    t.id,JSON.stringify({[t.columns[1].id]:42}));
  sql.exec("UPDATE tbl_meta SET v='10200' WHERE k='seq'");
  tables.replicaCommitted();
  const exec=sql.exec;
  let queries=0,peak=0;
  sql.exec=((query:string,...args:unknown[])=>{
    queries++;
    const result=exec(query,...args);
    peak=Math.max(peak,result.rowsRead);
    return result;
  }) as typeof exec;
  const list=tables.list();
  assert.equal(list.length,200);
  assert.equal(list.find(x=>x.id===t.id)?.rows,10000);
  assert.equal(queries,1);
  peak=0;
  assert.throws(()=>applyReplicaUpload(sql,10200,[{...item,definition:{
    ...item.definition,columns:t.columns.slice(0,1)
  }}]),{status:409});
  assert.ok(peak>0 && peak<=128);
});

test("旧表新增工作表后两个设备同步工作簿和页签，保留原表与视图 ID", async()=>{
  const a=db(), s=db(), b=db(), t=create(a);
  await sync(a,s);
  await sync(b,s);
  const second=a.tables.addSheet(t.id,"库存");
  assert.throws(()=>a.tables.addSheet(t.id,"库存"));
  await sync(a,s);
  await sync(b,s);
  b.tables.renameSheet(t.id,"清单");
  b.tables.renameWorkbook(second.id,"采购");
  await sync(b,s);
  await sync(a,s);
  const sheets=a.tables.sheets(a.tables.get(second.id)!);
  assert.deepEqual(sheets.map(t=>t.workbook?.sheet),["清单","库存"]);
  assert.ok(sheets.every(t=>t.workbook?.name==="采购"));
  b.tables.deleteWorkbook(second.id,[t.id,second.id]);
  await sync(b,s);
  await sync(a,s);
  assert.equal(a.tables.list().length,0);
  assert.equal(a.tables.trash().length,2);
  a.tables.restoreTable(t.id);
  await sync(a,s);
  await sync(b,s);
  assert.equal(b.tables.sheets(b.tables.get(t.id)!).length,2);
  assert.equal(sheets[0].id,t.id);
  assert.deepEqual(sheets[0].views,t.views);
});

test("跨页 INDEX/MATCH、ROUND、手填价和空行在同步与 Excel 往返后保持一致",async()=>{
  const {makeXlsx}=await import("../src/export/xlsx");
  const {xlsxSheets}=await import("../src/attach/office");
  const a=db(), server=db(), b=db();
  const match=(n:number)=>"=INDEX('类别 表'!$C:$C, MATCH($B"+n+", '类别 表'!$B:$B, 0))";
  const sheets=await xlsxSheets(makeXlsx([
    {name:"类别 表",rows:[[],["","类别","毛利"],["","常规",0.25],["","特殊",0.5]]},
    {name:"成本",rows:[["商品","类别","毛利","成本","报价"],
      ["甲","常规",match(2),105,"=ROUND(D2/(1-C2),-1)"],
      [],["乙","特殊",0.2,160,210],["丙","特殊",match(5),80,"=ROUND(D5/(1-C5),-1)"]]},
    {name:"核算",rows:[["商品","报价"],["甲","=INDEX(成本!E:E,MATCH(A2,成本!A:A,0))"]]}
  ],"产品"));
  const {tables:[categories,cost,summary],summary:plan}=a.tables.importWorkbook("产品",sheets);
  assert.equal(plan.linked,5);
  assert.deepEqual(categories.columns.map(c=>c.name),["类别","毛利"]);
  await sync(a,server);
  await sync(b,server);
  const svc=b.tables;
  const prices=()=>svc.query(cost.id,{}).rows.map(row=>row.values[cost.columns[4].id]);
  assert.deepEqual(prices(),[140,null,210,160]);
  svc.updateRow(categories.id,svc.rowsOf(categories.id)[0].id,{"毛利":0.5});
  assert.deepEqual(prices(),[210,null,210,160]);
  assert.equal(svc.matrix(summary.id).rows[0][1],210);
  svc.deleteWorkbook(cost.id,[categories.id,cost.id,summary.id]);
  svc.restoreTable(summary.id);
  assert.deepEqual(prices(),[210,null,210,160]);
  assert.equal(svc.matrix(summary.id).rows[0][1],210);
  const output=await xlsxSheets(svc.exportFile(cost.id,"xlsx").data);
  assert.equal(output[1].formulas.length,4);
  assert.equal(output[1].rows[3][4],"210");
  const copy=svc.importWorkbook("重导",output);
  assert.equal(copy.summary.linked,5);
  assert.equal(svc.matrix(copy.tables[2].id).rows[0][1],210);
  assert.equal(copy.tables[1].columns.length,cost.columns.length);
});

test("汇率变更重算实际毛利，工作簿目录与公式可同步并往返 Excel",async()=>{
  const {makeXlsx}=await import("../src/export/xlsx");
  const {xlsxSheets}=await import("../src/attach/office");
  const {acceptQuote}=await import("../src/tables/rates");
  const a=db(), server=db(), b=db();
  const sheets=await xlsxSheets(makeXlsx([
    {name:"报价",rows:[["成本","价格","毛利","数量","合计"],
      [113,20,'=IFERROR(__xludf.DUMMYFUNCTION("1-(A2/GOOGLEFINANCE(""CURRENCY:USDCNY"")/1.13)/(B2/2)"),0.2)',2,"=SUMPRODUCT(B:B,D:D)"],
      [226,30,"",3,"=SUM(A:A)"],[0,0,"",0,"=A2+1*A3"]]},
    {name:"产品",rows:[["商品"],["甲"]]}
  ],"产品"));
  const {tables:[cost,items],summary}=a.tables.importWorkbook("产品",sheets);
  assert.equal(summary.linked,4);
  a.tables.moveBook(cost.id,"项目/价格");
  await sync(a,server);
  await sync(b,server);
  const svc=b.tables;
  for(const {id} of [cost,items]) assert.equal(svc.get(id)?.workbook?.folder,"项目/价格");
  const rows=()=>svc.matrix(cost.id).rows;
  assert.deepEqual(rows().map(r=>r[4]),[130,339,339]);
  const at=Date.now();
  for(const rate of [6.7,7]) {
    assert.ok(acceptQuote({rate,at}));
    assert.ok(Math.abs(Number(rows()[0][2])-(1-113/rate/1.13/10))<1e-10);
  }
  const copy=svc.importWorkbook("重导",await xlsxSheets(svc.exportFile(cost.id,"xlsx").data));
  assert.equal(copy.summary.linked,4);
});

test("跨表单选从损坏的列表和唯一 MATCH 恢复，范围动态更新且公式按名称往返",async()=>{
  const {makeXlsx}=await import("../src/export/xlsx");
  const {xlsxSheets}=await import("../src/attach/office");
  const {formulaRefs}=await import("../src/tables/formulaNames");
  const a=db(),server=db(),client=db();
  const files=await xlsxSheets(makeXlsx([
    {name:"Product Category",rows:[["类别","毛利"],["甲",0.25],["乙",0.5],["乙",0.5],["",0.3]]},
    {name:"产品",rows:[["商品","分类","利润"],["产品1","甲","=INDEX('Product Category'!B:B,MATCH(B2,'Product Category'!A:A,0))"]],
      lists:[{sqref:"B2:B10",formula:"#REF!"}]},
    {name:"明细",rows:[["分类","别名"],["乙","旧值"]],lists:[
      {sqref:"A2:A3",formula:"'Product Category'!$A$3:$A$4"},{sqref:"B2",formula:"#REF!"}]}
  ],"产品"));
  const {tables:[source,product,detail]}=a.tables.importWorkbook("产品",files);
  assert.equal(detail.columns[1].choiceRange,undefined);
  await sync(a,server);
  await sync(client,server);
  const svc=client.tables;
  const values=(t:typeof source,j:number)=>svc.rangeChoices(svc.get(t.id)!.columns[j].choiceRange!).map(x=>x.name);
  assert.deepEqual(values(product,1),["甲","乙"]);
  assert.deepEqual(values(detail,0),["乙"]);
  const id=svc.rowsOf(product.id)[0].id;
  assert.throws(()=>svc.updateRow(product.id,id,{分类:"未定义"}));
  svc.updateRow(product.id,id,{分类:"乙"});
  assert.equal(svc.matrix(product.id).rows[0][2],0.5);
  svc.insertRows(source.id,[{类别:"丙",毛利:0.4}]);
  assert.deepEqual(values(product,1),["甲","乙","丙"]);
  assert.deepEqual(values(detail,0),["乙"]);
  const formula=product.columns[2].formula!;
  const display=formulaRefs(formula,product,svc.list());
  assert.equal(display,"XLOOKUP({分类},{Product Category.类别},{Product Category.毛利})");
  assert.equal(formulaRefs(display,product,svc.list(),true),formula);
  assert.ok(svc.describe(product).includes(display));
  assert.equal(formulaRefs('“{分类}”',product,svc.list(),true),'“{分类}”');
  assert.equal(formulaRefs('"{分类}"',product,svc.list(),true),'"{分类}"');
  svc.updateColumn(source.id,source.columns[1].id,{name:"新毛利"});
  assert.match(formulaRefs(formula,product,svc.list()),/Product Category\.新毛利/);
  const copy=svc.importWorkbook("重导",await xlsxSheets(svc.exportFile(product.id,"xlsx").data));
  assert.deepEqual(values(copy.tables[2],0),["乙"]);
  assert.deepEqual(values(copy.tables[1],1),["甲","乙","丙"]);
  svc.updateColumn(product.id,product.columns[1].id,{choiceRange:null});
  assert.equal(svc.matrix(product.id).rows[0][1],"乙");
});

test("颜色按视图与行列 ID 同步，改名及排序后保持，恢复默认可同步",async()=>{
  const a=db(),server=db(),client=db();
  const t=a.tables.createTable({name:"订单",columns:[{name:"产品",type:"text"}]});
  const [first]=a.tables.insertRows(t.id,[{产品:"甲"},{产品:"乙"}]);
  const col=t.columns[0].id;
  const paint={["c/"+col]:{fill:"#eeeeee"},["r/"+first.id]:{ink:"#bb0000"},["s/"+first.id+"/"+col]:{fill:"#ffffdd"}};
  const [view]=t.views;
  a.tables.updateTable(t.id,{views:[{...view,paint,sorts:[{column:col,desc:true}]}]});
  a.tables.updateColumn(t.id,col,{name:"商品"});
  await sync(a,server);
  await sync(client,server);
  const synced=client.tables.get(t.id)!.views[0];
  assert.deepEqual(synced.paint,paint);
  client.tables.updateTable(t.id,{views:[{...synced,paint:{}}]});
  await sync(client,server);
  await sync(a,server);
  assert.deepEqual(a.tables.get(t.id)?.views[0].paint,{});
});

test("恢复旧版单页删除时只补缺失的跨页引用，保留后续修改并同步",async()=>{
  const {makeXlsx}=await import("../src/export/xlsx");
  const {xlsxSheets}=await import("../src/attach/office");
  const a=db(),server=db(),client=db(),svc=a.tables;
  const sheets=await xlsxSheets(makeXlsx([
    {name:"类别",rows:[["名称","毛利"],["甲",0.25],["乙",0.5]]},
    {name:"产品",rows:[["商品","分类","利润","成本"],["灯","甲","=INDEX(类别!B:B,MATCH(B2,类别!A:A,0))",800]],
      lists:[{sqref:"B2:B10",formula:"#REF!"}]},
    {name:"汇总",rows:[["备注","合计"],["旧","=SUM(产品!D2:D2)"]]}
  ],"价格"));
  const {tables:[category,product,total]}=svc.importWorkbook("价格",sheets);
  const range=product.columns.find(c=>c.sheetRange)!;
  const fixed=total.columns.find(c=>c.type==="relation")!;
  assert.ok(range && fixed);
  await sync(a,server);
  // Before the fix, deleting a sheet removed its incoming columns first.
  svc.deleteColumn(product.id,range.id);
  svc.deleteTable(category.id);
  svc.updateRow(product.id,svc.rowsOf(product.id)[0].id,{成本:1234});
  svc.deleteColumn(total.id,fixed.id);
  svc.deleteTable(product.id);
  svc.updateRow(total.id,svc.rowsOf(total.id)[0].id,{备注:"保留"});
  svc.restoreTable(category.id);
  svc.updateRow(category.id,svc.rowsOf(category.id)[0].id,{毛利:0.45});
  svc.restoreTable(product.id);
  const check=(s:TablesService)=>{
    assert.equal(s.matrix(product.id).rows[0][2],0.45);
    assert.equal(s.matrix(product.id).rows[0][3],1234);
    assert.deepEqual(s.matrix(total.id).rows[0].slice(0,2),["保留",1234]);
    assert.ok(s.get(product.id)!.views[0].hidden.includes(range.id));
  };
  check(svc);
  await sync(a,server);
  await sync(client,server);
  check(client.tables);
  svc.deleteTable(product.id);
  svc.restoreTable(product.id);
  check(svc);
  assert.equal(svc.get(total.id)!.columns.filter(c=>c.id===fixed.id).length,1);
});

test("批量删列和删行跨同步分页，不遗漏记录，保留行序和恢复历史",async()=>{
  const source=db(), target=db(), t=create(source), svc=source.tables;
  const rows=svc.insertRows(t.id,Array.from({length:305},(_,i)=>({品名:"商品"+i,...(i?{数量:i}:{})})));
  assert.deepEqual(svc.row(t.id,rows[1].id),rows[1]);
  const edited=svc.updateRow(t.id,rows[1].id,{数量:42});
  assert.deepEqual(svc.row(t.id,rows[1].id),edited);
  await sync(source,target);
  const before=svc.seq();
  svc.deleteColumn(t.id,t.columns[1].id);
  assert.equal(svc.seq()-before,305);
  const changed=svc.rowsOf(t.id);
  assert.equal(changed[0].rev,rows[0].rev);
  assert.equal(changed[1].rev,edited.rev+1);
  assert.equal(new Set(changed.map(r=>r.seq)).size,305);
  await sync(source,target);
  assert.deepEqual(target.tables.rowsOf(t.id).map(r=>r.values),changed.map(r=>r.values));
  const ids=changed.slice(1,301).map(r=>r.id);
  assert.throws(()=>svc.deleteRows(t.id,ids,"user",rows.slice(1,301).map(r=>r.rev)),/已变化/);
  const start=svc.seq();
  assert.equal(svc.deleteRows(t.id,[...ids,ids[0]]),300);
  assert.equal(svc.seq()-start,300);
  await sync(source,target);
  assert.deepEqual(target.tables.rowsOf(t.id).map(r=>r.id),[rows[0].id,...rows.slice(301).map(r=>r.id)]);
  const log=svc.history(t.id,{row:ids[260]}).entries[0];
  assert.equal(log.action,"delete");
  svc.restoreLog(t.id,log.n);
  assert.equal(svc.rowsOf(t.id)[1].values[t.columns[0].id],"商品261");
});

test("定位插入、连续挤入同一间隙和多行移动保持同步顺序",async()=>{
  const a=db(),s=db(),b=db(),t=create(a),svc=a.tables;
  const [x,y,z]=svc.insertRows(t.id,[{品名:"甲"},{品名:"乙"},{品名:"丙"}]);
  await sync(a,s);await sync(b,s);
  const [head]=svc.insertRows(t.id,[{品名:"首"}],{before:x.id});
  for(let i=0;i<64;i++)svc.insertRows(t.id,[{品名:String(i)}],{after:x.id});
  const list=()=>svc.rowsOf(t.id).map(r=>r.values[t.columns[0].id]);
  assert.deepEqual(list(),["首","甲",...Array.from({length:64},(_,i)=>String(63-i)),"乙","丙"]);
  svc.moveRows(t.id,[y.id,z.id],x.id);
  assert.deepEqual(list().slice(0,4),["首","乙","丙","甲"]);
  svc.moveRows(t.id,[head.id],null,undefined,4);
  assert.deepEqual(list().slice(0,4),["乙","丙","甲","首"]);
  assert.throws(()=>svc.moveRows(t.id,[head.id],"missing"),/位置/);
  const cols=svc.addColumn(t.id,{name:"备注",type:"text"},undefined,t.columns[0].id,2).columns;
  assert.deepEqual(cols.map(c=>c.name),["备注","备注 2","品名","数量"]);
  svc.reorderColumns(t.id,[cols[2].id,cols[3].id,cols[0].id,cols[1].id]);
  await sync(a,s);await sync(b,s);
  assert.deepEqual(b.tables.rowsOf(t.id).map(r=>r.values[t.columns[0].id]),list());
  assert.deepEqual(b.tables.need(t.id).columns.map(c=>c.name),["品名","数量","备注","备注 2"]);
});

test("合并按行列 ID 同步，排序打散后展开，拆分保留原数据",async()=>{
  const {projectMerges}=await import("../src/tables/merges");
  const a=db(),s=db(),t=create(a),svc=a.tables;
  const rows=svc.insertRows(t.id,[{品名:"甲",数量:11},{品名:"乙",数量:22},{品名:"丙",数量:33}]);
  const region={rows:rows.slice(0,2).map(r=>r.id),columns:t.columns.map(c=>c.id)};
  const apply=(merges:typeof region[])=>svc.updateTable(t.id,{views:[{...t.views[0],merges}]});
  assert.throws(()=>apply([region,region]),/重叠/);
  apply([region]);
  await sync(a,s);
  const projected=()=>projectMerges(s.tables.need(t.id).views[0].merges,s.tables.rowsOf(t.id),t.columns);
  assert.deepEqual(projected(),[{top:0,bottom:1,left:0,right:1}]);
  svc.moveRows(t.id,[rows[2].id],rows[1].id);await sync(a,s);
  assert.deepEqual(projected(),[]);
  svc.moveRows(t.id,[rows[2].id],null);await sync(a,s);
  assert.equal(projected().length,1);
  apply([]);await sync(a,s);
  assert.deepEqual(projected(),[]);
  assert.deepEqual(s.tables.matrix(t.id).rows,[["甲",11],["乙",22],["丙",33]]);
});

test("跨页矩形、固定下拉和查找经过两端行列操作后保持同步",async()=>{
  const {makeXlsx}=await import("../src/export/xlsx");
  const {xlsxSheets}=await import("../src/attach/office");
  const a=db(),server=db(),b=db();
  const {tables:[src,dst]}=a.tables.importWorkbook("同步",await xlsxSheets(makeXlsx([
    {name:"来源",rows:[["类别","单价","其他"],["甲",1,2],["乙",3,4],["丙",5,6]]},
    {name:"结果",rows:[["分类","总和","查找"],["乙","=SUM(来源!B2:C3)","=VLOOKUP(A2,来源!A2:B3,2,FALSE)"]],
      lists:[{sqref:"A2:A30",formula:"来源!$A$2:$A$3"}]}
  ],"同步")));
  await sync(a,server);await sync(b,server);
  const svc=b.tables;
  const [first,second]=svc.rowsOf(src.id);
  const middle=svc.addColumn(src.id,{name:"新增",type:"number"},src.columns[1].id).columns[2];
  const [row]=svc.insertRows(src.id,[{类别:"新",单价:10,新增:20,其他:30}],{after:first.id});
  svc.moveRows(src.id,[second.id],null);
  await sync(b,server);await sync(a,server);
  const choices=()=>a.tables.rangeChoices(a.tables.need(dst.id).columns[0].choiceRange!).map(x=>x.name);
  assert.deepEqual(choices(),["甲","新","乙"]);
  assert.deepEqual(a.tables.matrix(dst.id).rows[0].slice(1,3),[70,3]);
  a.tables.deleteColumn(src.id,middle.id);
  a.tables.deleteRows(src.id,[row.id]);
  await sync(a,server);await sync(b,server);
  assert.deepEqual(svc.matrix(dst.id).rows[0].slice(1,3),[10,3]);
  const book=await xlsxSheets(svc.exportFile(dst.id,"xlsx").data);
  assert.equal(book[1].formulas[0].text,"SUM('来源'!B2:C2,'来源'!B4:C4)");
  svc.deleteColumn(src.id,src.columns[1].id);
  assert.deepEqual(svc.matrix(dst.id).rows[0].slice(1,3),[6,"#REF!"]);
});

test("工作簿解绑与冲突回滚均能清空 workbook 字段，后续 24 小时强制核对不再死循环报错",async()=>{
  const a=db(), s=db();
  const t=create(s);
  s.tables.insertRows(t.id,[{品名:"A",数量:10}]);
  // 先将表归入工作簿并同步到客户端 a
  const withBook=tablePage(s.sql,0).items.find(i=>i.id===t.id)!;
  assert.ok("definition" in withBook);
  applyTablePage(s.sql,version(s.sql),[{
    ...withBook,
    definition:{...withBook.definition,workbook:{id:"w123456789",name:"季度工作簿",sheet:"计划",position:0}},
  }],true);
  s.tables.replicaCommitted();
  await sync(a,s);
  assert.equal(a.tables.need(t.id).workbook?.id,"w123456789");

  // 服务端解除工作簿绑定（workbook: undefined -> NULL），同步到 a 后应清空 workbook
  const detached={...withBook,definition:{...withBook.definition,workbook:undefined}};
  applyTablePage(s.sql,version(s.sql),[detached],true);
  s.tables.replicaCommitted();
  await sync(a,s);
  assert.equal(a.tables.need(t.id).workbook,undefined);

  // 触发 24h audit 核对：本地存储与 base 完全一致，不应产生任何伪造的 audit 冲突
  const audited=await syncTables(a.sql,async ({since,items})=>{
    if (!items) return tablePage(s.sql,since);
    const seq=applyReplicaUpload(s.sql,since,items);
    s.tables.replicaCommitted();
    return {seq,items:[],more:false};
  },true);
  assert.equal(audited.conflicts.length,0);

  // 客户端离线同时给独立表挂上 workbook 并做冲突删列，被服务端新行拒绝回滚后 workbook 也应恢复为空
  applyTablePage(a.sql,version(a.sql),[{
    ...detached,
    definition:{
      ...detached.definition,
      columns:[detached.definition.columns[0]],
      workbook:{id:"w987654321",name:"本地工作簿",sheet:"计划",position:0},
    },
  }]);
  a.tables.replicaCommitted();
  s.tables.insertRows(t.id,[{品名:"B",数量:99}]);
  const rolledBack=await sync(a,s);
  assert.ok(rolledBack.conflicts.some(c=>c.id===t.id));
  assert.equal(a.tables.need(t.id).workbook,undefined);
  const afterRollbackAudit=await syncTables(a.sql,async ({since})=>tablePage(s.sql,since),true);
  assert.equal(afterRollbackAudit.conflicts.length,0);
});


import { isTablePurge } from "../web/lib/tableCommands";
test("#577: a replicated purge is a server command and does not poison subsequent uploads",async()=>{
  const client=db(), server=db(), t=create(server);
  await sync(client,server);
  client.tables.deleteTable(t.id);
  await sync(client,server);
  const path="/tables/"+t.id+"?permanent=1";
  assert.ok(isTablePurge("DELETE",path));
  assert.ok(isTablePurge("delete",path));
  assert.ok(!isTablePurge("DELETE","/tables/"+t.id));
  assert.ok(!isTablePurge("GET",path));
  const url=new URL(path,"https://server");
  const res=await server.tables.handleHTTP(new Request(url,{method:"DELETE"}),["tables",t.id],url);
  assert.equal(res.status,200);
  await sync(client,server);
  assert.deepEqual(client.tables.trash(),[]);
  const next=create(client);
  await sync(client,server);
  assert.ok(server.tables.get(next.id));
  assert.deepEqual(server.tables.trash(),[]);
});
