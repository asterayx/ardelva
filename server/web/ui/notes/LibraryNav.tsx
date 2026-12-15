import { LibraryMatches } from "./LibrarySearch";
import { lazy, Suspense, useState, useEffect, useMemo, useRef } from "react";
import { Link, useLocation } from "wouter";
import { ArrowUpRight, ChevronDown, Cloud, HardDrive, Plus, Table2, Search, X } from "lucide-react";
import { auth } from "../../lib/api";
import { t } from "../../lib/i18n";
import { useNotes, type NoteMeta } from "../../lib/notes";
import { Tables, useTablesVersion, type TableMeta } from "../../lib/tables";
import { useSidebar } from "../../lib/sidebar";
import { LibraryTabs } from "./LibraryTabs";
import { chooseLibrary, useLibrarySelection, useLibraryTab } from "../../lib/libraryNavigation";
import { CompanyRooms, TagFolder } from "../Enterprise";
import { HomeTree, KnowledgeTree, UnfiledTree } from "./Tree";
import { TagsPanel } from "./Templates";
import { documentsOnly, useSpecialFolders } from "./special";
import { KnowledgeShortcuts } from "./KnowledgeShortcuts";

const ReplicaStatus = lazy(()=>import("./ReplicaStatus"));

export function LibraryNav({
  sidebar = false,
  activeId,
  tag,
  onTag,
}: {
  sidebar?: boolean;
  activeId?: string;
  tag?: string | null;
  onTag?: (tag: string | null) => void;
}) {
  const tab = useLibraryTab();
  const [location] = useLocation();
  const [query, search] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const locate = useSidebar(s => sidebar ? s.locate : undefined);
  const filter = query.trim();
  const personal = tab === "files" ? (
    sidebar ? <KnowledgeTree activeId={activeId} /> : <MobileFiles />
  ) : tab === "tables" ? (
    <SideTables location={location} />
  ) : (
    <PersonalTags {...{ activeId, tag, onTag }} />
  );
  const { orgs, org, loading, invited } = useLibrarySelection();
  const local = !org && auth.localLibrary;
  const replica = !org && auth.syncedLibrary;
  const Source = local ? HardDrive : Cloud;
  const overview = org ? "/spaces?org=" + org.id : "/spaces";

  useEffect(() => {
    if (!locate || loading) return;
    if (query) { search(""); return; }
    const container = root.current;
    if (!container) return;
    // Space contents arrive asynchronously. Stop watching as soon as the requested row mounts.
    const selector = '[data-tree-key="' + CSS.escape(locate.key) + '"]';
    const find = () => {
      const row = container.querySelector<HTMLElement>(selector);
      if (!row) return;
      observer.disconnect();
      row.scrollIntoView({block:"center"});
      if (!row.classList.contains("active") && !matchMedia("(prefers-reduced-motion: reduce)").matches)
        row.animate([{backgroundColor:"var(--action-bg)"},{backgroundColor:"transparent"}],{duration:900});
      useSidebar.setState({ locate: undefined });
    };
    const observer = new MutationObserver(find);
    observer.observe(container, {childList:true, subtree:true});
    find();
    return () => observer.disconnect();
  }, [locate, loading, query, tab, org?.id]);
  if (loading) return <p className="hint">{t("正在加载…")}</p>;
  return (
    <div ref={root} className={sidebar ? "side-kb library-nav" : "library-nav"}>
      <div className="library-switcher library-root">
        <div data-tree-key="library" className="library-heading">
          <div className="library-choice">
            {replica ? (
              <Suspense fallback={<Cloud size={17} aria-hidden />}><ReplicaStatus indicator /></Suspense>
            ) : <Source size={17} aria-label={local ? t("本机") : t("网络")} />}
            {orgs.length ? (
              <>
                <select aria-label={t("选择知识库")} value={org?.id ?? ""}
                  onChange={e => chooseLibrary(e.target.value)}>
                  <option value="">{t("个人知识库")}</option>
                  {orgs.map(o => <option key={o.id} value={o.id}>
                    {orgs.length === 1 ? t("企业知识库") : o.name}
                  </option>)}
                </select>
                <ChevronDown size={16} aria-hidden />
              </>
            ) : <span>{t("个人知识库")}</span>}
          </div>
          {org && <Link className="folder-overview" href={overview} title={t("空间概览")} aria-label={t("空间概览")}><ArrowUpRight size={17}/></Link>}
          <KnowledgeShortcuts org={org?.id} />
        </div>
        {sidebar && (
          <label className="side-filter">
            <Search size={14} />
            <input
              value={query}
              onChange={(e) => search(e.target.value)}
              placeholder={t("按名字筛选")}
              aria-label={t("按名字筛选")}
              onKeyDown={(e) => {
                if (e.key === "Escape") search("");
              }}
            />
            {query && (
              <button className="icon-btn xs" onClick={() => search("")} aria-label={t("清除")}>
                <X size={13} />
              </button>
            )}
          </label>
        )}
        {replica && <Suspense fallback={null}><ReplicaStatus /></Suspense>}
        {!filter && <LibraryTabs />}
      </div>
      {filter ? (
        <>
          {!org && <KnowledgeTree activeId={activeId} query={filter} />}
          <LibraryMatches key={org?.id ?? ""} org={org?.id} query={filter} />
        </>
      ) : org ? (
        <nav className="ent-nav" aria-label={t("企业知识库")}>
          <CompanyRooms key={org.id} org={org.id} tab={tab} />
        </nav>
      ) : (
        <>
          {sidebar ? <div className="personal-tree">{personal}</div> : personal}
          {!sidebar && tab === "files" && local && <p className="hint">{t("保存在此浏览器。清除网站数据前请导出重要文件。")}</p>}
          {invited && <Link className="btn sm" href="/spaces">{t("组织与邀请")}</Link>}
        </>
      )}
    </div>
  );
}

function usePersonalDocuments() {
  const map = useNotes((s) => s.notes);
  const special = useSpecialFolders();
  const notes = useMemo(() => documentsOnly(Object.values(map), special), [map, special]);
  const loose = notes.filter((n) => !n.deleted && n.kind !== "dir" && !n.path.includes("/"));
  return { notes, loose };
}

function Unfiled({ loose, activeId }: { loose: NoteMeta[]; activeId?: string }) {
  if (!loose.length) return null;
  return (
    <TagFolder id="personal/unfiled" name={t("未归档")} count={loose.length}>
      <UnfiledTree notes={loose} activeId={activeId} />
    </TagFolder>
  );
}

function MobileFiles() {
  const { notes, loose } = usePersonalDocuments();
  const loaded = useNotes(s => s.loaded);
  return (
    <>
      <HomeTree notes={notes} />
      {loaded && !notes.some(n => !n.deleted) && <p className="hint">{t("笔记库还是空的。")}</p>}
      <Unfiled loose={loose} />
    </>
  );
}

export function PersonalTags({
  activeId,
  tag,
  onTag,
}: {
  activeId?: string;
  tag?: string | null;
  onTag?: (tag: string | null) => void;
}) {
  const { notes, loose } = usePersonalDocuments();
  const [selected, select] = useState<string | null>(null);
  const active = tag === undefined ? selected : tag;
  const [, navigate] = useLocation();
  const open = (n: NoteMeta) => {
    useSidebar.getState().setDrawer(false);
    navigate("/notes/" + n.id);
  };

  return (
    <>
      {!active && <Unfiled loose={loose} activeId={activeId} />}
      <TagsPanel
        notes={notes}
        active={active}
        onTag={onTag ?? select}
        onOpen={open}
        activeId={activeId}
        hideEmpty={!!loose.length}
      />
    </>
  );
}

export function SideTables({ location }: { location: string }) {
  const version = useTablesVersion((s) => s.list);
  const [list, setList] = useState<TableMeta[] | null>(null);
  const [, navigate] = useLocation();
  useEffect(() => {
    let live = true;
    Tables.list()
      .then((r) => live && setList(r.tables))
      .catch(() => live && setList([]));
    return () => {
      live = false;
    };
  }, [version]);
  const go = (href: string) => {
    useSidebar.getState().setDrawer(false);
    navigate(href);
  };
  return (
    <div className="side-tables">
      <div className="side-group kb-group kb-group-row">
        <Link href="/tables" className={location === "/tables" ? "active" : ""}>
          {t("表格")}
        </Link>
        <button
          className="icon-btn xs"
          title={t("新建表格")}
          aria-label={t("新建表格")}
          onClick={() => go("/tables?new=1")}
        >
          <Plus size={13} />
        </button>
      </div>
      {list && list.length === 0 && (
        <button className="side-empty kb-empty" onClick={() => go("/tables")}>
          {t("还没有表格")}
        </button>
      )}
      {list?.map((tb) => (
        <Link
          key={tb.id}
          href={`/tables/${tb.id}`}
          className={`kb-link ${location.startsWith(`/tables/${tb.id}`) ? "active" : ""}`}
          title={tb.description || tb.name}
        >
          <Table2 size={14} />
          <span>{tb.name}</span>
        </Link>
      ))}
    </div>
  );
}
