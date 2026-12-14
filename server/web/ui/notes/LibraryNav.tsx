import { LibraryMatches } from "./LibrarySearch";
import { useState, useEffect, useMemo } from "react";
import { Link, useLocation } from "wouter";
import { Plus, Table2, Search, X } from "lucide-react";
import { auth } from "../../lib/api";
import { t } from "../../lib/i18n";
import { useNotes, type NoteMeta } from "../../lib/notes";
import { Tables, useTablesVersion, type TableMeta } from "../../lib/tables";
import { useSidebar } from "../../lib/sidebar";
import { LibraryTabs } from "./LibraryTabs";
import { useLibraryTab } from "../../lib/libraryNavigation";
import { CompanyNav, LibraryFolder, TagFolder } from "../Enterprise";
import { HomeTree, KnowledgeTree, UnfiledTree } from "./Tree";
import { TagsPanel } from "./Templates";
import { documentsOnly, useSpecialFolders } from "./special";
import { KnowledgeShortcuts } from "./KnowledgeShortcuts";

export function LibraryNav({
  sidebar = false,
  activeId,
  showSpaces = true,
  tag,
  onTag,
}: {
  sidebar?: boolean;
  activeId?: string;
  showSpaces?: boolean;
  tag?: string | null;
  onTag?: (tag: string | null) => void;
}) {
  const tab = useLibraryTab();
  const [location] = useLocation();
  const [query, search] = useState("");
  const filter = query.trim();
  return (
    <div className={(sidebar ? "side-kb " : "") + "library-nav"}>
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
      {filter ? (
        <>
          <KnowledgeTree activeId={activeId} query={filter} />
          <LibraryMatches query={filter} />
        </>
      ) : (
        <>
          {sidebar ? <LibraryTabs /> : <div className="library-switcher"><LibraryTabs /></div>}
          <LibraryFolder
            folderKey="personal"
            name={t("个人知识库")}
            storage={auth.localLibrary ? "本机" : "网络"}
            initial
            shortcuts={<KnowledgeShortcuts />}
          >
            {tab === "files" ? (
              <>
                {sidebar ? <KnowledgeTree activeId={activeId} /> : <MobileFiles />}
                {!sidebar && auth.localLibrary && (
                  <p className="hint">{t("保存在此浏览器。清除网站数据前请导出重要文件。")}</p>
                )}
              </>
            ) : tab === "tables" ? (
              <SideTables location={location} />
            ) : (
              <PersonalTags {...{ activeId, tag, onTag }} />
            )}
          </LibraryFolder>
          {showSpaces && <CompanyNav tab={tab} />}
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
  return (
    <>
      <HomeTree notes={notes} />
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
