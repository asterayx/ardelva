import type { EvidencePassage } from "./spaceAssistant";
import { readPassage } from "./knowledgeRead";
import type { SnapshotProof } from "./knowledgeHistoryTypes";
import { songCiCatalog } from "./songCi";
import { packLibrary, packFilter } from "./dailyPacks";
import { initializeKnowledge, knowledgeRequest } from "./knowledgePackages";
import { Forum } from "./forum";
import {Snapshot,analyze,describe} from "./analytics";
import { localCatalog } from "./localCatalog";
import { internalBases, orgAllows, orgRuntimeConfig } from "./libraryPolicy";
import { CompanySkillRepository } from "./companySkills";
import { shouldPromoteDefaultOwner } from "./defaultOwner";
import { publicMessage } from "../limits";
import { relevantPassages } from "../rag/compare";
import { backfillTextSearchStatus, hasPendingTextSearch } from "../rag/textSearch";
import { activeFact } from "./factPolicy";
import { visibleTurns } from "./historyAccess";
import { buildPrintJob, renderPDF, pdfFileName } from "../notes/pdf";
import { defaultSandboxGetter } from "../tools/sandbox";
import { bytesToBase64 } from "../secure";
import { documentName, type Entry, type SpaceData } from "./spaceTypes";
import { demoContacts, applyDemoNames, type DemoContacts } from "./demoRoster";
import { enableDemoSearch, parallelSearchReady } from "./demoSearch";
import { demoReadAllowed, demoAIPreparation, isDemoVisitor } from "./demoRead";
import { initRoster, deletionBlock, removeGroup, rosterVersion } from "./roster";
import { orgHubStub } from "../im/stubs";
import {
  actorAssistantOwnerId, actorBotId, orgBotActor, userAssistantActor,
  type MemberAssistantInfo, type OrgBotInfo,
} from "../im/types";
import { normalizeLiveKitUrls, resolveDeploymentRtcConfig, type ResolvedRtcConfig } from "../rtc/adapter";
import { createRtcAdapter } from "../rtc/livekit";
import { activeService as retrievalService } from "../memory/retrieval";
import { KnowledgeIndex, indexGeneration, liveSpaceSearchStats, signatureFor } from "./knowledgeIndex";
import { ShardCoordinator } from "./shardCoordinator";
import { initDirectoryNotes, syncDirectoryNotes } from "./directoryNotes";
import { BrandLogos } from "../brandlogo";
import { normalizeBrand, LOGO_TYPES, brandTheme } from "../notes/brand";
import { selectBrand, type PublishedBrand } from "../notes/brandChoice";
import { vocabulary, type Vocabulary } from "./vocabulary";
import { activeService } from "../tools/util";
import { recallsConversation, candidates, rankPassages, type Passage } from "./knowledge";
import { dashboard } from "./center";
import { seedExample } from "./example";
import { TableError } from "../tables/engine";
import { FileUpload, ObjectFile, SpaceFiles } from "./spaceFiles";
import { modelCatalog } from "../llm/catalog";
import { configureNetGuard } from "../netguard";
import { managedServices, spacesEnabled } from "./deployment";
import { companyKnowledgeAllowed, POLICY_REFUSED, type ModelOwner } from "./assistantSearch";
import { Spaces, spaceJSON } from "./spaces";
import { SpaceError, type Form } from "./spaceTables";
// 组织（Durable Object，每个组织一个）：成员、组、角色、邀请、策略、组织配置和加密的 Key、审计日志、用量汇总。
// 成员关系以这里为准，变化时回写 Directory 并通知相关成员的 UserAgent。设计见 docs/architecture/organizations.md
//
// 外部请求都经过成员自己的 UserAgent 转发（/api/o/<组织ID>/…）：UserAgent 先校验登录会话，再带上 x-user-* 头（见 stubs.ts）。
// 内部请求（/internal/…）来自 Directory 和 UserAgent。
import { contactPolicy, contacts, initContacts, permissions } from "./contacts";
import { DirectoryQueue, flushNotifications } from "./sync";
import { recordUsage } from "./usage";
import { DurableObject } from "../platform/objects";
import type { Env, Provider, UserConfig } from "../types";
import { emptyConfig } from "../types";
import { applyOps, collections, publicConfig, secretPrefix, type ConfigOp } from "../configsync";
import { OrgIdentity, IdentityError } from "./identity";
import { customServiceNames, communityDefaults, inheritedID, initialModes, updateModes } from "./community";
import { communityEnabled, knowledgeAdmin, reservedName, seedKnowledge } from "./knowledgeOrg";
import { SecretBox } from "../secure";
import { randomToken, sha256 } from "../oidc";
import {
  canInviteAs, emptyOrgConfig, isAdmin, KNOWLEDGE_ID, KNOWLEDGE_NAME, COMMUNITY_NAME, communityRoles, type CommunityModes, MAX_MEMBERS, ORG_ID, ORG_ROLES, roleRank,
  type AuditEntry, type OrgConfig, type OrgGroup, type OrgInfo, type OrgInvite, type OrgInviteLink, type OrgMember,
  type OrgOverlayEntry, type OrgPolicies, type OrgRole, type UsageReport,
} from "./model";
import { call, callerFrom, directoryStub, normEmail, randomId, userAgentStub, type Caller } from "./stubs";
import type { DirectoryUser } from "./directory";

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (error: string, status = 400) => json({ error }, status);

const INVITE_TTL = 14 * 86400_000;
const AUDIT_KEEP = 365 * 86400_000;
const SECRET_KEY = /^(provider|service|tool|mcp)\.[A-Za-z0-9-]+$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type MemberRow = { user_id: string; email: string | null; name: string | null; role: OrgRole; joined: number; status: string };
type OrgBotRow = {
  id: string;
  name: string;
  avatar: string | null;
  description: string;
  system_prompt: string;
  model_id: string | null;
  space_ids: string;
  enabled: number;
  created_by: string;
  created_at: number;
  updated_at: number;
};
type MemberAssistantRow = {
  user_id: string;
  enabled: number;
  display_name: string;
  bio: string;
  allow_freebusy: number;
  allow_inbox_capture: number;
  updated_at: number;
};

class HttpError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export class Org extends DurableObject<Env> {
  private sql: SqlStorage;
  private readonly demoPeople?: DemoContacts;
  private spaces: Spaces;
  private index?:KnowledgeIndex;
  private coordinator?:ShardCoordinator;
  private spaceFiles: SpaceFiles;
  private dek?: Promise<SecretBox>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    configureNetGuard(env);
    this.sql = ctx.storage.sql;
    this.queue = new DirectoryQueue(this.sql);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (user_id TEXT PRIMARY KEY, email TEXT, name TEXT, role TEXT NOT NULL, joined INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active');
      CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS group_members (group_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (group_id, user_id));
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL, invited_by TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS invite_links (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL, created_by TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, max_uses INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS shared_content (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, public INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS shared_owner ON shared_content(owner);
      CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
      CREATE INDEX IF NOT EXISTS invites_email ON invites(email);
      CREATE TABLE IF NOT EXISTS usage_receipts (user_id TEXT, log_id TEXT, PRIMARY KEY(user_id, log_id));
      CREATE TABLE IF NOT EXISTS notifications (seq INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS team_metrics(day TEXT,model TEXT,attempts INTEGER DEFAULT 0,completed INTEGER DEFAULT 0,failed INTEGER DEFAULT 0,elapsed INTEGER DEFAULT 0,PRIMARY KEY(day,model));
      CREATE TABLE IF NOT EXISTS usage_daily (day TEXT NOT NULL, user_id TEXT NOT NULL, runs INTEGER NOT NULL, tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, PRIMARY KEY (day, user_id));
      CREATE TABLE IF NOT EXISTS org_bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar TEXT,
        description TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        model_id TEXT,
        space_ids TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS member_assistants (
        user_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        display_name TEXT NOT NULL DEFAULT '',
        bio TEXT NOT NULL DEFAULT '',
        allow_freebusy INTEGER NOT NULL DEFAULT 0,
        allow_inbox_capture INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS im_hub_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    try { this.sql.exec("ALTER TABLE members ADD COLUMN member_epoch INTEGER NOT NULL DEFAULT 1"); } catch {}
    initContacts(this.sql);
    this.spaceFiles = new SpaceFiles(this.sql, env.FILES, () => this.id);
    this.spaces = new Spaces(this.sql, (user,action,id)=>this.audit(user,action,id), env.ORG_SINGLE === "on", this.thinEnabled,
      actor=>this.policies().directory!=="all" && !isAdmin(this.member(actor)?.role));
    initRoster(this.sql);
    if(env.ORG_SINGLE === "on") {
      initDirectoryNotes(this.sql);
      this.demoPeople = demoContacts(env, this.id);
      if (this.demoPeople) {
        applyDemoNames(this.sql, this.demoPeople);
        if (env.DEFAULT_SEARCH_MCP === "on" && !this.kv("demo.parallel.v1")) {
          this.ctx.storage.transactionSync(() => {
            const before = this.storedConfig();
            const next = enableDemoSearch(before);
            if (next !== before) {
              this.setKV("config", JSON.stringify(next));
              this.setKV("configRev", String(Number(this.kv("configRev") ?? 0) + 1));
              this.audit("system", "config.change", null, describeConfigChange(before, next, []));
              this.notifyAll();
            }
            // Do not override later changes by the administrator.
            this.setKV("demo.parallel.v1", "1");
          });
        }
      }
    }
    if (env.ORG_SINGLE === "on" || this.id === KNOWLEDGE_ID || this.kv("knowledge.space")) this.initKnowledge();
    if (this.id && (env.ORG_SINGLE === "on" || this.id === KNOWLEDGE_ID)) {
      const owner = this.sql.exec<{user_id:string}>("SELECT user_id FROM members WHERE role='owner' AND status='active' LIMIT 1").toArray()[0];
      if (owner) this.ctx.storage.transactionSync(() => this.ensureLibrary(owner.user_id));
    }
    if (this.id) this.ctx.waitUntil(this.scheduleMaintenance());
  }

  // MARK: 基本信息

  private kv(key: string): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray()[0]?.value ?? null;
  }
  private setKV(key: string, value: string) {
    this.sql.exec("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
  private get id() { return this.kv("id") ?? ""; }
  private get name() { return this.kv("name") ?? ""; }
  private get isDefault() { return this.kv("isDefault") === "1"; }

  private community?: ReturnType<typeof communityDefaults>;

  private modes(): CommunityModes {
    return JSON.parse(this.kv("community.modes")!);
  }

  // The VPS host invokes this after committing a deployment default. A Worker
  // with new bindings also rebuilds its effective routes on initialization.
  refreshDefaults() {
    if (this.id !== KNOWLEDGE_ID) return;
    this.initKnowledge();
    this.ctx.waitUntil(this.scheduleMaintenance());
  }

  private loadCommunity() {
    const previous = this.kv("community.defaults");
    const next = communityDefaults(this.env, previous ?? undefined);
    if (this.name === KNOWLEDGE_NAME) this.setKV("name", COMMUNITY_NAME);
    if (!this.kv("community.modes"))
      this.setKV("community.modes", JSON.stringify(initialModes(this.storedConfig())));
    if (previous !== next.stamp) {
      this.setKV("community.defaults", next.stamp);
      if (previous) this.setKV("configRev", String(Number(this.kv("configRev") ?? 0) + 1));
    }
    this.community = next;
  }

  private initKnowledge(initialize?: () => void) {
    // Index configuration reads the new routes synchronously. Restore the
    // previous routes if either index setup or the outer commit fails.
    const previous = this.community;
    try {
      this.index = this.ctx.storage.transactionSync(() => {
        initialize?.();
        if (this.id === KNOWLEDGE_ID) this.loadCommunity();
        if (this.index) {
          this.index.configure();
          return this.index;
        }
        return new KnowledgeIndex(this.ctx.storage,
          () => retrievalService(this.asUserConfig(this.config()), "embedding"), k => this.readSecret(k));
      });
    } catch (error) {
      this.community = previous;
      throw error;
    }
  }

  private ensureLibrary(owner: string) {
    if (this.id !== KNOWLEDGE_ID) {
      this.spaces.ensureCommon(owner, !!this.kv("knowledge.space"));
      return;
    }
    seedKnowledge(this.sql, this.spaces, owner);
    // Preserve the curated guide on deployments without analytical tables.
    // On upgrade, initialize the package catalog inside the same common space.
    if (this.env.ANALYTICS && !this.kv("knowledge.space"))
      this.setKV("knowledge.space", initializeKnowledge(this.sql, this.spaces, owner));
  }

  private policies(): OrgPolicies {
    const p = JSON.parse(this.kv("policies") ?? "{}") as Partial<OrgPolicies>;
    return {
      // 私有化部署的默认组织：默认只能用组织配置的服务（数据只发到组织指定的服务）
      ...contactPolicy(this.id,p),
      membersOwnProviders: p.membersOwnProviders ?? (this.isDefault ? "off" : "on"),
      teamPersonalApi: this.id === KNOWLEDGE_ID ? "off" : p.teamPersonalApi ?? "on",
      teamApiPriority: this.id === KNOWLEDGE_ID ? "organization" : p.teamApiPriority ?? "personal",
      invite: p.invite ?? (this.id === KNOWLEDGE_ID ? "admins" : "members"),
      publicLinks: p.publicLinks ?? "off",
    };
  }

  // The curated library can provide services to its own team requests only.
  private get managesPersonal() {
    return this.id !== KNOWLEDGE_ID && managedServices(this.env);
  }

  private config(managedPersonal = false): OrgConfig {
    const stored=orgRuntimeConfig(this.env, this.storedConfig(), managedPersonal && this.managesPersonal);
    return this.community ? this.community.resolve(stored,this.modes()) : stored;
  }

  // Retain blocked legacy entries for explicit removal and key cleanup.
  private storedConfig(): OrgConfig {
    return { ...emptyOrgConfig(), ...JSON.parse(this.kv("config") ?? "{}") };
  }

  /// 组织的数据密钥（DEK）：随机生成，用 MASTER_KEY 加密后保存。组织的 Key 用它加密（删除组织时销毁它，备份里的密文也解不开）
  private async box(requireMaster = false): Promise<SecretBox> {
    const master = new SecretBox(this.env.MASTER_KEY, { strict: requireMaster });
    if (requireMaster && !master.configured) {
      throw new HttpError("服务端未配置 MASTER_KEY，无法加密保存音视频密钥", 503);
    }
    this.dek ??= (async () => {
      const mBox = new SecretBox(this.env.MASTER_KEY);
      let sealed = this.kv("dek");
      if (!sealed) {
        sealed = await mBox.seal(randomToken(32));
        this.setKV("dek", sealed);
      }
      const dek = await mBox.open(sealed);
      if (!dek) throw new Error("组织密钥解不开（MASTER_KEY 变了？）");
      // P2-05：历史遗留明文 DEK 在配置 MASTER_KEY 后自动升级为密文封装
      if (sealed.startsWith("p:") && mBox.configured) {
        this.setKV("dek", await mBox.seal(dek));
      }
      return new SecretBox(dek);
    })().catch(e => { this.dek = undefined; throw e; });
    const inner = await this.dek;
    if (requireMaster) {
      const sealed = this.kv("dek");
      if (sealed?.startsWith("p:")) {
        const dek = await master.open(sealed);
        if (dek) this.setKV("dek", await master.seal(dek));
      }
    }
    return inner;
  }

  // 同一密钥仅合并并发中的解密请求，完成后不缓存明文。
  private decrypting = new Map<string, Promise<string>>();
  private readSecret(key: string) {
    if (this.community && inheritedID(key.split(".")[1] ?? "")) {
      const value=this.community.credential(key,this.modes());
      if (value===undefined) return Promise.reject(new HttpError("组织配置已更新，请刷新后重试",409));
      return Promise.resolve(value);
    }
    const existing = this.decrypting.get(key);
    if (existing) return existing;
    const row = this.sql.exec<{ value: string }>("SELECT value FROM secrets WHERE key = ?", key).toArray()[0];
    if (!row) return Promise.resolve("");
    const reading = this.box().then(box => box.open(row.value)).finally(() => {
      if (this.decrypting.get(key) === reading) this.decrypting.delete(key);
    });
    this.decrypting.set(key, reading);
    return reading;
  }

  private member(userId: string): MemberRow | null {
    return this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ? AND status = 'active'", userId).toArray()[0] ?? null;
  }
  private activeMembers(): MemberRow[] {
    return this.sql.exec<MemberRow>("SELECT * FROM members WHERE status = 'active' ORDER BY joined").toArray();
  }
  private ownerCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE status = 'active' AND role = 'owner'").one().n;
  }

  private audit(actor: string, action: string, target: string | null = null, detail: string | null = null) {
    this.sql.exec("INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)", Date.now(), actor, action, target, detail);
  }

  // MARK: 索引与通知。待办与业务变更一起提交，收到对方确认后才删除。
  private queue: DirectoryQueue;
  private syncing?: Promise<void>;
  private notifying?: Promise<void>;

  private notify(userIds: string[]) {
    for (const uid of userIds) this.sql.exec("INSERT OR REPLACE INTO notifications(uid) VALUES (?)", uid);
  }
  private notifyAll() {
    this.sql.exec("INSERT OR REPLACE INTO notifications(uid) SELECT user_id FROM members WHERE status = 'active'");
  }

  private sendNotifications() {
    const orgId = this.id;
    return flushNotifications(this.sql, async uid => {
      const r = await call(userAgentStub(this.env, uid), "/internal/org-changed", { orgId }, { "x-user-id": uid });
      return r.ok === true;
    });
  }

  private ftsBackoffMs = 15_000;
  private get thinEnabled() { return /^(1|on|true)$/i.test((this.env.ORG_VERSION_THIN ?? "").trim()); }

  /** R4-P0-05 / NEW-P0-03：统一复用 roster.ts 的触发器权威版本 roster.version，确保 /spaces/directory 与 /groups/* 共用同一单调版本 */
  private authoritativeRosterVersion(): number {
    return Number(rosterVersion(this.sql)) || 0;
  }

  /** P1-06 / R4-P0-05：在权威写入事务内持久化跨 DO 撤权/同步任务，杜绝首次通知失败导致权限漂移 */
  private enqueueImHubOp(path: string, payload: Record<string, unknown>) {
    if (!this.env.ORG_HUB || !this.id) return;
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO im_hub_outbox(path, payload_json, attempts, next_retry_at, created_at) VALUES(?, ?, 0, ?, ?)",
      path,
      JSON.stringify({ orgId: this.id, ...payload }),
      now,
      now,
    );
  }

  private async flushImHubOutbox() {
    if (!this.env.ORG_HUB || !this.id) return;
    const now = Date.now();
    const rows = this.sql.exec<{
      seq: number;
      path: string;
      payload_json: string;
      attempts: number;
    }>(
      "SELECT seq, path, payload_json, attempts FROM im_hub_outbox WHERE next_retry_at <= ? ORDER BY seq ASC LIMIT 20",
      now,
    ).toArray();
    if (!rows.length) return;
    const hub = orgHubStub(this.env, this.id);
    for (const row of rows) {
      try {
        await call(hub, row.path, JSON.parse(row.payload_json));
        this.sql.exec("DELETE FROM im_hub_outbox WHERE seq = ?", row.seq);
      } catch (e) {
        console.error("[org] im_hub_outbox delivery failed", row.path, e);
        const attempts = row.attempts + 1;
        // R4-P0-05 / P1-13：绝不在重试耗尽后丢弃撤权或名册同步出箱，封顶退避并保留由 alarm 持续对账
        const delay = Math.min(300_000, 3_000 * Math.pow(2, Math.min(attempts, 6)));
        this.sql.exec(
          "UPDATE im_hub_outbox SET attempts = ?, next_retry_at = ? WHERE seq = ?",
          attempts,
          Date.now() + delay,
          row.seq,
        );
      }
    }
    const stillPending = this.sql.exec<{ t: number | null }>("SELECT MIN(next_retry_at) t FROM im_hub_outbox").one().t;
    if (stillPending !== null) await this.scheduleMaintenance();
  }

  private pending() {
    return !!this.sql.exec(
      "SELECT 1 FROM directory_queue UNION ALL SELECT 1 FROM notifications UNION ALL SELECT 1 FROM im_hub_outbox LIMIT 1",
    ).toArray().length;
  }
  private async scheduleMaintenance() {
    const now=Date.now();
    const due=this.index?.next();
    const directory=this.env.ORG_SINGLE==="on" && this.index && this.kv("directory.dirty")==="1" &&
      this.sql.exec("SELECT 1 FROM space_categories WHERE category='common' LIMIT 1").toArray().length;
    const ftsPending = hasPendingTextSearch(this.sql, "space_items");
    const imOutboxDue = this.sql.exec<{ t: number | null }>("SELECT MIN(next_retry_at) t FROM im_hub_outbox").one().t;
    const sweep=Number(this.kv("maintenance.at"));
    const at=Math.min(
      sweep>now?sweep:Infinity,
      now+(this.pending()?60_000:86400_000),
      directory?now+1000:Infinity,
      due==null?Infinity:Math.max(now+750,due),
      ftsPending?now+this.ftsBackoffMs:Infinity,
      imOutboxDue==null?Infinity:Math.max(now+500,imOutboxDue),
    );
    const current = await this.ctx.storage.getAlarm();
    if (current == null || at < current) await this.ctx.storage.setAlarm(at);
  }

  private async sync() {
    if (!this.pending()) return;
    this.ctx.waitUntil(this.scheduleMaintenance());
    // 同一批只发一次。等待期间如果有后续写入，再发下一批。
    while (this.sql.exec("SELECT 1 FROM directory_queue LIMIT 1").toArray().length) {
      this.syncing ??= this.queue.flush(async changes => {
        const r = await call(directoryStub(this.env), "/internal/sync", { orgId: this.id, changes });
        if (!r.ok) throw new Error("Directory did not acknowledge changes");
      }).finally(() => { this.syncing = undefined; });
      try { await this.syncing; }
      catch (e) { console.error("org sync", e); throw new HttpError("组织目录同步中，请稍后重试", 503); }
    }
    if (!this.pending()) return;
    this.notifying ??= this.sendNotifications().finally(() => { this.notifying = undefined; });
    this.ctx.waitUntil(this.notifying);
  }

  // The mutation and its directory outbox have already committed. A failed
  // acknowledgement is retried by the alarm, never by repeating the mutation.
  private async syncCommitted() {
    try { await this.sync(); }
    catch (e) {
      console.error("directory update pending", e);
      this.ctx.waitUntil(this.scheduleMaintenance());
    }
  }

  async alarm() {
    try {
      await this.flushImHubOutbox();
      // 独立推进企业库 FTS 后台回填（每批 <= 4 MiB），不依赖每日维护周期即可连续排空
      const ftsStatus = backfillTextSearchStatus(this.sql, "space_items", 256);
      if (ftsStatus === "more") this.ftsBackoffMs = 15_000;
      else if (ftsStatus === "error") this.ftsBackoffMs = Math.min(this.ftsBackoffMs * 2, 5 * 60_000);
      else this.ftsBackoffMs = 15_000;

      if(this.index){
        if(this.env.ORG_SINGLE==="on" && this.kv("directory.dirty")==="1")this.ctx.storage.transactionSync(()=>syncDirectoryNotes(this.sql, this.demoPeople));
        await this.index.run();
      }
      // 索引批处理或 FTS 续跑可能每几秒唤醒一次；每日维护段保持按天节奏
      if(!this.pending() && Number(this.kv("maintenance.at"))>Date.now())return;
      this.ctx.storage.transactionSync(() => {
        this.spaces.deadlines();
        if (this.id && this.thinEnabled) this.spaces.thinVersions(Date.now());
      });
      this.sql.exec("DELETE FROM audit WHERE at < ?", Date.now() - AUDIT_KEEP);
      this.sql.exec("DELETE FROM invites WHERE expires <= ?", Date.now());
      // 很旧的文档历史版本：默认永久保留。删历史是找不回来的，要管理员明确设了 ORG_VERSION_KEEP_DAYS（天数）才清理
      const keep = Number(this.env.ORG_VERSION_KEEP_DAYS ?? "");
      if (this.id && Number.isFinite(keep) && keep > 0) this.ctx.storage.transactionSync(() => this.spaces.pruneVersions(Date.now(), keep));
      // 每天核对成员，包括升级前可能漏写的移除记录。
      if (Number(this.kv("reconciled")) < Date.now() - 86400_000) {
        this.ctx.storage.transactionSync(() => {
          this.queue.add({ kind: "name", name: this.name });
          for (const r of this.sql.exec<MemberRow>("SELECT * FROM members WHERE status != 'sample'").toArray()) {
            this.queue.add({ kind: "member", userId: r.user_id, role: r.status === "active" ? r.role : null });
          }
          this.setKV("reconciled", String(Date.now()));
        });
      }
      await this.sync();
      await this.notifying;
      await this.spaceFiles.cleanup();
      this.setKV("maintenance.at",String(Date.now()+86400_000));
    } finally { await this.scheduleMaintenance(); }
  }

  // MARK: 加入

  private revokeInvitations(uid: string) {
    this.sql.exec("DELETE FROM invite_links WHERE created_by = ?", uid);
    for (const i of this.sql.exec<{id:string; email:string}>("SELECT id,email FROM invites WHERE invited_by = ?", uid).toArray())
      this.deleteInvite(i.id, i.email);
  }

  private checkCapacity(role: OrgRole) {
    // The configured owner may sign in after the rest of the organization.
    const reserveOwner = this.isDefault && this.env.DEFAULT_ORG_OWNER && role !== "owner" && this.ownerCount() === 0;
    const active = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE status IN ('active','sample')").one().n;
    if (active >= MAX_MEMBERS - (reserveOwner ? 1 : 0))
      throw new HttpError("组织已满（上限 200 人），请联系管理员", 409);
  }

  private addMember(u: DirectoryUser, role: OrgRole, via: string, actor?: string): boolean {
    const cur = this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ?", u.userId).toArray()[0];
    if (cur?.status === "active") return false;
    if (cur?.status === "sample") throw new HttpError("成员不存在", 404);
    if (cur?.status === "removed" && via !== "restore") throw new HttpError("邀请链接无效或已过期", 404);
    this.checkCapacity(role);
    this.sql.exec(`INSERT INTO members (user_id, email, name, role, joined, status, member_epoch) VALUES (?, ?, ?, ?, ?, 'active', 1)
      ON CONFLICT(user_id) DO UPDATE SET
        email = excluded.email,
        name = excluded.name,
        role = excluded.role,
        joined = excluded.joined,
        status = 'active',
        member_epoch = CASE WHEN members.status != 'active' THEN COALESCE(members.member_epoch, 1) + 1 ELSE COALESCE(members.member_epoch, 1) END`,
    u.userId, u.email ? normEmail(u.email) : null, u.name, role, Date.now());
    this.audit(actor ?? u.userId, "member.join", u.userId, `${role} · ${via}`);
    this.queue.add({ kind: "member", userId: u.userId, role });
    // 默认加入由 /internal/me 确认后立即拉取。其他加入保留通知，覆盖提交后响应丢失。
    if (via !== "default") this.notify([u.userId]);
    return true;
  }

  // MARK: 入口

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/internal/")) {
        const res = await this.internal(url.pathname, await req.json<any>().catch(() => ({})));
        if (res.ok && ["/internal/join", "/internal/join-default", "/internal/join-demo-member", "/internal/accept", "/internal/join-link", "/internal/join-community"].includes(url.pathname)) {
          if (url.pathname === "/internal/join-default") await this.sync();
          else await this.syncCommitted();
        }
        return res;
      }
      const m = /^\/api\/o\/([^/]+)(\/.*)?$/.exec(url.pathname);
      if (!m || m[1] !== this.id) return fail("组织不存在", 404);
      if (req.headers.get("x-demo-read")==="1") {
        if (this.kv("knowledge.space")) return fail("组织不存在",404);
        const path = m[2] || "/";
        if (this.env.DEMO_SSO!=="on" || this.env.ORG_SINGLE!=="on" || !(demoReadAllowed(req.method,path) || (req.headers.get("x-space-ai")==="1" && demoAIPreparation(req.method,path))))
          return fail("演示组织仅供查看",403);
        const caller:Caller = {userId:"demo-viewer",name:null,email:null,emailVerified:false};
        const viewer:MemberRow = {user_id:caller.userId,name:null,email:null,role:"admin",joined:0,status:"active"};
        const data = req.method==="POST" ? await req.json().catch(()=>null) : {};
        if (!data || typeof data!=="object" || Array.isArray(data))return fail("无效请求",400);
        if (path==="/members" && url.searchParams.has("removed"))return fail("演示组织仅供查看",403);
        return await this.route(req,path,url,caller,viewer,data);
      }
      if (!this.member(callerFrom(req).userId)) return fail("组织不存在", 404);
      // 读完请求体再验证角色，后续同步完成权限检查与写入。
      const data = req.method === "GET" || m[2] === "/brand/logo" ? {} : await req.json<any>().catch(() => ({}));
      const caller = callerFrom(req);
      const me = this.member(caller.userId);
      if (!me) return fail("组织不存在", 404);
      // 顺便更新成员资料（IdP 里改了名字、邮箱）
      if ((normEmail(caller.email) || null) !== me.email || (caller.name && caller.name !== me.name)) {
        this.sql.exec("UPDATE members SET email = ?, name = COALESCE(?, name) WHERE user_id = ?", caller.email ? normEmail(caller.email) : null, caller.name, caller.userId);
      }
      const beforeRoster = rosterVersion(this.sql);
      const beforeOutboxSeq = this.sql.exec<{ s: number }>("SELECT COALESCE(MAX(seq), 0) s FROM im_hub_outbox").one().s;
      const res = await this.route(req, (m[2] ?? "/").replace(/\/+$/, "") || "/", url, caller, me, data);
      // File storage has its own commit protocol. The organization
      // queue is for directory and membership changes and has its own alarm.
      if (req.method !== "GET" && res.ok && !m[2]?.startsWith("/spaces/")) await this.syncCommitted();
      if (req.method !== "GET" && res.ok && this.env.ORG_HUB && this.id && rosterVersion(this.sql) !== beforeRoster) {
        const afterOutboxSeq = this.sql.exec<{ s: number }>("SELECT COALESCE(MAX(seq), 0) s FROM im_hub_outbox").one().s;
        if (afterOutboxSeq === beforeOutboxSeq) {
          this.enqueueImHubOp("/internal/roster-sync", { rosterVersion: this.authoritativeRosterVersion() });
        }
        await this.flushImHubOutbox();
      }
      return res;
    } catch (e) {
      if (e instanceof IdentityError) return fail(e.message, e.status);
      if (e instanceof TableError) return fail(e.message, 400);
      if (e instanceof SpaceError) return fail(e.message, e.status);
      if (!(e instanceof HttpError)) console.error("org", e);
      return e instanceof HttpError ? fail(e.message, e.status) : fail(publicMessage(e), 500);
    } finally {
      if(this.index && this.id && (req.method!=="GET" || this.index.next()!=null)){
        this.ctx.waitUntil(this.scheduleMaintenance());
      }
    }
  }

  /// 分片向量检索（MRAG_SHARD_MODE=exact/shadow）：企业问答和私人助理的企业检索共用。范围变了（空间少了、
  /// 新隐藏了文档）就中止，不用旧范围的结果。不满足条件时返回 undefined，用组织本库的向量。
  private shardProvider(config:UserConfig, actor:string, rooms:string[], denied:string[], current:()=>{rooms:string[];denied:string[]}) {
    const embed=retrievalService(config,"embedding");
    const mode=this.env.MRAG_SHARD_MODE;
    if(!this.env.SHARDS || (mode!=="exact" && mode!=="shadow") || rooms.length>16 || embed?.dimensions!==1024)return undefined;
    const coordinator=this.coordinator??=new ShardCoordinator(this.sql,this.env.SHARDS,this.id);
    const generation=indexGeneration(this.sql);
    const signature=signatureFor(embed);
    const validateScope=()=>{
      const now=current();
      if(rooms.some(room=>!now.rooms.includes(room)) || now.denied.some(id=>!denied.includes(id)))
        throw new SpaceError("知识或权限已更改，请重新提问",409);
    };
    const provider=coordinator.provider(actor,validateScope,mode==="shadow");
    this.ctx.waitUntil(Promise.allSettled(rooms.map(room=>coordinator.advance(room,signature,generation))));
    return provider;
  }

  private demoMember(b: {demoReader?:boolean;userId?:string}): MemberRow | undefined {
    if (this.kv("knowledge.space") || b.demoReader !== true || !isDemoVisitor(this.env, b.userId ?? "")) return undefined;
    const existing = this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ?", b.userId!).toArray()[0];
    if (existing?.status === "removed") return undefined;
    return existing ?? { user_id: b.userId!, name: null, email: null, role: "member", joined: 0, status: "active" };
  }

  private async internal(path: string, b: any): Promise<Response> {
    switch (path) {
      case "/internal/demo-search-status":
        return json({ ready: !!this.demoPeople && parallelSearchReady(this.config()) });
      case "/internal/share": {
        const { action, owner, id, viewer } = b;
        const allowed = (value: boolean) => json({ allowed: value });
        if (action === "revoke") {
          if (this.sql.exec("DELETE FROM shared_content WHERE id=? AND owner=?", id, owner).rowsWritten) this.audit(owner, "share.revoke", id);
          return allowed(true);
        }
        if (!this.member(owner)) return allowed(false);
        const external = this.policies().publicLinks === "on";
        if (action === "policy") return allowed(external);
        if (action === "owned") {
          const ids = this.sql.exec<{ id: string }>("SELECT id FROM shared_content WHERE owner=?", owner).toArray().map(r => r.id);
          return json({ allowed: external, ids });
        }
        if (action === "create") {
          if (b.public && !external) return allowed(false);
          this.sql.exec("INSERT INTO shared_content VALUES (?, ?, ?, ?, ?)", id, owner, b.title, +b.public, Date.now());
          this.audit(owner, "share.create", id, b.public ? "public" : "organization");
          return allowed(true);
        }
        const row = this.sql.exec<{ public: number }>("SELECT public FROM shared_content WHERE id=? AND owner=?", id, owner).toArray()[0];
        if (!row || (row.public && !external)) return allowed(false);
        if (action === "published") {
          this.sql.exec("UPDATE shared_content SET title=? WHERE id=?", b.title, id);
          this.audit(owner, "share.publish", id);
          return allowed(true);
        }
        return allowed(action === "check" && (!!row.public || (!!viewer && !!this.member(viewer))));
      }
      case "/internal/init": {
        if (this.id) return this.id === b.orgId && this.name === b.name && this.isDefault === !!b.isDefault
          ? json({ok:true}) : fail("组织已存在", 409);
        if (!ORG_ID.test(String(b.orgId ?? ""))) return fail("组织 ID 无效");
        if (b.orgId === KNOWLEDGE_ID && (b.isDefault || b.name !== COMMUNITY_NAME)) return fail("保留组织配置无效",403);
        const initialize = () => {
          this.setKV("id", b.orgId);
          this.setKV("name", String(b.name ?? "").slice(0, 80));
          this.setKV("created", String(Date.now()));
          if (b.isDefault) this.setKV("isDefault", "1");
          this.setKV("reconciled", String(Date.now()));
        };
        if (b.orgId === KNOWLEDGE_ID) this.initKnowledge(initialize);
        else this.ctx.storage.transactionSync(initialize);
        this.ctx.waitUntil(this.scheduleMaintenance());
        return json({ ok: true });
      }
      case "/internal/join": {
        // 建组织的人成为 owner（Directory 调用）
        if (!this.id) return fail("组织不存在", 404);
        const role = ORG_ROLES.includes(b.role) ? b.role as OrgRole : "member";
        if (b.knowledge === true) this.initKnowledge();
        if (this.id === KNOWLEDGE_ID && (!knowledgeAdmin(this.env, b.user.userId) || b.example)) return fail("需要部署管理员权限",403);
        if (b.via === "create" && this.member(b.user.userId)?.role === "owner") return json({ ok: true });
        if (this.kv("knowledge.space")) return fail("组织已初始化",409);
        if (this.activeMembers().length && role === "owner") return fail("组织已有成员", 409);
        this.ctx.storage.transactionSync(() => {
          this.addMember(b.user, role, b.via ?? "create");
          if (role === "owner" && b.knowledge === true) {
            this.setKV("policies",JSON.stringify({teamPersonalApi:"off",teamApiPriority:"organization",invite:"admins"}));
            const space = initializeKnowledge(this.sql,this.spaces,b.user.userId);
            this.setKV("knowledge.space",space);
          } else if(role === "owner") this.ensureLibrary(b.user.userId);
          if (b.via === "create") this.audit(b.user.userId, "org.create", null, this.name);
          if (b.via === "create" && b.example === true && role === "owner") {
            seedExample(this.sql, this.spaces, b.user.userId, this.id);
            this.setKV("example", "1");
            this.audit(b.user.userId, "org.example", null, this.name);
          }
        });
        return json({ ok: true });
      }
      case "/internal/join-default": {
        if (!this.id || !this.isDefault) return fail("组织不存在", 404);
        const u = b.user as DirectoryUser;
        const row = this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ?", u.userId).toArray()[0];
        // 被管理员移除过：不自动加回来（管理员可以在成员列表里恢复）
        if (row?.status === "removed") return json({ joined: false });
        const owner = this.env.DEFAULT_ORG_OWNER ? this.env.DEFAULT_ORG_OWNER === u.userId : this.ownerCount() === 0;
        const joined = this.ctx.storage.transactionSync(() => {
          if (row) {
            if (row.role !== "owner" && shouldPromoteDefaultOwner(this.env, u.userId, this.ownerCount())) {
              this.sql.exec("UPDATE members SET role='owner' WHERE user_id=?", u.userId);
              this.audit(u.userId, "member.role", u.userId, row.role + " → owner");
              this.notify([u.userId]);
              row.role = "owner";
            }
            this.queue.add({ kind: "member", userId: u.userId, role: row.role });
          }
          const added = this.addMember(u, owner ? "owner" : "member", "default");
          if (owner) this.spaces.ensureCommon(u.userId);
          return added;
        });
        // 返回现在的角色（同一个人的两个请求同时进来时，另一个可能已经把他加进来了）
        return json({ joined, role: this.member(u.userId)?.role ?? null });
      }
      case "/internal/join-demo-member": {
        if (this.kv("knowledge.space")) return fail("组织不存在",404);
        if (!this.id || this.env.DEMO_SSO !== "on" || this.env.ORG_SINGLE !== "on") return fail("组织不存在", 404);
        const u = b.user as DirectoryUser;
        if (!u?.userId || !isDemoVisitor(this.env, u.userId)) return fail("无效请求", 403);
        const row = this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ?", u.userId).toArray()[0];
        // 被管理员显式移除过：不自动恢复（尊重管理员操作）
        if (row?.status === "removed") return json({ joined: false, role: null });
        let rosterChanged = false;
        this.ctx.storage.transactionSync(() => {
          if (row && row.status === "active") {
            const nextEmail = u.email ? normEmail(u.email) : null;
            if (nextEmail !== row.email || (u.name && u.name !== row.name)) {
              this.sql.exec("UPDATE members SET email = ?, name = COALESCE(?, name) WHERE user_id = ?", nextEmail, u.name, u.userId);
            }
            this.queue.add({ kind: "member", userId: u.userId, role: row.role });
          } else {
            this.addMember(u, "member", "demo_sso");
            rosterChanged = true;
          }
          if (rosterChanged) {
            this.enqueueImHubOp("/internal/roster-sync", { rosterVersion: this.authoritativeRosterVersion() });
          }
        });
        if (rosterChanged) await this.flushImHubOutbox();
        const cur = this.member(u.userId);
        return json({ joined: !!cur, role: cur?.role ?? null });
      }
      case "/internal/community-identity":
      case "/internal/join-community": {
        const u = b.user as DirectoryUser;
        if (!u?.userId || this.id !== KNOWLEDGE_ID || !communityEnabled(this.env) || !this.ownerCount())
          return fail("组织不存在", 404);
        const current = this.member(u.userId);
        const preview = path === "/internal/community-identity";
        const joined = (role: OrgRole) => json({org:{id:this.id, name:this.name, role}});
        if (current) return preview ? json({providers:[]}) : joined(current.role);
        const checkRemoval = () => {
          if (this.sql.exec("SELECT 1 FROM members WHERE user_id=? AND status='removed'",u.userId).toArray().length)
            throw new HttpError("已被移出组织，请联系管理员恢复成员资格",403);
        };
        checkRemoval();
        const identity = new OrgIdentity(this.sql, this.env, this.id);
        if (preview) {
          // Avoid opening an OAuth window when no seat is available. The
          // membership transaction checks capacity again after verification.
          this.checkCapacity("member");
          return json(await identity.start(u.userId, "community", b.origin, b.kind));
        }
        const proof = await identity.verify(u.userId, "community", b.proof);
        return this.ctx.storage.transactionSync(() => {
          // A concurrent invitation or join may have completed during verification.
          const existing = this.member(u.userId);
          if (existing) return joined(existing.role);
          checkRemoval();
          identity.bind(u.userId, proof);
          this.addMember(u, "member", "community");
          return joined("member");
        });
      }
      case "/internal/identity": {
        const check = b.token
          ? await this.internal("/internal/link-info", {token:b.token, userId:b.user.userId})
          : await this.internal("/internal/accept", {user:b.user, inviteId:b.inviteId, preview:true});
        if (!check.ok) return check;
        if (this.member(b.user.userId)) return json({providers:[]});
        const invitation = b.token ? "link:"+await sha256(b.token) : "invite:"+b.inviteId;
        return json(await new OrgIdentity(this.sql,this.env,this.id).start(b.user.userId, invitation, b.origin, b.kind));
      }
      case "/internal/accept": {
        const u = b.user as DirectoryUser;
        const identity = new OrgIdentity(this.sql,this.env,this.id);
        const proof = b.proof ? await identity.verify(u.userId, "invite:"+b.inviteId, b.proof) : null;
        const inv = this.sql.exec<{ id: string; email: string; role: OrgRole; expires: number; invited_by: string }>("SELECT * FROM invites WHERE id = ?", String(b.inviteId ?? "")).toArray()[0];
        if (!inv || inv.expires <= Date.now()) return fail("邀请已失效", 404);
        if (!u.email || !u.emailVerified || normEmail(u.email) !== inv.email) return fail("这个邀请是发给另一个邮箱的", 403);
        if (!b.decline && this.sql.exec("SELECT 1 FROM members WHERE user_id=? AND status='removed'",u.userId).toArray().length)
          return fail("已被移出组织，请联系管理员恢复成员资格",403);
        if (b.preview) return json({ok:true});
        this.ctx.storage.transactionSync(() => {
          if (!b.decline && !this.member(u.userId)) identity.bind(u.userId,proof,inv.email);
          if (b.decline) this.audit(u.userId, "invite.decline", inv.email);
          else this.addMember(u, inv.role, "invite", u.userId);
          this.deleteInvite(inv.id, inv.email);
        });
        if (b.decline) return json({ ok: true });
        return json({ ok: true, org: { id: this.id, name: this.name, role: this.member(u.userId)!.role } });
      }
      case "/internal/link-info":
      case "/internal/join-link": {
        const hash = await sha256(String(b.token ?? ""));
        const identity = new OrgIdentity(this.sql,this.env,this.id);
        const proof = b.proof ? await identity.verify(b.user.userId, "link:"+hash, b.proof) : null;
        return this.ctx.storage.transactionSync(() => {
          const l = this.sql.exec<{ id: string; role: OrgRole; expires: number; max_uses: number; uses: number }>("SELECT * FROM invite_links WHERE token_hash = ?", hash).toArray()[0];
          const joining = path === "/internal/join-link";
          const member = this.member(joining ? b.user.userId : String(b.userId ?? ""));
          if (!member && this.sql.exec("SELECT 1 FROM members WHERE user_id=? AND status='removed'", joining ? b.user.userId : b.userId).toArray().length)
            return fail("邀请链接无效或已过期", 404);
          if (!l || l.expires <= Date.now() || (!member && l.max_uses > 0 && l.uses >= l.max_uses)) return fail("邀请链接无效或已过期", 404);
          if (!joining) return json({ orgId: this.id, orgName: this.name, role: l.role, member: !!member });
          if (!member) identity.bind(b.user.userId, proof);
          if (!member && this.addMember(b.user, l.role, "link")) this.sql.exec("UPDATE invite_links SET uses = uses + 1 WHERE id = ?", l.id);
          return json({ ok: true, org: { id: this.id, name: this.name, role: member?.role ?? l.role } });
        });
      }
      case "/internal/company-brand":
      case "/internal/company-skills": {
        if(this.env.ORG_SINGLE!=="on" || !spacesEnabled(this.env))return json(b.id?null:[]);
        const identity=()=>{
          const demo=this.demoMember(b);
          const member=demo ?? this.member(String(b.userId??""));
          if(!member)throw new HttpError("不是组织成员",403);
          return {actor:demo?"demo-viewer":member.user_id,admin:isAdmin(member.role),demo:!!demo};
        };
        const me=identity();
        const owner=!me.demo?this.sql.exec<{user_id:string}>("SELECT user_id FROM members WHERE role='owner' AND status='active'").toArray()[0]:undefined;
        if(owner)this.ctx.storage.transactionSync(()=>this.spaces.ensureCompanyBrand(owner.user_id));
        if(path==="/internal/company-brand") {
          return json({org:this.id,company:this.name,...this.ctx.storage.transactionSync(()=>this.spaces.companyBrandPage(me.actor,me.admin,me.demo,b.create===true))});
        }
        const readFile=async(space:string,id:string)=>{
          const read=()=>{
            const me=identity();
            return this.spaces.run(me.actor,"GET",["spaces",space,"file",id],{},false,false,me.admin,undefined,me.demo);
          };
          const value=read();
          return value instanceof ObjectFile ? (await this.spaceFiles.read(value,read)).bytes : (value as {bytes:string}).bytes;
        };
        const skills=new CompanySkillRepository(this.spaces,identity,this.id,this.name,readFile);
        if (!b.id) return json(skills.list());
        const content = await skills.load(String(b.id));
        const published = this.publishedBrand();
        if (content.skill.brand && published.rev && (!identity().demo || published.allowPersonal)) {
          const {brand,rev} = published;
          content.text += "\n\n## 管理员已发布的品牌模板\n企业材料的颜色、字体、页眉页脚及 Logo 以此版本为准。\n" +
            JSON.stringify({company:brand.company,fonts:brand.fonts,theme:brandTheme(brand),header:brand.header,footer:brand.footer});
          for (const slot of ["light","dark"] as const) {
            const ref = brand.logo[slot];
            if (!ref) continue;
            const bytes = await this.brandFiles().read(ref);
            identity();
            if (this.publishedBrand().rev !== rev) throw new HttpError("组织配置已更新，请刷新后重试",409);
            if (!bytes) throw new HttpError("请重新上传 Logo",409);
            const path = `published/logo-${slot}.${LOGO_TYPES[ref.mime]}`;
            content.files = content.files.filter(f=>f.path!==path);
            content.files.push({path,bytes:bytesToBase64(bytes)});
            content.text += "\nLogo (" + slot + ") " + path;
          }
          content.revision += "/brand/"+rev;
        }
        return json(content);
      }
      case "/internal/pack-library": {
        const actor=String(b.userId??"");
        const member=this.member(actor);
        const space=this.kv("knowledge.space");
        if(!space || !member || !spacesEnabled(this.env) || isDemoVisitor(this.env,actor))return json({packs:[]});
        const admin=isAdmin(member.role);
        if(!this.spaces.readableRooms(actor,admin).some(s=>s.id===space))return json({packs:[]});
        return json({org:this.id,space,packs:packLibrary(this.sql,space,this.spaces.hidden(actor,admin))});
      }
      case "/internal/member-search": {
        // 私人对话里的助理按发起人身份检索企业库（organizations.md §8.1）：每次都按当前成员资格和
        // 空间授权重新算范围，不建跨空间汇总索引；返回前再核对一次，权限变了就不返回。
        if(!this.index || !spacesEnabled(this.env))return fail("未启用企业检索",404);
        const text=typeof b.text==="string" ? b.text.trim() : "";
        if(!text || text.length>500)return fail("问题需要 1 至 500 个字");
        // 演示站的 SSO 访客只读：范围和网页上的只读入口一样（未归档的空间），不写成员表。
        const visitor=this.demoMember(b);
        const actor=visitor ? "demo-viewer" : String(b.userId??"");
        const model=b.model as ModelOwner|undefined;
        if(!model || (model.org!==null && typeof model.org!=="string") || typeof model.restricted!=="boolean")return fail("无效请求");
        const scope=()=>{
          const member=visitor ?? this.member(actor);
          if(!member)throw new SpaceError("不是组织成员",403);
          if(!companyKnowledgeAllowed(this.id,this.policies(),this.managesPersonal,model))throw new SpaceError(POLICY_REFUSED,422);
          const admin=isAdmin(member.role);
          const canReadAll=admin || !!visitor || isDemoVisitor(this.env,actor);
          const rooms=this.spaces.readableRooms(actor,canReadAll).map(s=>s.id);
          const denied=this.spaces.hidden(actor,canReadAll);
          if(b.packs===undefined)return {admin,rooms,denied};
          const space=this.kv("knowledge.space");
          if(visitor || !space || !rooms.includes(space))throw new SpaceError("知识包不可用",403);
          return {admin,rooms:[space],denied:packFilter(this.sql,space,b.packs,denied)};
        };
        const first=scope();
        if(b.analytics && this.env.ANALYTICS && !visitor && !isDemoVisitor(this.env,actor)){
          const a=b.analytics as Form;
          if(a.list===true){
            const denied=new Set(first.denied);
            const tables=[];
            for(const row of this.sql.exec<{id:string;space:string;title:string}>(
              "SELECT id,space,title FROM space_items WHERE deleted=0 AND kind='table' AND json_extract(extra,'$.analyticalRevision') IS NOT NULL")){
              if(!denied.has(row.id) && first.rooms.includes(row.space))tables.push(row);
              if(tables.length>50)break;
            }
            const truncated=tables.length>50;
            if(truncated)tables.pop();
            this.audit(actor,"assistant.knowledge",null,tables.map(t=>t.id).join(","));
            return spaceJSON({tables,limit:50,truncated});
          }
          const sources=new Set<string>(), auditedReads=new Set<string>();
          const resolve=(id:string)=>{
            const current=scope();
            if(!current.rooms.includes(String(a.space)) || current.denied.includes(id))throw new SpaceError("没有操作权限",403);
            // Personal retrieval has the same read rights as opening the page.
            // Private space questions also use reader permissions.
            sources.add(id);
            return this.spaces.run(actor,"POST",["spaces",String(a.space),"analytics",id],{},false,false,current.admin,undefined,false,undefined,auditedReads) as Snapshot;
          };
          const query=a.query as Form;
          if(!query || typeof query!=="object" || Array.isArray(query) || Number(query.limit??20)>20)throw new SpaceError("查询超出限制",400);
          const result=await analyze(this.env,this.id,resolve,String(a.tableId),"analytics",{...query,limit:query.limit??20});
          if(JSON.stringify(result).length>16000)throw new SpaceError("查询超出限制",400);
          this.audit(actor,"assistant.knowledge",null,[...sources].join(","));
          return spaceJSON(result);
        }
        if(!first.rooms.length)return spaceJSON({sources:[],methods:[],partial:false});
        const validate=(docs:Passage[])=>{
          const now=scope(), denied=new Set(now.denied);
          const refs=docs.map(d=>[d.id,d.space,d.rev]);
          if(docs.some(d=>denied.has(d.id)||!now.rooms.includes(d.space)) || this.sql.exec(
            `SELECT 1 FROM json_each(?) r WHERE NOT EXISTS (
              SELECT 1 FROM space_items i WHERE id=json_extract(r.value,'$[0]')
              AND space=json_extract(r.value,'$[1]') AND rev=json_extract(r.value,'$[2]')
              AND deleted=0 AND (kind!='memory' OR ${activeFact})
            ) LIMIT 1`, JSON.stringify(refs)).toArray().length)
            throw new SpaceError("知识或权限已更改，请重新检索",409);
        };
        if(b.readId!==undefined){
          const page=readPassage(this.sql,first.rooms,first.denied,b.readId,b.offset);
          const sources=page?[page]:[];
          validate(sources);
          if(!visitor)this.audit(actor,"assistant.knowledge",null,page?.id??"");
          return spaceJSON({org:this.id,company:this.name,sources,methods:["原文"],partial:!!page && page.part+6000<page.length});
        }
        const catalog=songCiCatalog(this.sql,this.kv("knowledge.space"),first.rooms,first.denied,text);
        if(catalog){
          const {sources,methods,partial}=catalog;
          validate(sources);
          if(!visitor)this.audit(actor,"assistant.knowledge",null,sources.map(d=>d.id).join(","));
          return spaceJSON({org:this.id,company:this.name,sources,methods,partial});
        }
        const {docs,partial,complete}=this.ctx.storage.transactionSync(()=>candidates(this.sql,first.rooms,text,first.denied));
        const config=this.asUserConfig(this.config());
        const provider=b.packs===undefined?this.shardProvider(config,actor,first.rooms,first.denied,scope):undefined;
        const result=await rankPassages(this.sql,docs,text,config,k=>this.readSecret(k),validate,
          first.rooms,first.denied,complete,AbortSignal.timeout(18000),Number(this.env.ORG_VECTOR_LIMIT),provider);
        validate(result.sources);
        if (!visitor) this.audit(actor,"assistant.knowledge",null,result.sources.map(d=>d.id).join(","));
        return spaceJSON({org:this.id,company:this.name,...result,partial:partial||result.partial});
      }
      case "/internal/overlay": {
        if (this.id === KNOWLEDGE_ID && b.managedPersonal === true) return json({entry:null});
        const demo = this.demoMember(b);
        const me = demo ?? this.member(String(b.userId ?? ""));
        if (!me) return json({ entry: null });
        const policy = this.policies();
        const entry: OrgOverlayEntry = {
          id: this.id, name: this.name, role: me.role,
          ...(this.id === KNOWLEDGE_ID || this.kv("knowledge.space") ? {knowledge:true} : {}),
          teamPersonalApi: demo || (this.managesPersonal && policy.membersOwnProviders === "off") ? "off" : policy.teamPersonalApi,
          teamApiPriority: policy.teamApiPriority,
          ownProviders: demo ? true : policy.membersOwnProviders === "on", invitePolicy: demo ? "admins" : policy.invite,
          config: demo ? {...this.config(),mcpServers:[],customTools:[]} : this.config(b.managedPersonal === true), configRev: Number(this.kv("configRev") ?? 0),
          secretKeys: this.sql.exec<{ key: string }>("SELECT key FROM secrets ORDER BY key").toArray().map((r) => r.key),
        };
        if (demo) entry.secretKeys = entry.secretKeys.filter(k => /^(provider|service)\./.test(k));
        return json({ entry });
      }
      case "/internal/secrets": {
        if (this.id === KNOWLEDGE_ID && b.managedPersonal === true) return fail("精选知识库密钥不能用于个人服务",403);
        // 成员的 UserAgent 调用模型、服务时用（解密后只在服务器内部传递，不会返回给任何客户端）
        const uid = String(b.userId ?? "");
        const checkAccess = () => {
          if (this.demoMember(b)) {
            if (Number(this.kv("configRev") ?? 0) !== b.rev) throw new HttpError("组织配置已更新，请刷新后重试",409);
            if (typeof b.key !== "string" || !/^(provider|service)\./.test(b.key)) throw new HttpError("组织密钥无效",403);
            return;
          }
          const row = this.sql.exec<{ rev: string | null }>(`SELECT (SELECT value FROM kv WHERE key = 'configRev') AS rev
            FROM members WHERE user_id = ? AND status = 'active'`, uid).toArray()[0];
          if (!row) throw new HttpError("不是组织成员", 403);
          if (Number(row.rev ?? 0) !== b.rev) throw new HttpError("组织配置已更新，请刷新后重试", 409);
        };
        checkAccess();
        if (typeof b.key !== "string" || !SECRET_KEY.test(b.key)) return fail("组织密钥无效");
        const allowed = this.config(b.managedPersonal === true && !this.demoMember(b));
        if (!collections.some(c => allowed[c].some(item => secretPrefix[c]+"."+item.id === b.key)))
          return fail("组织服务不可用",403);
        const value = await this.readSecret(b.key);
        checkAccess(); // 解密等待期间可能移除成员或轮换密钥。
        return json({ value });
      }
      case "/internal/start-team": {
        const demo = this.demoMember(b);
        const member = demo ?? this.member(b.userId);
        if (!member || Number(this.kv("configRev")??0)!==b.rev) return fail("组织权限或配置已更新",403);
        if (b.room) {
          try {
            const canReadAll = isAdmin(member.role) || !!demo || isDemoVisitor(this.env, String(b.userId ?? ""));
            this.spaces.knowledgeRooms(b.userId, canReadAll, b.room, b.scope, b.rooms);
          } catch(e) {
            if(e instanceof SpaceError) return fail(e.message,e.status);
            throw e;
          }
        }
        const day=new Date().toISOString().slice(0,10);
        const limit=Number(this.kv("monthlyLimit")??0);
        if(limit && this.sql.exec<{n:number}>("SELECT coalesce(sum(attempts),0) n FROM team_metrics WHERE day LIKE ?",day.slice(0,7)+"%").one().n>=limit)
          return fail("已达到组织本月团队助理调用上限",429);
        this.sql.exec("INSERT INTO team_metrics(day,model,attempts) VALUES(?,?,1) ON CONFLICT(day,model) DO UPDATE SET attempts=attempts+1",day,b.model);
        return json({day});
      }
      case "/internal/finish-team": {
        this.sql.exec("UPDATE team_metrics SET completed=completed+1,failed=failed+?,elapsed=elapsed+? WHERE day=? AND model=?",b.ok?0:1,b.ms,b.day,b.model);
        return json({ok:true});
      }
      case "/internal/usage": {
        const uid = String(b.userId ?? "");
        // 运行完成前可能已退组，按实际调用记录计入原组织。
        if (!uid || !b.logId || b.orgId !== this.id) return fail("组织 ID 无效");
        this.ctx.storage.transactionSync(() => recordUsage(this.sql, uid, b));
        return json({ ok: true });
      }
      case "/internal/im-access": {
        const uid = String(b.userId ?? "");
        const me = uid ? this.member(uid) : null;
        const rows = this.sql.exec<{ user_id: string; name: string | null; email: string | null; status: string; member_epoch: number }>(
          "SELECT user_id, name, email, status, COALESCE(member_epoch, 1) AS member_epoch FROM members"
        ).toArray();
        const members: Record<string, { name: string; email: string | null; status: string; memberEpoch: number }> = {};
        for (const r of rows) {
          const visitorMember = isDemoVisitor(this.env, r.user_id);
          const hideEmail = this.id === KNOWLEDGE_ID;
          const demoEmail = this.demoPeople?.get(r.user_id)?.email;
          const fallbackName = hideEmail ? r.user_id : visitorMember
            ? (r.email ? r.email.split("@")[0] : "演示成员")
            : (r.email || r.user_id);
          members[r.user_id] = {
            name: r.name || fallbackName || r.user_id,
            email: demoEmail ?? (visitorMember || hideEmail ? null : r.email),
            status: r.status,
            memberEpoch: Number(r.member_epoch) || 1,
          };
        }
        const bots: Record<string, { id: string; name: string; enabled: boolean }> = {};
        for (const bot of this.listOrgBots(true)) {
          bots[bot.id] = { id: bot.id, name: bot.name, enabled: bot.enabled };
        }
        const memberAssistants: Record<string, { userId: string; ownerName: string; displayName: string; enabled: boolean; allowFreeBusy: boolean; allowInboxCapture: boolean }> = {};
        for (const ma of this.listMemberAssistants(true)) {
          memberAssistants[ma.userId] = {
            userId: ma.userId,
            ownerName: ma.ownerName,
            displayName: ma.displayName,
            enabled: ma.enabled,
            allowFreeBusy: ma.allowFreeBusy,
            allowInboxCapture: ma.allowInboxCapture,
          };
        }
        return json({
          communication: permissions(this.sql,uid,contactPolicy(this.id,this.policies())),
          active: !!me,
          role: me?.role ?? null,
          memberEpoch: me ? (members[uid]?.memberEpoch ?? 1) : 0,
          rosterVersion: rosterVersion(this.sql),
          members,
          bots,
          memberAssistants,
        });
      }
      case "/internal/im-bot-context": {
        const botActorId = String(b.botActorId ?? "");
        const humanUserIds: string[] = Array.isArray(b.humanUserIds) ? b.humanUserIds.map(String).filter(Boolean) : [];
        const botId = actorBotId(botActorId);
        const ownerUserId = actorAssistantOwnerId(botActorId);
        if (!botId && !ownerUserId) return fail("无效的助手标识", 400);

        let botMeta: {
          actorId: string;
          actorType: "org_bot" | "user_assistant";
          name: string;
          description: string;
          systemPrompt: string;
          ownerUserId?: string;
          ownerName?: string;
          allowFreeBusy: boolean;
          allowInboxCapture: boolean;
          spaceWhitelist: string[] | null;
          modelId?: string | null;
          updatedAt: number;
        } | null = null;

        if (botId) {
          const row = this.sql.exec<OrgBotRow>("SELECT * FROM org_bots WHERE id = ?", botId).toArray()[0];
          if (!row || !row.enabled) return fail("组织助手未启用或不存在", 404);
          botMeta = {
            actorId: botActorId,
            actorType: "org_bot",
            name: row.name,
            description: row.description,
            systemPrompt: row.system_prompt,
            allowFreeBusy: false,
            allowInboxCapture: false,
            spaceWhitelist: this.parseSpaceIds(row.space_ids),
            modelId: row.model_id,
            updatedAt: row.updated_at,
          };
        } else if (ownerUserId) {
          const owner = this.member(ownerUserId);
          if (!owner) return fail("助理所属成员已不在组织中", 403);
          const row = this.sql.exec<MemberAssistantRow>(
            "SELECT * FROM member_assistants WHERE user_id = ?",
            ownerUserId,
          ).toArray()[0];
          if (!row || !row.enabled) return fail("成员未开启对外助理", 403);
          const ownerName = owner.name || (this.id !== KNOWLEDGE_ID && owner.email) || owner.user_id;
          botMeta = {
            actorId: botActorId,
            actorType: "user_assistant",
            name: row.display_name.trim() || `${ownerName}的助理`,
            description: row.bio,
            systemPrompt: row.bio,
            ownerUserId,
            ownerName,
            allowFreeBusy: !!row.allow_freebusy,
            allowInboxCapture: !!row.allow_inbox_capture,
            spaceWhitelist: null,
            modelId: null,
            updatedAt: row.updated_at,
          };
        }
        if (!botMeta) return fail("助手不存在", 404);

        const resolvedProvider = await this.resolveBotProvider(botMeta.modelId);
        if (!resolvedProvider) return fail("组织尚未配置可用的模型服务", 400);

        const scope = this.computeImRagScope(humanUserIds, botMeta.ownerUserId ?? null, botMeta.spaceWhitelist);
        const authFingerprint = this.buildImBotAuthFingerprint({
          botMeta,
          scope,
        });
        return json({
          orgName: this.name,
          bot: {
            actorId: botMeta.actorId,
            actorType: botMeta.actorType,
            name: botMeta.name,
            description: botMeta.description,
            systemPrompt: botMeta.systemPrompt,
            ownerUserId: botMeta.ownerUserId ?? null,
            ownerName: botMeta.ownerName ?? null,
            allowFreeBusy: botMeta.allowFreeBusy,
            allowInboxCapture: botMeta.allowInboxCapture,
          },
          provider: resolvedProvider.provider,
          apiKey: resolvedProvider.apiKey,
          allowedSpaceCount: scope.rooms.length,
          authFingerprint,
        });
      }
      case "/internal/im-bot-auth-check": {
        const botActorId = String(b.botActorId ?? "");
        const humanUserIds: string[] = Array.isArray(b.humanUserIds) ? b.humanUserIds.map(String).filter(Boolean) : [];
        const expectedFingerprint = typeof b.expectedFingerprint === "string" ? b.expectedFingerprint : "";
        const snap = this.computeImBotAuthCheck(botActorId, humanUserIds);
        if (!snap.ok) return json({ ok: false, match: false, authFingerprint: "" });
        return json({
          ok: true,
          authFingerprint: snap.authFingerprint,
          match: !expectedFingerprint || snap.authFingerprint === expectedFingerprint,
          allowFreeBusy: snap.allowFreeBusy,
          allowInboxCapture: snap.allowInboxCapture,
          allowedSpaceCount: snap.allowedSpaceCount,
        });
      }
      case "/internal/im-bot-rag": {
        if (!spacesEnabled(this.env)) return json({ sources: [], allowedSpaceCount: 0, partial: false });
        const botActorId = String(b.botActorId ?? "");
        const humanUserIds: string[] = Array.isArray(b.humanUserIds) ? b.humanUserIds.map(String).filter(Boolean) : [];
        const query = typeof b.query === "string" ? b.query.trim() : "";
        const triggerUserId = String(b.triggerUserId ?? "");
        if (!query || query.length > 500) return fail("检索词需要 1 至 500 个字", 400);

        const botId = actorBotId(botActorId);
        const ownerUserId = actorAssistantOwnerId(botActorId);
        let whitelist: string[] | null = null;
        if (botId) {
          const row = this.sql.exec<OrgBotRow>("SELECT * FROM org_bots WHERE id = ?", botId).toArray()[0];
          if (!row || !row.enabled) return fail("组织助手未启用", 403);
          whitelist = this.parseSpaceIds(row.space_ids);
        } else if (ownerUserId) {
          const owner = this.member(ownerUserId);
          const row = this.sql.exec<MemberAssistantRow>("SELECT * FROM member_assistants WHERE user_id = ?", ownerUserId).toArray()[0];
          if (!owner || !row || !row.enabled) return fail("成员助理未启用", 403);
        } else {
          return fail("无效的助手标识", 400);
        }

        const result = await this.searchImIntersectionRag({
          humanUserIds,
          ownerUserId,
          whitelist,
          query,
        });
        if (triggerUserId) {
          this.audit(triggerUserId, "im.bot.rag", botActorId, result.sources.map((s) => s.id).join(",").slice(0, 200));
        }
        return json(result);
      }
      case "/internal/im-bot-usage": {
        const uid = String(b.userId ?? "");
        const logId = String(b.logId ?? "");
        const botActorId = String(b.botActorId ?? "");
        const channelId = String(b.channelId ?? "");
        const channelScope = String(b.channelScope ?? "");
        if (uid && logId) {
          this.ctx.storage.transactionSync(() => {
            recordUsage(this.sql, uid, {
              logId,
              orgId: this.id,
              day: new Date().toISOString().slice(0, 10),
              inputTokens: Number(b.inputTokens ?? 0) || 0,
              outputTokens: Number(b.outputTokens ?? 0) || 0,
            });
            // P0-04 / D8：严禁在组织级审计日志中暴露 DM 或私密群组 ID（仅部门群为组织公共结构）
            const isPrivateScope = channelScope === "dm" || channelScope === "group";
            const scopeLabel = channelScope === "dm" ? "dm" : "private-group";
            const auditTarget = botActorId || (isPrivateScope ? scopeLabel : channelId) || null;
            const auditDetail = isPrivateScope
              ? `${scopeLabel} · ${String(b.status ?? "done")}`.slice(0, 200)
              : `${channelId} · ${String(b.status ?? "done")}`.slice(0, 200);
            this.audit(uid, "im.bot.run", auditTarget, auditDetail);
          });
        }
        return json({ ok: true });
      }
      case "/internal/im-depts": {
        const activeSet = new Set(this.activeMembers().map(m => m.user_id));
        const mem = new Map<string, string[]>();
        for (const r of this.sql.exec<{ group_id: string; user_id: string }>("SELECT group_id, user_id FROM group_members").toArray()) {
          if (!activeSet.has(r.user_id)) continue;
          mem.set(r.group_id, [...(mem.get(r.group_id) ?? []), r.user_id]);
        }
        const departments = this.sql.exec<{ id: string; name: string }>(
          "SELECT id, name FROM groups ORDER BY name"
        ).toArray().map(g => ({ id: g.id, name: g.name, members: mem.get(g.id) ?? [] }));
        return json({ departments, rosterVersion: this.authoritativeRosterVersion() });
      }
      case "/internal/im-audit": {
        const actor = String(b.actor ?? "");
        const action = String(b.action ?? "");
        if (!actor || !action.startsWith("im.")) return fail("审计事件无效");
        this.audit(actor, action, b.target ? String(b.target) : null, b.detail ? String(b.detail).slice(0, 200) : undefined);
        return json({ ok: true });
      }
      case "/internal/rtc-config": {
        const serviceId = typeof b.serviceId === "string" && b.serviceId.trim() ? b.serviceId.trim() : undefined;
        const config = await this.resolveRtcConfig(serviceId);
        return json({ config });
      }
    }
    return fail("接口不存在", 404);
  }

  private parseSpaceIds(raw: string): string[] {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? [...new Set(parsed.filter((x): x is string => typeof x === "string" && !!x.trim()))] : [];
    } catch {
      return [];
    }
  }

  private toOrgBotInfo(r: OrgBotRow): OrgBotInfo {
    return {
      id: r.id,
      actorId: orgBotActor(r.id),
      name: r.name,
      avatar: r.avatar,
      description: r.description,
      systemPrompt: r.system_prompt,
      modelId: r.model_id,
      spaceIds: this.parseSpaceIds(r.space_ids),
      enabled: !!r.enabled,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private listOrgBots(includeDisabled = false): OrgBotInfo[] {
    const rows = this.sql.exec<OrgBotRow>(
      includeDisabled
        ? "SELECT * FROM org_bots ORDER BY created_at ASC"
        : "SELECT * FROM org_bots WHERE enabled = 1 ORDER BY created_at ASC",
    ).toArray();
    return rows.map((r) => this.toOrgBotInfo(r));
  }

  private listMemberAssistants(includeDisabled = false): MemberAssistantInfo[] {
    const rows = this.sql.exec<MemberAssistantRow & { member_name: string | null; member_email: string | null }>(
      `SELECT ma.*, m.name AS member_name, m.email AS member_email
       FROM member_assistants ma
       JOIN members m ON m.user_id = ma.user_id AND m.status = 'active'
       ${includeDisabled ? "" : "WHERE ma.enabled = 1"}
       ORDER BY COALESCE(NULLIF(ma.display_name, ''), NULLIF(m.name, ''), m.user_id) ASC`,
    ).toArray();
    return rows.map((r) => {
      const ownerName = r.member_name || (this.id !== KNOWLEDGE_ID && r.member_email) || r.user_id;
      return {
        userId: r.user_id,
        actorId: userAssistantActor(r.user_id),
        ownerName,
        enabled: !!r.enabled,
        displayName: r.display_name.trim() || `${ownerName}的助理`,
        bio: r.bio,
        allowFreeBusy: !!r.allow_freebusy,
        allowInboxCapture: !!r.allow_inbox_capture,
        updatedAt: r.updated_at,
      };
    });
  }

  private myMemberAssistant(me: MemberRow): MemberAssistantInfo {
    const ownerName = me.name || (this.id !== KNOWLEDGE_ID && me.email) || me.user_id;
    const row = this.sql.exec<MemberAssistantRow>(
      "SELECT * FROM member_assistants WHERE user_id = ?",
      me.user_id,
    ).toArray()[0];
    if (!row) {
      return {
        userId: me.user_id,
        actorId: userAssistantActor(me.user_id),
        ownerName,
        enabled: false,
        displayName: `${ownerName}的助理`,
        bio: "",
        allowFreeBusy: false,
        allowInboxCapture: false,
        updatedAt: 0,
      };
    }
    return {
      userId: me.user_id,
      actorId: userAssistantActor(me.user_id),
      ownerName,
      enabled: !!row.enabled,
      displayName: row.display_name.trim() || `${ownerName}的助理`,
      bio: row.bio,
      allowFreeBusy: !!row.allow_freebusy,
      allowInboxCapture: !!row.allow_inbox_capture,
      updatedAt: row.updated_at,
    };
  }

  private async resolveBotProvider(preferredModelId?: string | null): Promise<{ provider: Provider; apiKey: string } | null> {
    const cfg = this.config();
    const usable = cfg.providers.filter((p) => !!p.model?.trim());
    if (!usable.length) return null;
    let chosen: Provider | undefined;
    if (preferredModelId?.trim()) {
      const pref = preferredModelId.trim();
      chosen = usable.find((p) => p.id === pref || p.model === pref);
    }
    if (!chosen && cfg.selectedProviderID) {
      chosen = usable.find((p) => p.id === cfg.selectedProviderID);
    }
    if (!chosen) chosen = usable[0];
    const apiKey = await this.readSecret("provider." + chosen.id);
    return { provider: chosen, apiKey };
  }

  /** D10：计算群内全体人类成员可读空间的严格交集 + 隐藏文档的并集；org_bot 额外与管理员空间白名单取交集 */
  private computeImRagScope(
    humanUserIds: string[],
    ownerUserId: string | null,
    spaceWhitelist: string[] | null,
  ): { rooms: string[]; denied: string[] } {
    const participants = [...new Set([...humanUserIds, ...(ownerUserId ? [ownerUserId] : [])])];
    if (!participants.length) return { rooms: [], denied: [] };
    if (spaceWhitelist !== null && spaceWhitelist.length === 0) return { rooms: [], denied: [] };

    let allowed: Set<string> | undefined;
    const denied = new Set<string>();
    for (const uid of participants) {
      const member = this.member(uid);
      if (!member) return { rooms: [], denied: [] };
      const admin = isAdmin(member.role);
      const canReadAll = admin || isDemoVisitor(this.env, uid);
      const readable = new Set(this.spaces.readableRooms(uid, canReadAll).map((s) => s.id));
      if (!allowed) {
        allowed = readable;
      } else {
        const next = new Set<string>();
        for (const id of allowed) if (readable.has(id)) next.add(id);
        allowed = next;
      }
      for (const h of this.spaces.hidden(uid, canReadAll)) denied.add(h);
    }
    let rooms = allowed ? [...allowed] : [];
    if (spaceWhitelist !== null) {
      const wl = new Set(spaceWhitelist);
      rooms = rooms.filter((id) => wl.has(id));
    }
    return { rooms, denied: [...denied] };
  }

  /** P0-05：将成员名册版本、知识授权交集、隐藏文档并集及助手配置状态编码为指纹，用于在工具调用、流式输出和落库前实时复核 */
  private buildImBotAuthFingerprint(params: {
    botMeta: {
      actorId: string;
      allowFreeBusy: boolean;
      allowInboxCapture: boolean;
      updatedAt?: number;
    };
    scope: { rooms: string[]; denied: string[] };
  }): string {
    const rooms = [...params.scope.rooms].sort().join(",");
    const denied = [...params.scope.denied].sort().join(",");
    return [
      rosterVersion(this.sql),
      params.botMeta.actorId,
      String(params.botMeta.updatedAt ?? 0),
      params.botMeta.allowFreeBusy ? "1" : "0",
      params.botMeta.allowInboxCapture ? "1" : "0",
      rooms,
      denied,
    ].join("|");
  }

  private computeImBotAuthCheck(botActorId: string, humanUserIds: string[]): {
    ok: boolean;
    authFingerprint: string;
    allowFreeBusy: boolean;
    allowInboxCapture: boolean;
    allowedSpaceCount: number;
  } {
    const botId = actorBotId(botActorId);
    const ownerUserId = actorAssistantOwnerId(botActorId);
    if (botId) {
      const row = this.sql.exec<OrgBotRow>("SELECT * FROM org_bots WHERE id = ?", botId).toArray()[0];
      if (!row || !row.enabled) {
        return { ok: false, authFingerprint: "", allowFreeBusy: false, allowInboxCapture: false, allowedSpaceCount: 0 };
      }
      const scope = this.computeImRagScope(humanUserIds, null, this.parseSpaceIds(row.space_ids));
      return {
        ok: true,
        authFingerprint: this.buildImBotAuthFingerprint({
          botMeta: { actorId: botActorId, allowFreeBusy: false, allowInboxCapture: false, updatedAt: row.updated_at },
          scope,
        }),
        allowFreeBusy: false,
        allowInboxCapture: false,
        allowedSpaceCount: scope.rooms.length,
      };
    }
    if (ownerUserId) {
      const owner = this.member(ownerUserId);
      const row = this.sql.exec<MemberAssistantRow>("SELECT * FROM member_assistants WHERE user_id = ?", ownerUserId).toArray()[0];
      if (!owner || !row || !row.enabled) {
        return { ok: false, authFingerprint: "", allowFreeBusy: false, allowInboxCapture: false, allowedSpaceCount: 0 };
      }
      const scope = this.computeImRagScope(humanUserIds, ownerUserId, null);
      return {
        ok: true,
        authFingerprint: this.buildImBotAuthFingerprint({
          botMeta: {
            actorId: botActorId,
            allowFreeBusy: !!row.allow_freebusy,
            allowInboxCapture: !!row.allow_inbox_capture,
            updatedAt: row.updated_at,
          },
          scope,
        }),
        allowFreeBusy: !!row.allow_freebusy,
        allowInboxCapture: !!row.allow_inbox_capture,
        allowedSpaceCount: scope.rooms.length,
      };
    }
    return { ok: false, authFingerprint: "", allowFreeBusy: false, allowInboxCapture: false, allowedSpaceCount: 0 };
  }

  private async searchImIntersectionRag(params: {
    humanUserIds: string[];
    ownerUserId: string | null;
    whitelist: string[] | null;
    query: string;
  }): Promise<{
    sources: { id: string; space: string; spaceName: string; title: string; excerpt: string }[];
    allowedSpaceCount: number;
    partial: boolean;
  }> {
    const scope = () => this.computeImRagScope(params.humanUserIds, params.ownerUserId, params.whitelist);
    const first = scope();
    if (!first.rooms.length) return { sources: [], allowedSpaceCount: 0, partial: false };

    const validate = (docs: Passage[]) => {
      const now = scope();
      const deniedSet = new Set(now.denied);
      const refs = docs.map((d) => [d.id, d.space, d.rev]);
      if (
        docs.some((d) => deniedSet.has(d.id) || !now.rooms.includes(d.space)) ||
        (refs.length > 0 &&
          this.sql
            .exec(
              `SELECT 1 FROM json_each(?) r WHERE NOT EXISTS (
                SELECT 1 FROM space_items i WHERE id=json_extract(r.value,'$[0]')
                AND space=json_extract(r.value,'$[1]') AND rev=json_extract(r.value,'$[2]')
                AND deleted=0 AND (kind!='memory' OR ${activeFact})
              ) LIMIT 1`,
              JSON.stringify(refs),
            )
            .toArray().length > 0)
      ) {
        throw new SpaceError("知识或权限已更改，请重新检索", 409);
      }
    };

    if (this.index) {
      const { docs, partial, complete } = this.ctx.storage.transactionSync(() =>
        candidates(this.sql, first.rooms, params.query, first.denied),
      );
      const config = this.asUserConfig(this.config());
      const result = await rankPassages(
        this.sql,
        docs,
        params.query,
        config,
        (k) => this.readSecret(k),
        validate,
        first.rooms,
        first.denied,
        complete,
        AbortSignal.timeout(12_000),
        Number(this.env.ORG_VECTOR_LIMIT),
      );
      validate(result.sources);
      return {
        sources: result.sources.slice(0, 6).map((s) => ({
          id: s.id,
          space: s.space,
          spaceName: s.room,
          title: s.title,
          excerpt: s.text.slice(0, 600),
        })),
        allowedSpaceCount: first.rooms.length,
        partial: partial || result.partial,
      };
    }

    // 多组织模式未建 team_passages 时直接按交集权限做安全的实时文本检索
    const rows = this.sql
      .exec<{ id: string; space: string; room: string; rev: number; title: string; text: string }>(
        `SELECT i.id, i.space, s.name AS room, i.rev, i.title, COALESCE(v.text, '') AS text
         FROM space_items i
         JOIN spaces s ON s.id = i.space
         LEFT JOIN space_versions v ON v.item = i.id AND v.rev = i.rev
         WHERE s.archived = 0
           AND i.deleted = 0
           AND i.kind IN ('note', 'meeting', 'memory')
           AND (i.kind != 'memory' OR ${activeFact})
           AND i.space IN (SELECT value FROM json_each(?))
           AND i.id NOT IN (SELECT value FROM json_each(?))
         ORDER BY i.modified DESC
         LIMIT 60`,
        JSON.stringify(first.rooms),
        JSON.stringify(first.denied),
      )
      .toArray();
    const tokens = params.query
      .toLowerCase()
      .split(/[\s,，。！？、；：()（）]+/)
      .filter((t) => t.length >= 2)
      .slice(0, 12);
    const scored = rows
      .map((r) => {
        const hay = `${r.title}\n${r.text}`.toLowerCase();
        let score = 0;
        if (hay.includes(params.query.toLowerCase())) score += 5;
        for (const t of tokens) {
          if (hay.includes(t)) score += 2;
        }
        return { row: r, score };
      })
      .filter((x) => x.score > 0 || tokens.length === 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);
    const passages: Passage[] = scored.map(({ row }) => ({
      space: row.space,
      room: row.room,
      id: row.id,
      rev: row.rev,
      title: row.title,
      part: 0,
      text: row.text,
    }));
    validate(passages);
    return {
      sources: passages.map((s) => ({
        id: s.id,
        space: s.space,
        spaceName: s.room,
        title: s.title,
        excerpt: s.text.slice(0, 600),
      })),
      allowedSpaceCount: first.rooms.length,
      partial: false,
    };
  }

  private async resolveRtcConfig(serviceId?: string): Promise<ResolvedRtcConfig | null> {
    const cfg = this.config();
    const rtcServices = cfg.services.filter((s) => s.kind === "livekit");
    let chosen = serviceId
      ? rtcServices.find((s) => s.id.toUpperCase() === serviceId.toUpperCase())
      : (() => {
          const activeId = cfg.activeServiceIDs?.rtc?.toUpperCase();
          return (activeId ? rtcServices.find((s) => s.id.toUpperCase() === activeId) : null) ?? rtcServices[0];
        })();
    if (chosen) {
      const urls = normalizeLiveKitUrls(chosen.baseURL ?? "");
      const apiKey = (chosen.apiKey ?? "").trim();
      const apiSecret = (await this.readSecret("service." + chosen.id))?.trim() ?? "";
      if (urls && apiKey && apiSecret) {
        return {
          provider: "livekit",
          url: urls.wsUrl,
          httpUrl: urls.httpUrl,
          apiKey,
          apiSecret,
          source: "org",
          serviceId: chosen.id,
        };
      }
      if (serviceId) return null;
    }
    if (serviceId) return null;
    return resolveDeploymentRtcConfig(this.env);
  }

  private deleteInvite(id: string, email: string) {
    this.sql.exec("DELETE FROM invites WHERE id = ?", id);
    this.queue.add({ kind: "invite", email, inviteId: id });
  }

  // MARK: API

  private info(me: MemberRow): OrgInfo {
    return {
      single: this.env.ORG_SINGLE === "on", about:this.kv("about")??"", setupPending:this.env.ORG_SINGLE==="on" && !this.kv("knowledge.space") && !this.kv("configRev") && me.role==="owner", id: this.id, name: this.name, created: Number(this.kv("created") ?? 0), role: me.role,
      ...(this.env.KNOWLEDGE_USAGE && isAdmin(me.role) && spacesEnabled(this.env) && this.kv("knowledge.space")
        ? { hasKnowledgeUsage:true } : {}),
      ...(this.index && isAdmin(me.role) ? { hasKnowledgeIndex: true } : {}),
      ...(this.kv("knowledge.space") && this.env.ANALYTICS && spacesEnabled(this.env) && isAdmin(me.role) &&
        (this.id !== KNOWLEDGE_ID || (me.role === "owner" && knowledgeAdmin(this.env, me.user_id)))
        ? { canManageKnowledge: true } : {}),
      managedServices: this.managesPersonal, spacesEnabled: spacesEnabled(this.env),
      canConfigureIdentity: isAdmin(me.role) && !this.isDefault && this.env.DEMO_SSO !== "on",
      policies: this.policies(), memberCount: this.activeMembers().length, isDefault: this.isDefault,
      ...(this.kv("example") === "1" ? { sampleCount: this.sql.exec<{n:number}>(
        "SELECT COUNT(*) n FROM members WHERE status='sample'").one().n } : {}),
      ...(isAdmin(me.role) ? { overview: {
        groups: this.sql.exec<{n:number}>("SELECT COUNT(*) n FROM groups").one().n,
        pending: this.sql.exec<{n:number}>("SELECT COUNT(*) n FROM invites WHERE expires>?",Date.now()).one().n,
        models: this.config().providers.filter(p => !!p.model).length,
        runs: this.sql.exec<{n:number}>("SELECT COALESCE(SUM(runs),0) n FROM usage_daily WHERE day>=?",
          new Date(Date.now()-6*86400_000).toISOString().slice(0,10)).one().n,
      } } : {}),
    };
  }

  private publishedBrand(): PublishedBrand {
    const raw = this.kv("brand.published");
    return raw ? JSON.parse(raw) : {rev:0,brand:normalizeBrand(null),allowPersonal:true,required:false};
  }

  private brandFiles() {
    return new BrandLogos({bucket:this.env.FILES, prefix:()=>`org/${this.id}/brand/`, brand:()=>this.publishedBrand().brand});
  }

  private async route(req: Request, path: string, url: URL, caller: Caller, me: MemberRow, data: unknown): Promise<Response> {
    const m = req.method;
    let seg: string[];
    try { seg = path.split("/").filter(Boolean).map(decodeURIComponent); } catch { throw new HttpError("请求路径无效", 400); }
    const admin = isAdmin(me.role);
    const needAdmin = () => { if (!admin) throw new HttpError("需要组织管理员权限", 403); };
    const body = <T>() => (data ?? {}) as T;
    const actor = caller.userId;
    const isDemoReadHeader = req.headers.get("x-demo-read") === "1";
    const isDemoMem = isDemoVisitor(this.env, actor);
    const viewer = isDemoReadHeader || isDemoMem;
    if (this.env.ORG_SINGLE==="on" && ["spaces","dashboard","index-status"].includes(seg[0]) && this.kv("directory.dirty")==="1") {
      this.ctx.storage.transactionSync(()=>syncDirectoryNotes(this.sql, this.demoPeople));
    }
    if (seg[0] === "forum") {
      const space = this.kv("knowledge.space") ?? (this.id === KNOWLEDGE_ID ?
        this.sql.exec<{space:string}>("SELECT space FROM space_categories WHERE category='common'").toArray()[0]?.space : undefined);
      const library = space && this.index ? {
        space, spaces: this.spaces, enabled: spacesEnabled(this.env) && !req.headers.has("x-space-ai"),
        publish: admin && !viewer && !req.headers.has("x-space-ai") && (this.id !== KNOWLEDGE_ID || (me.role === "owner" && knowledgeAdmin(this.env,actor))),
      } : undefined;
      return json(this.ctx.storage.transactionSync(() =>
        new Forum(this.sql, this.id, actor, viewer, (action, id, detail) => this.audit(action==="forum.report" ? "system" : actor, action, id, detail),library,knowledgeAdmin(this.env,actor))
          .run(m, seg.slice(1), url.searchParams, data)));
    }
    if (seg[0] === "knowledge") {
      const space = this.kv("knowledge.space");
      if (!space || !spacesEnabled(this.env)) return fail("组织不存在",404);
      if (path==="/knowledge/usage" && m==="GET" && this.env.KNOWLEDGE_USAGE && !viewer && !req.headers.has("x-space-ai")) {
        needAdmin();
        const shared=knowledgeAdmin(this.env,actor);
        const report=await this.env.KNOWLEDGE_USAGE(this.id,space,shared);
        const current=this.member(actor);
        if (!current || !isAdmin(current.role)) throw new HttpError("需要组织管理员权限",403);
        return json(report);
      }
      const verify = () => {
        const current = this.member(actor);
        if (!current || !isAdmin(current.role) || viewer || req.headers.has("x-space-ai") ||
            (this.id === KNOWLEDGE_ID && (current.role !== "owner" || !knowledgeAdmin(this.env, actor))))
          throw new SpaceError("需要组织管理员权限",403);
        this.spaces.run(actor,"POST",["spaces",space,"stage"],{},false,false,true);
      };
      return json(await knowledgeRequest(this.ctx.storage,this.spaces,this.spaceFiles,space,actor,m,seg.slice(1),body<Form>(),
        verify, me.role === "owner" && this.env.DEMO_SSO !== "on" &&
          (this.id === KNOWLEDGE_ID || this.env.ORG_SINGLE === "on"),
        revision => describe(this.env,this.id,space,revision),
        (action,id,version)=>this.audit(actor,action,id,version)));
    }
    if (path === "/identity" && this.env.DEMO_SSO !== "on" && !this.isDefault) {
      needAdmin();
      const identity = new OrgIdentity(this.sql,this.env,this.id);
      if (m === "GET") return json(identity.settings());
      if (m === "PUT") {
        const settings = await identity.save(body<Parameters<OrgIdentity["save"]>[0]>(), write =>
          this.ctx.storage.transactionSync(() => {
            if (!isAdmin(this.member(actor)?.role)) throw new HttpError("需要组织管理员权限",403);
            const next = write();
            this.audit(actor,"identity.change",null,next.providers.map(p=>p.kind).join(","));
            return next;
          }));
        return json(settings);
      }
    }
    if (seg[0] === "brand") {
      const current = () => {
        const published = this.publishedBrand();
        // Visitors can only read the published template authorized for personal use.
        return viewer && (!published.rev || !published.allowPersonal)
          ? {rev:0,brand:normalizeBrand(null),allowPersonal:false,required:false} : published;
      };
      const logos = this.brandFiles();
      if (path === "/brand" && m === "GET") return spaceJSON({...current(),canEdit:admin && !viewer});
      if (m === "GET" && seg[1] === "logo" && seg.length === 3) {
        if ((!admin || viewer) && !Object.values(current().brand.logo).some(r=>r.hash===seg[2])) return fail("文件不存在",404);
        return logos.handleHTTP(req,seg,url);
      }
      needAdmin();
      if (viewer) return fail("演示组织仅供查看",403);
      if (path === "/brand/logo" && m === "POST") return logos.handleHTTP(req,seg,url);
      if (path !== "/brand" || m !== "PUT") return fail("无效请求",405);
      const input = body<PublishedBrand>();
      if (!input.brand || typeof input.brand !== "object" || typeof input.allowPersonal !== "boolean" || typeof input.required !== "boolean") return fail("品牌设置格式错误",400);
      const brand = normalizeBrand(input.brand);
      for (const ref of Object.values(brand.logo)) {
        const file = await this.env.FILES.head(`org/${this.id}/brand/${ref.hash}`);
        if (!file || file.httpMetadata?.contentType !== ref.mime) return fail("请重新上传 Logo",400);
      }
      if (!isAdmin(this.member(actor)?.role)) return fail("需要组织管理员权限",403);
      if (input.rev !== current().rev) return fail("组织配置已更新，请刷新后重试",409);
      if (input.required) brand.enabled = true;
      const next = {rev:input.rev+1,brand,allowPersonal:input.allowPersonal,required:input.required};
      this.ctx.storage.transactionSync(()=>{
        this.setKV("brand.published",JSON.stringify(next));
        this.audit(actor,"brand.publish",null,JSON.stringify({rev:next.rev}));
      });
      return spaceJSON({...next,canEdit:true});
    }
    const words = ():Vocabulary => JSON.parse(this.kv("speech.vocabulary") ?? '{"rev":0,"terms":[],"fixes":[]}');
    if (path === "/vocabulary") {
      needAdmin();
      const current=words();
      if(m==="GET")return spaceJSON(current);
      if(m!=="PUT")return fail("无效请求",405);
      const input=body<Vocabulary>();
      if(input.rev!==current.rev)return fail("组织配置已更新，请刷新后重试",409);
      const next=vocabulary(input,current.rev+1);
      if(!next)return fail("请检查热词和替换规则，避免重复或连续替换",400);
      this.ctx.storage.transactionSync(()=>{
        this.setKV("speech.vocabulary",JSON.stringify(next));
        this.audit(actor,"speech.vocabulary",null,JSON.stringify({rev:next.rev,terms:next.terms.length,fixes:next.fixes.length}));
      });
      return spaceJSON(next);
    }

    if (path==="/reindex" && this.index && m==="POST") {
      needAdmin();
      const retry=body<{retry?:boolean}>().retry===true;
      this.ctx.storage.transactionSync(()=>{
        if(retry)this.index!.retry();
        else this.index!.configure(true);
        this.audit(actor,retry?"knowledge.retry":"knowledge.rebuild",null);
      });
      return json({ok:true});
    }
    if(path==="/index-status" && this.index && m==="GET"){
      needAdmin();
      return json(this.index.status());
    }
    if (path==="/dashboard" && this.env.ORG_SINGLE==="on") {
      needAdmin();
      if(m==="PUT") {
        const limit=body<{limit:number}>().limit;
        if (!Number.isSafeInteger(limit) || limit<0 || limit>100000000) return fail("额度无效");
        this.setKV("monthlyLimit",String(limit));
        this.audit(actor,"quota.change",null,String(limit));
      } else if(m!=="GET")return fail("无效请求",405);
      return json({...dashboard(this.sql,Math.min(365,Math.max(1,Number(url.searchParams.get("days"))||7))),index:this.index!.status()});
    }
    if (seg[0]==="spaces") {
      if (!spacesEnabled(this.env)) return fail("接口不存在", 404);
      const ai = req.headers.get("x-space-ai")==="1";
      const readOnlyKnowledge = this.id === KNOWLEDGE_ID && !(me.role === "owner" && knowledgeAdmin(this.env, actor));
      if (this.id === KNOWLEDGE_ID) {
        const packageRead = this.kv("knowledge.space") && (
          (m === "POST" && /^\/spaces\/[0-9a-f-]+\/analytics\/[0-9a-f-]+$/.test(path)) ||
          (m === "GET" && /^\/spaces\/[0-9a-f-]+\/item\/[0-9a-f-]+$/.test(path))
        );
        if (readOnlyKnowledge && !packageRead && !(demoReadAllowed(m, path) || (ai && demoAIPreparation(m, path))))
          return fail("精选知识库仅供阅读",403);
        if (m !== "GET" && (!seg[1] || (seg[2]==="rename" && !seg[3]) || ["access","handover","parent","archive"].includes(seg[2])))
          return fail("保留知识库的权限和名称不可更改",403);
      }
      if (viewer && !(demoReadAllowed(m, path) || (ai && demoAIPreparation(m, path)))) {
        return fail("演示知识库仅供查看", 403);
      }
      try {
        if (ai && req.headers.has("x-org-config-rev") &&
            req.headers.get("x-org-config-rev") !== String(Number(this.kv("configRev") ?? 0))) {
          return fail("组织配置已更新，请刷新后重试",409);
        }
        const canReadAllSpaces = admin || viewer;
        if (seg[2]==="compare-local") {
          if (!ai || m!=="POST" || this.env.ORG_SINGLE!=="on" || this.env.MRAG_COMPARE!=="on")
            return fail("接口不存在",404);
          const {question} = body<{question:string}>();
          if (typeof question!=="string" || !question.trim() || question.length>500) return fail("无效请求");
          const rooms=this.spaces.knowledgeRooms(actor,canReadAllSpaces,seg[1],"current",[]);
          const batch=this.ctx.storage.transactionSync(()=>candidates(this.sql,rooms,question,this.spaces.hidden(actor,canReadAllSpaces)));
          return spaceJSON({sources:relevantPassages(question,batch.docs),partial:batch.partial});
        }
        // A private question has the same read rights as opening a table.
        // The room comes from the authenticated URL, never a model argument.
        const auditedTables=new Set<string>();
        const localSnapshot=(id:string)=>{
          const member=this.member(actor);
          if(!member || viewer || isDemoVisitor(this.env,actor) || !this.env.ANALYTICS)
            throw new SpaceError("没有操作权限",403);
          const allowedAdmin=isAdmin(member.role) && !readOnlyKnowledge;
          const result=this.spaces.run(actor,"POST",["spaces",seg[1],"analytics",id],{},false,false,
            allowedAdmin,undefined,false,undefined,auditedTables,readOnlyKnowledge);
          if(!(result instanceof Snapshot))throw new SpaceError("表格不存在",404);
          return result;
        };
        const matchesTable=(id:string,room:string,rev:number,proof:SnapshotProof)=>{
          if(room!==seg[1])return false;
          try {
            const current=localSnapshot(id);
            return current.revision===proof.revision && current.admin===proof.admin &&
              !!this.sql.exec("SELECT 1 FROM space_items WHERE id=? AND space=? AND rev=? AND deleted=0",id,room,rev).toArray().length;
          }catch{return false;}
        };
        if (ai && m==="POST" && seg[2]==="history-access" && this.index) {
          const rooms = this.spaces.knowledgeRooms(actor,canReadAllSpaces,seg[1],"current",[]);
          const { dependencies } = body<{dependencies:Parameters<typeof visibleTurns>[1]}>();
          if (!Array.isArray(dependencies) || dependencies.length>100) return fail("无效请求");
          return json(visibleTurns(this.sql,dependencies,rooms,this.spaces.hidden(actor,canReadAllSpaces),matchesTable));
        }
        if (this.index && req.headers.get("x-space-ai")==="1" && m==="POST" &&
            (seg[2]==="retrieve" || seg[2]==="verify")) {
          const b=body<{text:string;scope:string;rooms?:string[];packs?:string[];analytics?:Form;readId?:string;offset?:number;sources?:Passage[];personalRerank?:boolean;historySources?:Passage[];previousQuestion?:string;configRev:number}>();
          if(typeof b.text!=="string"||!b.text.trim()||b.text.length>500)return fail("问题需要 1 至 500 个字");
          const allowed=()=>{
            const current=isDemoReadHeader ? me : this.member(actor);
            if(!current || Number(this.kv("configRev")??0)!==b.configRev)throw new SpaceError("成员或配置已变更",403);
            // The trusted retrieval API also serves multi-room search. Space chat
            // pins current at the proxy, including tool requests and verification.
            return this.spaces.knowledgeRooms(actor,isAdmin(current.role) || viewer,seg[1],b.scope,b.rooms);
          };
          const rooms=allowed();
          const blocked=(refs?:string[])=>{
            const member=isDemoReadHeader ? me : this.member(actor);
            if(!member)throw new SpaceError("不是组织成员",403);
            const hidden=this.spaces.hidden(actor,isAdmin(member.role) || viewer);
            if(b.packs===undefined)return hidden;
            if(viewer || b.scope!=="current" || seg[1]!==this.kv("knowledge.space"))
              throw new SpaceError("知识包不可用",403);
            return packFilter(this.sql,seg[1],b.packs,hidden,refs);
          };
          const validate=(docs:EvidencePassage[])=>{
            const now=allowed();
            const denied=new Set(blocked(docs.map(d=>d.id)));
            const refs=docs.map(d=>[d.id,d.space,d.rev]);
            if(docs.some(d=>denied.has(d.id)||!now.includes(d.space)||(d.snapshot&&!matchesTable(d.id,d.space,d.rev,d.snapshot))) || this.sql.exec(
              `SELECT 1 FROM json_each(?) r WHERE NOT EXISTS (
                SELECT 1 FROM space_items i WHERE id=json_extract(r.value,'$[0]')
                AND space=json_extract(r.value,'$[1]') AND rev=json_extract(r.value,'$[2]')
                AND deleted=0 AND (kind!='memory' OR ${activeFact})
              ) LIMIT 1`, JSON.stringify(refs)).toArray().length)
              throw new SpaceError("知识或权限已更改，请重新提问",409);
          };
          if(seg[2]==="verify"){validate(b.sources??[]);return json({ok:true})}
          const history=b.historySources??[];
          validate(history);
          if(history.length && !b.analytics && b.readId===undefined && recallsConversation(b.text)){
            this.audit(actor,"space.knowledge",seg[1],"history");
            return spaceJSON({question:b.text,mode:"history",sources:[],methods:["对话记录"],partial:false});
          }
          const search=b.previousQuestion ? b.text+"\n"+b.previousQuestion : b.text;
          const denied=blocked();
          if((b.analytics||b.readId!==undefined) && b.scope!=="current")return fail("问题或空间无效",400);
          if(b.readId!==undefined){
            const page=readPassage(this.sql,rooms,denied,b.readId,b.offset);
            const sources=page?[page]:[];
            validate([...history,...sources]);
            this.audit(actor,"space.knowledge",seg[1],page?.id??"");
            return spaceJSON({sources,methods:["原文"],partial:!!page && page.part+6000<page.length});
          }
          if(b.analytics){
            const a=b.analytics;
            if(!this.env.ANALYTICS || viewer || isDemoVisitor(this.env,actor))return fail("分析表未启用",403);
            if((a.org!==undefined && a.org!==this.id)||(a.space!==undefined && a.space!==seg[1]))return fail("没有操作权限",403);
            const refs=new Map<string,EvidencePassage>();
            const resolve=(id:string)=>{
              if(denied.includes(id))throw new SpaceError("没有操作权限",403);
              const table=localSnapshot(id);
              const info=this.sql.exec<{rev:number;room:string}>(
                "SELECT i.rev,s.name room FROM space_items i JOIN spaces s ON i.space=s.id WHERE i.id=? AND i.space=?",id,seg[1]).one();
              refs.set(id,{...info,id,space:seg[1],title:table.title,part:0,text:"",
                snapshot:{revision:table.revision,admin:table.admin}});
              return table;
            };
            let data;
            if(a.list===true){
              const rows=this.sql.exec<{id:string;title:string}>(`SELECT id,title FROM space_items
                WHERE space=? AND deleted=0 AND kind='table' AND json_extract(extra,'$.analyticalRevision') IS NOT NULL
                AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY title,id LIMIT 51`,seg[1],JSON.stringify(denied)).toArray();
              const tables=rows.slice(0,50).map(row=>{
                resolve(row.id);
                return {...row,space:seg[1],org:this.id};
              });
              data={tables,truncated:rows.length>50};
            }else{
              const q=a.query as Form;
              if(typeof a.tableId!=="string"||!q||typeof q!=="object"||Array.isArray(q)||Number(q.limit??20)>20)
                return fail("查询超出限制",400);
              data=await analyze(this.env,this.id,resolve,a.tableId,"analytics",{...q,limit:q.limit??20},req.signal);
              if(JSON.stringify(data).length>16000)return fail("查询超出限制",400);
            }
            const sources=[...refs.values()];
            validate([...history,...sources]);
            this.audit(actor,"space.knowledge",seg[1],[...refs.keys()].join(","));
            return spaceJSON({sources,data,listing:a.list===true,methods:["分析表"],partial:false});
          }
          const catalog=songCiCatalog(this.sql,this.kv("knowledge.space"),rooms,denied,b.text);
          if(catalog){
            validate([...history,...catalog.sources]);
            this.audit(actor,"space.knowledge",seg[1],catalog.sources.map(d=>d.id).join(","));
            return spaceJSON({question:b.text,mode:"catalog",...catalog});
          }
          const {docs,partial,complete}=this.ctx.storage.transactionSync(()=>candidates(this.sql,rooms,search,denied));
          const config=this.asUserConfig(this.config());
          if (b.personalRerank && this.policies().teamPersonalApi === "on")
            config.services=config.services.filter(s=>s.kind!=="rerankAPI");
          const provider=this.shardProvider(config,actor,rooms,denied,()=>({rooms:allowed(),
            denied:blocked()}));
          const result=await rankPassages(this.sql,docs,search,config,k=>this.readSecret(k),
            checked=>validate([...history,...checked]),rooms,denied,
            complete,AbortSignal.any([req.signal,AbortSignal.timeout(18000)]),Number(this.env.ORG_VECTOR_LIMIT),provider);
          this.audit(actor,"space.knowledge",seg[1],result.sources.map(d=>d.id).join(","));
          return spaceJSON({question:b.text,...result,partial:partial||result.partial});
        }
        const args = m === "GET" && (seg.length === 2 || seg[2]==="index") && url.searchParams.has("page")
          ? {page:true, since:url.searchParams.get("since"), start:url.searchParams.get("start"),
             overview:this.id===KNOWLEDGE_ID && url.searchParams.get("overview")==="1",
             batch:url.searchParams.get("batch")==="1" && (this.id===KNOWLEDGE_ID || this.kv("knowledge.space")===seg[1])}
          : m === "GET" && seg.length === 2 && url.searchParams.get("sizes") === "1"
          ? { sizes: true }
          : m === "GET" && seg[2] === "detail" && url.searchParams.has("commentsBefore")
          ? {commentsBefore:Number(url.searchParams.get("commentsBefore"))}
          : m === "GET" && seg[2] === "version" && url.searchParams.get("previous") === "1"
          ? { previous: true }
          : body<Form>();
        if (seg[2] === "dictation" && args.configRev !== Number(this.kv("configRev") ?? 0))
          return fail("组织配置已更新，请刷新后重试",409);
        // Repeated authorization checks for one query are one audited read per source.
        const auditedReads=new Set<string>();
        const resolveSnapshot=(id:string)=>{
          const current=this.member(actor);
          if(!current || viewer || isDemoVisitor(this.env,actor))throw new SpaceError("没有操作权限",403);
          return this.spaces.run(actor,"POST",["spaces",seg[1],"analytics",id],{},
            req.headers.get("x-space-ai")==="1",false,isAdmin(current.role),undefined,false,undefined,auditedReads) as Snapshot;
        };
        if(seg[2]==="pdf" && m==="POST" && seg.length===4) {
          if(viewer)throw new SpaceError("没有操作权限",403);
          const refs=new Map<string,string>();
          const read=(op:string,id:string)=>{
            const member=this.member(actor);
            if(!member)throw new SpaceError("空间不存在或无权访问",404);
            return this.spaces.run(actor,"GET",["spaces",seg[1],op,id],{},false,false,isAdmin(member.role));
          };
          const detail=(id:string)=>{const entry=read("detail",id) as Entry;refs.set(id,JSON.stringify([entry.rev,entry.tableVersion]));return entry};
          const entry=detail(seg[3]);
          if(entry.kind==="file"||entry.kind==="table")throw new SpaceError("这不是一篇笔记",400);
          if(args.rev!==entry.rev)throw new SpaceError("内容已更改，请刷新",409);
          if(!this.env.SANDBOX)return fail("服务器未配置 PDF 导出",503);
          let items=[entry];
          try {items=(this.spaces.run(actor,"GET",["spaces",seg[1]],{},false,false,admin) as SpaceData).items.filter(i=>!i.deleted) as Entry[]} catch(e){if(!(e instanceof SpaceError))throw e}
          const paths=new Map(items.map(i=>[documentName(i.title,i.kind),i]));
          const timeZone=typeof args.timeZone==="string"?args.timeZone:"UTC";
          try {new Intl.DateTimeFormat("en",{timeZone})} catch {throw new SpaceError("日期无效",400)}
          const today=new Intl.DateTimeFormat("en-CA",{timeZone,year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
          const published=this.publishedBrand();
          const {brand}=selectBrand({defaultBrand:req.headers.get("x-brand-default") ?? "auto"},this.id,published);
          const result=await buildPrintJob({brand,readLogo:ref=>this.brandFiles().read(ref),content:entry.text,path:documentName(entry.title,entry.kind),updated:entry.modified,today,paths:[...paths.keys()],
            read:async path=>{const i=paths.get(path);return i?detail(i.id).text:null},
            readBlob:async path=>{
              const i=paths.get(path);if(!i||i.kind!=="file")return null;detail(i.id);
              const source=read("file",i.id);
              const file=source instanceof ObjectFile?await this.spaceFiles.read(source,()=>read("file",i.id)):source as {bytes:string};
              return Uint8Array.from(atob(file.bytes),c=>c.charCodeAt(0));
            },
            view:async spec=>{
              const i=items.find(i=>i.kind==="table"&&(i.id===spec.source.tableId||i.title.toLowerCase()===spec.source.tableId.toLowerCase()));
              if(!i)throw new SpaceError("找不到文档或无权访问",404);
              detail(i.id);
              const member=this.member(actor);if(!member)throw new SpaceError("没有操作权限",403);
              if(i.analyticalRevision)return await analyze(this.env,this.id,resolveSnapshot,i.id,"renderView",{spec},req.signal) as import("../views/protocol").ViewResultV1;
              return this.spaces.run(actor,"POST",["spaces",seg[1],"renderView",i.id],{spec,page:{offset:0}},false,false,isAdmin(member.role)) as import("../views/protocol").ViewResultV1;
            }});
          const pdf=await renderPDF({sandbox:()=>defaultSandboxGetter(this.env,`org-pdf:${this.id}:${actor}`),newId:()=>crypto.randomUUID(),recordSandbox:()=>{}},result.job,result.files,timeZone);
          for(const [id,rev] of refs){const current=read("detail",id) as Entry;if(JSON.stringify([current.rev,current.tableVersion])!==rev)throw new SpaceError("内容已更改，请刷新",409)}
          if(!pdf)return fail("PDF 生成失败",503);
          this.audit(actor,"space.export.pdf",entry.id);
          return spaceJSON({name:pdfFileName(result.job.title,result.job.path),bytes:bytesToBase64(pdf)});
        }
        if(m==="POST" && ((seg.length===3 && seg[2]==="create" && args.kind==="table" && args.revision!==undefined)
          || (seg.length===4 && seg[2]==="publishSnapshot"))){
          const verify=()=>{
            const current=this.member(actor);
            if(!current || viewer || !isAdmin(current.role) || isDemoVisitor(this.env,actor) || req.headers.get("x-space-ai")==="1")
              throw new SpaceError("需要组织管理员权限",403);
            this.spaces.run(actor,"POST",["spaces",seg[1],"stage"],{},false,false,true);
          };
          verify();
          const snapshot=await describe(this.env,this.id,seg[1],args.revision);
          return spaceJSON(this.ctx.storage.transactionSync(()=>{
            verify();
            return this.spaces.run(actor,m,seg,args,false,false,true,undefined,false,snapshot);
          }));
        }
        const run = (file?: ObjectFile) => this.spaces.run(actor, m, seg, args,
          req.headers.get("x-space-ai") === "1", req.headers.get("x-space-copy") === "1", admin && !viewer && !readOnlyKnowledge, file, viewer, undefined, auditedReads, readOnlyKnowledge);
        const afterIO = (file?: ObjectFile) => {
          if (!isDemoReadHeader && !this.member(actor)) throw new SpaceError("空间不存在或无权访问", 404);
          return run(file);
        };
        const readOnly=m==="GET" || (seg.length===4 && ["page","summary","activity","dictation"].includes(seg[2]) && seg[1]!=="directory");
        let imRosterQueued = false;
        const result = readOnly ? run() : this.ctx.storage.transactionSync(() => {
          const beforeVer = this.authoritativeRosterVersion();
          const out = run();
          const afterVer = this.authoritativeRosterVersion();
          if (afterVer !== beforeVer) {
            this.enqueueImHubOp("/internal/roster-sync", { rosterVersion: afterVer });
            imRosterQueued = true;
          }
          return out;
        });
        if(result instanceof Snapshot)
          return spaceJSON(await analyze(this.env,this.id,resolveSnapshot,result.tableId,seg[2],args,req.signal));
        if (imRosterQueued) await this.flushImHubOutbox();
        if (!readOnly && this.id && hasPendingTextSearch(this.sql, "space_items")) {
          this.ctx.waitUntil(this.scheduleMaintenance());
        }
        if (seg[2]==="dictation" && req.headers.get("x-space-ai")==="1" && m==="POST") {
          const current=words();
          if(args.wordRev!==undefined && current.rev!==args.wordRev)return fail("组织配置已更新，请刷新后重试",409);
          return spaceJSON(current);
        }
        if (m === "GET" && seg.length===4 && seg[2] === "detail" && result && typeof result==="object") {
          const speech = activeService(this.asUserConfig(this.config()), "speech");
          return spaceJSON({...result, canDictate:!viewer && !readOnlyKnowledge && ((this.policies().teamPersonalApi==="on" && req.headers.has("x-personal-speech")) || speech?.kind==="openaiTranscription" || speech?.kind==="deepgram")});
        }
        const searchMode = url.searchParams.get("search");
        const unchanged = !!(result && typeof result === "object" && (result as { unchanged?: boolean }).unchanged);
        const wantSearch = args.overview === true || searchMode === "1" || (searchMode === "changed" && !unchanged);
        if (m === "GET" && seg.length === 2 && args.page === true && !(Number(args.start) > 0) && wantSearch && result && typeof result === "object" && "items" in result) {
          const rerank = !!retrievalService(this.asUserConfig(this.config()), "rerank");
          const denied = this.spaces.hidden(actor, admin && !viewer && !readOnlyKnowledge, seg[1]);
          const search = this.index
            ? this.index.spaceStatus(seg[1], denied, rerank)
            : liveSpaceSearchStats(this.sql, seg[1], denied, rerank);
          return spaceJSON({ ...result, search });
        }
        if (result instanceof FileUpload)
          return spaceJSON(await this.spaceFiles.upload(result, file =>
            this.ctx.storage.transactionSync(() => afterIO(file))));
        if (result instanceof ObjectFile)
          return spaceJSON(await this.spaceFiles.read(result, () => afterIO()));
        return seg[2]==="page" && readOnly ? this.spaces.pageResponse(result) : spaceJSON(result);
      } catch (e) {
        if (e instanceof SpaceError) return spaceJSON({error:e.message,...e.extra},e.status);
        throw e;
      }
    }

    if (path === "/") {
      if (m === "GET") return json(this.info(me));
      if (m === "PATCH") {
        needAdmin();
        const b = body<{ name?: string }>();
        const name = String(b.name ?? "").trim().slice(0, 80);
        if (!name) return fail("请填写组织名称");
        if (name !== this.name && (this.id === KNOWLEDGE_ID || reservedName(name))) return fail("此名称由部署管理员保留",403);
        if (name !== this.name) {
          this.ctx.storage.transactionSync(() => {
            this.audit(actor, "org.rename", null, `${this.name} → ${name}`);
            this.setKV("name", name);
            this.queue.add({ kind: "name", name });
            this.notifyAll();
          });
        }
        return json(this.info(me));
      }
    }

    const restrictedDirectory=!admin && this.policies().directory!=="all";
    if(path==="/contacts" && (m==="GET" || m==="POST")){
      if(isDemoReadHeader || req.headers.has("x-space-ai") || (viewer && m!=="GET")) return fail("没有操作权限",403);
      const policy=contactPolicy(this.id,this.policies());
      // SSO demo members may start allowed chats. Never read their contact codes or pairs.
      if(isDemoMem) return json({policy,contacts:[],readOnly:true});
      if(m==="POST" && !data) return fail("无效请求",400);
      return json(contacts(this.sql,actor,admin,policy,m==="POST"?body<Form>():undefined));
    }

    // 成员
    if (seg[0] === "members") {
      if (seg.length === 1 && m === "GET") {
        const groups = new Map<string, string[]>();
        for (const r of this.sql.exec<{ group_id: string; user_id: string }>("SELECT group_id, user_id FROM group_members").toArray()) {
          groups.set(r.user_id, [...(groups.get(r.user_id) ?? []), r.group_id]);
        }
        const hideEmails = viewer || (this.id === KNOWLEDGE_ID && !isAdmin(me.role));
        const removed = url.searchParams.get("removed") === "1";
        if (removed) needAdmin();
        const rows = this.sql.exec<MemberRow>("SELECT * FROM members WHERE status IN (?,?) ORDER BY joined", removed ? "removed" : "active", removed ? "removed" : "sample").toArray();
        return json(rows.filter(r=>!restrictedDirectory || r.user_id===actor).map((r): OrgMember => ({ userId: r.user_id, email: this.demoPeople?.get(r.user_id)?.email ?? (hideEmails && r.user_id !== actor ? null : r.email), name: r.name, role: r.role, joined: r.joined, ...(r.status === "sample" ? { sample: true } : {}), groups: groups.get(r.user_id) ?? [] })));
      }
      const uid = seg[1] === "me" ? actor : seg[1];
      const target = this.sql.exec<MemberRow>("SELECT * FROM members WHERE user_id = ?", uid ?? "").toArray()[0];
      if (seg.length === 2 && m === "PATCH") {
        // 改角色：只有 owner 能做（任命、撤销管理员，转让 owner）
        if (me.role !== "owner") return fail("只有组织所有者能修改角色", 403);
        const b = body<{ role?: OrgRole }>();
        if (!target || target.status !== "active") return fail("成员不存在", 404);
        if (!b.role || !ORG_ROLES.includes(b.role)) return fail("角色无效");
        if (target.role === "owner" && b.role !== "owner" && this.ownerCount() <= 1) return fail("组织至少要有一个所有者", 409);
        if (this.id === KNOWLEDGE_ID && (b.role === "owner" || target.role === "owner")) return fail("保留组织不可转让",403);
        if (b.role !== target.role) {
          this.ctx.storage.transactionSync(() => {
            if (roleRank[b.role!] < roleRank[target.role]) this.revokeInvitations(uid);
            this.sql.exec("UPDATE members SET role = ? WHERE user_id = ?", b.role!, uid);
            this.audit(actor, "member.role", uid, `${target.role} → ${b.role}`);
            this.queue.add({ kind: "member", userId: uid, role: b.role! });
            this.notify([uid]);
          });
        }
        return json({ ok: true });
      }
      if (seg.length === 2 && m === "DELETE") {
        if (!target || target.status !== "active") return fail("成员不存在", 404);
        const self = uid === actor;
        if (self) {
          if (this.isDefault || isDemoMem) return fail("不能退出部署的默认组织", 409);
        } else {
          needAdmin();
          if (roleRank[target.role] >= roleRank.admin && me.role !== "owner") return fail("只有组织所有者能移除管理员", 403);
        }
        if (target.role === "owner" && this.ownerCount() <= 1) return fail("组织至少要有一个所有者，请先把所有者转给别人", 409);
        if (this.spaces.owns(uid)) return fail("请先转移团队空间的所有权",409);
        this.ctx.storage.transactionSync(() => {
          const revokedEpoch = Number(
            this.sql.exec<{ e: number }>("SELECT COALESCE(member_epoch, 1) AS e FROM members WHERE user_id = ?", uid).toArray()[0]?.e ?? 1,
          );
          this.spaces.remove(uid);
          this.revokeInvitations(uid);
          // A voluntary Community exit allows a fresh member join. An
          // administrator removal still requires explicit restoration.
          const status = self && this.id === KNOWLEDGE_ID ? "left" : "removed";
          this.sql.exec("UPDATE members SET status = ? WHERE user_id = ?", status, uid);
          this.sql.exec("DELETE FROM group_members WHERE user_id = ?", uid);
          this.sql.exec("DELETE FROM shared_content WHERE owner=?", uid);
          this.sql.exec("UPDATE member_assistants SET enabled = 0, updated_at = ? WHERE user_id = ?", Date.now(), uid);
          const rosterVer = this.authoritativeRosterVersion();
          this.enqueueImHubOp("/internal/member-revoked", { userId: uid, rosterVersion: rosterVer, revokedEpoch });
          this.enqueueImHubOp("/internal/roster-sync", { rosterVersion: rosterVer });
          this.audit(actor, self ? "member.leave" : "member.remove", uid, target.email);
          this.queue.add({ kind: "member", userId: uid, role: null });
          this.notify([uid]);
        });
        await this.flushImHubOutbox();
        return json({ ok: true });
      }
      if (seg.length === 3 && seg[2] === "restore" && m === "POST") {
        needAdmin();
        if (!target || target.status !== "removed") return fail("成员不存在", 404);
        this.ctx.storage.transactionSync(() => {
          this.addMember({ userId: uid, email: target.email, emailVerified: false, name: target.name }, "member", "restore", actor);
          const rosterVer = this.authoritativeRosterVersion();
          this.enqueueImHubOp("/internal/roster-sync", { rosterVersion: rosterVer });
        });
        await this.flushImHubOutbox();
        return json({ ok: true });
      }
    }

    // 组织公共助手 & 成员个人对外助理（D9/D10）
    if (seg[0] === "assistants") {
      if (seg.length === 1 && m === "GET") {
        const spaces = admin && spacesEnabled(this.env)
          ? this.spaces.readableRooms(actor, true).map((s) => ({ id: s.id, name: s.name }))
          : [];
        const models = admin
          ? this.config().providers.filter((p) => !!p.model?.trim()).map((p) => ({ id: p.id, name: p.name, model: p.model }))
          : [];
        return json({
          bots: this.listOrgBots(admin),
          memberAssistants: restrictedDirectory ? [] : this.listMemberAssistants(false),
          myAssistant: this.myMemberAssistant(me),
          spaces,
          models,
        });
      }
      if (seg.length === 2 && seg[1] === "me" && m === "PUT") {
        if (isDemoReadHeader) return fail("演示组织仅供查看", 403);
        const b = body<{
          enabled?: boolean;
          displayName?: string;
          bio?: string;
          allowFreeBusy?: boolean;
          allowInboxCapture?: boolean;
        }>();
        const prev = this.myMemberAssistant(me);
        const enabled = typeof b.enabled === "boolean" ? b.enabled : prev.enabled;
        const displayName = typeof b.displayName === "string" ? b.displayName.trim().slice(0, 60) : prev.displayName;
        const bio = typeof b.bio === "string" ? b.bio.trim().slice(0, 500) : prev.bio;
        const allowFreeBusy = typeof b.allowFreeBusy === "boolean" ? b.allowFreeBusy : prev.allowFreeBusy;
        const allowInboxCapture = typeof b.allowInboxCapture === "boolean" ? b.allowInboxCapture : prev.allowInboxCapture;
        const now = Date.now();
        this.ctx.storage.transactionSync(() => {
          this.sql.exec(
            `INSERT INTO member_assistants (user_id, enabled, display_name, bio, allow_freebusy, allow_inbox_capture, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET
               enabled = excluded.enabled,
               display_name = excluded.display_name,
               bio = excluded.bio,
               allow_freebusy = excluded.allow_freebusy,
               allow_inbox_capture = excluded.allow_inbox_capture,
               updated_at = excluded.updated_at`,
            actor,
            enabled ? 1 : 0,
            displayName,
            bio,
            allowFreeBusy ? 1 : 0,
            allowInboxCapture ? 1 : 0,
            now,
          );
          if (prev.enabled && !enabled) {
            this.enqueueImHubOp("/internal/bot-revoked", {
              botActorId: userAssistantActor(actor),
              removeFromRooms: true,
            });
          }
          this.audit(
            actor,
            "assistant.self.update",
            userAssistantActor(actor),
            `enabled=${enabled ? 1 : 0} freebusy=${allowFreeBusy ? 1 : 0} inbox=${allowInboxCapture ? 1 : 0}`,
          );
        });
        if (prev.enabled && !enabled) {
          await this.flushImHubOutbox();
        }
        return json({ myAssistant: this.myMemberAssistant(me) });
      }
      if (seg[1] === "bots") {
        needAdmin();
        if (viewer) return fail("演示组织仅供查看", 403);
        const sanitizeSpaces = (raw: unknown): string[] => {
          if (!Array.isArray(raw)) return [];
          const valid = new Set(this.spaces.readableRooms(actor, true).map((s) => s.id));
          return [...new Set(raw.filter((x): x is string => typeof x === "string" && valid.has(x)))];
        };
        if (seg.length === 2 && m === "POST") {
          const b = body<{
            name?: string;
            description?: string;
            systemPrompt?: string;
            modelId?: string | null;
            spaceIds?: string[];
            enabled?: boolean;
          }>();
          const name = String(b.name ?? "").trim().slice(0, 60);
          if (!name) return fail("请填写助手名称", 400);
          const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM org_bots").one().n;
          if (count >= 50) return fail("组织公共助手数量已达上限（50 个）", 409);
          const id = randomId("b-", 12);
          const now = Date.now();
          const description = String(b.description ?? "").trim().slice(0, 240);
          const systemPrompt = String(b.systemPrompt ?? "").trim().slice(0, 4000);
          const modelId = typeof b.modelId === "string" && b.modelId.trim() ? b.modelId.trim().slice(0, 120) : null;
          const spaceIds = sanitizeSpaces(b.spaceIds);
          const enabled = b.enabled !== false;
          this.ctx.storage.transactionSync(() => {
            this.sql.exec(
              `INSERT INTO org_bots (id, name, avatar, description, system_prompt, model_id, space_ids, enabled, created_by, created_at, updated_at)
               VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
              id,
              name,
              description,
              systemPrompt,
              modelId,
              JSON.stringify(spaceIds),
              enabled ? 1 : 0,
              actor,
              now,
              now,
            );
            this.audit(actor, "bot.create", orgBotActor(id), `${name} · spaces=${spaceIds.length}`);
          });
          const created = this.sql.exec<OrgBotRow>("SELECT * FROM org_bots WHERE id = ?", id).one();
          return json({ bot: this.toOrgBotInfo(created) }, 201);
        }
        const botId = seg[2] ?? "";
        const existing = this.sql.exec<OrgBotRow>("SELECT * FROM org_bots WHERE id = ?", botId).toArray()[0];
        if (!existing) return fail("组织助手不存在", 404);
        if (seg.length === 3 && m === "PATCH") {
          const b = body<{
            name?: string;
            description?: string;
            systemPrompt?: string;
            modelId?: string | null;
            spaceIds?: string[];
            enabled?: boolean;
          }>();
          const name = typeof b.name === "string" ? b.name.trim().slice(0, 60) : existing.name;
          if (!name) return fail("请填写助手名称", 400);
          const description = typeof b.description === "string" ? b.description.trim().slice(0, 240) : existing.description;
          const systemPrompt = typeof b.systemPrompt === "string" ? b.systemPrompt.trim().slice(0, 4000) : existing.system_prompt;
          const modelId = b.modelId === undefined
            ? existing.model_id
            : (typeof b.modelId === "string" && b.modelId.trim() ? b.modelId.trim().slice(0, 120) : null);
          const spaceIds = b.spaceIds === undefined ? this.parseSpaceIds(existing.space_ids) : sanitizeSpaces(b.spaceIds);
          const enabled = typeof b.enabled === "boolean" ? b.enabled : !!existing.enabled;
          const now = Date.now();
          this.ctx.storage.transactionSync(() => {
            this.sql.exec(
              `UPDATE org_bots
               SET name = ?, description = ?, system_prompt = ?, model_id = ?, space_ids = ?, enabled = ?, updated_at = ?
               WHERE id = ?`,
              name,
              description,
              systemPrompt,
              modelId,
              JSON.stringify(spaceIds),
              enabled ? 1 : 0,
              now,
              botId,
            );
            if (existing.enabled && !enabled) {
              this.enqueueImHubOp("/internal/bot-revoked", {
                botActorId: orgBotActor(botId),
                removeFromRooms: true,
              });
            }
            this.audit(actor, "bot.update", orgBotActor(botId), `${name} · enabled=${enabled ? 1 : 0} spaces=${spaceIds.length}`);
          });
          if (existing.enabled && !enabled) {
            await this.flushImHubOutbox();
          }
          const updated = this.sql.exec<OrgBotRow>("SELECT * FROM org_bots WHERE id = ?", botId).one();
          return json({ bot: this.toOrgBotInfo(updated) });
        }
        if (seg.length === 3 && m === "DELETE") {
          this.ctx.storage.transactionSync(() => {
            this.sql.exec("DELETE FROM org_bots WHERE id = ?", botId);
            this.enqueueImHubOp("/internal/bot-revoked", {
              botActorId: orgBotActor(botId),
              removeFromRooms: true,
            });
            this.audit(actor, "bot.delete", orgBotActor(botId), existing.name);
          });
          await this.flushImHubOutbox();
          return json({ ok: true });
        }
      }
    }

    // 组
    if (seg[0] === "groups") {
      const list = (): OrgGroup[] => {
        const mem = new Map<string, string[]>();
        for (const r of this.sql.exec<{ group_id: string; user_id: string }>("SELECT group_id, user_id FROM group_members").toArray()) mem.set(r.group_id, [...(mem.get(r.group_id) ?? []), r.user_id]);
        return this.sql.exec<{ id: string; name: string; parent: string | null }>(
          "SELECT id, name, parent FROM groups LEFT JOIN team_tree ON child=id ORDER BY name"
        ).toArray().map(g => ({ id: g.id, name: g.name, ...(g.parent ? { parent: g.parent } : {}), members: mem.get(g.id) ?? [] }));
      };
      if (seg.length === 1 && m === "GET") return json(restrictedDirectory ? [] : list());
      needAdmin();
      if (seg.length === 1 && m === "POST") {
        const name = String((body<{ name?: string }>()).name ?? "").trim().slice(0, 60);
        if (!name) return fail("请填写组名");
        if (this.sql.exec("SELECT 1 FROM groups WHERE name = ?", name).toArray().length) return fail("已经有同名的组", 409);
        const id = randomId("g-", 12);
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("INSERT INTO groups (id, name, created) VALUES (?, ?, ?)", id, name, Date.now());
          this.audit(actor, "group.create", id, name);
        });
        return json(list().find((g) => g.id === id));
      }
      const g = this.sql.exec<{ id: string; name: string }>("SELECT id, name FROM groups WHERE id = ?", seg[1] ?? "").toArray()[0];
      if (!g) return fail("组不存在", 404);
      if (seg.length === 2 && m === "PATCH") {
        const name = String((body<{ name?: string }>()).name ?? "").trim().slice(0, 60);
        if (!name) return fail("请填写组名");
        if (this.sql.exec("SELECT 1 FROM groups WHERE name = ? AND id != ?", name, g.id).toArray().length) return fail("已经有同名的组", 409);
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("UPDATE groups SET name = ? WHERE id = ?", name, g.id);
          const rosterVer = this.authoritativeRosterVersion();
          this.enqueueImHubOp("/internal/roster-sync", { rosterVersion: rosterVer });
          this.audit(actor, "group.rename", g.id, `${g.name} → ${name}`);
        });
        await this.flushImHubOutbox();
        return json({ ok: true });
      }
      if (seg.length === 2 && m === "DELETE") {
        const blocked=deletionBlock(this.sql,g.id);
        if(blocked)return fail(blocked,409);
        this.ctx.storage.transactionSync(()=>{
          removeGroup(this.sql,g.id);
          const rosterVer = this.authoritativeRosterVersion();
          this.enqueueImHubOp("/internal/roster-sync", { rosterVersion: rosterVer });
          this.audit(actor,"group.delete",g.id,g.name);
        });
        await this.flushImHubOutbox();
        return json({ ok: true });
      }
      if (seg.length === 3 && seg[2] === "members" && m === "PUT") {
        const ids = (body<{ userIds?: string[] }>()).userIds;
        if (!Array.isArray(ids)) return fail("缺少 userIds");
        const roster = new Set(this.sql.exec<{user_id:string}>(
          "SELECT user_id FROM members WHERE status IN ('active','sample')").toArray().map(r=>r.user_id));
        const valid = [...new Set(ids.map(String))].filter((u) => roster.has(u));
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("DELETE FROM group_members WHERE group_id = ?", g.id);
          for (const u of valid) this.sql.exec("INSERT INTO group_members (group_id, user_id) VALUES (?, ?)", g.id, u);
          const rosterVer = this.authoritativeRosterVersion();
          this.enqueueImHubOp("/internal/roster-sync", { rosterVersion: rosterVer });
          this.audit(actor, "group.members", g.id, `${g.name}：${valid.length}`);
        });
        await this.flushImHubOutbox();
        return json({ ok: true });
      }
    }

    // 邀请（按邮箱）
    if (seg[0] === "invites") {
      const canInvite = canInviteAs(me.role, "member", this.policies().invite);
      if (seg.length === 1 && m === "GET") {
        if (!canInvite) return fail("需要组织管理员权限", 403);
        this.sql.exec("DELETE FROM invites WHERE expires <= ?", Date.now());
        return json(this.sql.exec<{ id: string; email: string; role: OrgRole; invited_by: string; created: number; expires: number }>("SELECT * FROM invites WHERE ? OR invited_by = ? ORDER BY created DESC", admin ? 1 : 0, actor).toArray()
          .map((r): OrgInvite => ({ id: r.id, email: r.email, role: r.role, invitedBy: r.invited_by, created: r.created, expires: r.expires })));
      }
      if (seg.length === 1 && m === "POST") {
        if (!canInvite) return fail("需要组织管理员权限", 403);
        const b = body<{ emails?: string[]; role?: OrgRole }>();
        const role = b.role ?? "member";
        if (!canInviteAs(me.role, role, this.policies().invite)) return fail("无权邀请该角色", 403);
        if (!Array.isArray(b.emails) || b.emails.some(e => typeof e !== "string")) return fail("请填写邮箱");
        const emails = [...new Set(b.emails.map(normEmail).filter(Boolean))];
        if (!emails.length) return fail("请填写邮箱");
        const bad = emails.filter((e) => e.length > 254 || !EMAIL.test(e));
        if (bad.length) return fail(`邮箱格式不对：${bad.join("、")}`);
        if (emails.length > 200) return fail("一次最多邀请 200 个邮箱");
        const memberEmails = new Set(this.activeMembers().map((x) => x.email).filter(Boolean));
        const out: string[] = [];
        this.ctx.storage.transactionSync(() => {
          for (const email of emails) {
            if (memberEmails.has(email)) continue;
            const prior = this.sql.exec<{ role: OrgRole; invited_by: string }>(
              "SELECT role, invited_by FROM invites WHERE email = ? AND expires > ?", email, Date.now()).toArray()[0];
            if (prior && ((!admin && prior.invited_by !== actor) || !canInviteAs(me.role, prior.role, this.policies().invite))) {
              throw new HttpError("无权替换该邀请", 403);
            }
            const id = randomId("i-", 16);
            const expires = Date.now() + INVITE_TTL;
            this.sql.exec("DELETE FROM invites WHERE email = ?", email);
            this.sql.exec("INSERT INTO invites (id, email, role, invited_by, created, expires) VALUES (?, ?, ?, ?, ?, ?)", id, email, role, actor, Date.now(), expires);
            this.queue.add({ kind: "invite", email, inviteId: id, role, expires });
            this.audit(actor, "invite.create", email, role);
            out.push(email);
          }
        });
        return json({ invited: out, skipped: emails.filter(e => memberEmails.has(e)) });
      }
      if (seg.length === 2 && m === "DELETE") {
        const inv = this.sql.exec<{ id: string; email: string; role: OrgRole; invited_by: string }>("SELECT * FROM invites WHERE id = ?", seg[1]).toArray()[0];
        if (!inv) return fail("邀请不存在", 404);
        if ((!admin && inv.invited_by !== actor) || !canInviteAs(me.role, inv.role, this.policies().invite)) return fail("需要组织管理员权限", 403);
        this.ctx.storage.transactionSync(() => {
          this.deleteInvite(inv.id, inv.email);
          this.audit(actor, "invite.revoke", inv.email);
        });
        return json({ ok: true });
      }
    }

    // 邀请链接（只有管理员能建）
    if (seg[0] === "invite-links") {
      needAdmin();
      if (seg.length === 1 && m === "GET") {
        return json(this.sql.exec<{ id: string; role: OrgRole; created_by: string; created: number; expires: number; max_uses: number; uses: number }>("SELECT * FROM invite_links ORDER BY created DESC").toArray()
          .map((r): OrgInviteLink => ({ id: r.id, role: r.role, createdBy: r.created_by, created: r.created, expires: r.expires, maxUses: r.max_uses, uses: r.uses })));
      }
      if (seg.length === 1 && m === "POST") {
        const b = body<{ role?: OrgRole; days?: number; maxUses?: number }>();
        const role = b.role ?? "member";
        if (!canInviteAs(me.role, role, this.policies().invite, true)) return fail("无权邀请该角色", 403);
        const days = Math.min(90, Math.max(1, Number(b.days) || 7));
        const maxUses = Math.min(1000, Math.max(0, Math.floor(Number(b.maxUses) || 0)));
        const token = randomToken(24);
        const id = randomId("l-", 12);
        const hash = await sha256(token);
        const current = this.member(actor);
        if (!current || !canInviteAs(current.role, role, this.policies().invite, true)) return fail("无权邀请该角色", 403);
        this.sql.exec("INSERT INTO invite_links (id, token_hash, role, created_by, created, expires, max_uses) VALUES (?, ?, ?, ?, ?, ?, ?)",
          id, hash, role, actor, Date.now(), Date.now() + days * 86400_000, maxUses);
        this.audit(actor, "link.create", id, `${role} · ${days}d${maxUses ? ` · ${maxUses}` : ""}`);
        // 链接只在建立时返回一次（服务器只存哈希）
        return json({ id, code: `${this.id}.${token}` });
      }
      if (seg.length === 2 && m === "DELETE") {
        const link = this.sql.exec<{ role: OrgRole }>("SELECT role FROM invite_links WHERE id = ?", seg[1]).toArray()[0];
        if (!link) return fail("邀请不存在", 404);
        if (!canInviteAs(me.role, link.role, this.policies().invite, true)) return fail("无权邀请该角色", 403);
        this.sql.exec("DELETE FROM invite_links WHERE id = ?", seg[1]);
        this.audit(actor, "link.revoke", seg[1]);
        return json({ ok: true });
      }
    }

    // 组织配置：模型服务商、外部服务、工具、MCP（和个人配置一样的编辑方式；密钥只写不读）
    if (seg[0] === "config") {
      const managedPersonal = this.managesPersonal;
      const state = () => ({
        managedPersonal,
        community: this.community && {
          modes:this.modes(), names:this.community.names, blocked:this.community.blocked,
          custom:customServiceNames(orgRuntimeConfig(this.env,this.storedConfig())),
        },
        internalAI: internalBases(this.env),
        localCatalog: localCatalog(this.env),
        blocked: (["providers","services"] as const).flatMap(coll =>
          this.storedConfig()[coll].filter(x => !orgAllows(this.env,coll,x,managedPersonal)).map(x => coll+"."+x.id)),
        config: publicConfig(this.asUserConfig(this.storedConfig())),
        rev: Number(this.kv("configRev") ?? 0),
        secretKeys: this.sql.exec<{ key: string }>("SELECT key FROM secrets ORDER BY key").toArray().map((r) => r.key),
      });
      if (seg.length === 1 && m === "GET") { needAdmin(); return json(state()); }
      if (seg.length === 2 && seg[1] === "models" && m === "POST") {
        needAdmin();
        const { id, baseURL, baseRev } = body<{ id: string; baseURL: string; baseRev: number }>();
        // The catalog editor operates only on administrator-owned providers.
        const p = orgRuntimeConfig(this.env,this.storedConfig(),managedPersonal).providers.find(item => item.id === id);
        if (!p || p.baseURL !== baseURL || baseRev !== Number(this.kv("configRev") ?? 0))
          return fail("组织配置已更新，请刷新后重试", 409);
        const key = await this.readSecret("provider." + p.id);
        const check = () => {
          if (!isAdmin(this.member(actor)?.role)) return fail("需要组织管理员权限", 403);
          if (baseRev !== Number(this.kv("configRev") ?? 0)) return fail("组织配置已更新，请刷新后重试", 409);
        };
        const response = check() ?? await modelCatalog(p, key);
        return check() ?? response;
      }
      if (seg.length === 2 && seg[1] === "rtc-test" && m === "POST") {
        needAdmin();
        const b = body<{ serviceId?: string; url?: string; apiKey?: string; apiSecret?: string }>();
        // 带着地址和密钥来的是保存前先试（不落库）；否则测试已保存的
        const cfg = b.url !== undefined || b.apiSecret !== undefined
          ? resolveDeploymentRtcConfig({ DEFAULT_RTC_URL: String(b.url ?? ""), DEFAULT_RTC_API_KEY: String(b.apiKey ?? ""), DEFAULT_RTC_API_SECRET: String(b.apiSecret ?? "") })
          : await this.resolveRtcConfig(typeof b.serviceId === "string" ? b.serviceId : undefined);
        if (!cfg) return fail("通话服务的地址、API Key 或 API Secret 不完整", 400);
        const result = await createRtcAdapter(cfg).testConnection();
        if (!isAdmin(this.member(actor)?.role)) return fail("需要组织管理员权限", 403);
        if (!result.ok) return fail(result.error ?? "连接失败", 400);
        return json({ ...result, source: b.url === undefined ? cfg.source : "org", url: cfg.url });
      }
      if (seg.length === 2 && seg[1] === "ops" && m === "POST") {
        needAdmin();
        const b = body<{ ops?: ConfigOp[]; secrets?: Record<string, string>; baseRev?: number; modes?:unknown }>();
        const rev = Number(this.kv("configRev") ?? 0);
        const setup = req.headers.get("x-org-setup") === "1" ? body<any>().setup : null;
        if(setup && (me.role!=="owner" || this.env.ORG_SINGLE !== "on" || rev!==0)) return fail("仅允许所有者首次初始化",403);
        if(setup && (!Array.isArray(setup.groups) || setup.groups.length>50 || !Array.isArray(setup.docs) || setup.docs.length>100 ||
          setup.groups.some((s:any)=>typeof s!=="string" || !s.trim() || s.length>80) ||
          setup.docs.some((d:any)=>!d || !["meeting","memory","note"].includes(d.kind) || typeof d.title!=="string" || !d.title.trim() || d.title.length>240 || typeof d.text!=="string" || d.text.length>60000)))
          return fail("请检查部门名称和选中的资料");
        if (b.baseRev !== rev) return fail("组织配置已更新，请刷新后重试", 409);
        if (b.ops != null && (!Array.isArray(b.ops) || b.ops.some(o => o?.op === "settings"))) return fail("未知的操作");
        if (b.secrets != null && (typeof b.secrets !== "object" || Array.isArray(b.secrets))) return fail("组织密钥无效");
        const current = b.modes !== undefined && this.community ? this.modes() : undefined;
        const modes = current && updateModes(current, b.modes);
        if (b.modes!==undefined && !modes) return fail("无效请求",400);
        const ops = b.ops ?? [];
        const modeChanges = current && modes ? communityRoles
          .filter(role => current[role] !== modes[role])
          .map(role => `${role}: ${current[role]} → ${modes[role]}`) : [];
        if (modes && !modeChanges.length && !ops.length && !Object.keys(b.secrets ?? {}).length && !setup)
          return json(state());
        const before = this.storedConfig();
        for (const op of ops) {
          if (this.community && op?.op==="put" && op.item && (inheritedID(String(op.item.id)) || op.item.serverDefault)) return fail("无效请求",400);
          if (op?.op === "put" && op.item && !orgAllows(this.env, op.coll, op.item,managedPersonal))
            return fail("组织库不允许使用此服务，请检查部署限制和服务类型", 403);
        }
        const r = applyOps(this.asUserConfig(before), ops);
        if (r.errors.length) return fail(r.errors.join("；"));
        const next: OrgConfig = {
          providers: r.config.providers.map(strip), services: r.config.services.map(strip),
          customTools: r.config.customTools.map(strip), mcpServers: r.config.mcpServers.map(strip),
          selectedProviderID: r.config.selectedProviderID ?? null, activeServiceIDs: r.config.activeServiceIDs,
        };
        const runtime = orgRuntimeConfig(this.env, next, managedPersonal);
        if (ops.some(op => (op.op === "select" && op.providerID && !runtime.providers.some(p => p.id === op.providerID))
          || (op.op === "active" && op.serviceID && !runtime.services.some(s => s.id === op.serviceID))))
          return fail("组织库不允许使用此服务，请检查部署限制和服务类型", 403);
        const validKeys = new Set(collections.flatMap(c => runtime[c].map(item => secretPrefix[c] + "." + item.id)));
        const changes = Object.entries(b.secrets ?? {});
        if (changes.some(([key, value]) => !SECRET_KEY.test(key) || typeof value !== "string" || (value && !validKeys.has(key)))) return fail("组织密钥无效");
        const hasRtcSecret = changes.some(([key, value]) =>
          !!value && key.startsWith("service.") && next.services.some((s) => s.id === key.slice(8) && s.kind === "livekit"),
        );
        const secretBox = changes.length ? await this.box(hasRtcSecret) : undefined;
        const sealed = secretBox ? await Promise.all(changes.map(async ([key, value]) =>
          [key, value ? await secretBox.seal(value) : null] as const)) : [];
        return this.ctx.storage.transactionSync(() => {
          if (!isAdmin(this.member(actor)?.role)) return fail("需要组织管理员权限", 403);
          if (Number(this.kv("configRev") ?? 0) !== rev) return fail("组织配置已更新，请刷新后重试", 409);
          if(setup) {
            if(this.member(actor)?.role!=="owner") return fail("需要所有者权限",403);
            const common=this.sql.exec<{space:string}>("SELECT space FROM space_categories WHERE category='common'").one().space;
            for(const name of new Set<string>(setup.groups)){
              const group = randomId("g-",12);
              this.sql.exec("INSERT INTO groups VALUES(?,?,?)",group,name,Date.now());
              this.spaces.run(actor,"POST",["spaces"],{name:name+"工作区",group},false,false,true);
            }
            if(typeof setup.about==="string") this.setKV("about",setup.about.trim().slice(0,500));
            for(const doc of setup.docs) this.spaces.run(actor,"POST",["spaces",common,"create"],{kind:doc.kind,title:doc.title,text:doc.text});
            this.audit(actor,"org.initialize",common);
          }
          if (modes && modeChanges.length) {
            this.setKV("community.modes", JSON.stringify(modes));
            this.audit(actor, "policy.change", null, modeChanges.join("；"));
          }
          if (ops.length) this.setKV("config", JSON.stringify(next));
          for (const k of r.deletedSecrets) this.sql.exec("DELETE FROM secrets WHERE key = ?", k);
          for (const [k, value] of sealed) {
            if (value) this.sql.exec("INSERT OR REPLACE INTO secrets(key, value) VALUES (?, ?)", k, value);
            else this.sql.exec("DELETE FROM secrets WHERE key = ?", k);
          }
          this.decrypting.clear();
          this.setKV("configRev", String(rev + 1));
          this.index?.configure();
          if (ops.length || changes.length)
            this.audit(actor, "config.change", null, describeConfigChange(before, next, changes.map(([k]) => k)));
          this.notifyAll();
          return json(state());
        });
      }
    }

    if (path === "/policies" && m === "PUT") {
      needAdmin();
      const b = body<Partial<OrgPolicies>>();
      const cur = this.policies();
      if (this.community && (b.teamPersonalApi==="on" || b.teamApiPriority==="personal")) return fail("无效请求",400);
      if ((b.teamPersonalApi !== undefined && !["on","off"].includes(b.teamPersonalApi)) ||
          (b.teamApiPriority !== undefined && !["personal","organization"].includes(b.teamApiPriority)))
        return fail("无效请求",400);
      if ((b.directory!==undefined && !["all","lookup","private"].includes(b.directory)) ||
          [b.directMessages,b.calls].some(v=>v!==undefined && !["allow","consent","off"].includes(v)))
        return fail("无效请求",400);
      const next: OrgPolicies = {
        directory:b.directory??cur.directory,
        directMessages:b.directMessages??cur.directMessages,
        calls:b.calls??cur.calls,
        teamPersonalApi: b.teamPersonalApi ?? cur.teamPersonalApi,
        teamApiPriority: b.teamApiPriority ?? cur.teamApiPriority,
        membersOwnProviders: b.membersOwnProviders === "off" || b.membersOwnProviders === "on" ? b.membersOwnProviders : cur.membersOwnProviders,
        publicLinks: b.publicLinks === "on" || b.publicLinks === "off" ? b.publicLinks : cur.publicLinks,
        invite: b.invite === "admins" || b.invite === "members" ? b.invite : cur.invite,
      };
      this.ctx.storage.transactionSync(() => {
        this.setKV("policies", JSON.stringify(next));
        for (const kind of ["directMessages","calls"] as const)
          if (next[kind]!==cur[kind]) this.sql.exec("DELETE FROM contact_pairs WHERE kind=?",kind);
        if (next.directory!==cur.directory)
          this.sql.exec("UPDATE space_list_rev SET rev=rev+1");
        if (next.teamPersonalApi !== cur.teamPersonalApi || next.teamApiPriority !== cur.teamApiPriority ||
            (this.managesPersonal && next.membersOwnProviders !== cur.membersOwnProviders))
          this.setKV("configRev", String(Number(this.kv("configRev") ?? 0) + 1));
        const changes = (Object.keys(next) as (keyof OrgPolicies)[]).filter((k) => next[k] !== cur[k]).map((k) => `${k}: ${cur[k]} → ${next[k]}`);
        if (changes.length) {
          this.audit(actor, "policy.change", null, changes.join("；"));
          this.notifyAll();
        }
      });
      return json(this.info(me));
    }

    if (seg[0] === "shares") {
      needAdmin();
      if (seg.length === 1 && m === "GET") return json(this.sql.exec("SELECT * FROM shared_content ORDER BY created DESC").toArray());
      if (seg.length === 2 && m === "DELETE") {
        if (this.sql.exec("DELETE FROM shared_content WHERE id=?", seg[1]).rowsWritten) this.audit(actor, "share.revoke", seg[1]);
        return json({ ok: true });
      }
    }
    if (path === "/audit" && m === "GET") {
      needAdmin();
      const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      return json(this.auditRows(before, limit));
    }
    if (path === "/audit.csv" && m === "GET") {
      needAdmin();
      this.audit(actor, "audit.export");
      // 固定上界，导出时新写的记录不混入本次结果。
      let before = this.sql.exec<{ seq: number }>("SELECT MAX(seq) AS seq FROM audit").one().seq;
      const since = Date.now() - AUDIT_KEEP;
      const encoder = new TextEncoder();
      const q = (raw: string | null) => {
        const v = raw ?? "";
        const safe = !/^\s*-?\d+(?:\.\d+)?\s*$/.test(v) && /^[ \t\r\n]*[=+\-@\t\r]/.test(v) ? "'" + v : v;
        return `"${safe.replace(/"/g, '""')}"`;
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(encoder.encode("\uFEFFtime,actor,actor_name,action,target,target_name,detail\r\n")); },
        pull: controller => {
          const rows = this.auditRows(before, 200, since);
          if (rows.length) {
            before = rows[rows.length - 1].seq;
            controller.enqueue(encoder.encode(rows.map(r => [
              new Date(r.at).toISOString(), q(r.actor), q(r.actorName), r.action, q(r.target), q(r.targetName), q(r.detail),
            ].join(",") + "\r\n").join("")));
          }
          if (rows.length < 200) controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="audit-${this.id}.csv"` } });
    }

    if (path === "/usage" && m === "GET") {
      needAdmin();
      return json(this.usage(Math.min(366, Math.max(1, Number(url.searchParams.get("days")) || 30)),viewer));
    }

    return fail("接口不存在", 404);
  }

  private asUserConfig(c: OrgConfig): UserConfig {
    return { ...emptyConfig(), providers: c.providers, services: c.services, customTools: c.customTools, mcpServers: c.mcpServers, selectedProviderID: c.selectedProviderID ?? null, activeServiceIDs: { ...c.activeServiceIDs } };
  }

  private auditRows(before: number, limit: number, since = Date.now() - AUDIT_KEEP): AuditEntry[] {
    const rows = this.sql.exec<{ [K in keyof AuditEntry]: AuditEntry[K] }>(
      // 对象名在读的时候查：成员用名字或邮箱；空间用空间名；空间里的内容只给所在空间名，
      // 不给标题（有的内容对管理员也隐藏），审计日志本身仍然只记编号。
      `SELECT a.*, COALESCE(m.name, m.email) AS actorName,
         COALESCE(t.name, t.email, sp.name, ip.name) AS targetName
       FROM audit a LEFT JOIN members m ON m.user_id = a.actor LEFT JOIN members t ON t.user_id = a.target
         LEFT JOIN spaces sp ON sp.id = a.target
         LEFT JOIN space_items it ON it.id = a.target LEFT JOIN spaces ip ON ip.id = it.space
       WHERE a.seq < ? AND a.at >= ? ORDER BY a.seq DESC LIMIT ?`, before, since, limit,
    ).toArray();
    // P0-04 / D8：列表与 CSV 导出均对私密群（ch-*）与私聊（dm-*）ID 脱敏，防止组织管理员通过审计日志枚举未加入的私密会话
    return rows.map((r) => {
      if (!r.action.startsWith("im.")) return r;
      let target = r.target;
      let detail = r.detail;
      if (target && /^dm-[a-zA-Z0-9_-]+$/.test(target)) target = "dm";
      else if (target && /^ch-[a-zA-Z0-9_-]+$/.test(target)) target = "private-group";
      if (detail) {
        detail = detail
          .replace(/\bdm-[a-zA-Z0-9_-]+\b/g, "dm")
          .replace(/\bch-[a-zA-Z0-9_-]+\b/g, "private-group");
      }
      return target === r.target && detail === r.detail ? r : { ...r, target, detail };
    });
  }

  private usage(days: number,viewer=false): UsageReport {
    const since = new Date(Date.now() - (days - 1) * 86400_000).toISOString().slice(0, 10);
    const people = new Map(this.sql.exec<{ user_id: string; name: string | null; email: string | null }>("SELECT user_id, name, email FROM members").toArray().map((r) => [r.user_id, r]));
    const byUser = this.sql.exec<{ user_id: string; runs: number; i: number; o: number }>(
      "SELECT user_id, SUM(runs) AS runs, SUM(tokens_in) AS i, SUM(tokens_out) AS o FROM usage_daily WHERE day >= ? GROUP BY user_id ORDER BY i + o DESC", since,
    ).toArray().map((r) => ({ userId: r.user_id, name: people.get(r.user_id)?.name ?? null, email: viewer?null:people.get(r.user_id)?.email ?? null, runs: r.runs, inputTokens: r.i, outputTokens: r.o }));
    const byDay = this.sql.exec<{ day: string; runs: number; i: number; o: number }>(
      "SELECT day, SUM(runs) AS runs, SUM(tokens_in) AS i, SUM(tokens_out) AS o FROM usage_daily WHERE day >= ? GROUP BY day ORDER BY day", since,
    ).toArray().map((r) => ({ day: r.day, runs: r.runs, inputTokens: r.i, outputTokens: r.o }));
    const total = byUser.reduce((a, r) => ({ runs: a.runs + r.runs, inputTokens: a.inputTokens + r.inputTokens, outputTokens: a.outputTokens + r.outputTokens }), { runs: 0, inputTokens: 0, outputTokens: 0 });
    return { days, total, byUser, byDay };
  }
}

/// 组织配置里不存 managedBy（那是叠加到成员配置时加的）
function strip<T extends { managedBy?: unknown }>(x: T): T {
  const { managedBy: _m, ...rest } = x;
  return rest as T;
}

/// 审计日志里配置变化的说明：哪些条目加了、删了、改了，哪些 Key 改了（不记内容）
function describeConfigChange(a: OrgConfig, b: OrgConfig, keys: string[]): string {
  const out: string[] = [];
  for (const coll of collections) {
    const before = new Map((a[coll] as { id: string; name: string }[]).map((x) => [x.id, x]));
    const after = new Map((b[coll] as { id: string; name: string }[]).map((x) => [x.id, x]));
    for (const [id, x] of after) {
      if (!before.has(id)) out.push(`+${coll}:${x.name}`);
      else if (JSON.stringify(before.get(id)) !== JSON.stringify(x)) out.push(`~${coll}:${x.name}`);
    }
    for (const [id, x] of before) if (!after.has(id)) out.push(`-${coll}:${x.name}`);
  }
  if ((a.selectedProviderID ?? null) !== (b.selectedProviderID ?? null)) out.push("default provider");
  if (JSON.stringify(a.activeServiceIDs) !== JSON.stringify(b.activeServiceIDs)) out.push("default services");
  const names = new Map<string, string>(collections.flatMap((c) => (b[c] as { id: string; name: string }[]).map((x) => [`${secretPrefix[c]}.${x.id}`, x.name] as [string, string])));
  for (const k of keys) out.push(`key:${names.get(k) ?? k}`);
  return out.join("；") || "—";
}
