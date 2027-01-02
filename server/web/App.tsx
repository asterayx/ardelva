import { openApps, useAppStart } from "./lib/lightApps";
import {listenForAlerts} from "./lib/planAlerts";
import { useOriginMismatch } from "./ui/OriginNotice";
import {toast as showPlanReminder} from "./ui/common";
import { isAdmin } from "../src/org/model";
import { Component, Suspense, lazy, useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Link, Redirect, Route, Switch, useLocation } from "wouter";
import type { SettingsAccess } from "./ui/Settings";
import { type Me, API, APIError, auth, finishSession, unauthorized } from "./lib/api";
import { sync } from "./lib/sync";
import { orgSync } from "./lib/orgSync";
import { useImStore } from "./lib/im";
import { getNativeHuddleBridge, useHuddleStore } from "./lib/huddle";
import { Sidebar } from "./ui/Sidebar";
import { LibraryDirectory, useLibraryMemberships } from "./ui/Enterprise";
import { MobileMenu } from "./ui/MobileMenu";
import { MobileTabs } from "./ui/MobileTabs";
import { embedded } from "./lib/embed";
import { recordings } from "./lib/recordingStore";
import { restoreOutbox } from "./lib/outbox";
import { setDraftAccount } from "./lib/drafts";
import { ConversationsPage, RunNotices } from "./ui/Conversations";
import { watchRuns } from "./lib/runWatch";
import { adoptLanguage, t } from "./lib/i18n";
import { useStore } from "./lib/store";
import { bindAccount } from "./lib/account";
import { restoreRecent } from "./lib/recent";
import { restorePins } from "./lib/pins";
import { modeOf, restoreSidebar, useSidebar } from "./lib/sidebar";
import { postTeamEmbed, teamEmbed } from "./lib/teamEmbed";
import { ChevronLeft } from "lucide-react";
import { getShellBusyReason, onShellAction, onShellAuthError, onShellOpen, shell, shellChangeServer, shellQuit, shellRequestNotifications } from "./lib/shell";
import { warmOfflineShell } from "./lib/offlineShell";
import symbol from "./symbol.svg";
import { ToastHost, TopBar, dismissTopEscape, useConfirm } from "./ui/common";

const PageFindBar = lazy(() => import("./ui/PageFindBar").then((m) => ({ default: m.PageFindBar })));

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

const LegacyTranslateLink = lazy(() => import("./ui/notes/InspirationButton").then(m => ({ default: m.LegacyTranslateLink })));
const TeamSpaces = lazy(() => import("./ui/TeamSpaces").then(m=>({default:m.TeamSpaces})));
const TablesPage = lazy(() => import("./ui/Tables").then((m) => ({ default: m.TablesPage })));
const TemplatesPage = lazy(() => import("./ui/KnowledgeAdmin").then((m) => ({ default: m.TemplatesPage })));
const LightApps = lazy(() => import("./ui/LightApps").then(m=>({default:m.LightApps})));
const SkillsPage = lazy(() => import("./ui/KnowledgeAdmin").then((m) => ({ default: m.SkillsPage })));

const EmbeddedSettings = lazy(() => import("./ui/Settings").then(m => ({ default: m.EmbeddedSettings })));
const SettingsPage = lazy(() => import("./ui/Settings").then(m => ({ default: m.SettingsPage })));
const MemoryPage = lazy(() => import("./ui/Memory").then(m => ({ default: m.MemoryPage })));
const StatsPage = lazy(() => import("./ui/Stats").then(m => ({ default: m.StatsPage })));
const JoinPage = lazy(() => import("./ui/Org").then(m => ({ default: m.JoinPage })));
const OrgPage = lazy(() => import("./ui/Org").then(m => ({ default: m.OrgPage })));
const TeamPage = lazy(() => import("./ui/Team").then(m => ({ default: m.TeamPage })));
const HuddleOverlay = lazy(() => import("./ui/Huddle").then(m => ({ default: m.HuddleOverlay })));
const TasksPage = lazy(() => import("./ui/Tasks").then(m => ({ default: m.TasksPage })));
const PlanPage = lazy(() => import("./ui/Plan").then(m => ({ default: m.PlanPage })));
const PrintNote = lazy(() => import("./ui/PrintNote").then((m) => ({ default: m.PrintNote })));
const SharedReader = lazy(() => import("./ui/LinkSharing").then((m) => ({ default: m.SharedReader })));

/// 脚本文件没取到（刚发布了新版本、网络断了），和页面自己渲染出错是两回事，提示也不一样
const isLoadError = (e: unknown) => /dynamically imported module|module script failed|ChunkLoadError|Unable to preload|Failed to fetch/i.test(String((e as Error)?.message ?? e));

/// 页面：按需加载时显示提示；加载失败或渲染出错时只影响这一页，侧栏和其他页面照常可用。
/// resetKey 变了（换了页面）就重新尝试
class PageBoundary extends Component<{ children: ReactNode; label: string; resetKey?: string }, { error: unknown }> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) { return { error: error ?? new Error("unknown") }; }
  componentDidCatch(error: unknown) { console.error(error); }
  componentDidUpdate(prev: { resetKey?: string }) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }
  render() {
    const { error } = this.state;
    if (error) {
      const text = String((error as Error)?.stack ?? (error as Error)?.message ?? error);
      return (
        <div className="empty page-loading" role="alert">
          {isLoadError(error)
            ? t("{page}没能载入（可能刚更新了版本或网络断了）。", { page: this.props.label })
            : t("{page}出错了。刷新后通常能恢复；如果反复出现，请把错误信息发给我们。", { page: this.props.label })}
          <button className="btn sm" onClick={() => location.reload()}>{t("刷新")}</button>
          {!isLoadError(error) && <button className="btn sm ghost" onClick={() => void navigator.clipboard?.writeText(text)}>{t("复制错误信息")}</button>}
        </div>
      );
    }
    return <Suspense fallback={<div className="empty page-loading">{t("正在载入{page}…", { page: this.props.label })}</div>}>{this.props.children}</Suspense>;
  }
}

/// 最外层：侧栏、菜单这些不属于任何页面的部分出错时，至少给出说明和刷新，不留一片空白
function NotFound({ menu }: { menu: ReactNode }) {
  return <>
    <TopBar menu={menu} title="" />
    <div className="welcome"><div>
      <h2>{t("找不到这个页面")}</h2>
      <p>{t("地址可能打错了，或者这个页面已经不在了。")}</p>
      <Link className="btn" href="/chat">{t("回到首页")}</Link>
    </div></div>
  </>;
}

export class RootBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) { return { error: error ?? new Error("unknown") }; }
  componentDidCatch(error: unknown) { console.error(error); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="login" role="alert">
        <div className="empty page-loading">
          {t("{page}出错了。刷新后通常能恢复；如果反复出现，请把错误信息发给我们。", { page: "Ardelva" })}
          <button className="btn sm" onClick={() => location.reload()}>{t("刷新")}</button>
          <button className="btn sm ghost" onClick={() => { window.location.href = "/"; }}>{t("回到首页")}</button>
        </div>
      </div>
    );
  }
}

type AuthState = "checking" | "in" | "out";

const readingLink = location.pathname === "/l" || location.pathname.startsWith("/l/");
const readingBlog = location.pathname === "/b" || location.pathname.startsWith("/b/");
const openingForm = location.pathname === "/f/" || location.pathname === "/f";
const PublicTableForm = lazy(() => import("./ui/TableForm").then((m) => ({ default: m.PublicTableForm })));
const SiteReader = lazy(() => import("./ui/BlogSite").then((m) => ({ default: m.SiteReader })));
if (readingLink) {
  try {
    const pending = sessionStorage.getItem("link.return");
    sessionStorage.removeItem("link.return");
    if ((location.pathname === "/l" || location.pathname === "/l/") && !location.hash && pending) {
      history.replaceState(null, "", "/l/" + pending);
    }
  } catch { /* 浏览器禁用了会话存储 */ }
}

export function App() {
  if (readingBlog) {
    return (
      <Suspense fallback={<div className="empty page-loading">{t("正在载入…")}</div>}>
        <SiteReader kind="blog" />
      </Suspense>
    );
  }
  if (openingForm) {
    return (
      <Suspense fallback={<div className="dt-pubform-page"><div className="dt-pubform-card"><p className="hint">{t("正在载入表单…")}</p></div></div>}>
        <PublicTableForm />
      </Suspense>
    );
  }
  const signedInUser = useRef<string | null>(null);
  const [loginFailure, setLoginFailure] = useState<string | null>(null);
  const [offlineError, setOfflineError] = useState<string | null>(null);
  const [authAttempt, setAuthAttempt] = useState(0);
  // App 里的团队页：个人资料由 App 自己同步，点进笔记等页面才在这里同步
  const [place] = useLocation();
  const needsLibrary = !teamEmbed || modeOf(place) !== "team";
  const [state, setState] = useState<AuthState | "offline">("checking");
  const [ssoLabel,setSsoLabel]=useState<string>();
  const [mode, setMode] = useState<"oidc" | "token">("oidc");

  const [demoOrg,setDemoOrg]=useState("");
  const [userEmail,setUserEmail]=useState<string|null>(null);
  const [demoLogin,setDemoLogin]=useState(location.hostname==="demo.ardelva.com");
  const [access, setAccess] = useState<SettingsAccess>();
  function signedIn({userId, personalStorage, demoOrg:demo, email, pushConfigured, name, capabilities, serverAdmin}: Pick<Me,"userId"> & Partial<Me>) {
    // Do not persist admin capabilities in the offline profile.
    setAccess(capabilities ?? (serverAdmin ? {serverAdmin:true,telemetry:false} : undefined));

    // 令牌过期后换账号登录，丢弃上一位用户的内存缓存。
    if (signedInUser.current && signedInUser.current !== userId) { location.reload(); return; }
    signedInUser.current = userId;
    auth.signedIn(userId,personalStorage,!!demo,email,pushConfigured,name);
    setDemoOrg(demo ?? "");
    setUserEmail(email??null);
    bindAccount(userId);
    if (readingLink) { setState("in"); return; }
    restoreSidebar();
    restoreRecent();
    restorePins();
    setDraftAccount(userId);
    restoreOutbox();
    void recordings.keys(userId).then(async keys => {
      if (keys.length && !auth.changed()) (await import("./lib/meetings")).resumeRecordings(keys);
    }).catch(() => { /* 存储不可用时，录音器会提示并使用内存队列。 */ });
    setState("in");
  }

  useEffect(() => {
    // 有 cookie 会话或旧版令牌时 /api/me 直接成功；否则看服务端支持哪种登录
    let cancelled=false;
    const health = API.health().then((h) => {if(cancelled)return;setMode(h.login);setSsoLabel(h.ssoLabel);setDemoLogin(!!h.demoSSO)}).catch(() => undefined);
    let resetting = false;
    const reset = () => {
      if (resetting) return;
      resetting = true;
      sync.stop();
      orgSync.stop();
      useImStore.getState().reset();
      setDraftAccount("");
      setState("checking");
      void finishSession().finally(() => location.replace("/"));
    };
    const unwatch = auth.watch(reset);
    const resume = (e: PageTransitionEvent) => { if (e.persisted && auth.changed()) reset(); };
    window.addEventListener("pageshow", resume);
    const token = auth.token;
    setOfflineError(null);
    (token ? auth.exchange(token) : API.me()).then(me => {
      if(!cancelled && !resetting) { if(!auth.token)signedIn(me);else reset(); }
    }).catch(async e => {
      if(cancelled || resetting)return;
      if (token && e instanceof APIError && e.status === 401 && token === auth.token) auth.clear();
      if(location.hostname==="demo.ardelva.com")await health;
      if(cancelled || resetting)return;
      const isAuthOut = e instanceof APIError && (e.status === 401 || e.status === 403 || e.status === 409);
      if (e instanceof APIError && e.status === 409) setLoginFailure(e.message);
      if (isAuthOut) {
        auth.clear();
        setState("out");
      } else {
        const cached = !readingLink ? auth.offlineProfile() : null;
        if (cached) {
          signedIn({userId:cached.userId, personalStorage:cached.personalStorage, email:cached.email});
        } else {
          setOfflineError(e instanceof Error ? e.message : String(e));
          setState("offline");
        }
      }
    });
    const off = () => {
      if (signedInUser.current) { auth.clear(); reset(); }
      else if (auth.token === token) auth.clear();
    };
    unauthorized.addEventListener("401", off);
    return () => {
      cancelled=true;
      unwatch();
      window.removeEventListener("pageshow", resume);
      unauthorized.removeEventListener("401", off);
    };
  }, [authAttempt]);

  // Offline profiles intentionally carry no deployment permissions.
  useEffect(()=>{
    if(state!=="in")return;
    let version=0;
    const reconnect=()=>{
      const id=signedInUser.current, request=++version;
      if(!id || auth.changed())return;
      API.me().then(me=>{
        if(request!==version || auth.changed() || signedInUser.current!==id)return;
        if(me.userId!==id){location.reload();return;}
        setAccess(me.capabilities ?? (me.serverAdmin?{serverAdmin:true,telemetry:false}:undefined));
      }).catch(()=>{if(request===version)setAccess(undefined);});
    };
    window.addEventListener("online",reconnect);
    return ()=>{version++;window.removeEventListener("online",reconnect);};
  },[state]);

  // 登录后空闲时先把笔记页的代码下载好（省流量模式不下），点「笔记」时直接显示，并预热离线壳缓存
  useEffect(() => {
    if (readingLink || teamEmbed || state !== "in" || (navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return;
    const connection = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection;
    if (connection?.effectiveType?.includes("2g")) return;
    const run = () => {
      if (document.visibilityState === "visible") {
        void loadNotes().then(() => warmOfflineShell()).catch(() => undefined);
      }
    };
    const ric = (window as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    const t = ric ? ric(run, { timeout: 8000 }) : window.setTimeout(run, 3000);
    return () => { if (ric) (window as unknown as { cancelIdleCallback: (n: number) => void }).cancelIdleCallback(t); else clearTimeout(t); };
  }, [state,demoOrg]);

  useEffect(() => {
    if (readingLink || state !== "in" || !needsLibrary) return;
    sync.start();
    return () => sync.stop();
  }, [state,demoOrg,needsLibrary]);

  if (state === "checking") return <div className="login" />;

  if (state === "offline") return (
    <div className="login"><div className="login-card">
      <img src={symbol} alt=""/><h1>Ardelva</h1>
      <p role="alert">{t("无法连接服务器，请检查网络后重试。")}</p>
      {offlineError && <p className="hint">{offlineError}</p>}
      <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
        <button className="btn primary" onClick={() => { setState("checking"); setAuthAttempt((n) => n + 1); }}>{t("重试")}</button>
        <button className="btn ghost" onClick={() => setState("out")}>{t("登录")}</button>
      </div>
    </div></div>
  );

  if (readingLink) return <Suspense fallback={<div className="empty page-loading">{t("正在载入…")}</div>}><SharedReader signedIn={state === "in"} login={<Login ssoLabel={ssoLabel} mode={mode} initialError={loginFailure} onDone={signedIn} />} /></Suspense>;
  if(state==="out"&&demoLogin&&!new URLSearchParams(location.search).has("login"))return (
    <div className="login"><div className="login-card">
      <img src={symbol} alt=""/><h1>Ardelva</h1>
      <p>{t("登录后，以标准成员身份体验演示企业的团队通信与只读知识库。")}</p>
      {mode==="oidc"?<button className="btn primary" onClick={()=>auth.login(location.pathname+location.search)}>{t("使用 SSO 登录")}</button>:
        <p role="status">{t("企业登录暂未开放")}</p>}
      <a className="btn ghost sm" href="/?login=token">{t("使用令牌登录")}</a>
      {loginFailure&&<p role="alert">{loginFailure}</p>}
    </div></div>
  );
  if (state === "out") return <Login ssoLabel={ssoLabel} mode={mode} initialError={loginFailure} onDone={signedIn} />;
  // 导出 PDF：单独的 A4 排版页（不带侧栏），见 ui/PrintNote.tsx
  const print = /^\/print\/([0-9A-Fa-f-]{36})$/.exec(location.pathname);
  if (print) return <PageBoundary label={t("导出页")}><PrintNote id={new URLSearchParams(window.location.search).has("org")?print[1]:print[1].toUpperCase()} /></PageBoundary>;
  return <Shell access={access} demoOrg={demoOrg} userEmail={userEmail} onLogout={async () => {
    await finishSession();
    await auth.logout();
    sync.stop();
    orgSync.stop();
    useImStore.getState().reset();
    // 整页重新载入：清掉内存里上一个账号的对话、配置、记忆和图片缓存
    location.replace("/");
  }} />;
}

function Login({ mode, onDone, initialError, ssoLabel }: { ssoLabel?:string; initialError?: string | null; mode: "oidc" | "token"; onDone: (me: Me) => void }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [useToken, setUseToken] = useState(new URLSearchParams(location.search).get("login")==="token");
  const [error, setError] = useState<string | null>(initialError ?? null);
  useEffect(() => onShellAuthError((msg) => setError(msg)), []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const me = await auth.exchange(token.trim());
      setToken("");
      onDone(me);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const tokenForm = (
    <form onSubmit={submit}>
      <input className="input" type="password" aria-label={t("访问令牌")} autoFocus autoComplete="current-password" placeholder={t("访问令牌")}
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
          <p>{t("登录后，在所有设备上同步对话、记忆和设置")}</p>
          <button className="btn primary" style={{ height: 40, width: "100%" }} onClick={() => {
            if (readingLink) {
              try { sessionStorage.setItem("link.return", location.hash); } catch { /* 登录后可重新打开原链接 */ }
            }
            auth.login(location.pathname + location.search);
          }}>{ssoLabel || t("登录 / 注册")}</button>
          {error && <div role="alert" className="error-text">{error}</div>}
          <button className="btn ghost sm" style={{ marginTop: 6 }} onClick={() => setUseToken(true)}>{t("使用访问令牌")}</button>
        </> : <>
          <p>{t("请输入你的访问令牌")}</p>
          {tokenForm}
          {error && <div role="alert" className="error-text">{error}</div>}
          {mode === "oidc" && <button className="btn ghost sm" style={{ marginTop: 6 }} onClick={() => setUseToken(false)}>{t("返回账号登录")}</button>}
        </>}
      </div>
    </div>
  );
}

function Shell({ onLogout, demoOrg, userEmail, access }: { access?: SettingsAccess; onLogout: () => void | Promise<void>; demoOrg?: string; userEmail?:string|null }) {
  // 手机上的主菜单（和 iOS 一样：点左上角图标，页面整体右移露出下面的主菜单）：换页面时收起（放在 store 里，面包屑等地方也能打开它）
  const open = useSidebar((s) => s.drawer);
  const setOpen = useSidebar((s) => s.setDrawer);
  const appStart = useAppStart(s=>s.start);
  useEffect(()=>{
    const url=new URL(window.location.href);
    const id=url.searchParams.get("app");
    if(url.pathname==="/tables" && id){
      url.searchParams.delete("app");
      history.replaceState(history.state,"",url);
      openApps({kind:"library",id});
    }
  },[]);
  const [location, navigate] = useLocation();
  // 浏览器标签页、历史记录里显示在哪一块（以前所有页面都叫 Ardelva，开几个标签分不清）
  useEffect(() => {
    const first = location.split("/")[1] ?? "";
    const name = ({
      notes: t("资料"), tables: t("表格"), templates: t("模板"), skills: t("技能"), spaces: t("团队空间"),
      plan: t("计划"), calendar: t("计划"), memory: t("记忆"), tasks: t("定时任务"), stats: t("运行统计"),
      settings: t("设置"), members: t("成员"), usage: t("用量"), team: t("团队"), org: t("团队"), join: t("团队"),
      c: t("助理"), chat: t("助理"), chats: t("全部对话"), "": t("助理"),
    } as Record<string, string>)[first];
    document.title = name ? `${name} · Ardelva` : "Ardelva";
  }, [location]);
  const tree = useSidebar((s) => s.tree);
  useEffect(() => { setOpen(false); useSidebar.getState().setTree(false); }, [location, setOpen]);
  useEffect(()=>listenForAlerts(showPlanReminder),[demoOrg]);
  useEffect(() => { return watchRuns(); }, [demoOrg]);
  const { ask: askShell, node: shellConfirmNode } = useConfirm();
  // App 壳：点系统通知打开对应页面
  useEffect(() => onShellOpen((path) => navigate(path)), [navigate]);
  // App 壳：登录兑换失败时用页内提示替代原生 alert()
  useEffect(() => onShellAuthError((msg) => showPlanReminder(msg, undefined, { error: true })), []);
  // Android 壳：登录成功后再请求一次系统通知权限
  useEffect(() => {
    if (shell?.platform === "android") shellRequestNotifications();
  }, []);
  // Android 壳：系统返回键 / 侧滑手势先关最顶层弹窗/菜单/抽屉或收起通话全屏，无浮层时再退页/退后台
  useEffect(() => {
    if (shell?.platform !== "android") return;
    window.__ardelvaHandleBack = () => {
      if (dismissTopEscape()) return true;
      const huddle = useHuddleStore.getState();
      if (huddle.activeCall && !huddle.activeCall.minimized) {
        huddle.setMinimized(true);
        return true;
      }
      const sb = useSidebar.getState();
      if (sb.drawer) { sb.setDrawer(false); return true; }
      if (sb.tree) { sb.setTree(false); return true; }
      return false;
    };
    return () => { delete window.__ardelvaHandleBack; };
  }, []);
  // Windows 壳：恢复 F5 / Ctrl+R 刷新快捷键；通话或录音时拦截托盘「退出」「更换服务器」并弹二次确认
  useEffect(() => {
    if (shell?.platform !== "windows") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const isF5 = e.key === "F5" && !e.ctrlKey && !e.altKey && !e.metaKey;
      const isCtrlR = (e.key === "r" || e.key === "R") && e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
      if (isF5 || isCtrlR) {
        e.preventDefault();
        window.location.reload();
      }
    };
    window.addEventListener("keydown", onKey);
    const offAction = onShellAction((action) => {
      const reason = getShellBusyReason();
      const title = action === "quit" ? t("确定退出 Ardelva？") : t("确定更换服务器？");
      const body = reason
        ? t("{reason}，现在操作会中断当前任务。", { reason })
        : (action === "quit" ? t("退出后将断开后台连接与通知。") : t("切换后将离开当前服务器页面。"));
      const confirm = action === "quit" ? t("退出") : t("更换服务器");
      void askShell(title, { body, confirm, danger: true }).then((ok) => {
        if (!ok) return;
        if (action === "quit") void shellQuit();
        else void shellChangeServer();
      });
    });
    return () => {
      window.removeEventListener("keydown", onKey);
      offAction();
    };
  }, [askShell]);
  // 界面语言属于账号：别的设备改了（或这台浏览器第一次登录）时跟上
  const configVersion = useStore((s) => s.configVersion);
  useEffect(() => { API.config().then((r) => adoptLanguage(r.config.settings.language)).catch(() => undefined); }, [configVersion, demoOrg]);
  const mine = useLibraryMemberships(configVersion);
  const first = mine?.single && mine.orgs[0];
  const adminOrg = first && isAdmin(first.role) ? first.id : undefined;
  const primaryOrgId = useMemoOrgId(mine);
  const hasHuddle = useHuddleStore((s) => !!(s.incomingCall || s.activeCall));
  useEffect(() => {
    if (!primaryOrgId) { orgSync.stop(); useHuddleStore.getState().reset(); return; }
    orgSync.connect(primaryOrgId);
    return () => orgSync.stop();
  }, [primaryOrgId]);
  const inTeam = modeOf(location) === "team";
  const teamUnread = useImStore(s => s.totalUnread);
  const callName = useHuddleStore(s => s.activeCall?.channelName ?? null);
  const ringing = useHuddleStore(s => s.activeCall || getNativeHuddleBridge()?.incomingUI ? null : s.incomingCall?.callerName ?? null);
  useEffect(() => { postTeamEmbed({ type: "state", unread: teamUnread, call: callName, ring: ringing }); }, [teamUnread, callName, ringing]);
  useEffect(() => { postTeamEmbed({ type: "ready" }); }, []);
  // App 里（只显示团队这一块）：左上角打开 App 的主菜单；从团队点进笔记等页面时是返回
  const menu = teamEmbed && !inTeam ? (
    <button className="icon-btn" onClick={() => navigate("/team")} aria-label={t("返回")}><ChevronLeft size={18} /></button>
  ) : teamEmbed && !teamEmbed.menu ? null : (
    <button className="icon-btn mobile-only menu-btn" onClick={() => teamEmbed ? postTeamEmbed({ type: "menu" }) : setOpen(true)} aria-label={t("主菜单")}><img src={symbol} alt="" /></button>
  );
  // 打开时往左拖页面关上（直接写 DOM CSS 变量，拖动过程不触发整棵 Shell 重渲染）
  const shellRef = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; moved: boolean } | null>(null);
  const resetDrag = () => {
    start.current = null;
    const el = shellRef.current;
    if (el) { el.classList.remove("dragging"); el.style.removeProperty("--menu-drag"); }
  };
  const down = (e: ReactPointerEvent) => { start.current = { x: e.clientX, moved: false }; (e.target as Element).setPointerCapture(e.pointerId); };
  const move = (e: ReactPointerEvent) => {
    const s = start.current;
    if (!s) return;
    const dx = Math.min(0, e.clientX - s.x);
    if (Math.abs(dx) > 8) s.moved = true;
    if (s.moved && shellRef.current) {
      shellRef.current.classList.add("dragging");
      shellRef.current.style.setProperty("--menu-drag", `${dx}px`);
    }
  };
  const up = (e: ReactPointerEvent) => {
    const s = start.current;
    resetDrag();
    if (!s) return;
    const width = Math.min(window.innerWidth * 0.82, 360);
    if (!s.moved || e.clientX - s.x < -width / 4) setOpen(false);
  };


  // 从 App 打开的设置：只有那一节
  if (embedded() && location === "/settings") return <main className="main embed"><PageBoundary label={t("设置")} resetKey={location}><EmbeddedSettings /></PageBoundary><RunNotices /></main>;

  return (
    <LibraryDirectory mine={mine}>
    <div ref={shellRef} className={`shell ${teamEmbed ? "team-embed" : ""} ${open ? "menu-open" : ""}`}>
      {/* 桌面：左侧栏；手机：只在看知识库文件树时从左边滑出 */}
      {appStart && <Suspense fallback={null}><LightApps start={appStart}/></Suspense>}
      <Sidebar open={tree} demoReader={!!demoOrg} userEmail={userEmail} mine={mine} />
      {tree && <div className="scrim mobile-only" onClick={() => useSidebar.getState().setTree(false)} />}
      <MobileMenu open={open} />
      <main className="main" inert={open || tree}>
        <ConnectionNotice />
        {open && <div className="page-scrim mobile-only" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={resetDrag}
          role="button" aria-label={t("关闭主菜单")} />}
        <Switch>
          <Route path={/^\/team(?:\/|$)/}>{() => {
            const parts = location.split("/").filter(Boolean);
            const orgId = parts[1] ? decodeURIComponent(parts[1]) : undefined;
            const section = parts[2] === "contacts" || parts[2] === "forum" || parts[2] === "admin" ? parts[2] : undefined;
            const topicId = section === "forum" && parts[3] ? parts.slice(3).join("/") : undefined;
            const channelId = parts[2] === "c" && parts[3] ? decodeURIComponent(parts[3]) : undefined;
            return <PageBoundary label={t("团队")} resetKey="team"><TeamPage menu={menu} orgId={orgId} channelId={channelId} topicId={topicId} section={section} /></PageBoundary>;
          }}</Route>
          <Route path="/notes/:id?">{(p) => <PageBoundary label={t("资料")} resetKey={location}><NotesPage id={p.id?.toUpperCase()} menu={menu} /></PageBoundary>}</Route>
          <Route path="/spaces"><PageBoundary label={t("团队空间")} resetKey={location}><TeamSpaces menu={menu} demoReader={!!demoOrg}/></PageBoundary></Route>
          <Route path="/tables/:id?">{(p) => <PageBoundary label={t("表格")} resetKey={location}><TablesPage id={p.id} menu={menu} /></PageBoundary>}</Route>
          <Route path="/templates"><PageBoundary label={t("模板")} resetKey={location}><TemplatesPage menu={menu} /></PageBoundary></Route>
          <Route path="/skills"><PageBoundary label={t("技能")} resetKey={location}><SkillsPage menu={menu} /></PageBoundary></Route>
          <Route path="/chats"><PageBoundary label={t("助理")} resetKey={location}><ConversationsPage mode="list" menu={menu} /></PageBoundary></Route>
          <Route path="/chat"><PageBoundary label={t("助理")} resetKey={location}><ConversationsPage mode="new" menu={menu} /></PageBoundary></Route>
          <Route path="/translate"><PageBoundary label={t("灵感")} resetKey={location}><LegacyTranslateLink /></PageBoundary></Route>
          <Route path="/memory"><PageBoundary label={t("记忆")} resetKey={location}><MemoryPage menu={menu} /></PageBoundary></Route>
          <Route path="/plan"><PageBoundary label={t("计划")} resetKey={location}><PlanPage view="today" menu={menu} /></PageBoundary></Route>
          <Route path="/plan/calendar"><PageBoundary label={t("计划")} resetKey={location}><PlanPage view="calendar" menu={menu} /></PageBoundary></Route>
          <Route path="/plan/todo"><PageBoundary label={t("计划")} resetKey={location}><PlanPage view="todo" menu={menu} /></PageBoundary></Route>
          <Route path="/plan/mail"><PageBoundary label={t("计划")} resetKey={location}><PlanPage view="mail" menu={menu} /></PageBoundary></Route>
          <Route path="/calendar"><Redirect to={`/plan/calendar${window.location.search}`} replace /></Route>
          <Route path="/tasks"><PageBoundary label={t("定时任务")} resetKey={location}><TasksPage menu={menu} /></PageBoundary></Route>
          <Route path="/stats"><PageBoundary label={t("运行统计")} resetKey={location}><StatsPage menu={menu} /></PageBoundary></Route>
          <Route path="/settings"><PageBoundary label={t("设置")} resetKey={location}><SettingsPage access={access} adminOrg={adminOrg} menu={menu} onLogout={onLogout} /></PageBoundary></Route>
          <Route path="/org/:id">{(p) => <PageBoundary label={t("组织")} resetKey={location}><OrgPage key={p.id} id={p.id} menu={menu} /></PageBoundary>}</Route>
          <Route path="/join/:code">{(p) => <PageBoundary label={t("组织")} resetKey={location}><JoinPage key={p.code} code={p.code} menu={menu} /></PageBoundary>}</Route>
          <Route path="/c/:id">{(p) => <PageBoundary label={t("助理")} resetKey={location}><ConversationsPage mode="open" id={p.id.toUpperCase()} menu={menu} /></PageBoundary>}</Route>
          <Route path="/"><PageBoundary label={t("助理")} resetKey={location}><ConversationsPage mode="home" menu={menu} /></PageBoundary></Route>
          {/* 打错或过期的地址：说清楚，不悄悄显示成首页 */}
          <Route><NotFound menu={menu} /></Route>
        </Switch>
        <MobileTabs />
      </main>
      {hasHuddle && <Suspense fallback={null}><HuddleOverlay /></Suspense>}
      {shell?.platform === "windows" && <Suspense fallback={null}><PageFindBar /></Suspense>}
      <RunNotices />
      <ToastHost />
      {shellConfirmNode}
    </div>
    </LibraryDirectory>
  );
}

function useMemoOrgId(mine: ReturnType<typeof useLibraryMemberships>): string | null {
  const last = useRef<string | null>(null);
  // 还没读到、这次没读到（断网）时沿用上次的：不能因此断开团队连接、挂掉正在进行的通话
  if (mine) last.current = pickOrgId(mine);
  return last.current;
}

function pickOrgId(mine: NonNullable<ReturnType<typeof useLibraryMemberships>>): string | null {
  if (!mine.orgs.length) return null;
  const saved = typeof localStorage !== "undefined" ? localStorage.getItem("ardelva.team.org") : null;
  if (saved && mine.orgs.some((o) => o.id === saved)) return saved;
  return mine.orgs[0].id;
}

/// 手机上侧栏收起，看不到底部的连接状态。连不上超过 5 秒就在页面上提示（桌面侧栏里本来就有），
/// 切到后台再回来时短暂的重连不提示。
function ConnectionNotice() {
  const library = useStore((s) => s.connection === "online");
  const team = useImStore((s) => !s.orgId || s.connection === "online");
  const [place] = useLocation();
  const inTeam = modeOf(place) === "team";
  // App 里的团队页不连个人资料库；普通网页在团队页也应反映 OrgSync 断线状态
  const online = inTeam ? (teamEmbed ? team : (library && team)) : library;
  // 地址不一致时永远连不上，顶部已经说明了原因，这里不再重复「正在重试」
  const mismatch = useOriginMismatch();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (online) { setShown(false); return; }
    const timer = window.setTimeout(() => setShown(true), 5000);
    return () => window.clearTimeout(timer);
  }, [online]);
  return shown && !mismatch ? <div className={`conn-notice ${inTeam && !team ? "" : "mobile-only"}`} role="status"><i />{t("连接已断开，正在重试")}</div> : null;
}
