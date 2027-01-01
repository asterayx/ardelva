import catalog from "./knowledgeCatalog.json";
import { SpaceError } from "./spaceError";
import type { ReadingPack } from "./packScope";

export function packLibrary(db:SqlStorage, space:string, hidden:string[]):ReadingPack[] {
  const rows=db.exec<{source:string; id:string;title:string}>(`
    SELECT a.source,i.id,i.title FROM knowledge_assets a
    JOIN knowledge_releases r ON r.source=a.source AND r.enabled=1
    JOIN space_items i ON i.id=a.item AND i.rev=a.rev AND i.space=? AND i.deleted=0
    WHERE a.active=1 AND a.path='README.md' AND i.id NOT IN (SELECT value FROM json_each(?))
    ORDER BY a.source`,space,JSON.stringify(hidden)).toArray();
  return catalog.categories.flatMap(({id,name,zh,prompts})=>{
    const entries=rows.filter(r=>catalog.sources.some(s=>s.category===id && s.id===r.source));
    return entries.length?[{id,name,zh,example:prompts[0],entries}]:[];
  });
}

// Both lexical/vector retrieval and table joins use the existing room/denial predicates.
export function packFilter(db:SqlStorage, space:string, requested:unknown, hidden:string[]) {
  const packs=packLibrary(db,space,hidden);
  if(!Array.isArray(requested)||!requested.length||requested.length>catalog.categories.length||
     requested.some(id=>!packs.some(p=>p.id===id)))throw new SpaceError("知识包不可用",403);
  const sources=packs.filter(p=>requested.includes(p.id)).flatMap(p=>p.entries.map(e=>e.source));
  const excluded=db.exec<{id:string}>(`SELECT i.id FROM space_items i WHERE i.space=? AND i.deleted=0
    AND NOT EXISTS (SELECT 1 FROM knowledge_assets a WHERE a.item=i.id AND a.active=1
    AND a.rev=i.rev AND a.source IN (SELECT value FROM json_each(?)))`,space,JSON.stringify(sources)).toArray();
  return [...new Set([...hidden,...excluded.map(x=>x.id)])];
}
