// Domain-specific queries and independent result lists. No model, messages,
// tools or persistent joint state. Never forward the incoming JSON to Org.
import type { MemoryService, SearchHit } from "../memory";
import { KeywordScorer } from "../memory/retrieval";
import type { Passage } from "../org/knowledge";
import { exactHits, identifiers } from "./lexical";

export function comparisonRequest(value: unknown) {
  if (!value || typeof value!=="object") return null;
  const { personal, organization, confirm } = value as Record<string,unknown>;
  if (confirm!==true || Object.keys(value).length!==3) return null;
  if (typeof personal!=="string" || typeof organization!=="string" ||
      !personal.trim() || !organization.trim() || personal.length>500 || organization.length>500) return null;
  return {personal:personal.trim(),organization:organization.trim()};
}

export function relevantPassages(query:string, docs:Passage[]) {
  const texts=docs.map(d=>d.title+" "+d.text);
  const codes=identifiers(query);
  const scores=KeywordScorer.scores(query,texts);
  return docs.filter((_,i)=>codes.length ? exactHits(codes,texts[i])>0 : scores[i]>0).slice(0,8);
}

type Batch = { sources:Passage[]; partial:boolean };
export async function compareEvidence(
  memory:Pick<MemoryService,"search"|"isCurrentHit">,
  query:{personal:string;organization:string},
  retrieve:(question:string,signal:AbortSignal)=>Promise<Batch>,
  signal:AbortSignal,
) {
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(4000)]);
  deadline.throwIfAborted();
  const { hits, degraded }=await memory.search(query.personal,{
    scope:"all",localOnly:true,useRerank:false,limit:20,signal:deadline,
  });
  deadline.throwIfAborted();
  // Org resolves membership, filters and hydrates current revisions in one
  // synchronous operation. Recheck personal hits after the cross-object await.
  const org=await retrieve(query.organization,deadline);
  deadline.throwIfAborted();
  const codes=identifiers(query.personal);
  const current=hits.filter(h=>memory.isCurrentHit(h));
  const seen=new Set<string>();
  const personal=[];
  const seenNotes=new Set(current.flatMap(h=>h.chunk?.source==="note"?[h.chunk.sourceID]:[]));
  let items=0, chunks=0;
  for(const hit of current) {
    if (codes.length && !exactHits(codes,hit.text)) continue;
    if (hit.memory?.source && seenNotes.has(hit.memory.source.noteId)) continue;
    const value=asEvidence(hit);
    if (!value || seen.has(value.id)) continue;
    if (hit.memory ? items++>=8 : chunks++>=6) continue;
    seen.add(value.id);
    personal.push(value);
  }
  return {personal,organization:org.sources,partial:org.partial||!!degraded||current.length!==hits.length};
}

function asEvidence({memory:m,chunk:c}:SearchHit) {
  if (m) return {id:"m:"+m.id,title:m.source?.path||m.category,
    text:m.content.slice(0,1250),revision:m.source?.rev??m.updated,kind:m.kind??"personal"};
  if (c) return {id:"c:"+c.id,title:c.title,text:c.content.slice(0,1250),kind:c.source};
}
