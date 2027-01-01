import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronRight, Network, Pencil, Users } from "lucide-react";
import { Orgs, type OrgMember, type OrgGroup } from "../lib/orgs";
import { locale, t } from "../lib/i18n";
import { Modal, errorText } from "./common";
import { accessGroups } from "../lib/accessGroups";
import { RosterEditor } from "./RosterEditor";
import "./member-tree.css";

type Group = Pick<OrgGroup, "id" | "name" | "parent">;
type Directory = { members: OrgMember[]; groups: Group[] };
export type Branch = {
  id: string;
  name: string;
  children: Branch[];
  direct: OrgMember[];
  people: Set<string>;
};

export function memberRole(role: OrgMember["role"]) {
  return role === "owner" ? t("所有者") : role === "admin" ? t("管理员") : t("普通成员");
}

function displayName(m: OrgMember) {
  return m.name || m.email || m.userId;
}

export function directoryTree({ members, groups }: Directory) {
  const branch = (id: string, name: string): Branch => ({ id, name, children: [], direct: [], people: new Set() });
  const roots: Branch[] = [];
  const nodes = new Map(groups.map(g => [g.id, branch(g.id, g.name)]));
  const parents = new Map<string, Branch>();
  for (const g of groups) {
    const node = nodes.get(g.id)!;
    const parent = g.parent && nodes.get(g.parent);
    let ancestor = parent || undefined;
    while (ancestor && ancestor !== node) ancestor = parents.get(ancestor.id);
    if (parent && !ancestor) {
      parents.set(node.id, parent);
      parent.children.push(node);
    } else roots.push(node);
  }
  const unassigned = branch("", t("未分配部门"));
  const paths = new Map<string, string[]>();
  for (const m of members) {
    const assigned = m.groups.map(id => nodes.get(id)).filter(g => !!g);
    if (!assigned.length) assigned.push(unassigned);
    paths.set(m.userId, assigned.map(node => {
      node.direct.push(m);
      const path = [];
      for (let n: Branch | undefined = node; n; n = parents.get(n.id)) {
        n.people.add(m.userId);
        path.unshift(n.name);
      }
      return path.join(" / ");
    }));
  }
  if (unassigned.direct.length) roots.push(unassigned);
  return { roots, paths, ids: [...nodes.keys(), ""] };
}

type Props = Directory & {
  access?: { endpoint: string; saved: () => void };
  me?: string;
  controls?: (m: OrgMember) => ReactNode;
  edit?: (id: string) => void;
};

export function MemberTree({ members, groups, me, controls, edit, access }: Props) {
  const { roots, paths, ids } = useMemo(() => directoryTree({ members, groups }), [members, groups]);
  const [open, setOpen] = useState(() => new Set(members.length <= 20 ? roots.filter(g => g.people.size).map(g => g.id) : [""]));
  const [query, search] = useState("");
  const [selected, select] = useState<string>();
  const person = members.find(m => m.userId === selected);
  const needle = query.trim().toLowerCase();
  const matches = needle ? members.filter(m =>
    [m.name, m.email, m.userId, ...paths.get(m.userId)!].join(" ").toLowerCase().includes(needle)
  ) : [];
  const expanded = roots.some(g => open.has(g.id));
  function member(m: OrgMember) {
    const subtitle = needle ? paths.get(m.userId)!.join(" · ")
      : (m.name && m.email) || (!controls && memberRole(m.role));
    return <div key={m.userId} className="mt-person">
      <button className="mt-name" onClick={() => select(m.userId)}>
        <span className="mt-avatar" aria-hidden="true">{Array.from(displayName(m))[0]}</span>
        <span className="mt-label"><b>{displayName(m)}</b>
          {m.userId === me && <span className="chip">{t("你")}</span>}
          {subtitle && <small>{subtitle}</small>}
        </span>
        <ChevronRight size={15}/>
      </button>
      {controls?.(m)}
      {edit && <button className="icon-btn roster-edit" aria-label={t("编辑")+" "+displayName(m)}
        onClick={() => edit(m.userId)}><Pencil size={15}/></button>}
    </div>;
  }
  function department(g: Branch, depth: number): ReactNode {
    const visible = open.has(g.id);
    return <div key={g.id}>
      <button className="mt-group" aria-expanded={visible} onClick={() => {
        const next = new Set(open);
        if (visible) next.delete(g.id); else next.add(g.id);
        setOpen(next);
      }}>
        <ChevronRight size={16}/>
        {depth ? <Users size={17}/> : <Network size={17}/>}
        <b>{g.name}</b><span>{g.people.size}</span>
      </button>
      {visible && <div className={depth < 4 ? "mt-children" : undefined}>
        {g.children.map(child => department(child, depth + 1))}
        {g.direct.map(member)}
        {!g.children.length && !g.direct.length && <p className="muted">{t("没有成员")}</p>}
      </div>}
    </div>;
  }
  return <div className="member-tree">
    <div className="mt-tools">
      <input className="input" type="search" aria-label={t("搜索成员或部门")} placeholder={t("搜索成员或部门")}
        value={query} onChange={e => search(e.target.value)}/>
      {!needle && !!roots.length && <button className="btn sm ghost" onClick={() => setOpen(new Set(expanded ? [] : ids))}>
        {expanded ? t("全部收起") : t("全部展开")}
      </button>}
    </div>
    {needle ? matches.length ? matches.map(member) : <p className="muted">{t("无匹配结果")}</p>
      : roots.map(g => department(g, 0))}
    {person && <MemberDetails member={person} paths={paths.get(person.userId)!} close={() => select(undefined)} groups={groups} access={access}/>}
  </div>;
}

export function MemberDetails({ member: m, paths, close, groups, access, children }: {
  member: OrgMember; paths: string[]; close: () => void; groups: Group[]; access?: Props["access"]; children?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const effective = accessGroups(groups, new Set(m.groups));
  if (editing && access) return <RosterEditor access endpoint={access.endpoint} kind="people" id={m.userId}
    close={() => setEditing(false)} saved={() => { setEditing(false); access.saved(); }}/>;
  return <Modal title={t("成员详情")} onClose={close} actions={<>
    <button className="btn" onClick={close}>{t("关闭")}</button>
    {access && <button className="btn primary" onClick={() => setEditing(true)}>
      <Pencil size={15}/>{t("编辑访问组")}
    </button>}
  </>}>
    <div className="modal-scroll mt-profile">
      <div className="mt-identity">
        <span className="mt-avatar" aria-hidden="true">{Array.from(displayName(m))[0]}</span>
        <strong>{displayName(m)}</strong>
        {m.sample && <span className="chip">{t("示例成员")}</span>}
      </div>
      <dl>
        <dt>{t("角色")}</dt><dd>{memberRole(m.role)}</dd>
        <dt>{t("所属部门")}</dt><dd>{paths.map((path,i) => <div key={i}>{path}</div>)}</dd>
        {m.email && <><dt>{t("邮箱地址")}</dt><dd>{m.email}</dd></>}
        <dt>{t("用户 ID")}</dt><dd>{m.userId}</dd>
        <dt>{t("加入时间")}</dt><dd>{new Date(m.joined).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</dd>
      </dl>
      <section className="mt-access" aria-label={t("访问组")}>
        <b>{t("访问组")} · {effective.length}</b>
        {effective.map(g => <div key={g.id}>
          <span>{g.name}</span>
          {g.direct && <span className="chip accent">{t("直接加入")}</span>}
          {g.inherited && <span className="chip">{t("继承")}</span>}
        </div>)}
        {!effective.length && <p className="hint">{t("暂无访问组")}</p>}
      </section>
      {children}
    </div>
  </Modal>;
}

// Use the whole roster, independent of the sheet's page, filters and hidden columns.
export function SheetMembers({ org, revision, edit, onSaved, selected, close, children }: {
  org: string; revision: string; edit?: Props["edit"]; onSaved: () => void; selected?: string; close: () => void; children?: ReactNode;
}) {
  const [data, setData] = useState<Directory>();
  const [error, fail] = useState("");
  const [retry, reload] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    fail("");
    Promise.all([Orgs.members(org, false, c.signal), Orgs.groups(org, c.signal)])
      .then(([members, groups]) => { if (!c.signal.aborted) setData({ members, groups }); })
      .catch(e => { if (!c.signal.aborted) { setData(undefined); fail(errorText(e)); } });
    return () => c.abort();
  }, [org, revision, retry]);
  const access = edit ? {
    endpoint: "/o/" + encodeURIComponent(org) + "/spaces/directory",
    saved: () => { reload(r => r+1); onSaved(); },
  } : undefined;
  if (data && !selected) return <MemberTree {...data} edit={edit} access={access}/>;
  const m = data?.members.find(m => m.userId === selected);
  if (data && m) return <MemberDetails member={m} paths={directoryTree(data).paths.get(m.userId)!}
    close={close} groups={data.groups} access={access}>{children}</MemberDetails>;
  const status = error ? <p role="alert">{error} <button className="btn sm" onClick={() => reload(r => r+1)}>{t("重试")}</button></p>
    : data ? t("成员或部门已不存在") : t("正在加载…");
  return selected ? <Modal title={t("成员详情")} onClose={close} actions={<button className="btn" onClick={close}>{t("关闭")}</button>}>{status}</Modal> : status;
}
