// Only fixed, public currency endpoints. No workbook values leave the app.
export type Quote = { rate:number; at:number; source?:"FXRatesAPI"|"Frankfurter" };
const WEEK=7*86400000;
let current:Quote|undefined;
export function quote() {
  if (current && current.at<Date.now()-WEEK) current=undefined;
  return current;
}
export function acceptQuote(q:Quote) {
  if (!q || !Number.isFinite(q.rate) || q.rate<=0 || !Number.isSafeInteger(q.at) ||
      q.at>Date.now()+300000 || q.at<Date.now()-WEEK) return false;
  if (!quote() || q.at>=current!.at)
    current={rate:q.rate,at:q.at,source:q.source==="Frankfurter"?"Frankfurter":"FXRatesAPI"};
  return true;
}

type Cache={getKV(key:string):string|null;setKV(key:string,value:string):void};
const KEY="tables.fx.usdcny.v1";
let retryAt=0;

export async function readQuote(daily:boolean,request:typeof fetch=fetch):Promise<Quote|undefined> {
  const url=daily?"https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY"
    :"https://api.fxratesapi.com/latest?base=USD&currencies=CNY";
  try {
    const response=await request(url,{signal:AbortSignal.timeout(3000),redirect:"manual",headers:{accept:"application/json"}});
    if (!response.ok) return;
    const d=await response.json() as {base:string;success:boolean;amount:number;date:string;timestamp:number;rates:{CNY:number}};
    if (d.base!=="USD" || (daily ? d.amount!==1 || !/^\d{4}-\d{2}-\d{2}$/.test(d.date) : !d.success)) return;
    const q:Quote={rate:d.rates.CNY,at:daily?Date.parse(d.date+"T00:00:00Z"):d.timestamp*1000,
      source:daily?"Frankfurter":"FXRatesAPI"};
    if (acceptQuote(q)) return q;
  } catch { /* Try the other source or the last known quote. */ }
}

export function hydrateQuote(cache?: Cache): Quote | undefined {
  if (!quote() && cache) {
    try { acceptQuote(JSON.parse(cache.getKV(KEY) ?? "null")); } catch { /* Ignore corrupt cache. */ }
  }
  return quote();
}

export async function refreshQuote(cache?:Cache,request:typeof fetch=fetch) {
  hydrateQuote(cache);
  if (Date.now()>=retryAt) {
    const primary=await readQuote(false,request);
    if (!primary || primary.at<Date.now()-86400000) await readQuote(true,request);
    retryAt=Date.now()+(quote()?60000:10000);
  }
  const result=quote();
  if (result && cache) {
    const text=JSON.stringify(result);
    if (text!==cache.getKV(KEY)) cache.setKV(KEY,text);
  }
  return result;
}
