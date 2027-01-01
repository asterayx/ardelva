// 团队里「找人」相关的界面：组织名录、选人、发起聊天 / 建群、拉人入群、成员小卡片。
// 做法和 Slack、飞书一致：同一个选人框，选一个人就是私聊，选多个人就是群聊，群名可以不填。
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Bot, Check, MessageSquare, Search, UserCog, X } from "lucide-react";
import { PeerActions } from "./ContactPanel";
import { auth } from "../lib/api";
import { useStore } from "../lib/store";
import { t } from "../lib/i18n";
import { ImAPI, useImStore, type ImChannelSummary } from "../lib/im";
import { Orgs, type OrgAssistantsState, type OrgGroup, type OrgMember } from "../lib/orgs";
import { IM_MAX_GROUP_NAME, actorUserId, isBotActor, userActor } from "../../src/im/types";
import { Modal, errorText } from "./common";
import { memberRole } from "./MemberTree";

/// 名录里能聊天的一个对象：同事、组织助手、同事的对外助理
export interface TeamPerson {
  actorId: string;
  userId: string | null;
  name: string;
  /** 部门、邮箱，或助手的归属 */
  detail: string;
  bot: boolean;
  search: string;
  depts?: string[];
  email?: string | null;
  role?: OrgMember["role"];
  /** 示例组织里的虚构成员：不能登录，也不能聊天 */
  sample?: boolean;
}

export function avatarTone(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) - h + seed.charCodeAt(i)) | 0;
  return `av-${Math.abs(h) % 6}`;
}

export const avatarLetter = (name: string) => (Array.from(name.trim())[0] ?? "?").toUpperCase();

export function selfDisplayName(): string {
  return auth.displayName.trim() || t("自己");
}

/// 按中文逗号、英文逗号的习惯把名字连起来
export const joinNames = (names: string[]) => names.join(t("、"));

export function teamPeople(members: OrgMember[], groups: OrgGroup[], assistants: OrgAssistantsState | null): TeamPerson[] {
  const depts = new Map(groups.map(g => [g.id, g.name]));
  const people = members.map(m => {
    const name = m.name || m.email || m.userId;
    const names = m.groups.flatMap(id => depts.get(id) ?? []);
    const dept = names.join(" · ");
    return {
      actorId: userActor(m.userId), userId: m.userId, name, bot: false,
      detail: dept || (m.name ? m.email ?? "" : ""),
      search: [m.name, m.email, m.userId, dept].join(" ").toLowerCase(),
      depts: names, email: m.email, role: m.role, sample: m.sample,
    };
  });
  const bots = [
    ...(assistants?.bots ?? []).filter(b => b.enabled)
      .map(b => ({ actorId: b.actorId, name: b.name, detail: b.description || t("组织助手") })),
    ...(assistants?.memberAssistants ?? []).filter(a => a.enabled)
      .map(a => ({ actorId: a.actorId, name: a.displayName, detail: [a.ownerName, a.bio].filter(Boolean).join(" · ") })),
  ].map(b => ({ ...b, userId: null, bot: true, search: `${b.name} ${b.detail}`.toLowerCase() }));
  return [...people, ...bots];
}

export const matchPeople = (people: TeamPerson[], query: string) => {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return words.length ? people.filter(p => words.every(w => p.search.includes(w))) : people;
};

/// 没填群名时用成员名字起名（和飞书一样）：前四个名字，多的写「等 N 人」
export function defaultGroupName(names: string[]): string {
  const name = names.length > 4
    ? t("{names}等 {n} 人", { names: joinNames(names.slice(0, 4)), n: names.length })
    : joinNames(names);
  return Array.from(name).slice(0, IM_MAX_GROUP_NAME).join("");
}

/// 名录：先用上次读到的，同时向服务器取最新的
const directories = new Map<string, { version:number; people: TeamPerson[]; at: number }>();

export function useTeamPeople(orgId: string | null, enabled = true) {
  const version=useStore(s=>s.configVersion);
  const key = `${auth.userId ?? ""}:${orgId ?? ""}`;
  const cache=()=>directories.get(key)?.version===version?directories.get(key):undefined;
  const [state, setState] = useState<{ key: string; people: TeamPerson[]; loading: boolean; error: string }>(
    () => ({ key, people: cache()?.people ?? [], loading: true, error: "" }));
  useEffect(() => {
    if (!orgId || !enabled) return;
    const cached = cache();
    setState({ key, people: cached?.people ?? [], loading: !cached, error: "" });
    if (cached && Date.now() - cached.at < 15_000) return;
    const c = new AbortController();
    Promise.all([
      Orgs.members(orgId, false, c.signal),
      Orgs.groups(orgId, c.signal).catch(() => [] as OrgGroup[]),
      Orgs.assistants(orgId, c.signal).catch(() => null),
    ]).then(([m, g, a]) => {
      if (c.signal.aborted) return;
      const people = teamPeople(m, g, a);
      directories.set(key, { version, people, at: Date.now() });
      setState({ key, people, loading: false, error: "" });
    }).catch(e => {
      if (!c.signal.aborted) setState(s => ({ ...s, loading: false, error: errorText(e) }));
    });
    return () => c.abort();
  }, [orgId, key, enabled, version]);
  return state.key === key ? state : { key, people: [] as TeamPerson[], loading: true, error: "" };
}

/// 和这个人（或助手）的私聊：有就打开，没有就建
export async function openDirectChat(orgId: string, actorId: string, forCall=false): Promise<ImChannelSummary> {
  const uid = actorUserId(actorId);
  const { channel } = uid ? await ImAPI.createDm(orgId, uid, forCall) : await ImAPI.createActorDm(orgId, actorId);
  useImStore.getState().upsertChannel(channel);
  return channel;
}

export function PersonAvatar({ person, online, self }: { person: Pick<TeamPerson, "actorId" | "name" | "bot">; online?: boolean; self?: boolean }) {
  return (
    <span className={`team-ch-avatar ${person.bot ? "ai" : self ? "self" : avatarTone(person.actorId)}`}>
      {person.bot ? <Bot size={14} /> : <span aria-hidden>{avatarLetter(person.name)}</span>}
      {online && <i className="team-online-dot" title={t("在线")} />}
    </span>
  );
}

/// 一行人名：头像、名字、部门，搜索结果和选人列表共用
export function PersonRow({ person, online, self, mine, active, onClick, onHover, disabled, trailing, option, selected }: {
  /** self：打开和自己的聊天；mine：名单里标出这是自己 */
  person: TeamPerson; online?: boolean; self?: boolean; mine?: boolean; active?: boolean; disabled?: boolean;
  onClick: () => void; onHover?: () => void; trailing?: ReactNode; option?: boolean; selected?: boolean;
}) {
  return (
    <button type="button" className={`team-ch-row team-person ${active ? "cursor" : ""}`} disabled={disabled} onClick={onClick} onMouseMove={onHover}
      {...(option ? { role: "option", "aria-selected": !!selected } : {})}>
      <PersonAvatar person={person} online={online} self={self} />
      <span className="team-ch-body">
        <span className="team-ch-top">
          <span className="team-ch-name">{person.name}</span>
          {(self || mine) && <span className="team-self-tag">{t("我")}</span>}
          {person.role && person.role !== "member" && <span className="team-self-tag">{memberRole(person.role)}</span>}
          {person.bot && <span className="team-ai-tag">AI</span>}
        </span>
        {(self || person.detail) && <span className="team-ch-sub"><span className="team-ch-preview">{self ? t("给自己发消息、草稿与文件") : person.detail}</span></span>}
      </span>
      {trailing}
    </button>
  );
}

/// 选人框：上面是已选的人和搜索框，下面是名单。打字过滤，↑↓ 移动，回车选中，退格去掉最后一个
function PeoplePicker({ people, picked, locked, onChange, onSubmit, busy, loading, onSelf }: {
  people: TeamPerson[]; picked: TeamPerson[]; locked?: Set<string>;
  onChange: (next: TeamPerson[]) => void; onSubmit: () => void; busy: boolean; loading: boolean;
  /** 给出时，名单第一行是「自己」，点了直接打开和自己的聊天 */
  onSelf?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const online = useImStore(s => s.onlineUserIds);
  const onlineSet = useMemo(() => new Set(online), [online]);
  const pickedIds = new Set(picked.map(p => p.actorId));
  const shown = matchPeople(people, query);
  const self: TeamPerson | null = onSelf && !picked.length && auth.userId
    ? { actorId: userActor(auth.userId), userId: auth.userId, name: selfDisplayName(), detail: "", bot: false,
        search: `${selfDisplayName()} ${t("我")} ${auth.userId}`.toLowerCase() }
    : null;
  const rows = [...(self && matchPeople([self], query).length ? [self] : []), ...shown];
  const at = Math.min(cursor, rows.length - 1);

  const toggle = (p: TeamPerson) => {
    if (busy || locked?.has(p.actorId)) return;
    if (p === self) { onSelf?.(); return; }
    onChange(pickedIds.has(p.actorId) ? picked.filter(x => x.actorId !== p.actorId) : [...picked, p]);
    setQuery("");
    setCursor(0);
    input.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // 输入法选字时的回车、方向键不算（WebKit 在选字结束后才发 keyCode 229 的回车）
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      const next = (at + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length;
      setCursor(next);
      list.current?.children[next]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      // 选好了人、搜索框是空的：回车就是确定
      if (!query.trim() && picked.length) onSubmit();
      else if (rows[at]) toggle(rows[at]);
    } else if (e.key === "Backspace" && !query && picked.length) {
      const last = picked[picked.length - 1];
      if (!locked?.has(last.actorId)) onChange(picked.slice(0, -1));
    }
  };

  return (
    <>
      <div className="team-pick-box" onClick={() => input.current?.focus()}>
        <Search size={15} aria-hidden />
        {picked.map(p => (
          <span key={p.actorId} className="team-pick-chip">
            {p.name}
            {!locked?.has(p.actorId) && (
              <button type="button" aria-label={t("移除 {name}", { name: p.name })} onClick={e => { e.stopPropagation(); toggle(p); }}><X size={12} /></button>
            )}
          </span>
        ))}
        <input ref={input} value={query} autoFocus autoComplete="off" aria-label={t("搜索同事、部门或助手")}
          placeholder={picked.length ? "" : t("搜索同事、部门或助手")}
          onChange={e => { setQuery(e.target.value); setCursor(0); }} onKeyDown={onKeyDown} />
      </div>
      <div className="team-pick-list" role="listbox" aria-multiselectable="true" aria-label={t("选择成员")} ref={list}>
        {rows.map((p, i) => (
          <PersonRow key={p.actorId} person={p} self={p === self} online={!!p.userId && onlineSet.has(p.userId)} option
            active={i === at} selected={pickedIds.has(p.actorId)} disabled={busy || locked?.has(p.actorId)}
            onHover={() => { if (i !== at) setCursor(i); }} onClick={() => toggle(p)}
            trailing={p === self ? undefined : <span className={`team-pick-check ${pickedIds.has(p.actorId) ? "on" : ""}`} aria-hidden>{pickedIds.has(p.actorId) && <Check size={12} />}</span>} />
        ))}
        {!rows.length && <p className="hint team-pick-empty">{loading ? t("正在加载…") : query.trim() ? t("没有匹配的同事或助手") : t("组织里还没有其他成员")}</p>}
      </div>
    </>
  );
}

/// 发起聊天：选一个人打开私聊，选多个人建群。
/// group：从「新建群聊」打开，一个人也建群；withPeople：从私聊里「添加成员」打开，带上对方，另建一个群
export function StartChatModal({ orgId, group = false, withPeople = [], onClose, onCreated }: {
  orgId: string; group?: boolean; withPeople?: TeamPerson[]; onClose: () => void; onCreated: (ch: ImChannelSummary) => void;
}) {
  const { people, loading, error } = useTeamPeople(orgId);
  const [picked, setPicked] = useState<TeamPerson[]>(withPeople);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const fromDm = withPeople.length > 0;
  const locked = useMemo(() => new Set(withPeople.map(p => p.actorId)), [withPeople]);
  const candidates = useMemo(() => people.filter(p => p.userId !== auth.userId && !p.sample), [people]);
  const asGroup = group || fromDm || picked.length > 1;
  const ready = picked.length > (fromDm ? withPeople.length : 0);
  // 群名大家看到的一样，所以自己也用名录里的名字，不写「自己」
  const me = people.find(p => p.userId === auth.userId)?.name;
  const autoName = defaultGroupName([...(me ? [me] : []), ...picked.map(p => p.name)]);

  const run = async (make: () => Promise<ImChannelSummary>) => {
    if (busy) return;
    setBusy(true); setErr("");
    try { onCreated(await make()); }
    catch (e) { setErr(errorText(e)); setBusy(false); }
  };
  const submit = () => {
    if (!ready) return;
    void run(async () => {
      if (!asGroup) return openDirectChat(orgId, picked[0].actorId);
      const { channel } = await ImAPI.createGroup(orgId, name.trim() || autoName,
        picked.flatMap(p => p.userId ? [p.userId] : []), picked.filter(p => p.bot).map(p => p.actorId));
      return channel;
    });
  };

  return (
    <Modal title={fromDm ? t("添加成员，新建群聊") : group ? t("新建群聊") : t("发起聊天")} onClose={() => { if (!busy) onClose(); }} actions={<>
      <button className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || !ready} onClick={submit}>
        {asGroup && ready ? t("创建群聊（{n} 人）", { n: picked.length + 1 }) : asGroup ? t("创建群聊") : t("开始聊天")}
      </button>
    </>}>
      {fromDm && <p className="hint team-pick-note">{t("会新建一个群聊，你们之前的私聊记录不会带进去。")}</p>}
      <PeoplePicker people={candidates} picked={picked} locked={locked} onChange={setPicked} onSubmit={submit} busy={busy} loading={loading}
        onSelf={group || fromDm ? undefined : () => void run(() => openDirectChat(orgId, userActor(auth.userId!)))} />
      {asGroup && ready && (
        <label className="field team-pick-name">
          <span>{t("群名称（可以不填）")}</span>
          <input className="input" maxLength={IM_MAX_GROUP_NAME} value={name} onChange={e => setName(e.target.value)} placeholder={autoName}
            onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(); } }} />
        </label>
      )}
      {(err || error) && <p role="alert" className="error-text">{err || error}</p>}
    </Modal>
  );
}

/// 拉人入群
export function InviteModal({ orgId, channel, memberIds, onClose, onDone }: {
  orgId: string; channel: ImChannelSummary; memberIds: Set<string>; onClose: () => void; onDone: () => void;
}) {
  const { people, loading, error } = useTeamPeople(orgId);
  const [picked, setPicked] = useState<TeamPerson[]>([]);
  const [showHistory, setShowHistory] = useState(true); // D7 默认勾选
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // 部门群的同事跟着部门走，只能拉助手
  const candidates = useMemo(() => people.filter(p => !memberIds.has(p.actorId) && !p.sample && (p.bot || channel.kind === "group")), [people, memberIds, channel.kind]);
  const submit = async () => {
    if (!picked.length || busy) return;
    setBusy(true); setErr("");
    try {
      await ImAPI.addMembers(orgId, channel.id, picked.flatMap(p => p.userId ? [p.userId] : []), showHistory, picked.filter(p => p.bot).map(p => p.actorId));
      await useImStore.getState().openChannel(orgId, channel.id);
      onDone();
    } catch (e) { setErr(errorText(e)); setBusy(false); }
  };
  return (
    <Modal title={channel.kind === "dept" ? t("邀请助手") : t("邀请成员与助手")} onClose={() => { if (!busy) onClose(); }} actions={<>
      <button className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || !picked.length} onClick={() => void submit()}>{t("确认邀请")}</button>
    </>}>
      <PeoplePicker people={candidates} picked={picked} onChange={setPicked} onSubmit={() => void submit()} busy={busy} loading={loading} />
      {channel.kind === "group" && (
        <label className="team-modal-check">
          <input type="checkbox" checked={showHistory} onChange={e => setShowHistory(e.target.checked)} />
          <span>{t("允许新成员查看历史消息")}</span>
        </label>
      )}
      {(err || error) && <p role="alert" className="error-text">{err || error}</p>}
    </Modal>
  );
}

/// 名片：点消息里的头像、通讯录里的人时打开，看是谁，直接发消息或呼叫
export function PersonCard({ orgId, person, known: given, readOnly, onClose, onChat, onCall, onDetails }: {
  orgId: string; person: { actorId: string; name: string }; known?: TeamPerson; readOnly?: boolean; onClose: () => void;
  onChat: () => void; onCall: (video: boolean) => void;
  /** 管理员：看成员详情、改访问组 */
  onDetails?: () => void;
}) {
  const { people } = useTeamPeople(orgId, !given);
  const bot = isBotActor(person.actorId);
  const uid = actorUserId(person.actorId);
  const self = !!uid && uid === auth.userId;
  const online = useImStore(s => !!uid && s.onlineUserIds.includes(uid));
  const known = given ?? people.find(p => p.actorId === person.actorId);
  return (
    <Modal title={bot ? t("助手名片") : t("成员名片")} closeButton onClose={onClose}>
      <div className="person-card">
        <span className={`person-card-avatar ${bot ? "ai" : avatarTone(person.actorId)}`}>{bot ? <Bot size={26} /> : avatarLetter(person.name)}</span>
        <div className="person-card-info">
          <strong>{person.name}</strong>
          {bot ? <span className="team-ai-tag">AI</span> : known?.sample ? <span>{t("示例成员")}</span>
            : <span className={online ? "on" : ""}><i />{online ? t("在线") : t("离线")}</span>}
        </div>
      </div>
      {bot ? known?.detail && <p className="person-card-note">{known.detail}</p> : known && (
        <dl className="person-card-facts">
          {!!known.depts?.length && <div><dt>{t("部门")}</dt><dd>{known.depts.join(t("、"))}</dd></div>}
          {known.email && <div><dt>{t("邮箱")}</dt><dd><a href={`mailto:${known.email}`}>{known.email}</a></dd></div>}
          {known.role && <div><dt>{t("角色")}</dt><dd>{memberRole(known.role)}</dd></div>}
        </dl>
      )}
      {!readOnly && !known?.sample && (
        <div className="person-card-actions">
          {uid && !self && !bot
            ? <PeerActions key={orgId+":"+uid} org={orgId} peer={uid} onChat={onChat} onCall={onCall}/>
            : <button className="btn primary" onClick={onChat}><MessageSquare size={18} />{self ? t("给自己发消息") : t("发消息")}</button>}
        </div>
      )}
      {known?.sample && <p className="person-card-note">{t("示例成员仅供演示，不能聊天。")}</p>}
      {onDetails && <button className="btn ghost person-card-more" onClick={onDetails}><UserCog size={16} />{t("成员详情与访问组")}</button>}
    </Modal>
  );
}
