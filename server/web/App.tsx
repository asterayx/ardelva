import { Component, Suspense, lazy, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Redirect, Route, Switch, useLocation } from "wouter";
import { Menu } from "lucide-react";
import { API, auth, unauthorized } from "./lib/api";
import { sync } from "./lib/sync";
import { Sidebar } from "./ui/Sidebar";
import { MemoryPage } from "./ui/Memory";
import { TasksPage } from "./ui/Tasks";
import { PlanPage } from "./ui/Plan";
import { StatsPage } from "./ui/Stats";
import { SettingsPage } from "./ui/Settings";
import { TranslatePage } from "./ui/Translate";
import { ConversationsPage, RunNotices } from "./ui/Conversations";
import { watchRuns } from "./lib/runWatch";
import { adoptLanguage, t } from "./lib/i18n";
import { useStore } from "./lib/store";
import { useSidebar } from "./lib/sidebar";
import symbol from "./symbol.svg";

// 笔记页带着编辑器（CodeMirror），用到时再加载。
// 部署后文件名会变：开着的旧页面再去加载旧文件会失败，这时自动刷新一次换成新版本（10 秒内只刷一次，免得反复刷新）。
const RELOAD_KEY = "ardelva.chunkReload";
function reloadForNewVersion(): boolean {
  const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
  if (Date.now() - last < 10_000) return false;
  sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  location.reload();
  return true;
}
window.addEventListener("vite:preloadError", (e) => { if (reloadForNewVersion()) e.preventDefault(); });
const loadNotes = () => import("./ui/Notes");
const NotesPage = lazy(() => loadNotes().then((m) => ({ default: m.NotesPage })).catch((e) => {
  if (reloadForNewVersion()) return new Promise<never>(() => undefined); // 等刷新
  throw e;
}));

const PrintNote = lazy(() => import("./ui/PrintNote").then((m) => ({ default: m.PrintNote })));

/// 按需加载的页面：加载中显示提示，加载失败显示「刷新」
class PageBoundary extends Component<{ children: ReactNode; label: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (this.state.failed) {
      return <div className="empty page-loading">{t("{page}没能载入（可能刚更新了版本或网络断了）。", { page: this.props.label })}<button className="btn sm" onClick={() => location.reload()}>{t("刷新")}</button></div>;
    }
    return <Suspense fallback={<div className="empty page-loading">{t("正在载入{page}…", { page: this.props.label })}</div>}>{this.props.children}</Suspense>;
  }
}

type AuthState = "checking" | "in" | "out";

export function App() {
  const [state, setState] = useState<AuthState>("checking");
  const [mode, setMode] = useState<"oidc" | "token">("oidc");

  useEffect(() => {
    // 有 cookie 会话或旧版令牌时 /api/me 直接成功；否则看服务端支持哪种登录
    void API.health().then((h) => setMode(h.login)).catch(() => undefined);
    API.me().then(() => { auth.signedIn(); setState("in"); }).catch(() => setState("out"));
    const off = () => { auth.clear(); sync.stop(); setState("out"); };
    unauthorized.addEventListener("401", off);
    return () => unauthorized.removeEventListener("401", off);
  }, []);

  // 登录后空闲时先把笔记页的代码下载好（省流量模式不下），点「笔记」时直接显示
  useEffect(() => {
    if (state !== "in" || (navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return;
    const run = () => void loadNotes().catch(() => undefined);
    const ric = (window as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    const t = ric ? ric(run, { timeout: 8000 }) : window.setTimeout(run, 3000);
    return () => { if (ric) (window as unknown as { cancelIdleCallback: (n: number) => void }).cancelIdleCallback(t); else clearTimeout(t); };
  }, [state]);

  useEffect(() => {
    if (state !== "in") return;
    sync.start();
    return () => sync.stop();
  }, [state]);

  if (state === "checking") return <div className="login" />;
  if (state === "out") return <Login mode={mode} onDone={() => { auth.signedIn(); setState("in"); }} />;
  // 导出 PDF：单独的 A4 排版页（不带侧栏），见 ui/PrintNote.tsx
  const print = /^\/print\/([0-9A-Fa-f-]{36})$/.exec(location.pathname);
  if (print) return <PageBoundary label={t("导出页")}><PrintNote id={print[1].toUpperCase()} /></PageBoundary>;
  return <Shell onLogout={async () => {
    sync.stop();
    await auth.logout();
    // 整页重新载入：清掉内存里上一个账号的对话、配置、记忆和图片缓存
    location.replace("/");
  }} />;
}

function Login({ mode, onDone }: { mode: "oidc" | "token"; onDone: () => void }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [useToken, setUseToken] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    auth.set(token.trim());
    try {
      await API.me();
      onDone();
    } catch (err) {
      auth.clear();
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const tokenForm = (
    <form onSubmit={submit}>
      <input className="input" type="password" autoFocus autoComplete="current-password" placeholder={t("访问令牌")}
        value={token} onChange={(e) => setToken(e.target.value)} />
      <button className="btn primary" disabled={!token.trim() || busy} style={{ height: 38 }}>
        {busy ? t("正在验证…") : t("进入")}
      </button>
    </form>
  );

  return (
    <div className="login">
      <div className="login-card">
        <img src={symbol} alt="" />
        <h1>Ardelva</h1>
        {mode === "oidc" && !useToken ? <>
          <p>{t("登录后，对话、记忆和设置会在你的所有设备间同步")}</p>
          <button className="btn primary" style={{ height: 40, width: "100%" }} onClick={() => auth.login(location.pathname)}>{t("登录 / 注册")}</button>
          {error && <div className="error-text">{error}</div>}
          <button className="btn ghost sm" style={{ marginTop: 6 }} onClick={() => setUseToken(true)}>{t("使用访问令牌")}</button>
        </> : <>
          <p>{t("输入服务端 AUTH_TOKENS 里配置的访问令牌")}</p>
          {tokenForm}
          {error && <div className="error-text">{error}</div>}
          {mode === "oidc" && <button className="btn ghost sm" style={{ marginTop: 6 }} onClick={() => setUseToken(false)}>{t("返回账号登录")}</button>}
        </>}
      </div>
    </div>
  );
}

function Shell({ onLogout }: { onLogout: () => void | Promise<void> }) {
  // 手机上的侧栏抽屉：换页面时收起（放在 store 里，面包屑等地方也能打开它）
  const open = useSidebar((s) => s.drawer);
  const setOpen = useSidebar((s) => s.setDrawer);
  const [location] = useLocation();
  useEffect(() => setOpen(false), [location, setOpen]);
  useEffect(() => watchRuns(), []);
  // 界面语言属于账号：别的设备改了（或这台浏览器第一次登录）时跟上
  const configVersion = useStore((s) => s.configVersion);
  useEffect(() => { API.config().then((r) => adoptLanguage(r.config.settings.language)).catch(() => undefined); }, [configVersion]);
  const menu = (
    <button className="icon-btn mobile-only" onClick={() => setOpen(true)} aria-label={t("打开侧边栏")}><Menu size={18} /></button>
  );

  return (
    <div className="shell">
      <Sidebar open={open} />
      {open && <div className="scrim mobile-only" onClick={() => setOpen(false)} />}
      <main className="main">
        <Switch>
          <Route path="/notes/:id?">{(p) => <PageBoundary label={t("知识库")}><NotesPage id={p.id?.toUpperCase()} menu={menu} /></PageBoundary>}</Route>
          <Route path="/chats"><ConversationsPage mode="list" menu={menu} /></Route>
          <Route path="/chat"><ConversationsPage mode="new" menu={menu} /></Route>
          <Route path="/translate"><TranslatePage menu={menu} /></Route>
          <Route path="/memory"><MemoryPage menu={menu} /></Route>
          <Route path="/plan"><PlanPage view="today" menu={menu} /></Route>
          <Route path="/plan/calendar"><PlanPage view="calendar" menu={menu} /></Route>
          <Route path="/plan/todo"><PlanPage view="todo" menu={menu} /></Route>
          <Route path="/calendar"><Redirect to={`/plan/calendar${window.location.search}`} replace /></Route>
          <Route path="/tasks"><TasksPage menu={menu} /></Route>
          <Route path="/stats"><StatsPage menu={menu} /></Route>
          <Route path="/settings"><SettingsPage menu={menu} onLogout={onLogout} /></Route>
          <Route path="/c/:id">{(p) => <ConversationsPage mode="open" id={p.id.toUpperCase()} menu={menu} />}</Route>
          <Route><ConversationsPage mode="home" menu={menu} /></Route>
        </Switch>
      </main>
      <RunNotices />
    </div>
  );
}
