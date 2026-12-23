// Public market data only. Never send workbook content or user-provided URLs.
export type Quote = { rate:number; at:number };
let current:Quote|undefined;
export const quote = () => current;
export function acceptQuote(q:Quote) {
  if (!q || !Number.isFinite(q.rate) || q.rate<=0 || !Number.isSafeInteger(q.at) ||
      q.at>Date.now()+300000 || q.at<Date.now()-7*86400000) return false;
  if (!current || q.at>=current.at) current={rate:q.rate,at:q.at};
  return true;
}
let retryAt=0;
export async function refreshQuote() {
  if (current && Date.now()<retryAt) return current;
  retryAt=Date.now()+60000;
  try {
    const res=await fetch("https://api.fxratesapi.com/latest?base=USD&currencies=CNY",{signal:AbortSignal.timeout(4500)});
    if (res.ok) {
      const data=await res.json() as {success:boolean;base:string;timestamp:number;rates:{CNY:number}};
      if (data.success && data.base==="USD") acceptQuote({rate:data.rates.CNY,at:data.timestamp*1000});
    }
  } catch { /* A missed tick must not make the workbook unavailable. */ }
  return current;
}
