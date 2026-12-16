import { useEffect, useState } from "react";
import { t } from "../lib/i18n";
import { cachedRaw, type NoteMeta } from "../lib/notes";
import { teamImageUrl } from "../lib/teamImage";

type Source = { note: NoteMeta } | { base: string; id: string; path: string };

export function AttachmentImage(props: Source) {
  const note = "note" in props ? props.note : undefined;
  const base = "base" in props ? props.base : "";
  const { id, path } = "note" in props ? props.note : props;
  const [url,setUrl] = useState<string | null>();
  const [background,setBackground] = useState("grid");
  const [retry,setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    setUrl(undefined);
    const image = note ? cachedRaw(note) : teamImageUrl(base,id,path,signal);
    image.catch(()=>null).then(value=>{ if (!signal.aborted) setUrl(value); });
    return () => controller.abort();
  }, [base,id,path,note,retry]);

  if (url === undefined) return <p role="status">{t("正在加载…")}</p>;
  if (!url) return <p role="alert">{t("加载失败")} <button className="btn ghost sm" onClick={()=>setRetry(n=>n+1)}>{t("重试")}</button></p>;
  return <div className="attachment-image">
    <div className="attachment-canvas" data-background={background}>
      <img src={url} alt={path.split("/").at(-1)} onError={()=>setUrl(null)}/>
    </div>
    <div className="attachment-background" role="group" aria-label={t("预览背景")}>
      {([["grid",t("透明背景")],["light",t("浅色")],["dark",t("深色")]]).map(([value,label])=>
        <button key={value} data-background={value} title={label} aria-label={label}
          aria-pressed={background===value} onClick={()=>setBackground(value)}/>)}
    </div>
  </div>;
}
