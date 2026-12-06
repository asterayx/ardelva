// 对话历史：所有对话按时间分组，可以搜标题和内容摘要；在笔记旁边开始的对话标出那篇笔记。
// 问答的结果最终落在页面里（今日手帐、各篇笔记），这里是找回以前对话的索引。
import { useMemo, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { FileText, Search, SquarePen } from "lucide-react";
import { useStore } from "../lib/store";
import { subjectNoteId } from "../lib/notes";
import type { ConversationSummary } from "../lib/api";
import { TopBar } from "./common";

export function groupOf(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  if (ts >= today.getTime()) return "今天";
  if (ts >= today.getTime() - day) return "昨天";
  if (ts >= today.getTime() - 6 * day) return "最近 7 天";
  if (d.getFullYear() === today.getFullYear()) return `${d.getMonth() + 1} 月`;
  return `${d.getFullYear()} 年`;
}

export function groupConversations(list: ConversationSummary[]) {
  const out: { label: string; items: ConversationSummary[] }[] = [];
  for (const c of list) {
    const g = groupOf(c.updatedAt);
    if (out[out.length - 1]?.label !== g) out.push({ label: g, items: [] });
    out[out.length - 1].items.push(c);
  }
  return out;
}

export function ChatsPage({ menu }: { menu: ReactNode }) {
  const conversations = useStore((s) => s.conversations);
  const loaded = useStore((s) => s.listLoaded);
  const [q, setQ] = useState("");
  const [, navigate] = useLocation();
  const groups = useMemo(() => {
    const k = q.trim().toLowerCase();
    const list = k ? conversations.filter((c) => `${c.title} ${c.preview ?? ""} ${c.subject?.path ?? ""}`.toLowerCase().includes(k)) : conversations;
    return groupConversations(list);
  }, [conversations, q]);
  return (
    <>
      <TopBar menu={menu} title="">
        <button className="btn sm" onClick={() => navigate("/chat")}><SquarePen size={14} />新对话</button>
      </TopBar>
      <div className="page"><div className="page-inner chats">
        <h1 className="page-title">对话</h1>
        <label className="chats-search"><Search size={15} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜对话标题、内容摘要或笔记名" autoFocus /></label>
        <p className="page-sub">首页说的话记在今日手帐的「随心聊」，问答的结论落在各篇笔记里；这里列出全部对话，方便找回来接着聊。</p>
        {loaded && conversations.length === 0 && <div className="empty">还没有对话</div>}
        {loaded && conversations.length > 0 && groups.length === 0 && <div className="empty">没有找到</div>}
        {groups.map((g) => (
          <section key={g.label}>
            <div className="conv-group">{g.label}</div>
            {g.items.map((c) => (
              <Link key={c.id} href={`/c/${c.id}`} className="chats-item">
                <div className="conv-title">{c.run && <i className="live-dot" title="正在运行" />}<span>{c.title || "新对话"}</span>
                  <small>{new Date(c.updatedAt).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</small></div>
                {c.preview && <div className="conv-preview">{c.preview}</div>}
                {c.subject && <span className="chats-subject" onClick={(e) => { e.preventDefault(); navigate(`/notes/${subjectNoteId(c.subject!)}`); }} title="在这篇笔记旁边开始的对话"><FileText size={12} />{c.subject.path.split("/").pop()!.replace(/\.md$/i, "")}</span>}
              </Link>
            ))}
          </section>
        ))}
      </div></div>
    </>
  );
}
