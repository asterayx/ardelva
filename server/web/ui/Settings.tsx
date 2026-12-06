import { useEffect, useState, type ReactNode } from "react";
import { Laptop, LogOut, Monitor, Smartphone, X } from "lucide-react";
import { API, type Me, type Session } from "../lib/api";
import { useStore } from "../lib/store";
import { ConfigSections } from "./ConfigEditors";
import { CalendarSection } from "./CalendarSettings";
import { MailSection } from "./MailSettings";
import { SkillsSection } from "./SkillsSettings";
import { prefs, usePrefs, type ReadingFont, type ThemePref } from "../lib/prefs";
import { Markdown } from "../markdown/Markdown";
import { TopBar, errorText, formatTime, useConfirm } from "./common";

const SAMPLE = "**Ardelva** 会把回复排成适合阅读的样子。欧拉恒等式 $e^{i\\pi}+1=0$ 也能正常显示。\n\n- 中文使用思源宋体或思源黑体\n- 代码使用等宽字体：`const x = 1`";

export function SettingsPage({ menu, onLogout }: { menu: ReactNode; onLogout: () => void }) {
  usePrefs();

  return (
    <>
      <TopBar menu={menu} title="" />
      <div className="page">
        <div className="page-inner">
          <h1 className="page-title">设置</h1>
          <p className="page-sub">外观只保存在这台浏览器上；模型、服务、工具和助理设置属于你的账号，在任何设备上修改都会同步到其他设备。</p>

          <div className="section">
            <div className="section-head"><h2>外观</h2></div>
            <div className="list">
              <div className="row" style={{ alignItems: "center" }}>
                <div className="row-main">主题</div>
                <div className="segmented">
                  {([["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]] as [ThemePref, string][]).map(([k, l]) =>
                    <button key={k} className={prefs.theme === k ? "on" : ""} onClick={() => prefs.setTheme(k)}>{l}</button>)}
                </div>
              </div>
              <div className="row" style={{ alignItems: "center" }}>
                <div className="row-main">回复正文<div className="row-meta">衬线体更适合长文阅读</div></div>
                <div className="segmented">
                  {([["serif", "衬线"], ["sans", "无衬线"]] as [ReadingFont, string][]).map(([k, l]) =>
                    <button key={k} className={prefs.reading === k ? "on" : ""} onClick={() => prefs.setReading(k)}>{l}</button>)}
                </div>
              </div>
              <div className="row"><div className="row-main"><Markdown text={SAMPLE} /></div></div>
            </div>
          </div>

          <AccountSection onLogout={onLogout} />
          <CalendarSection />
          <MailSection />
          <SkillsSection />
          <ConfigSections />
        </div>
      </div>
    </>
  );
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

  const revoke = async (s: Session) => {
    if (!await ask(`让「${s.name}」退出登录？`, { body: "这台设备需要重新登录才能继续使用。", confirm: "退出登录", danger: true })) return;
    try { await API.revokeSession(s.id); load(); } catch (e) { setError(errorText(e)); }
  };

  const legacy = me?.sessionId === "legacy";
  return (
    <div className="section">
      <div className="section-head"><h2>账号</h2></div>
      <div className="list">
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">
            <div className="row-title">{me?.name || me?.email || (legacy ? "访问令牌" : "…")}</div>
            <div className="row-meta">{me?.email && me.name && <span>{me.email}</span>}{me && <span className="mono">{me.userId}</span>}</div>
          </div>
          <button className="btn sm" onClick={onLogout}><LogOut size={14} />退出登录</button>
        </div>
      </div>
      {error && <p className="error-text">{error}</p>}
      {sessions && sessions.length > 0 && <>
        <div className="section-head" style={{ marginTop: 22 }}><h2>已登录的设备</h2></div>
        <div className="list">
          {sessions.map((s) => (
            <div className="row" key={s.id} style={{ alignItems: "center" }}>
              <span className="muted" style={{ display: "flex" }}>{s.platform === "ios" ? <Smartphone size={17} /> : s.platform === "mac" ? <Laptop size={17} /> : <Monitor size={17} />}</span>
              <div className="row-main">
                <div className="row-title">{s.name}{s.current && <span className="chip accent" style={{ marginLeft: 8 }}>当前设备</span>}</div>
                <div className="row-meta">
                  <span>最近活跃 {formatTime(s.lastSeen)}</span>
                  {s.timeZone && <span>{s.timeZone}</span>}
                  {s.tools.length > 0 && <span>{s.tools.length} 个设备工具</span>}
                </div>
              </div>
              {!s.current && <button className="icon-btn" title="让这台设备退出登录" onClick={() => revoke(s)}><X size={15} /></button>}
            </div>
          ))}
        </div>
      </>}
      {node}
    </div>
  );
}
