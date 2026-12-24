import {useEffect,useState} from "react";
import {api} from "../lib/api";
import {t} from "../lib/i18n";
import {acceptQuote,quote,type Quote} from "../../src/tables/rates";

const key="ardelva.fx.usdcny.v1";
export function QuoteStatus({refresh}:{refresh:()=>void}) {
  const [q,set]=useState(quote);
  const [failed,fail]=useState(false);
  const [retry,bump]=useState(0);
  useEffect(()=>{
    let active=true,loading=false;
    const read=async()=>{
      if (loading || document.hidden) return;
      loading=true;
      const old=quote();
      try {
        const next=await api<Quote>("GET","/fx/usdcny",undefined,{cache:"no-store",signal:AbortSignal.timeout(10000)});
        if (!active) return;
        if (!acceptQuote(next)) throw Error();
        fail(false);
        try { localStorage.setItem(key,JSON.stringify(quote())); } catch { /* private browsing */ }
      } catch {
        if (!active) return;
        if (!quote()) try {acceptQuote(JSON.parse(localStorage.getItem(key)??"null"));} catch { /* no valid cache */ }
        fail(true);
      } finally {loading=false;}
      if (!active) return;
      set(quote());
      if (old?.rate!==quote()?.rate) refresh();
    };
    void read();
    const timer=setInterval(read,60000);
    document.addEventListener("visibilitychange",read);
    window.addEventListener("online",read);
    return ()=>{active=false;clearInterval(timer);document.removeEventListener("visibilitychange",read);window.removeEventListener("online",read);};
  },[refresh,retry]);
  const daily=q?.source==="Frankfurter";
  return <div className="fx-status" role="status">
    {q ? <>USD/CNY {q.rate.toFixed(4)} · {(failed || (!daily && Date.now()-q.at>900000)) && t("缓存")+" · "}
      {daily?t("每日参考汇率")+" · "+new Date(q.at).toISOString().slice(0,10):new Date(q.at).toLocaleString()} · {q.source}</> :
    failed?t("无法获取汇率，显示导入时的毛利"):t("正在更新汇率…")}
    {failed && <button className="btn sm ghost" onClick={()=>{fail(false);bump(x=>x+1);}}>{t("重试")}</button>}
  </div>;
}
