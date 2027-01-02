import catalog from "./knowledgeCatalog.json";
import { SpaceError } from "./spaceError";
import type { ReadingPack } from "./packScope";

function accessibleSources(db:SqlStorage,space:string,deniedJson:string) {
  return db.exec<{source:string; id:string;title:string}>(`
    SELECT a.source,i.id,i.title FROM knowledge_assets a
    JOIN knowledge_releases r ON r.source=a.source AND r.enabled=1
    JOIN space_items i ON i.id=a.item AND i.rev=a.rev AND i.space=? AND i.deleted=0
    WHERE a.active=1 AND a.path='README.md' AND i.id NOT IN (SELECT value FROM json_each(?))
    ORDER BY a.source`,space,deniedJson).toArray();
}

export function packLibrary(db:SqlStorage, space:string, hidden:string[]):ReadingPack[] {
  const deniedJson=JSON.stringify(hidden);
  const rows=accessibleSources(db,space,deniedJson);
  const readmes=new Map(db.exec<{folder:string;id:string}>(`
    SELECT substr(title,1,instr(title,'/')-1) AS folder, min(id) AS id FROM space_items
    WHERE space=? AND deleted=0 AND instr(title,'/')>0
      AND lower(substr(title,instr(title,'/')+1))='readme.md'
      AND id NOT IN (SELECT value FROM json_each(?))
    GROUP BY folder`,space,deniedJson).toArray().map(r=>[r.folder.toLowerCase(),r.id]));
  const sourceNames=new Map(catalog.sources.map(s=>[s.id,s.name]));
  return catalog.categories.flatMap(({id,name,zh,prompts})=>{
    const entries=rows
      .filter(r=>catalog.sources.some(s=>s.category===id && s.id===r.source))
      .map(r=>({...r, ...(sourceNames.get(r.source)?{sourceName:sourceNames.get(r.source)}:{})}));
    const readmeId=readmes.get((id+". "+name).toLowerCase());
    return entries.length?[{id,name,zh,example:prompts[0],...(readmeId?{readmeId}:{}),entries}]:[];
  });
}

// Both lexical/vector retrieval and table joins use the existing room/denial predicates.
export function packFilter(db:SqlStorage, space:string, requested:unknown, hidden:string[], refs?:string[]) {
  // Rechecking a streamed answer only needs its cited asset IDs. Do not
  // enumerate the whole library for every output batch.
  const available = new Set(accessibleSources(db,space,JSON.stringify(hidden)).map(x=>x.source));
  const entries = catalog.sources.filter(s=>available.has(s.id));
  if(!Array.isArray(requested)||!requested.length||requested.length>catalog.categories.length||
     requested.some(id=>!entries.some(s=>s.category===id)))throw new SpaceError("知识包不可用",403);
  const sources=entries.filter(s=>requested.includes(s.category)).map(s=>s.id);
  const excluded=db.exec<{id:string}>(`SELECT i.id FROM space_items i WHERE i.space=? AND i.deleted=0
    ${refs ? "AND i.id IN (SELECT value FROM json_each(?))" : ""}
    AND NOT EXISTS (SELECT 1 FROM knowledge_assets a WHERE a.item=i.id AND a.active=1
    AND a.rev=i.rev AND a.source IN (SELECT value FROM json_each(?)))`,space,...(refs ? [JSON.stringify(refs)] : []),JSON.stringify(sources)).toArray();
  return [...new Set([...hidden,...excluded.map(x=>x.id)])];
}
