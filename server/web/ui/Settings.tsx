import { settingsServiceCategory } from "../../src/protocol";
import { chatPreviewEnabled, chatPreviewKey } from "../lib/voice";
import { DemoTokens } from "./DemoTokens";
import { SharePanel } from "./LinkSharing";
import { BlogPublishPanel } from "./BlogSite";
import { Activity, useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { navigate, useLocationProperty } from "wouter/use-browser-location";
import { Bot, Boxes, CalendarDays, Mail, Network, Palette, Plug, Share2, SwatchBook, UserRound, Wrench, Building2, ChevronRight, Laptop, LogOut, Monitor, Smartphone, X } from "lucide-react";
import { api, API, type Me, type Session } from "../lib/api";
import { useStore } from "../lib/store";
import { ConfigSections } from "./ConfigEditors";
import { CalendarSection } from "./CalendarSettings";
import { MailSection } from "./MailSettings";
import { SkillsSection } from "./SkillsSettings";
import { BrandSection } from "./BrandSettings";
import { OrgSection } from "./Org";
import { OriginStatus } from "./OriginStatus";
import { BuildVersions } from "./BuildVersions";
import { lang, setLocalLanguage, t, type Lang } from "../lib/i18n";
import { prefs, usePrefs, type HomePref, type ReadingFont, type RevealPref, type ThemePref } from "../lib/prefs";
import { Markdown } from "../markdown/Markdown";
import {
  getKeepAlivePref,
  getShellBusyReason,
  setKeepAlivePref,
  shell,
  shellChangeServer,
  shellNotificationStatus,
  shellOpenNotificationSettings,
  shellPushInfo,
} from "../lib/shell";
import { Toggle, TopBar, errorText, formatTime, useConfirm } from "./common";

const SAMPLE = t("**Ardelva** 会把回复排成适合阅读的样子。欧拉恒等式 $e^{i\\pi}+1=0$ 也能正常显示。\n\n- 中文使用思源宋体或思源黑体\n- 代码使用等宽字体：`const x = 1`");

const tabs = [
  ["appearance", t("外观"), Palette], ["account", t("账号"), UserRound],
  ["org", t("组织"), Building2], ["sharing", t("我的分享"), Share2],
  ["calendar", t("日历"), CalendarDays], ["mail", t("邮件"), Mail],
  ["brand", t("品牌"), SwatchBook], ["assistant", t("助理"), Bot],
  ["providers", t("模型服务商"), Boxes], ["services", t("外部服务"), Plug],
  ["tools", t("自定义工具"), Wrench], ["mcp", "MCP", Network],
] as const;

const GROUP_STARTS = new Set<string>(["calendar", "assistant"]);

type SettingsProps = { adminOrg?: string; menu: ReactNode; onLogout: () => void };

export function SettingsPage({ menu, onLogout, adminOrg }: SettingsProps) {
  const rawHash = useLocationProperty(() => location.hash.replace(/^#(settings-)?/, "") ||
    (new URLSearchParams(location.search).has("google") ? "calendar" : "appearance"));
  const hash = rawHash === "shares" ? "sharing" : rawHash;
  const active = tabs.find(([id]) => id === hash)?.[0] ?? "appearance";

  function select(index: number) {
    const [id] = tabs[index];
    if (id !== active) navigate("#" + id);
  }

  function content(id: typeof active) {
    switch (id) {
      case "appearance": return <AppearanceSection />;
      case "account": return active === id ? <AccountSection onLogout={onLogout} /> : null;
      case "org": return <>
        {adminOrg && <div className="list settings-admin">
          <Link className="row row-button" href={`/org/${adminOrg}`}>
            <Building2 size={18} /><span className="row-main">{t("组织管理中心")}</span><ChevronRight size={16} />
          </Link>
        </div>}
        <OrgSection shortcutOrg={adminOrg} />
      </>;
      case "sharing": return <>
        <div className="section">
          <div className="section-head"><h2>{t("我的分享")}</h2></div>
          <SharePanel />
        </div>
        <div className="section">
          <div className="section-head"><h2>{t("个人博客发布")}</h2></div>
          <BlogPublishPanel />
        </div>
      </>;
      case "calendar": return <CalendarSection />;
      case "mail": return <MailSection />;
      case "brand": return <BrandSection />;
      default: return <ConfigSections section={id} />;
    }
  }

  return (
    <>
      <TopBar menu={menu} title="" capsule={t("设置")} />
      <div className="page">
        <div className="page-inner settings-page">
          <h1 className="page-title">{t("设置")}</h1>
          <div className="settings-tabs" role="tablist" aria-label={t("设置")}>
            {tabs.map(([id, label, Icon], index) =>
              <button key={id} role="tab" id={"tab-" + id} aria-controls={"settings-" + id}
                aria-selected={active === id} tabIndex={active === id ? 0 : -1}
                data-group-start={GROUP_STARTS.has(id) ? "1" : undefined}
                onClick={() => select(index)}
                onKeyDown={(e) => {
                  const grid = e.currentTarget.parentElement!;
                  const cols = Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length);
                  const keys: Record<string, number> = {
                    ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index - cols,
                    ArrowDown: index + cols, Home: 0, End: tabs.length - 1,
                  };
                  if (!Object.hasOwn(keys, e.key)) return;
                  e.preventDefault();
                  const next = (keys[e.key] + tabs.length) % tabs.length;
                  (grid.children[next] as HTMLElement).focus();
                  select(next);
                }}>
                <Icon size={17} strokeWidth={1.75} aria-hidden="true" /><span>{label}</span>
              </button>)}
          </div>
          {/* Keep drafts when switching tabs. Only the active panel runs effects such as loading account data. */}
          {tabs.map(([id]) =>
            <div key={id} id={"settings-" + id} role="tabpanel" aria-labelledby={"tab-" + id}
              hidden={active !== id} tabIndex={0}>
              <Activity mode={active === id ? "visible" : "hidden"}>{content(id)}</Activity>
            </div>)}
        </div>
      </div>
    </>
  );
}

function AppearanceSection() {
  usePrefs();
  const [chatPreview, setChatPreview] = useState(chatPreviewEnabled);
  return (
    <div className="section">
      <div className="section-head"><h2>{t("外观")}</h2></div>
      <div className="list">
        <LanguageRow />
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">{t("主题")}</div>
          <div className="segmented">
            {([["system", t("跟随系统")], ["light", t("浅色")], ["dark", t("深色")]] as [ThemePref, string][]).map(([k, l]) =>
              <button key={k} aria-pressed={prefs.theme === k} className={prefs.theme === k ? "on" : ""} onClick={() => prefs.setTheme(k)}>{l}</button>)}
          </div>
        </div>
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">{t("回复正文")}<div className="row-meta">{t("衬线体更适合长文阅读")}</div></div>
          <div className="segmented">
            {([["serif", t("衬线")], ["sans", t("无衬线")]] as [ReadingFont, string][]).map(([k, l]) =>
              <button key={k} aria-pressed={prefs.reading === k} className={prefs.reading === k ? "on" : ""} onClick={() => prefs.setReading(k)}>{l}</button>)}
          </div>
        </div>
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">{t("打开时显示")}<div className="row-meta">{t("打开 Ardelva 时先看到的页面")}</div></div>
          <div className="segmented">
            {([["journal", t("今日手帐")], ["chat", t("上次的对话")]] as [HomePref, string][]).map(([k, l]) =>
              <button key={k} aria-pressed={prefs.home === k} className={prefs.home === k ? "on" : ""} onClick={() => prefs.setHome(k)}>{l}</button>)}
          </div>
        </div>
        <div className="row"><div className="row-main"><Markdown text={SAMPLE} /></div></div>
        <div className="row" style={{ alignItems: "center" }}>
          <label className="cal-check">
            <input type="checkbox" checked={chatPreview} onChange={e => {
              localStorage.setItem(chatPreviewKey, String(e.target.checked));
              setChatPreview(e.target.checked);
            }} />{t("聊天语音输入时显示实时灰字")}
          </label>
        </div>
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">{t("编辑笔记时显示 Markdown 标记")}<div className="row-meta">{t("「只在光标处」只露出光标碰到的那个标记（加粗、链接、标题的 #），文字跳动更少")}</div></div>
          <div className="segmented">
            {([["line", t("光标所在行")], ["element", t("只在光标处")]] as [RevealPref, string][]).map(([k, l]) =>
              <button key={k} aria-pressed={prefs.reveal === k} className={prefs.reveal === k ? "on" : ""} onClick={() => prefs.setReveal(k)}>{l}</button>)}
          </div>
        </div>
      </div>
      <p className="page-sub">{t("主题、字体、启动页、实时灰字和编辑器标记只保存在这台浏览器上；语言以及模型、服务、工具和助理设置属于你的账号，在任何设备上修改都会同步到其他设备。")}</p>
    </div>
  );
}

/// 从 App 打开（/settings?embed=1#mail）：只显示 # 指定的那一节；没指定或不认识就显示全部（没有主菜单）
const SECTIONS: Record<string, () => ReactNode> = {
  org: () => <OrgSection />,
  calendar: () => <CalendarSection />,
  mail: () => <MailSection />,
  providers: () => <ConfigSections section="providers" />,
  services: () => <ConfigSections section="services" />,
  skills: () => <SkillsSection />,
  brand: () => <BrandSection />,
};

export function EmbeddedSettings() {
  usePrefs();
  const [hash, setHash] = useState(location.hash.slice(1));
  useEffect(() => {
    const on = () => setHash(location.hash.slice(1));
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  const category = settingsServiceCategory(hash);
  const one = Object.hasOwn(SECTIONS, hash) ? SECTIONS[hash] : undefined;
  return (
    <div className="page">
      <div className="page-inner">
        {category ? <ConfigSections key={category} section="services" initialCategory={category} /> :
          one ? one() : <><CalendarSection /><MailSection /><SkillsSection /><BrandSection /><ConfigSections /></>}
      </div>
    </div>
  );
}

/// 语言属于账号：保存到账号设置，各设备跟着切换；界面整页重新载入
function LanguageRow() {
  const [busy, setBusy] = useState(false);
  const pick = async (l: Lang) => {
    if (l === lang || busy) return;
    setBusy(true);
    try { await API.configOps([{ op: "settings", patch: { language: l } }]); } catch { /* 没登录时只改这台浏览器 */ }
    setLocalLanguage(l);
    location.reload();
  };
  return (
    <div className="row" style={{ alignItems: "center" }}>
      <div className="row-main">{t("语言")}<div className="row-meta">{t("界面、新建笔记用的模板和助理的回答都用这种语言，在所有设备上生效")}</div></div>
      <div className="segmented">
        {([["zh", "中文"], ["en", "English"]] as [Lang, string][]).map(([k, l]) =>
          <button key={k} aria-pressed={lang === k} className={lang === k ? "on" : ""} disabled={busy} onClick={() => void pick(k)}>{l}</button>)}
      </div>
    </div>
  );
}

function ServerLogin({setup}:{setup:NonNullable<Me["ssoSetup"]>}) {
  const [client,setClient]=useState("");
  const [secret,setSecret]=useState("");
  const [saved,setSaved]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const save=async()=>{
    setBusy(true);setError("");setSaved(false);
    try {
      await api("POST","/config/sso",{client,secret});
      setSecret("");setClient("");setSaved(true);
    } catch(e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };
  return <div className="section">
    <div className="section-head"><h2>{t("服务器单点登录")}</h2>
      <span className="chip">{saved||setup.enabled?t("已启用"):t("未设置")}</span></div>
    <p className="hint">{t("在身份提供方登记下方回调地址。保存后保留令牌登录，请在隐私窗口验证 SSO。")}</p>
    <p className="mono">{setup.issuer}</p><p className="mono">{location.origin}/auth/callback</p>
    <label className="field"><span>Client ID</span>
      <input className="input" autoComplete="off" value={client} onChange={e=>setClient(e.target.value)}/></label>
    <label className="field"><span>Client Secret</span>
      <input className="input" autoComplete="new-password" type="password" value={secret} onChange={e=>setSecret(e.target.value)}/></label>
    {error&&<p className="error-text" role="alert">{error}</p>}
    {saved&&<p role="status">{t("已保存，请验证 SSO 登录。")}</p>}
    <button className="btn primary" disabled={busy||!client.trim()||!secret.trim()} onClick={save}>
      {busy?t("正在保存…"):t("保存并启用 SSO")}</button>
  </div>;
}

function AccountSection({ onLogout }: { onLogout: () => void }) {
  const [me, setMe] = useState<Me | null>(null);
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const configVersion = useStore((s) => s.configVersion);
  const { ask, node } = useConfirm();
  const load = () => {
    API.me().then(setMe).catch((e) => setError(errorText(e)));
    API.sessions().then(setSessions).catch(() => setSessions(null));
  };
  useEffect(load, [configVersion]);

  const devices = sessions?.filter(s => s.expires == null);
  const revoke = async (s: Session) => {
    if (!await ask(t("让「{name}」退出登录？", { name: s.name }), { body: t("这台设备需要重新登录才能继续使用。"), confirm: t("退出登录"), danger: true })) return;
    try { await API.revokeSession(s.id); load(); } catch (e) { setError(errorText(e)); }
  };

  const legacy = me?.sessionId === "legacy";
  return (
    <div className="section">
      <div className="section-head"><h2>{t("账号")}</h2></div>
      <div className="list">
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">
            <div className="row-title">{me?.name || me?.email || (legacy ? t("访问令牌") : "…")}</div>
            <div className="row-meta">{me?.email && me.name && <span>{me.email}</span>}{me && <span className="mono">{me.userId}</span>}<BuildVersions className="account-ver" /></div>
          </div>
          <button className="btn sm" onClick={async () => { try { await onLogout(); } catch (e) { setError(errorText(e)); } }}><LogOut size={14} />{t("退出登录")}</button>
        </div>
      </div>
      {error && <p className="error-text">{error}</p>}
      {me?.demoOrg && !legacy && sessions && <DemoTokens key={me.userId}
        items={sessions.filter(s => s.expires != null)}
        canCreate={sessions.some(s => s.current && (s.platform === "web" || s.platform === "web_mobile"))} reload={load} />}
      {legacy && me?.ssoSetup && <ServerLogin setup={me.ssoSetup}/>}
      <OriginStatus />
      {shell && <ShellClientSection ask={ask} onError={setError} />}
      {devices && devices.length > 0 && <>
        <div className="section-head" style={{ marginTop: 22 }}><h2>{t("已登录的设备")}</h2></div>
        <div className="list">
          {devices.map((s) => (
            <div className="row" key={s.id} style={{ alignItems: "center" }}>
              <span className="muted" style={{ display: "flex" }}>{s.platform === "ios" || s.platform === "android" ? <Smartphone size={17} /> : s.platform === "mac" ? <Laptop size={17} /> : <Monitor size={17} />}</span>
              <div className="row-main">
                <div className="row-title">{s.name}{s.current && <span className="chip accent" style={{ marginLeft: 8 }}>{t("当前设备")}</span>}</div>
                <div className="row-meta">
                  <span>{t("最近活跃 {time}", { time: formatTime(s.lastSeen) })}</span>
                  {s.timeZone && <span>{s.timeZone}</span>}
                  {s.tools.length > 0 && <span>{t("{n} 个设备工具", { n: s.tools.length })}</span>}
                </div>
              </div>
              {!s.current && <button className="icon-btn" title={t("让这台设备退出登录")} aria-label={t("让这台设备退出登录")} onClick={() => revoke(s)}><X size={15} /></button>}
            </div>
          ))}
        </div>
      </>}
      {node}
    </div>
  );
}

function ShellClientSection({
  ask,
  onError,
}: {
  ask: ReturnType<typeof useConfirm>["ask"];
  onError: (msg: string | null) => void;
}) {
  const isAndroid = shell?.platform === "android";
  const [notifGranted, setNotifGranted] = useState<boolean | null>(null);
  const [selfhostPush, setSelfhostPush] = useState(false);
  const [keepAlive, setKeepAlive] = useState(() => getKeepAlivePref());

  useEffect(() => {
    if (!isAndroid) return;
    let alive = true;
    const refresh = () => {
      void shellNotificationStatus().then((r) => { if (alive && r) setNotifGranted(r.granted); });
      void shellPushInfo().then((info) => { if (alive) setSelfhostPush(info?.channel === "selfhost"); });
    };
    refresh();
    window.addEventListener("ardelva-app-active", refresh);
    return () => {
      alive = false;
      window.removeEventListener("ardelva-app-active", refresh);
    };
  }, [isAndroid]);

  const changeServer = async () => {
    const reason = getShellBusyReason();
    if (reason) {
      const ok = await ask(t("确定更换服务器？"), {
        body: t("{reason}，现在操作会中断当前任务。", { reason }),
        confirm: t("更换服务器"),
        danger: true,
      });
      if (!ok) return;
    }
    try {
      await shellChangeServer();
    } catch (e) {
      onError(errorText(e));
    }
  };

  return (
    <>
      <div className="section-head" style={{ marginTop: 22 }}><h2>{t("客户端")}</h2></div>
      <div className="list">
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">
            <div className="row-title">{t("当前服务器")}</div>
            <div className="row-meta"><span className="mono">{location.origin}</span></div>
          </div>
          <button className="btn sm" onClick={() => void changeServer()}>{t("更换服务器")}</button>
        </div>
        {isAndroid && notifGranted !== null && (
          <div className="row" style={{ alignItems: "center" }}>
            <div className="row-main">
              <div className="row-title">{t("系统通知权限")}</div>
              <div className="row-meta">{notifGranted ? t("已开启，可接收任务完成、团队消息与来电提醒") : t("未开启，将无法收到后台消息与来电提醒")}</div>
            </div>
            <button className="btn sm" onClick={() => void shellOpenNotificationSettings().catch((e) => onError(errorText(e)))}>
              {notifGranted ? t("系统设置") : t("前往开启")}
            </button>
          </div>
        )}
        {isAndroid && selfhostPush && (
          <div className="row" style={{ alignItems: "center" }}>
            <div className="row-main">
              <div className="row-title">{t("后台保持团队在线")}</div>
              <div className="row-meta">{t("在无 Google 推送服务的设备上通过常驻通知保持团队消息与来电连接")}</div>
            </div>
            <Toggle
              label={t("后台保持团队在线")}
              checked={keepAlive}
              onChange={(on) => {
                setKeepAlive(on);
                setKeepAlivePref(on);
              }}
            />
          </div>
        )}
      </div>
    </>
  );
}
