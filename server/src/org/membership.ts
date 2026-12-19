import { isDemoVisitor } from "./demoRead";
import { managedServices } from "./deployment";
import type { Env } from "../types";
import type { Store } from "../store";
import type { OrgOverlayEntry, OrgSummary, PendingInvite } from "./model";
import { resolveEntries, secretOrg } from "./overlay";
import { InternalError, call, directoryStub, orgStub, orgsEnabled, type Caller } from "./stubs";

type DirectoryState = { orgs: OrgSummary[]; invites: PendingInvite[]; canCreate: boolean };
const POLICY_TTL = 600_000;

// 一个实例只服务一个 UserAgent。策略可由通知刷新，密钥每次都向组织核对成员及版本。
export class Membership {
  private refreshing?: Promise<DirectoryState | undefined>;
  private checkedAt = 0;
  private dirty = new Set<string>();

  constructor(
    private env: Env,
    private store: Pick<Store, "overlay" | "setOverlay" | "personalConfig">,
    private userId: () => string,
    private caller: () => Caller,
    private changed: () => void,
  ) {}

  async secret(key: string): Promise<string | null> {
    if (!managedServices(this.env) && !isDemoVisitor(this.env,this.userId())) return null;
    const overlay = this.store.overlay();
    const id = secretOrg(overlay, key);
    if (!id) return null;
    const org = overlay!.orgs.find(o => o.id === id)!;
    const original = org.sourceKeys?.[key] ?? key;
    try {
      const result = await call<{ value: string }>(orgStub(this.env, id), "/internal/secrets",
        { userId: this.userId(), key: original, rev: org.configRev, managedPersonal:true, ...(isDemoVisitor(this.env,this.userId()) ? {demoReader:true} : {}) });
      if (typeof result.value !== "string" || this.store.overlay() !== overlay) {
        throw new InternalError("组织配置已更新，请刷新后重试", 409);
      }
      return result.value;
    } catch (e) {
      // 移除成员或密钥轮换的通知尚未到达，下次请求必须重新核对策略。
      this.checkedAt = 0;
      throw e;
    }
  }

  async ensure() {
    if (!this.userId() || (!managedServices(this.env) && !isDemoVisitor(this.env,this.userId()) && !this.env.DEFAULT_ORG?.trim())) return;
    if (!orgsEnabled(this.env)) {
      if (this.env.DEFAULT_ORG?.trim()) throw new InternalError("无法确认组织配置，请稍后重试", 503);
      return;
    }
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.checkedAt > POLICY_TTL) return this.refresh();
  }

  // 空串表示完整核对。请求期间的新通知必须在返回前再读一次，不能被旧响应覆盖。
  refresh(changed = ""): Promise<DirectoryState | undefined> {
    if (!orgsEnabled(this.env) || !this.userId()) return Promise.resolve(undefined);
    if (!managedServices(this.env) && !isDemoVisitor(this.env,this.userId()) && !this.env.DEFAULT_ORG?.trim()) return Promise.resolve(undefined);
    this.dirty.add(changed);
    this.refreshing ??= this.drainOrgChanges();
    return this.refreshing;
  }

  private async drainOrgChanges() {
    try {
      while (this.dirty.size) {
        const dirty = this.dirty;
        this.dirty = new Set();
        const prior = this.store.overlay();
        const full = dirty.has("") || Date.now() - this.checkedAt > POLICY_TTL;
        const demo = isDemoVisitor(this.env,this.userId());
        const company = demo && full ? await call<{id:string;name:string}>(directoryStub(this.env),"/internal/demo-company",{}) : undefined;
        const directory:DirectoryState | undefined = company ? {orgs:[{...company,role:"admin"}],invites:[],canCreate:false} :
          full ? await call<DirectoryState>(directoryStub(this.env), "/internal/me", { user: this.caller() }) : undefined;
        if (full && !Array.isArray(directory?.orgs)) throw new Error("Invalid directory response");
        if (!managedServices(this.env) && !demo) {
          // Joining the mandatory organization is independent of private API configuration.
          if (full) this.checkedAt = Date.now();
          if (this.dirty.size) continue;
          return directory;
        }
        const ids = directory
          ? directory.orgs.map(o => o.id)
          : [...new Set([...(prior?.orgs.map(o => o.id) ?? []), ...dirty])];
        const entries = await Promise.all(ids.map(async id => {
          if (!full && !dirty.has(id)) return prior?.orgs.find(o => o.id === id);
          const { entry } = await call<{ entry: OrgOverlayEntry | null }>(orgStub(this.env, id), "/internal/overlay", { userId: this.userId(), managedPersonal:true, ...(demo ? {demoReader:true} : {}) });
          if (entry !== null && (entry?.id !== id || typeof entry.ownProviders !== "boolean" || !Array.isArray(entry.secretKeys))) {
            throw new Error("Invalid organization policy response");
          }
          return entry;
        }));
        if (this.dirty.size) {
          for (const id of dirty) this.dirty.add(id);
          continue;
        }
        const next = resolveEntries(entries.filter((x): x is OrgOverlayEntry => !!x), this.store.personalConfig(), prior);
        if (JSON.stringify(next) !== JSON.stringify(prior)) {
          this.store.setOverlay(next);
          this.changed();
        }
        if (full) this.checkedAt = Date.now();
        return directory;
      }
    } catch (e) {
      if (e instanceof InternalError && e.status === 409) {
        this.checkedAt = 0;
        throw e;
      }
      console.error("refresh orgs", e);
      this.checkedAt = 0;
      throw new InternalError("无法确认组织配置，请稍后重试", 503);
    } finally { this.refreshing = undefined; }
  }
}
