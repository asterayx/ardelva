// 团队一级模块：消息（1:1 / 自聊空间 / 群聊 / 部门群）、通讯录（复用 MemberTree / RosterEditor）与组织管理
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { Link, useLocation, useSearch } from "wouter";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import {
  Archive, ArrowDown, AtSign, BellOff, Bold, Bot, Building2, Check, ChevronDown, ChevronLeft,
  ChevronRight, Code, Copy, Edit3, FolderOpen, Hash, Inbox, Italic, MessageSquare, Paperclip,
  Phone, Pin, Plus, Reply, RotateCcw, Search, Send, Settings, Shield, Smile, Sparkles, Square,
  Trash2, Upload, UserPlus, Users, Video, X,
} from "lucide-react";
import { APIError, auth } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { useStore } from "../lib/store";
import { isAdmin } from "../../src/org/model";
import { IM_MAX_ATTACHMENTS, IM_MAX_FILE_BYTES, IM_RECALL_WINDOW_MS, isBotActor, userActor } from "../../src/im/types";
import {
  AssistantInboxAPI, Orgs,
  type AssistantInboxItem, type MemberAssistantInfo, type MyOrgs,
  type OrgAssistantsState, type OrgBotInfo, type OrgGroup, type OrgMember,
} from "../lib/orgs";
import { ImAPI, StaleChannelRequestError, imDrafts, useImStore, type ImAdminChannelSummary, type ImAttachment, type ImChannelSummary, type ImMember, type ImMessage } from "../lib/im";
import { reportNativeCallResult, useHuddleStore } from "../lib/huddle";
import { orgSync } from "../lib/orgSync";
import { Modal, TopBar, errorText, formatTime, toast, useConfirm } from "./common";
import { MemberTree } from "./MemberTree";
import { EnterpriseSetup } from "./Enterprise";
import { OrgPage } from "./Org";
import "./team.css";

const QUICK_EMOJIS = ["👍", "❤️", "🎉", "😂", "👀", "🙏", "🔥", "✅"];
const INLINE_IMG_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const GROUP_WINDOW_MS = 5 * 60_000;
// P2-01：Zustand 5 selector 必须返回稳定引用，禁止内联 `?? []`
const EMPTY_MESSAGES: ImMessage[] = [];
const EMPTY_MEMBERS: ImMember[] = [];

function isPageActiveNow(): boolean {
  if (typeof document === "undefined") return true;
  const visible = document.visibilityState === "visible";
  const focused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
  return visible && focused;
}

function composerPayloadKey(content: string, replyToId: string | null, files: ImAttachment[], mentions: string[] = []): string {
  return JSON.stringify([content, replyToId ?? "", [...files.map(f => f.id)].sort(), [...new Set(mentions)].sort()]);
}

function isBotChannel(ch: ImChannelSummary): boolean {
  return ch.kind === "dm" && !!ch.peerActorId && isBotActor(ch.peerActorId);
}

function isSelfDmChannel(ch: ImChannelSummary): boolean {
  return ch.kind === "dm" && !!auth.userId && ch.peerUserId === auth.userId;
}

function avatarTone(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) - h + seed.charCodeAt(i)) | 0;
  return `av-${Math.abs(h) % 6}`;
}

function selfDisplayName(): string {
  return auth.displayName.trim() || t("自己");
}

function calendarDayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDateDivider(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const todayKey = calendarDayKey(now.getTime());
  const yest = new Date(now);
  yest.setDate(yest.getDate() - 1);
  const key = calendarDayKey(ts);
  if (key === todayKey) return t("今天");
  if (key === calendarDayKey(yest.getTime())) return t("昨天");
  const loc = lang === "en" ? "en-US" : "zh-CN";
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString(loc, { month: "long", day: "numeric", weekday: "short" });
  }
  return d.toLocaleDateString(loc, { year: "numeric", month: "long", day: "numeric" });
}

function formatClockTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString(lang === "en" ? "en-US" : "zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isGroupedWithPrev(prev: ImMessage | undefined, cur: ImMessage): boolean {
  if (!prev) return false;
  if (prev.kind === "system" || prev.kind === "call_card" || prev.kind === "ai_card") return false;
  if (cur.kind === "system" || cur.kind === "call_card" || cur.kind === "ai_card") return false;
  if (prev.recalledAt || cur.recalledAt || cur.replyTo) return false;
  if (prev.senderId !== cur.senderId) return false;
  if (calendarDayKey(prev.createdAt) !== calendarDayKey(cur.createdAt)) return false;
  return cur.createdAt - prev.createdAt <= GROUP_WINDOW_MS;
}

function useActiveOrgId(mine: MyOrgs | null | undefined, routeOrgId?: string): string | null {
  const saved = typeof localStorage !== "undefined" ? localStorage.getItem("ardelva.team.org") : null;
  if (routeOrgId && mine?.orgs.some(o => o.id === routeOrgId)) return routeOrgId;
  if (saved && mine?.orgs.some(o => o.id === saved)) return saved;
  return mine?.orgs[0]?.id ?? null;
}

function rememberOrg(id: string) {
  try { localStorage.setItem("ardelva.team.org", id); } catch {}
}

// MARK: 桌面左侧栏「团队」子导航（对标 Slack 折叠分组 + 原生自聊置顶入口）

export function TeamSidebar({ mine, demoReader = false }: { mine: MyOrgs | null | undefined; demoReader?: boolean }) {
  const [location, navigate] = useLocation();
  const routeOrg = /^\/team\/([^/]+)/.exec(location)?.[1];
  const orgId = useActiveOrgId(mine, routeOrg ? decodeURIComponent(routeOrg) : undefined);
  const channels = useImStore(s => s.channels);
  const onlineUserIds = useImStore(s => s.onlineUserIds);
  const onlineSet = useMemo(() => new Set(onlineUserIds), [onlineUserIds]);
  const [query, setQuery] = useState("");
  const [createMode, setCreateMode] = useState<null | "dm" | "group">(null);
  const [openingSelf, setOpeningSelf] = useState(false);
  const [collapsed, setCollapsed] = useState<{ pinned: boolean; groups: boolean; dms: boolean }>({
    pinned: false,
    groups: false,
    dms: false,
  });

  const activeCh = /^\/team\/[^/]+\/c\/([^/]+)/.exec(location)?.[1];
  const onContacts = /\/contacts(?:\/|$)/.test(location);
  const onAdmin = /\/admin(?:\/|$)/.test(location) || location.startsWith("/org/");
  const curOrg = mine?.orgs.find(o => o.id === orgId);

  useEffect(() => {
    if (!demoReader && orgId) orgSync.connect(orgId);
  }, [orgId, demoReader]);

  if (!mine) return <div className="side-empty">{t("正在加载…")}</div>;
  if (!mine.orgs.length) {
    return (
      <div className="team-side">
        <Link href="/team" className="nav-item active"><Users size={16} />{t("加入或创建团队")}</Link>
      </div>
    );
  }

  const openSelfDm = async () => {
    if (!orgId || !auth.userId || openingSelf) return;
    const existing = channels.find(isSelfDmChannel);
    if (existing) {
      navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(existing.id)}`);
      return;
    }
    setOpeningSelf(true);
    try {
      const { channel } = await ImAPI.createDm(orgId, auth.userId);
      useImStore.getState().upsertChannel(channel);
      navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(channel.id)}`);
    } catch (e) { toast(errorText(e)); }
    finally { setOpeningSelf(false); }
  };

  const needle = query.trim().toLowerCase();
  const selfChannel = channels.find(isSelfDmChannel);
  const selfLabel = selfDisplayName();
  const showVirtualSelf = !demoReader && !!auth.userId && !selfChannel;
  const virtualSelfMatches = showVirtualSelf && (!needle || `${selfLabel} ${t("我")} ${t("给自己发消息")}`.toLowerCase().includes(needle));

  const pinnedChannels = channels.filter(c => c.pinned);
  const groupChannels = channels.filter(c => !c.pinned && c.kind !== "dm");
  const dmChannels = channels.filter(c => !c.pinned && c.kind === "dm").sort((a, b) => {
    const aSelf = isSelfDmChannel(a) ? 1 : 0;
    const bSelf = isSelfDmChannel(b) ? 1 : 0;
    if (aSelf !== bSelf) return bSelf - aSelf;
    return 0;
  });
  const filtered = needle
    ? channels.filter(c => (c.name + " " + c.lastPreview + (isSelfDmChannel(c) ? ` ${t("我")}` : "")).toLowerCase().includes(needle))
    : [];

  const renderChannelRow = (ch: ImChannelSummary) => {
    const botDm = isBotChannel(ch);
    const selfDm = isSelfDmChannel(ch);
    const hasUnread = ch.unreadCount > 0 && activeCh !== ch.id;
    const avatarClass = botDm
      ? "ai"
      : selfDm
        ? "self"
        : ch.kind === "dm"
          ? avatarTone(ch.peerActorId || ch.id)
          : "channel";
    return (
      <Link
        key={ch.id}
        href={`/team/${encodeURIComponent(orgId!)}/c/${encodeURIComponent(ch.id)}`}
        className={`team-ch-row ${activeCh === ch.id ? "active" : ""} ${hasUnread ? "unread" : ""}`}
      >
        <span className={`team-ch-avatar ${avatarClass}`}>
          {botDm ? <Bot size={14} /> : ch.kind === "dm" ? Array.from(ch.name || "?")[0] : ch.kind === "dept" ? <Building2 size={14} /> : <Hash size={14} />}
          {ch.kind === "dm" && !botDm && ch.peerUserId && (selfDm || onlineSet.has(ch.peerUserId)) && (
            <i className="team-online-dot" title={t("在线")} />
          )}
        </span>
        <span className="team-ch-body">
          <span className="team-ch-top">
            <span className="team-ch-name">{ch.name}</span>
            {selfDm && <span className="team-self-tag">{t("我")}</span>}
            {botDm && <span className="team-ai-tag">AI</span>}
            {ch.activeMeetingId && (ch.activeMeetingCount ?? 0) > 0 && (
              <span className="team-ch-live" title={t("通话进行中")}><Phone size={10} /></span>
            )}
            {ch.lastMsgAt > 0 && <span className="team-ch-time">{formatTime(ch.lastMsgAt)}</span>}
          </span>
          <span className="team-ch-sub">
            <span className="team-ch-preview">
              {ch.lastPreview || (selfDm ? t("草稿、备忘与跨设备文件") : botDm ? t("AI 助手") : ch.kind === "dm" ? t("私聊") : t("{n} 人", { n: ch.memberCount }))}
            </span>
            {ch.muted && <BellOff size={11} />}
            {ch.mentionCount > 0 ? (
              <span className="team-badge mention">@{ch.mentionCount}</span>
            ) : ch.unreadCount > 0 ? (
              <span className={`team-badge ${ch.muted ? "muted" : ""}`}>{ch.unreadCount > 99 ? "99+" : ch.unreadCount}</span>
            ) : null}
          </span>
        </span>
      </Link>
    );
  };

  const renderVirtualSelfRow = () => (
    <button
      key="__self_dm__"
      type="button"
      className="team-ch-row"
      disabled={openingSelf}
      onClick={() => void openSelfDm()}
    >
      <span className="team-ch-avatar self">
        {Array.from(selfLabel)[0]}
        <i className="team-online-dot" title={t("在线")} />
      </span>
      <span className="team-ch-body">
        <span className="team-ch-top">
          <span className="team-ch-name">{selfLabel}</span>
          <span className="team-self-tag">{t("我")}</span>
        </span>
        <span className="team-ch-sub">
          <span className="team-ch-preview">{t("给自己发消息、草稿与文件")}</span>
        </span>
      </span>
    </button>
  );

  return (
    <div className="team-side">
      <div className="team-side-head">
        {mine.orgs.length > 1 ? (
          <select
            className="select team-org-select"
            aria-label={t("选择组织")}
            value={orgId ?? ""}
            onChange={e => {
              rememberOrg(e.target.value);
              navigate(`/team/${encodeURIComponent(e.target.value)}`);
            }}
          >
            {mine.orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        ) : (
          <strong className="team-ch-name" style={{ paddingLeft: 4 }}>{curOrg?.name}</strong>
        )}
        {!demoReader && orgId && (
          <button className="icon-btn sm" title={t("发起群聊或私聊")} aria-label={t("发起群聊或私聊")} onClick={() => setCreateMode("group")}>
            <Plus size={16} />
          </button>
        )}
      </div>

      {orgId && (
        <div className={`segmented team-side-tabs ${curOrg && isAdmin(curOrg.role) ? "" : "two"}`} role="tablist">
          <button className={!onContacts && !onAdmin ? "on" : ""} onClick={() => navigate(`/team/${encodeURIComponent(orgId)}`)}>{t("消息")}</button>
          <button className={onContacts ? "on" : ""} onClick={() => navigate(`/team/${encodeURIComponent(orgId)}/contacts`)}>{t("通讯录")}</button>
          {curOrg && isAdmin(curOrg.role) && (
            <button className={onAdmin ? "on" : ""} onClick={() => navigate(`/team/${encodeURIComponent(orgId)}/admin`)}>{t("管理")}</button>
          )}
        </div>
      )}

      <label className="side-filter">
        <Search size={14} />
        <input value={query} onChange={e => setQuery(e.target.value)} placeholder={t("搜索会话")} aria-label={t("搜索会话")} />
        {query && <button className="icon-btn xs" onClick={() => setQuery("")} aria-label={t("清除")}><X size={13} /></button>}
      </label>

      {needle ? (
        <div className="team-ch-list">
          {virtualSelfMatches && renderVirtualSelfRow()}
          {filtered.map(renderChannelRow)}
          {!filtered.length && !virtualSelfMatches && (
            <div className="side-empty">{t("没有匹配的会话")}</div>
          )}
        </div>
      ) : (
        <div className="team-side-sections">
          {pinnedChannels.length > 0 && (
            <div className="team-side-sec">
              <div className="team-side-sec-head">
                <button
                  type="button"
                  className="team-side-sec-toggle"
                  onClick={() => setCollapsed(c => ({ ...c, pinned: !c.pinned }))}
                >
                  {collapsed.pinned ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  <Pin size={11} />
                  <span>{t("置顶")}</span>
                  <span className="team-side-sec-count">{pinnedChannels.length}</span>
                </button>
              </div>
              {!collapsed.pinned && <div className="team-ch-list">{pinnedChannels.map(renderChannelRow)}</div>}
            </div>
          )}

          <div className="team-side-sec">
            <div className="team-side-sec-head">
              <button
                type="button"
                className="team-side-sec-toggle"
                onClick={() => setCollapsed(c => ({ ...c, groups: !c.groups }))}
              >
                {collapsed.groups ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <span>{t("群组")}</span>
                {groupChannels.length > 0 && <span className="team-side-sec-count">{groupChannels.length}</span>}
              </button>
              {!demoReader && orgId && (
                <button className="icon-btn xs team-side-sec-add" title={t("新建群聊")} aria-label={t("新建群聊")} onClick={() => setCreateMode("group")}>
                  <Plus size={13} />
                </button>
              )}
            </div>
            {!collapsed.groups && (
              <div className="team-ch-list">
                {groupChannels.map(renderChannelRow)}
                {!groupChannels.length && (
                  <div className="side-empty" style={{ padding: "4px 8px" }}>
                    {demoReader ? t("演示组织仅支持浏览通讯录") : t("暂无群组")}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="team-side-sec">
            <div className="team-side-sec-head">
              <button
                type="button"
                className="team-side-sec-toggle"
                onClick={() => setCollapsed(c => ({ ...c, dms: !c.dms }))}
              >
                {collapsed.dms ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <span>{t("私聊")}</span>
                {(dmChannels.length + (showVirtualSelf ? 1 : 0)) > 0 && (
                  <span className="team-side-sec-count">{dmChannels.length + (showVirtualSelf ? 1 : 0)}</span>
                )}
              </button>
              {!demoReader && orgId && (
                <button className="icon-btn xs team-side-sec-add" title={t("发起私聊")} aria-label={t("发起私聊")} onClick={() => setCreateMode("dm")}>
                  <Plus size={13} />
                </button>
              )}
            </div>
            {!collapsed.dms && (
              <div className="team-ch-list">
                {showVirtualSelf && renderVirtualSelfRow()}
                {dmChannels.map(renderChannelRow)}
              </div>
            )}
          </div>
        </div>
      )}

      {createMode && orgId && (
        <NewChannelModal
          orgId={orgId}
          initialTab={createMode}
          onClose={() => setCreateMode(null)}
          onCreated={ch => {
            setCreateMode(null);
            useImStore.getState().upsertChannel(ch);
            navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(ch.id)}`);
          }}
        />
      )}
    </div>
  );
}

// MARK: 主页面路由入口

export function TeamPage({
  menu,
  demoReader = false,
  orgId: routeOrgId,
  section = "messages",
  channelId,
}: {
  menu: ReactNode;
  demoReader?: boolean;
  orgId?: string;
  section?: "messages" | "contacts" | "admin";
  channelId?: string;
}) {
  const [, navigate] = useLocation();
  const configVersion = useStore(s => s.configVersion);
  const [mine, setMine] = useState<MyOrgs | null>(null);
  const [error, setError] = useState("");
  const [setupOpen, setSetupOpen] = useState(false);

  const reloadMine = () => {
    Orgs.mine().then(d => { setMine(d); setError(""); }).catch(e => setError(errorText(e)));
  };
  useEffect(() => { reloadMine(); }, [configVersion]);

  const orgId = useActiveOrgId(mine, routeOrgId);
  const curOrg = mine?.orgs.find(o => o.id === orgId);

  useEffect(() => {
    if (orgId) {
      rememberOrg(orgId);
      if (!demoReader) orgSync.connect(orgId);
    }
  }, [orgId, demoReader]);

  if (error) {
    return (
      <div className="team-page">
        <TopBar menu={menu} title={t("团队")} />
        <div className="empty"><p role="alert">{error}</p><button className="btn sm" onClick={reloadMine}>{t("重试")}</button></div>
      </div>
    );
  }
  if (!mine) {
    return (
      <div className="team-page">
        <TopBar menu={menu} title={t("团队")} />
        <div className="empty">{t("正在加载…")}</div>
      </div>
    );
  }

  // D3：无组织用户引导页（创建组织 / 接受邀请）
  if (!mine.orgs.length || !orgId || !curOrg) {
    return (
      <div className="team-page">
        <TopBar menu={menu} title={t("团队")} />
        <div className="team-scroll">
          <div className="team-section-card">
            <h2>{t("开始团队协作")}</h2>
            <p className="hint">{t("加入或创建一个组织，即可在「团队」中与同事进行 1:1 私聊、群组沟通、查看组织通讯录并管理团队权限。")}</p>
            {mine.invites.length > 0 && (
              <div style={{ margin: "14px 0" }}>
                <h3>{t("待处理的邀请")}</h3>
                {mine.invites.map(inv => (
                  <div key={inv.inviteId} className="team-admin-row">
                    <div><strong>{inv.orgName}</strong> <small className="hint">{inv.role}</small></div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button className="btn sm primary" onClick={() => Orgs.accept(inv.orgId, inv.inviteId).then(() => { reloadMine(); toast(t("已加入组织")); }).catch(e => toast(errorText(e)))}>{t("接受")}</button>
                      <button className="btn sm ghost" onClick={() => Orgs.decline(inv.orgId, inv.inviteId).then(reloadMine).catch(e => toast(errorText(e)))}>{t("拒绝")}</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {mine.canCreate && !demoReader && (
              <button className="btn primary" onClick={() => setSetupOpen(true)}>{t("建立企业组织")}</button>
            )}
          </div>
        </div>
        {setupOpen && <EnterpriseSetup close={() => setSetupOpen(false)} done={id => { setSetupOpen(false); reloadMine(); navigate(`/team/${encodeURIComponent(id)}`); }} />}
      </div>
    );
  }

  if (section === "contacts") {
    return <TeamContactsView menu={menu} orgId={orgId} orgName={curOrg.name} canManage={isAdmin(curOrg.role) && !demoReader} demoReader={demoReader} />;
  }
  if (section === "admin") {
    return <TeamAdminView menu={menu} orgId={orgId} canManage={isAdmin(curOrg.role) && !demoReader} />;
  }
  if (channelId) {
    return <TeamChatView menu={menu} orgId={orgId} channelId={channelId} demoReader={demoReader} />;
  }
  return <TeamHomeView menu={menu} orgId={orgId} orgName={curOrg.name} isOrgAdmin={isAdmin(curOrg.role)} demoReader={demoReader} />;
}

// MARK: 团队首页（桌面空态 / 移动端完整消息列表入口）

function TeamHomeView({ menu, orgId, orgName, isOrgAdmin, demoReader }: {
  menu: ReactNode; orgId: string; orgName: string; isOrgAdmin: boolean; demoReader: boolean;
}) {
  const [, navigate] = useLocation();
  const channels = useImStore(s => s.channels);
  const onlineSet = useMemo(() => new Set(useImStore.getState().onlineUserIds), [useImStore(s => s.onlineUserIds)]);
  const [createMode, setCreateMode] = useState<null | "dm" | "group">(null);
  const [openingSelf, setOpeningSelf] = useState(false);

  const openSelfDm = async () => {
    if (!auth.userId || openingSelf) return;
    const existing = channels.find(isSelfDmChannel);
    if (existing) {
      navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(existing.id)}`);
      return;
    }
    setOpeningSelf(true);
    try {
      const { channel } = await ImAPI.createDm(orgId, auth.userId);
      useImStore.getState().upsertChannel(channel);
      navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(channel.id)}`);
    } catch (e) { toast(errorText(e)); }
    finally { setOpeningSelf(false); }
  };

  return (
    <div className="team-page">
      <TopBar menu={menu} title={orgName}>
        <button className="btn sm ghost" onClick={() => navigate(`/team/${encodeURIComponent(orgId)}/contacts`)}><Users size={15} />{t("通讯录")}</button>
        {isOrgAdmin && !demoReader && (
          <button className="btn sm ghost" onClick={() => navigate(`/team/${encodeURIComponent(orgId)}/admin`)}><Settings size={15} />{t("管理")}</button>
        )}
        {!demoReader && (
          <button className="btn sm primary" onClick={() => setCreateMode("group")}><Plus size={15} />{t("发起会话")}</button>
        )}
      </TopBar>
      <div className="team-scroll">
        {demoReader && (
          <div className="team-section-card">
            <h3>{t("演示组织 · 只读预览")}</h3>
            <p className="hint">{t("当前为演示只读访客，可浏览演示组织通讯录与企业资料库，无法发送真实消息或创建群组。")}</p>
            <button className="btn sm" onClick={() => navigate(`/team/${encodeURIComponent(orgId)}/contacts`)}>{t("查看演示通讯录")}</button>
          </div>
        )}
        {!demoReader && (
          <div className="team-quick-grid">
            <button type="button" className="team-quick-card" disabled={openingSelf} onClick={() => void openSelfDm()}>
              <span className="team-quick-icon"><Sparkles size={18} /></span>
              <span>
                <strong>{t("给自己发消息")}</strong>
                <small>{t("草稿、备忘与跨设备文件传输")}</small>
              </span>
            </button>
            <button type="button" className="team-quick-card" onClick={() => setCreateMode("dm")}>
              <span className="team-quick-icon"><MessageSquare size={18} /></span>
              <span>
                <strong>{t("发起 1:1 私聊")}</strong>
                <small>{t("与同事或 AI 助手直接对话")}</small>
              </span>
            </button>
            <button type="button" className="team-quick-card" onClick={() => setCreateMode("group")}>
              <span className="team-quick-icon"><Hash size={18} /></span>
              <span>
                <strong>{t("新建群聊")}</strong>
                <small>{t("按项目或话题组织团队讨论")}</small>
              </span>
            </button>
          </div>
        )}
        <div className="team-section-card">
          <div className="team-section-head">
            <h3>{t("全部消息")}</h3>
            <small className="hint">{t("{n} 个会话 · {m} 人在线", { n: channels.length, m: onlineSet.size })}</small>
          </div>
          {channels.length ? (
            <div className="team-ch-list">
              {channels.map(ch => {
                const botDm = isBotChannel(ch);
                const selfDm = isSelfDmChannel(ch);
                const avatarClass = botDm ? "ai" : selfDm ? "self" : ch.kind === "dm" ? avatarTone(ch.peerActorId || ch.id) : "channel";
                return (
                  <Link
                    key={ch.id}
                    href={`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(ch.id)}`}
                    className={`team-ch-row ${ch.unreadCount > 0 ? "unread" : ""}`}
                  >
                    <span className={`team-ch-avatar ${avatarClass}`}>
                      {botDm ? <Bot size={14} /> : ch.kind === "dm" ? Array.from(ch.name || "?")[0] : ch.kind === "dept" ? <Building2 size={14} /> : <Hash size={14} />}
                      {ch.kind === "dm" && !botDm && ch.peerUserId && (selfDm || onlineSet.has(ch.peerUserId)) && <i className="team-online-dot" />}
                    </span>
                    <span className="team-ch-body">
                      <span className="team-ch-top">
                        <span className="team-ch-name">{ch.name}</span>
                        {selfDm && <span className="team-self-tag">{t("我")}</span>}
                        {botDm && <span className="team-ai-tag">AI</span>}
                        {ch.lastMsgAt > 0 && <span className="team-ch-time">{formatTime(ch.lastMsgAt)}</span>}
                      </span>
                      <span className="team-ch-sub">
                        <span className="team-ch-preview">{ch.lastPreview || (selfDm ? t("草稿、备忘与跨设备文件") : t("暂无消息"))}</span>
                        {ch.mentionCount > 0 ? (
                          <span className="team-badge mention">@{ch.mentionCount}</span>
                        ) : ch.unreadCount > 0 ? (
                          <span className={`team-badge ${ch.muted ? "muted" : ""}`}>{ch.unreadCount > 99 ? "99+" : ch.unreadCount}</span>
                        ) : null}
                      </span>
                    </span>
                  </Link>
                );
              })}
            </div>
          ) : (
            <p className="hint">{t("从左侧或点击「给自己发消息」「发起会话」开始沟通。")}</p>
          )}
        </div>
      </div>
      {createMode && (
        <NewChannelModal
          orgId={orgId}
          initialTab={createMode}
          onClose={() => setCreateMode(null)}
          onCreated={ch => {
            setCreateMode(null);
            useImStore.getState().upsertChannel(ch);
            navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(ch.id)}`);
          }}
        />
      )}
    </div>
  );
}

// MARK: 通讯录视图（组织公共助手 / 我的对外助理与收件箱 / 同事助理 / 部门群 / 组织成员）

function TeamContactsView({ menu, orgId, orgName, canManage, demoReader }: {
  menu: ReactNode; orgId: string; orgName: string; canManage: boolean; demoReader: boolean;
}) {
  const [, navigate] = useLocation();
  const search = useSearch();
  const targetInboxId = useMemo(() => new URLSearchParams(search).get("inbox")?.trim() || "", [search]);
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [groups, setGroups] = useState<OrgGroup[]>([]);
  const [assistants, setAssistants] = useState<OrgAssistantsState | null>(null);
  const [inboxItems, setInboxItems] = useState<AssistantInboxItem[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [focusInboxMissing, setFocusInboxMissing] = useState(false);
  const [myForm, setMyForm] = useState({
    enabled: false,
    displayName: "",
    bio: "",
    allowFreeBusy: false,
    allowInboxCapture: false,
  });
  const [savingSelf, setSavingSelf] = useState(false);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const onlineSet = useMemo(() => new Set(useImStore.getState().onlineUserIds), [useImStore(s => s.onlineUserIds)]);

  const load = () => {
    setLoading(true);
    const reqs: Promise<unknown>[] = [Orgs.members(orgId), Orgs.groups(orgId)];
    if (!demoReader) {
      reqs.push(Orgs.assistants(orgId), AssistantInboxAPI.list(orgId, undefined, undefined, targetInboxId || undefined));
    }
    Promise.all(reqs)
      .then(([m, g, a, ib]) => {
        setMembers(m as OrgMember[]);
        setGroups(g as OrgGroup[]);
        if (a) {
          const ast = a as OrgAssistantsState;
          setAssistants(ast);
          setMyForm({
            enabled: ast.myAssistant.enabled,
            displayName: ast.myAssistant.displayName,
            bio: ast.myAssistant.bio,
            allowFreeBusy: ast.myAssistant.allowFreeBusy,
            allowInboxCapture: ast.myAssistant.allowInboxCapture,
          });
        }
        if (ib) {
          const inbox = ib as { items: AssistantInboxItem[]; pendingCount: number; focusItem?: AssistantInboxItem | null };
          const items = inbox.items;
          if (targetInboxId && !inbox.focusItem && !items.some((x) => x.id === targetInboxId)) {
            setFocusInboxMissing(true);
          } else {
            setFocusInboxMissing(false);
          }
          setInboxItems(items);
          setPendingCount(inbox.pendingCount);
        }
        setError("");
      })
      .catch(e => setError(errorText(e)))
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, [orgId, demoReader, targetInboxId]);
  useEffect(() => {
    if (!targetInboxId || loading) return;
    const el = document.getElementById(`team-inbox-${targetInboxId}`);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [targetInboxId, loading, inboxItems]);

  const startDm = async (uid: string) => {
    try {
      const { channel } = await ImAPI.createDm(orgId, uid);
      useImStore.getState().upsertChannel(channel);
      navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(channel.id)}`);
    } catch (e) { toast(errorText(e)); }
  };

  const startActorDm = async (actorId: string) => {
    try {
      const { channel } = await ImAPI.createActorDm(orgId, actorId);
      useImStore.getState().upsertChannel(channel);
      navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(channel.id)}`);
    } catch (e) { toast(errorText(e)); }
  };

  const openDept = async (deptId: string) => {
    try {
      const { channel } = await ImAPI.openDept(orgId, deptId);
      useImStore.getState().upsertChannel(channel);
      navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(channel.id)}`);
    } catch (e) { toast(errorText(e)); }
  };

  const saveMyAssistant = async () => {
    setSavingSelf(true);
    try {
      const { myAssistant } = await Orgs.updateMyAssistant(orgId, myForm);
      setAssistants(prev => prev ? { ...prev, myAssistant } : prev);
      toast(t("已保存对外助理设置"));
    } catch (e) { toast(errorText(e)); }
    finally { setSavingSelf(false); }
  };

  const decideInbox = async (id: string, action: "approve" | "reject") => {
    setDecidingId(id);
    try {
      await AssistantInboxAPI.decide(id, action, true);
      toast(action === "approve" ? t("已确认并同步") : t("已婉拒"));
      const refreshed = await AssistantInboxAPI.list(orgId);
      setInboxItems(refreshed.items);
      setPendingCount(refreshed.pendingCount);
    } catch (e) { toast(errorText(e)); }
    finally { setDecidingId(null); }
  };

  const enabledOrgBots = (assistants?.bots ?? []).filter(b => b.enabled);
  const colleagueAssistants = (assistants?.memberAssistants ?? []).filter(a => a.enabled && a.userId !== auth.userId);

  return (
    <div className="team-page">
      <TopBar menu={menu} title={`${orgName} · ${t("通讯录")}`}>
        <button className="btn sm ghost" onClick={() => navigate(`/spaces?org=${encodeURIComponent(orgId)}`)}>
          <FolderOpen size={15} />{t("企业资料库")}
        </button>
      </TopBar>
      <div className="team-scroll">
        {error && <p role="alert" className="error-text">{error}</p>}

        {!demoReader && enabledOrgBots.length > 0 && (
          <div className="team-section-card">
            <div className="team-section-head">
              <h3><Bot size={16} style={{ verticalAlign: -2, marginRight: 6 }} />{t("组织公共助手")}</h3>
              <small className="hint">{t("按会话成员可读空间交集安全检索企业资料")}</small>
            </div>
            <div className="team-bot-grid">
              {enabledOrgBots.map(bot => (
                <div key={bot.id} className="team-bot-card">
                  <div>
                    <div className="team-bot-card-head">
                      <span className="team-ch-avatar ai"><Bot size={15} /></span>
                      <span className="team-bot-card-title">{bot.name}</span>
                      <span className="team-ai-tag">AI</span>
                    </div>
                    {bot.description && <p className="team-bot-card-desc" style={{ marginTop: 6 }}>{bot.description}</p>}
                  </div>
                  <div className="team-bot-card-foot">
                    <small className="hint">{t("绑定 {n} 个空间", { n: bot.spaceIds.length })}</small>
                    <button className="btn xs primary" onClick={() => void startActorDm(bot.actorId)}>
                      <MessageSquare size={13} />{t("发消息")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {!demoReader && assistants && (
          <div className="team-section-card">
            <div className="team-section-head">
              <h3><Inbox size={16} style={{ verticalAlign: -2, marginRight: 6 }} />{t("我的对外助理与待确认收件箱")}</h3>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {pendingCount > 0 && <span className="team-badge">{t("待确认 {n}", { n: pendingCount })}</span>}
                <button className="btn xs ghost" onClick={() => navigate("/")}>{t("前往私人助理")}</button>
              </div>
            </div>
            <p className="hint" style={{ marginTop: 0 }}>
              {t("默认关闭。开启后同事可在组织内向你的对外助理提问；它绝不读取你的个人笔记、个人记忆、邮件或日程标题。")}
            </p>
            <div className="team-assistant-form">
              <div className="team-assistant-toggles">
                <label className="team-modal-check">
                  <input
                    type="checkbox"
                    checked={myForm.enabled}
                    onChange={e => setMyForm(f => ({ ...f, enabled: e.target.checked }))}
                  />
                  <span><strong>{t("开启我的对外助理")}</strong></span>
                </label>
                <label className="team-modal-check">
                  <input
                    type="checkbox"
                    checked={myForm.allowFreeBusy}
                    disabled={!myForm.enabled}
                    onChange={e => setMyForm(f => ({ ...f, allowFreeBusy: e.target.checked }))}
                  />
                  <span>{t("允许查询我的日历忙闲（仅返回忙碌时段，不暴露日程标题）")}</span>
                </label>
                <label className="team-modal-check">
                  <input
                    type="checkbox"
                    checked={myForm.allowInboxCapture}
                    disabled={!myForm.enabled}
                    onChange={e => setMyForm(f => ({ ...f, allowInboxCapture: e.target.checked }))}
                  />
                  <span>{t("允许代收待办与转达留言（进入下方待确认收件箱，需我确认后写入）")}</span>
                </label>
              </div>
              {myForm.enabled && (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: 8 }}>
                  <label className="field">
                    <span>{t("助理显示名称")}</span>
                    <input
                      className="input"
                      maxLength={60}
                      value={myForm.displayName}
                      onChange={e => setMyForm(f => ({ ...f, displayName: e.target.value }))}
                    />
                  </label>
                  <label className="field">
                    <span>{t("对外说明")}</span>
                    <input
                      className="input"
                      maxLength={240}
                      value={myForm.bio}
                      placeholder={t("例如：负责产品需求对接与排期协调")}
                      onChange={e => setMyForm(f => ({ ...f, bio: e.target.value }))}
                    />
                  </label>
                </div>
              )}
              <div>
                <button className="btn sm primary" disabled={savingSelf} onClick={() => void saveMyAssistant()}>
                  {savingSelf ? t("保存中…") : t("保存助理设置")}
                </button>
              </div>
            </div>

            {(inboxItems.length > 0 || focusInboxMissing) && (
              <div className="team-inbox-list">
                <strong>{t("待确认收件箱")}</strong>
                {focusInboxMissing && (
                  <small className="hint">{t("该审批条目已不存在或不属于当前账号与组织")}</small>
                )}
                {(() => {
                  const head = inboxItems.slice(0, 20);
                  const extraFocus = targetInboxId && !head.some(x => x.id === targetInboxId)
                    ? inboxItems.find(x => x.id === targetInboxId)
                    : null;
                  const visible = extraFocus ? [extraFocus, ...head] : head;
                  return visible.map(item => (
                    <div
                      key={item.id}
                      id={`team-inbox-${item.id}`}
                      className={`team-inbox-item${targetInboxId === item.id ? " is-focused" : ""}`}
                      style={targetInboxId === item.id ? { outline: "2px solid var(--accent, #2563eb)", borderRadius: 8 } : undefined}
                    >
                    <div className="team-inbox-body">
                      <div>
                        <span className="chip">{item.kind === "todo" ? t("待办请求") : t("转达留言")}</span>{" "}
                        <strong>{item.title}</strong>
                        {item.due && <small className="hint"> · {item.due}</small>}
                      </div>
                      {item.detail && <div className="team-bot-card-desc">{item.detail}</div>}
                      <small className="hint">{t("来自 {name}", { name: item.fromName })} · {formatTime(item.createdAt)}</small>
                    </div>
                    <div className="team-inbox-actions">
                      {item.status === "pending" ? (
                        <>
                          <button
                            className="btn xs primary"
                            disabled={decidingId === item.id}
                            onClick={() => void decideInbox(item.id, "approve")}
                          >
                            {t("确认加入")}
                          </button>
                          <button
                            className="btn xs ghost"
                            disabled={decidingId === item.id}
                            onClick={() => void decideInbox(item.id, "reject")}
                          >
                            {t("婉拒")}
                          </button>
                        </>
                      ) : (
                        <span className="chip">{item.status === "approved" ? t("已确认") : t("已婉拒")}</span>
                      )}
                    </div>
                    </div>
                  ));
                })()}
              </div>
            )}
          </div>
        )}

        {!demoReader && colleagueAssistants.length > 0 && (
          <div className="team-section-card">
            <div className="team-section-head">
              <h3><Bot size={16} style={{ verticalAlign: -2, marginRight: 6 }} />{t("同事的对外助理")}</h3>
              <small className="hint">{t("可向已开启对外助理的同事助理询问协作事项")}</small>
            </div>
            <div className="team-bot-grid">
              {colleagueAssistants.map(ma => (
                <div key={ma.actorId} className="team-bot-card">
                  <div>
                    <div className="team-bot-card-head">
                      <span className="team-ch-avatar ai"><Bot size={15} /></span>
                      <span className="team-bot-card-title">{ma.displayName}</span>
                      <span className="team-ai-tag">AI</span>
                    </div>
                    <p className="team-bot-card-desc" style={{ marginTop: 6 }}>
                      {ma.bio || t("{name} 的对外协作助理", { name: ma.ownerName })}
                    </p>
                  </div>
                  <div className="team-bot-card-foot">
                    <small className="hint">{ma.ownerName}</small>
                    <button className="btn xs" onClick={() => void startActorDm(ma.actorId)}>
                      <MessageSquare size={13} />{t("发消息")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {groups.length > 0 && (
          <div className="team-section-card">
            <div className="team-section-head">
              <h3>{t("部门群")}</h3>
              <small className="hint">{t("成员随组织架构自动同步")}</small>
            </div>
            <div className="team-dept-chips">
              {groups.map(g => (
                <div key={g.id} className="team-dept-chip">
                  <Building2 size={14} />
                  <span>{g.name} ({g.members.length})</span>
                  {!demoReader && (
                    <button className="btn xs" onClick={() => void openDept(g.id)}>{t("进入部门群")}</button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="team-section-card">
          <div className="team-section-head">
            <h3>{t("组织成员")} ({members.length})</h3>
            <small className="hint">{t("{n} 人在线", { n: onlineSet.size })}</small>
          </div>
          {loading ? <p className="hint">{t("正在加载…")}</p> : (
            <MemberTree
              members={members}
              groups={groups}
              me={auth.userId ?? undefined}
              access={canManage ? { endpoint: `/o/${encodeURIComponent(orgId)}/spaces/directory`, saved: load } : undefined}
              controls={m => (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {onlineSet.has(m.userId) && <span className="chip">{t("在线")}</span>}
                  {!demoReader && (
                    <button className="btn xs" onClick={() => void startDm(m.userId)}>
                      <MessageSquare size={13} />{m.userId === auth.userId ? t("给自己发消息") : t("发消息")}
                    </button>
                  )}
                </span>
              )}
            />
          )}
        </div>
      </div>
    </div>
  );
}

// MARK: 组织管理、群组治理与组织公共助手管理（D8 / D9）

function TeamAdminView({ menu, orgId, canManage }: { menu: ReactNode; orgId: string; canManage: boolean }) {
  const search = useSearch();
  const rawReturnTo = new URLSearchParams(search).get("returnTo");
  const returnTo = rawReturnTo && rawReturnTo.startsWith("/") && !rawReturnTo.startsWith("//") ? rawReturnTo : null;
  const [adminChannels, setAdminChannels] = useState<ImAdminChannelSummary[]>([]);
  const [assistants, setAssistants] = useState<OrgAssistantsState | null>(null);
  const [editingBot, setEditingBot] = useState<OrgBotInfo | "new" | null>(null);
  const [err, setErr] = useState("");
  const { ask, node } = useConfirm();

  const loadAdminData = () => {
    if (!canManage) return;
    Promise.all([ImAPI.adminChannels(orgId), Orgs.assistants(orgId)])
      .then(([ch, ast]) => {
        setAdminChannels(ch.channels);
        setAssistants(ast);
        setErr("");
      })
      .catch(e => setErr(errorText(e)));
  };
  useEffect(() => { loadAdminData(); }, [orgId, canManage]);

  const archive = async (ch: ImAdminChannelSummary) => {
    if (!(await ask(t("归档群组"), { danger: true, body: t("归档「{name}」后成员将无法继续发送消息，历史记录保留给原成员。", { name: ch.name }) }))) return;
    try {
      await ImAPI.adminArchive(orgId, ch.id);
      toast(t("已归档"));
      loadAdminData();
    } catch (e) { toast(errorText(e)); }
  };

  const removeBot = async (bot: OrgBotInfo) => {
    if (!(await ask(t("删除公共助手"), { danger: true, body: t("删除「{name}」后将从所有群聊移出并停止响应。", { name: bot.name }) }))) return;
    try {
      await Orgs.deleteBot(orgId, bot.id);
      toast(t("已删除"));
      loadAdminData();
    } catch (e) { toast(errorText(e)); }
  };

  return (
    <div className="team-page">
      {node}
      <div className="team-scroll" style={{ padding: 0 }}>
        {returnTo && (
          <div style={{ padding: "12px 22px 0" }}>
            <Link className="btn sm ghost" href={returnTo}><ChevronLeft size={14} />{t("返回表格")}</Link>
          </div>
        )}
        {canManage && (
          <div style={{ padding: "16px 22px 0" }}>
            <div className="team-section-card">
              <div className="team-section-head">
                <h3><Shield size={16} style={{ verticalAlign: -2, marginRight: 6 }} />{t("群组治理")}</h3>
                <small className="hint">{t("管理员仅可治理部门群及本人所在群组，不可查看或归档非本人所在的私密群及 1:1 私聊。")}</small>
              </div>
              {err && <p role="alert" className="error-text">{err}</p>}
              {adminChannels.length ? adminChannels.map(ch => (
                <div key={ch.id} className="team-admin-row">
                  <div>
                    <strong>{ch.name}</strong>{" "}
                    <span className="chip">{ch.kind === "dept" ? t("部门群") : t("群聊")}</span>{" "}
                    <small className="hint">{t("{n} 人", { n: ch.memberCount })}</small>
                    {ch.archivedAt && <span className="chip">{t("已归档")}</span>}
                  </div>
                  {!ch.archivedAt && (
                    <button className="btn xs ghost" onClick={() => void archive(ch)}>
                      <Archive size={13} />{t("归档")}
                    </button>
                  )}
                </div>
              )) : <p className="hint">{t("暂无组织群组")}</p>}
            </div>

            <div className="team-section-card">
              <div className="team-section-head">
                <h3><Bot size={16} style={{ verticalAlign: -2, marginRight: 6 }} />{t("组织公共助手管理")}</h3>
                <button className="btn xs primary" onClick={() => setEditingBot("new")}>
                  <Plus size={13} />{t("新建公共助手")}
                </button>
              </div>
              <p className="hint" style={{ marginTop: 0 }}>
                {t("公共助手仅可检索管理员绑定的企业空间白名单，且每次回答自动与当前会话全体成员的可读空间取交集。")}
              </p>
              {assistants?.bots.length ? assistants.bots.map(bot => (
                <div key={bot.id} className="team-admin-row">
                  <div>
                    <strong>{bot.name}</strong>{" "}
                    <span className="team-ai-tag">AI</span>{" "}
                    {!bot.enabled && <span className="chip">{t("已停用")}</span>}{" "}
                    <small className="hint">{t("绑定 {n} 个空间", { n: bot.spaceIds.length })}</small>
                    {bot.description && <div className="team-bot-card-desc">{bot.description}</div>}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button className="btn xs ghost" onClick={() => setEditingBot(bot)}>{t("编辑")}</button>
                    <button className="btn xs ghost" onClick={() => void removeBot(bot)}>{t("删除")}</button>
                  </div>
                </div>
              )) : <p className="hint">{t("尚未创建组织公共助手")}</p>}
            </div>
          </div>
        )}
        <OrgPage id={orgId} menu={menu} />
      </div>
      {editingBot && assistants && (
        <OrgBotEditorModal
          orgId={orgId}
          bot={editingBot === "new" ? null : editingBot}
          spaces={assistants.spaces}
          models={assistants.models}
          onClose={() => setEditingBot(null)}
          onSaved={() => { setEditingBot(null); loadAdminData(); }}
        />
      )}
    </div>
  );
}

function OrgBotEditorModal({ orgId, bot, spaces, models, onClose, onSaved }: {
  orgId: string;
  bot: OrgBotInfo | null;
  spaces: { id: string; name: string }[];
  models: { id: string; name: string; model: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(bot?.name ?? "");
  const [description, setDescription] = useState(bot?.description ?? "");
  const [systemPrompt, setSystemPrompt] = useState(bot?.systemPrompt ?? "");
  const [modelId, setModelId] = useState(bot?.modelId ?? "");
  const [spaceIds, setSpaceIds] = useState<Set<string>>(new Set(bot?.spaceIds ?? []));
  const [enabled, setEnabled] = useState(bot ? bot.enabled : true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true); setErr("");
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        systemPrompt: systemPrompt.trim(),
        modelId: modelId || null,
        spaceIds: [...spaceIds],
        enabled,
      };
      if (bot) await Orgs.updateBot(orgId, bot.id, payload);
      else await Orgs.createBot(orgId, payload);
      toast(t("已保存"));
      onSaved();
    } catch (e) { setErr(errorText(e)); setBusy(false); }
  };

  return (
    <Modal
      title={bot ? t("编辑公共助手") : t("新建公共助手")}
      onClose={() => { if (!busy) onClose(); }}
      actions={
        <>
          <button className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
          <button className="btn primary" disabled={busy || !name.trim()} onClick={() => void save()}>{t("保存")}</button>
        </>
      }
    >
      <div className="team-assistant-form">
        <label className="field">
          <span>{t("助手名称")}</span>
          <input className="input" maxLength={60} value={name} onChange={e => setName(e.target.value)} placeholder={t("例如：制度答疑助手")} autoFocus />
        </label>
        <label className="field">
          <span>{t("简介")}</span>
          <input className="input" maxLength={240} value={description} onChange={e => setDescription(e.target.value)} placeholder={t("向成员说明该助手的职责范围")} />
        </label>
        <label className="field">
          <span>{t("系统提示词")}</span>
          <textarea className="input" rows={3} maxLength={4000} value={systemPrompt} onChange={e => setSystemPrompt(e.target.value)} placeholder={t("设定回答风格、边界与引用要求")} />
        </label>
        {models.length > 0 && (
          <label className="field">
            <span>{t("使用模型")}</span>
            <select className="select" value={modelId} onChange={e => setModelId(e.target.value)}>
              <option value="">{t("跟随组织默认模型")}</option>
              {models.map(m => <option key={m.id} value={m.id}>{m.name} ({m.model})</option>)}
            </select>
          </label>
        )}
        <div className="field">
          <span>{t("授权企业空间白名单")}</span>
          {spaces.length ? (
            <div className="team-space-checks">
              {spaces.map(sp => (
                <label key={sp.id} className="team-modal-check">
                  <input
                    type="checkbox"
                    checked={spaceIds.has(sp.id)}
                    onChange={e => {
                      const next = new Set(spaceIds);
                      if (e.target.checked) next.add(sp.id); else next.delete(sp.id);
                      setSpaceIds(next);
                    }}
                  />
                  <span>{sp.name}</span>
                </label>
              ))}
            </div>
          ) : (
            <small className="hint">{t("当前组织暂无企业空间")}</small>
          )}
          <small className="hint">{t("未勾选任何空间时，助手不会检索企业知识库。")}</small>
        </div>
        <label className="team-modal-check">
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          <span>{t("启用该助手")}</span>
        </label>
        {err && <p role="alert" className="error-text">{err}</p>}
      </div>
    </Modal>
  );
}

// MARK: 会话聊天面板

function TeamChatView({ menu, orgId, channelId, demoReader }: {
  menu: ReactNode; orgId: string; channelId: string; demoReader: boolean;
}) {
  const [, navigate] = useLocation();
  const search = useSearch();
  const orgEpoch = useImStore(s => s.orgEpoch);
  const chEpoch = useImStore(s => s.channelEpoch[channelId] ?? 0);
  const authEpoch = useImStore(s => s.channelAuthEpoch[`${orgId}:${channelId}`] ?? 0);
  const deniedInfo = useImStore(s => s.accessDenied[channelId]);
  const channelHydrated = useImStore(s => s.lastMutationSeq[channelId] !== undefined);
  // R6-P1-03 / R7-P1-01 / R7-P1-04：草稿键按 (userId, orgId, channelId) 稳定保存；
  // channelKey 仅用于草稿重置与在途异步回调隔离，不作为首次加载 /state 的依赖，避免 403/404 淘汰递增代次引发无限重拉
  const draftKey = imDrafts.keyFor(auth.userId, orgId, channelId);
  const channelKey = `${draftKey}#${orgEpoch}:${chEpoch}:${authEpoch}`;
  const draftRestoreKey = `${channelKey}:${channelHydrated ? "1" : "0"}`;
  const channel = useImStore(s => s.channels.find(c => c.id === channelId));
  const messages = useImStore(s => s.messages[channelId] ?? EMPTY_MESSAGES);
  const members = useImStore(s => s.members[channelId] ?? EMPTY_MEMBERS);
  const hasMore = useImStore(s => s.hasMore[channelId] ?? false);
  const contiguousSeq = useImStore(s => s.contiguousSeq[channelId] ?? 0);
  const syncGap = useImStore(s => s.syncGap[channelId] ?? false);
  const onlineUserIds = useImStore(s => s.onlineUserIds);
  const onlineSet = useMemo(() => new Set(onlineUserIds), [onlineUserIds]);

  const savedInit = channelHydrated ? imDrafts.get(draftKey) : undefined;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);
  const [draft, setDraft] = useState(savedInit?.draft ?? "");
  const [sending, setSending] = useState(false);
  const [replyTo, setReplyTo] = useState<ImMessage | null>(savedInit?.replyTo ?? null);
  const [editing, setEditing] = useState<ImMessage | null>(savedInit?.editing ?? null);
  const [pendingFiles, setPendingFiles] = useState<ImAttachment[]>(savedInit?.pendingFiles ?? []);
  const [uploading, setUploading] = useState(false);
  const [pageActive, setPageActive] = useState<boolean>(() => isPageActiveNow());
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQ, setSearchQ] = useState("");
  const [searchHits, setSearchHits] = useState<ImMessage[] | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [pickedMentions, setPickedMentions] = useState<string[]>(savedInit?.pickedMentions ?? []);
  const [pendingCallPrompt, setPendingCallPrompt] = useState<{ meetingId: string; withVideo: boolean } | null>(null);
  const [emojiPopOpen, setEmojiPopOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [unreadAnchorSeq, setUnreadAnchorSeq] = useState<number | null>(null);

  const [restoredKey, setRestoredKey] = useState(channelHydrated ? draftRestoreKey : "");
  const feedRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const activeKeyRef = useRef(channelKey);
  const loadSeqRef = useRef(0);
  const wasDeniedRef = useRef(false);
  const uploadingRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const didInitialScrollRef = useRef("");
  const lastMarkedReadRef = useRef<{ key: string; seq: number }>({ key: "", seq: 0 });
  const pendingClientMsgIdRef = useRef<string | null>(savedInit?.pendingClientMsgId ?? null);
  const pendingPayloadKeyRef = useRef<string | null>(savedInit?.pendingPayloadKey ?? null);
  const draftVersionRef = useRef<number>(savedInit?.version ?? 0);
  const lastSavedKeyRef = useRef(channelHydrated ? draftRestoreKey : "");
  const acceptedMeetingRef = useRef<string | null>(null);
  const meActor = auth.userId ? userActor(auth.userId) : "";

  const composerPending = !channelHydrated || restoredKey !== draftRestoreKey;

  // Slack 风格自动撑高输入框（单行起步，随换行平滑增长至 180px）
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(180, Math.max(24, ta.scrollHeight))}px`;
  }, [draft, channelKey]);

  // R11-P1-02：实时跟踪标签页可见性与窗口焦点，后台/失焦状态下不自动推进已读水位，恢复前台时再补交
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const syncActive = () => {
      const next = isPageActiveNow();
      setPageActive(next);
    };
    syncActive();
    document.addEventListener("visibilitychange", syncActive);
    window.addEventListener("focus", syncActive);
    window.addEventListener("blur", syncActive);
    return () => {
      document.removeEventListener("visibilitychange", syncActive);
      window.removeEventListener("focus", syncActive);
      window.removeEventListener("blur", syncActive);
    };
  }, []);

  const onFeedScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 180;
    if (isNearBottomRef.current !== near) {
      isNearBottomRef.current = near;
      setIsNearBottom(near);
    }
  };

  // R7-P1-01 / R9-P1-03：频道进入无权/被移出状态后停止加载并立即关闭搜索、清空搜索结果；仅当重新获权时自动重新拉取一次
  useEffect(() => {
    if (deniedInfo) {
      wasDeniedRef.current = true;
      setLoading(false);
      setSearchOpen(false);
      setSearchQ("");
      setSearchHits(null);
      return;
    }
    if (wasDeniedRef.current && channel) {
      wasDeniedRef.current = false;
      setError("");
      setRetryNonce(n => n + 1);
    }
  }, [deniedInfo, channel]);

  // P2-02 / R6-P1-03 / R7-P1-04 / R9-P1-03：在权威 /state 确认当前成员授权（channelHydrated）后再恢复草稿，
  // 并在 authEpoch/chEpoch 递增（移群/撤权/隐藏历史重入）时强制重读已清空状态并清空旧搜索缓存，确保失效正文一帧都不外露
  useEffect(() => {
    activeKeyRef.current = channelKey;
    uploadingRef.current = false;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    setSearchOpen(false);
    setSearchQ("");
    setSearchHits(null);
    if (!channelHydrated) {
      setDraft("");
      setReplyTo(null);
      setEditing(null);
      setPendingFiles([]);
      setPickedMentions([]);
      pendingClientMsgIdRef.current = null;
      pendingPayloadKeyRef.current = null;
      draftVersionRef.current = 0;
      setMentionQuery(null);
      setPendingCallPrompt(null);
      setSending(false);
      setUploading(false);
      setRestoredKey("");
      return;
    }
    const saved = imDrafts.get(draftKey);
    setDraft(saved?.draft ?? "");
    setReplyTo(saved?.replyTo ?? null);
    setEditing(saved?.editing ?? null);
    setPendingFiles(saved?.pendingFiles ?? []);
    setPickedMentions(saved?.pickedMentions ?? []);
    pendingClientMsgIdRef.current = saved?.pendingClientMsgId ?? null;
    pendingPayloadKeyRef.current = saved?.pendingPayloadKey ?? null;
    draftVersionRef.current = saved?.version ?? 0;
    setMentionQuery(null);
    setPendingCallPrompt(null);
    setSending(false);
    setUploading(false);
    setRestoredKey(draftRestoreKey);
  }, [channelKey, draftRestoreKey, draftKey, channelHydrated]);

  useEffect(() => {
    // P2-02 / R7-P1-04：未水化或切频道首帧在 React 尚未提交恢复的新状态前严禁回写，避免覆盖尚未校验的跨组织草稿
    if (!channelHydrated || restoredKey !== draftRestoreKey) return;
    const isSwitchCommit = lastSavedKeyRef.current !== draftRestoreKey;
    lastSavedKeyRef.current = draftRestoreKey;
    const curPayloadKey = composerPayloadKey(draft.trim(), replyTo?.id ?? null, pendingFiles, pickedMentions);
    if (pendingPayloadKeyRef.current && pendingPayloadKeyRef.current !== curPayloadKey) {
      pendingClientMsgIdRef.current = null;
      pendingPayloadKeyRef.current = null;
    }
    if (!isSwitchCommit) {
      draftVersionRef.current += 1;
    }
    const st = useImStore.getState();
    imDrafts.set(draftKey, {
      draft,
      replyTo,
      editing,
      pendingFiles,
      pickedMentions,
      pendingClientMsgId: pendingClientMsgIdRef.current,
      pendingPayloadKey: pendingPayloadKeyRef.current,
      version: draftVersionRef.current,
      membershipJoinedAt: st.membershipJoinedAt[channelId] ?? 0,
      memberEpoch: st.memberEpoch[channelId] ?? 0,
      visibleFromSeq: st.visibleFromSeq[channelId] ?? 0,
    });
  }, [channelKey, draftRestoreKey, draftKey, restoredKey, channelHydrated, channelId, draft, replyTo, editing, pendingFiles, pickedMentions]);

  useEffect(() => {
    // R7-P1-01 / R9-P2-01：加载 Effect 仅依赖 orgId/orgEpoch/channelId/retryNonce，与 channelEpoch/authEpoch 解耦；
    // 若较早请求被新授权请求取代并抛出 StaleChannelRequestError，绝不覆写页面错误态
    if (useImStore.getState().orgId !== orgId) {
      if (demoReader) useImStore.getState().setOrg(orgId);
      return;
    }
    const reqId = ++loadSeqRef.current;
    const initState = useImStore.getState();
    const reqChEpoch = initState.channelEpoch[channelId] ?? 0;
    const authMapKey = `${orgId}:${channelId}`;
    const reqAuthEpoch = initState.channelAuthEpoch[authMapKey] ?? 0;
    let cancelled = false;
    setLoading(true);
    setError("");
    setSearchOpen(false);
    setSearchQ("");
    setSearchHits(null);
    setEmojiPopOpen(false);
    setUnreadAnchorSeq(null);
    useImStore.getState().openChannel(orgId, channelId)
      .then(res => {
        if (cancelled || loadSeqRef.current !== reqId) return;
        const st = useImStore.getState();
        if (
          st.accessDenied[channelId]
          || st.orgId !== orgId
          || st.orgEpoch !== orgEpoch
          || st.lastMutationSeq[channelId] === undefined
        ) return;
        if (res.channel.readSeq > 0 && res.channel.lastSeq > res.channel.readSeq) {
          setUnreadAnchorSeq(res.channel.readSeq);
        }
        // P1-01 / R6-P1-01 / R8-P1-01 / R11-P1-02：仅在前台获焦且位于可视底部时推进已读，且始终以可信连续序号 contiguousSeq 为上限
        const safeSeq = st.contiguousSeq[channelId] ?? 0;
        const curKey = activeKeyRef.current;
        if (
          safeSeq > res.channel.readSeq
          && isPageActiveNow()
          && isNearBottomRef.current
          && !(lastMarkedReadRef.current.key === curKey && lastMarkedReadRef.current.seq >= safeSeq)
        ) {
          lastMarkedReadRef.current = { key: curKey, seq: safeSeq };
          void ImAPI.markRead(orgId, channelId, safeSeq).catch(() => {
            if (lastMarkedReadRef.current.key === curKey && lastMarkedReadRef.current.seq === safeSeq) {
              lastMarkedReadRef.current = { key: curKey, seq: res.channel.readSeq };
            }
          });
        }
      })
      .catch(e => {
        if (cancelled || loadSeqRef.current !== reqId) return;
        if (e instanceof StaleChannelRequestError) return;
        const st = useImStore.getState();
        const epochMoved = st.orgId !== orgId
          || st.orgEpoch !== orgEpoch
          || (st.channelEpoch[channelId] ?? 0) !== reqChEpoch
          || (st.channelAuthEpoch[authMapKey] ?? 0) !== reqAuthEpoch;
        if (epochMoved && !st.accessDenied[channelId]) return;
        setError(errorText(e));
      })
      .finally(() => { if (!cancelled && loadSeqRef.current === reqId) setLoading(false); });
    return () => {
      cancelled = true;
      if (useImStore.getState().activeChannelId === channelId) {
        useImStore.getState().setActiveChannel(null);
      }
    };
  }, [orgId, orgEpoch, channelId, retryNonce]);

  // NEW-P0-02 / P1-12：仅携带服务端签发一次性 answerTicket 的原生接听才自动 join，普通链接只弹显式确认横幅且绝不中断当前通话
  useEffect(() => {
    const qs = new URLSearchParams(search);
    const acceptMeetingId = qs.get("acceptMeeting");
    if (!acceptMeetingId || !channel) return;
    const answerTicket = qs.get("answerTicket")?.trim() || "";
    const dedupKey = `${acceptMeetingId}:${answerTicket}`;
    if (acceptedMeetingRef.current === dedupKey) return;
    acceptedMeetingRef.current = dedupKey;
    const withVideo = qs.get("video") === "1";
    navigate(`/team/${encodeURIComponent(orgId)}/c/${encodeURIComponent(channelId)}`, { replace: true });
    const cur = useHuddleStore.getState().activeCall;
    if (cur?.meeting.id === acceptMeetingId) {
      useHuddleStore.getState().setMinimized(false);
      if (answerTicket) reportNativeCallResult(acceptMeetingId, true);
      return;
    }
    if (answerTicket) {
      void useHuddleStore.getState()
        .joinCall(orgId, channelId, channel.name, acceptMeetingId, withVideo, answerTicket)
        .catch(e => {
          const msg = errorText(e);
          reportNativeCallResult(acceptMeetingId, false, msg);
          toast(msg);
        });
    } else {
      setPendingCallPrompt({ meetingId: acceptMeetingId, withVideo });
    }
  }, [search, orgId, channelId, channel, navigate]);

  // 首次水化有消息时滚动到最底部，使后续上滚阅读历史能准确脱离底部可视区
  useEffect(() => {
    if (!channelHydrated || !messages.length) return;
    if (didInitialScrollRef.current === channelKey) return;
    const el = feedRef.current;
    if (!el) return;
    didInitialScrollRef.current = channelKey;
    el.scrollTop = el.scrollHeight;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
  }, [channelHydrated, channelKey, messages.length]);

  const lastSeq = messages[messages.length - 1]?.seq ?? 0;
  useEffect(() => {
    // P1-01 / R8-P1-01 / R9-P2-03 / R11-P1-02：仅在前台获焦、消息处于可视底部且首次权威快照完成（channelHydrated）后推进已读，
    // 且始终以可信连续序号 contiguousSeq 为上限；后台返回前台或用户滚回底部时自动补交已读水位
    const safeReadSeq = Math.min(lastSeq, contiguousSeq);
    const canMarkRead = pageActive && isPageActiveNow() && isNearBottom && isNearBottomRef.current && channelHydrated && !deniedInfo && !!channel && safeReadSeq > 0;
    if (
      canMarkRead
      && safeReadSeq > channel.readSeq
      && !(lastMarkedReadRef.current.key === channelKey && lastMarkedReadRef.current.seq >= safeReadSeq)
    ) {
      lastMarkedReadRef.current = { key: channelKey, seq: safeReadSeq };
      void ImAPI.markRead(orgId, channelId, safeReadSeq).catch(() => {
        if (lastMarkedReadRef.current.key === channelKey && lastMarkedReadRef.current.seq === safeReadSeq) {
          lastMarkedReadRef.current = { key: channelKey, seq: channel.readSeq };
        }
      });
    }
    const el = feedRef.current;
    if (el && isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [pageActive, isNearBottom, channelHydrated, lastSeq, contiguousSeq, syncGap, channel, deniedInfo, orgId, channelId, channelKey]);

  const onDraftChange = (val: string) => {
    if (composerPending) return;
    pendingClientMsgIdRef.current = null;
    pendingPayloadKeyRef.current = null;
    setDraft(val);
    const m = /(?:^|\s)@([^\s@]{0,20})$/.exec(val);
    setMentionQuery(m ? m[1] : null);
  };

  const insertMention = (actorId: string, label: string) => {
    if (composerPending) return;
    pendingClientMsgIdRef.current = null;
    pendingPayloadKeyRef.current = null;
    setDraft(d => d.replace(/(^|\s)@[^\s@]{0,20}$/, `$1@${label} `));
    setPickedMentions(prev => [...new Set([...prev, actorId])]);
    setMentionQuery(null);
  };

  const handleSend = async () => {
    const content = draft.trim();
    // R11-P1-01：与发送按钮共用统一资格检查，附件上传期间禁止通过 Enter 或按钮提前发送
    if (composerPending || sending || uploading || uploadingRef.current || demoReader) return;
    const reqKey = channelKey;
    const reqDraftKey = draftKey;
    const reqUserId = auth.userId || "anon";
    const sentVersion = draftVersionRef.current;
    const reqOrgEpoch = useImStore.getState().orgEpoch;
    const reqChEpoch = useImStore.getState().channelEpoch[channelId] ?? 0;
    const authMapKey = `${orgId}:${channelId}`;
    const reqAuthEpoch = useImStore.getState().channelAuthEpoch[authMapKey] ?? 0;
    const isSameEpoch = () => {
      const s = useImStore.getState();
      return (auth.userId || "anon") === reqUserId
        && s.orgId === orgId
        && s.orgEpoch === reqOrgEpoch
        && (s.channelEpoch[channelId] ?? 0) === reqChEpoch
        && (s.channelAuthEpoch[authMapKey] ?? 0) === reqAuthEpoch;
    };
    const isSameAuth = () =>
      (auth.userId || "anon") === reqUserId
      && (useImStore.getState().channelAuthEpoch[authMapKey] ?? 0) === reqAuthEpoch;
    if (editing) {
      if (!content) return;
      const editId = editing.id;
      setSending(true);
      try {
        await ImAPI.edit(orgId, channelId, editId, content);
        if (!isSameEpoch()) return;
        const curSaved = imDrafts.get(reqDraftKey);
        if (!curSaved || curSaved.version === sentVersion) {
          if (activeKeyRef.current === reqKey && draftVersionRef.current === sentVersion) {
            setEditing(null);
            setDraft("");
          } else if (curSaved) {
            imDrafts.set(reqDraftKey, { ...curSaved, editing: null, draft: "", version: curSaved.version + 1 });
          }
        }
      } catch (e) { if (isSameEpoch()) toast(errorText(e)); }
      finally { if (activeKeyRef.current === reqKey) setSending(false); }
      return;
    }
    if (!content && !pendingFiles.length) return;
    setSending(true);
    // P1-02：clientMsgId 绑定到规范化载荷指纹（含 mentions），载荷未变时安全重试，载荷变化或服务端返回 409 时自动更换新 ID
    const payloadKey = composerPayloadKey(content, replyTo?.id ?? null, pendingFiles, pickedMentions);
    const clientMsgId = (pendingClientMsgIdRef.current && pendingPayloadKeyRef.current === payloadKey)
      ? pendingClientMsgIdRef.current
      : crypto.randomUUID();
    pendingClientMsgIdRef.current = clientMsgId;
    pendingPayloadKeyRef.current = payloadKey;
    const curDraft = imDrafts.get(reqDraftKey);
    if (curDraft) {
      imDrafts.set(reqDraftKey, { ...curDraft, pendingClientMsgId: clientMsgId, pendingPayloadKey: payloadKey });
    }
    // R11-P2-03：携带客户端当前已确认连续水位与缺口标志，避免存在补拉缺口时发送消息越过缺失消息推进 read_seq
    const sendState = useImStore.getState();
    const hasSendSyncGap = !!sendState.syncGap[channelId];
    const sendContigSeq = sendState.contiguousSeq[channelId] ?? 0;
    try {
      const { message } = await ImAPI.send(orgId, channelId, {
        content,
        clientMsgId,
        replyToId: replyTo?.id ?? null,
        mentions: pickedMentions,
        attachmentIds: pendingFiles.map(f => f.id),
        clientContiguousSeq: sendContigSeq,
        ...(hasSendSyncGap ? { syncGap: true } : {}),
      });
      if (!isSameEpoch()) {
        // R6-P1-03：发送期间若仅普通切换了组织（账号与成员授权代次均未变），且原草稿版本未变则安全清理已发草稿；绝不污染新组织或重入后草稿
        if (isSameAuth()) {
          const saved = imDrafts.get(reqDraftKey);
          if (saved && saved.version === sentVersion) imDrafts.delete(reqDraftKey);
        }
        return;
      }
      useImStore.getState().applyEvent(orgId, { type: "message_new", channelId, message });
      // P2-02：仅当组织/频道代次与草稿版本均未发生变化时清空草稿，避免用户在发送途中或重入后输入的新内容被误清
      const latestSaved = imDrafts.get(reqDraftKey);
      const unchanged = !latestSaved || latestSaved.version === sentVersion;
      if (unchanged) {
        imDrafts.delete(reqDraftKey);
        if (activeKeyRef.current === reqKey && draftVersionRef.current === sentVersion) {
          pendingClientMsgIdRef.current = null;
          pendingPayloadKeyRef.current = null;
          setDraft("");
          setReplyTo(null);
          setPendingFiles([]);
          setPickedMentions([]);
          requestAnimationFrame(() => {
            if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
          });
        }
      } else if (latestSaved && latestSaved.pendingClientMsgId === clientMsgId) {
        imDrafts.set(reqDraftKey, { ...latestSaved, pendingClientMsgId: null, pendingPayloadKey: null });
        if (activeKeyRef.current === reqKey && pendingClientMsgIdRef.current === clientMsgId) {
          pendingClientMsgIdRef.current = null;
          pendingPayloadKeyRef.current = null;
        }
      }
    } catch (e) {
      if (isSameEpoch() && e instanceof APIError && e.status === 409) {
        pendingClientMsgIdRef.current = null;
        pendingPayloadKeyRef.current = null;
        const latestSaved = imDrafts.get(reqDraftKey);
        if (latestSaved) {
          imDrafts.set(reqDraftKey, { ...latestSaved, pendingClientMsgId: null, pendingPayloadKey: null });
        }
      }
      if (isSameEpoch()) toast(errorText(e));
    }
    finally { if (activeKeyRef.current === reqKey) setSending(false); }
  };

  const botStream = useImStore(s => s.botStreams[channelId] ?? null);
  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    const list = [
      ...(channel?.kind !== "dm" ? [{ actorId: "@all", name: t("所有人"), isBot: false }] : []),
      ...members.filter(m => m.actorId !== meActor).map(m => ({ actorId: m.actorId, name: m.name, isBot: isBotActor(m.actorId) })),
    ];
    return list.filter(x => x.name.toLowerCase().includes(q)).slice(0, 8);
  }, [mentionQuery, members, channel?.kind, meActor]);

  useEffect(() => {
    setMentionIdx(0);
  }, [mentionQuery, mentionCandidates.length]);

  const onPickFiles = async (files: FileList | File[] | null) => {
    if (composerPending || uploadingRef.current || !files?.length) return;
    const picked = Array.from(files);
    // R11-P2-01：与服务端共享 IM_MAX_ATTACHMENTS 上限，超出时明确提示并拒绝本次超限添加，绝不静默截断
    if (pendingFiles.length + picked.length > IM_MAX_ATTACHMENTS) {
      toast(t("单条消息最多附加 {n} 个文件", { n: IM_MAX_ATTACHMENTS }));
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    const reqKey = channelKey;
    const reqDraftKey = draftKey;
    const reqUserId = auth.userId || "anon";
    const reqOrgEpoch = useImStore.getState().orgEpoch;
    const reqChEpoch = useImStore.getState().channelEpoch[channelId] ?? 0;
    const authMapKey = `${orgId}:${channelId}`;
    const reqAuthEpoch = useImStore.getState().channelAuthEpoch[authMapKey] ?? 0;
    const isSameEpoch = () => {
      const s = useImStore.getState();
      return (auth.userId || "anon") === reqUserId
        && s.orgId === orgId
        && s.orgEpoch === reqOrgEpoch
        && (s.channelEpoch[channelId] ?? 0) === reqChEpoch
        && (s.channelAuthEpoch[authMapKey] ?? 0) === reqAuthEpoch;
    };
    uploadingRef.current = true;
    setUploading(true);
    try {
      for (const f of picked) {
        if (f.size > IM_MAX_FILE_BYTES) {
          toast(t("文件「{name}」超过 20 MB 上限", { name: f.name }));
          continue;
        }
        const uploaded = await ImAPI.uploadFile(orgId, channelId, f);
        // R6-P1-03：上传返回时若组织/频道代次已变化，直接丢弃迟到附件且绝不误删或污染其他组织/新草稿
        if (!isSameEpoch()) return;
        if (activeKeyRef.current === reqKey) {
          pendingClientMsgIdRef.current = null;
          pendingPayloadKeyRef.current = null;
          setPendingFiles(prev => [...prev, uploaded]);
        } else {
          const prev = imDrafts.get(reqDraftKey);
          if (prev) {
            imDrafts.set(reqDraftKey, {
              ...prev,
              pendingFiles: [...prev.pendingFiles, uploaded],
              pendingClientMsgId: null,
              pendingPayloadKey: null,
              version: prev.version + 1,
            });
          }
        }
      }
    } catch (e) { if (isSameEpoch()) toast(errorText(e)); }
    finally {
      if (activeKeyRef.current === reqKey) {
        uploadingRef.current = false;
        setUploading(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    }
  };

  const wrapSelection = (before: string, after = before, fallback = "") => {
    if (composerPending) return;
    const ta = textareaRef.current;
    if (!ta) {
      onDraftChange(draft + before + fallback + after);
      return;
    }
    const start = ta.selectionStart ?? draft.length;
    const end = ta.selectionEnd ?? draft.length;
    const sel = draft.slice(start, end) || fallback;
    const next = draft.slice(0, start) + before + sel + after + draft.slice(end);
    onDraftChange(next);
    requestAnimationFrame(() => {
      ta.focus();
      const cursorStart = start + before.length;
      ta.setSelectionRange(cursorStart, cursorStart + sel.length);
    });
  };

  const insertAtCursor = (text: string) => {
    if (composerPending) return;
    const ta = textareaRef.current;
    if (!ta) {
      onDraftChange(draft + text);
      return;
    }
    const start = ta.selectionStart ?? draft.length;
    const end = ta.selectionEnd ?? draft.length;
    const next = draft.slice(0, start) + text + draft.slice(end);
    onDraftChange(next);
    requestAnimationFrame(() => {
      ta.focus();
      const pos = start + text.length;
      ta.setSelectionRange(pos, pos);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composerPending) return;
    if (mentionCandidates.length > 0 && !e.nativeEvent.isComposing) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIdx(i => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIdx(i => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const picked = mentionCandidates[mentionIdx] ?? mentionCandidates[0];
        if (picked) insertMention(picked.actorId, picked.name);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }
    if (e.key === "Escape") {
      if (emojiPopOpen) { setEmojiPopOpen(false); return; }
      if (editing) { e.preventDefault(); setEditing(null); setDraft(""); return; }
      if (replyTo) { e.preventDefault(); setReplyTo(null); return; }
    }
    // Slack 经典快捷键：空输入框按 ↑ 快速编辑自己最近一条文本消息
    if (e.key === "ArrowUp" && !draft && !editing && !replyTo && !e.nativeEvent.isComposing && !channel?.archivedAt && !demoReader) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.senderId === meActor && m.kind === "text" && !m.recalledAt) {
          e.preventDefault();
          setEditing(m);
          setDraft(m.content);
          break;
        }
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (sending || uploading || uploadingRef.current || demoReader) return;
      void handleSend();
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (composerPending || editing || channel?.archivedAt || demoReader) return;
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length > 0) {
      e.preventDefault();
      void onPickFiles(files);
    }
  };

  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (composerPending || editing || channel?.archivedAt || demoReader) return;
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.preventDefault();
  };

  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    if (composerPending || editing || channel?.archivedAt || demoReader) return;
    const files = e.dataTransfer?.files;
    if (files?.length) void onPickFiles(files);
  };

  const copyMessageText = async (content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      toast(t("已复制"));
    } catch {
      toast(t("复制失败"));
    }
  };

  const scrollToBottom = () => {
    const el = feedRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    isNearBottomRef.current = true;
    setIsNearBottom(true);
  };

  const runSearch = async () => {
    const q = searchQ.trim();
    if (!q || deniedInfo || error) { setSearchHits(null); return; }
    const reqKey = channelKey;
    const init = useImStore.getState();
    const reqOrgEpoch = init.orgEpoch;
    const reqChEpoch = init.channelEpoch[channelId] ?? 0;
    const authMapKey = `${orgId}:${channelId}`;
    const reqAuthEpoch = init.channelAuthEpoch[authMapKey] ?? 0;
    const isSearchFresh = () => {
      const s = useImStore.getState();
      return activeKeyRef.current === reqKey
        && s.orgId === orgId
        && s.orgEpoch === reqOrgEpoch
        && (s.channelEpoch[channelId] ?? 0) === reqChEpoch
        && (s.channelAuthEpoch[authMapKey] ?? 0) === reqAuthEpoch
        && !s.accessDenied[channelId];
    };
    try {
      const res = await ImAPI.search(orgId, channelId, q);
      // R9-P1-03：搜索请求在途期间若用户被移出或重新授权，立即丢弃迟到搜索结果
      if (isSearchFresh()) setSearchHits(res.messages);
    } catch (e) { if (isSearchFresh()) toast(errorText(e)); }
  };

  const botDm = channel ? isBotChannel(channel) : false;
  const selfDm = channel ? isSelfDmChannel(channel) : false;
  const title = channel?.name || t("会话");
  const headerTitle = selfDm
    ? `${title} (${t("我")})`
    : channel && channel.kind !== "dm"
      ? `# ${title}`
      : title;
  const subtitle = channel
    ? (selfDm
      ? t("个人空间")
      : botDm
        ? (channel.peerActorType === "org_bot" ? t("组织助手") : t("对外助理"))
        : channel.kind === "dm"
          ? (channel.peerUserId && onlineSet.has(channel.peerUserId) ? t("在线") : t("离线"))
          : "")
    : "";

  const activeCall = useHuddleStore((s) => s.activeCall);
  const channelMeeting = useHuddleStore((s) => s.meetingsByChannel[channelId] ?? null);
  const liveMeetingId = channelMeeting?.id ?? channel?.activeMeetingId ?? null;
  const liveMeetingCount = channelMeeting
    ? channelMeeting.participants.filter((p) => p.state === "joined").length
    : (channel?.activeMeetingCount ?? 0);
  const inThisCall = !!activeCall && activeCall.channelId === channelId;

  const launchHuddle = async (kind: "direct_audio" | "direct_video" | "group_meeting") => {
    try {
      if (liveMeetingId) {
        await useHuddleStore.getState().joinCall(orgId, channelId, title, liveMeetingId, kind === "direct_video");
      } else {
        await useHuddleStore.getState().startCall(orgId, channelId, title, kind);
      }
    } catch (e) {
      toast(errorText(e));
    }
  };

  const displayError = error || (deniedInfo ? (deniedInfo.message || t("你已不在该会话中或无权访问")) : "");
  const composerPlaceholder = composerPending
    ? t("正在加载…")
    : selfDm
      ? t("记点什么… 支持 Markdown、粘贴截图或拖拽文件")
      : channel?.kind === "dm"
        ? t("发消息给 {name}…", { name: title })
        : t("发消息到 #{name}…（@ 提及成员或助手）", { name: title });

  const firstUnreadMsgId = useMemo(() => {
    if (!unreadAnchorSeq) return null;
    const hit = messages.find(m => m.seq > unreadAnchorSeq && m.senderId !== meActor);
    return hit?.id ?? null;
  }, [messages, unreadAnchorSeq, meActor]);

  return (
    <div className="team-page">
      <TopBar
        menu={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            {menu}
            <button className="icon-btn mobile-only" aria-label={t("返回")} onClick={() => navigate(`/team/${encodeURIComponent(orgId)}`)}>
              <ChevronLeft size={18} />
            </button>
          </span>
        }
        title={`${headerTitle}${subtitle ? ` · ${subtitle}` : ""}`}
      >
        {channel && channel.kind !== "dm" && !displayError && !deniedInfo && (
          <button
            type="button"
            className="team-header-pill team-header-members"
            title={t("查看群成员与设置")}
            onClick={() => setSettingsOpen(true)}
          >
            <Users size={13} />
            <span>{channel.memberCount}</span>
          </button>
        )}
        {channel && !channel.archivedAt && !botDm && !selfDm && (
          channel.kind === "dm" ? (
            <>
              <button className="icon-btn" title={t("语音通话")} aria-label={t("语音通话")} onClick={() => void launchHuddle("direct_audio")}>
                <Phone size={16} />
              </button>
              <button className="icon-btn" title={t("视频通话")} aria-label={t("视频通话")} onClick={() => void launchHuddle("direct_video")}>
                <Video size={16} />
              </button>
            </>
          ) : (
            <button
              className={`team-header-pill ${liveMeetingId ? "live" : ""}`}
              title={liveMeetingId ? t("加入通话") : t("发起群组通话")}
              aria-label={liveMeetingId ? t("加入通话") : t("发起群组通话")}
              onClick={() => void launchHuddle("group_meeting")}
            >
              <Phone size={13} />
              <span className="team-header-pill-label">{liveMeetingId ? t("加入通话") : t("Huddle")}</span>
            </button>
          )
        )}
        {!displayError && !deniedInfo && (
          <button className={`icon-btn ${searchOpen ? "on" : ""}`} title={t("搜索本会话消息")} aria-label={t("搜索本会话消息")} onClick={() => { setSearchOpen(!searchOpen); setSearchHits(null); }}>
            <Search size={16} />
          </button>
        )}
        {channel && !displayError && !deniedInfo && (
          <button className="icon-btn" title={t("会话设置")} aria-label={t("会话设置")} onClick={() => setSettingsOpen(true)}>
            <Settings size={16} />
          </button>
        )}
      </TopBar>

      {pendingCallPrompt && channel && (
        <div className="team-huddle-banner" role="region" aria-label={t("收到通话邀请")}>
          <span className="team-huddle-banner-info">
            {pendingCallPrompt.withVideo ? <Video size={14} /> : <Phone size={14} />}
            <span>{t("收到通话邀请")}</span>
          </span>
          <span style={{ display: "inline-flex", gap: 6 }}>
            <button
              className="btn sm ghost"
              onClick={() => setPendingCallPrompt(null)}
            >
              {t("取消")}
            </button>
            <button
              className="btn sm primary"
              onClick={() => {
                const target = pendingCallPrompt;
                setPendingCallPrompt(null);
                void useHuddleStore.getState()
                  .joinCall(orgId, channelId, channel.name, target.meetingId, target.withVideo)
                  .catch(e => toast(errorText(e)));
              }}
            >
              {t("加入通话")}
            </button>
          </span>
        </div>
      )}

      {liveMeetingId && (
        <div className="team-huddle-banner">
          <span className="team-huddle-banner-info">
            <Phone size={14} />
            <span>{t("通话进行中 · {n} 人", { n: Math.max(1, liveMeetingCount) })}</span>
          </span>
          <button
            className="btn sm primary"
            onClick={() => inThisCall ? useHuddleStore.getState().setMinimized(false) : void launchHuddle(channel?.kind === "dm" ? "direct_audio" : "group_meeting")}
          >
            {inThisCall ? t("返回通话") : t("加入")}
          </button>
        </div>
      )}

      {channel?.announcement && (
        <div className="team-announcement"><strong>{t("群公告")}：</strong><span>{channel.announcement}</span></div>
      )}

      {searchOpen && !displayError && !deniedInfo && (
        <>
          <div className="team-search-bar">
            <input
              className="input"
              value={searchQ}
              onChange={e => setSearchQ(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") void runSearch(); }}
              placeholder={t("搜索当前会话消息…")}
              autoFocus
            />
            <button className="btn sm" onClick={() => void runSearch()}>{t("搜索")}</button>
            <button className="icon-btn sm" onClick={() => { setSearchOpen(false); setSearchHits(null); }} aria-label={t("关闭")}><X size={15} /></button>
          </div>
          {searchHits !== null && (
            <div className="team-search-results">
              {searchHits.length ? searchHits.map(h => (
                <div key={h.id} className="team-search-hit">
                  <small>{h.senderName} · {formatTime(h.createdAt)}</small>
                  <div>{h.content}</div>
                </div>
              )) : <small className="hint">{t("没有找到匹配消息")}</small>}
            </div>
          )}
        </>
      )}

      <div
        className="team-chat-wrap"
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {dragging && (
          <div className="team-drop-overlay">
            <Upload size={26} />
            <span>{t("松开即可上传附件")}</span>
          </div>
        )}
        {displayError ? (
          <div className="empty">
            <p role="alert">{displayError}</p>
            <div style={{ display: "inline-flex", gap: 8, marginTop: 12 }}>
              <button className="btn sm" onClick={() => navigate(`/team/${encodeURIComponent(orgId)}`, { replace: true })}>
                {t("返回消息列表")}
              </button>
              <button className="btn sm ghost" onClick={() => { setError(""); setRetryNonce(n => n + 1); }}>
                {t("重试")}
              </button>
            </div>
          </div>
        ) : loading && !messages.length ? (
          <div className="empty">{t("正在加载…")}</div>
        ) : (
          <div className="team-feed" ref={feedRef} onScroll={onFeedScroll}>
            {hasMore ? (
              <button className="btn sm ghost team-load-more" onClick={() => void useImStore.getState().loadMore(orgId, channelId).catch(e => toast(errorText(e)))}>
                {t("加载更早消息")}
              </button>
            ) : channel && (
              <div className="team-channel-hero">
                <div className="team-channel-hero-top">
                  <span className={`team-channel-hero-icon ${selfDm ? "self" : botDm ? "ai" : channel.kind === "dm" ? avatarTone(channel.peerActorId || channel.id) : ""}`}>
                    {botDm ? <Bot size={22} /> : channel.kind === "dm" ? Array.from(title)[0] : channel.kind === "dept" ? <Building2 size={22} /> : <Hash size={22} />}
                  </span>
                  <div>
                    <h2 className="team-channel-hero-title">
                      <span>{title}</span>
                      {selfDm && <span className="team-self-tag">{t("我")}</span>}
                      {botDm && <span className="team-ai-tag">AI</span>}
                    </h2>
                  </div>
                </div>
                <p className="team-channel-hero-desc">
                  {selfDm
                    ? t("这是只属于你的空间。可以随时记录灵感、保存草稿、给自己发文件或链接，并在所有登录设备间实时同步。")
                    : botDm
                      ? t("直接发送消息即可向 {name} 提问。", { name: title })
                      : channel.kind === "dm"
                        ? t("这是你与 {name} 的 1:1 私聊起点。", { name: title })
                        : t("欢迎来到 #{name}，当前共有 {n} 位成员。", { name: title, n: channel.memberCount })}
                </p>
                {selfDm && (
                  <div className="team-channel-hero-tips">
                    <span className="team-channel-hero-tip">{t("支持 Markdown 与代码块")}</span>
                    <span className="team-channel-hero-tip">{t("支持粘贴截图与拖拽文件")}</span>
                    <span className="team-channel-hero-tip">{t("跨设备实时同步")}</span>
                  </div>
                )}
              </div>
            )}

            {messages.map((msg, idx) => {
              const prev = idx > 0 ? messages[idx - 1] : undefined;
              const showDateDivider = !prev || calendarDayKey(prev.createdAt) !== calendarDayKey(msg.createdAt);
              const showUnreadDivider = firstUnreadMsgId === msg.id;
              const grouped = !showDateDivider && !showUnreadDivider && isGroupedWithPrev(prev, msg);

              const dividers = (
                <>
                  {showDateDivider && (
                    <div className="team-date-divider" role="separator">
                      <span className="team-date-pill">{formatDateDivider(msg.createdAt)}</span>
                    </div>
                  )}
                  {showUnreadDivider && (
                    <div className="team-unread-divider" role="separator">
                      <span>{t("新消息")}</span>
                    </div>
                  )}
                </>
              );

              if (msg.kind === "system") {
                return (
                  <div key={msg.id} style={{ display: "contents" }}>
                    {dividers}
                    <div className="team-sys-msg">{msg.content}</div>
                  </div>
                );
              }
              if (msg.kind === "call_card") {
                return (
                  <div key={msg.id} style={{ display: "contents" }}>
                    {dividers}
                    <div className="team-call-card">
                      <div className="team-call-card-head">
                        <Phone size={13} />
                        <span>{formatTime(msg.createdAt)}</span>
                      </div>
                      <div className="team-call-card-body">
                        <ReactMarkdown remarkPlugins={[remarkGfm, remarkCjkFriendly]}>{msg.content}</ReactMarkdown>
                      </div>
                    </div>
                  </div>
                );
              }
              if (msg.kind === "ai_card") {
                return (
                  <div key={msg.id} style={{ display: "contents" }}>
                    {dividers}
                    <div className="team-ai-card">
                      <div className="team-call-card-head">
                        <Bot size={13} />
                        <span>{msg.senderName}</span>
                        <span className="team-ai-tag">AI</span>
                        <span>{formatTime(msg.createdAt)}</span>
                      </div>
                      <div className="team-call-card-body">
                        <ReactMarkdown remarkPlugins={[remarkGfm, remarkCjkFriendly]}>{msg.content}</ReactMarkdown>
                      </div>
                    </div>
                  </div>
                );
              }

              const mine = msg.senderId === meActor;
              const isAiMsg = msg.senderType !== "user";
              const isGroupAdmin = channel && channel.kind !== "dm" && (channel.myRole === "owner" || channel.myRole === "admin");
              const canRecall = !msg.recalledAt && (isGroupAdmin || (mine && Date.now() - msg.createdAt <= IM_RECALL_WINDOW_MS));
              const toneClass = isAiMsg ? "ai" : avatarTone(msg.senderId);

              return (
                <div key={msg.id} style={{ display: "contents" }}>
                  {dividers}
                  <div className={`team-msg ${mine ? "mine" : ""} ${grouped ? "grouped" : ""}`}>
                    <div className="team-msg-gutter">
                      {grouped ? (
                        <span className="team-msg-gutter-time" title={formatTime(msg.createdAt)}>{formatClockTime(msg.createdAt)}</span>
                      ) : (
                        <div className={`team-msg-avatar ${toneClass}`} title={msg.senderName}>
                          {isAiMsg ? <Bot size={16} /> : Array.from(msg.senderName || "?")[0]}
                        </div>
                      )}
                    </div>
                    <div className="team-msg-content">
                      {!grouped && (
                        <div className="team-msg-meta">
                          <strong>{msg.senderName}</strong>
                          {mine && selfDm && <span className="team-self-tag">{t("我")}</span>}
                          {isAiMsg && <span className="team-ai-tag">AI</span>}
                          {msg.senderOwnerName && <span>· {msg.senderOwnerName}</span>}
                          <span className="team-msg-time" title={formatTime(msg.createdAt)}>{formatClockTime(msg.createdAt)}</span>
                          {msg.editedAt && !msg.recalledAt && <span className="team-msg-edited">({t("已编辑")})</span>}
                        </div>
                      )}
                      {msg.recalledAt ? (
                        <div className="team-msg-recalled">{t("撤回了一条消息")}</div>
                      ) : (
                        <>
                          <div className="team-msg-bubble">
                            {msg.replyTo && (
                              <div className="team-reply-quote">
                                <strong>{msg.replyTo.senderName}</strong>
                                <span>{msg.replyTo.recalled ? t("原消息已不可见") : msg.replyTo.content}</span>
                              </div>
                            )}
                            {msg.content && (
                              <ReactMarkdown remarkPlugins={[remarkGfm, remarkCjkFriendly]}>{msg.content}</ReactMarkdown>
                            )}
                            {grouped && msg.editedAt && (
                              <span className="team-msg-edited"> ({t("已编辑")})</span>
                            )}
                            {msg.attachments.length > 0 && (
                              <div className="team-attachments">
                                {msg.attachments.map(att => INLINE_IMG_MIMES.has(att.mime.toLowerCase()) ? (
                                  <a key={att.id} href={ImAPI.fileUrl(orgId, channelId, att.id, false)} target="_blank" rel="noreferrer">
                                    <img className="team-att-img" src={ImAPI.fileUrl(orgId, channelId, att.id, true)} alt={att.name} />
                                  </a>
                                ) : (
                                  <a key={att.id} className="team-att-file" href={ImAPI.fileUrl(orgId, channelId, att.id, false)} download={att.name}>
                                    <Paperclip size={13} /><span>{att.name}</span>
                                    <small>{formatFileSize(att.size)}</small>
                                  </a>
                                ))}
                              </div>
                            )}
                          </div>
                          {msg.reactions.length > 0 && (
                            <div className="team-reactions">
                              {msg.reactions.map(r => (
                                <button
                                  key={r.emoji}
                                  className={`team-react-pill ${r.actors.includes(meActor) ? "on" : ""}`}
                                  onClick={() => void ImAPI.react(orgId, channelId, msg.id, r.emoji).catch(e => toast(errorText(e)))}
                                >
                                  <span>{r.emoji}</span>
                                  <span>{r.actors.length}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                    {!msg.recalledAt && !channel?.archivedAt && !demoReader && (
                      <div className="team-msg-actions">
                        {QUICK_EMOJIS.slice(0, 3).map(em => (
                          <button key={em} className="icon-btn xs" title={em} onClick={() => void ImAPI.react(orgId, channelId, msg.id, em).catch(e => toast(errorText(e)))}>{em}</button>
                        ))}
                        <button className="icon-btn xs" title={t("回复")} disabled={composerPending} onClick={() => { if (composerPending) return; setEditing(null); setReplyTo(msg); textareaRef.current?.focus(); }}><Reply size={13} /></button>
                        {msg.content && (
                          <button className="icon-btn xs" title={t("复制")} onClick={() => void copyMessageText(msg.content)}><Copy size={13} /></button>
                        )}
                        {mine && msg.kind === "text" && (
                          <button className="icon-btn xs" title={t("编辑")} disabled={composerPending} onClick={() => { if (composerPending) return; setReplyTo(null); setEditing(msg); setDraft(msg.content); textareaRef.current?.focus(); }}><Edit3 size={13} /></button>
                        )}
                        {canRecall && (
                          <button className="icon-btn xs" title={t("撤回")} onClick={() => void ImAPI.recall(orgId, channelId, msg.id).catch(e => toast(errorText(e)))}><RotateCcw size={13} /></button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}

            {botStream && (
              <div className="team-msg">
                <div className="team-msg-gutter">
                  <div className="team-msg-avatar ai"><Bot size={16} /></div>
                </div>
                <div className="team-msg-content">
                  <div className="team-msg-meta">
                    <strong>{botStream.botName || t("AI 助手")}</strong>
                    <span className="team-ai-tag">AI</span>
                    <span>{t("正在回复…")}</span>
                  </div>
                  <div className="team-msg-bubble streaming">
                    {botStream.text ? (
                      <ReactMarkdown remarkPlugins={[remarkGfm, remarkCjkFriendly]}>{botStream.text}</ReactMarkdown>
                    ) : (
                      <span className="hint">{t("正在思考…")}</span>
                    )}
                    <div className="team-stream-foot">
                      <span>{t("流式生成中")}</span>
                      <button
                        className="btn xs ghost"
                        onClick={() => void ImAPI.abortBotRun(orgId, channelId).catch(e => toast(errorText(e)))}
                      >
                        <Square size={11} />{t("停止生成")}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {!isNearBottom && !displayError && !loading && messages.length > 0 && (
          <button type="button" className="team-jump-bottom" onClick={scrollToBottom}>
            <ArrowDown size={13} />
            <span>{t("跳到最新")}</span>
          </button>
        )}

        {displayError ? null : channel?.archivedAt ? (
          <div className="team-composer"><small className="hint">{t("该群组已归档，无法发送新消息。")}</small></div>
        ) : (
          <div className="team-composer">
            {mentionCandidates.length > 0 && (
              <div className="team-mention-pop" role="listbox">
                {mentionCandidates.map((c, idx) => (
                  <button
                    key={c.actorId}
                    type="button"
                    className={`team-mention-item ${idx === mentionIdx ? "selected" : ""}`}
                    onMouseEnter={() => setMentionIdx(idx)}
                    onClick={() => insertMention(c.actorId, c.name)}
                  >
                    <span>@{c.name}</span>
                    {c.isBot && <span className="team-ai-tag">AI</span>}
                  </button>
                ))}
              </div>
            )}
            <div className={`team-composer-box ${composerPending ? "disabled" : ""}`}>
              {replyTo && (
                <div className="team-composer-banner">
                  <span>{t("回复 {name}：{text}", { name: replyTo.senderName, text: replyTo.content.slice(0, 60) })}</span>
                  <button className="icon-btn xs" onClick={() => setReplyTo(null)} aria-label={t("取消回复")}><X size={13} /></button>
                </div>
              )}
              {editing && (
                <div className="team-composer-banner">
                  <span>{t("正在编辑消息")}</span>
                  <button className="icon-btn xs" onClick={() => { setEditing(null); setDraft(""); }} aria-label={t("取消编辑")}><X size={13} /></button>
                </div>
              )}
              {pendingFiles.length > 0 && (
                <div className="team-composer-files">
                  {pendingFiles.map(f => (
                    <span key={f.id} className="team-att-file">
                      <Paperclip size={12} /><span>{f.name}</span>
                      <button className="icon-btn xs" onClick={() => setPendingFiles(p => p.filter(x => x.id !== f.id))} aria-label={t("移除附件")}><X size={11} /></button>
                    </span>
                  ))}
                </div>
              )}
              <div className="team-composer-input-wrap">
                <input ref={fileInputRef} type="file" hidden multiple disabled={composerPending} onChange={e => void onPickFiles(e.target.files)} />
                <textarea
                  ref={textareaRef}
                  value={draft}
                  disabled={composerPending}
                  aria-busy={composerPending}
                  onChange={e => onDraftChange(e.target.value)}
                  onKeyDown={onKeyDown}
                  onPaste={onPaste}
                  placeholder={composerPlaceholder}
                  rows={1}
                />
              </div>
              <div className="team-composer-toolbar">
                <div className="team-composer-tools">
                  <button
                    type="button"
                    className="icon-btn sm"
                    disabled={composerPending || uploading || !!editing}
                    title={t("上传文件（上限 20 MB）")}
                    aria-label={t("上传文件（上限 20 MB）")}
                    onClick={() => {
                      if (pendingFiles.length >= IM_MAX_ATTACHMENTS) {
                        toast(t("单条消息最多附加 {n} 个文件", { n: IM_MAX_ATTACHMENTS }));
                        return;
                      }
                      fileInputRef.current?.click();
                    }}
                  >
                    <Paperclip size={16} />
                  </button>
                  {!selfDm && (
                    <button
                      type="button"
                      className="icon-btn sm"
                      disabled={composerPending}
                      title={t("提及成员或助手")}
                      aria-label={t("提及成员或助手")}
                      onClick={() => insertAtCursor(draft && !/\s$/.test(draft) ? " @" : "@")}
                    >
                      <AtSign size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn sm"
                    disabled={composerPending}
                    title={t("插入表情")}
                    aria-label={t("插入表情")}
                    onClick={() => setEmojiPopOpen(v => !v)}
                  >
                    <Smile size={16} />
                  </button>
                  {emojiPopOpen && (
                    <div className="team-emoji-pop" role="menu">
                      {QUICK_EMOJIS.map(em => (
                        <button
                          key={em}
                          type="button"
                          className="icon-btn xs"
                          onClick={() => { insertAtCursor(em); setEmojiPopOpen(false); }}
                        >
                          {em}
                        </button>
                      ))}
                    </div>
                  )}
                  <span className="team-composer-sep team-composer-fmt" />
                  <button
                    type="button"
                    className="icon-btn sm team-composer-fmt"
                    disabled={composerPending}
                    title={t("加粗")}
                    aria-label={t("加粗")}
                    onClick={() => wrapSelection("**", "**")}
                  >
                    <Bold size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm team-composer-fmt"
                    disabled={composerPending}
                    title={t("斜体")}
                    aria-label={t("斜体")}
                    onClick={() => wrapSelection("*", "*")}
                  >
                    <Italic size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm team-composer-fmt"
                    disabled={composerPending}
                    title={t("行内代码")}
                    aria-label={t("行内代码")}
                    onClick={() => wrapSelection("`", "`")}
                  >
                    <Code size={15} />
                  </button>
                </div>
                <div className="team-composer-right">
                  {uploading ? (
                    <span className="team-composer-hint">{t("正在上传…")}</span>
                  ) : (
                    <span className="team-composer-hint">{t("Enter 发送 · Shift+Enter 换行")}</span>
                  )}
                  <button
                    className="btn primary sm"
                    disabled={composerPending || sending || uploading || demoReader || (!draft.trim() && !pendingFiles.length)}
                    onClick={() => void handleSend()}
                  >
                    {editing ? <Check size={15} /> : <Send size={15} />}
                    <span>{editing ? t("保存") : t("发送")}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {settingsOpen && channel && (
        <ChannelSettingsModal
          orgId={orgId}
          channel={channel}
          members={members}
          onClose={() => setSettingsOpen(false)}
          onLeft={() => { setSettingsOpen(false); navigate(`/team/${encodeURIComponent(orgId)}`); }}
        />
      )}
    </div>
  );
}

// MARK: 发起私聊 / 新建群聊弹窗

function NewChannelModal({ orgId, initialTab, onClose, onCreated }: {
  orgId: string;
  initialTab: "dm" | "group";
  onClose: () => void;
  onCreated: (ch: ImChannelSummary) => void;
}) {
  const [tab, setTab] = useState<"dm" | "group">(initialTab);
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [assistants, setAssistants] = useState<OrgAssistantsState | null>(null);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [pickedBots, setPickedBots] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    Promise.all([Orgs.members(orgId), Orgs.assistants(orgId).catch(() => null)])
      .then(([m, a]) => { setMembers(m); setAssistants(a); })
      .catch(e => setErr(errorText(e)));
  }, [orgId]);

  const others = members.filter(m => m.userId !== auth.userId);
  const enabledBots = (assistants?.bots ?? []).filter(b => b.enabled);
  const colleagueAssistants = (assistants?.memberAssistants ?? []).filter(a => a.enabled && a.userId !== auth.userId);
  const allEnabledAssistants = [
    ...enabledBots.map(b => ({ actorId: b.actorId, label: b.name, sub: t("组织助手") })),
    ...(assistants?.memberAssistants ?? []).filter(a => a.enabled).map(a => ({ actorId: a.actorId, label: a.displayName, sub: a.ownerName })),
  ];

  const submitGroup = async () => {
    if (!name.trim() || busy) return;
    setBusy(true); setErr("");
    try {
      const { channel } = await ImAPI.createGroup(orgId, name.trim(), [...picked], [...pickedBots]);
      onCreated(channel);
    } catch (e) { setErr(errorText(e)); setBusy(false); }
  };

  const startDm = async (uid: string) => {
    if (busy) return;
    setBusy(true); setErr("");
    try {
      const { channel } = await ImAPI.createDm(orgId, uid);
      onCreated(channel);
    } catch (e) { setErr(errorText(e)); setBusy(false); }
  };

  const startActorDm = async (actorId: string) => {
    if (busy) return;
    setBusy(true); setErr("");
    try {
      const { channel } = await ImAPI.createActorDm(orgId, actorId);
      onCreated(channel);
    } catch (e) { setErr(errorText(e)); setBusy(false); }
  };

  return (
    <Modal
      title={t("发起会话")}
      onClose={() => { if (!busy) onClose(); }}
      actions={tab === "group" ? (
        <>
          <button className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
          <button className="btn primary" disabled={busy || !name.trim()} onClick={() => void submitGroup()}>{t("创建群聊")}</button>
        </>
      ) : (
        <button className="btn ghost" onClick={onClose}>{t("关闭")}</button>
      )}
    >
      <div className="segmented" style={{ marginBottom: 12 }}>
        <button className={tab === "group" ? "on" : ""} onClick={() => setTab("group")}>{t("新建群聊")}</button>
        <button className={tab === "dm" ? "on" : ""} onClick={() => setTab("dm")}>{t("1:1 私聊")}</button>
      </div>
      {tab === "group" ? (
        <>
          <label className="field">
            <span>{t("群名称")}</span>
            <input className="input" maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder={t("例如：产品评审群")} autoFocus />
          </label>
          <div style={{ marginTop: 10 }}><strong>{t("选择初始成员")}</strong></div>
          <div className="team-modal-list">
            {others.map(m => (
              <label key={m.userId} className="team-modal-check">
                <input
                  type="checkbox"
                  checked={picked.has(m.userId)}
                  onChange={e => {
                    const next = new Set(picked);
                    if (e.target.checked) next.add(m.userId); else next.delete(m.userId);
                    setPicked(next);
                  }}
                />
                <span>{m.name || m.email || m.userId}</span>
              </label>
            ))}
            {allEnabledAssistants.map(bot => (
              <label key={bot.actorId} className="team-modal-check">
                <input
                  type="checkbox"
                  checked={pickedBots.has(bot.actorId)}
                  onChange={e => {
                    const next = new Set(pickedBots);
                    if (e.target.checked) next.add(bot.actorId); else next.delete(bot.actorId);
                    setPickedBots(next);
                  }}
                />
                <span>{bot.label}</span>
                <span className="team-ai-tag">AI</span>
                <small className="hint">{bot.sub}</small>
              </label>
            ))}
          </div>
        </>
      ) : (
        <div className="team-modal-list">
          {auth.userId && (
            <button key="__self__" className="team-ch-row" disabled={busy} onClick={() => void startDm(auth.userId!)}>
              <span className="team-ch-avatar self">{Array.from(selfDisplayName())[0]}</span>
              <span className="team-ch-body">
                <span className="team-ch-top">
                  <span className="team-ch-name">{selfDisplayName()}</span>
                  <span className="team-self-tag">{t("我")}</span>
                </span>
                <span className="team-ch-sub">
                  <span className="team-ch-preview">{t("给自己发消息、草稿与文件")}</span>
                </span>
              </span>
            </button>
          )}
          {others.map(m => (
            <button key={m.userId} className="team-ch-row" disabled={busy} onClick={() => void startDm(m.userId)}>
              <span className={`team-ch-avatar ${avatarTone(userActor(m.userId))}`}>{Array.from(m.name || m.email || m.userId)[0]}</span>
              <span>{m.name || m.email || m.userId}</span>
            </button>
          ))}
          {enabledBots.map(b => (
            <button key={b.actorId} className="team-ch-row" disabled={busy} onClick={() => void startActorDm(b.actorId)}>
              <span className="team-ch-avatar ai"><Bot size={15} /></span>
              <span>{b.name}</span>
              <span className="team-ai-tag">AI</span>
            </button>
          ))}
          {colleagueAssistants.map(ma => (
            <button key={ma.actorId} className="team-ch-row" disabled={busy} onClick={() => void startActorDm(ma.actorId)}>
              <span className="team-ch-avatar ai"><Bot size={15} /></span>
              <span>{ma.displayName}</span>
              <span className="team-ai-tag">AI</span>
            </button>
          ))}
          {!auth.userId && !others.length && !enabledBots.length && !colleagueAssistants.length && <p className="hint">{t("暂无其他组织成员")}</p>}
        </div>
      )}
      {err && <p role="alert" className="error-text">{err}</p>}
    </Modal>
  );
}

// MARK: 会话设置与拉人/拉助手入群（含「允许查看历史消息」与「多助手有限接力」开关）

function ChannelSettingsModal({ orgId, channel, members, onClose, onLeft }: {
  orgId: string;
  channel: ImChannelSummary;
  members: { actorId: string; userId?: string | null; ownerUserId?: string | null; actorType: string; name: string; role: string }[];
  onClose: () => void;
  onLeft: () => void;
}) {
  const isGroup = channel.kind !== "dm";
  const isGroupAdmin = isGroup && (channel.myRole === "owner" || channel.myRole === "admin");
  const [name, setName] = useState(channel.name);
  const [announcement, setAnnouncement] = useState(channel.announcement ?? "");
  const [orgMembers, setOrgMembers] = useState<OrgMember[]>([]);
  const [assistants, setAssistants] = useState<OrgAssistantsState | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [pickedBots, setPickedBots] = useState<Set<string>>(new Set());
  const [showHistory, setShowHistory] = useState(true); // D7 默认勾选
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const meActor = auth.userId ? userActor(auth.userId) : "";

  useEffect(() => {
    if (isGroup) {
      if (channel.kind === "group") Orgs.members(orgId).then(setOrgMembers).catch(() => undefined);
      Orgs.assistants(orgId).then(setAssistants).catch(() => undefined);
    }
  }, [orgId, channel.kind, isGroup]);

  const memberIds = new Set(members.map(m => m.userId).filter(Boolean));
  const memberActorIds = new Set(members.map(m => m.actorId));
  const candidates = channel.kind === "group" ? orgMembers.filter(m => !memberIds.has(m.userId)) : [];
  const botCandidates = [
    ...(assistants?.bots ?? []).filter(b => b.enabled && !memberActorIds.has(b.actorId)).map(b => ({ actorId: b.actorId, label: b.name, sub: t("组织助手") })),
    ...(assistants?.memberAssistants ?? []).filter(a => a.enabled && !memberActorIds.has(a.actorId)).map(a => ({ actorId: a.actorId, label: a.displayName, sub: a.ownerName })),
  ];

  const savePatch = async (patch: Parameters<typeof ImAPI.updateSettings>[2]) => {
    setBusy(true); setErr("");
    try {
      const { channel: next } = await ImAPI.updateSettings(orgId, channel.id, patch);
      useImStore.getState().upsertChannel(next);
      toast(t("已保存"));
    } catch (e) { setErr(errorText(e)); }
    finally { setBusy(false); }
  };

  const addMembers = async () => {
    if (!picked.size && !pickedBots.size) return;
    setBusy(true); setErr("");
    try {
      await ImAPI.addMembers(orgId, channel.id, [...picked], showHistory, [...pickedBots]);
      await useImStore.getState().openChannel(orgId, channel.id);
      setPicked(new Set());
      setPickedBots(new Set());
      setInviteOpen(false);
      toast(t("已邀请加入"));
    } catch (e) { setErr(errorText(e)); }
    finally { setBusy(false); }
  };

  const remove = async (actorId: string) => {
    setBusy(true); setErr("");
    try {
      await ImAPI.removeMember(orgId, channel.id, actorId);
      if (actorId === meActor) { onLeft(); return; }
      await useImStore.getState().openChannel(orgId, channel.id);
    } catch (e) { setErr(errorText(e)); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={t("会话设置")} onClose={onClose} actions={<button className="btn" onClick={onClose}>{t("关闭")}</button>}>
      <div style={{ display: "flex", gap: 12, marginBottom: 12, flexWrap: "wrap" }}>
        <label className="team-modal-check">
          <input type="checkbox" checked={channel.pinned} disabled={busy} onChange={e => void savePatch({ pinned: e.target.checked })} />
          <span>{t("置顶会话")}</span>
        </label>
        <label className="team-modal-check">
          <input type="checkbox" checked={channel.muted} disabled={busy} onChange={e => void savePatch({ muted: e.target.checked })} />
          <span>{t("消息免打扰")}</span>
        </label>
        {isGroupAdmin && (
          <label className="team-modal-check">
            <input
              type="checkbox"
              checked={!!channel.allowBotRelay}
              disabled={busy}
              onChange={e => void savePatch({ allowBotRelay: e.target.checked })}
            />
            <span>{t("允许群内多助手有限接力（最多 2 跳）")}</span>
          </label>
        )}
      </div>

      {isGroupAdmin && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 }}>
          {channel.kind === "group" && (
            <label className="field">
              <span>{t("群名称")}</span>
              <div style={{ display: "flex", gap: 6 }}>
                <input className="input" value={name} onChange={e => setName(e.target.value)} maxLength={80} />
                <button className="btn sm" disabled={busy || !name.trim() || name === channel.name} onClick={() => void savePatch({ name: name.trim() })}>{t("修改")}</button>
              </div>
            </label>
          )}
          <label className="field">
            <span>{t("群公告")}</span>
            <textarea className="input" rows={2} value={announcement} onChange={e => setAnnouncement(e.target.value)} maxLength={1000} />
            <button className="btn sm" style={{ alignSelf: "flex-start", marginTop: 4 }} disabled={busy} onClick={() => void savePatch({ announcement })}>{t("更新公告")}</button>
          </label>
        </div>
      )}

      {isGroup && (
        <div style={{ marginBottom: 12 }}>
          <div className="team-section-head">
            <strong>{t("群成员")} ({members.length})</strong>
            {!channel.archivedAt && (
              <button className="btn xs" onClick={() => setInviteOpen(!inviteOpen)}>
                <UserPlus size={13} />{channel.kind === "dept" ? t("邀请助手") : t("邀请成员与助手")}
              </button>
            )}
          </div>

          {inviteOpen && (
            <div style={{ padding: 10, border: "1px solid var(--line)", borderRadius: 8, marginBottom: 10 }}>
              {channel.kind === "group" && (
                <label className="team-modal-check" style={{ marginBottom: 6 }}>
                  <input type="checkbox" checked={showHistory} onChange={e => setShowHistory(e.target.checked)} />
                  <span>{t("允许新成员查看历史消息")}</span>
                </label>
              )}
              <div className="team-modal-list">
                {candidates.map(m => (
                  <label key={m.userId} className="team-modal-check">
                    <input
                      type="checkbox"
                      checked={picked.has(m.userId)}
                      onChange={e => {
                        const next = new Set(picked);
                        if (e.target.checked) next.add(m.userId); else next.delete(m.userId);
                        setPicked(next);
                      }}
                    />
                    <span>{m.name || m.email || m.userId}</span>
                  </label>
                ))}
                {botCandidates.map(bot => (
                  <label key={bot.actorId} className="team-modal-check">
                    <input
                      type="checkbox"
                      checked={pickedBots.has(bot.actorId)}
                      onChange={e => {
                        const next = new Set(pickedBots);
                        if (e.target.checked) next.add(bot.actorId); else next.delete(bot.actorId);
                        setPickedBots(next);
                      }}
                    />
                    <span>{bot.label}</span>
                    <span className="team-ai-tag">AI</span>
                    <small className="hint">{bot.sub}</small>
                  </label>
                ))}
                {!candidates.length && !botCandidates.length && <small className="hint">{t("没有可邀请的新成员或助手")}</small>}
              </div>
              <button className="btn sm primary" disabled={busy || (!picked.size && !pickedBots.size)} onClick={() => void addMembers()}>{t("确认邀请")}</button>
            </div>
          )}

          <div className="team-modal-list">
            {members.map(m => {
              const bot = isBotActor(m.actorId);
              const isMyOwnAssistant = m.actorType === "user_assistant" && m.ownerUserId === auth.userId;
              const canKick = bot
                ? (isGroupAdmin || isMyOwnAssistant)
                : (channel.kind === "group" && isGroupAdmin && m.actorId !== meActor && m.role !== "owner");
              return (
                <div key={m.actorId} className="team-admin-row" style={{ padding: "5px 0" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <span>{m.name}</span>
                    {bot && <span className="team-ai-tag">AI</span>}
                    {m.role === "owner" && <span className="chip">{t("群主")}</span>}
                  </span>
                  {canKick && (
                    <button className="icon-btn xs" title={t("移出群聊")} disabled={busy} onClick={() => void remove(m.actorId)}><Trash2 size={13} /></button>
                  )}
                </div>
              );
            })}
          </div>

          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            {channel.kind === "group" && (
              <button className="btn sm ghost" disabled={busy} onClick={() => void remove(meActor)}>{t("退出群聊")}</button>
            )}
            {isGroupAdmin && !channel.archivedAt && (
              <button className="btn sm ghost" disabled={busy} onClick={() => void savePatch({ archived: true })}><Archive size={13} />{t("归档群组")}</button>
            )}
          </div>
        </div>
      )}
      {err && <p role="alert" className="error-text">{err}</p>}
    </Modal>
  );
}
