// 设置页的「日历」：连接 iCloud、飞书、其他 CalDAV、Google 账户，每个日历显示 / 算忙，助理写日历的权限和工作时间。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Trash2 } from "lucide-react";
import { CalAPI, type CalAccount, type CalCalendar, type CalPrefs, type CalSetup } from "../lib/calendar";
import { useStore } from "../lib/store";
import { takeGoogleResult } from "../lib/google";
import { Toggle, errorText, formatTime, useConfirm } from "./common";

const colorOf = (c?: CalCalendar | null) => c?.color || "#1078C3";

const PRESETS: Record<string, { label: string; hint: ReactNode; url?: string; user: string; pass: string }> = {
  icloud: {
    label: "iCloud",
    hint: <>用 Apple ID 和 <a href="https://account.apple.com/account/manage" target="_blank" rel="noreferrer">App 专用密码</a>（在 Apple 账户的「登录与安全 → App 专用密码」里生成，不是 Apple ID 密码）。</>,
    user: "Apple ID（邮箱）", pass: "App 专用密码",
  },
  feishu: {
    label: "飞书",
    hint: <>在飞书「设置 → 日历 → CalDAV 同步」里生成，把那里给出的服务器地址、用户名和密码填到这里。</>,
    url: "https://caldav.feishu.cn", user: "用户名", pass: "密码",
  },
  other: { label: "其他 CalDAV", hint: <>填 CalDAV 服务器地址（例如 https://dav.example.com/），能自动找到日历。</>, url: "", user: "用户名", pass: "密码" },
};

export function CalendarSection() {
  const [s, setS] = useState<CalSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const version = useStore((x) => x.calendarVersion);
  const confirm = useConfirm();
  const ref = useRef<HTMLDivElement>(null);
  const load = useCallback(() => { CalAPI.setup().then(setS).catch((e) => setError(errorText(e))); }, []);
  useEffect(load, [load, version]);

  // 从日历页点进来（/settings#calendar），或 Google 授权回来：滚到这一节
  useEffect(() => {
    const g = takeGoogleResult("calendar");
    if (g) { if (g.ok) setNotice(g.message); else setError(g.message); }
    if (g || location.hash === "#calendar") jump.current = true;
  }, []);
  const jump = useRef(false);
  useEffect(() => {
    if (s && jump.current) { jump.current = false; requestAnimationFrame(() => ref.current?.scrollIntoView({ block: "start" })); }
  }, [s]);
  const act = async (f: () => Promise<unknown>) => { setError(null); try { await f(); load(); } catch (e) { setError(errorText(e)); } };
  const setPrefs = (p: Partial<CalPrefs>) => { if (s) setS({ ...s, prefs: { ...s.prefs, ...p } }); void act(() => CalAPI.setPrefs(p)); };


  return (
    <div className="section" id="calendar" ref={ref}>
      <div className="section-head"><h2>日历</h2></div>
      <p className="page-sub" style={{ marginTop: 0 }}>连接后在「日历」页统一查看和修改，助理也能查日程、找空档。手机上的「工具 → 日历」直接读手机自带的日历，不用在这里连接。</p>
      <div className="list cal-settings-box">
      {error && <p className="error-text">{error}</p>}
      {notice && <p className="cal-notice" onClick={() => setNotice(null)}>{notice}</p>}
      {!s ? <p className="cal-hint">正在加载…</p> : adding === "google" ? (
        <GoogleConnect
          title="连接 Google 日历"
          body="跳到 Google 登录并授权「查看和编辑日历」。Google Workspace 的账号也可以。"
          also="同时连接这个账号的 Gmail（把客户询价、该回复的邮件等整理成待办，只读）"
          onCancel={() => setAdding(null)}
          start={(also) => CalAPI.googleStart(also)} />
      ) : adding ? (
        <AddAccount preset={adding} onCancel={() => setAdding(null)} onAdded={() => { setAdding(null); load(); }} />
      ) : (
        <div className="cal-settings">
          <h4>账户</h4>
          {s.accounts.length === 0 && <p className="cal-hint">还没有连接日历。</p>}
          {s.accounts.map((a) => (
            <AccountRow key={a.id} a={a} calendars={s.calendars.filter((c) => c.account === a.id)}
              onRemove={async () => { if (await confirm.ask(`断开「${a.name}」？`, { body: "只是不再同步到这里，原日历里的事件不受影响。", confirm: "断开", danger: true })) void act(() => CalAPI.removeAccount(a.id)); }}
              onCalendar={(id, p) => act(() => CalAPI.setCalendar(id, p))} />
          ))}
          <div className="cal-add">
            <button className="btn sm" onClick={() => setAdding("icloud")}>+ iCloud</button>
            <button className="btn sm" onClick={() => setAdding("feishu")}>+ 飞书</button>
            <button className="btn sm" onClick={() => setAdding("google")} disabled={!s.google} title={s.google ? "" : "服务器还没有配置 Google 应用（GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET）"}>+ Google</button>
            <button className="btn sm" onClick={() => setAdding("other")}>+ 其他 CalDAV</button>
          </div>

          {s.accounts.length > 0 && <>
            <h4>助理</h4>
            <div className="cal-pref-row">
              <span>允许助理写日历<small>每次新建、修改、删除都要你确认；只能改它自己建的事件</small></span>
              <Toggle checked={s.prefs.agentWrite} onChange={(v) => setPrefs({ agentWrite: v })} />
            </div>
            <div className="cal-pref-row">
              <span>助理写入的日历</span>
              <select className="select" value={s.prefs.agentCalendar ?? ""} onChange={(e) => setPrefs({ agentCalendar: e.target.value || null })}>
                <option value="">默认（{s.calendars.find((c) => c.id === s.agentCalendar)?.name ?? "主日历"}）</option>
                {s.calendars.filter((c) => c.writable).map((c) => <option key={c.id} value={c.id}>{c.name}（{s.accounts.find((a) => a.id === c.account)?.name}）</option>)}
              </select>
            </div>

            <h4>工作时间</h4>
            <p className="cal-hint">助理找空档时只在工作时间里找，避开午休，会议前后留出间隔。</p>
            <div className="cal-pref-row">
              <span>工作日</span>
              <div className="cal-days-pick">
                {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                  <button key={d} className={s.prefs.workDays.includes(d) ? "on" : ""}
                    onClick={() => setPrefs({ workDays: s.prefs.workDays.includes(d) ? s.prefs.workDays.filter((x) => x !== d) : [...s.prefs.workDays, d].sort() })}>
                    {"一二三四五六日"[d - 1]}
                  </button>
                ))}
              </div>
            </div>
            <div className="cal-pref-row">
              <span>工作时间</span>
              <div className="cal-range">
                <input className="input" type="time" value={s.prefs.workStart} onChange={(e) => e.target.value && setPrefs({ workStart: e.target.value })} />–
                <input className="input" type="time" value={s.prefs.workEnd} onChange={(e) => e.target.value && setPrefs({ workEnd: e.target.value })} />
              </div>
            </div>
            <div className="cal-pref-row">
              <span>午休</span>
              <div className="cal-range">
                <input className="input" type="time" value={s.prefs.lunchStart} onChange={(e) => setPrefs({ lunchStart: e.target.value })} />–
                <input className="input" type="time" value={s.prefs.lunchEnd} onChange={(e) => setPrefs({ lunchEnd: e.target.value })} />
              </div>
            </div>
            <div className="cal-pref-row">
              <span>会议前后留出</span>
              <select className="select" value={s.prefs.buffer} onChange={(e) => setPrefs({ buffer: Number(e.target.value) })}>
                {[0, 5, 10, 15, 30].map((m) => <option key={m} value={m}>{m ? `${m} 分钟` : "不留"}</option>)}
              </select>
            </div>

            {s.logs.length > 0 && <>
              <h4>最近的修改</h4>
              <div className="cal-log">
                {s.logs.map((l) => (
                  <div key={l.id}><span className={l.who === "助理" ? "agent" : ""}>{l.who}</span>{l.action}「{l.title}」{l.detail && <small>{l.detail}</small>}<time>{formatTime(l.ts)}</time></div>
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

function AccountRow({ a, calendars, onRemove, onCalendar }: {
  a: CalAccount; calendars: CalCalendar[]; onRemove: () => void; onCalendar: (id: string, p: { enabled?: boolean; busy?: boolean }) => void;
}) {
  return (
    <div className="cal-account">
      <div className="cal-account-head">
        <div>
          <div className="name">{a.name}</div>
          <div className="sub">{a.username ?? a.emails[0] ?? ""}{a.syncedAt ? ` · ${formatTime(a.syncedAt)} 同步` : ""}</div>
          {a.error && <div className="error-text">{a.error}</div>}
        </div>
        <button className="icon-btn" title="断开" onClick={onRemove}><Trash2 size={15} /></button>
      </div>
      {calendars.map((c) => (
        <div key={c.id} className="cal-cal">
          <i style={{ background: colorOf(c) }} />
          <span className="n">{c.name}{!c.writable && <small>只读</small>}</span>
          <label title="在日历里显示，并同步"><input type="checkbox" checked={c.enabled} onChange={(e) => onCalendar(c.id, { enabled: e.target.checked })} />显示</label>
          <label title="助理找空档时把这个日历里的事件算作忙"><input type="checkbox" checked={c.busy} disabled={!c.enabled} onChange={(e) => onCalendar(c.id, { busy: e.target.checked })} />算忙</label>
        </div>
      ))}
    </div>
  );
}

function AddAccount({ preset, onCancel, onAdded }: { preset: string; onCancel: () => void; onAdded: () => void }) {
  const p = PRESETS[preset];
  const [url, setURL] = useState(p.url ?? "");
  const [username, setUser] = useState("");
  const [password, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setError(null);
    try { await CalAPI.addCalDAV({ preset, url: preset === "icloud" ? undefined : url, username, password }); onAdded(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div>
      <h4>连接{p.label}</h4>
      <p className="cal-hint">{p.hint}</p>
      {preset !== "icloud" && <label className="field"><span>服务器地址</span><input className="input" value={url} onChange={(e) => setURL(e.target.value)} placeholder="https://" /></label>}
      <label className="field"><span>{p.user}</span><input className="input" autoFocus value={username} onChange={(e) => setUser(e.target.value)} autoComplete="off" /></label>
      <label className="field"><span>{p.pass}</span><input className="input" type="password" value={password} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" onKeyDown={(e) => e.key === "Enter" && submit()} /></label>
      <p className="cal-hint">密码加密保存在服务器上，只用来同步和写入你的日历。</p>
      {error && <p className="error-text">{error}</p>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onCancel} disabled={busy}>返回</button>
        <button className="btn primary" onClick={submit} disabled={busy || !username || !password}>{busy ? "正在连接…" : "连接"}</button>
      </div>
    </div>
  );
}

/// 用 Google 账号连接（日历和 Gmail 共用一次授权，可以顺便连另一个）
export function GoogleConnect({ title, body, also, start, onCancel, alt }: {
  title: string; body: string; also: string; start: (also: boolean) => Promise<{ url: string }>; onCancel: () => void; alt?: ReactNode;
}) {
  const [both, setBoth] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true); setError(null);
    try { location.href = (await start(both)).url; } catch (e) { setError(errorText(e)); setBusy(false); }
  };
  return (
    <div>
      <h4>{title}</h4>
      <p className="cal-hint">{body}</p>
      <label className="cal-check"><input type="checkbox" checked={both} onChange={(e) => setBoth(e.target.checked)} /> {also}</label>
      <p className="cal-hint">授权页上请勾选列出的全部权限。授权保存在服务器上（加密），随时可以在这里断开，或在 Google 账号的「第三方应用和服务」里撤销。</p>
      {alt && <p className="cal-hint">{alt}</p>}
      {error && <p className="error-text">{error}</p>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onCancel} disabled={busy}>返回</button>
        <button className="btn primary" onClick={go} disabled={busy}>{busy ? "正在跳转…" : "用 Google 账号连接"}</button>
      </div>
    </div>
  );
}
