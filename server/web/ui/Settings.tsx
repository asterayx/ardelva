import { useEffect, useState, type ReactNode } from "react";
import { API, type UserConfig } from "../lib/api";
import { prefs, usePrefs, type ReadingFont, type ThemePref } from "../lib/prefs";
import { Markdown } from "../markdown/Markdown";
import { TopBar, errorText } from "./common";

const SAMPLE = "**Ardelva** 会把回复排成适合阅读的样子。欧拉恒等式 $e^{i\\pi}+1=0$ 也能正常显示。\n\n- 中文使用思源宋体或思源黑体\n- 代码使用等宽字体：`const x = 1`";

export function SettingsPage({ menu, onLogout }: { menu: ReactNode; onLogout: () => void }) {
  usePrefs();
  const [config, setConfig] = useState<UserConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { API.config().then((r) => setConfig(r.config)).catch((e) => setError(errorText(e))); }, []);

  const provider = config?.providers.find((p) => p.id === config.selectedProviderID) ?? config?.providers[0];

  return (
    <>
      <TopBar menu={menu} title="" />
      <div className="page">
        <div className="page-inner">
          <h1 className="page-title">设置</h1>
          <p className="page-sub">外观只保存在这台浏览器上。</p>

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

          <div className="section">
            <div className="section-head"><h2>模型与工具</h2></div>
            <div className="list">
              {error && <div className="row error-text">{error}</div>}
              {config && (
                <>
                  <div className="row"><div className="row-main">当前模型</div><div className="muted">{provider ? `${provider.name} · ${provider.model}` : "未配置"}</div></div>
                  <div className="row"><div className="row-main">模型服务</div><div className="muted">{config.providers.length} 个</div></div>
                  <div className="row"><div className="row-main">外部服务</div><div className="muted">{config.services.length} 个</div></div>
                  <div className="row"><div className="row-main">自定义工具 / MCP</div><div className="muted">{config.customTools.length} / {config.mcpServers.length}</div></div>
                  <div className="row"><div className="row-main">时区</div><div className="muted">{config.settings.timeZone ?? "—"}</div></div>
                </>
              )}
            </div>
            <p className="hint">模型服务、密钥、工具和 MCP 由 iPhone 上的 Ardelva 管理并同步到服务端，请在 App 的设置里修改；在这里修改会被手机下次同步覆盖。</p>
          </div>

          <div className="section">
            <div className="section-head"><h2>账号</h2></div>
            <button className="btn danger" onClick={onLogout}>退出登录</button>
            <p className="hint">退出后这台浏览器不再保存访问令牌。</p>
          </div>
        </div>
      </div>
    </>
  );
}
