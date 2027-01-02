// 团队 → 通讯录：和飞书一样，部门一级一级点进去，人和助手都是一行，点开是名片。
// 部门群的入口放在部门里，不另外列一遍；对外助理的设置收在弹窗里，不摊在名单中间。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useSearch } from "wouter";
import { Building2, ChevronLeft, ChevronRight, FolderOpen, Inbox, MessageSquare, MessagesSquare, Search, Sparkles, X } from "lucide-react";
import { ContactPanel } from "./ContactPanel";
import { auth } from "../lib/api";
import { t } from "../lib/i18n";
import { useHuddleStore } from "../lib/huddle";
import { ImAPI, useImStore, type ImChannelSummary } from "../lib/im";
import { AssistantInboxAPI, Orgs, type AssistantInboxItem, type MemberAssistantInfo, type OrgAssistantsState, type OrgGroup, type OrgMember } from "../lib/orgs";
import { Modal, Toggle, TopBar, errorText, formatTime, toast } from "./common";
import { TeamTabs } from "./TeamNavigation";
import { MemberDetails, directoryTree, type Branch } from "./MemberTree";
import { PersonCard, PersonRow, matchPeople, openDirectChat, teamPeople, type TeamPerson } from "./TeamPeople";

const chatPath = (orgId: string, chId: string) => `/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(chId)}`;

/// 一行部门：点进去看下级部门和成员
function DeptRow({ dept, detail, onOpen }: { dept: Branch; detail?: string; onOpen: () => void }) {
  return (
    <div className="team-list-item">
      <button type="button" className="team-ch-row" onClick={onOpen}>
        <span className="team-ch-avatar dept"><Building2 size={18} /></span>
        <span className="team-ch-body">
          <span className="team-ch-name">{dept.name}</span>
          {detail && <span className="team-ch-sub"><span className="team-ch-preview">{detail}</span></span>}
        </span>
        <span className="team-list-count">{dept.people.size}</span>
        <ChevronRight size={16} className="team-list-chevron" />
      </button>
    </div>
  );
}

function Section({ title, side, children }: { title?: ReactNode; side?: ReactNode; children: ReactNode }) {
  return (
    <section className="team-list-section">
      {title && <h3>{title}{side && <small>{side}</small>}</h3>}
      <div className="team-list">{children}</div>
    </section>
  );
}

export function TeamContactsView({ orgId, orgName, canManage, demoReader }: {
  orgId: string; orgName: string; canManage: boolean; demoReader: boolean;
}) {
  const [, navigate] = useLocation();
  const params = new URLSearchParams(useSearch());
  const inboxId = params.get("inbox")?.trim() || "";
  const deptId = params.get("dept") || "";
  const base = `/team/${encodeURIComponent(orgId)}`;
  const openDept = (id?: string) => navigate(`${base}/contacts${id ? `?dept=${encodeURIComponent(id)}` : ""}`);

  const [data, setData] = useState<{ members: OrgMember[]; groups: OrgGroup[]; assistants: OrgAssistantsState | null } | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [card, setCard] = useState<TeamPerson | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const onlineIds = useImStore(s => s.onlineUserIds);
  const online = useMemo(() => new Set(onlineIds), [onlineIds]);

  const load = useCallback((signal?: AbortSignal) => Promise.all([
    Orgs.members(orgId, false, signal), Orgs.groups(orgId, signal),
    demoReader ? null : Orgs.assistants(orgId, signal),
  ]).then(([members, groups, assistants]) => {
    if (signal?.aborted) return;
    setData({ members, groups, assistants });
    setError("");
  }).catch(e => { if (!signal?.aborted) setError(errorText(e)); }), [orgId, demoReader]);
  useEffect(() => {
    const c = new AbortController();
    void load(c.signal);
    return () => c.abort();
  }, [load]);

  const tree = useMemo(() => directoryTree({ members: data?.members ?? [], groups: data?.groups ?? [] }), [data]);
  const people = useMemo(() => data ? teamPeople(data.members, data.groups, data.assistants) : [], [data]);
  const byUser = useMemo(() => new Map(people.filter(p => p.userId).map(p => [p.userId!, p])), [people]);
  const bots = useMemo(() => people.filter(p => p.bot && p.actorId !== data?.assistants?.myAssistant.actorId), [people, data?.assistants?.myAssistant.actorId]);

  // 从最上级到当前部门。部门刚被删掉时回到最上级
  const trail = useMemo(() => {
    const find = (list: Branch[], path: Branch[]): Branch[] | null => {
      for (const b of list) {
        const next = [...path, b];
        if (b.id && b.id === deptId) return next;
        const found = find(b.children, next);
        if (found) return found;
      }
      return null;
    };
    return deptId ? find(tree.roots, []) ?? [] : [];
  }, [tree, deptId]);
  const here = trail.at(-1);
  const goUp = () => trail.length ? openDept(trail.at(-2)?.id) : navigate(base);
  useEffect(() => { scroll.current?.scrollTo(0, 0); setQuery(""); }, [deptId]);

  const run = async (make: () => Promise<ImChannelSummary>, then?: (ch: ImChannelSummary) => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      const ch = await make();
      useImStore.getState().upsertChannel(ch);
      navigate(chatPath(orgId, ch.id));
      await then?.(ch);
    } catch (e) { toast(errorText(e)); }
    finally { setBusy(false); }
  };
  const chat = (p: TeamPerson) => void run(() => openDirectChat(orgId, p.actorId));
  const call = (p: TeamPerson, video: boolean) => void run(() => openDirectChat(orgId, p.actorId, true), async ch => {
    const h = useHuddleStore.getState();
    if (ch.activeMeetingId) await h.joinCall(orgId, ch.id, ch.name, ch.activeMeetingId, video);
    else await h.startCall(orgId, ch.id, ch.name, video ? "direct_video" : "direct_audio");
  });
  const deptChat = (id: string) => void run(async () => (await ImAPI.openDept(orgId, id)).channel);
  // 部门群只有直属这个部门的人进得去；管理员不在部门里也进不去，就不给入口
  const canChat = (b: Branch) => !demoReader && !!b.id && b.direct.some(m => m.userId === auth.userId);

  const person = (p: TeamPerson, detail?: string) => (
    <div className="team-list-item" key={p.actorId}>
      <PersonRow person={detail === undefined ? p : { ...p, detail }} mine={p.userId === auth.userId} online={!!p.userId && online.has(p.userId)} onClick={() => setCard(p)} />
      {!demoReader && !p.sample && (
        <button type="button" className="icon-btn team-list-act" disabled={busy} title={p.userId === auth.userId ? t("给自己发消息") : t("发消息")} aria-label={p.userId === auth.userId ? t("给自己发消息") : `${t("发消息")} ${p.name}`} onClick={() => chat(p)}><MessageSquare size={17} /></button>
      )}
    </div>
  );
  // 在部门里就不用再写一遍部门名，写邮箱
  const member = (m: OrgMember) => { const p = byUser.get(m.userId); return p && person(p, m.name ? m.email ?? "" : ""); };
  const dept = (b: Branch, detail?: string) => (
    <DeptRow key={b.id} dept={b} detail={detail} onOpen={() => openDept(b.id)} />
  );
  const byName = useCallback((list: OrgMember[]) => [...list].sort((a, b) =>
    Number(b.userId === auth.userId) - Number(a.userId === auth.userId) || (a.name || a.email || a.userId).localeCompare(b.name || b.email || b.userId, "zh")), []);

  const needle = query.trim().toLowerCase();
  const foundDepts = useMemo(() => {
    if (!needle) return [];
    const out: { dept: Branch; path: string }[] = [];
    const walk = (list: Branch[], path: string[]) => list.forEach(b => {
      if (b.id && b.name.toLowerCase().includes(needle)) out.push({ dept: b, path: path.join(" / ") });
      walk(b.children, [...path, b.name]);
    });
    walk(tree.roots, []);
    return out;
  }, [tree, needle]);
  const foundPeople = useMemo(() => needle ? matchPeople(people, query) : [], [needle, people, query]);

  const roots = useMemo(() => tree.roots.filter(b => b.id), [tree]);
  const looseSorted = useMemo(() => byName(tree.roots.find(b => !b.id)?.direct ?? []), [tree, byName]);
  const hereDirectSorted = useMemo(() => here ? byName(here.direct) : [], [here, byName]);
  const selected = details ? data?.members.find(m => m.userId === details) : undefined;
  const mine = data?.assistants?.myAssistant;

  return (
    <div className="team-page">
      <TopBar title={here?.name ?? t("通讯录")} menu={
        <button className={`icon-btn ${here ? "" : "mobile-only"}`} aria-label={t("返回")} onClick={goUp}><ChevronLeft size={20} /></button>
      }>
        <button className="btn sm ghost team-bar-btn" title={t("企业资料库")} onClick={() => navigate(`/spaces?org=${encodeURIComponent(orgId)}`)}>
          <FolderOpen size={15} /><span>{t("企业资料库")}</span>
        </button>
      </TopBar>
      {!here && <TeamTabs mobile section="contacts" orgId={orgId} />}
      <div className="team-scroll team-contacts" ref={scroll}>
        {!demoReader && !here && <ContactPanel key={orgId} org={orgId} onChat={chat} onCall={call}/>}
        <label className="side-filter team-finder">
          <Search size={15} />
          <input type="text" value={query} onChange={e => setQuery(e.target.value)} placeholder={t("搜索同事、部门或助手")} aria-label={t("搜索同事、部门或助手")}
            onKeyDown={e => { if (e.key === "Escape" && query && !e.nativeEvent.isComposing) { e.stopPropagation(); setQuery(""); } }} />
          {query && <button className="icon-btn xs" onClick={() => setQuery("")} aria-label={t("清除")}><X size={13} /></button>}
        </label>
        {error && <p role="alert" className="error-text">{error} <button className="btn xs" onClick={() => void load()}>{t("重试")}</button></p>}
        {!data ? !error && <p className="hint team-list-empty">{t("正在加载…")}</p> : needle ? <>
          {foundDepts.length > 0 && <Section title={t("部门")}>{foundDepts.map(({ dept: b, path }) => dept(b, path || undefined))}</Section>}
          {foundPeople.length > 0 && <Section title={t("同事与助手")}>{foundPeople.slice(0, 100).map(p => person(p))}</Section>}
          {!foundDepts.length && !foundPeople.length && <p className="hint team-list-empty">{t("没有匹配的部门、同事或助手")}</p>}
        </> : here ? <>
          <nav className="team-crumbs" aria-label={t("所在部门")}>
            <button type="button" onClick={() => openDept()}>{orgName}</button>
            {trail.map((b, i) => <span key={b.id}><ChevronRight size={13} />{i < trail.length - 1
              ? <button type="button" onClick={() => openDept(b.id)}>{b.name}</button> : <b>{b.name}</b>}</span>)}
          </nav>
          {canChat(here) && <Section>
            <div className="team-list-item">
              <button type="button" className="team-ch-row" disabled={busy} onClick={() => deptChat(here.id)}>
                <span className="team-ch-avatar group"><MessagesSquare size={18} /></span>
                <span className="team-ch-body">
                  <span className="team-ch-name">{t("部门群")}</span>
                  <span className="team-ch-sub"><span className="team-ch-preview">{t("成员随组织架构自动同步")}</span></span>
                </span>
                <ChevronRight size={16} className="team-list-chevron" />
              </button>
            </div>
          </Section>}
          {here.children.length > 0 && <Section title={t("下级部门")}>{here.children.map(b => dept(b))}</Section>}
          {(here.direct.length > 0 || !here.children.length) && <Section title={t("成员")} side={t("{n} 人", { n: here.direct.length })}>
            {hereDirectSorted.length ? hereDirectSorted.map(member) : <p className="hint team-list-empty">{t("没有成员")}</p>}
          </Section>}
        </> : <>
          {!demoReader && <AssistantInbox orgId={orgId} focusId={inboxId} />}
          <Section title={orgName} side={<>{t("{n} 人", { n: data.members.length })}{online.size > 0 && <> · {t("{n} 人在线", { n: online.size })}</>}</>}>
            {roots.map(b => dept(b))}
            {looseSorted.map(member)}
          </Section>
          {bots.length > 0 && <Section title={t("AI 助手")}>{bots.map(p => person(p))}</Section>}
          {mine && <Section title={t("我的")}>
            <div className="team-list-item">
              <button type="button" className="team-ch-row" onClick={() => setAssistantOpen(true)}>
                <span className="team-ch-avatar ai"><Sparkles size={17} /></span>
                <span className="team-ch-body">
                  <span className="team-ch-name">{t("我的对外助理")}</span>
                  <span className="team-ch-sub"><span className="team-ch-preview">{t("替你回答同事的问题，代收待办和留言")}</span></span>
                </span>
                <span className="team-list-count">{mine.enabled ? t("已开启") : t("未开启")}</span>
                <ChevronRight size={16} className="team-list-chevron" />
              </button>
            </div>
          </Section>}
        </>}
      </div>
      {card && <PersonCard orgId={orgId} person={card} known={card} readOnly={demoReader} onClose={() => setCard(null)}
        onChat={() => { setCard(null); chat(card); }} onCall={video => { setCard(null); call(card, video); }}
        onDetails={canManage && card.userId ? () => { setCard(null); setDetails(card.userId); } : undefined} />}
      {selected && data && <MemberDetails member={selected} paths={tree.paths.get(selected.userId)!} groups={data.groups} close={() => setDetails(null)}
        access={{ endpoint: `/o/${encodeURIComponent(orgId)}/spaces/directory`, saved: () => { setDetails(null); void load(); } }} />}
      {assistantOpen && mine && <MyAssistantModal orgId={orgId} current={mine} onClose={() => setAssistantOpen(false)}
        onSaved={my => { setAssistantOpen(false); setData(d => d && d.assistants ? { ...d, assistants: { ...d.assistants, myAssistant: my } } : d); }} />}
    </div>
  );
}

/// 同事请我的对外助理转交的待办和留言，确认后才写进自己的资料。没有要确认的就不占地方
function AssistantInbox({ orgId, focusId }: { orgId: string; focusId: string }) {
  const [items, setItems] = useState<AssistantInboxItem[]>([]);
  const [missing, setMissing] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);
  const load = useCallback(async (signal?: AbortSignal) => {
    const r = await AssistantInboxAPI.list(orgId, undefined, signal, focusId || undefined);
    if (signal?.aborted) return;
    const focus = r.focusItem && !r.items.some(x => x.id === focusId) ? [r.focusItem] : [];
    setItems([...focus, ...r.items]);
    setMissing(!!focusId && !r.focusItem && !r.items.some(x => x.id === focusId));
  }, [orgId, focusId]);
  useEffect(() => {
    const c = new AbortController();
    load(c.signal).catch(e => { if (!c.signal.aborted) toast(errorText(e)); });
    return () => c.abort();
  }, [load]);
  const shown = items.filter(x => x.status === "pending" || x.id === focusId);
  useEffect(() => {
    if (focusId && shown.length) document.getElementById(`team-inbox-${focusId}`)?.scrollIntoView({ block: "center" });
  }, [focusId, shown.length]);
  const decide = async (id: string, action: "approve" | "reject") => {
    setDeciding(id);
    try {
      await AssistantInboxAPI.decide(id, action, true);
      toast(action === "approve" ? t("已确认并同步") : t("已婉拒"));
      await load();
    } catch (e) { toast(errorText(e)); }
    finally { setDeciding(null); }
  };
  if (!shown.length && !missing) return null;
  return (
    <Section title={t("等你确认")} side={shown.length ? t("同事请你的助理转交") : undefined}>
      {missing && <p className="hint team-list-empty">{t("该审批条目已不存在或不属于当前账号与组织")}</p>}
      {shown.map(item => (
        <div key={item.id} id={`team-inbox-${item.id}`} className={`team-inbox-row ${item.id === focusId ? "is-focused" : ""}`}>
          <span className="team-ch-avatar group"><Inbox size={17} /></span>
          <div className="team-inbox-body">
            <strong>{item.title}</strong>
            {item.detail && <p>{item.detail}</p>}
            <small>{item.kind === "todo" ? t("待办请求") : t("转达留言")} · {t("来自 {name}", { name: item.fromName })} · {formatTime(item.createdAt)}{item.due && ` · ${item.due}`}</small>
          </div>
          {item.status === "pending" ? (
            <div className="team-inbox-actions">
              <button className="btn sm" disabled={deciding === item.id} onClick={() => void decide(item.id, "reject")}>{t("婉拒")}</button>
              <button className="btn sm primary" disabled={deciding === item.id} onClick={() => void decide(item.id, "approve")}>{t("确认加入")}</button>
            </div>
          ) : <span className="chip">{item.status === "approved" ? t("已确认") : t("已婉拒")}</span>}
        </div>
      ))}
    </Section>
  );
}

function MyAssistantModal({ orgId, current, onClose, onSaved }: {
  orgId: string; current: MemberAssistantInfo; onClose: () => void; onSaved: (my: MemberAssistantInfo) => void;
}) {
  const [form, setForm] = useState({
    enabled: current.enabled, displayName: current.displayName, bio: current.bio,
    allowFreeBusy: current.allowFreeBusy, allowInboxCapture: current.allowInboxCapture,
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const save = async () => {
    setBusy(true); setErr("");
    try {
      const { myAssistant } = await Orgs.updateMyAssistant(orgId, form);
      toast(t("已保存对外助理设置"));
      onSaved(myAssistant);
    } catch (e) { setErr(errorText(e)); setBusy(false); }
  };
  const option = (key: "enabled" | "allowFreeBusy" | "allowInboxCapture", label: string, hint: string) => (
    <div className={`team-option ${key !== "enabled" && !form.enabled ? "off" : ""}`}>
      <span><b>{label}</b><small>{hint}</small></span>
      <Toggle label={label} checked={form[key]} disabled={busy || (key !== "enabled" && !form.enabled)} onChange={v => setForm(f => ({ ...f, [key]: v }))} />
    </div>
  );
  return (
    <Modal title={t("我的对外助理")} protect onClose={() => { if (!busy) onClose(); }} actions={<>
      <button className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy} onClick={() => void save()}>{busy ? t("保存中…") : t("保存")}</button>
    </>}>
      <div className="modal-scroll">
        {option("enabled", t("开启我的对外助理"), t("同事可以在组织里向它提问。它读不到你的笔记、记忆、邮件和日程标题。"))}
        {option("allowFreeBusy", t("可以查我的日历忙闲"), t("只告诉对方哪些时段忙，不显示日程标题。"))}
        {option("allowInboxCapture", t("可以代收待办和留言"), t("先放进「等你确认」，你同意后才写入。"))}
        {form.enabled && <>
          <label className="field"><span>{t("助理显示名称")}</span>
            <input className="input" maxLength={60} value={form.displayName} onChange={e => setForm(f => ({ ...f, displayName: e.target.value }))} /></label>
          <label className="field"><span>{t("对外说明")}</span>
            <input className="input" maxLength={240} value={form.bio} placeholder={t("例如：负责产品需求对接与排期协调")} onChange={e => setForm(f => ({ ...f, bio: e.target.value }))} /></label>
        </>}
        {err && <p role="alert" className="error-text">{err}</p>}
      </div>
    </Modal>
  );
}
