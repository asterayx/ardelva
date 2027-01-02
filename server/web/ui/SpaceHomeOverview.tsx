import type { ReactNode } from "react";
import {
  ArrowRight, BookOpen, CalendarDays, ChevronRight, Clock, FileText, Folder,
  ListTodo, MessagesSquare, Brain, Paperclip, SearchCheck, Table2,
} from "lucide-react";
import { lang, locale, t } from "../lib/i18n";
import { formatTime } from "./common";
import { NoteIcon } from "./notes/NoteIcon";
import type { Item, SpaceOverview, SpaceSearchStats, SpaceTopic } from "../../src/org/spaceTypes";

const kindIcons = {
  note: FileText,
  file: Paperclip,
  table: Table2,
  chat: MessagesSquare,
  memory: Brain,
  task: ListTodo,
  meeting: CalendarDays,
};

const topicSort = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" }).compare;

function parseTopicName(raw: string): { code: string | null; label: string } {
  const m = /^(\d{1,3})(?:\.\s*|\s+|[-_]\s*)(.+)$/.exec(raw.trim());
  if (!m) return { code: null, label: raw };
  return { code: m[1].padStart(2, "0"), label: m[2].trim() };
}

function cleanDocumentLabel(title: string): { topic: string | null; name: string } {
  const idx = title.indexOf("/");
  const topic = idx > 0 ? parseTopicName(title.slice(0, idx)).label : null;
  const leaf = title.slice(title.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  return { topic, name: leaf || title };
}

function formatFreshness(ts: number): string {
  const now = new Date();
  const d = new Date(ts);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startDate = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startToday - startDate) / 86400_000);
  if (days <= 0) return t("今天");
  if (days === 1) return t("昨天");
  if (days < 30) return t("{n} 天前", { n: days });
  return d.toLocaleDateString(
    locale,
    d.getFullYear() === now.getFullYear()
      ? { month: "short", day: "numeric" }
      : { year: "numeric", month: "short", day: "numeric" },
  );
}

function isReadmeLike(title: string, spaceName: string, home?: boolean): boolean {
  if (home) return true;
  const lower = title.toLowerCase();
  return lower === "readme.md" || lower.endsWith("/readme.md") || lower === (spaceName + ".md").toLowerCase();
}

function deriveOverview(items: Item[], spaceName: string): SpaceOverview {
  const since30d = Date.now() - 30 * 86400_000;
  let notes = 0, tables = 0, files = 0, recent30d = 0;
  let updated: number | null = null;
  const folderMap = new Map<string, SpaceTopic>();
  for (const item of items) {
    if (item.kind === "table") tables++;
    else if (item.kind === "file") files++;
    else notes++;
    if (item.modified >= since30d) recent30d++;
    if (updated === null || item.modified > updated) updated = item.modified;
    const slash = item.title.indexOf("/");
    if (slash > 0) {
      const name = item.title.slice(0, slash);
      const rest = item.title.slice(slash + 1).toLowerCase();
      const prev = folderMap.get(name);
      if (prev) {
        prev.count++;
        if (item.modified > prev.updated) prev.updated = item.modified;
        if (rest === "readme.md" && !prev.readmeId) prev.readmeId = item.id;
      } else {
        folderMap.set(name, {
          name,
          count: 1,
          updated: item.modified,
          ...(rest === "readme.md" ? { readmeId: item.id } : {}),
        });
      }
    }
  }
  const topics = [...folderMap.values()].sort((a, b) => topicSort(a.name, b.name));
  const recentItems = items
    .filter((i) => !isReadmeLike(i.title, spaceName, i.home))
    .slice()
    .sort((a, b) => b.modified - a.modified)
    .slice(0, 6);
  return { notes, tables, files, recent30d, updated, topics, recentItems };
}

function formatSearchMetric(search?: SpaceSearchStats): {
  value: string;
  detail: string;
  tone: "ok" | "accent" | "warn" | "muted";
} {
  if (!search || search.eligible === 0) {
    return { value: "—", detail: t("暂无可检索文档"), tone: "muted" };
  }
  const vectorTarget = Math.max(0, search.eligible - search.lexical);
  const pipeline = search.rerank ? t("全文 · 向量 · 重排") : t("全文 · 向量");
  if (search.indexed && search.vectorModel && vectorTarget > 0) {
    const pct = Math.min(100, Math.floor((100 * search.ready) / vectorTarget));
    if (search.failed > 0) {
      return {
        value: pct + "%",
        detail: t("{n} 篇索引失败 · {ready}/{total} 已就绪", { n: search.failed, ready: search.ready, total: vectorTarget }),
        tone: "warn",
      };
    }
    if (search.pending > 0) {
      return {
        value: pct + "%",
        detail: t("{n} 篇索引中 · {mode}", { n: search.pending, mode: pipeline }),
        tone: "accent",
      };
    }
    return {
      value: "100%",
      detail: search.lexical > 0
        ? t("{mode} · {n} 仅全文", { mode: pipeline, n: search.lexical })
        : pipeline,
      tone: "ok",
    };
  }
  if (search.indexed && search.vectorModel && vectorTarget === 0 && search.lexical > 0) {
    return {
      value: t("仅全文"),
      detail: t("{n} 篇仅全文检索", { n: search.lexical }),
      tone: "muted",
    };
  }
  return {
    value: search.rerank ? t("全文 · 重排") : t("仅全文"),
    detail: t("未配置向量模型"),
    tone: "muted",
  };
}

export function normalizeOverview(
  serverOverview: Partial<SpaceOverview> | undefined,
  documents: Item[],
  spaceName: string,
): SpaceOverview {
  const derived = deriveOverview(documents, spaceName);
  if (!serverOverview) return derived;
  return {
    notes: typeof serverOverview.notes === "number" ? serverOverview.notes : derived.notes,
    tables: typeof serverOverview.tables === "number" ? serverOverview.tables : derived.tables,
    files: typeof serverOverview.files === "number" ? serverOverview.files : derived.files,
    recent30d: typeof serverOverview.recent30d === "number" ? serverOverview.recent30d : derived.recent30d,
    updated: serverOverview.updated !== undefined ? serverOverview.updated : derived.updated,
    topics: Array.isArray(serverOverview.topics) ? serverOverview.topics : derived.topics,
    ...(serverOverview.home ? { home: serverOverview.home } : {}),
    recentItems: Array.isArray(serverOverview.recentItems) ? serverOverview.recentItems : derived.recentItems,
  };
}

export function SpaceHomeOverview({
  spaceName,
  curated,
  overview: serverOverview,
  search,
  documents,
  tagCount,
  subspaceCount,
  readme,
  onOpenItem,
  onOpenDirectory,
}: {
  spaceName: string;
  curated: boolean;
  overview?: Partial<SpaceOverview>;
  search?: SpaceSearchStats;
  documents: Item[];
  tagCount: number;
  subspaceCount: number;
  readme?: ReactNode;
  onOpenItem: (id: string) => void;
  onOpenDirectory: (folder?: string) => void;
}) {
  const overview = normalizeOverview(serverOverview, documents, spaceName);
  const totalDocs = overview.notes + overview.tables + overview.files;
  const docParts = [
    overview.notes > 0 ? t("{n} 笔记", { n: overview.notes }) : null,
    overview.tables > 0 ? t("{n} 表格", { n: overview.tables }) : null,
    overview.files > 0 ? t("{n} 附件", { n: overview.files }) : null,
  ].filter(Boolean) as string[];
  const docSub = search?.passages
    ? [docParts.join(" · ") || t("暂无文档"), t("{n} 个检索段落", { n: search.passages })].join(" · ")
    : docParts.join(" · ") || t("暂无文档");

  const hasTopics = overview.topics.length > 0;
  const secondMetric = hasTopics
    ? {
        label: t("专题分类"),
        value: String(overview.topics.length),
        sub: subspaceCount > 0
          ? t("个顶层目录 · {n} 个子空间", { n: subspaceCount })
          : t("个顶层目录"),
      }
    : tagCount > 0
      ? { label: t("内容标签"), value: String(tagCount), sub: t("个分类标签") }
      : subspaceCount > 0
        ? { label: t("子空间"), value: String(subspaceCount), sub: t("个关联子空间") }
        : { label: t("专题分类"), value: "0", sub: t("按目录组织文档") };

  const freshnessValue = overview.updated ? formatFreshness(overview.updated) : "—";
  const freshnessSub = overview.recent30d > 0
    ? t("近 30 天更新 {n} 篇", { n: overview.recent30d })
    : overview.updated
      ? t("近 30 天无更新")
      : t("暂无更新记录");

  const searchMetric = formatSearchMetric(search);
  const showTopics = hasTopics && (curated || !readme);
  const showRecent = overview.recentItems.length > 0 && (curated || !readme);

  return (
    <div className="space-home">
      {curated && (
        <div className="space-home-intro">
          <div className="space-home-intro-copy">
            <span className="space-home-badge">{t("只读共享")}</span>
            <p>{overview.home?.summary || t("精选知识库仅供成员阅读和提问。模型使用模式由组织管理员设置。")}</p>
          </div>
          {overview.home && (
            <button type="button" className="btn sm ghost space-home-intro-link" onClick={() => onOpenItem(overview.home!.id)}>
              {t("阅读说明")}
              <ArrowRight size={14} />
            </button>
          )}
        </div>
      )}

      <section className="space-kpi-grid" aria-label={t("空间统计")}>
        <div className="space-kpi">
          <span className="space-kpi-label"><BookOpen size={14} aria-hidden />{t("文档总量")}</span>
          <strong className="space-kpi-value">{totalDocs}</strong>
          <small className="space-kpi-sub" title={docSub}>{docSub}</small>
        </div>
        <div className="space-kpi">
          <span className="space-kpi-label"><Folder size={14} aria-hidden />{secondMetric.label}</span>
          <strong className="space-kpi-value">{secondMetric.value}</strong>
          <small className="space-kpi-sub">{secondMetric.sub}</small>
        </div>
        <div className="space-kpi" title={overview.updated ? formatTime(overview.updated) : undefined}>
          <span className="space-kpi-label"><Clock size={14} aria-hidden />{t("最近更新")}</span>
          <strong className="space-kpi-value">{freshnessValue}</strong>
          <small className="space-kpi-sub">{freshnessSub}</small>
        </div>
        <div className={`space-kpi tone-${searchMetric.tone}`}>
          <span className="space-kpi-label"><SearchCheck size={14} aria-hidden />{t("检索就绪")}</span>
          <strong className="space-kpi-value">{searchMetric.value}</strong>
          <small className="space-kpi-sub" title={searchMetric.detail}>{searchMetric.detail}</small>
        </div>
      </section>

      {!curated && readme}

      {showTopics && (
        <section className="space-home-section" aria-label={t("专题导航")}>
          <div className="space-home-section-head">
            <h3>{t("专题导航")}</h3>
            <button type="button" className="btn sm ghost" onClick={() => onOpenDirectory()}>
              {t("查看全部目录")}
              <ArrowRight size={14} />
            </button>
          </div>
          <div className="space-topic-grid">
            {overview.topics.map((topic) => {
              const { code, label } = parseTopicName(topic.name);
              const primary = lang === "zh" && topic.zh ? topic.zh : label;
              const secondary = lang === "zh" && topic.zh ? (topic.example ?? label) : undefined;
              const countLabel = topic.sources
                ? t("{s} 个来源 · {n} 篇", { s: topic.sources, n: topic.count })
                : t("{n} 篇", { n: topic.count });
              return (
                <button
                  type="button"
                  key={topic.name}
                  className="space-topic-card"
                  title={lang === "zh" && topic.zh ? `${topic.zh} · ${label}` : label}
                  onClick={() => (topic.readmeId ? onOpenItem(topic.readmeId) : onOpenDirectory(topic.name))}
                >
                  <div className="space-topic-meta">
                    {code ? <span className="space-topic-code">{code}</span> : <Folder size={14} className="space-topic-ico" aria-hidden />}
                    <span className="space-topic-count">{countLabel}</span>
                  </div>
                  <strong className="space-topic-title">{primary}</strong>
                  {secondary && <span className="space-topic-sub">{secondary}</span>}
                </button>
              );
            })}
          </div>
        </section>
      )}

      {showRecent && (
        <section className="space-home-section" aria-label={t("近期更新")}>
          <div className="space-home-section-head">
            <h3>{t("近期更新")}</h3>
            {!showTopics && (
              <button type="button" className="btn sm ghost" onClick={() => onOpenDirectory()}>
                {t("查看全部目录")}
                <ArrowRight size={14} />
              </button>
            )}
          </div>
          <div className="space-recent-list">
            {overview.recentItems.map((item) => {
              const Icon = kindIcons[item.kind];
              const { topic, name } = cleanDocumentLabel(item.title);
              return (
                <button type="button" key={item.id} className="space-recent-row" onClick={() => onOpenItem(item.id)}>
                  <NoteIcon icon={item.icon} fallback={Icon} size={15} />
                  <span className="space-recent-title">{name}</span>
                  {topic && <span className="space-recent-topic">{topic}</span>}
                  <small className="space-recent-time">{formatTime(item.modified)}</small>
                  <ChevronRight size={14} className="space-recent-arrow" aria-hidden />
                </button>
              );
            })}
          </div>
        </section>
      )}

      {!curated && !readme && !showTopics && !showRecent && (
        <p className="hint space-home-empty">{t("空间首页尚未填写。")}</p>
      )}
    </div>
  );
}
