import { useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { API, type ApiCall, type ApiServiceStats, type RunLog, type Stats } from "../lib/api";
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
  const [apis, setApis] = useState<ApiServiceStats[] | null>(null);
  const [apiDetail, setApiDetail] = useState<ApiServiceStats | "errors" | null>(null);
  useEffect(() => { API.apiSummary(days).then(setApis).catch(() => setApis([])); }, [days]);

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
          {apis && apis.length > 0 && (
            <div className="section">
              <div className="section-head">
                <h2>外部 API 调用</h2>
                {apis.some((a) => a.errors > 0) && <button className="btn ghost sm" onClick={() => setApiDetail("errors")}>最近出错</button>}
              </div>
              <div className="list" style={{ overflowX: "auto" }}>
                <table className="plain">
                  <thead><tr>
                    <th>服务</th><th className="num">次数</th><th className="num">出错</th><th className="num">平均</th><th className="num">P95</th>
                    <th className="num">首字节</th><th className="num">用量</th>
                  </tr></thead>
                  <tbody>{apis.map((a, i) => (
                    <tr key={i} className="clickable" onClick={() => setApiDetail(a)}>
                      <td>
                        <div>{a.service}</div>
                        <div className="muted" style={{ fontSize: 12 }}>{[kindLabel[a.kind] ?? a.kind, a.model, a.note && a.note !== a.service ? toolTitle(a.note) : null].filter(Boolean).join(" · ")}</div>
                      </td>
                      <td className="num">{num(a.calls)}</td>
                      <td className="num" style={{ color: a.errors ? "var(--danger)" : undefined }}>{a.errors ? `${a.errors}（${Math.round((a.errors / a.calls) * 100)}%）` : "—"}</td>
                      <td className="num">{ms(a.avgMs)}</td><td className="num">{ms(a.p95Ms)}</td><td className="num">{ms(a.avgTtfbMs)}</td>
                      <td className="num">{a.inputTokens || a.outputTokens ? `${num(a.inputTokens)} / ${num(a.outputTokens)} tok` : bytes(a.bytesIn)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <p className="hint">服务端发出的每个请求：模型、向量化、重排、搜索、网页提取、地图、MCP、自定义工具、推送等，以及每次 run_python 的 Cloudflare 沙盒（按冷启动 / 热启动分开统计，首字节是容器准备好的时间，用量是生成文件的大小）。首字节是拿到响应头的时间；手机上直接调用的服务（本机模式、语音识别、朗读）不在这里。保留 30 天。</p>
            </div>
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
      {apiDetail && <ApiCalls of={apiDetail} onClose={() => setApiDetail(null)} />}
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

const kindLabel: Record<string, string> = {
  llm: "模型", embedding: "向量化", rerank: "重排", speech: "语音识别", search: "搜索", extract: "网页提取", maps: "地图",
  mcp: "MCP", custom: "自定义工具", http: "HTTP 请求", push: "推送", auth: "登录", sandbox: "代码沙盒", other: "其他",
};
const bytes = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/// 某个服务（或所有出错的）最近的请求
function ApiCalls({ of, onClose }: { of: ApiServiceStats | "errors"; onClose: () => void }) {
  const [list, setList] = useState<ApiCall[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const q = of === "errors" ? { errors: true, limit: 100 } : { kind: of.kind, service: of.service, limit: 100 };
    API.apiCalls(q).then((l) => setList(of === "errors" ? l : l.filter((c) => c.model === of.model && c.note === of.note)))
      .catch((e) => setError(errorText(e)));
  }, [of]);
  return (
    <Modal title={of === "errors" ? "最近出错的 API 调用" : `${of.service} 的最近请求`} onClose={onClose}
      actions={<button className="btn primary" onClick={onClose}>完成</button>}>
      <div className="modal-scroll">
        {error && <p className="error-text">{error}</p>}
        {list && list.length === 0 && <div className="empty">没有记录</div>}
        <div className="list">
          {list?.map((c, i) => (
            <div className="row" key={i}>
              <div className="row-main">
                <div className="row-title" style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}>
                  <span className={`chip ${c.ok ? "ok" : "danger"}`}>{c.status || "失败"}</span>
                  <span>{formatTime(c.ts)}</span>
                  {of === "errors" && <span className="muted">{c.service}</span>}
                </div>
                <div className="row-meta">
                  <span className="mono">{c.method} {c.host}{c.path}</span>
                </div>
                <div className="row-meta">
                  <span>首字节 {ms(c.ttfbMs)}</span><span>共 {ms(c.durationMs)}</span>
                  <span>↑ {bytes(c.bytesOut)} ↓ {bytes(c.bytesIn)}</span>
                  {c.inputTokens != null && <span>{num(c.inputTokens)} / {num(c.outputTokens ?? 0)} tokens{c.cacheReadTokens ? `（缓存 ${num(c.cacheReadTokens)}）` : ""}</span>}
                  {c.note && <span>{toolTitle(c.note)}</span>}
                </div>
                {c.error && <div className="error-text" style={{ marginTop: 4, fontSize: 12.5 }}>{c.error}</div>}
              </div>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}
