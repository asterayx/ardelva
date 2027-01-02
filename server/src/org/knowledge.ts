import { eligible, materialize, signatureFor, automatic, indexGeneration, metadataStamp } from "./knowledgeIndex";
// The index holds only shared text. ACLs are resolved by Spaces on every search
// and once more before returning a private answer. Table cells use TeamEngine.
import { activeService, EmbeddingClient, KeywordScorer, RerankClient, VectorMath } from "../memory/retrieval";
import type { UserConfig } from "../types";
import { backfillPostings, matchTerm } from "../rag/postings";
import { identifiers, exactHits, terms, rrf, rerankPool } from "../rag/lexical";
import { check } from "./spaceError";

export type Passage = {space:string; room:string; id:string; rev:number; title:string; part:number; text:string};
const lexicalScope = `s.archived=0 AND i.space IN (SELECT value FROM json_each(?))
  AND i.id NOT IN (SELECT value FROM json_each(?)) AND ${eligible}`;
const joins = `JOIN space_items i ON i.id=p.id AND i.rev=p.rev JOIN spaces s ON i.space=s.id`;

// One short-lived entry per exact authorization predicate. Never retain
// query text, bodies, model responses, scores or user-specific results.
type Availability={ready:number|null;missing:number|null};
type ScopeMetadata={
  common?:{rows:{n:number}[];grams:Set<number>};
  availability?:{signature:string;complete:boolean;status:Availability};
};
const stores=new WeakMap<SqlStorage,{stamp:string;created:number;scopes:Map<string,ScopeMetadata>}>();
function scopeMetadata(db:SqlStorage,scope:string[]):ScopeMetadata|undefined {
  if(scope[0].length+scope[1].length>8192)return;
  const stamp=metadataStamp(db);
  if(!stamp)return;
  const now=Date.now();
  let entry=stores.get(db);
  if(!entry || stamp!==entry.stamp || now<entry.created || now-entry.created>=15000){
    entry={stamp,created:now,scopes:new Map()};
    stores.set(db,entry);
  }
  const key=JSON.stringify(scope);
  let value=entry.scopes.get(key);
  if(!value){
    if(entry.scopes.size>=16)entry.scopes.delete(entry.scopes.keys().next().value!);
    value={};
    entry.scopes.set(key,value);
  }
  return value;
}
const han=/^[\u3400-\u9fff]{1,2}$/;
const gram=(term:string)=>term.charCodeAt(0)*65536+(term.charCodeAt(1)||0);
// The intersection is constructed solely from authorized corpus terms,
// independent of the question. A bounded subset only affects cache hits.
function commonTerms(recent:{n:number;body:string}[]){
  const grams=new Set<number>();
  if(recent.length===48){
    const unique=new Set<string>(),text=recent[0].body;
    for(let j=0;j<text.length&&unique.size<128;j++){
      if(han.test(text[j]))unique.add(text[j]);
      const pair=text.slice(j,j+2);
      if(unique.size<128&&han.test(pair))unique.add(pair);
    }
    for(const term of unique)if(recent.every(row=>row.body.includes(term)))grams.add(gram(term));
  }
  return {rows:recent.map(({n})=>({n})),grams:new Set([...grams].sort((a,b)=>a-b))};
}

export function candidates(db:SqlStorage, rooms:string[], question:string, denied:string[]=[]) {
  const scope=[JSON.stringify(rooms),JSON.stringify(denied)];
  const keywords=[...new Set(KeywordScorer.tokens(question))].slice(0,16);
  const absent=new Set<string>();
  // Only read bodies once the 25 visible revisions have been selected.
  const dirty=db.exec<{id:string;rev:number}>(`SELECT i.id,i.rev
    FROM team_text_missing m CROSS JOIN space_items i ON i.id=m.id JOIN spaces s ON i.space=s.id
    WHERE ${lexicalScope}
    ORDER BY (SELECT count(*) FROM json_each(?) w WHERE instr(lower(i.title),w.value)>0) DESC,
      i.modified DESC,i.id LIMIT 26`,...scope,JSON.stringify(keywords)).toArray();
  for(const d of dirty.slice(0,25)){
    const {body}=db.exec<{body:string}>("SELECT text body FROM space_versions WHERE item=? AND rev=?",d.id,d.rev).one();
    materialize(db,d.id,d.rev,body);
  }
  const codes=identifiers(question);
  let postings:boolean|undefined;
  const ready=()=>postings??=backfillPostings(db,"team_passages");
  if(!dirty.length && codes.length===1 && codes[0]===question.trim() && ready()){
    // A bare code may select a single visible source directly. Ambiguous
    // sources and mixed questions still need the normal multi-term pool.
    const docs=db.exec<Passage>(`SELECT i.space,s.name room,i.id,i.rev,i.title,p.part,p.text
      FROM team_passages_fts f CROSS JOIN team_passages p ON p.rowid=f.rowid
      CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON i.space=s.id
      WHERE team_passages_fts MATCH ? AND ${lexicalScope} LIMIT 3`,
      matchTerm("="+codes[0]),...scope).toArray();
    if(docs.length>0 && docs.length<=2 && docs.every(d=>d.id===docs[0].id&&exactHits(codes,d.title+" "+d.text))){
      return {docs,complete:false,partial:false};
    }
  }
  const sample=db.exec<{n:number}>(`SELECT p.rowid n FROM team_passages p ${joins}
    WHERE ${lexicalScope} LIMIT 25`,...scope).toArray();
  const complete=sample.length<=24 && dirty.length<=25;
  let partial=dirty.length>25;
  const pool=new Set(sample.map(r=>r.n));
  const exact=new Set<number>();
  if(sample.length>24){
    // Bind each term separately so that frequent words cannot starve a rare
    // code. MATCH is always followed by the *current* room and document ACL
    // before LIMIT. Never expose global corpus statistics or unfiltered ranks.
    if(ready()){
      const hits=new Map<number,number>();
      const tokens=terms(question).slice(0,24);
      // If the latest 48 authorized passages ALL contain a Chinese unigram
      // or bigram then their rowids are exactly its first 48 postings. Bound
      // this probe even on sparse ACLs. Any uncertainty uses MATCH below.
      const probe=tokens.filter(t=>han.test(t)).length>=3;
      const metadata=probe?scopeMetadata(db,scope):undefined;
      const recent=probe&&!metadata?.common ? db.exec<{n:number;body:string}>(`SELECT p.rowid n,
          i.title||' '||p.text body FROM team_passages p
          CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON i.space=s.id
          WHERE p.rowid>(SELECT max(rowid)-1024 FROM team_passages) AND ${lexicalScope}
          ORDER BY p.rowid DESC LIMIT 48`,...scope).toArray():[];
      if(metadata&&!metadata.common)metadata.common=commonTerms(recent);
      for(const term of tokens){
        const known=metadata?.common;
        const common=han.test(term) && (known ? known.grams.has(gram(term)) :
          recent.length===48 && recent.every(r=>r.body.includes(term)));
        const rows=common?(known?.rows??recent):db.exec<{n:number}>(`SELECT p.rowid n FROM team_passages_fts f
          CROSS JOIN team_passages p ON p.rowid=f.rowid
          CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON i.space=s.id
          WHERE team_passages_fts MATCH ? AND ${lexicalScope} ORDER BY f.rowid DESC LIMIT 48`,
          matchTerm(term),...scope).toArray();
        // Contiguous Han unigrams and bigrams are indexed exhaustively.
        // A zero authorized result proves instr() would be zero throughout
        // this pool. Latin words can still match substrings so must remain.
        if(!rows.length && han.test(term))absent.add(term);
        for(const {n} of rows){
          hits.set(n,(hits.get(n)??0)+1);
          if(term.startsWith("="))exact.add(n);
        }
      }
      for(const n of [...hits.keys()].sort((a,b)=>Number(exact.has(b))-Number(exact.has(a))
          ||hits.get(b)!-hits.get(a)!).slice(0,160))pool.add(n);
    }else{
      // Migration or an older SQLite build. Bound the portable fallback and
      // expose incomplete coverage rather than silently dropping old sources.
      const rows=db.exec<{n:number}>(`SELECT p.rowid n FROM team_passages p ${joins}
        WHERE ${lexicalScope} LIMIT 513`,...scope).toArray();
      partial ||= rows.length>512;
      for(const {n} of rows.slice(0,512))pool.add(n);
    }
  }
  // Materialize text normalization and per-passage term counts once.
  // An inline CTE re-runs the correlated term expression per sort key.
  const docs=db.exec<Passage>(`WITH bodies AS MATERIALIZED (
      SELECT p.rowid AS rid,i.id,p.part,i.modified,
        p.rowid IN (SELECT value FROM json_each(?)) AS precise,
        lower(i.title||' '||p.text) body
      FROM json_each(?) r CROSS JOIN team_passages p ON p.rowid=r.value
      CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON i.space=s.id
      WHERE ${lexicalScope}
    ), matches AS MATERIALIZED (SELECT rid,id,part,modified,precise,
      (SELECT count(*) FROM json_each(?) w WHERE instr(body,w.value)>0) hits FROM bodies
    ), ranked AS (SELECT *,row_number() OVER(PARTITION BY id ORDER BY precise DESC,hits DESC,part) AS n FROM matches),
    top AS MATERIALIZED (SELECT * FROM ranked
      ORDER BY precise DESC,(hits>0) DESC,(n<=2) DESC,hits DESC,modified DESC,id,part LIMIT 24)
      SELECT i.space,s.name room,i.id,i.rev,i.title,p.part,p.text
      FROM top r CROSS JOIN team_passages p ON p.rowid=r.rid
      CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON i.space=s.id
      ORDER BY r.precise DESC,(r.hits>0) DESC,(r.n<=2) DESC,r.hits DESC,r.modified DESC,r.id,r.part`,
      JSON.stringify([...exact]),JSON.stringify([...pool]),...scope,JSON.stringify(keywords.filter(t=>!absent.has(t)))).toArray();
  return {docs,complete,partial};
}

// Keep semantic recall independent of the 24 lexical hits. Only read
// vectors written by the indexer. Never wait for document embeddings here.
const sharedScope = `${lexicalScope} AND ${automatic} AND p.dense=1`;
const searchable = `FROM team_passages p ${joins} WHERE ${sharedScope}`;
const inRowOrder = `FROM team_passages p CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev
  CROSS JOIN spaces s ON s.id=i.space WHERE ${sharedScope}`;

export type SemanticProvider=(args:{query:Float32Array;rooms:string[];denied:string[];signature:string;
  signal:AbortSignal;generation:number})=>Promise<{hits:{rowid:number;score:number}[];exact:boolean}|null>;

// The Node storage adapter binds the database path. The worker sees only
// vectors and IDs and returns row references for the usual Org ACL recheck.
type LocalVectors=(args:Parameters<SemanticProvider>[0] & {stamp:string;source:string})=>ReturnType<SemanticProvider>;
function localProvider(db:SqlStorage):SemanticProvider|undefined {
  const search=(db as SqlStorage & {localVectors?:LocalVectors}).localVectors;
  if(!search)return;
  return async args=>{
    const stamp=metadataStamp(db);
    if(!stamp)return null;
    const result=await search({...args,stamp,source:`SELECT p.rowid,i.id,i.space,
      CASE WHEN p.signature=? THEN p.vector END vector
      FROM team_passages p CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev
      CROSS JOIN spaces s ON s.id=i.space
      WHERE p.rowid % ? = ? AND p.dense=1 AND s.archived=0 AND ${eligible} AND ${automatic} ORDER BY p.rowid`});
    // Never hydrate a rowid from another snapshot. Unrelated background
    // writes can invalidate the cache without invalidating the caller's ACL.
    if(metadataStamp(db)!==stamp && result){
      const count=db.exec<{n:number}>(`SELECT count(*) n FROM json_each(?) r
        CROSS JOIN team_passages p ON p.rowid=json_extract(r.value,'$.rowid')
        CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON s.id=i.space
        WHERE ${sharedScope}`,JSON.stringify(result.hits),JSON.stringify(args.rooms),JSON.stringify(args.denied)).one();
      check(count.n===result.hits.length,"分区候选已失效",409);
      return null;
    }
    return result;
  };
}

export async function rankPassages(db:SqlStorage, docs:Passage[], question:string, config:UserConfig,
    read:(key:string)=>Promise<string>, valid:(checked:Passage[])=>void, rooms:string[], denied:string[],
    complete:boolean, signal:AbortSignal, vectorLimit=8192, provider?:SemanticProvider) {
  // A complete small scope already fits in the local scan. Avoid building an
  // organization-wide index for it. Explicit shard providers remain intact.
  const local=!complete && !provider ? localProvider(db) : undefined;
  provider??=local;
  const generation=provider?indexGeneration(db):0;
  let approximate=false;
  let revoked=false;
  const verify=(batch:Passage[])=>{
    signal.throwIfAborted();
    try {
      if(provider && !local)check(indexGeneration(db)===generation,"组织索引或权限已更改，请重新提问",409);
      valid(batch);
    } catch(error) { revoked=true; throw error; }
  };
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
    verify(batch);
    const scores=await client.rerank(question,batch.map(d=>d.title+"\n"+d.text),batch.length,signal,()=>verify(batch));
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
      const signature=signatureFor(embed);
      const scope=[JSON.stringify(rooms),JSON.stringify(denied)];
      const scanLimit=Number.isSafeInteger(vectorLimit) && vectorLimit>0 ? Math.min(500000,vectorLimit) : 8192;
      // A bounded presence probe avoids an O(corpus) scan just to report
      // missing vectors. The actual authorized scan checks every visited row.
      const metadata=provider?scopeMetadata(db,scope):undefined;
      const cached=metadata?.availability;
      const availability=cached?.signature===signature&&cached.complete===complete?cached.status:db.exec<Availability>(`SELECT max(ok) ready,min(ok)=0 missing
        FROM (SELECT p.signature IS ? AND p.vector IS NOT NULL ok
          ${searchable} LIMIT ?)`,signature,...scope,complete?25:256).one();
      if(metadata&&signature.length<=4096)metadata.availability={signature,complete,status:availability};
      partial=!!availability.missing;
      signal.throwIfAborted();
      if(rerank && complete && docs.length>1 && (docs.length<=16 ||
          (!partial && docs.reduce((sum,d)=>sum+d.text.length,0)<=3200))){
        early=scorePassages([...docs]).catch(()=>null);
      }
      // A new or rebuilding index can serve text immediately. Avoid even
      // the query embedding when there is no authorized vector to compare.
      if(availability.ready){
        const embeddings=new EmbeddingClient(embed,await read("service."+embed.id));
        verify(docs);
        const q=await embeddings.embedOne(question,true,signal,()=>verify(docs));
        verify(docs);
        const lexical=new Set(docs.map(key));
        const nearest:{id:string;part:number;score:number}[]=[];
        const seen=new Set<string>();
        type Row = {id:string;part:number;vector:ArrayBuffer};
        const scoreRow=(row:Row,sibling=false)=>{
          if(seen.has(key(row)))return;
          if(sibling)seen.add(key(row));
          accept(row,VectorMath.dot(q,new Float32Array(row.vector)));
        };
        const accept=(row:{id:string;part:number},score:number)=>{
          const k=key(row);
          if(lexical.has(k))semantic.set(k,score);
          else if(nearest.length<12 || score>nearest[11].score) {
            nearest.push({id:row.id,part:row.part,score});
            nearest.sort((a,b)=>b.score-a.score);
            if(nearest.length>12)nearest.pop();
          }
        };
        // A completed shard request may only contribute references. Reauthorize
        // every reference in the current Org before hydrating any source text.
        let provided=false;
        if(provider) {
          verify(docs);
          revoked=true; // A rejected authorization or RPC must never become a successful degraded response.
          const batch=await provider({query:q,rooms:[...rooms],denied:[...denied],signature,signal,generation});
          verify(docs);
          revoked=false;
          if(batch!==null){
            revoked=true; // malformed or unauthorized data must not be treated as provider downtime
            check(typeof batch.exact==="boolean" && Array.isArray(batch.hits) && batch.hits.length<=256 &&
              batch.hits.every(h=>Number.isSafeInteger(h.rowid)&&h.rowid>0&&Number.isFinite(h.score)) &&
              new Set(batch.hits.map(h=>h.rowid)).size===batch.hits.length,"分区候选无效",409);
            const rows=db.exec<{id:string;part:number;score:number}>(`SELECT p.id,p.part,json_extract(r.value,'$.score') score
              FROM json_each(?) r CROSS JOIN team_passages p ON p.rowid=json_extract(r.value,'$.rowid')
              CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON s.id=i.space
              WHERE ${sharedScope} AND p.signature=? AND p.vector IS NOT NULL`,
              JSON.stringify(batch.hits),...scope,signature).toArray();
            check(rows.length===batch.hits.length,"分区候选已失效",409);
            revoked=false;
            provided=true;
            approximate=!batch.exact;
            partial ||= approximate;
            for(const row of rows) accept(row,row.score);
          }
        }
        // A busy or rebuilding local pool must not fan out into synchronous
        // 8192-row scans. Score only the authorized lexical shortlist.
        if(local && !provided) partial=true;
        if(provided || local) {
          // Lexical hits need scores even when they missed semantic TopK.
          const refs=docs.filter(d=>!semantic.has(key(d))).map(({id,part})=>[id,part]);
          for(const row of db.exec<Row>(`SELECT p.id,p.part,p.vector FROM json_each(?) r
            CROSS JOIN team_passages p ON p.id=json_extract(r.value,'$[0]') AND p.part=json_extract(r.value,'$[1]')
            CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON s.id=i.space
            WHERE ${sharedScope} AND p.signature=? AND p.vector IS NOT NULL`,
            JSON.stringify(refs),...scope,signature)) scoreRow(row);
        }else{
          // Score hits and their sibling passages, then scan authorized vectors
          // independently. Never keep the full vector corpus or sort it in JS.
          const ids=[...new Set(docs.map(d=>d.id))];
          for(const row of db.exec<Row>(`SELECT i.id,p.part,p.vector
            FROM json_each(?) r CROSS JOIN team_passages p ON p.id=r.value
            CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON s.id=i.space
            WHERE ${sharedScope} AND p.signature=? AND p.vector IS NOT NULL LIMIT 256`,
            JSON.stringify(ids),...scope,signature))scoreRow(row,true);
          // Randomize the circular scan origin when capped. A fixed prefix would
          // permanently exclude later documents from independent semantic recall.
          // A bounded scan is NOT full recall. Always report partial in that case.
          const max=db.exec<{n:number}>("SELECT max(rowid) n FROM team_passages").one().n;
          const start=max>scanLimit ? 1+Math.floor(Math.random()*max) : 1;
          let remaining=scanLimit;
          for(const range of ["p.rowid>=?","p.rowid<?"]){
            if(range==="p.rowid<?" && start===1)break;
            signal.throwIfAborted();
            for(const row of db.exec<Row>(`SELECT i.id,p.part,CASE WHEN p.signature IS ? THEN p.vector END vector
              ${inRowOrder} AND ${range} ORDER BY p.rowid LIMIT ?`,signature,...scope,start,remaining+1)){
              if(!remaining){partial=true;break;}
              remaining--;
              if(row.vector)scoreRow(row);else partial=true;
            }
            if(!remaining && partial)break;
          }
        }
        for(const d of nearest)semantic.set(key(d),d.score);
        if(nearest.length)docs.push(...db.exec<Passage>(`SELECT i.space,s.name room,i.id,i.rev,i.title,p.part,p.text
          FROM json_each(?) r CROSS JOIN team_passages p
            ON p.id=json_extract(r.value,'$.id') AND p.part=json_extract(r.value,'$.part')
          CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON s.id=i.space
          WHERE ${sharedScope} AND p.signature=?`,
          JSON.stringify(nearest),...scope,signature).toArray());
        methods.push("向量");
      }
    } catch(error) { if(revoked)throw error; verify(docs); partial=true; methods.push("向量不可用"); }
  }
  const texts=docs.map(d=>d.title+"\n"+d.text);
  const scores=KeywordScorer.scores(question,texts);
  const codes=identifiers(question);
  const lexicalRanks=new Map(docs.map((_,i)=>i).filter(i=>scores[i]>0)
    .sort((a,b)=>scores[b]-scores[a]).map((i,j)=>[i,j+1]));
  const semanticRanks=new Map([...semantic].sort((a,b)=>b[1]-a[1]).map(([k],j)=>[k,j+1]));
  const ordered=docs.map((d,i)=>{
    const present=new Set(codes.length?identifiers(texts[i]):[]);
    const matches=codes.filter(code=>present.has(code));
    return {d,matches,vector:semantic.get(key(d))??0,exact:matches.length,
      score:rrf(lexicalRanks.get(i),semanticRanks.get(key(d)))};
  })
    .sort((a,b)=>b.exact-a.exact||b.score-a.score);
  let best=ordered.slice(0,16);
  if(rerank && best.length>1) {
    try{
      // A translated question may have no lexical overlap at all with the
      // answer. Cover the first ten strong vector hits within the existing
      // budget. Preserve exact IDs and fall back to original RRF on outage.
      // Discount a common brand/version independently of other codes in
      // the question. Repeated titles in one long document are not evidence
      // of saturation. Bare, numeric and structured IDs keep their priority.
      const common=new Set<string>();
      if(codes.length && best.length===16 && new Set(best.map(x=>x.d.id)).size>=8){
        for(const code of best[0].matches){
          if(question.trim()!==code && /^[A-Za-z0-9]+$/.test(code) && /[A-Za-z]/.test(code)
            && best.every(x=>x.matches.includes(code)))common.add(code);
        }
      }
      const priorities=new Map(ordered.map(x=>[x,x.matches.filter(code=>!common.has(code)).length]));
      const priority=(x:typeof ordered[number])=>priorities.get(x)!;
      // Reconsider rare matches even if their original RRF rank was >16.
      // Keep the original list intact for fallback on a reranker outage.
      const candidates=common.size?[...ordered].sort((a,b)=>priority(b)-priority(a)||b.score-a.score):ordered;
      const pool=rerankPool(candidates,16,priorities,10);
      let ranks=await early;
      verify(docs);
      check(!revoked,"知识或权限已更改，请重新提问",409);
      if(ranks===null)throw Error("重排服务不可用");
      if(!ranks || pool.some(({d})=>!ranks?.has(key(d))))ranks=await scorePassages(pool.map(x=>x.d));
      const relevance=ranks;
      best=pool.sort((a,b)=>priority(b)-priority(a)||relevance.get(key(b.d))!-relevance.get(key(a.d))!);
      if (calibratedRerank(rerank)) {
        if(!partial)best=best.slice(0,evidenceLimit(question,best.map(({d})=>({id:d.id,title:d.title,score:relevance.get(key(d))!}))));
        best=best.filter(x=>relevantEnough(question,x.d.title,relevance.get(key(x.d))!,priority(x)));
      }
      methods.push("重排");
    }catch(error){if(revoked)throw error;verify(docs);partial=true;methods.push("重排不可用")}
  }
  verify(docs);
  check(docs.length,"当前范围没有可用知识",404);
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
  return {partial,...(approximate?{approximate}:{}),sources:best.slice(0,8).map(x=>x.d),methods};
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

// 企业知识问答是按给定资料作答，推理帮助不大，却最耗时间：同一个问题 high 要 15–18 秒，
// low 7–12 秒，答案几乎一样（docs/walkthrough-p0-2026-12-20.md K1）。所以默认 low，
// 只有分析、比较、计算、写作这类问题用 medium。服务商里明确设的档位仍然优先（resolveEffort）。
export function knowledgeEffort(text:string) {
  return text.length>160 || /分析|对比|推导|思考|分步|推演|规划|预测|百分比|利率|复利|逐项|多步|推算|详细过程|解释原因|think|prove|stepwise|评估|解释|为什么|复杂|逐步|仔细|详细|深[入度]|方案|撰写|总结|推理|比较|证明|步骤|设计|制定|起草|拟定|编写|写一|写个|计划|策略|优化|计算|算一下|统计|汇总|analy[sz]|compare|explain|why|step.by.step|in detail|reasoning|design|draft|write|plan|calculat|summari[sz]e/i.test(text)
    ? "medium" : "low";
}

// 校准过的重排（Qwen3-Reranker-4B 加官方模板，相关度 0–1）下，和问题无关的片段分数在 0.02 以下，
// 有关的在 0.07 以上（企业库 205 篇实测）。低于下限的片段不交给模型，也不出现在来源里；
// 编号命中和问题里点名的文档保留。全都低于下限时来源为空，由模型如实说明资料里没有（K2）。
export const RELEVANCE_FLOOR=0.03;
export const calibratedRerank=(cfg:{model:string;qwenTemplate?:boolean|null})=>
  /^qwen3-reranker-4b$/i.test(cfg.model) && !!cfg.qwenTemplate;
export function relevantEnough(question:string, title:string, score:number, exact=0) {
  if(exact>0 || !Number.isFinite(score) || score<0 || score>1 || score>=RELEVANCE_FLOOR)return true;
  const q=question.toLowerCase(), t=title.toLowerCase();
  return q.includes(t) || q.includes(t.split("/").pop()!);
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
