import { useEffect, useState, type ReactNode } from "react";
import { ArrowUpRight, BookOpen, ChevronRight, FileText, Folder, Library } from "lucide-react";
import { Link, useSearch } from "wouter";
import { api } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { useLibraryFolder } from "../lib/libraryNavigation";
import { useSidebar } from "../lib/sidebar";
import { Modal, errorText } from "./common";
import type { ReadingPack } from "../../src/org/packScope";

type Collection = { org: string; space: string; packs: ReadingPack[] };
type Props = { org?: string; select?: (prefix: string) => void; disabled?: boolean; hideWhenEmpty?: boolean };

let cachedLibraries: Collection[] | undefined;

function usePackLibraries(org?: string, active = true) {
  const [libraries, setLibraries] = useState<Collection[] | undefined>(() =>
    cachedLibraries ? cachedLibraries.filter((l) => !org || l.org === org) : undefined,
  );
  const [error, setError] = useState("");
  useEffect(() => {
    if (!active) return;
    let controller: AbortController | undefined;
    const load = () => {
      if (document.hidden) return;
      controller?.abort();
      const c = (controller = new AbortController());
      api<{ libraries: Collection[] }>("GET", "/skills/knowledge", undefined, { signal: c.signal, cache: "no-store" })
        .then((r) => {
          if (c.signal.aborted) return;
          cachedLibraries = r.libraries;
          setLibraries(r.libraries.filter((l) => !org || l.org === org));
          setError("");
        })
        .catch((e) => {
          if (c.signal.aborted) return;
          cachedLibraries = undefined;
          setError(errorText(e));
        });
    };
    load();
    document.addEventListener("visibilitychange", load);
    return () => {
      controller?.abort();
      document.removeEventListener("visibilitychange", load);
    };
  }, [org, active]);
  return { libraries, error };
}

function Shelf({ org, select, close }: Props & { close: () => void }) {
  const { libraries, error } = usePackLibraries(org, true);
  const [ids, pick] = useState<string[]>([]);
  const packs = libraries?.flatMap((l) => l.packs) ?? [];
  function send(prefix: string) {
    select?.(prefix);
    close();
  }
  return (
    <Modal
      title={t("知识包")}
      onClose={close}
      closeButton
      actions={
        select && (
          <>
            <button className="btn ghost sm" onClick={() => send("")}>
              {t("清除范围")}
            </button>
            <button
              className="btn primary sm"
              disabled={!ids.length}
              onClick={() => send(ids.map((id) => "@" + id).join(" "))}
            >
              {t("使用所选知识包")} · {ids.length}
            </button>
          </>
        )
      }
    >
      {select && (
        <>
          <div className="team-line">
            <button className="btn sm" onClick={() => send(lang === "zh" ? "@个人库" : "@personal")}>
              {t("个人知识库")}
            </button>
            <button className="btn sm" disabled={!packs.length} onClick={() => send(lang === "zh" ? "@公共库" : "@public")}>
              {t("公共知识包")}
            </button>
            <button className="btn sm" disabled={!packs.length} onClick={() => send(lang === "zh" ? "@自动匹配" : "@auto")}>
              {t("自动匹配")}
            </button>
          </div>
          <p className="hint">
            {t("仅本条消息生效。公共范围按组织策略检索，不自动查找个人笔记。自动匹配根据问题关键词选择已安装的包。")}
          </p>
        </>
      )}
      {error ? (
        <p role="alert" className="error-text">
          {error}
        </p>
      ) : !libraries ? (
        <p role="status">{t("正在载入…")}</p>
      ) : !packs.length ? (
        <p className="hint">{t("暂无可访问的知识包，请确认组织成员资格和安装状态。")}</p>
      ) : (
        libraries.map((l) => (
          <div className="pack-shelf" key={l.org}>
            {l.packs.map((p) => {
              const name = lang === "zh" ? p.zh : p.name;
              return (
                <section key={p.id}>
                  <label>
                    {select && (
                      <input
                        type="checkbox"
                        checked={ids.includes(name)}
                        onChange={(e) => pick(e.target.checked ? [...ids, name] : ids.filter((x) => x !== name))}
                      />
                    )}
                    <strong>
                      {p.id} · {name}
                    </strong>
                  </label>
                  {lang === "zh" && <p className="hint">{p.example}</p>}
                  <div className="team-line">
                    {p.entries.map((item) => (
                      <Link
                        key={item.id}
                        className="link-btn"
                        onClick={close}
                        title={item.source + (item.sourceName ? " · " + item.sourceName : "")}
                        href={"/spaces?" + new URLSearchParams({ org: l.org, space: l.space, item: item.id })}
                      >
                        <BookOpen size={14} /> {item.sourceName ? `${item.source} · ${item.sourceName}` : `${item.source} · ${t("阅读")}`}
                      </Link>
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        ))
      )}
    </Modal>
  );
}

export function DailyPacks({ hideWhenEmpty, ...props }: Props) {
  const [open, show] = useState(false);
  const { libraries } = usePackLibraries(props.org, !!hideWhenEmpty);
  if (hideWhenEmpty && !libraries?.some((l) => l.packs.length > 0)) return null;
  return (
    <>
      <button
        type="button"
        disabled={props.disabled}
        className={props.select ? "circle plain" : "btn sm ghost side-packs-btn"}
        title={t("知识包")}
        aria-label={t("知识包")}
        onClick={() => show(true)}
      >
        <Library size={17} />
        {!props.select && t("知识包")}
      </button>
      {open && <Shelf {...props} close={() => show(false)} />}
    </>
  );
}

function PackBranch({
  org,
  space,
  pack,
  activeId,
}: {
  org: string;
  space: string;
  pack: ReadingPack;
  activeId?: string;
}) {
  const label = lang === "zh" ? pack.zh : pack.name;
  const containsActive = pack.readmeId === activeId || pack.entries.some((e) => e.id === activeId);
  const [expanded, setExpanded] = useLibraryFolder("pack/" + org + "/" + pack.id, containsActive);
  useEffect(() => {
    if (containsActive && !expanded) setExpanded(true);
  }, [containsActive]);
  return (
    <div className="library-folder">
      <button
        type="button"
        className={"tree-row dir" + (expanded ? " open" : "")}
        aria-expanded={expanded}
        title={lang === "zh" ? `${pack.id} ${pack.zh} · ${pack.name}` : `${pack.id} ${pack.name}`}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight size={13} className="chev" />
        <span className="pack-nav-code">{pack.id}</span>
        <span className="name">{label}</span>
        <small>{pack.entries.length}</small>
      </button>
      {expanded && (
        <div className="library-children">
          {pack.readmeId && (
            <Link
              className={"tree-row" + (activeId === pack.readmeId ? " active" : "")}
              aria-current={activeId === pack.readmeId ? "page" : undefined}
              href={"/spaces?" + new URLSearchParams({ org, space, item: pack.readmeId })}
            >
              <span className="chev-space" />
              <FileText size={14} />
              <span className="name">{t("专题导览")}</span>
            </Link>
          )}
          {pack.entries.map((entry) => {
            const active = activeId === entry.id;
            const title = entry.sourceName ?? entry.source;
            return (
              <Link
                key={entry.id}
                className={"tree-row" + (active ? " active" : "")}
                aria-current={active ? "page" : undefined}
                title={entry.sourceName ? `${entry.source} · ${entry.sourceName}` : entry.title}
                href={"/spaces?" + new URLSearchParams({ org, space, item: entry.id })}
              >
                <span className="chev-space" />
                <BookOpen size={14} />
                <span className="name">{title}</span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function KnowledgePackSidebar({
  org,
  activeId,
  fallback,
}: {
  org: string;
  activeId?: string;
  fallback: ReactNode;
}) {
  const { libraries, error } = usePackLibraries(org, true);
  const [showRaw, setShowRaw] = useLibraryFolder("pack-raw/" + org, false);
  const locate = useSidebar((s) => s.locate);
  const query = new URLSearchParams(useSearch());
  const currentItem = query.get("item") ?? activeId;
  const lib = libraries?.find((l) => l.org === org);

  useEffect(() => {
    if (locate && locate.key !== "library" && !showRaw) setShowRaw(true);
  }, [locate]);

  if (error) return <>{fallback}</>;
  if (libraries === undefined) return <p className="hint side-empty" role="status">{t("正在加载…")}</p>;
  if (!lib || !lib.packs.length) return <>{fallback}</>;

  const spaceHref = "/spaces?" + new URLSearchParams({ org, space: lib.space });
  return (
    <div className="ent-tree pack-nav">
      <div className="pack-nav-head">
        <Link className="tree-row pack-nav-home" href={spaceHref}>
          <Library size={15} />
          <span className="name">Ardelva Knowledge</span>
          <ArrowUpRight size={14} className="pack-nav-arrow" aria-hidden />
        </Link>
      </div>
      {lib.packs.map((pack) => (
        <PackBranch key={pack.id} org={org} space={lib.space} pack={pack} activeId={currentItem} />
      ))}
      <div className="library-folder pack-raw-section">
        <button
          type="button"
          className={"tree-row dir pack-raw-toggle" + (showRaw ? " open" : "")}
          aria-expanded={showRaw}
          onClick={() => setShowRaw(!showRaw)}
        >
          <ChevronRight size={13} className="chev" />
          <Folder size={14} />
          <span className="name">{t("原始文件目录")}</span>
        </button>
        {showRaw && <div className="pack-raw-body">{fallback}</div>}
      </div>
    </div>
  );
}
