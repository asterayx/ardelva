// 设置页的「邮件」：连接 Gmail（Google 账号授权，或应用专用密码）、QQ、163、企业邮箱等（IMAP），补充说明、每天分析上限、立即检查、最近的处理记录。
// 需要跟踪的邮件会变成「邮件/邮件待办.md」里的待办，每条链到一篇详情笔记（摘要、建议回复、原邮件）。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { navigate } from "wouter/use-browser-location";
import { RefreshCw, Trash2 } from "lucide-react";
import { MailAPI, type MailAccount, type MailSetup } from "../lib/mail";
import { useNotes } from "../lib/notes";
import { useStore } from "../lib/store";
import { Toggle, errorText, formatTime, useConfirm } from "./common";
import { GoogleConnect } from "./CalendarSettings";
import { takeGoogleResult } from "../lib/google";

const HINTS: Record<string, { pass: string; hint: ReactNode }> = {
  gmail: {
    pass: "应用专用密码",
    hint: <>先在 Google 账号里开启两步验证，再到 <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">应用专用密码</a> 生成一个 16 位密码填在这里（不是 Google 账号密码）。Gmail 默认开着 IMAP。</>,
  },
  qq: { pass: "授权码", hint: <>QQ 邮箱网页版：设置 → 账户 → 开启「IMAP/SMTP 服务」，按提示生成授权码。</> },
  "163": { pass: "授权码", hint: <>163 邮箱网页版：设置 → POP3/SMTP/IMAP → 开启 IMAP，按提示生成授权码。</> },
  "126": { pass: "授权码", hint: <>126 邮箱网页版：设置 → POP3/SMTP/IMAP → 开启 IMAP，按提示生成授权码。</> },
  exmail: { pass: "密码或客户端专用密码", hint: <>腾讯企业邮：设置 → 客户端设置 里开启 IMAP；开了微信安全登录的要生成客户端专用密码。</> },
  aliyun: { pass: "密码或三方客户端安全密码", hint: <>阿里企业邮：需要管理员开启 IMAP；开了二次验证的要用「三方客户端安全密码」。</> },
  feishu: { pass: "IMAP 专用密码", hint: <>飞书邮箱：设置 → 第三方客户端 里开启 IMAP 并生成专用密码。</> },
  other: { pass: "密码", hint: <>填邮箱的 IMAP 服务器地址和 SSL 端口（一般是 993）。Outlook / Microsoft 365 已经不支持密码登录 IMAP，暂时连不了。</> },
};

const VERDICT: Record<string, string> = { todo: "建了待办", followup: "补进原来的待办", ignored: "不用跟踪", limit: "超过每天上限，没分析", failed: "分析失败" };

/// 按路径打开笔记（笔记清单还没载入时先载入）
async function openNotePath(path: string) {
  const find = () => Object.values(useNotes.getState().notes).find((n) => n.path === path);
  if (!find()) await useNotes.getState().refresh().catch(() => undefined);
  const n = find();
  if (n) navigate(`/notes/${n.id}`);
}

export function MailSection() {
  const [s, setS] = useState<MailSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [instructions, setInstructions] = useState<string | null>(null);
  const version = useStore((x) => x.mailVersion);
  const confirm = useConfirm();
  const load = useCallback(() => { MailAPI.setup().then(setS).catch((e) => setError(errorText(e))); }, []);
  useEffect(load, [load, version]);
  // Google 授权回来（/settings?google=…#mail）：显示结果，滚到这一节
  const ref = useRef<HTMLDivElement>(null);
  const jump = useRef(false);
  useEffect(() => {
    const g = takeGoogleResult("mail");
    if (g) { if (g.ok) setNotice(g.message.includes("Gmail") ? `${g.message}。正在检查最近 3 天的邮件…` : g.message); else setError(g.message); }
    if (g || location.hash === "#mail") jump.current = true;
  }, []);
  useEffect(() => {
    if (s && jump.current) { jump.current = false; requestAnimationFrame(() => ref.current?.scrollIntoView({ block: "start" })); }
  }, [s]);
  const act = async (f: () => Promise<unknown>) => { setError(null); try { await f(); load(); } catch (e) { setError(errorText(e)); } };

  const check = async () => {
    setChecking(true); setError(null); setNotice(null);
    try {
      const r = await MailAPI.check();
      setNotice(r.processed ? `检查了 ${r.processed} 封新邮件，${r.todos ? `新建 ${r.todos} 条待办` : "没有需要跟踪的"}` : "没有新邮件");
      load();
    } catch (e) { setError(errorText(e)); } finally { setChecking(false); }
  };

  const today = s?.today ?? {};
  const todayText = s && Object.keys(today).length
    ? `今天：${Object.values(today).reduce((a, b) => a + b, 0)} 封新邮件，${(today.todo ?? 0) + (today.followup ?? 0)} 封变成待办，${today.skipped ?? 0} 封群发 / 通知直接跳过`
    : null;

  return (
    <div className="section" id="mail" ref={ref}>
      <div className="section-head"><h2>邮件</h2></div>
      <p className="page-sub" style={{ marginTop: 0 }}>
        每 10 分钟检查一次收件箱（只读，不会改动邮件）。报价要求、项目需求、该回复的外部邮件、账单、安全事件等会变成「{s?.prefs.folder ?? "邮件"}/邮件待办」里的待办，
        每条附摘要、建议回复和原邮件链接。判断用的是你在下面「模型服务商」里设置的模型。
      </p>
      <div className="list cal-settings-box">
        {error && <p className="error-text">{error}</p>}
        {notice && <p className="cal-notice" onClick={() => setNotice(null)}>{notice}</p>}
        {!s ? <p className="cal-hint">正在加载…</p> : adding === "gmail" && s.google ? (
          <GoogleConnect
            title="连接 Gmail"
            body="跳到 Google 登录并授权「查看您的电子邮件」（只读，不能发信、删信）。Google Workspace 的账号也可以，不用开两步验证、不用应用专用密码。"
            also="同时连接这个账号的 Google 日历"
            onCancel={() => setAdding(null)}
            start={(also) => MailAPI.googleStart(also)}
            alt={<>或者 <a href="#" onClick={(e) => { e.preventDefault(); setAdding("gmail-password"); }}>用应用专用密码连接（IMAP）</a></>} />
        ) : adding ? (
          <AddMailAccount preset={adding === "gmail-password" ? "gmail" : adding} presets={s.presets} onCancel={() => setAdding(null)}
            onAdded={() => { setAdding(null); setNotice("已连接，正在检查最近 3 天的邮件…"); load(); }} />
        ) : (
          <div className="cal-settings">
            <h4>账户</h4>
            {s.accounts.length === 0 && <p className="cal-hint">还没有连接邮箱。</p>}
            {s.accounts.map((a) => (
              <MailAccountRow key={a.id} a={a} onRemove={async () => {
                if (await confirm.ask(`断开「${a.name}」？`, { body: "不再检查这个邮箱。已经生成的待办和笔记保留。", confirm: "断开", danger: true })) void act(() => MailAPI.remove(a.id));
              }} />
            ))}
            <div className="cal-add">
              {s.presets.map((p) => <button key={p.id} className="btn sm" onClick={() => setAdding(p.id)}>+ {p.name}</button>)}
              <button className="btn sm" onClick={() => setAdding("other")}>+ 其他 IMAP</button>
            </div>

            {s.accounts.length > 0 && <>
              <h4>检查</h4>
              <div className="cal-pref-row">
                <span>自动检查<small>每 10 分钟</small></span>
                <Toggle checked={s.prefs.enabled} onChange={(v) => void act(() => MailAPI.setPrefs({ enabled: v }))} />
              </div>
              <div className="cal-pref-row">
                <span>紧急邮件推送到手机<small>安全事件和高优先级的邮件，推送到登录了云端模式的 iPhone，点开看详情</small></span>
                <Toggle checked={s.prefs.push} onChange={(v) => void act(() => MailAPI.setPrefs({ push: v }))} />
              </div>
              <div className="cal-pref-row">
                <span>每天最多分析<small>交给模型的邮件数，群发和通知不算</small></span>
                <select className="select" value={s.prefs.dailyLimit} onChange={(e) => void act(() => MailAPI.setPrefs({ dailyLimit: Number(e.target.value) }))}>
                  {[50, 100, 200, 500, 1000].map((n) => <option key={n} value={n}>{n} 封</option>)}
                </select>
              </div>
              <div className="cal-pref-row">
                <span>{todayText ?? "今天还没有新邮件"}</span>
                <button className="btn sm" onClick={() => void check()} disabled={checking}><RefreshCw size={13} className={checking ? "spin" : ""} />{checking ? "正在检查…" : "立即检查"}</button>
              </div>

              <h4>补充说明</h4>
              <p className="cal-hint">告诉模型你是做什么的、哪些邮件重要、哪些不用管，例如「我是做工业软件销售的；招聘和猎头邮件不用管；来自 @bigclient.com 的都算重要」。</p>
              <textarea className="textarea" rows={3} value={instructions ?? s.prefs.instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="（可以不填）" />
              {instructions !== null && instructions !== s.prefs.instructions && (
                <div className="modal-actions" style={{ marginTop: 8 }}>
                  <button className="btn ghost sm" onClick={() => setInstructions(null)}>取消</button>
                  <button className="btn primary sm" onClick={() => void act(async () => { await MailAPI.setPrefs({ instructions }); setInstructions(null); })}>保存</button>
                </div>
              )}

              {s.log.length > 0 && <>
                <h4>最近处理的邮件</h4>
                <div className="cal-log mail-log">
                  {s.log.map((l) => (
                    <div key={l.id} className={l.verdict}>
                      <span className="v">{VERDICT[l.verdict] ?? l.verdict}</span>
                      <span className="t" title={`${l.from}\n${l.reason ?? ""}`}>
                        {l.notePath ? <a href="#" onClick={(e) => { e.preventDefault(); void openNotePath(l.notePath!); }}>{l.subject || "（无主题）"}</a> : (l.subject || "（无主题）")}
                        <small>{l.from.replace(/\s*<.*>$/, "")}{l.reason ? ` · ${l.reason}` : ""}</small>
                      </span>
                      <time>{formatTime(l.at)}</time>
                    </div>
                  ))}
                </div>
              </>}
            </>}
          </div>
        )}
      </div>
      {confirm.node}
    </div>
  );
}

function MailAccountRow({ a, onRemove }: { a: MailAccount; onRemove: () => void }) {
  return (
    <div className="cal-account">
      <div className="cal-account-head">
        <div>
          <div className="name">{a.name}</div>
          <div className="sub">{a.auth === "google" ? "Google 账号授权" : a.host}{a.checkedAt ? ` · ${formatTime(a.checkedAt)} 检查` : " · 等待第一次检查"}</div>
          {a.error && <div className="error-text">{a.error}</div>}
        </div>
        <button className="icon-btn" title="断开" onClick={onRemove}><Trash2 size={15} /></button>
      </div>
    </div>
  );
}

function AddMailAccount({ preset, presets, onCancel, onAdded }: {
  preset: string; presets: MailSetup["presets"]; onCancel: () => void; onAdded: () => void;
}) {
  const p = presets.find((x) => x.id === preset);
  const h = HINTS[preset] ?? HINTS.other;
  const [host, setHost] = useState("");
  const [port, setPort] = useState("993");
  const [username, setUser] = useState("");
  const [password, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setError(null);
    try {
      await MailAPI.add({ preset, host: p ? undefined : host, port: p ? undefined : Number(port), username, password });
      onAdded();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div>
      <h4>连接{p?.name ?? "其他 IMAP 邮箱"}</h4>
      <p className="cal-hint">{h.hint}</p>
      {!p && (
        <div className="cal-times">
          <label className="field"><span>IMAP 服务器</span><input className="input" value={host} onChange={(e) => setHost(e.target.value)} placeholder="imap.example.com" /></label>
          <label className="field"><span>端口（SSL）</span><input className="input" value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" /></label>
        </div>
      )}
      <label className="field"><span>邮箱地址</span><input className="input" autoFocus value={username} onChange={(e) => setUser(e.target.value)} autoComplete="off" placeholder="name@example.com" /></label>
      <label className="field"><span>{h.pass}</span><input className="input" type="password" value={password} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" onKeyDown={(e) => e.key === "Enter" && submit()} /></label>
      <p className="cal-hint">密码加密保存在服务器上，只用来读取收件箱；邮件内容只发给你设置的模型服务商。第一次连接只看最近 3 天的邮件。</p>
      {error && <p className="error-text">{error}</p>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onCancel} disabled={busy}>返回</button>
        <button className="btn primary" onClick={submit} disabled={busy || !username || !password || (!p && !host)}>{busy ? "正在连接…" : "连接"}</button>
      </div>
    </div>
  );
}
