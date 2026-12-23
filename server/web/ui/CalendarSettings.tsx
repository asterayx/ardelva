import {ZonePicker} from "./ZonePicker";
import {zone} from "../../src/calendar/personal";
import {setAccountZone} from "../lib/clock";
import {NotificationSettings} from "./NotificationSettings";
import {CalendarDevices} from "./CalendarDevices";
// 设置页的「日历」：连接 iCloud、飞书、其他 CalDAV、Google 账户和 ICS 订阅地址（只读，个人账户不用 Google 授权），每个日历显示 / 算忙，助理写日历的权限和工作时间。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Trash2 } from "lucide-react";
import { canCreate } from "../../src/calendar/access";
import { CalAPI, eventTarget, type CalAccount, type CalCalendar, type CalPrefs, type CalSetup } from "../lib/calendar";
import { auth } from "../lib/api";
import { useStore } from "../lib/store";
import { takeGoogleResult } from "../lib/google";
import { Toggle, errorText, formatTime, useConfirm } from "./common";
import { lang, locale, t, tx } from "../lib/i18n";

const colorOf = (c?: CalCalendar | null) => c?.color || "#1078C3";

/// 工作日按钮：一…日 / Mon…Sun（1 = 周一）
const PICK_DAY = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(locale, { weekday: lang === "zh" ? "narrow" : "short" }));

/// 「最近的修改」一行：who、action 是服务器记下的中文（助理 / 我；新建、修改…），显示时按界面语言
const LOG_LINE: Record<string, string> = {
  新建: "{who}新建「{title}」",
  修改: "{who}修改「{title}」",
  修改整个系列: "{who}修改整个系列「{title}」",
  删除: "{who}删除「{title}」",
  删除整个系列: "{who}删除整个系列「{title}」",
  回复邀请: "{who}回复邀请「{title}」",
};
function logLine(who: string, action: string, title: string) {
  const w = <span className={who === "助理" ? "agent" : ""}>{who === "助理" || who === "我" ? t(who) : who}</span>;
  const tpl = LOG_LINE[action];
  return tpl ? tx(tpl, { who: w, title }) : <>{w}{action}「{title}」</>;
}

const PRESETS: Record<string, { label: string; hint: ReactNode; url?: string; user: string; pass: string }> = {
  icloud: {
    label: "iCloud",
    hint: tx("用 Apple ID 和 {link}（在 Apple 账户的「登录与安全 → App 专用密码」里生成，不是 Apple ID 密码）。", { link: <a href="https://account.apple.com/account/manage" target="_blank" rel="noreferrer">{t("App 专用密码")}</a> }),
    user: t("Apple ID（邮箱）"), pass: t("App 专用密码"),
  },
  feishu: {
    label: t("飞书"),
    hint: t("在飞书「设置 → 日历 → CalDAV 同步」里生成，把那里给出的服务器地址、用户名和密码填到这里。"),
    url: "https://caldav.feishu.cn", user: t("用户名"), pass: t("密码"),
  },
  other: { label: t("其他 CalDAV"), hint: t("填 CalDAV 服务器地址（例如 https://dav.example.com/），能自动找到日历。"), url: "", user: t("用户名"), pass: t("密码") },
};

function CalendarZones({setup,save}:{setup:CalSetup;save:(p:Partial<CalPrefs>)=>void}){
  const [main,change]=useState(setup.prefs.homeZone??""),[second,other]=useState(setup.prefs.secondaryZone??""),[error,fail]=useState("");
  return <details><summary>{t("时区")} · {setup.timeZone}</summary>
    <ZonePicker label={t("常驻时区（留空使用账号默认值）")} value={main} change={change}/>
    <ZonePicker label={t("辅助时区")} value={second} change={other}/>
    <button className="btn sm" onClick={()=>{
      try{save({homeZone:main&&zone(main),secondaryZone:second&&zone(second)});fail("")}catch(e){fail(errorText(e))}
    }}>{t("保存")}</button>
    {error&&<p className="error-text">{error}</p>}
  </details>
}
export function CalendarSection() {
  const [s, setS] = useState<CalSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [personalEmail, setPersonalEmail] = useState("");
  const version = useStore((x) => x.calendarVersion);
  const confirm = useConfirm();
  const load = useCallback(() => { CalAPI.setup().then(r=>{setAccountZone(r.timeZone,r.prefs.secondaryZone);setS(r)}).catch((e) => setError(errorText(e))); }, []);
  useEffect(load, [load, version]);

  useEffect(() => {
    const g = takeGoogleResult("calendar");
    if (g) { if (g.ok) setNotice(g.message); else setError(g.message); }
  }, []);
  const act = async (f: () => Promise<unknown>) => { setError(null); try { await f(); load(); } catch (e) { setError(errorText(e)); } };
  const setPrefs = (p: Partial<CalPrefs>) => { if (s) setS({ ...s, prefs: { ...s.prefs, ...p } }); void act(() => CalAPI.setPrefs(p)); };


  return (
    <div className="section" id="calendar" tabIndex={-1}>
      <div className="section-head"><h2>{t("日历")}</h2></div>
      <p className="page-sub" style={{ marginTop: 0 }}>{t("连接后在「日历」页统一查看和修改，助理也能查日程、找空档。手机上的「计划 → 日历」直接读手机自带的日历，不用在这里连接。")}</p>
      <div className="list cal-settings-box">
      {error && <p className="error-text">{error}</p>}
      {notice && <p className="cal-notice" onClick={() => setNotice(null)}>{notice}</p>}
      {!s ? <p className="cal-hint">{t("正在加载…")}</p> : adding === "google" ? (
        <GoogleConnect
          title={t("连接 Google 日历")}
          body={t("跳到 Google 登录并授权「查看和编辑日历」。Google Workspace 的账号也可以。")}
          also={t("同时连接这个账号的 Gmail（把客户询价、该回复的邮件等整理成待办，只读）")}
          onCancel={() => setAdding(null)}
          start={(also, hint) => CalAPI.googleStart(also, hint)}
          onPersonal={(email) => { setPersonalEmail(email); setAdding("ics"); }}
          personalHint={t("个人 Gmail 账户请用「iCal 格式的私密地址」添加只读的 ICS 订阅，不用 Google 授权。点「下一步」填写地址。")} />
      ) : adding === "ics" ? (
        <AddICS email={personalEmail} onCancel={() => { setAdding(null); setPersonalEmail(""); }} onAdded={() => { setAdding(null); setPersonalEmail(""); load(); }} />
      ) : adding ? (
        <AddAccount preset={adding} onCancel={() => setAdding(null)} onAdded={() => { setAdding(null); load(); }} />
      ) : (
        <div className="cal-settings">
          <h4>{t("账户")}</h4>
          {!s.accounts.some(a => a.kind !== "internal") && (auth.demoReader || !s.accounts.length) && <p className="cal-hint">{!s.accounts.length && t("还没有连接日历。")}{auth.demoReader && t("当前使用 Demo 单点登录。通过内部令牌连接的日历和邮箱只在原令牌账号下显示。")}</p>}
          {s.accounts.map((a) => (
            <AccountRow key={a.id} a={a} calendars={s.calendars.filter((c) => c.account === a.id)}
              onRemove={async () => { if (await confirm.ask(t("断开「{name}」？", { name: a.name }), { body: t("只是不再同步到这里，原日历里的日程不受影响。"), confirm: t("断开"), danger: true })) void act(() => CalAPI.removeAccount(a.id)); }}
              onCalendar={(id, p) => act(() => CalAPI.setCalendar(id, p))} />
          ))}
          <div className="cal-add">
            <button className="btn sm" onClick={() => setAdding("icloud")}>+ iCloud</button>
            <button className="btn sm" onClick={() => setAdding("feishu")}>+ {t("飞书")}</button>
            <button className="btn sm" onClick={() => setAdding("google")} disabled={!s.google} title={s.google ? "" : t("服务器还没有配置 Google 应用（GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET）")}>+ Google</button>
            <button className="btn sm" onClick={() => setAdding("other")}>+ {t("其他 CalDAV")}</button>
            <button className="btn sm" onClick={() => setAdding("ics")} title={t("只读订阅，例如 Google 日历的私密地址；个人 Google 账户用这个")}>+ {t("ICS 订阅")}</button>
          </div>

          {!s.google && <p className="hint">{t("服务器还没有配置 Google 应用。如需只读查看个人 Google 日历，可使用 ICS 订阅。")}</p>}
          <CalendarZones setup={s} save={setPrefs}/>
          <NotificationSettings/>
          {!!s.missed?.length&&<details><summary>{t("最近错过的提醒")} · {s.missed.length}</summary>
            {s.missed.map((at,i)=><p key={i}>{formatTime(at)}</p>)}
          </details>}
          {s.accounts.length > 0 && <>
            {!auth.localLibrary&&<div className="cal-pref-row"><span>{t("日程与待办提醒")}<small>{!auth.pushConfigured ? t("服务器未配置推送密钥，配置后才会推送到手机") : s.devices?.length?t("日程提醒由连接的系统日历发出，这里只推送待办提醒"):t("仅为已同步的事项推送到已授权的 Apple 设备")}</small></span>
            <Toggle disabled={!auth.pushConfigured} checked={auth.pushConfigured && !!s.prefs.planAlerts} onChange={planAlerts=>setPrefs({planAlerts})}/></div>}
            {!auth.localLibrary&&!auth.demoReader&&s.accounts.some(a=>a.id==="internal")&&<CalendarDevices devices={s.devices??[]} changed={devices=>setS({...s,devices})}/>}
            <h4>{t("助理")}</h4>
            <div className="cal-pref-row">
              <span>{t("允许助理写日历")}<small>{t("每次新建、修改、删除都要你确认；只能改它自己建的日程")}</small></span>
              <Toggle checked={s.prefs.agentWrite} onChange={(v) => setPrefs({ agentWrite: v })} />
            </div>
            <div className="cal-pref-row">
              <span>{t("助理写入的日历")}</span>
              <select className="select" value={s.prefs.agentCalendar ?? ""} onChange={(e) => setPrefs({ agentCalendar: e.target.value || null })}>
                <option value="">{t("默认（{name}）", { name: s.calendars.find((c) => c.id === s.agentCalendar)?.name ?? t("主日历") })}</option>
                {s.prefs.agentCalendar && !s.agentCalendar && <option disabled value={s.prefs.agentCalendar}>{t("请选择日历")}</option>}
                {s.calendars.filter((c) => c.writable && eventTarget(c) && (!auth.localLibrary || c.id!=="internal")).map((c) => <option key={c.id} value={c.id}>{t("{calendar}（{account}）", { calendar: c.name, account: s.accounts.find((a) => a.id === c.account)?.name ?? "" })}</option>)}
              </select>
            </div>

            <h4>{t("工作时间")}</h4>
            <p className="cal-hint">{t("助理找空档时只在工作时间里找，避开午休，会议前后留出间隔。")}</p>
            <div className="cal-pref-row">
              <span>{t("工作日")}</span>
              <div className="cal-days-pick">
                {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                  <button key={d} className={s.prefs.workDays.includes(d) ? "on" : ""}
                    onClick={() => setPrefs({ workDays: s.prefs.workDays.includes(d) ? s.prefs.workDays.filter((x) => x !== d) : [...s.prefs.workDays, d].sort() })}>
                    {PICK_DAY[d - 1]}
                  </button>
                ))}
              </div>
            </div>
            <div className="cal-pref-row">
              <span>{t("工作时间")}</span>
              <div className="cal-range">
                <input className="input" type="time" value={s.prefs.workStart} onChange={(e) => e.target.value && setPrefs({ workStart: e.target.value })} />–
                <input className="input" type="time" value={s.prefs.workEnd} onChange={(e) => e.target.value && setPrefs({ workEnd: e.target.value })} />
              </div>
            </div>
            <div className="cal-pref-row">
              <span>{t("午休")}</span>
              <div className="cal-range">
                <input className="input" type="time" value={s.prefs.lunchStart} onChange={(e) => setPrefs({ lunchStart: e.target.value })} />–
                <input className="input" type="time" value={s.prefs.lunchEnd} onChange={(e) => setPrefs({ lunchEnd: e.target.value })} />
              </div>
            </div>
            <div className="cal-pref-row">
              <span>{t("会议前后留出")}</span>
              <select className="select" value={s.prefs.buffer} onChange={(e) => setPrefs({ buffer: Number(e.target.value) })}>
                {[0, 5, 10, 15, 30].map((m) => <option key={m} value={m}>{m ? t("{n} 分钟", { n: m }) : t("不留")}</option>)}
              </select>
            </div>

            {s.logs.length > 0 && <>
              <h4>{t("最近的修改")}</h4>
              <div className="cal-log">
                {s.logs.map((l) => (
                  <div key={l.id}>{logLine(l.who, l.action, l.title)}{l.detail && <small>{l.detail}</small>}<time>{formatTime(l.ts)}</time></div>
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
          <div className="sub">{a.kind === "ics" ? [a.emails[0], a.username].filter(Boolean).join(" · ") : a.emails[0] ?? a.username ?? ""}{a.syncedAt ? ` · ${t("{time} 同步", { time: formatTime(a.syncedAt) })}` : ""}</div>
          {a.error && <div className="error-text">{a.error}</div>}
        </div>
        {a.kind!=="internal" && <button className="icon-btn" title={t("断开")} aria-label={t("断开")} onClick={onRemove}><Trash2 size={15} /></button>}
      </div>
      {calendars.map((c) => (
        <div key={c.id} className="cal-cal">
          <i style={{ background: colorOf(c) }} />
          <span className="n">
            <span title={c.name}>{c.name}</span>
            <small>{c.creation === "unknown" ? t("权限未知") : canCreate(c) ? t("可新建") : c.writable ? t("不可新建") : t("只读")}</small>
          </span>
          <label title={t("在日历里显示，并同步")}><input type="checkbox" checked={c.enabled} onChange={(e) => onCalendar(c.id, { enabled: e.target.checked })} />{t("显示")}</label>
          <label title={t("助理找空档时把这个日历里的日程算作忙")}><input type="checkbox" checked={c.busy} disabled={!c.enabled} onChange={(e) => onCalendar(c.id, { busy: e.target.checked })} />{t("算忙")}</label>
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
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // iCloud 的用户名就是邮箱；飞书、其他 CalDAV 的用户名往往不是，另外填一个
  const askEmail = preset !== "icloud";
  const submit = async () => {
    setBusy(true); setError(null);
    try { await CalAPI.addCalDAV({ preset, url: preset === "icloud" ? undefined : url, username, password, email: askEmail ? email.trim() || undefined : undefined }); onAdded(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div>
      <h4>{t("连接{name}", { name: p.label })}</h4>
      <p className="cal-hint">{p.hint}</p>
      {preset !== "icloud" && <label className="field"><span>{t("服务器地址")}</span><input className="input" value={url} onChange={(e) => setURL(e.target.value)} placeholder="https://" /></label>}
      {askEmail && <label className="field"><span>{t("邮箱地址")}</span><input className="input" autoFocus type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="name@example.com" /></label>}
      <label className="field"><span>{p.user}</span><input className="input" autoFocus={!askEmail} value={username} onChange={(e) => setUser(e.target.value)} autoComplete="off" /></label>
      <label className="field"><span>{p.pass}</span><input className="input" type="password" value={password} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" onKeyDown={(e) => e.key === "Enter" && submit()} /></label>
      <p className="cal-hint">{askEmail && t("邮箱地址是你在这个日历里收邀请用的地址，助理靠它分清哪些会是你发起的、哪些在等你回复。") + " "}{t("密码加密保存在服务器上，只用来同步和写入你的日历。")}</p>
      {error && <p className="error-text">{error}</p>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onCancel} disabled={busy}>{t("返回")}</button>
        <button className="btn primary" onClick={submit} disabled={busy || !username || !password}>{busy ? t("正在连接…") : t("连接")}</button>
      </div>
    </div>
  );
}

/// ICS 订阅：只读，地址相当于密码（服务器加密保存，不再显示）
function AddICS({ email: initialEmail, onCancel, onAdded }: { email?: string; onCancel: () => void; onAdded: () => void }) {
  const [url, setURL] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState(initialEmail ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setError(null);
    try { await CalAPI.addCalDAV({ preset: "ics", url, name: name.trim() || undefined, email: email.trim() || undefined, username: "", password: "" }); onAdded(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div>
      <h4>{t("添加 ICS 订阅")}</h4>
      <p className="cal-hint">{t("只读：能在日历里看到、助理能查日程和找空档，但不能新建或修改。Google 日历：网页版「设置 → 选中日历 → 集成日历 → iCal 格式的私密地址」；Outlook：「设置 → 日历 → 共享日历 → 发布日历」的 ICS 链接。")}</p>
      <label className="field"><span>{t("订阅地址")}</span><input className="input" autoFocus value={url} onChange={(e) => setURL(e.target.value)} placeholder="https://… .ics / webcal://…" autoComplete="off" /></label>
      <label className="field"><span>{t("邮箱地址（可不填）")}</span><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="name@gmail.com" /></label>
      <label className="field"><span>{t("名称（可不填）")}</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && url && submit()} /></label>
      <p className="cal-hint">{t("私密地址相当于密码：服务器加密保存，只用来定时读取，之后不再显示。地址泄露了可以在原日历里重置。")}</p>
      {error && <p className="error-text">{error}</p>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onCancel} disabled={busy}>{t("返回")}</button>
        <button className="btn primary" onClick={submit} disabled={busy || !url.trim()}>{busy ? t("正在读取…") : t("添加")}</button>
      </div>
    </div>
  );
}

/// 个人 Google 账户（@gmail.com）：不走 Google 授权（OAuth 客户端是公司内部类型，连不了个人账户），邮件用应用专用密码、日历用 ICS 订阅
export const isPersonalGoogle = (email: string) => /@(gmail|googlemail)\.com$/i.test(email.trim());

/// 用 Google 账号连接（日历和 Gmail 共用一次授权，可以顺便连另一个）。
/// 先填邮箱：带给 Google 登录页（login_hint，直接选中这个账号）；个人 @gmail.com 改走 onPersonal
export function GoogleConnect({ title, body, also, start, onCancel, alt, onPersonal, personalHint }: {
  title: string; body: string; also: string; start: (also: boolean, hint: string) => Promise<{ url: string }>; onCancel: () => void; alt?: ReactNode;
  onPersonal: (email: string) => void; personalHint: string;
}) {
  const [email, setEmail] = useState("");
  const [both, setBoth] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim());
  const personal = valid && isPersonalGoogle(email);
  const go = async () => {
    if (personal) { onPersonal(email.trim()); return; }
    setBusy(true); setError(null);
    try { location.href = (await start(both, email.trim())).url; } catch (e) { setError(errorText(e)); setBusy(false); }
  };
  return (
    <div>
      <h4>{title}</h4>
      <p className="cal-hint">{body}</p>
      <label className="field"><span>{t("邮箱地址")}</span><input className="input" autoFocus type="email" value={email} onChange={(e) => setEmail(e.target.value)}
        placeholder="name@company.com" autoComplete="email" onKeyDown={(e) => e.key === "Enter" && valid && !busy && void go()} /></label>
      {personal ? <p className="cal-hint">{personalHint}</p> : <>
        <label className="cal-check"><input type="checkbox" checked={both} onChange={(e) => setBoth(e.target.checked)} /> {also}</label>
        <p className="cal-hint">{t("授权页上请勾选列出的全部权限。授权保存在服务器上（加密），随时可以在这里断开，或在 Google 账号的「第三方应用和服务」里撤销。")}</p>
        {alt && <p className="cal-hint">{alt}</p>}
      </>}
      {error && <p className="error-text">{error}</p>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onCancel} disabled={busy}>{t("返回")}</button>
        <button className="btn primary" onClick={go} disabled={busy || !valid}>{busy ? t("正在跳转…") : personal ? t("下一步") : t("用 Google 账号连接")}</button>
      </div>
    </div>
  );
}
