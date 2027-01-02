// 团队消息的正文。链接不能让整页重新载入：通话的连接就在这一页里，重新载入会断开通话。
// 站内页面在应用里切换（通话缩在小窗里继续），其他地址开新标签页。
import { lazy, memo, Suspense, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import { Link } from "wouter";
import { remarkCjkAutolink } from "../markdown/cjkAutolink";
import { linkKind } from "../markdown/links";
import { appPath } from "../lib/appPath";
import { openTeamNote, teamEmbed } from "../lib/teamEmbed";

const REMARK = [remarkGfm, remarkCjkAutolink, remarkCjkFriendly];

const SharedDialog = lazy(() => import("./LinkSharing").then((m) => ({ default: m.SharedDialog })));

/** 分享链接（通话纪要）：就地打开，不离开会话 */
function ShareLink({ href, token, children }: { href: string; token: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <>
    <a href={href} onClick={(e) => { e.preventDefault(); setOpen(true); }}>{children}</a>
    {open && <Suspense fallback={null}><SharedDialog token={token} onClose={() => setOpen(false)} /></Suspense>}
  </>;
}

const components: Components = {
  a: ({ href, children }) => {
    const origin = typeof location === "undefined" ? undefined : location.origin;
    // 没有地址的链接点了只会把当前页再打开一遍
    if (linkKind(href, origin).kind === "none") return <span>{children}</span>;
    const path = appPath(href, origin);
    if (path) return <Link href={path} onClick={(e) => { if (openTeamNote(path)) e.preventDefault(); }}>{children}</Link>;
    const share = /^\/l\/#([0-9a-f]{64}\.[\w-]{43})$/.exec(origin && href?.startsWith(origin + "/") ? href.slice(origin.length) : href ?? "");
    if (share) return <ShareLink href={href!} token={share[1]}>{children}</ShareLink>;
    // App 的网页组件没有标签页：由 App 拦下来，用系统浏览器打开
    return <a href={href} target={teamEmbed ? undefined : "_blank"} rel="noopener noreferrer">{children}</a>;
  },
};

export const TeamMarkdown = memo(function TeamMarkdown({ text, forum = false }: { text: string; forum?: boolean }) {
  // Public posts cannot make the reader's device fetch third-party images.
  return <ReactMarkdown skipHtml={forum} disallowedElements={forum ? ["img"] : undefined} remarkPlugins={REMARK} components={components}>{text}</ReactMarkdown>;
});
