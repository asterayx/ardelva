import { useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { API, type ApiCall, type ApiServiceStats, type RunLog, type SandboxStats, type Stats } from "../lib/api";
import { toolTitle } from "../lib/tools";
import { Modal, TopBar, errorText, formatTime } from "./common";
import { t, locale } from "../lib/i18n";

const num = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(0)}K` : n.toLocaleString(locale));
const ms = (n: number | null | undefined) => (n == null ? "—" : n >= 1000 ? t("{n} 秒", { n: (n / 1000).toFixed(1) }) : t("{n} 毫秒", { n: Math.round(n) }));
/// 累计时长：「850 毫秒」「12.3 秒」「4 分 05 秒」「2 小时 03 分」
const dur = (n: number) => {
  if (n < 1000) return t("{n} 毫秒", { n: Math.round(n) });
  if (n < 60_000) return t("{n} 秒", { n: (n / 1000).toFixed(1) });
  const s = Math.round(n / 1000);
  if (s < 3600) return t("{m} 分 {s} 秒", { m: Math.floor(s / 60), s: String(s % 60).padStart(2, "0") });
  return t("{h} 小时 {m} 分", { h: Math.floor(s / 3600), m: String(Math.floor((s % 3600) / 60)).padStart(2, "0") });
};
const statusLabel: Record<string, [string, string]> = {
  running: [t("进行中"), "accent"], ok: [t("完成"), "ok"], error: [t("出错"), "danger"], cancelled: [t("已停止"), ""],
  max_steps: [t("步数用完"), ""], refused: [t("被拒绝"), "danger"],
};

const periodFor = (days: number) => ({ days });

function DailyBars<T extends { date: string }>({ dates, label, children }: {
  dates: T[]; label: (d: T) => string; children: (d: T) => ReactNode;
}) {
  const [selected, select] = useState<number>();
  const active = selected !== undefined && selected < dates.length ? selected : undefined;
  return <>
    <div className="bars">
      {dates.map((d, i) => <button type="button" className="bar" key={d.date}
        aria-label={label(d)} aria-pressed={active === i} tabIndex={i === (active ?? 0) ? 0 : -1}
        onClick={() => select(i)} onKeyDown={e => {
          const next = e.key === "Home" ? 0 : e.key === "End" ? dates.length - 1
            : e.key === "ArrowLeft" ? Math.max(0, i - 1) : e.key === "ArrowRight" ? Math.min(dates.length - 1, i + 1) : undefined;
          if (next === undefined) return;
          e.preventDefault();
          select(next);
          e.currentTarget.parentElement?.querySelectorAll("button")[next].focus();
        }}>{children(d)}</button>)}
    </div>
    <DateAxis dates={dates} />
    {dates.length > 0 && (
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <button type="button" className="btn ghost sm" aria-label={t("前一天")}
          disabled={active === 0}
          onClick={() => select(active === undefined ? dates.length - 1 : Math.max(0, active - 1))}>←</button>
        <div className="day-value" role="status">{active !== undefined ? label(dates[active]) : t("点按柱条或左右按钮查看每日明细")}</div>
        <button type="button" className="btn ghost sm" aria-label={t("后一天")}
          disabled={active !== undefined && active >= dates.length - 1}
          onClick={() => select(active === undefined ? dates.length - 1 : Math.min(dates.length - 1, active + 1))}>→</button>
      </div>
    )}
  </>;
}

function DateAxis({ dates }: { dates: { date: string }[] }) {
  return <div className="bars-x">{dates.map(({ date }, index) =>
    <span key={date}>{(dates.length <= 7 || index % 6 === 0 || index === dates.length - 1)
      && <i>{date.slice(5).replace("-", "/")}</i>}</span>)}</div>;
}

export function StatsPage({ menu }: { menu: ReactNode }) {
  const [period, setPeriod] = useState(() => periodFor(7));
  const { days } = period;
  const [since, setSince] = useState(0);
  const [runs, setRuns] = useState<RunLog[] | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let current = true;
    setError(null);
    API.runs(50).then(data => { if (current) setRuns(data); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [attempt]);
  const [apiDetail, setApiDetail] = useState<ApiServiceStats | "errors" | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [apis, setApis] = useState<ApiServiceStats[] | null>(null);
  const [sandbox, setSandbox] = useState<SandboxStats | null>(null);
  const [failed, setFailed] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setFailed([]);
    setStats(null);
    setApis(null);
    setSandbox(null);
    setApiDetail(null);
    function load<T>(name: string, request: Promise<T>, apply: (value: T) => void) {
      return request.then(value => { if (current) apply(value); })
        .catch(e => { if (current) setFailed(old => [...old, name + " · " + errorText(e)]); });
    }
    void Promise.all([
      load(t("运行统计"), API.stats(days), setStats),
      load(t("外部 API 调用"), API.apiSummary(days), data => { setSince(data.since); setApis(data.items); }),
      load(t("代码沙盒"), API.sandboxStats(days), setSandbox),
    ]).then(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [period, days]);

  // 从现在重新统计：起点存在服务器上，记录本身不删，随时可以恢复成统计全部
  const [resetting, setResetting] = useState(false);
  const resetFrom = (clear: boolean) => {
    setResetting(true);
    API.resetStats(clear).then(() => setPeriod(periodFor(days)))
      .catch(e => setFailed(old => [...old, errorText(e)]))
      .finally(() => setResetting(false));
  };

  const tot = stats?.totals;
  const max = Math.max(1, ...(stats?.days.map((d) => d.runs) ?? [1]));

  return (
    <>
      <TopBar menu={menu} title="" capsule={t("运行统计")} />
      <div className="page">
        <div className="page-inner">
          <div className="stats-heading">
            <div style={{ flex: 1 }}><h1 className="page-title">{t("运行统计")}</h1><p className="page-sub">{t("按本账号的任务统计，包含任务中调用组织模型的步骤。空间助理仅在使用组织模型时计入组织用量。")}</p></div>
            <div className="segmented" role="group" aria-label={t("统计周期")} style={{ marginBottom: 22 }}>
              {[7, 30].map((d) => <button key={d} aria-pressed={days === d} className={days === d ? "on" : ""} onClick={() => setPeriod(periodFor(d))}>{t("{n} 天", { n: d })}</button>)}
            </div>
          </div>
          {stats && (stats.from
            ? <p className="hint" style={{ marginTop: 0 }}>{t("只统计 {time} 之后的记录。", { time: formatTime(stats.from) })}{" "}
                <button className="btn ghost sm" disabled={resetting} onClick={() => resetFrom(true)}>{t("恢复统计全部")}</button>{" "}
                <button className="btn ghost sm" disabled={resetting} onClick={() => resetFrom(false)}>{t("从现在重新统计")}</button></p>
            : <p className="hint" style={{ marginTop: 0 }}><button className="btn ghost sm" disabled={resetting} title={t("之前的记录不删除，随时可以恢复")} onClick={() => resetFrom(false)}>{t("从现在重新统计")}</button></p>)}
          {loading && !tot && <p role="status">{t("正在加载…")}</p>}
          {failed.length > 0 && <div role="alert" className="error-text">{failed.join(" · ")}
            <button className="btn sm" onClick={() => setPeriod(periodFor(days))}>{t("重试")}</button></div>}
          {tot && (
            <>
              <div className="stat-grid">
                <div className="stat"><div className="label">{t("任务")}</div><div className="value">{tot.runs}</div><div className="sub">{tot.errors ? t("{n} 次出错", { n: tot.errors }) : t("没有出错")}</div></div>
                <div className="stat"><div className="label">{t("首字延迟")}</div><div className="value">{ms(tot.avgFirstTokenMs)}</div><div className="sub">{t("平均")}</div></div>
                <div className="stat"><div className="label">{t("任务耗时")}</div><div className="value">{ms(tot.avgDurationMs)}</div><div className="sub">{t("平均")}</div></div>
                <div className="stat"><div className="label">{t("输入 tokens")}</div><div className="value">{num(tot.inputTokens)}</div><div className="sub">{t("输出 {n} tokens", { n: num(tot.outputTokens) })}</div></div>
                <div className="stat"><div className="label">{t("缓存命中")}</div>{tot.cacheReported === false && tot.runs > 0
                  ? <><div className="value">—</div><div className="sub" title={t("缓存命中率只有在服务商的用量里返回缓存命中数时才能统计（vLLM 需要加 --enable-prompt-tokens-details）")}>{t("服务商没有返回")}</div></>
                  : <><div className="value">{(tot.cacheHitRate * 100).toFixed(0)}%</div><div className="sub">{num(tot.cacheReadTokens)} tokens</div></>}</div>
                <div className="stat"><div className="label">{t("工具调用")}</div><div className="value">{tot.toolCalls}</div><div className="sub">{tot.toolErrors ? t("{n} 次出错", { n: tot.toolErrors }) : t("没有出错")}</div></div>
              </div>
              <div className="section">
                <div className="section-head"><h2>{t("每天的任务数")}</h2></div>
                <div className="list">
                  <DailyBars dates={stats!.days} label={d => t("{date}：{runs} 次，出错 {errors}", { date: d.date, runs: d.runs, errors: d.errors })}>{d => <>
                    <i style={{ height: `${((d.runs - d.errors) / max) * 100}%` }} />
                    {d.errors > 0 && <i className="err" style={{ height: `${(d.errors / max) * 100}%`, marginTop: -4 }} />}
                  </>}</DailyBars>
                </div>
              </div>
              {stats!.topTools.length > 0 && (
                <div className="section">
                  <div className="section-head"><h2>{t("常用工具")}</h2></div>
                  <div className="list">
                    <table className="plain">
                      <thead><tr><th>{t("工具")}</th><th className="num">{t("次数")}</th><th className="num">{t("出错")}</th><th className="num">{t("平均耗时")}</th></tr></thead>
                      <tbody>{stats!.topTools.map((x) => <tr key={x.name}><td>{toolTitle(x.name)}</td><td className="num">{x.count}</td><td className="num">{x.errors || "—"}</td><td className="num">{ms(x.avgMs)}</td></tr>)}</tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
          {loading && tot && apis === null && (
            <div className="section">
              <div className="section-head"><h2>{t("外部 API 调用")}</h2></div>
              <p className="hint" role="status">{t("正在加载…")}</p>
            </div>
          )}
          {apis && apis.length > 0 && (
            <div className="section">
              <div className="section-head">
                <h2>{t("外部 API 调用")}</h2>
                {apis.some((a) => a.errors > 0) && <button className="btn ghost sm" onClick={() => setApiDetail("errors")}>{t("最近出错")}</button>}
              </div>
              <div className="list" style={{ overflowX: "auto" }}>
                <table className="plain">
                  <thead><tr>
                    <th>{t("服务")}</th><th className="num">{t("次数")}</th><th className="num">{t("出错")}</th><th className="num">{t("平均")}</th><th className="num">P95</th>
                    <th className="num">{t("首字节")}</th><th className="num">{t("用量")}</th>
                  </tr></thead>
                  <tbody>{apis.map((a, i) => {
                    const serviceName = displayService(a.service);
                    return (
                    <tr key={i} className="clickable" onClick={() => setApiDetail(a)}>
                      <td>
                        <button type="button" className="api-service" aria-haspopup="dialog"
                          aria-label={[serviceName, a.model, a.kind, a.note && !isInternalHost(a.note) ? a.note : null].filter(Boolean).join(" · ")}
                          onClick={e => { e.stopPropagation(); setApiDetail(a); }}>{serviceName}</button>
                        <div className="muted" style={{ fontSize: 12 }}>{[kindLabel[a.kind] ?? a.kind, a.model, a.note && a.note !== a.service && !isInternalHost(a.note) ? toolTitle(a.note) : null].filter(Boolean).join(" · ")}</div>
                      </td>
                      <td className="num">{num(a.calls)}</td>
                      <td className="num" style={{ color: a.errors ? "var(--danger)" : undefined }}>{a.errors ? t("{n}（{pct}%）", { n: a.errors, pct: Math.round((a.errors / a.calls) * 100) }) : "—"}</td>
                      <td className="num">{ms(a.avgMs)}</td><td className="num">{ms(a.p95Ms)}</td><td className="num">{ms(a.avgTtfbMs)}</td>
                      <td className="num">{a.inputTokens || a.outputTokens ? `${num(a.inputTokens)} / ${num(a.outputTokens)} tok` : bytes(a.bytesIn)}</td>
                    </tr>
                    );
                  })}</tbody>
                </table>
              </div>
              <p className="hint">{t("服务端发出的每个请求：模型、向量化、重排、搜索、网页提取、地图、MCP、自定义工具、推送等，以及每次 run_python 的 Cloudflare 沙盒（按冷启动 / 热启动分开统计，首字节是容器准备好的时间，用量是生成文件的大小）。首字节是拿到响应头的时间；云端模式下的语音识别、朗读、翻译也经过服务端，记录在这里；本机模式下手机直接调用的服务、Apple 系统识别和朗读不在这里。保留 30 天。")}</p>
            </div>
          )}
          {loading && tot && sandbox === null && (
            <div className="section">
              <div className="section-head"><h2>{t("代码沙盒")}</h2></div>
              <p className="hint" role="status">{t("正在加载…")}</p>
            </div>
          )}
          {sandbox && sandbox.runs > 0 && <SandboxSection s={sandbox} days={days} />}
          <div className="section">
            <div className="section-head"><h2>{t("最近的任务")}</h2></div>
            <div className="list">
              {error && <p role="alert" className="error-text">{error} <button className="btn sm" onClick={() => retry(n => n+1)}>{t("重试")}</button></p>}
              {!error && !runs && <p role="status">{t("正在加载…")}</p>}
              {runs && runs.length === 0 && <div className="empty">{t("还没有运行记录")}</div>}
              {runs?.map((r) => {
                const [label, tone] = statusLabel[r.status] ?? [r.status, ""];
                return (
                  <button type="button" className="row run-row" aria-haspopup="dialog" key={r.id} onClick={() => setDetail(r.id)}>
                    <span className="row-main">
                      <span className="row-title" style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <span className={`chip ${tone}`}>{label}</span>{formatTime(r.startedAt)}{r.trigger === "scheduled" && <span className="chip">{t("定时")}</span>}{r.trigger === "manual" && <span className="chip">{t("手动")}</span>}
                      </span>
                      <span className="row-meta">
                        <span>{r.model}</span><span>{t("{n} 步", { n: r.steps })}</span><span>{t("首字 {t}", { t: ms(r.firstTokenMs) })}</span>
                        <span>{t("共 {t}", { t: ms(r.endedAt ? r.endedAt - r.startedAt : null) })}</span><span>{num(r.inputTokens)} / {num(r.outputTokens)} tokens</span>
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
      {detail && <RunDetail id={detail} onClose={() => setDetail(null)} />}
      {apiDetail && <ApiCalls since={since} of={apiDetail} onClose={() => setApiDetail(null)} />}
    </>
  );
}

function RunDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const [r, setRun] = useState<RunLog>();
  const [error, setError] = useState<string>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let current = true;
    setError(undefined);
    API.run(id).then(data => { if (current) setRun(data); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [id, attempt]);
  if (!r) return <Modal title={t("运行详情")} onClose={onClose}>
    {error ? <p role="alert" className="error-text">{error} <button className="btn sm" onClick={() => retry(n => n+1)}>{t("重试")}</button></p>
      : <p role="status">{t("正在加载…")}</p>}
  </Modal>;
  return (
    <Modal title={t("运行详情")} onClose={onClose} actions={<>
      <Link href={`/c/${r.convId}`} className="btn ghost" onClick={onClose}>{t("打开对话")}</Link>
      <button className="btn primary" onClick={onClose}>{t("完成")}</button>
    </>}>
      <div className="row-meta" style={{ marginBottom: 12 }}>
        <span>{formatTime(r.startedAt)}</span><span>{r.model}</span><span>{t("大模型 {t}", { t: ms(r.llmMs) })}</span><span>{t("工具 {t}", { t: ms(r.toolMs) })}</span>
      </div>
      {r.error && <p className="error-text">{r.error}</p>}
      {r.client && (
        <div className="row-meta" style={{ marginBottom: 12 }}>
          <span>{t("客户端：点发送到服务器确认 {t}", { t: ms(r.client.ackMs) })}</span>
          <span>{t("点发送到第一个字显示 {t}", { t: ms(r.client.firstTextMs) })}</span>
        </div>
      )}
      {!!r.phases?.length && <Waterfall r={r} />}
      <div className="list">
        <table className="plain">
          <thead><tr><th>{t("步")}</th><th>{t("思考")}</th><th>{t("首字")}</th><th>{t("耗时")}</th><th>{t("用量")}</th><th>{t("工具")}</th></tr></thead>
          <tbody>
            {r.stepDetails?.map((s) => (
              <tr key={s.index}>
                <td>{s.index}</td><td>{s.effort ?? "—"}</td><td>{ms(s.firstTokenMs)}</td><td>{ms(s.durationMs)}</td>
                <td>{num(s.inputTokens)} / {num(s.outputTokens)}{s.cacheReadTokens ? <span className="muted">{t("（缓存 {n}）", { n: num(s.cacheReadTokens) })}</span> : null}</td>
                <td>{s.error && <div style={{ color: "var(--danger)" }}>{s.error}</div>}{s.tools.map((x, i) => <div key={i} style={{ color: x.isError ? "var(--danger)" : undefined }}>{toolTitle(x.name)}{x.where === "client" ? t("（手机）") : ""} · {ms(x.durationMs)}</div>)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

/// 分段耗时的瀑布图：每段一条横条，按开始时间排列；占总时长 30% 以上的标红
function Waterfall({ r }: { r: RunLog }) {
  const [showApi, setShowApi] = useState(false);
  const phases = r.phases ?? [];
  const total = Math.max(r.endedAt ? r.endedAt - r.startedAt : 0, ...phases.map((p) => p.at + p.ms), 1);
  const shown = phases.filter((p) => showApi || !p.api);
  return (
    <div className="waterfall">
      <div className="waterfall-head">
        <span>{t("分段耗时")} · {t("共 {t}", { t: ms(total) })}</span>
        <label className="muted"><input type="checkbox" checked={showApi} onChange={(e) => setShowApi(e.target.checked)} /> {t("显示外部请求")}</label>
      </div>
      {shown.map((p, i) => {
        const slow = !p.api && (p.name === "排队" ? p.ms >= 2000 : p.ms >= total * 0.3);
        return (
          <div key={i} className={`wf-row${p.api ? " api" : ""}${p.error ? " error" : ""}${slow ? " slow" : ""}`}
            title={[phaseLabel(p.name), `${t("开始于 {t}", { t: ms(p.at) })}`, ms(p.ms), p.note].filter(Boolean).join("\n")}>
            <div className="wf-name" style={{ paddingLeft: p.depth * 12 }}>{phaseLabel(p.name)}</div>
            <div className="wf-track">
              <div className="wf-bar" style={{ left: `${(p.at / total) * 100}%`, width: `max(2px, ${(p.ms / total) * 100}%)` }} />
            </div>
            <div className="wf-ms">{ms(p.ms)}</div>
          </div>
        );
      })}
    </div>
  );
}

/// 服务器记的段名是中文，换成当前语言
function phaseLabel(name: string): string {
  let m = name.match(/^第 (\d+) 步：(.+)$/);
  if (m) return t("第 {n} 步：{what}", { n: m[1], what: t(m[2]) });
  m = name.match(/^工具 (.+)$/);
  if (m) return t("工具 {name}", { name: toolTitle(m[1]) });
  m = name.match(/^(模型|向量|重排|MCP) · (.+)$/);
  if (m) return `${t(m[1])} · ${m[2]}`;
  m = name.match(/^MCP (.+)$/);
  if (m) return `MCP ${m[1]}`;
  return t(name);
}

const INTERNAL_HOST_RE = /^(?:internal|localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|\[?::1\]?)(?::\d+)?$/i;
const isInternalHost = (host: string | undefined | null) => !!host && INTERNAL_HOST_RE.test(host.trim());
const displayService = (service: string) => (isInternalHost(service) ? t("内置服务") : service);
const localizeApiError = (err: string): string => {
  const s = err.trim();
  if (/^RequestFailed\b/i.test(s)) return t("请求失败（连接中断或服务不可达）");
  if (/^TimeoutError\b/i.test(s)) return t("请求超时");
  if (/^AbortError\b/i.test(s)) return t("已取消");
  return err;
};

const kindLabel: Record<string, string> = {
  llm: t("模型"), embedding: t("向量化"), rerank: t("重排"), speech: t("语音识别"), search: t("搜索"), extract: t("网页提取"), maps: t("地图"),
  mcp: "MCP", custom: t("自定义工具"), http: t("HTTP 请求"), push: t("推送"), auth: t("登录"), sandbox: t("代码沙盒"), other: t("其他"),
};
const bytes = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/// 某个服务（或所有出错的）最近的请求
function ApiCalls({ of, since, onClose }: { since: number; of: ApiServiceStats | "errors"; onClose: () => void }) {
  const [list, setList] = useState<ApiCall[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    const q = of === "errors" ? { errors: true } : { kind: of.kind, service: of.service, model: of.model, note: of.note };
    API.apiCalls({ ...q, since, limit: 100 }).then(l => { if (current) setList(l); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [of, since]);
  return (
    <Modal title={of === "errors" ? t("最近出错的 API 调用") : t("{service} 的最近请求", { service: displayService(of.service) })} onClose={onClose}
      actions={<button className="btn primary" onClick={onClose}>{t("完成")}</button>}>
      <div className="modal-scroll">
        {error && <p className="error-text">{error}</p>}
        {list && list.length === 0 && <div className="empty">{t("没有记录")}</div>}
        <div className="list">
          {list?.map((c, i) => (
            <div className="row" key={i}>
              <div className="row-main">
                <div className="row-title" style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}>
                  <span className={`chip ${c.ok ? "ok" : "danger"}`}>{c.status || t("失败")}</span>
                  <span>{formatTime(c.ts)}</span>
                  {of === "errors" && <span className="muted">{displayService(c.service)}</span>}
                </div>
                <div className="row-meta">
                  <span className="mono">{c.method} {isInternalHost(c.host) ? `${t("内置服务")} ${c.path}` : `${c.host}${c.path}`}</span>
                </div>
                <div className="row-meta">
                  <span>{t("首字节 {t}", { t: ms(c.ttfbMs) })}</span><span>{t("共 {t}", { t: ms(c.durationMs) })}</span>
                  <span>↑ {bytes(c.bytesOut)} ↓ {bytes(c.bytesIn)}</span>
                  {c.inputTokens != null && <span>{num(c.inputTokens)} / {num(c.outputTokens ?? 0)} tokens{c.cacheReadTokens ? t("（缓存 {n}）", { n: num(c.cacheReadTokens) }) : ""}</span>}
                  {c.note && !isInternalHost(c.note) && <span>{toolTitle(c.note)}</span>}
                </div>
                {c.error && <div className="error-text" style={{ marginTop: 4, fontSize: 12.5 }}>{localizeApiError(c.error)}</div>}
              </div>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}

/// 代码沙盒（run_python）：次数、累计时长、每天、每次
function SandboxSection({ s, days }: { s: SandboxStats; days: number }) {
  const max = Math.max(1, ...s.days.map((d) => d.totalMs));
  return (
    <div className="section">
      <div className="section-head"><h2>{t("代码沙盒")}</h2></div>
      <div className="stat-grid">
        <div className="stat"><div className="label">{t("运行次数")}</div><div className="value">{s.runs}</div><div className="sub">{s.errors ? t("{n} 次出错", { n: s.errors }) : t("没有出错")}</div></div>
        <div className="stat"><div className="label">{t("累计时长")}</div><div className="value">{dur(s.totalMs)}</div><div className="sub">{t("{n} 天内", { n: days })}</div></div>
        <div className="stat"><div className="label">{t("每次时长")}</div><div className="value">{dur(s.avgMs)}</div><div className="sub">{t("平均 · 最长 {t}", { t: dur(s.maxMs) })}</div></div>
        <div className="stat"><div className="label">{t("冷启动")}</div><div className="value">{s.coldStarts}</div><div className="sub">{s.coldStarts ? t("平均等待 {t}", { t: dur(s.avgColdStartMs) }) : "—"}</div></div>
      </div>
      <div className="list" style={{ marginTop: 10 }}>
        <DailyBars dates={s.days} label={d => t("{date}：{runs} 次，累计 {t}", { date: d.date, runs: d.runs, t: dur(d.totalMs) })}>{d => <>
          <i style={{ height: `${(d.totalMs / max) * 100}%` }} />
        </>}</DailyBars>
      </div>
      <div className="list" style={{ marginTop: 10, overflowX: "auto" }}>
        <table className="plain">
          <thead><tr><th>{t("时间")}</th><th>{t("用途")}</th><th className="num">{t("时长")}</th><th className="num">{t("容器准备")}</th><th>{t("启动")}</th><th>{t("结果")}</th></tr></thead>
          <tbody>{s.recent.map((r) => (
            <tr key={r.ts}>
              <td>{formatTime(r.ts)}</td>
              <td>{r.purpose === "attachment" ? t("处理附件") : t("运行代码")}</td>
              <td className="num">{dur(r.durationMs)}</td>
              <td className="num">{dur(r.prepMs)}</td>
              <td>{r.cold == null ? "—" : r.cold ? t("冷") : t("热")}</td>
              <td style={{ color: r.ok ? undefined : "var(--danger)" }} title={r.error ?? undefined}>
                {r.ok ? t("成功") : r.status === 504 ? t("超时") : r.status === 499 ? t("已取消") : r.status === 0 ? t("启动失败") : t("出错")}
              </td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p className="hint">{t("每次时长 = 从准备容器、复制附件、运行 Python 到取回生成文件的总时间；「处理附件」是上传扫描版 PDF、大图片或 HEIC 时在沙盒里渲染页面、识别文字、转换格式。累计时长是这些时间相加。冷启动是容器原本没在运行、需要先启动的那几次。Cloudflare 按容器在线时间计费，容器在最后一次运行后还会空闲保留约 10 分钟，所以计费时长会比这里的累计时长长。")}</p>
    </div>
  );
}
