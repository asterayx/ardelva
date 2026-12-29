// 哪些地址是应用里的页面（App.tsx 的路由）：点了在应用里切换，不重新载入。
// 分享链接（/l/、/f/）、打印页、接口地址要单独载入，不算在内。
const PAGES = new Set(["team", "notes", "spaces", "tables", "templates", "skills", "chats", "chat", "memory", "plan", "calendar", "tasks", "stats", "settings", "org", "join", "c"]);

/** 站内页面返回路径（带参数和 #），其他返回 null */
export function appPath(href: string | undefined, origin?: string): string | null {
  const raw = (href ?? "").trim();
  let path = raw;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    if (!origin || !raw.startsWith(origin + "/")) return null;
    path = raw.slice(origin.length);
  }
  if (!/^\/(?![/\\])/.test(path)) return null;
  return PAGES.has(path.split(/[/?#]/)[1]) ? path : null;
}
