import { safeFetch } from "../netguard";
import type { Provider } from "../protocol";
import { providerHeaders, rootBase, extractErrorMessage } from "./core";
import { EFFORT_CHOICES, type EffortChoiceValue } from "./effort";

type Levels = readonly EffortChoiceValue[];
type Entry = { levels?: Levels; until:number; lastGood:number; task?:Promise<Levels | undefined> };
const cache = new Map<string, Entry>();
const minute=60000;

// Include credentials in the scope, but never store a plaintext credential as a cache key.
export async function effortIdentity(p:Provider,h:Headers) {
  const fields:string[][]=[];
  h.forEach((v,k)=>fields.push([k,v]));
  const input=JSON.stringify([rootBase(p),p.format,p.model,fields]);
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(input));
  return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,"0")).join("");
}

async function smallBody(response:Response) {
  const reader=response.body?.getReader();
  if (!reader) throw Error("empty");
  let size=0, text="";
  const decoder=new TextDecoder();
  try {
    while (true) {
      const result=await reader.read();
      if (result.done) break;
      size+=result.value.byteLength;
      if (size>65536) throw Error("limit");
      text+=decoder.decode(result.value,{stream:true});
    }
    return text+decoder.decode();
  } finally { await reader.cancel().catch(()=>{}); }
}

async function testLevels(p:Provider,headers:Headers):Promise<Levels> {
  const endpoint=new URL(rootBase(p)+"/chat/completions");
  if (!["https:","http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw Error("endpoint");
  const deadline=AbortSignal.timeout(15000);
  // A failed negative control must name the option. Otherwise a permissive proxy can look like a reasoning model.
  async function one(level:string) {
    const res=await safeFetch(endpoint,{
      method:"POST",headers,signal:deadline,redirect:"manual",
      body:JSON.stringify({model:p.model,messages:[{role:"user",content:"Reply OK"}],
        max_tokens:1,stream:false,reasoning_effort:level})
    });
    const body=await smallBody(res);
    if (res.status===400 || res.status===422) {
      if (/reasoning[_ -]?effort/i.test(extractErrorMessage(body)) || /reasoning_effort/i.test(body)) return false;
      throw Error("unrelated");
    }
    if (res.status!==200) throw Error("transient");
    const data=JSON.parse(body);
    if (!data?.choices?.[0]?.message || data.error) throw Error("not a completion");
    return true;
  }
  if (await one("unsupported_probe")) return [];
  const valid:EffortChoiceValue[]=[];
  for (const level of EFFORT_CHOICES) if (await one(level)) valid.push(level);
  return valid;
}

// Warm only on an authenticated picker request. The chat path never waits for a network probe.
export async function detectEffort(p:Provider,key:string,probe:boolean):Promise<Levels|undefined> {
  if (p.format!=="openai" || !p.model || !p.baseURL) return undefined;
  const headers=providerHeaders(p,key);
  const id=await effortIdentity(p,headers);
  const now=Date.now();
  let entry=cache.get(id);
  if (entry && now-entry.lastGood>24*60*minute) entry.levels=undefined;
  if (!probe || (entry && now<entry.until)) return entry?.levels;
  if (entry?.task) return entry.task;
  if (!entry) {
    if (cache.size>=256) {
      const idle=[...cache].find(([,x])=>!x.task);
      if (!idle) return undefined;
      cache.delete(idle[0]);
    }
    entry={until:0,lastGood:0};
    cache.set(id,entry);
  }
  const slot=entry;
  slot.task=testLevels(p,headers).then(levels=>{
    slot.levels=levels;
    slot.lastGood=Date.now();
    slot.until=slot.lastGood+(levels.length?30:5)*minute;
    return levels;
  }).catch(()=>{
    slot.until=Date.now()+minute;
    return slot.levels;
  }).finally(()=>{delete slot.task;});
  return slot.task;
}
