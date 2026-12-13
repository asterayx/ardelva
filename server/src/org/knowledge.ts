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
  const docs=db.exec<Passage>(`WITH matches AS (
      SELECT i.space,s.name room,i.id,i.rev,i.title,p.part,p.text,i.modified,
      (SELECT count(*) FROM json_each(?) w WHERE instr(lower(i.title||' '||p.text),w.value)>0) AS hits
      FROM team_passages p JOIN space_items i ON i.id=p.id AND i.rev=p.rev JOIN spaces s ON i.space=s.id
      WHERE s.archived=0 AND i.space IN (SELECT value FROM json_each(?)) AND i.id NOT IN (SELECT value FROM json_each(?)) AND ${eligible}
    ), ranked AS (SELECT *,row_number() OVER(PARTITION BY id ORDER BY hits DESC,part) AS n FROM matches)
      SELECT space,room,id,rev,title,part,text FROM ranked
      ORDER BY (hits>0) DESC,(n<=2) DESC,hits DESC,modified DESC,id,part LIMIT 25`,words,ids,JSON.stringify(denied)).toArray();
  return {docs:docs.slice(0,24),complete:docs.length<=24&&dirty.length<=25,partial:dirty.length>25};
}

// Keep semantic recall independent of the 24 lexical hits. Backfill one
// bounded batch per request, scan only authorized vectors and hydrate winners.
const searchable = `FROM team_passages p JOIN space_items i ON i.id=p.id AND i.rev=p.rev
  JOIN spaces s ON s.id=i.space WHERE s.archived=0 AND ${eligible}
  AND i.space IN (SELECT value FROM json_each(?)) AND i.id NOT IN (SELECT value FROM json_each(?))`;

// One instance per organization. Only immutable document inputs are shared,
// never a question, permission decision, ranking, answer or request context.
type Backfill = { vectors: Float32Array[]; stored: boolean };
export class DocumentEmbeddings {
  private readonly pending = new Map<string, Promise<Backfill>>();

  run(revision: number, signature: string, batch: Passage[], client: Pick<EmbeddingClient, "embed">): Promise<Backfill> {
    if (!batch.length) return Promise.resolve({vectors: [], stored: true});
    const key = JSON.stringify([revision, signature, batch.map(d => [d.space, d.id, d.rev, d.part, d.title])]);
    const shared = this.pending.get(key);
    if (shared) return shared;
    const result = client.embed(batch.map(d => d.title + "\n" + d.text))
      .then(vectors => ({vectors, stored: false}))
      .finally(() => this.pending.delete(key));
    this.pending.set(key, result);
    return result;
  }
}

export async function rankPassages(db:SqlStorage, docs:Passage[], question:string, config:UserConfig,
    read:(key:string)=>Promise<string>, valid:(checked:Passage[])=>void, rooms:string[], denied:string[],
    documents:DocumentEmbeddings, configRev:number, complete:boolean, signal:AbortSignal) {
  const embed=activeService(config,"embedding"),rerank=activeService(config,"rerank");
  const methods=["全文"];
  const semantic=new Map<string,number>();
  const key=(d:{id:string;part:number})=>d.id+":"+d.part;
  // If the full candidate set fits, all final contenders are known.
  // Score them concurrently, then use only the same 16 hybrid finalists.
  // Larger spaces still need semantic recall before selecting that shortlist.
  async function scorePassages(batch: Passage[]) {
    signal.throwIfAborted();
    const client=new RerankClient(rerank!,await read("service."+rerank!.id));
    valid(batch);
    const scores=await client.rerank(question,batch.map(d=>d.title+"\n"+d.text),batch.length,signal);
    const byPassage=new Map<string,number>();
    for(const {index,score} of scores) {
      if(!batch[index]||!Number.isFinite(score))throw Error("重排结果无效");
      byPassage.set(key(batch[index]),score);
    }
    if(byPassage.size!==batch.length)throw Error("重排结果不完整");
    return byPassage;
  }
  let early:Promise<Map<string,number>|null>|undefined;
  let partial=false;
  if(embed && docs.length) {
    try {
      const signature=JSON.stringify([embed.id,embed.baseURL,embed.model,embed.dimensions]);
      const args=[JSON.stringify(rooms),JSON.stringify(denied),signature];
      const missing=db.exec<Passage>(`SELECT i.space,s.name room,i.id,i.rev,i.title,p.part,p.text
        ${searchable} AND (p.signature IS NOT ? OR p.vector IS NULL)
        ORDER BY i.modified DESC,i.id,p.part LIMIT 33`,...args).toArray();
      partial=missing.length>32;
      const batch=missing.slice(0,32);
      // Avoid adding work during cold index creation or sending an
      // oversized batch just to overlap the two requests.
      signal.throwIfAborted();
      if(rerank && complete && docs.length>1 && (docs.length<=16 ||
          (!missing.length && docs.reduce((sum,d)=>sum+d.text.length,0)<=3200))){
        early=scorePassages([...docs]).catch(()=>null);
      }
      const embeddings=new EmbeddingClient(embed,await read("service."+embed.id));
      valid([...docs,...batch]);
      const [q,backfill]=await Promise.all([
        embeddings.embedOne(question,true,signal),
        documents.run(configRev, signature, batch, {
          // A cancelled reader must not abort another reader's shared backfill.
          embed: texts=>embeddings.embed(texts,false,AbortSignal.timeout(15000)),
        }),
      ]);
      // Every waiter rechecks its own permissions, even if a peer wrote first.
      valid([...docs,...batch]);
      if (!backfill.stored) {
        batch.forEach((d,n)=>{
          db.exec("UPDATE team_passages SET signature=?,vector=? WHERE id=? AND rev=? AND part=?",
            signature,VectorMath.toBlob(backfill.vectors[n]),d.id,d.rev,d.part);
        });
        backfill.stored = true;
      }
      const lexical=new Set(docs.map(key));
      const nearest:{id:string;part:number;score:number}[]=[];
      for(const row of db.exec<{id:string;part:number;vector:ArrayBuffer}>(`SELECT i.id,p.part,p.vector
        ${searchable} AND p.signature=? AND p.vector IS NOT NULL`,...args)) {
        const score=VectorMath.dot(q,new Float32Array(row.vector));
        if(lexical.has(key(row)))semantic.set(key(row),score);
        else if(nearest.length<12 || score>nearest[11].score) {
          nearest.push({id:row.id,part:row.part,score});
          nearest.sort((a,b)=>b.score-a.score);
          if(nearest.length>12)nearest.pop();
        }
      }
      for(const d of nearest)semantic.set(key(d),d.score);
      if(nearest.length)docs.push(...db.exec<Passage>(`SELECT i.space,s.name room,i.id,i.rev,i.title,p.part,p.text
        ${searchable} AND p.signature=? AND (p.id,p.part) IN
        (SELECT json_extract(value,'$.id'),json_extract(value,'$.part') FROM json_each(?))`,
        ...args,JSON.stringify(nearest)).toArray());
      methods.push("向量");
    } catch { valid(docs); partial=true; methods.push("向量不可用"); }
  }
  const scores=KeywordScorer.scores(question,docs.map(d=>d.title+"\n"+d.text));
  for(const [i,d] of docs.entries())scores[i]+=0.7*(semantic.get(key(d))??0);
  let best=docs.map((d,i)=>({d,score:scores[i]})).sort((a,b)=>b.score-a.score).slice(0,16);
  if(rerank && best.length>1) {
    try{
      let ranks=await early;
      valid(docs);
      if(ranks===null)throw Error("重排服务不可用");
      if(!ranks || best.some(({d})=>!ranks?.has(key(d))))ranks=await scorePassages(best.map(x=>x.d));
      const relevance=ranks;
      best.sort((a,b)=>relevance.get(key(b.d))!-relevance.get(key(a.d))!);
      if (!partial && /^qwen3-reranker-4b$/i.test(rerank.model) && rerank.qwenTemplate) {
        const limit=evidenceLimit(question,best.map(({d})=>({id:d.id,title:d.title,score:relevance.get(key(d))!})));
        best=best.slice(0,limit);
      }
      methods.push("重排");
    }catch{valid(docs);partial=true;methods.push("重排不可用")}
  }
  valid(docs);
  check(best.length,"当前范围没有可用知识",404);
  // Keep the top two passages, then make room for other files on multi-note questions.
  if(/多篇|多份|[两二三四五六七八九十]篇|分别|跨文档|综合|对比|compare|across/i.test(question)){
    const seen=new Set(best.slice(0,2).map(x=>x.d.id));
    const unique:typeof best=[],others:typeof best=[];
    for(const x of best.slice(2)){
      (seen.has(x.d.id)?others:unique).push(x);
      seen.add(x.d.id);
    }
    best=[...best.slice(0,2),...unique,...others];
  }
  return {partial,sources:best.slice(0,8).map(x=>x.d),methods};
}

// Exact extraction only. Do not "correct" prose, intentional case conversion,
// identifiers not in the source or values with ambiguous spelling.
export function verbatimIdentifier(question:string, source:string, answer:string) {
  if (!/校验码|编号|凭证|授权码|序列号|identifier|code|serial number/i.test(question) ||
      /小写|大写|转换|upper.?case|lower.?case/i.test(question)) return answer;
  const token=answer.trim();
  if(!/^[a-z0-9_-]{3,128}$/i.test(token) || !/\d/.test(token) || !/[a-z]/i.test(token))return answer;
  const spellings=new Set<string>();
  for(const [word] of source.matchAll(/[a-z0-9_-]+/gi)) {
    if(word.toLowerCase()===token.toLowerCase())spellings.add(word);
  }
  return spellings.size===1 ? [...spellings][0] : answer;
}

// Only route explicit references to this conversation. "What does the
// contract say about my alias?" still needs document evidence.
export function recallsConversation(text:string):boolean {
  if(/文档|知识库|合同|文件|资料|document|source|contract|knowledge base/i.test(text))return false;
  return /(?:第[一二三四五六七八九十\d]+轮|上[一几]?轮|刚才|之前|此前|本次对话|这次对话|开头|最初).{0,30}(?:我(?:说|提|问|起|给|设|定)|别名|口令|暗号|代号|问题|原话)|(?:复述|重复|回忆).{0,18}(?:我说|我问|我提|上次的对话)|(?:what did I (?:say|ask|call|name)|(?:alias|nickname|code word).{0,36}(?:earlier|first turn|previous turn))/i.test(text);
}

// Use a lower automatic reasoning budget only for short fact lookups.
// Explicit model settings are still authoritative in resolveEffort().
export function knowledgeEffort(text:string) {
  if(text.length>160 || /分析|对比|推导|思考|分步|推演|规划|预测|百分比|利率|复利|逐项|多步|推算|详细过程|解释原因|think|prove|stepwise|评估|解释|为什么|复杂|逐步|仔细|详细|深[入度]|方案|撰写|总结|推理|比较|证明|步骤|analy[sz]|compare|explain|why|step.by.step|in detail|reasoning/i.test(text))
    return "medium";
  return /列出|单号|余额|编号|多少|几[个天晚次]|哪[一几天]|日期|谁|何时|原文|复述|what (?:is|was)|how (?:much|many)|when|who|list the/i.test(text)
    ? "low" : "medium";
}

// Only trim a clearly separated low-confidence tail for direct lookups.
// Keep all candidates for analysis, exhaustive lists and explicitly named
// sources. Do this before diversity selection, never before semantic recall.
export function evidenceLimit(question:string, ranked:{id:string;title:string;score:number}[]) {
  const all=ranked.length;
  if(all<=4 || question.includes("\n") || knowledgeEffort(question)!=="low" || /全部|所有|逐[一篇]|每[份篇个]|完整|一览|汇总|[五六七八九十\d]+[篇份]|\b(all|every|each|full)\b/i.test(question))return all;
  if(ranked.some(x=>!Number.isFinite(x.score)||x.score<0||x.score>1))return all;
  const cut=ranked.findIndex(x=>x.score<0.06);
  if(cut<4 || cut>=8 || ranked[cut-1].score<0.6)return all;
  if(new Set(ranked.slice(0,cut).map(x=>x.id)).size<4)return all;
  if(ranked.slice(cut).some(x=>question.toLowerCase().includes(x.title.toLowerCase())))return all;
  return cut;
}
