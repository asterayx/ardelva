import {useEffect,useState} from "react";
import {Modal} from "./common";
import {api} from "../lib/api";
import {t} from "../lib/i18n";
import {acceptQuote,quote,type Quote} from "../../src/tables/rates";

const key="ardelva.fx.usdcny.v1";
export function QuoteStatus({refresh}:{refresh:()=>void}) {
  const [open,setOpen]=useState(false);
  const [checked,setChecked]=useState<number>();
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
      setChecked(Date.now());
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
  const cached=q && (failed || (!daily && Date.now()-q.at>900000));
  const rate="USD/CNY "+(q?q.rate.toFixed(4):failed?"—":"…");
  return <>
    <button className="fx-status" aria-haspopup="dialog" title={t("汇率详情")} onClick={()=>setOpen(true)}>
      {rate}{cached && " · "+t("缓存")}
    </button>
    {open && <Modal title={t("汇率详情")} onClose={()=>setOpen(false)} actions={<>
      {failed && <button className="btn" onClick={()=>{fail(false);setChecked(undefined);bump(x=>x+1);}}>{t("重试")}</button>}
      <button className="btn" onClick={()=>setOpen(false)}>{t("关闭")}</button>
    </>}>
      <strong>{rate}</strong>
      {q && <div>{daily?t("每日参考汇率"):t("市场汇率")} · {q.source}<br/>
        {daily?new Date(q.at).toISOString().slice(0,10):new Date(q.at).toLocaleString()}</div>}
      <div className="hint" role="status">
        {failed ? (q?t("更新失败，使用缓存汇率"):t("无法获取汇率，显示导入时的毛利")) :
          checked ? t("上次检查 {time}",{time:new Date(checked).toLocaleString()})+(cached?" · "+t("缓存"):"") :
          t("正在更新汇率…")}
      </div>
    </Modal>}
  </>;
}
