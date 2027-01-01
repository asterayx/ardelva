import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import type { OrgLogin, OrgLoginSettings, OrgProvider } from "../../src/org/model";
import { api } from "../lib/api";
import { Orgs } from "../lib/orgs";
import { t } from "../lib/i18n";
import { askConfirm, errorText, Modal, toast } from "./common";

const label = (kind:OrgProvider) => kind === "google" ? "Google Workspace" : "Logto";
const callback = (kind:OrgProvider) => "/auth/org/" + kind + "/callback";

export function OrgIdentitySettings({id}:{id:string}) {
  const path = "/o/"+encodeURIComponent(id)+"/identity";
  const [settings, setSettings] = useState<OrgLoginSettings>();
  const [error,setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    api<OrgLoginSettings>("GET",path,undefined,{signal:controller.signal}).then(setSettings)
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  },[path]);
  return <section className="section">
    <h3>{t("加入组织时验证工作账号")}</h3>
    <p className="hint">{t("启用后，新成员加入时须通过其中一种验证。已有成员和个人登录不受影响。")}</p>
    {error && <p className="error-text">{error}</p>}
    {settings && (["google","logto"] as const).map(kind =>
      <ProviderForm key={kind} {...{kind,settings,path,setSettings}}/>)}
  </section>;
}

function ProviderForm({kind,settings,path,setSettings}:{kind:OrgProvider;settings:OrgLoginSettings;path:string;setSettings:(s:OrgLoginSettings)=>void}) {
  const current = settings.providers.find(p => p.kind === kind);
  const [saved,setSaved] = useState(0);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const save = async (values:Record<string,unknown>) => {
    setBusy(true);
    setError("");
    try {
      setSettings(await api("PUT",path,{...values,kind,revision:settings.revision}));
      setSaved(n => n+1);
      toast(t("已保存"));
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };
  return <details key={saved}>
    <summary>{label(kind)} · {current ? current.domain || current.issuer : t("未配置")}</summary>
    <form className="section" onSubmit={e=>{
      e.preventDefault();
      void save(Object.fromEntries(new FormData(e.currentTarget)));
    }}>
      <p className="hint">{t("回调地址")} <code>{location.origin+callback(kind)}</code></p>
      {kind==="google" ? <label>{t("Workspace 主域名")}
        <input className="input" name="domain" required defaultValue={current?.domain} placeholder="example.com"/>
      </label> : settings.issuers.length ? <label>Issuer
        <select className="select" name="issuer" required defaultValue={current?.issuer ?? (settings.issuers.length===1 ? settings.issuers[0] : "")}>
          <option value="" disabled>{t("请选择 Logto 签发地址")}</option>
          {settings.issuers.map(issuer=><option key={issuer}>{issuer}</option>)}
        </select>
      </label> : <p className="hint">{t("请部署管理员设置 Logto 签发地址。")}</p>}
      <label>Client ID<input name="clientId" className="input" required defaultValue={current?.clientId}/></label>
      <label>Client Secret<input name="secret" type="password" autoComplete="new-password" className="input" required/></label>
      {error && <p className="error-text">{error}</p>}
      <button type="submit" className="btn sm primary" disabled={busy || (kind==="logto" && !settings.issuers.length)}>{t("保存")}</button>
      {current && <button type="button" className="btn sm danger" disabled={busy} onClick={async()=>{
        if (await askConfirm(t("移除此验证方式？"),{danger:true})) void save({remove:true});
      }}>{t("移除")}</button>}
    </form>
  </details>;
}

type Invite = {orgId:string;inviteId:string} | {code:string} | {community:true};
type Proof = {state:string;authorizationCode:string};
async function verify(invite: Invite):Promise<Proof | undefined> {
  const {providers} = await api<{providers:Omit<OrgLogin,"clientId">[]}>("POST","/orgs/identity",invite);
  if (!providers.length) return;

  // Modal renders into a portal. Keep the dialog open until we receive the
  // callback, so cancelling never depends on a cross-origin WindowProxy.
  const root = createRoot(document.createElement("div"));
  const controller = new AbortController();
  let popup: Window | null = null;
  let channel: BroadcastChannel | undefined;
  let timeout: number | undefined, monitor: number | undefined;
  let kind = providers[0].kind;
  try {
    return await new Promise<Proof>((resolve,reject)=>{
      const cancel = () => reject(new Error(t("工作账号验证未完成")));
      const start = async () => {
        if (popup) return;
        // Open synchronously from the confirmation click, before any await.
        popup = window.open("about:blank","_blank","popup,width=520,height=720");
        if (!popup) throw new Error(t("请允许弹出登录窗口"));
        popup.opener = null;
        show(true);
        timeout = window.setTimeout(cancel,300000);
        // Google COOP can report a closed window while the user is signing in.
        // Allow time for a callback already posted before a Logto popup closed.
        if (kind === "logto") {
          let closed = false;
          monitor = window.setInterval(()=>{
            if (closed && popup?.closed) cancel();
            closed = !!popup?.closed;
          },500);
        }
        const {state,url} = await api<{state:string;url:string}>("POST","/orgs/identity",{...invite,kind},{signal:controller.signal});
        if (controller.signal.aborted || !state || !url) return cancel();
        channel = new BroadcastChannel("org-auth:"+state);
        channel.onmessage = ({data}) => {
          if (data?.state !== state || data.path !== callback(kind) || !data.authorizationCode) cancel();
          else resolve({state,authorizationCode:data.authorizationCode});
        };
        popup.location.replace(url);
      };
      function show(waiting: boolean) {
        root.render(<Modal title={t("验证工作账号")} onClose={cancel} actions={<>
          <button className="btn ghost" onClick={cancel}>{t("取消")}</button>
          {!waiting && <button className="btn primary" autoFocus onClick={()=>void start().catch(reject)}>{t("确定")}</button>}
        </>}>
          {waiting ? <p role="status">{t("请在弹出的窗口中验证工作账号。若已关闭窗口，可取消后重试。")}</p> :
            <select className="select" aria-label={t("验证工作账号")} defaultValue={kind} onChange={e=>{kind=e.target.value as OrgProvider;}}>
              {providers.map(p=><option key={p.kind} value={p.kind}>{label(p.kind)} · {p.domain || p.issuer}</option>)}
            </select>}
        </Modal>);
      }
      show(false);
    });
  } finally {
    controller.abort();
    window.clearTimeout(timeout);
    window.clearInterval(monitor);
    channel?.close();
    root.unmount();
    try { (popup as Window | null)?.close(); } catch { /* COOP may sever the opener. */ }
  }
}

export const acceptInvite = async (orgId:string,inviteId:string) =>
  Orgs.accept(orgId,inviteId,await verify({orgId,inviteId}));
export const joinCommunity = async () => Orgs.joinCommunity(await verify({community:true}));
export const joinInvite = async (code:string) => Orgs.join(code,await verify({code}));
