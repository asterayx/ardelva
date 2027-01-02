import { acceptInvite, joinCommunity, joinInvite, OrgIdentitySettings } from "./OrgIdentity";
import type { Vocabulary } from "../../src/org/vocabulary";
// 组织：设置页里的「组织」一节（我的组织、邀请、新建、用链接加入）、组织管理页（/org/<ID>）、邀请链接页（/join/<code>）。
// 权限由服务端检查；这里只按角色决定显示哪些页签。设计见 docs/architecture/organizations.md
import { KnowledgeManager, KnowledgeUsage } from "./KnowledgeManager";
import { Center, EnterpriseSetup, IndexStatus } from "./Enterprise";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { Building2, ChevronRight, Copy, Download, LogOut, Pencil, Plus, Trash2, Undo2, Users, X } from "lucide-react";
import { APIError, api, apiResponse, auth, saveBlob } from "../lib/api";
import { Orgs, joinURL, type AuditEntry, type OrgGroup, type OrgInfo, type OrgMember, type OrgRole } from "../lib/orgs";
import { canInviteAs, isAdmin, KNOWLEDGE_ID, COMMUNITY_NAME, communityRoles, type CommunityModes, type CommunityRole, MAX_MEMBERS } from "../../src/org/model";
import { serviceCategory, type ServiceCategory } from "../../src/protocol";
import { useStore } from "../lib/store";
import { locale, t } from "../lib/i18n";
import { Modal, Toggle, TopBar, errorText, formatTime, toast, useConfirm, askConfirm } from "./common";
import { OrgConfigSections } from "./ConfigEditors";
import { MemberTree, memberRole as roleLabel } from "./MemberTree";

const num = (n: number) => n.toLocaleString(locale);

function useAct() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (f: () => Promise<unknown>) => {
    setError(null); setBusy(true);
    try { await f(); return true; } catch (e) { setError(errorText(e)); return false; } finally { setBusy(false); }
  };
  return { error, busy, act, setError };
}

// 每次重载或卸载取消前次请求，避免延迟返回的旧组织或旧权限覆盖当前页面。
function useLoad<T>(request: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const active = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setFailure(null);
    request(controller.signal).then(value => {
      if (!controller.signal.aborted) setData(value);
    }).catch(e => {
      if (!controller.signal.aborted) { setData(null); setFailure(e); }
    });
  }, [request]);
  useEffect(() => {
    load();
    return () => active.current?.abort();
  }, [load]);
  const status = failure ? <div role="alert" className="error-text">
    {errorText(failure)} <button className="btn sm" onClick={load}>{t("重试")}</button>
  </div> : data == null ? <p role="status" className="hint">{t("正在载入…")}</p> : null;
  return { data, failure, setData, load, status };
}

// MARK: 设置页的一节

export function OrgSection({ shortcutOrg }: { shortcutOrg?: string }) {
  const [creating, setCreating] = useState<"blank" | "example" | null>(null);
  const [code, setCode] = useState("");
  const [, go] = useLocation();
  const configVersion = useStore((s) => s.configVersion);
  const { error, busy, act, setError } = useAct();
  const { data: mine, load, failure, status } = useLoad(useCallback((signal: AbortSignal) => Orgs.mine(signal), [configVersion]));
  if (failure instanceof APIError && failure.status === 404) return null;
  if (!mine) return <div className="section"><h2>{t("组织")}</h2>{status}</div>;

  const showCommunity = mine.communityAvailable && !auth.demoReader &&
    !mine.orgs.some(o => o.id === KNOWLEDGE_ID) && !mine.invites.some(i => i.orgId === KNOWLEDGE_ID);
  const joinCode = () => {
    // 粘贴整个链接或只粘贴代码都行
    const c = code.trim().replace(/^.*\/join\//, "");
    try { if (c) go(`/join/${encodeURIComponent(decodeURIComponent(c))}`); }
    catch { setError(t("邀请链接格式无效")); }
  };

  return (
    <div className="section">
      <div className="section-head">
        <h2>{t("组织")}</h2>
        {mine.canCreateKnowledge && <button className="btn sm" onClick={() => act(async () => {
          if (await askConfirm(t("创建 Ardelva Community 及成员只读的 Ardelva Knowledge 公共库？"), {confirm:t("创建")})) {
            const {org} = await Orgs.createKnowledge();
            go("/org/" + org.id + "?tab=invites");
          }
        })}><Plus size={14}/>{COMMUNITY_NAME}</button>}
        {mine.canCreate && <button className="btn sm" onClick={() => setCreating("blank")}><Plus size={14} />{t("新建组织")}</button>}
      </div>
      {showCommunity && <div className="org-example">
        <div>
          <strong>{COMMUNITY_NAME}</strong>
          <p className="hint">{t("加入后可只读访问 Ardelva Knowledge 公共库，搜索资料并提问。个人笔记不会自动共享。")}</p>
        </div>
        <button className="btn sm primary" disabled={busy} onClick={() => act(async () => {
          const {org} = await joinCommunity();
          toast(t("已加入组织"));
          go("/spaces?org=" + encodeURIComponent(org.id));
        })}>{t("加入社区")}</button>
      </div>}
      <div className="list">
        {mine.invites.map((inv) => (
          <div className="row" key={inv.inviteId} style={{ alignItems: "center" }}>
            <span className="muted" style={{ display: "flex" }}><Building2 size={17} /></span>
            <div className="row-main">
              <div className="row-title">{inv.orgName}<span className="chip accent" style={{ marginLeft: 8 }}>{t("邀请你加入")}</span></div>
              <div className="row-meta"><span>{roleLabel(inv.role)}</span><span>{t("{time} 前有效", { time: new Date(inv.expires).toLocaleDateString(locale) })}</span></div>
            </div>
            <button className="btn sm ghost" disabled={busy} onClick={() => act(async () => { await Orgs.decline(inv.orgId, inv.inviteId); load(); })}>{t("拒绝")}</button>
            <button className="btn sm primary" disabled={busy} onClick={() => act(async () => { await acceptInvite(inv.orgId, inv.inviteId); load(); })}>{t("接受")}</button>
          </div>
        ))}
        {mine.orgs.map((o) => (
          <Link key={o.id} href={`/org/${o.id}`} className="row row-button" style={{ alignItems: "center", textDecoration: "none", color: "inherit" }}>
            <span className="muted" style={{ display: "flex" }}><Building2 size={17} /></span>
            <div className="row-main"><div className="row-title">{o.name}</div><div className="row-meta"><span>{roleLabel(o.role)}</span>{o.id !== shortcutOrg && isAdmin(o.role) && <span>{t("组织管理中心")}</span>}</div></div>
            <ChevronRight size={16} className="muted" />
          </Link>
        ))}
        {!showCommunity && !mine.orgs.length && !mine.invites.length && <div className="empty">{t("还没有加入组织。加入后才会显示团队空间。")}</div>}
      </div>
      {!showCommunity && !mine.canCreate && !mine.orgs.length && (
        <p className="hint" style={{ marginTop: 8 }}>{t("当前站点未开放自建组织。请通过组织邀请链接加入，或联系管理员开通。")}</p>
      )}
      {auth.demoReader ? (
        <p className="hint" style={{ marginTop: 10 }}>{t("演示组织仅供查看，无法通过邀请链接加入其他组织。")}</p>
      ) : (
        <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
          <input className="input" style={{ flex: 1 }} placeholder={t("粘贴邀请链接加入组织")} value={code} onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") joinCode(); }} />
          <button className="btn" disabled={!code.trim()} onClick={joinCode}>{t("加入")}</button>
        </div>
      )}
      {error && <p className="error-text">{error}</p>}
      {mine.canInitializeKnowledge && <div className="org-example">
        <div><strong>Ardelva Knowledge</strong>
          <p className="hint">{t("建立十一个公共知识目录，成员默认只读。知识包由部署管理员离线安装。")}</p></div>
        <button className="btn sm" disabled={busy} onClick={async () => {
          if (await askConfirm(t("创建 Ardelva Knowledge 并成为所有者？单组织部署将使用唯一的组织名额。"))) {
            await act(async () => { const { org } = await Orgs.knowledge(); load(); go("/org/" + org.id); });
          }
        }}>{t("创建知识组织")}</button>
      </div>}
      {!mine.single && mine.canCreate && mine.spacesEnabled !== false && <div className="org-example">
        <div><strong>{t("体验团队协作")}</strong>
          <p className="hint">{t("用示例成员、会议纪要和表格了解团队空间。")}</p></div>
        <button className="btn sm" onClick={() => setCreating("example")}>{t("创建示例组织")}</button>
      </div>}
      {creating && mine.single && <EnterpriseSetup close={()=>setCreating(null)} done={id=>{setCreating(null);load();go("/org/"+id)}} />}
      {creating && !mine.single && <NameModal title={creating === "example" ? t("创建示例组织") : t("新建组织")}
        label={t("组织名称")} onClose={() => setCreating(null)}
        initial={creating === "example" ? t("海棠项目 · 示例组织") : ""}
        description={creating === "example"
          ? t("你将成为所有者。系统会生成 29 名无法登录的示例成员、6 个部门和 6 个团队空间，内含示例文档、纪要和工时表。不会发送邮件或调用模型。")
          : t("你将成为所有者。创建后可邀请成员、分组、配置组织模型和建立团队空间。个人笔记不会自动共享。")}
        offerIdentity={creating==="blank"}
        onSave={async (name,verify) => { const r = await Orgs.create(name, creating === "example"); go(`/org/${r.org.id}`+(verify?"?tab=invites":"")); }} />}
    </div>
  );
}

function NameModal({ title, label, initial = "", description, offerIdentity, onClose, onSave }: { offerIdentity?: boolean; description?: string; title: string; label: string; initial?: string; onClose: () => void; onSave: (name: string, verify:boolean) => Promise<void> }) {
  const [verify,setVerify]=useState(false);
  const [name, setName] = useState(initial);
  const { error, busy, act } = useAct();
  const save = () => !busy && act(async () => { await onSave(name.trim(),verify); onClose(); });
  return (
    <Modal title={title} onClose={() => { if (!busy) onClose(); }} actions={<>
      {error && <span className="error-text" style={{ marginRight: "auto" }}>{error}</span>}
      <button className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || !name.trim()} onClick={save}>{description ? title : t("保存")}</button>
    </>}>
      {description && <p className="hint">{description}</p>}
      <label className="field"><span>{label}</span>
        <input className="input" autoFocus disabled={busy} maxLength={description ? 80 : undefined} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && name.trim()) void save(); }} />
      </label>
      {offerIdentity && <label><input type="checkbox" checked={verify} onChange={e=>setVerify(e.target.checked)}/> {t("创建后设置工作账号验证")}</label>}
    </Modal>
  );
}

// MARK: 邀请链接页

export function JoinPage({ code, menu }: { code: string; menu: ReactNode }) {
  const { data: info, failure, load } = useLoad(useCallback((signal: AbortSignal) => Orgs.linkInfo(code, signal), [code]));
  const [, go] = useLocation();
  const { error, busy, act } = useAct();
  const permanent = failure instanceof APIError && (failure.status === 403 || failure.status === 404);
  const status = failure ? <div role="alert" className="error-text">
    {errorText(failure)}{!permanent && <> <button className="btn sm" onClick={load}>{t("重试")}</button></>}
  </div> : info == null ? <p role="status" className="hint">{t("正在载入…")}</p> : null;
  return (
    <>
      <TopBar menu={menu} title="" capsule={t("加入组织")} />
      <div className="page"><div className="page-inner">
        <h1 className="page-title">{info ? info.orgName : t("加入组织")}</h1>
        {status}
        {info && (info.member
          ? <p className="page-sub">{t("你已经是这个组织的成员。")}</p>
          : <p className="page-sub">{t("你受邀以「{role}」身份加入这个组织。个人对话、记忆和笔记不会自动共享。", { role: roleLabel(info.role) })}</p>)}
        {info && <div style={{ display: "flex", gap: 8 }}>
          {info.member
            ? <button className="btn primary" onClick={() => go(`/org/${info.orgId}`)}>{t("打开组织")}</button>
            : <button className="btn primary" disabled={busy} onClick={() => act(async () => { const r = await joinInvite(code); go(`/org/${r.org.id}`); })}>{t("加入")}</button>}
          <button className="btn ghost" onClick={() => go("/settings#org")}>{t("取消")}</button>
        </div>}
        {error && <p className="error-text">{error}</p>}
      </div></div>
    </>
  );
}

// MARK: 组织管理页

type Tab = "knowledge" | "vocabulary" | "overview" | "members" | "groups" | "invites" | "config" | "policies" | "usage" | "shares" | "audit" | "chat";

/// extra：团队里打开时多一栏「群聊与助手」
export function OrgPage({ id, menu, extra }: { id: string; menu: ReactNode; extra?: { label: string; node: ReactNode } }) {
  const [setup, openSetup]=useState(false);
  const configVersion = useStore(s => s.configVersion);
  const { data: info, setData: setInfo, load: reload, status } = useLoad(
    useCallback((signal: AbortSignal) => Orgs.info(id, signal), [id, configVersion]));
  const [selection, select] = useState<{ id: string; role: OrgRole; tab: Tab } | null>(null);
  const admin = isAdmin(info?.role);
  const canInvite = info && canInviteAs(info.role, "member", info.policies.invite);
  const tabs: [Tab, string][] = [
    ...(admin && (info?.single || info?.hasKnowledgeIndex) ? [["overview", t("管理中心")]] as [Tab,string][] : []),
    ...(admin && info?.canManageKnowledge ? [["knowledge", t("知识包管理")]] as [Tab,string][] : []),
    ["members", t("成员")],
    ...(admin ? [["groups", t("组")]] as [Tab, string][] : []),
    ...(extra ? [["chat", extra.label]] as [Tab, string][] : []),
    ...(canInvite ? [["invites", t("邀请")]] as [Tab, string][] : []),
    ...(admin ? [["config", t("模型和服务")], ["vocabulary", t("语音词库")], ["policies", t("设置")], ["usage", t("用量")], ...(info.sampleCount ? [] : [["shares", t("链接分享")]]), ["audit", t("审计日志")]] as [Tab, string][] : []),
  ];
  const requested=new URLSearchParams(useSearch()).get("tab");
  const tab = selection?.id === id && selection.role === info?.role && tabs.some(([key]) => key === selection.tab)
    ? selection.tab : tabs.find(([key])=>key===requested)?.[0]??tabs[0][0];

  return (
    <>
      <TopBar menu={menu} title="" capsule={t("组织")} />
      <div className="page"><div className="page-inner">
        <h1 className="page-title org-title">{info?.name ?? "…"}</h1>
        {info?.about&&<p className="hint">{info.about}</p>}
        {info?.setupPending&&<button className="btn" onClick={()=>openSetup(true)}>继续企业初始化</button>}
        {setup&&info?.setupPending&&<EnterpriseSetup info={info} close={()=>openSetup(false)} done={()=>{openSetup(false);reload()}}/>}
        {info && <p className="page-sub">{t("{n} 位成员", { n: info.memberCount + (info.sampleCount ?? 0) })} · {t("你是{role}", { role: roleLabel(info.role) })}{info.isDefault ? ` · ${t("部署的默认组织")}` : ""}</p>}
        {!!info?.sampleCount && <p className="notice">{t("其中 {n} 名为示例成员，仅供演示，无法登录。", { n: info.sampleCount })}</p>}
        {admin && info?.id === id && info.overview && <section className="org-summary" aria-label={t("组织概览")}>
          {([
            ["groups", t("部门与组"), info.overview.groups],
            ["invites", t("待接受邀请"), info.overview.pending],
            ["config", t("已配置模型"), info.overview.models],
            ["usage", t("近 7 天调用"), info.overview.runs],
          ] as [Tab,string,number][]).map(([key,title,value]) => (
            <button key={key} onClick={() => select({id,role:info.role,tab:key})}>
              <span>{title}</span><strong>{num(value)}</strong>
            </button>
          ))}
        </section>}
        {info && info.spacesEnabled !== false && <Link className="btn sm" href={"/spaces?org=" + encodeURIComponent(info.id)}>{t("团队空间")}</Link>}
        {status}
        {info?.id === id && <div key={info.role}>
          <div className="tabs org-tabs" role="group" aria-label={t("组织管理")}>
            {tabs.map(([k, l], idx) => (
              <button
                key={k}
                aria-pressed={tab === k}
                className={tab === k ? "on" : ""}
                onClick={() => { if (admin && k !== tab) reload(); select({ id, role: info.role, tab: k }); }}
                onKeyDown={(e) => {
                  const keys: Record<string, number> = { ArrowLeft: idx - 1, ArrowRight: idx + 1, Home: 0, End: tabs.length - 1 };
                  if (!Object.hasOwn(keys, e.key)) return;
                  e.preventDefault();
                  const next = (keys[e.key] + tabs.length) % tabs.length;
                  const [nextKey] = tabs[next];
                  if (admin && nextKey !== tab) reload();
                  select({ id, role: info.role, tab: nextKey });
                  (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
                }}
              >
                {l}
              </button>
            ))}
          </div>
          {tab === "knowledge" && info.canManageKnowledge && admin && <KnowledgeManager key={id} org={id}/>}
          {tab === "overview" && admin && (info.single ? <Center info={info}/> :
            <div className="ent-center">
              <IndexStatus key={info.id} org={info.id} readOnly/>
              {info.hasKnowledgeUsage && <KnowledgeUsage key={"usage-"+info.id} org={info.id}/>}
            </div>)}
          {tab === "members" && <MembersTab info={info} onChanged={reload} />}
          {tab === "groups" && <GroupsTab info={info} />}
          {tab === "chat" && extra?.node}
          {tab === "invites" && <InvitesTab info={info} />}
          {tab === "vocabulary" && admin && <VocabularyTab key={id} id={id}/>}
          {tab === "config" && <ConfigTab info={info} />}
          {tab === "policies" && <PoliciesTab info={info} onChanged={setInfo} />}
          {tab === "usage" && <UsageTab info={info} />}
          {tab === "shares" && admin && <OrgShares info={info} />}
          {tab === "audit" && <AuditTab info={info} />}
        </div>}
      </div></div>
    </>
  );
}

function MembersTab({ info, onChanged }: { info: OrgInfo; onChanged: () => void }) {
  const [, go] = useLocation();
  const { ask, node } = useConfirm();
  const { error, act } = useAct();
  const admin = isAdmin(info.role);
  const { data, load, status } = useLoad(useCallback((signal: AbortSignal) => Promise.all([
    Orgs.members(info.id, false, signal),
    Orgs.groups(info.id, signal),
    admin ? Orgs.members(info.id, true, signal) : [],
    api<{ userId: string }>("GET", "/me", undefined, { signal }),
  ]), [info.id, admin]));
  if (!data) return status;
  const [members, groups, removed, { userId: me }] = data;
  const remove = async (m: OrgMember) => {
    if (!await ask(t("把「{name}」移出组织？", { name: m.name || m.email || m.userId }), { body: t("对方会马上失去组织的访问权限，也不能再用组织配置的模型和服务。对方的个人数据不受影响。"), confirm: t("移出"), danger: true })) return;
    void act(async () => { await Orgs.remove(info.id, m.userId); load(); onChanged(); });
  };
  const leave = async () => {
    const body = info.id === KNOWLEDGE_ID
      ? t("退出后将无法访问 Ardelva Knowledge 公共库。你可以在「设置 → 组织」中重新加入社区。")
      : t("退出后将无法使用组织配置的模型和服务。如需重新加入，请联系管理员恢复成员资格。");
    if (!await ask(t("退出「{name}」？", { name: info.name }), { body, confirm: t("退出组织"), danger: true })) return;
    if (await act(() => Orgs.leave(info.id))) go("/settings#org");
  };

  return (
    <div className="section">
      {!admin && info.policies.directory && info.policies.directory!=="all"
        ? <Link className="btn sm" href={"/team/"+encodeURIComponent(info.id)+"/contacts"}>{t("名单已隐藏，前往通讯录管理联系申请")}</Link>
        : members && <p className="muted">{info.sampleCount ? t("名册（含示例成员）") : t("成员")} · {members.length} / {MAX_MEMBERS}</p>}
      <MemberTree members={members} groups={groups} me={me}
        access={admin && info.spacesEnabled !== false ? {
          endpoint: "/o/" + encodeURIComponent(info.id) + "/spaces/directory", saved: load,
        } : undefined} controls={m => <>
        {info.role === "owner" && !m.sample && m.userId !== me
          ? <select aria-label={t("成员角色（{name}）", { name: m.name || m.email || m.userId })} className="select" style={{ width: "auto" }} value={m.role} onChange={async (e) => {
              const role = e.target.value as OrgRole;
              const label = e.target.selectedOptions[0].text;
              if (await ask(t("将「{name}」的角色改为「{role}」？", { name: m.name || m.email || m.userId, role: label })))
                void act(async () => { await Orgs.setRole(info.id, m.userId, role); load(); });
            }}>
            {(["owner", "admin", "member"] as OrgRole[]).filter(r => info.id!==KNOWLEDGE_ID || r!=="owner").map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
          </select>
          : <span className={`chip${m.role === "member" ? "" : " accent"}`}>{roleLabel(m.role)}</span>}
        {admin && !m.sample && m.userId !== me && (info.role === "owner" || m.role === "member") &&
          <button className="icon-btn" title={t("移出组织")} aria-label={t("移出组织")} onClick={() => remove(m)}><X size={15} /></button>}
      </>}/>
      {!info.isDefault && <button className="btn sm ghost" style={{ marginTop: 12 }} onClick={leave}><LogOut size={14} />{t("退出组织")}</button>}
      {removed && removed.length > 0 && <>
        <div className="section-head" style={{ marginTop: 22 }}><h2>{t("已移出的成员")}</h2></div>
        <p className="hint">{t("恢复后将以普通成员身份加入，原有角色和分组不会恢复。")}</p>
        <div className="list">
          {removed.map((m) => (
            <div className="row" key={m.userId} style={{ alignItems: "center" }}>
              <div className="row-main"><div className="row-title">{m.name || m.email || m.userId}</div>{m.email && <div className="row-meta"><span>{m.email}</span></div>}</div>
              <button className="btn sm" onClick={() => act(async () => { await Orgs.restore(info.id, m.userId); load(); onChanged(); })}><Undo2 size={14} />{t("恢复")}</button>
            </div>
          ))}
        </div>
      </>}
      {error && <p className="error-text">{error}</p>}
      {node}
    </div>
  );
}

function GroupsTab({ info }: { info: OrgInfo }) {
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<OrgGroup | null>(null);
  const [editing, setEditing] = useState<OrgGroup | null>(null);
  const { ask, node } = useConfirm();
  const { error, act } = useAct();
  const { data, load, status } = useLoad(useCallback((signal: AbortSignal) => Promise.all([
    Orgs.groups(info.id, signal), Orgs.members(info.id, false, signal),
  ]), [info.id]));
  if (!data) return status;
  const [groups, members] = data;
  const nameOf = new Map(members.map(m => [m.userId, m.name || m.email || m.userId]));
  return (
    <div className="section">
      <div className="section-head"><h2>{t("组")}</h2><button className="btn sm" onClick={() => setCreating(true)}><Plus size={14} />{t("新建组")}</button></div>
      <p className="hint" style={{ marginBottom: 10 }}>{t("可以将设计组、销售部等整个组加入空间，统一授予权限。")}</p>
      <div className="list">
        {groups?.length === 0 && <div className="empty">{t("还没有组")}</div>}
        {groups?.map((g) => (
          <div className="row" key={g.id} style={{ alignItems: "center" }}>
            <span className="muted" style={{ display: "flex" }}><Users size={17} /></span>
            <div className="row-main">
              <div className="row-title">{g.name}</div>
              <div className="row-meta"><span>{g.members.length ? g.members.map((u) => nameOf.get(u) ?? u).slice(0, 6).join("、") + (g.members.length > 6 ? ` … (${g.members.length})` : "") : t("没有成员")}</span></div>
            </div>
            <div className="row-actions">
              <button className="icon-btn" title={t("成员")} aria-label={t("成员")} onClick={() => setEditing(g)}><Users size={15} /></button>
              <button className="icon-btn" title={t("改名")} aria-label={t("改名")} onClick={() => setRenaming(g)}><Pencil size={15} /></button>
              <button className="icon-btn" title={t("删除")} aria-label={t("删除")} onClick={async () => {
                if (await ask(t("删除组「{name}」？", { name: g.name }), { confirm: t("删除"), danger: true })) void act(async () => { await Orgs.deleteGroup(info.id, g.id); load(); });
              }}><Trash2 size={15} /></button>
            </div>
          </div>
        ))}
      </div>
      {error && <p className="error-text">{error}</p>}
      {creating && <NameModal title={t("新建组")} label={t("组名")} onClose={() => setCreating(false)} onSave={async (n) => { await Orgs.createGroup(info.id, n); load(); }} />}
      {renaming && <NameModal title={t("改名")} label={t("组名")} initial={renaming.name} onClose={() => setRenaming(null)} onSave={async (n) => { await Orgs.renameGroup(info.id, renaming.id, n); load(); }} />}
      {editing && <GroupMembersModal group={editing} members={members} onClose={() => setEditing(null)}
        onSave={async (ids) => { await Orgs.setGroupMembers(info.id, editing.id, ids); load(); }} />}
      {node}
    </div>
  );
}

function GroupMembersModal({ group, members, onClose, onSave }: { group: OrgGroup; members: OrgMember[]; onClose: () => void; onSave: (ids: string[]) => Promise<void> }) {
  const [sel, setSel] = useState(new Set(group.members));
  const [filter, setFilter] = useState("");
  const { error, busy, act } = useAct();
  const shown = members.filter((m) => !filter || `${m.name ?? ""} ${m.email ?? ""}`.toLowerCase().includes(filter.toLowerCase()));
  return (
    <Modal title={t("「{name}」的成员", { name: group.name })} onClose={onClose} actions={<>
      {error && <span className="error-text" style={{ marginRight: "auto" }}>{error}</span>}
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy} onClick={() => act(async () => { await onSave([...sel]); onClose(); })}>{t("保存")}</button>
    </>}>
      <input className="input" placeholder={t("搜索成员")} value={filter} onChange={(e) => setFilter(e.target.value)} style={{ marginBottom: 8 }} />
      <div className="list modal-scroll">
        {shown.map((m) => (
          <label className="row" key={m.userId} style={{ alignItems: "center", cursor: "pointer" }}>
            <input type="checkbox" checked={sel.has(m.userId)} onChange={(e) => setSel((s) => { const n = new Set(s); if (e.target.checked) n.add(m.userId); else n.delete(m.userId); return n; })} />
            <div className="row-main"><div className="row-title">{m.name || m.email || m.userId}</div>{m.name && m.email && <div className="row-meta"><span>{m.email}</span></div>}</div>
          </label>
        ))}
      </div>
    </Modal>
  );
}

function InvitesTab({ info }: { info: OrgInfo }) {
  const admin = isAdmin(info.role);
  const [emails, setEmails] = useState("");
  const [role, setRole] = useState<OrgRole>("member");
  const [linkOpts, setLinkOpts] = useState({ role: "member" as OrgRole, days: 7, maxUses: 0 });
  const [fresh, setFresh] = useState<string | null>(null);
  const email = useAct();
  const { error, busy, act, setError } = useAct();
  const { data, load, status } = useLoad(useCallback((signal: AbortSignal) => Promise.all([
    Orgs.invites(info.id, signal), admin ? Orgs.links(info.id, signal) : [],
  ]), [info.id, admin]));
  const copy = async (s: string) => {
    try { await navigator.clipboard.writeText(s); toast(t("已复制")); }
    catch { toast(t("复制失败，请手动复制链接")); }
  };
  const [invites, links] = data ?? [null, null];
  return (
    <>
      {info.canConfigureIdentity && <OrgIdentitySettings key={info.id} id={info.id}/>}
      <div className="section">
        <div className="section-head"><h2>{t("按邮箱邀请")}</h2></div>
        <p className="hint" style={{ marginBottom: 8 }}>{t("对方用这个邮箱登录后，在「设置 → 组织」里接受邀请。邮箱要经过登录服务确认。邀请 14 天内有效。")}</p>
        <textarea className="textarea" rows={3} placeholder={t("每行一个邮箱，也可以用逗号分隔")} value={emails} disabled={email.busy} onChange={(e) => { email.setError(null); setEmails(e.target.value); }} />
        <div style={{ display: "flex", gap: 8, marginTop: 8, alignItems: "center" }}>
          {canInviteAs(info.role, "admin", info.policies.invite) && <select aria-label={t("邀请角色")} className="select" style={{ width: "auto" }} value={role} onChange={(e) => setRole(e.target.value as OrgRole)}>
            <option value="member">{roleLabel("member")}</option>
            <option value="admin">{roleLabel("admin")}</option>
          </select>}
          <button className="btn primary" disabled={email.busy || !emails.trim()} onClick={() => email.act(async () => {
            const list = emails.split(/[\s,，;；]+/).filter(Boolean);
            const r = await Orgs.invite(info.id, list, role);
            setEmails("");
            toast(r.skipped.length ? t("已邀请 {n} 人；{m} 个已经是成员", { n: r.invited.length, m: r.skipped.length }) : t("已邀请 {n} 人", { n: r.invited.length }));
            load();
          })}>{t("邀请")}</button>
        </div>
        {email.error && <p role="alert" className="error-text">{email.error}</p>}
        {status}
        {invites?.length === 0 && <p className="hint">{t("暂无待处理的邀请")}</p>}
        {invites && invites.length > 0 && <div className="list" style={{ marginTop: 14 }}>
          {invites.map((i) => (
            <div className="row" key={i.id} style={{ alignItems: "center" }}>
              <div className="row-main"><div className="row-title">{i.email}</div>
                <div className="row-meta"><span>{roleLabel(i.role)}</span><span>{t("{time} 前有效", { time: new Date(i.expires).toLocaleDateString(locale) })}</span></div></div>
              {canInviteAs(info.role, i.role, info.policies.invite) && <button className="icon-btn" title={t("撤销邀请")} aria-label={t("撤销邀请")} onClick={async () => { if (await askConfirm(t("确认作废此邀请？"), { confirm: t("作废"), danger: true })) void email.act(async () => { await Orgs.revokeInvite(info.id, i.id); load(); }); }}><X size={15} /></button>}
            </div>
          ))}
        </div>}
      </div>
      {admin && <div className="section" onChange={() => setError(null)}>
        <div className="section-head"><h2>{t("邀请链接")}</h2></div>
        <p className="hint" style={{ marginBottom: 8 }}>{t("成员登录后可用链接加入。若已启用工作账号验证，还须完成验证。链接只显示一次。")}</p>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          {canInviteAs(info.role, "admin", info.policies.invite, true) && <select aria-label={t("邀请角色")} className="select" style={{ width: "auto" }} value={linkOpts.role} onChange={(e) => setLinkOpts((o) => ({ ...o, role: e.target.value as OrgRole }))}>
            <option value="member">{roleLabel("member")}</option>
            <option value="admin">{roleLabel("admin")}</option>
          </select>}
          <select className="select" style={{ width: "auto" }} value={linkOpts.days} onChange={(e) => setLinkOpts((o) => ({ ...o, days: Number(e.target.value) }))}>
            {[1, 7, 30, 90].map((d) => <option key={d} value={d}>{t("{n} 天内有效", { n: d })}</option>)}
          </select>
          <select className="select" style={{ width: "auto" }} value={linkOpts.maxUses} onChange={(e) => setLinkOpts((o) => ({ ...o, maxUses: Number(e.target.value) }))}>
            {[0, 1, 10, 50, MAX_MEMBERS].map((n) => <option key={n} value={n}>{n ? t("最多 {n} 人", { n }) : t("不限人数")}</option>)}
          </select>
          <button className="btn" disabled={busy} onClick={() => act(async () => { const r = await Orgs.createLink(info.id, linkOpts); setFresh(joinURL(r.code)); load(); })}><Plus size={14} />{t("生成链接")}</button>
        </div>
        {error && <p role="alert" className="error-text">{error}</p>}
        {fresh && <div className="notice" style={{ marginTop: 10 }}>
          <span className="mono" style={{ flex: 1, minWidth: 200, wordBreak: "break-all" }}>{fresh}</span>
          <button className="btn sm" onClick={() => copy(fresh)}><Copy size={14} />{t("复制")}</button>
        </div>}
        {links && links.length > 0 && <div className="list" style={{ marginTop: 12 }}>
          {links.map((l) => {
            const dead = l.expires < Date.now() || (l.maxUses > 0 && l.uses >= l.maxUses);
            return (
              <div className="row" key={l.id} style={{ alignItems: "center", opacity: dead ? 0.6 : 1 }}>
                <div className="row-main"><div className="row-title">{roleLabel(l.role)} · {t("已使用 {n} 次", { n: l.uses })}{l.maxUses ? ` / ${l.maxUses}` : ""}</div>
                  <div className="row-meta"><span>{dead ? t("已失效") : t("{time} 前有效", { time: new Date(l.expires).toLocaleDateString(locale) })}</span><span>{formatTime(l.created)}</span></div></div>
                {canInviteAs(info.role, l.role, info.policies.invite, true) && <button className="icon-btn" title={t("作废")} aria-label={t("作废")} onClick={async () => { if (await askConfirm(t("确认作废此邀请？"), { confirm: t("作废"), danger: true })) void act(async () => { await Orgs.revokeLink(info.id, l.id); load(); }); }}><Trash2 size={15} /></button>}
              </div>
            );
          })}
        </div>}
      </div>}
    </>
  );
}

function ConfigTab({ info }: { info: OrgInfo }) {
  const { data: state, setData, status, load } = useLoad(useCallback((signal: AbortSignal) => Orgs.config(info.id, signal), [info.id]));
  const {busy, error, act} = useAct();
  const apply = useCallback(async (ops: Record<string, unknown>[], secrets?: Record<string, string>, modes?: Partial<CommunityModes>) => {
    if (!state) return;
    try {
      setData(await Orgs.configOps(info.id, state.rev, ops, secrets, modes));
      if (modes) toast(t("已保存"));
    } catch (e) {
      if (e instanceof APIError && e.status === 409) {
        toast(errorText(e));
        setData(null);
        load();
        if (modes) return;
      }
      throw e;
    }
  }, [info.id, state, load, setData]);
  const community=state?.community;
  const [serviceCat, setServiceCat] = useState<ServiceCategory | undefined>(undefined);
  const defaultCommunityCat = (community
    ? (["search", "extract", "speech", "embedding", "rerank"] as const).find(r => community.modes[r] === "custom")
    : undefined) ?? "search";
  const activeServiceCat = serviceCat ?? defaultCommunityCat;
  const setCommunityMode = useCallback((role: CommunityRole, mode: CommunityModes[CommunityRole]) => {
    if (role !== "chat" && mode === "custom") setServiceCat(role);
    void act(() => apply([], undefined, { [role]: mode }));
  }, [act, apply]);
  const blocked = new Set(state?.blocked);
  const customBlocked = (role: keyof CommunityModes) => role === "chat"
    ? state?.config.providers.some(p => blocked.has("providers." + p.id))
    : state?.config.services.some(s => serviceCategory[s.kind] === role && blocked.has("services." + s.id));
  const labels={chat:t("对话模型"),embedding:t("向量化"),rerank:t("重排"),speech:t("语音识别"),search:t("网页搜索"),extract:t("网页提取")};
  return (
    <>
      {community ? <section className="section">
        <h3>{t("社区服务来源")}</h3>
        <p className="hint">{t("每项选择立即保存，仅在社区内生效。未配置或禁用时不会使用成员的个人 API。")}</p>
        <div className="list">
          {communityRoles.map(role=>{
            const mode=community.modes[role];
            const source=mode==="off" ? t("禁用") : mode==="custom" ? community.custom[role] ?? (customBlocked(role) ? t("已被组织策略停用") : t("请在下方添加独立配置"))
              : community.blocked.includes(role) ? t("已被组织策略停用") : community.names[role] ?? t("服务器未配置");
            return <label className="row" key={role} style={{alignItems:"center",flexWrap:"wrap"}}>
              <span className="row-main">
                <span className="row-title">{labels[role]}</span>
                <span className="row-meta">{source}</span>
              </span>
              <select className="select" style={{width:"auto",flex:"none"}} aria-label={labels[role]} value={mode} disabled={busy}
                onChange={e=>{
                  setCommunityMode(role, e.target.value as CommunityModes[CommunityRole]);
                }}>
                <option value="server">{t("跟随服务器")}</option>
                <option value="custom">{t("独立配置")}</option>
                <option value="off">{t("禁用")}</option>
              </select>
            </label>;
          })}
        </div>
        {error && <p className="error-text" role="alert">{error}</p>}
        <h3>{t("独立配置")}</h3>
        <p className="hint">{t("下方模型和服务仅在选择独立配置时使用。切换来源会保留已保存的配置和密钥。")}</p>
      </section> : info.id!==KNOWLEDGE_ID && <p className="hint">{info.managedServices === false ? t("每项能力仅在首选方未配置时使用另一方，调用失败不会自动切换。向量化和后台任务始终使用组织配置。") : t("这里配置的模型服务商、外部服务、工具和 MCP 会出现在每个成员的设置里：成员可以选用，不能修改，也看不到 Key。打勾的是组织的默认。")}</p>}
      {status}
      {state && <OrgConfigSections orgId={info.id} state={state} apply={apply}
        serviceCategory={community ? activeServiceCat : undefined}
        onServiceCategoryChange={community ? setServiceCat : undefined}
        onCommunityMode={community ? setCommunityMode : undefined}
        communityBusy={busy} />}
    </>
  );
}

function OrgShares({ info }: { info: OrgInfo }) {
  const path = "/o/" + encodeURIComponent(info.id) + "/shares";
  const { ask, node } = useConfirm();
  const { error, act, busy } = useAct();
  const { data, status, load } = useLoad(useCallback((signal: AbortSignal) =>
    api<{ id: string; owner: string; title: string; created: number; public: number }[]>("GET", path, undefined, { signal }), [path]));
  return <section className="section">
    {node}{status}
    {error && <p className="error-text">{error}</p>}
    {!data?.length && data && <p className="hint">{t("还没有分享链接")}</p>}
    {data?.map(x => <div className="link-row" key={x.id}>
      <strong>{x.title}</strong>
      <small>{x.owner} · {x.public ? t("任何持有链接的人") : t("仅组织成员")} · {formatTime(x.created)}</small>
      <button className="btn sm danger" disabled={busy} onClick={async () => {
        if (await ask(t("撤销链接"), { body: x.title, confirm: t("确认撤销"), danger: true })) {
          await act(async () => { await api("DELETE", path + "/" + x.id); load(); });
        }
      }}>{t("撤销链接")}</button>
    </div>)}
  </section>;
}

function PoliciesTab({ info, onChanged }: { info: OrgInfo; onChanged: (i: OrgInfo) => void }) {
  const [renaming, setRenaming] = useState(false);
  const { error, act, busy } = useAct();
  const locked = info.managedServices !== false && info.policies.membersOwnProviders === "off";
  const allowed = !locked && info.policies.teamPersonalApi !== "off";
  const set = (p: Partial<OrgInfo["policies"]>) => act(async () => onChanged(await Orgs.setPolicies(info.id, p)));
  return (
    <div className="section">
      <div className="list">
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main"><div className="row-title">{t("组织名称")}</div><div className="row-meta"><span>{info.name}</span></div></div>
          {info.id!==KNOWLEDGE_ID && <button className="btn sm" onClick={() => setRenaming(true)}><Pencil size={14} />{t("改名")}</button>}
        </div>
        <label className="row" style={{alignItems:"center",flexWrap:"wrap"}}>
          <span className="row-main">
            <span className="row-title">{t("通讯录可见性")}</span>
            <span className="row-meta">{t("管理员始终可查看完整通讯录。隐藏名单后，成员仍能看到共同会话的参与者。")}</span>
          </span>
          <select aria-label={t("通讯录可见性")} className="select" style={{width:"auto"}} disabled={busy}
            value={info.policies.directory??"all"} onChange={e=>void set({directory:e.target.value as OrgInfo["policies"]["directory"]})}>
            <option value="all">{t("全体成员可见")}</option>
            <option value="lookup">{t("仅精确查找")}</option>
            <option value="private">{t("仅凭联系码")}</option>
          </select>
        </label>
        {(["directMessages","calls"] as const).map(kind=>{
          const title=kind==="calls"?t("音视频通话"):t("私聊");
          return <label key={kind} className="row" style={{alignItems:"center",flexWrap:"wrap"}}>
            <span className="row-main">
              <span className="row-title">{title}</span>
              <span className="row-meta">{kind==="calls"
                ?t("一对一通话单独授权。群组会议由成员主动加入，禁用后也无法入会。")
                :t("限制私聊时，邀请成员加入自建群也需要私聊权限。")}</span>
            </span>
            <select className="select" aria-label={title} style={{width:"auto"}} disabled={busy}
              value={info.policies[kind]??"allow"} onChange={e=>void set({[kind]:e.target.value})}>
              <option value="allow">{t("允许")}</option>
              <option value="consent">{t("需对方同意")}</option>
              <option value="off">{t("禁用")}</option>
            </select>
          </label>;
        })}
        <p className="hint">{t("更改私聊或通话策略会清除该项原有申请和授权，已有消息会保留。")}</p>
        {info.managedServices !== false && <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">
            <div className="row-title">{t("成员可以用自己的模型和服务")}</div>
            <div className="hint">{t("关闭后，成员的私人对话只能用组织配置的模型、外部服务、工具和 MCP，数据只发到组织指定的服务。成员自己添加的会保留，重新打开后恢复。")}</div>
          </div>
          <Toggle checked={info.policies.membersOwnProviders === "on"} onChange={(v) => set({ membersOwnProviders: v ? "on" : "off" })} />
        </div>}
        {info.id!==KNOWLEDGE_ID && <>
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">
            <div className="row-title">{t("允许组织库使用个人 API")}</div>
            <div className="hint">{t("使用个人 API 时，组织资料可能发送到成员选择的服务商，费用由成员承担。关闭后仅使用组织 API。")}</div>
          </div>
          <Toggle label={t("允许组织库使用个人 API")} disabled={locked} checked={allowed}
            onChange={v=>set({teamPersonalApi:v?"on":"off"})}/>
        </div>
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">
            <div className="row-title">{t("组织库 API 优先级")}</div>
            <div className="hint">{t("每项能力仅在首选方未配置时使用另一方，调用失败不会自动切换。向量化和后台任务始终使用组织配置。")}</div>
          </div>
          <select className="select" style={{ width: "auto", flex: "none" }} aria-label={t("组织库 API 优先级")} disabled={!allowed}
            value={allowed ? info.policies.teamApiPriority ?? "personal" : "organization"}
            onChange={e=>set({teamApiPriority:e.target.value==="personal"?"personal":"organization"})}>
            <option value="personal">{t("个人优先")}</option>
            <option value="organization">{t("组织优先")}</option>
          </select>
        </div>
        </>}
        <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">
            <div className="row-title">{t("普通成员可以邀请别人")}</div>
            <div className="hint">{t("打开时，成员可以按邮箱邀请普通成员；邀请管理员、生成邀请链接始终只有管理员能做。")}</div>
          </div>
          <Toggle checked={info.policies.invite === "members"} onChange={(v) => set({ invite: v ? "members" : "admins" })} />
        </div>
        {!info.sampleCount && <div className="row" style={{ alignItems: "center" }}>
          <div className="row-main">
            <div className="row-title">{t("允许公开分享")}</div>
            <div className="hint">{t("还需服务器和成员所属的所有组织允许。关闭后，已有的公开链接也会暂停访问。")}</div>
          </div>
          <Toggle label={t("允许公开分享")} checked={info.policies.publicLinks === "on"} onChange={v => set({ publicLinks: v ? "on" : "off" })} />
        </div>}
      </div>
      {error && <p className="error-text">{error}</p>}
      {renaming && <NameModal title={t("改名")} label={t("组织名称")} initial={info.name} onClose={() => setRenaming(false)} onSave={async (n) => onChanged(await Orgs.rename(info.id, n))} />}
    </div>
  );
}

export function UsageTab({ info }: { info: OrgInfo }) {
  const [days, setDays] = useState(30);
  const { data: report, status } = useLoad(useCallback((signal: AbortSignal) => Orgs.usage(info.id, days, signal), [info.id, days]));
  const u = report?.days === days ? report : null;
  const max = Math.max(1, ...(u?.byDay ?? []).map(d => d.inputTokens + d.outputTokens));
  return (
    <div className="section">
      <div className="section-head">
        <h2>{t("组织模型的用量")}</h2>
        <div className="segmented">{[7, 30, 90].map((d) => <button key={d} className={days === d ? "on" : ""} onClick={() => setDays(d)}>{t("{n} 天", { n: d })}</button>)}</div>
      </div>
      <p className="hint" style={{ marginBottom: 10 }}>{t("按成员汇总组织模型调用和令牌用量，包括个人任务中使用组织模型的步骤。与个人运行统计有重叠。")}</p>
      {status}
      {u && <>
        <div className="list">
          <div className="row"><div className="row-main"><div className="row-title">{t("合计")}</div></div>
            <span>{t("{n} 次对话", { n: num(u.total.runs) })}</span><span className="mono">{num(u.total.inputTokens)} / {num(u.total.outputTokens)}</span></div>
        </div>
        {u.byDay.length > 0 && <div style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 60, margin: "14px 0" }} aria-label={t("每天的用量")}>
          {u.byDay.map((d) => <div key={d.day} title={`${d.day} · ${num(d.inputTokens + d.outputTokens)}`}
            style={{ flex: 1, minWidth: 2, height: `${Math.max(2, ((d.inputTokens + d.outputTokens) / max) * 60)}px`, background: "var(--accent)", borderRadius: 2, opacity: 0.8 }} />)}
        </div>}
        <div className="list">
          {u.byUser.length === 0 && <div className="empty">{t("这段时间还没有用量")}</div>}
          {u.byUser.map((r) => (
            <div className="row" key={r.userId} style={{ alignItems: "center" }}>
              <div className="row-main"><div className="row-title">{r.name || r.email || r.userId}</div>{r.name && r.email && <div className="row-meta"><span>{r.email}</span></div>}</div>
              <span>{t("{n} 次对话", { n: num(r.runs) })}</span>
              <span className="mono" title={t("输入 / 输出 tokens")}>{num(r.inputTokens)} / {num(r.outputTokens)}</span>
            </div>
          ))}
        </div>
      </>}
    </div>
  );
}

const ACTIONS: Record<string, string> = {
  "knowledge.external.confirm": "确认外部知识源授权",
  "knowledge.publish": "发布知识源版本",
  "knowledge.disable": "停用知识源",
  "space.table.publish": "发布表格快照",
  "space.cell": "修改单元格", "space.batch": "批量修改", "space.append": "批量新增",
  "space.addRow": "添加记录", "space.deleteRow": "删除记录", "space.restoreRow": "恢复记录",
  "space.review": "评论", "space.resolveReview": "已解决", "space.propose": "建议修改",
  "space.create": "新建空间", "space.access": "访问权限", "space.archive": "归档空间", "space.reopen": "重新打开",
  "space.restore": "恢复", "space.delete": "删除", "space.rename": "重命名或移动", "space.rename_space": "重命名空间",
  "space.columns": "列设置", "space.addField": "新增字段", "space.comment": "讨论",

  "forum.report": "举报论坛内容",
  "forum.board.create": "创建论坛版块",
  "forum.enable": "更改论坛开关",
  "forum.moderator.add": "任命论坛版主",
  "forum.moderator.remove": "移除论坛版主",
  "forum.mute": "限制版块发言",
  "forum.unmute": "解除版块禁言",
  "forum.lock": "锁定论坛主题",
  "forum.unlock": "解锁论坛主题",
  "forum.pin": "置顶论坛主题",
  "forum.unpin": "取消论坛主题置顶",
  "forum.hide": "隐藏论坛内容",
  "forum.restore": "恢复论坛内容",
  "forum.dismiss": "驳回论坛举报",
  "forum.license": "授权精选转载",
  "forum.revoke": "撤销精选转载授权",
  "forum.nominate": "提交精选提名",
  "forum.publish": "发布社区精选",
  "forum.withdraw": "下架社区精选",
  "forum.review.publish": "批准精选发布",
  "forum.review.withdraw": "确认精选下架",
  "forum.review.reject": "退回精选提名",
  "org.example": "生成示例组织", "org.create": "建立组织", "org.rename": "组织改名", "member.join": "加入组织", "member.role": "修改角色", "member.remove": "移出成员", "member.leave": "退出组织",
  "member.departments": "调整成员部门", "group.organize": "调整部门层级",
  "group.create": "新建组", "group.rename": "组改名", "group.delete": "删除组", "group.members": "修改组成员",
  "invite.create": "邀请", "invite.revoke": "撤销邀请", "invite.decline": "拒绝邀请", "link.create": "生成邀请链接", "link.revoke": "作废邀请链接",
  "share.create": "创建分享链接", "share.publish": "发布新版本", "share.revoke": "撤销链接",
  "identity.change": "修改工作账号验证", "config.change": "修改组织配置", "policy.change": "修改组织设置", "audit.export": "导出审计日志",
  "org.initialize": "初始化组织", "quota.change": "修改用量上限", "brand.publish": "发布品牌",
  "speech.vocabulary": "修改语音词库", "knowledge.rebuild": "重建知识索引", "knowledge.retry": "重试知识索引",
  "assistant.knowledge": "助理检索组织知识", "space.knowledge": "检索空间知识",
  "space.export.pdf": "导出 PDF", "space.admin.read": "管理员查看内容", "space.parent": "移动空间",
  "space.handover": "移交空间", "space.copyTable": "复制表格",

  "im.meeting.start": "发起通话", "im.meeting.end": "结束通话", "im.meeting.kick": "移出通话",
  "im.member.add": "邀请入群", "im.member.leave": "退出群聊", "im.member.remove": "移出群聊", "im.group.archive": "归档群组",
  "im.bot.run": "助手回复", "im.bot.rag": "助手检索资料", "assistant.self.update": "修改对外助理",
  "bot.create": "新建组织助手", "bot.update": "修改组织助手", "bot.delete": "删除组织助手",
};

// 动作名表里没有的空间操作显示成「修改内容」，不把内部代码名给用户看
const actionLabel = (action: string) =>
  ACTIONS[action] ?? (action.startsWith("space.create.") ? "新建内容" : action.startsWith("space.") ? "修改内容" : action);

// 检索记的是引用到的资料 ID（可能重复），给人看的是引用了几份；其余详情原样显示
function auditDetail(r: AuditEntry) {
  if (!r.detail) return "";
  if (r.action === "forum.enable") return r.detail === "true" ? t("已开启") : t("已停用");
  if (r.action === "assistant.knowledge" || r.action === "space.knowledge") {
    if (r.detail === "history") return t("历史版本");
    return t("引用 {n} 份资料", { n: new Set(r.detail.split(",").filter(Boolean)).size });
  }
  if (r.action === "speech.vocabulary" || r.action === "brand.publish") {
    try {
      const d = JSON.parse(r.detail) as { rev?: number; terms?: number; fixes?: number };
      return r.action === "brand.publish"
        ? t("第 {n} 版", { n: d.rev ?? 0 })
        : t("热词 {terms} 个，替换词 {fixes} 个", { terms: d.terms ?? 0, fixes: d.fixes ?? 0 });
    } catch { return r.detail; }
  }
  return r.detail;
}

function AuditTab({ info }: { info: OrgInfo }) {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const current = useRef<AbortController | null>(null);
  const [more, setMore] = useState(true);
  const { error, busy, act } = useAct();
  const load = (before?: number) => act(async () => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    const r = await Orgs.audit(info.id, before, controller.signal).catch(e => {
      if (!controller.signal.aborted) throw e;
      return [];
    });
    if (controller.signal.aborted) return;
    setRows((x) => (before ? [...x, ...r] : r));
    setMore(r.length === 50);
  });
  useEffect(() => { void load(); return () => current.current?.abort(); }, [info.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const exportCSV = () => act(async () => {
    const csv = await apiResponse("GET", `/o/${info.id}/audit.csv`);
    saveBlob(await csv.blob(), `audit-${info.name}.csv`);
  });
  return (
    <div className="section">
      <div className="section-head"><h2>{t("审计日志")}</h2><button className="btn sm" onClick={exportCSV}><Download size={14} />{t("导出 CSV")}</button></div>
      <p className="hint" style={{ marginBottom: 10 }}>{t("记录成员、组、邀请、组织配置和设置的变化：谁在什么时候做了什么。不记内容，也不记 Key。保留一年。")}</p>
      <div className="list">
        {rows.map((r) => (
          <div className="row" key={r.seq}>
            <div className="row-main">
              <div className="row-title">{t(actionLabel(r.action))}{(r.targetName || (r.target && !/^[gl]-/.test(r.target))) && <span className="muted" style={{ marginLeft: 8, fontSize: 13 }}>{r.targetName ?? r.target}</span>}</div>
              <div className="row-meta"><span>{r.actorName ?? r.actor}</span><span>{new Date(r.at).toLocaleString(locale)}</span>{r.detail && <span style={{ wordBreak: "break-all" }}>{auditDetail(r)}</span>}</div>
            </div>
          </div>
        ))}
        {!rows.length && busy && <p className="hint">{t("正在载入…")}</p>}
        {!rows.length && !busy && !error && <div className="empty">{t("还没有记录")}</div>}
      </div>
      {!rows.length && error && <button className="btn sm" onClick={() => load()}>{t("重试")}</button>}
      {more && rows.length > 0 && <button className="btn sm ghost" style={{ marginTop: 10 }} disabled={busy} onClick={() => load(rows[rows.length - 1].seq)}>{t("更多")}</button>}
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

function VocabularyTab({id}:{id:string}){
  const path="/o/"+encodeURIComponent(id)+"/vocabulary";
  const {data,setData,status}=useLoad(useCallback((signal:AbortSignal)=>api<Vocabulary>("GET",path,undefined,{signal}),[path]));
  const {busy,error,act}=useAct();
  if(!data)return status;
  const save=()=>act(async()=>{
    const next=await api<Vocabulary>("PUT",path,{...data,terms:data.terms.filter(t=>t.trim())});
    setData(next);
    toast(t("已保存"));
  });
  return <section className="team-card">
    <p className="hint">{t("组织文档合并使用组织词库和当前成员的个人词库，组织优先。个人文档只用个人词库。")}</p>
    <label className="field"><span>{t("热词")}</span>
      <textarea className="textarea" rows={5} placeholder={t("每行一个，例如产品名或缩写")} disabled={busy}
        value={data.terms.join("\n")} onChange={e=>setData({...data,terms:e.target.value.split("\n")})}/>
    </label>
    <strong>{t("替换词")}</strong>
    <small>{t("识别后直接替换，正确写法也会用作热词。")}</small>
    {data.fixes.map((fix,i)=><div className="team-line" key={i}>
      {(["wrong","right"] as const).map(key=>{
        const label=key==="wrong"?t("识别结果"):t("正确写法");
        return <input key={key} className="input" disabled={busy} maxLength={80} aria-label={label+" "+(i+1)} placeholder={label}
          value={fix[key]} onChange={e=>setData({...data,fixes:data.fixes.map((f,n)=>n===i?{...f,[key]:e.target.value}:f)})}/>;
      })}
      <button className="icon-btn" disabled={busy} aria-label={t("删除")+" "+(i+1)}
        onClick={()=>setData({...data,fixes:data.fixes.filter((_,n)=>n!==i)})}><Trash2 size={15}/></button>
    </div>)}
    {error&&<p className="error-text" role="alert">{error}</p>}
    <div className="team-line">
      <button className="btn" disabled={busy||data.fixes.length>=100} onClick={()=>setData({...data,fixes:[...data.fixes,{wrong:"",right:""}]})}>{t("添加替换词")}</button>
      <button className="btn primary" disabled={busy} onClick={save}>{t("保存")}</button>
    </div>
  </section>;
}
