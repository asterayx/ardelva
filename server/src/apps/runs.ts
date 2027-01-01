import { modelArray, catalog, calculateQuote, weekly, prospect } from "./cases";
import { quotePDF, quoteText } from "./quotation";
import type { SearchHit } from "../tools/search";
import { AppError, check, definition, currentBinding, numeric } from "./index";
import type { AppRows, AppRun, Binding, RunInput, SavedApp } from "./types";
import type { TablesService } from "../tables";

interface Host {
  language?:"zh"|"en";
  sql: SqlStorage;
  tables: TablesService;
  atomic<T>(work:()=>T):T;
  search?:(query:string)=>Promise<SearchHit[]>;
  execute(data:string, validate:()=>void):Promise<string>;
  record?(run:AppRun, title:string, inputs:string):void;
}

function validRows(value:unknown): asserts value is AppRows {
  check(Array.isArray(value) && value.length>0 && value.length<=50 && JSON.stringify(value).length<=40000 &&
    value.every(row=>row && typeof row==="object" && !Array.isArray(row) &&
      Object.keys(row).length>0 && Object.keys(row).length<=50 &&
      Object.entries(row).every(([k,v])=>k.trim() && k.length<=100 &&
        (typeof v==="string" ? v.length<=2000 : Number.isFinite(v)))), "表格结果无效，请调整说明后重试");
}

function tableRows(raw:string):AppRows {
  const rows=modelArray(raw,"表格结果无效，请调整说明后重试");
  for(const row of rows){
    if(row && typeof row==="object")for(const [key,value] of Object.entries(row))
      if(value===null)(row as Record<string,unknown>)[key]="";
  }
  validRows(rows);
  return rows;
}

export class AppRuns {
  constructor(private h:Host) {}
  private find(run:string) {
    const row=this.h.sql.exec<{request:string;data:string}>("SELECT request,data FROM light_app_runs WHERE run=?",run).toArray()[0];
    if (!row) return;
    const result:AppRun=JSON.parse(row.data);
    if(result.status==="running" && Date.now()-result.started>600000) {
      result.status="failed";
      this.update(result);
    }
    return {request:row.request,result};
  }
  latest(id:string, version:number) {
    const row=this.h.sql.exec<{run:string}>("SELECT run FROM light_app_runs WHERE app=? AND version=? ORDER BY rowid DESC LIMIT 1",id,version).toArray()[0];
    return row ? this.find(row.run)?.result : null;
  }
  result(run:string) { return this.find(run)?.result; }
  products(id:string,version:number) {
    const app=this.load(id,version);
    check(app.definition.scenario==="quote" && app.bindings.length===1);
    return catalog(this.h.tables,app.bindings[0]);
  }
  private update(r:AppRun) {
    this.h.sql.exec("UPDATE light_app_runs SET conv=?, data=? WHERE run=?",r.conv??null,JSON.stringify(r),r.run);
  }
  private load(id:string, version:number, snapshot?:number):SavedApp {
    const row=this.h.sql.exec<{version:number;definition:string;bindings:string}>(
      "SELECT version,definition,bindings FROM light_app_versions WHERE id=? ORDER BY version DESC LIMIT 1",id).toArray()[0];
    check(row?.version===version,"应用已更新，请重新打开",409);
    const def=definition(JSON.parse(row.definition));
    const bindings:Binding[]=def.scenario==="weekly"?[]:JSON.parse(row.bindings);
    return {id,version,definition:def,bindings:bindings.map(b=>currentBinding(this.h.tables,b,snapshot))};
  }
  private source(b:Binding) {
    const t=this.h.tables.get(b.id)!;
    const view=t.views.find(v=>v.id===b.view);
    const columns=t.columns.filter(c=>!view?.hidden.includes(c.id) && c.type!=="relation");
    const q=this.h.tables.query(b.id,{view:b.view,ids:b.rows.length?b.rows:undefined,limit:100});
    check(q.total<=100,"当前视图超过 100 行，请缩小范围");
    check(!b.rows.length || q.total===b.rows.length,"选区不在当前视图中，请重新绑定",409);
    return {name:t.name,columns:columns.map(c=>c.name),rows:q.rows.map(r=>columns.map(c=>r.values[c.id]??null))};
  }
  private mismatch(b:Binding,rows:AppRows,normalize=false) {
    const table=this.h.tables.get(b.id)!;
    const hidden=table.views.find(v=>v.id===b.view)?.hidden;
    for(const row of rows)for(const [key,value] of Object.entries(row)){
      const col=table.columns.find(c=>c.name===key && !hidden?.includes(c.id));
      if(col?.type==="text"){
        if(typeof value==="string")continue;
        if(normalize && Number.isFinite(value)){row[key]=String(value);continue;}
      }
      if(col?.type==="number"){
        if(value==="" || typeof value==="number")continue;
        if(normalize && numeric(value)){row[key]=Number(value);continue;}
      }
      return key;
    }
  }
  async start(body:RunInput):Promise<AppRun> {
    check(body && typeof body.run==="string" && /^[a-f0-9-]{36}$/i.test(body.run) &&
      typeof body.id==="string" && Number.isSafeInteger(body.version) && typeof body.trial==="boolean" && Array.isArray(body.values));
    const {id,version,run,trial,values}=body;
    const request=JSON.stringify([id,version,trial,values,body.lines,body.search]);
    const prior=this.find(run);
    if(prior) {
      check(prior.request===request,"运行参数已变化，请重新运行",409);
      return prior.result;
    }
    const snapshot=this.h.tables.seq();
    const app=this.load(id,version,snapshot);
    const def=app.definition;
    check(values.length===def.inputs.length && values.every((v,i)=>typeof v==="string" && (v.trim() || (def.scenario==="weekly" && i>0))),"请填写所有参数");
    const inputs=definition({...def,inputs:def.inputs.map((f,i)=>({...f,value:values[i]}))}).inputs;
    const data=JSON.stringify({instructions:def.instructions,output:def.output,inputs,tables:def.scenario?[]:app.bindings.map(b=>this.source(b))});
    check(data.length<=48000,"资料过长，请缩小选区或减少输入");
    const r:AppRun={id,version,run,trial,started:Date.now(),status:"running"};
    if(!trial) this.h.sql.exec("INSERT INTO light_app_runs(run,app,version,request,data) VALUES(?,?,?,?,?)",run,id,version,request,JSON.stringify(r));
    try {
      const validate=()=>{this.load(id,version,snapshot);};
      const [b]=app.bindings;
      const filename=def.name.replace(/[^a-zA-Z0-9一-鿿_-]/g,"_")+"-"+run.slice(0,8);
      const en=this.h.language==="en";
      let raw:string;
      if(def.scenario==="quote"){
        const quote=calculateQuote(values[0],catalog(this.h.tables,b,body.lines),body.lines);
        raw=quoteText(quote,en);
        r.file={name:filename+".pdf",format:"pdf",content:quotePDF(quote,en)};
      } else if(def.scenario==="weekly"){
        raw=await weekly(def,values,this.h.execute,validate,en);
        r.file={name:filename+".md",format:"md",content:raw};
      } else if(def.scenario==="leads"){
        check(body.search===true && this.h.search,"请确认本次联网搜索并配置网页搜索服务");
        const {leads,rows}=await prospect(this.h.tables,b,def,values,this.h.search,this.h.execute,validate);
        r.leads=leads;
        raw=leads.map(l=>[l.name,l.url,...(l.mixedLanguage?[en?"The draft may mix languages. Review it before use.":"草稿可能混入其他语言，请核对后再使用。"]:[]),l.draft].join("\n")).join("\n\n")||(en?"No new customers matched the filters":"未找到符合筛选条件的新客户");
        if(!trial && rows.length) r.proposal={seq:snapshot,target:b.id,name:b.name,rows,token:crypto.randomUUID(),committed:false};
      } else raw=(await this.h.execute(data,validate)).trim();
      validate();
      if(!trial) check(this.find(run)?.result.status==="running","运行已过期，请重新运行",409);
      check(raw && raw.length<=60000,"没有有效结果，请调整参数后重试");
      r.text=raw;
      if(def.output==="table") {
        const rows=tableRows(raw);
        if(app.bindings.length===1){
          const column=this.mismatch(b,rows,true);
          if(!trial && column)r.appendIssue=en?"Cannot append. Check the name, visibility and type of column “"+column+"”.":"无法追加，请检查「"+column+"」列的名称、可见性和类型。";
          else if(!trial){
            const numericColumns=this.h.tables.get(b.id)!.columns
              .filter(c=>c.type==="number" && rows.some(row=>Object.hasOwn(row,c.name))).map(c=>c.name);
            r.proposal={seq:snapshot,target:b.id,name:b.name,rows,numericColumns,token:crypto.randomUUID(),committed:false};
          }
        } else if(!trial)r.appendIssue=en?"Connect exactly one table to append rows.":"追加结果需要绑定一张表格。";
        r.text=JSON.stringify(rows,null,2);
      }
      r.status="done";
      if(trial) return r;
      this.h.atomic(()=>{
        if(this.h.record){
          r.conv=crypto.randomUUID().toUpperCase();
          this.h.record(r,def.name,inputs.map(f=>f.label+" · "+f.value).join("\n"));
          this.h.tables.journal?.result(r.run,r.conv,def.name,r.file?.name);
        }
        this.update(r);
      });
      return r;
    } catch(e) {
      if(!trial) this.update({id,version,run,trial,started:r.started,status:"failed"});
      if(e instanceof AppError) throw e;
      throw new AppError("应用运行失败，请检查模型配置或稍后重试",502);
    }
  }

  // Only this explicit review endpoint can change a business table. Never dispatch model tools.
  review(body:{run:string;token:string;rows:AppRows;confirm:boolean}) {
    check(body && typeof body.run==="string" && typeof body.confirm==="boolean");
    validRows(body.rows);
    return this.h.atomic(()=>{
      const r=this.find(body.run)?.result;
      const p=r?.proposal;
      check(r && r.status==="done" && !r.trial && p && p.token===body.token,"待写入内容已变化，请重新审核",409);
      if(r.leads) {
        const keys=body.rows.map(row=>JSON.stringify(row));
        check(body.confirm && new Set(keys).size===keys.length && keys.every(k=>p.rows.some(row=>JSON.stringify(row)===k)),
          "只允许追加已审核的候选客户",409);
      }
      if(body.confirm) {
        check((r.leads && !p.committed) || JSON.stringify(p.rows)===JSON.stringify(body.rows),"请先更新预览再确认",409);
        if(p.committed) return r;
      }
      check(!p.committed,"已提交",409);
      check(p.seq!==undefined,"待写入内容已变化，请重新审核",409);
      const app=this.load(r.id,r.version,p.seq);
      const b=app.bindings[0];
      const reviewed=body.confirm?body.rows:structuredClone(body.rows);
      check(b?.id===p.target && !this.mismatch(b,reviewed,!body.confirm),"只支持匹配的文本和数字列");
      if(body.confirm) {
        const columns=this.h.tables.get(b.id)!.columns;
        p.rows=reviewed;
        const rows=p.rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>
          [columns.find(c=>c.name===k)!.id,v])));
        this.h.tables.insertRows(b.id,rows,{by:"assistant",conv:r.conv});
        p.committed=true;
      } else {
        p.rows=reviewed;
        p.token=crypto.randomUUID();
      }
      this.update(r);
      return r;
    });
  }
}
