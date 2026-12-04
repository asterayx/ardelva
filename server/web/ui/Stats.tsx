import { useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { API, type RunLog, type Stats } from "../lib/api";
import { toolTitle } from "../lib/tools";
import { Modal, TopBar, errorText, formatTime } from "./common";

const num = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(0)}K` : n.toLocaleString("zh-CN"));
const ms = (n: number | null | undefined) => (n == null ? "—" : n >= 1000 ? `${(n / 1000).toFixed(1)} 秒` : `${Math.round(n)} 毫秒`);
const statusLabel: Record<string, [string, string]> = {
  running: ["进行中", "accent"], ok: ["完成", "ok"], error: ["出错", "danger"], cancelled: ["已停止", ""],
  max_steps: ["步数用完", ""], refused: ["被拒绝", "danger"],
};

export function StatsPage({ menu }: { menu: ReactNode }) {
  const [days, setDays] = useState(7);
  const [stats, setStats] = useState<Stats | null>(null);
  const [runs, setRuns] = useState<RunLog[] | null>(null);
  const [detail, setDetail] = useState<RunLog | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { API.stats(days).then(setStats).catch((e) => setError(errorText(e))); }, [days]);
  useEffect(() => { API.runs(50).then(setRuns).catch((e) => setError(errorText(e))); }, []);

  const t = stats?.totals;
  const max = Math.max(1, ...(stats?.days.map((d) => d.runs) ?? [1]));

  return (
    <>
      <TopBar menu={menu} title="" />
      <div className="page">
        <div className="page-inner">
          <div style={{ display: "flex", alignItems: "flex-end", gap: 12 }}>
            <div style={{ flex: 1 }}><h1 className="page-title">运行统计</h1><p className="page-sub">每次任务的步数、用量和耗时。</p></div>
            <div className="segmented" style={{ marginBottom: 22 }}>
              {[7, 30].map((d) => <button key={d} className={days === d ? "on" : ""} onClick={() => setDays(d)}>{d} 天</button>)}
            </div>
          </div>
          {error && <p className="error-text">{error}</p>}
          {t && (
            <>
              <div className="stat-grid">
                <div className="stat"><div className="label">任务</div><div className="value">{t.runs}</div><div className="sub">{t.errors ? `${t.errors} 次出错` : "没有出错"}</div></div>
                <div className="stat"><div className="label">首字延迟</div><div className="value">{ms(t.avgFirstTokenMs)}</div><div className="sub">平均</div></div>
                <div className="stat"><div className="label">任务耗时</div><div className="value">{ms(t.avgDurationMs)}</div><div className="sub">平均</div></div>
                <div className="stat"><div className="label">输入 / 输出</div><div className="value">{num(t.inputTokens)}</div><div className="sub">输出 {num(t.outputTokens)} tokens</div></div>
                <div className="stat"><div className="label">缓存命中</div><div className="value">{(t.cacheHitRate * 100).toFixed(0)}%</div><div className="sub">{num(t.cacheReadTokens)} tokens</div></div>
                <div className="stat"><div className="label">工具调用</div><div className="value">{t.toolCalls}</div><div className="sub">{t.toolErrors ? `${t.toolErrors} 次出错` : "没有出错"}</div></div>
              </div>
              <div className="section">
                <div className="section-head"><h2>每天的任务数</h2></div>
                <div className="list">
                  <div className="bars">
                    {stats!.days.map((d) => (
                      <div className="bar" key={d.date} title={`${d.date}：${d.runs} 次，出错 ${d.errors}`}>
                        <i style={{ height: `${((d.runs - d.errors) / max) * 100}%` }} />
                        {d.errors > 0 && <i className="err" style={{ height: `${(d.errors / max) * 100}%`, marginTop: -4 }} />}
                      </div>
                    ))}
                  </div>
                  <div className="bars-x">{stats!.days.map((d) => <span key={d.date}>{days > 7 ? Number(d.date.slice(8)) : d.date.slice(5).replace("-", "/")}</span>)}</div>
                </div>
              </div>
              {stats!.topTools.length > 0 && (
                <div className="section">
                  <div className="section-head"><h2>常用工具</h2></div>
                  <div className="list">
                    <table className="plain">
                      <thead><tr><th>工具</th><th className="num">次数</th><th className="num">出错</th><th className="num">平均耗时</th></tr></thead>
                      <tbody>{stats!.topTools.map((x) => <tr key={x.name}><td>{toolTitle(x.name)}</td><td className="num">{x.count}</td><td className="num">{x.errors || "—"}</td><td className="num">{ms(x.avgMs)}</td></tr>)}</tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
          <div className="section">
            <div className="section-head"><h2>最近的任务</h2></div>
            <div className="list">
              {runs && runs.length === 0 && <div className="empty">还没有运行记录</div>}
              {runs?.map((r) => {
                const [label, tone] = statusLabel[r.status] ?? [r.status, ""];
                return (
                  <div className="row" key={r.id} style={{ cursor: "pointer" }} onClick={() => API.run(r.id).then(setDetail)}>
                    <div className="row-main">
                      <div className="row-title" style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <span className={`chip ${tone}`}>{label}</span>{formatTime(r.startedAt)}{r.trigger === "scheduled" && <span className="chip">定时</span>}
                      </div>
                      <div className="row-meta">
                        <span>{r.model}</span><span>{r.steps} 步</span><span>首字 {ms(r.firstTokenMs)}</span>
                        <span>共 {ms(r.endedAt ? r.endedAt - r.startedAt : null)}</span><span>{num(r.inputTokens)} / {num(r.outputTokens)} tokens</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
      {detail && <RunDetail r={detail} onClose={() => setDetail(null)} />}
    </>
  );
}

function RunDetail({ r, onClose }: { r: RunLog; onClose: () => void }) {
  return (
    <Modal title="运行详情" onClose={onClose} actions={<>
      <Link href={`/c/${r.convId}`} className="btn ghost" onClick={onClose}>打开对话</Link>
      <button className="btn primary" onClick={onClose}>完成</button>
    </>}>
      <div className="row-meta" style={{ marginBottom: 12 }}>
        <span>{formatTime(r.startedAt)}</span><span>{r.model}</span><span>大模型 {ms(r.llmMs)}</span><span>工具 {ms(r.toolMs)}</span>
      </div>
      {r.error && <p className="error-text">{r.error}</p>}
      <div className="list">
        <table className="plain">
          <thead><tr><th>步</th><th>首字</th><th>耗时</th><th>用量</th><th>工具</th></tr></thead>
          <tbody>
            {r.stepDetails?.map((s) => (
              <tr key={s.index}>
                <td>{s.index}</td><td>{ms(s.firstTokenMs)}</td><td>{ms(s.durationMs)}</td>
                <td>{num(s.inputTokens)} / {num(s.outputTokens)}{s.cacheReadTokens ? <span className="muted">（缓存 {num(s.cacheReadTokens)}）</span> : null}</td>
                <td>{s.tools.map((x, i) => <div key={i} style={{ color: x.isError ? "var(--danger)" : undefined }}>{toolTitle(x.name)}{x.where === "client" ? "（手机）" : ""} · {ms(x.durationMs)}</div>)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}
