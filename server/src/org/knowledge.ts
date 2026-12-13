// The index holds only shared text. ACLs are resolved by Spaces on every search
// and once more before returning a private answer. Table cells use TeamEngine.
import { activeService, EmbeddingClient, KeywordScorer, RerankClient, VectorMath } from "../memory/retrieval";
import type { UserConfig } from "../types";
import { check } from "./spaceError";

export type Passage = {space:string; room:string; id:string; rev:number; title:string; part:number; text:string};
const eligible = "i.deleted=0 AND i.title NOT LIKE '模板/%' AND i.title NOT LIKE '技能/%' AND (i.rev>1 OR coalesce(json_extract(i.extra,'$.home'),0)=0) AND (i.kind IN ('note','meeting','task') OR (i.kind='table' AND json_extract(i.extra,'$.directory') IN ('people','departments')) OR (i.kind='memory' AND json_extract(i.extra,'$.approved')=1))";

export function initKnowledge(db: SqlStorage) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_passages(id TEXT,rev INTEGER,part INTEGER,text TEXT,signature TEXT,vector BLOB,PRIMARY KEY(id,part));
    CREATE TRIGGER IF NOT EXISTS team_evict AFTER UPDATE OF deleted,rev,title,extra ON space_items
    BEGIN DELETE FROM team_passages WHERE id=NEW.id; END;`);
}

export function candidates(db:SqlStorage, rooms:string[], question:string, denied:string[]=[]) {
  const ids=JSON.stringify(rooms);
  const words=JSON.stringify([...new Set(KeywordScorer.tokens(question))].slice(0,16));
  // Prioritize title hits even when a large import is still being indexed.
  const dirty=db.exec<{id:string;rev:number;body:string}>(`SELECT i.id,i.rev,v.text body FROM space_items i
    JOIN space_versions v ON v.item=i.id AND v.rev=i.rev WHERE i.space IN (SELECT value FROM json_each(?)) AND i.id NOT IN (SELECT value FROM json_each(?)) AND ${eligible}
    AND NOT EXISTS (SELECT 1 FROM team_passages p WHERE p.id=i.id AND p.rev=i.rev)
    ORDER BY (SELECT count(*) FROM json_each(?) w WHERE instr(lower(i.title),w.value)>0) DESC,
      i.modified DESC,i.id LIMIT 26`,ids,JSON.stringify(denied),words).toArray();
  for(const d of dirty.slice(0,25)) {
    const chunks=[];
    for(let i=0;i<Math.max(1,d.body.length);i+=1100)chunks.push(d.body.slice(i,i+1250));
    db.exec("INSERT OR REPLACE INTO team_passages(id,rev,part,text) SELECT ?,?,key,value FROM json_each(?)",d.id,d.rev,JSON.stringify(chunks));
  }
  const docs=db.exec<Passage>(`SELECT i.space,s.name room,i.id,i.rev,i.title,p.part,p.text
      FROM team_passages p JOIN space_items i ON i.id=p.id AND i.rev=p.rev JOIN spaces s ON i.space=s.id
      WHERE s.archived=0 AND i.space IN (SELECT value FROM json_each(?)) AND i.id NOT IN (SELECT value FROM json_each(?)) AND ${eligible}
      ORDER BY (SELECT count(*) FROM json_each(?) w WHERE instr(lower(i.title||' '||p.text),w.value)>0) DESC,
      i.modified DESC,i.id,p.part LIMIT 24`,ids,JSON.stringify(denied),words).toArray();
  return {docs,partial:dirty.length>25};
}

export async function rankPassages(db:SqlStorage, docs:Passage[], question:string, config:UserConfig,
    read:(key:string)=>Promise<string>, valid:()=>void) {
  const texts=docs.map(d=>d.title+"\n"+d.text);
  const scores=KeywordScorer.scores(question,texts);
  const embed=activeService(config,"embedding"),rerank=activeService(config,"rerank");
  const methods=["全文"];
  if(embed && docs.length) {
    try {
      const signature=JSON.stringify([embed.id,embed.baseURL,embed.model,embed.dimensions]);
      const embeddings=new EmbeddingClient(embed,await read("service."+embed.id));
      valid();
      const vectors=docs.map(d=>db.exec<{vector:ArrayBuffer}>("SELECT vector FROM team_passages WHERE id=? AND rev=? AND part=? AND signature=?",d.id,d.rev,d.part,signature).toArray()[0]?.vector);
      const missing=docs.map((_,i)=>i).filter(i=>!vectors[i]);
      const [q,vs]=await Promise.all([embeddings.embedOne(question,true),embeddings.embed(missing.map(i=>texts[i]))]);
      valid();
      missing.forEach((idx,n)=>{
        const d=docs[idx],v=VectorMath.toBlob(vs[n]);
        vectors[idx]=v;
        db.exec("UPDATE team_passages SET signature=?,vector=? WHERE id=? AND rev=? AND part=?",signature,v,d.id,d.rev,d.part);
      });
      for(const [i,v] of vectors.entries())if(v)scores[i]+=0.7*VectorMath.dot(q,new Float32Array(v));
      methods.push("向量");
    } catch { valid(); methods.push("向量不可用"); }
  }
  let best=docs.map((d,i)=>({d,score:scores[i]})).sort((a,b)=>b.score-a.score).slice(0,10);
  if(rerank && best.length>1) {
    try{
      const client=new RerankClient(rerank,await read("service."+rerank.id));
      valid();
      const result=await client.rerank(question,best.map(({d})=>d.title+"\n"+d.text),5);
      const sorted=result.map(x=>best[x.index]).filter(Boolean);
      if(sorted.length){best=sorted;methods.push("重排")}
    }catch{valid();methods.push("重排不可用")}
  }
  valid();
  check(best.length,"当前范围没有可用知识",404);
  return {sources:best.slice(0,5).map(x=>x.d),methods};
}
