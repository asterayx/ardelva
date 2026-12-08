// 查询块（```tasks / ```calendar / ```pages）在 App 里的样子：结果由 App 算好（本机的待办、系统日历、页面索引），
// 这里按网页同一套 Markdown 排版显示。构建时替换 web/ui/notes 里的 Todos / CalendarQuery / PagesQuery（见 vite.embed.config.ts）
import { useEffect, useState } from "react";
import { Markdown } from "../markdown/Markdown";
import { api } from "../lib/api";

/// [[目标|文字]] → 能点的链接（#note= 开头，点了由编辑器页交给 App 打开）
function linkify(md: string): string {
  return md.replace(/(!?)\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (m, bang: string, target: string, label?: string) =>
    bang ? m : `[${(label ?? target.split("/").pop() ?? target).replace(/[[\]]/g, "")}](#note=${encodeURIComponent(target.trim())})`);
}

function QueryBlock({ lang, source }: { lang: string; source: string }) {
  const [md, setMd] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<{ markdown: string | null }>("POST", "/embed/query", { lang, source })
      .then((r) => { if (live) setMd(r.markdown ?? "```" + lang + "\n" + source + "\n```"); })
      .catch(() => { if (live) setMd(""); });
    return () => { live = false; };
  }, [lang, source]);
  return <div className="embed-query">{md === null ? null : <Markdown text={linkify(md)} />}</div>;
}

export function TaskQueryView({ query }: { query: string; onOpen?: unknown }) {
  return <QueryBlock lang="tasks" source={query} />;
}

export function CalendarQueryView({ query }: { query: string }) {
  return <QueryBlock lang="calendar" source={query} />;
}

export function PagesQueryView({ query }: { query: string; self?: unknown; onOpen?: unknown }) {
  return <QueryBlock lang="pages" source={query} />;
}
