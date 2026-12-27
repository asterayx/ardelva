import {readZip} from "../attach/zip";
import {ZipWriter,crc32} from "../export/zip";
import {applyTablePage,backfillConvertedAutoNumbers,checkDefinitions,checkReplicaConstraints,valid,type Change,version} from "./replica";
import {TableError} from "./engine";
import {LIMITS,SUMMARY_FNS,type TableMeta,type Column,type TableView} from "./types";
import {validCondFormats,validDashboardCharts,validFilterGroups,validFrozenCols,validFrozenRows} from "./presentation";
import type {TablesService} from "./index";

type Entry=Change & {mtime:number};
type Sheet=Entry & {definition:Extract<Change,{definition:unknown}>["definition"]};
interface Archive {format:"ardelva.workbook";version:1;items:Entry[]}
export const part="ardelva/workbook.json";
export function snapshot(sql:SqlStorage,tables:TableMeta[]):Archive {
  const items:Entry[]=[];
  for(const {id,created,mtime,workbook,name,description,columns,views} of tables){
    items.push({id,created,mtime,deleted:false,definition:{name,description,columns,views,...(workbook?{workbook}:{})}});
  }
  for(const table of tables){
    const rows=sql.exec<{id:string;ord:number;created:number;mtime:number;data:string}>(
      "SELECT id,ord,created,mtime,data FROM tbl_rows WHERE table_id=? AND deleted=0 ORDER BY ord,created",table.id);
    for(const {data,...r} of rows)items.push({...r,table:table.id,deleted:false,values:JSON.parse(data)});
  }
  return {format:"ardelva.workbook",version:1,items};
}
export function pack(book:Archive) {
  const zip=new ZipWriter();
  zip.add("workbook.json",JSON.stringify(book));
  return zip.finish();
}
function sheets(book:Archive){return book.items.filter((x):x is Sheet=>"definition" in x)}
function invalid():never {throw new TableError("工作簿格式无效或版本不受支持")}
function invalidColumn(c:Column){
  if(typeof c.id!=="string"||!c.name.trim()||c.name.length>200)return true;
  if(c.target&&(typeof c.target!=="object"||!("note" in c.target?c.target.note===true:/^t[a-z0-9]{9}$/.test(c.target.table))))return true;
  if(c.type==="relation"&&!c.target)return true;
  if(c.format){
    const f=c.format;
    if(typeof f!=="object"||f.symbol!=null&&typeof f.symbol!=="string"||
       f.decimals!=null&&(!Number.isInteger(f.decimals)||f.decimals<0||f.decimals>10))return true;
  }
  return false;
}
function invalidView(v:TableView){
  return !v.id||v.id.length>20||v.hidden.some(id=>typeof id!=="string")||
    v.filters.some(f=>!f||typeof f.column!=="string")||v.sorts.some(s=>!s||typeof s.column!=="string")||
    !!v.widths&&Object.values(v.widths).some(n=>!Number.isFinite(n)||n<=0)||
    !!v.summaries&&(typeof v.summaries!=="object"||Array.isArray(v.summaries)||Object.values(v.summaries).some(fn=>!(SUMMARY_FNS as readonly string[]).includes(fn)))||
    v.frozen!==undefined&&(!Number.isInteger(v.frozen)||v.frozen<0||v.frozen>3)||
    v.frozenCols!==undefined&&!validFrozenCols(v.frozenCols)||
    v.frozenRows!==undefined&&!validFrozenRows(v.frozenRows)||
    !!v.wrap&&(typeof v.wrap!=="object"||Array.isArray(v.wrap)||Object.values(v.wrap).some(on=>typeof on!=="boolean"))||
    v.condFormats!==undefined&&!validCondFormats(v.condFormats)||
    v.charts!==undefined&&!validDashboardCharts(v.charts)||
    v.filterGroups!==undefined&&!validFilterGroups(v.filterGroups);
}
export async function unpack(data:Uint8Array,native:boolean) {
  try {
    const zip=readZip(data), path=native?"workbook.json":part;
    if(!native && !zip.has(path))return;
    if(zip.size(path)>20*1024*1024)invalid();
    const book=JSON.parse(await zip.text(path)??"") as Archive & {parts?:Record<string,number>};
    if(book.format!=="ardelva.workbook"||book.version!==1||!Array.isArray(book.items)||
      book.items.some(x=>!valid(x)||x.deleted||!Number.isSafeInteger(x.mtime)||("definition" in x)===("table" in x))||
      new Set(book.items.map(x=>x.id)).size!==book.items.length)invalid();
    const defs=sheets(book), group=defs[0]?.definition.workbook;
    const ids=new Set(defs.map(x=>x.id));
    if(!defs.length||defs.length>LIMITS.tables||(!group&&defs.length!==1)||
      defs.some(({definition:d})=>d.workbook?.id!==group?.id||!d.views.length||
        d.views.some(invalidView)||d.columns.some(invalidColumn)||
        new Set(d.views.map(v=>v.id)).size!==d.views.length)||
      book.items.some(x=>"table" in x&&!ids.has(x.table)))invalid();
    // A spreadsheet editor may have changed the visible data without updating our snapshot.
    // Never silently replace those edits with a stale copy.
    if(!native){
      if(!book.parts)invalid();
      const names=zip.names().filter(n=>n.startsWith("xl/"));
      if(names.length!==Object.keys(book.parts).length)return;
      for(const n of names){
        const bytes=await zip.bytes(n);
        if(!bytes||crc32(bytes)!==book.parts[n])return;
      }
    }
    return {book,names:defs.map(x=>x.definition.workbook?.sheet??x.definition.name),rows:book.items.length-defs.length};
  }catch{invalid()}
}

// Column and view IDs are scoped to a table. Keep them (including formula tokens).
// Only rewrite typed table/row references, never arbitrary user strings.
function fork(book:Archive,newId:(prefix:string)=>string){
  const ids=new Map(book.items.map(x=>[x.id,newId("table" in x?"r":"t")]));
  const ref=(id:string)=>ids.get(id)??id;
  const group=newId("w");
  const defs=new Map(sheets(book).map(x=>[x.id,x.definition]));
  for(const item of book.items){
    if("table" in item){
      for(const c of defs.get(item.table)!.columns){
        const v=item.values[c.id];
        if(c.type==="relation"&&c.target&&"table" in c.target&&Array.isArray(v))item.values[c.id]=v.map(ref);
      }
      item.table=ref(item.table);
    }else{
      const d=item.definition;
      if(d.workbook){d.workbook.id=group;delete d.workbook.source}
      for(const c of d.columns){
        if(c.target&&"table" in c.target)c.target.table=ref(c.target.table);
        if(c.choiceRange)c.choiceRange.table=ref(c.choiceRange.table);
        if(c.sheetOps)c.sheetOps=Object.fromEntries(Object.entries(c.sheetOps).map(([r,op])=>[ref(r),{...op,source:op.source?ref(op.source):undefined,rows:op.rows.map(ref)}]));
      }
      for(const v of d.views){
        for(const m of v.merges??[])m.rows=m.rows.map(ref);
        if(v.frozenRows)v.frozenRows=v.frozenRows.map(ref);
        if(v.paint)v.paint=Object.fromEntries(Object.entries(v.paint).map(([key,p])=>[key.split("/").map(ref).join("/"),p]));
        for(const f of [...v.filters,...(v.filterGroups??[]).flatMap(g=>g.filters)])if(d.columns.some(c=>c.id===f.column&&c.type==="relation")){
          if(typeof f.value==="string")f.value=ref(f.value);
          else if(Array.isArray(f.value))f.value=f.value.map(ref);
        }
      }
    }
    item.id=ref(item.id);
  }
}

// Caller supplies a synchronous storage transaction. App grants belong to the
// library, never to the file. Existing bindings resolve via the original IDs.
export function applyArchive(svc:TablesService,sql:SqlStorage,book:Archive,mode:string,newId:(prefix:string)=>string){
  if(!["merge","copy","restore"].includes(mode))invalid();
  if(mode==="copy")fork(book,newId);
  const defs=sheets(book), changes:Change[]=[];
  const group=defs[0].definition.workbook?.id;
  const existing=svc.list().filter(t=>group?t.workbook?.id===group:t.id===defs[0].id);
  const local=new Map(snapshot(sql,existing).items.map(x=>[x.id,x]));
  const conflict=()=>{throw new TableError("工作簿与本地记录冲突，请导入为副本",409)};
  if(existing.length&&!defs.some(d=>local.has(d.id)))conflict();
  let kept=0;
  for(const x of [...defs,...book.items.filter(x=>"table" in x)]){
    const old=local.get(x.id);
    if(!old){
      const table="definition" in x?"tbl_tables":"tbl_rows";
      if(sql.exec("SELECT 1 FROM "+table+" WHERE id=? UNION ALL SELECT 1 FROM tbl_removed WHERE id=?",x.id,x.id).toArray().length)conflict();
    }else{
      if(x.created!==old.created)conflict();
      if("definition" in x&&"definition" in old){
        const a=x.definition,b=old.definition;
        if(a.workbook?.id!==b.workbook?.id)conflict();
        if(JSON.stringify(a)===JSON.stringify(b))continue;
        // Never orphan a bound view or field through a workbook import.
        if(b.columns.some(c=>!a.columns.some(k=>k.id===c.id&&k.type===c.type))||
           b.views.some(v=>!a.views.some(k=>k.id===v.id))){
          if(mode==="restore")conflict();
          kept++;continue;
        }
      }else if("table" in x&&"table" in old){
        if(x.table!==old.table)conflict();
        if(x.ord===old.ord&&JSON.stringify(x.values)===JSON.stringify(old.values))continue;
      }else conflict();
      if(mode!=="restore"&&old.mtime>=x.mtime){kept++;continue}
    }
    changes.push(x);
  }
  let seq=version(sql);
  const schemas=new Set<string>();
  const touchedTables=new Set<string>();
  const touchedRowsByTable=new Map<string,Set<string>>();
  const convertedAutoCols=new Map<string,Set<string>>();
  const pageOpts={
    preserveMtime:true,
    preserveArchiveAutoNumber:mode!=="merge",
    touchedTables,
    touchedRowsByTable,
    convertedAutoCols,
  };
  for(let i=0;i<changes.length;i+=250)seq=applyTablePage(sql,seq,changes.slice(i,i+250),true,schemas,undefined,pageOpts);
  seq=backfillConvertedAutoNumbers(sql,convertedAutoCols,seq,touchedRowsByTable);
  sql.exec("INSERT OR REPLACE INTO tbl_meta(k,v) VALUES ('seq',?)",String(seq));
  checkDefinitions(sql,schemas);
  checkReplicaConstraints(sql,touchedTables,touchedRowsByTable);
  return {id:defs[0].id,changed:changes.length,kept};
}
