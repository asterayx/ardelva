import { useLocation } from "wouter";
import { t } from "../lib/i18n";

export type TeamSection = "messages" | "forum" | "contacts" | "admin";

export function teamPath(id: string, section: TeamSection = "messages") {
  return "/team/" + encodeURIComponent(id) + (section === "messages" ? "" : "/" + section);
}

export function TeamTabs({ orgId, section, mobile = false }: {orgId:string; section:TeamSection; mobile?:boolean}) {
  const [, navigate] = useLocation();
  const tab = (key: TeamSection, title: string) =>
    <button type="button" className={key === section ? "on" : ""} aria-current={key === section ? "page" : undefined}
      onClick={() => navigate(teamPath(orgId,key))}>{title}</button>;
  return <nav className={"segmented team-side-tabs" + (mobile ? " team-small-tabs" : "")} aria-label={t("团队导航")}>
    {tab("messages", t("消息"))}
    {tab("forum", t("论坛"))}
    {tab("contacts", t("通讯录"))}
  </nav>;
}

export type TeamScope = { orgId: string; orgName: string; orgs: {id:string;name:string}[] };

export function TeamTitle({ orgId, orgName, orgs, section }: TeamScope & {section:TeamSection}) {
  const [, navigate] = useLocation();
  return orgs.length === 1 ? orgName : <>
    <select className="select team-org-select mobile-only" aria-label={t("选择组织")} value={orgId}
      onChange={e => navigate(teamPath(e.target.value, section))}>
      {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
    </select>
    <span className="team-desktop-only">{orgName}</span>
  </>;
}
