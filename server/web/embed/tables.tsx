// iPhone / iPad / Mac App 里的表格页：就是网页端的表格页（web/ui/Tables.tsx），操作和网页完全一样。
// /api/tables/… 的请求交给 App（apiBridge.ts），App 带上登录信息转给服务器；
// 跳到表格以外的地方（关联的笔记）、下载导出的文件交给 App。表格页之间的跳转用内存里的地址（不改网页地址）。
import "../styles.css";
import "./embed.css";
import { createRoot } from "react-dom/client";
import { Route, Router, Switch } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { TablesPage } from "../ui/Tables";
import { ToastHost } from "../ui/common";
import { tableHost, useTablesVersion } from "../lib/tables";
import { applyLook, post, type Look } from "./bridge";
import { apiReply, installFetchShim } from "./apiBridge";

installFetchShim();

const mem = memoryLocation({ path: "/tables" });

/// 表格页以内的地址在这里切换；别的（/notes/<id> 等）交给 App
function go(to: string, opts?: { replace?: boolean }) {
  if (to === "/tables" || to.startsWith("/tables/") || to.startsWith("/tables?")) mem.navigate(to, opts);
  else post("nav", { href: to });
}

const useLocation = (): [string, (to: string, opts?: { replace?: boolean }) => void] => {
  const [path] = mem.hook();
  return [path, go];
};

tableHost.open = (href) => go(href);
tableHost.save = (path, filename) => post("download", { path, filename });
tableHost.agent = false;
// 助理在 App 自己的界面里：点 ✨ 告诉 App 是哪张表、哪个视图、勾选了哪些行
tableHost.askAgent = (ctx) => post("agent", ctx);

function App() {
  return (
    <Router hook={useLocation} searchHook={mem.searchHook}>
      <Switch>
        <Route path="/tables/:id">{(p) => <TablesPage id={p.id} menu={null} />}</Route>
        <Route><TablesPage menu={null} /></Route>
      </Switch>
      <ToastHost />
    </Router>
  );
}

createRoot(document.getElementById("root")!).render(<App />);

Object.assign(window, {
  ardelva: {
    /// 打开某个表格页（/tables 或 /tables/<id>?view=…&row=…）
    go: (path: string) => mem.navigate(path),
    look: (l: Look) => applyLook(l),
    /// 服务器上的表格变了（App 收到 tables_changed）
    changed: (tableId: string | null) => useTablesVersion.getState().bump(tableId),
    apiReply,
  },
});
post("ready");
