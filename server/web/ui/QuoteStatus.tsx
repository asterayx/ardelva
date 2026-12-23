import {useEffect,useState} from "react";
import {api} from "../lib/api";
import {t} from "../lib/i18n";
import {acceptQuote,quote,type Quote} from "../../src/tables/rates";

export function QuoteStatus({refresh}:{refresh:()=>void}) {
  const [q,set]=useState(quote);
  const [failed,fail]=useState(false);
  useEffect(()=>{
    let active=true,loading=false;
    const read=async()=>{
      if (loading || document.hidden) return;
      loading=true;
      try {
        const next=await api<Quote>("GET","/fx/usdcny");
        const old=quote();
        if (!active) return;
        if (!acceptQuote(next)) throw Error();
        set(quote());fail(false);
        if (old?.rate!==quote()?.rate) refresh();
      } catch { if(active)fail(true); }
      finally {loading=false;}
    };
    void read();
    const timer=setInterval(read,60000);
    document.addEventListener("visibilitychange",read);
    window.addEventListener("online",read);
    return ()=>{active=false;clearInterval(timer);document.removeEventListener("visibilitychange",read);window.removeEventListener("online",read);};
  },[refresh]);
  return <div className="fx-status" role="status">
    {q ? <>USD/CNY {q.rate.toFixed(4)} · {(failed||Date.now()-q.at>900000) && t("缓存")+" · "}{new Date(q.at).toLocaleString()} · FXRatesAPI</> :
    failed?t("无法获取汇率，显示导入时的毛利"):t("正在更新汇率…")}
  </div>;
}
