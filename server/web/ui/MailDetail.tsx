import { useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { splitFrontmatter } from "../../src/notes/paths";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { Markdown, MarkdownHost } from "../markdown/Markdown";
import { errorText, TopBar } from "./common";

export default function MailDetail({id, menu}: {id:string; menu:ReactNode}) {
  const [text, setText] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    api<{content:string}>("GET", "/mail/detail?id=" + encodeURIComponent(id), undefined, {signal:controller.signal})
      .then(r => setText(splitFrontmatter(r.content)[1]))
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [id]);
  return <>
    <TopBar menu={menu} title={<Link href="/plan/todo">‹ {t("全部待办")}</Link>} />
    <div className="page">
      {error ? <p role="alert">{error}</p> : text === undefined ? t("正在载入…") :
        <MarkdownHost.Provider value={{image:alt => alt, view:source => <pre>{source}</pre>}}>
          <Markdown text={text} />
        </MarkdownHost.Provider>}
    </div>
  </>;
}
