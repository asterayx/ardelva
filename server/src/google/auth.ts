// Google 账号授权（日历和 Gmail 共用一个 OAuth 应用：GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET）。
// 每个 Google 账号存一份授权（refresh token 加密保存在 google.<邮箱>），日历和邮件各自按邮箱取 access token。
// 再授权时带 include_granted_scopes，新的授权包含以前给过的权限；都不用了才撤销。

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface GoogleApp { clientId: string; clientSecret: string }

export const GOOGLE_SCOPES = {
  calendar: "https://www.googleapis.com/auth/calendar",
  mail: "https://www.googleapis.com/auth/gmail.readonly",
  send: "https://www.googleapis.com/auth/gmail.send",
} as const;
export type GoogleFeature = keyof typeof GOOGLE_SCOPES;
const FEATURES = Object.keys(GOOGLE_SCOPES) as GoogleFeature[];

export class GoogleError extends Error {
  constructor(message: string, public status = 0) { super(message); }
}

export interface GoogleAuthDeps {
  sql: SqlStorage;
  app(): GoogleApp | null;
  secret(key: string): Promise<string>;
  setSecret(key: string, value: string | null): Promise<void>;
  /// 这个 Google 账号还有没有在用（日历或邮件）
  inUse(email: string): boolean;
  /// 授权完成：按用户要的功能连接，返回给用户看的说明
  connected(email: string, wanted: GoogleFeature[], granted: GoogleFeature[]): Promise<string>;
  fetcher?: Fetcher;
  now?(): number;
}

export interface CallbackResult { ok: boolean; message: string; origin: string; section: string }

async function tokenRequest(params: Record<string, string>, fetcher: Fetcher): Promise<any> {
  const res = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString(),
  });
  const j = await res.json().catch(() => ({})) as any;
  if (!res.ok) {
    if (j.error === "invalid_grant" && params.grant_type === "refresh_token") throw new GoogleError("Google 授权已失效（可能在 Google 账号里移除了授权），请重新连接", 401);
    throw new GoogleError(`Google 授权失败：${j.error_description ?? j.error ?? res.status}`, res.status);
  }
  return j;
}

/// refresh token → access token
export async function refreshAccess(app: GoogleApp, refreshToken: string, fetcher: Fetcher): Promise<{ token: string; until: number }> {
  const j = await tokenRequest({ client_id: app.clientId, client_secret: app.clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }, fetcher);
  return { token: j.access_token, until: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
}

export const featuresOf = (scope: string): GoogleFeature[] => {
  const s = new Set(scope.split(/\s+/));
  return FEATURES.filter((f) => s.has(GOOGLE_SCOPES[f]));
};

const STATE_TTL = 15 * 60_000;

export class GoogleAuth {
  private access = new Map<string, { token: string; until: number }>();
  constructor(private d: GoogleAuthDeps) {}

  private now() { return this.d.now?.() ?? Date.now(); }
  private get fetcher(): Fetcher { return this.d.fetcher ?? ((u, i) => fetch(u, { ...i, signal: i?.signal ?? AbortSignal.timeout(60_000) })); }
  private rows<T>(q: string, ...a: unknown[]): T[] { return this.d.sql.exec(q, ...a).toArray() as T[]; }

  init() {
    this.d.sql.exec("CREATE TABLE IF NOT EXISTS google_grants (email TEXT PRIMARY KEY, scopes TEXT NOT NULL, updated INTEGER NOT NULL)");
    this.d.sql.exec("CREATE TABLE IF NOT EXISTS google_state (nonce TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL)");
  }

  configured(): boolean { return !!this.d.app(); }

  private requireApp(): GoogleApp {
    const app = this.d.app();
    if (!app) throw new GoogleError("服务器还没有配置 Google 应用（GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET）", 400);
    return app;
  }

  /// 这个账号授权过哪些功能
  features(email: string): GoogleFeature[] {
    const r = this.rows<{ scopes: string }>("SELECT scopes FROM google_grants WHERE email = ?", email.toLowerCase())[0];
    return r ? featuresOf(r.scopes) : [];
  }
  has(email: string, f: GoogleFeature): boolean { return this.features(email).includes(f); }

  /// 网页点「用 Google 连接」：返回授权地址。state = DO ID.随机串（回调时 Worker 靠它找到这个用户）；section 是授权回来后回到设置页的哪一节
  start(origin: string, objectId: string, features: GoogleFeature[], section: string, hint?: string): string {
    const app = this.requireApp();
    const want = FEATURES.filter((f) => features.includes(f));
    if (!want.length) throw new GoogleError("没有选择要连接的功能", 400);
    const nonce = crypto.randomUUID().replace(/-/g, "");
    this.d.sql.exec("DELETE FROM google_state WHERE at < ?", this.now() - STATE_TTL);
    this.d.sql.exec("INSERT INTO google_state (nonce, v, at) VALUES (?, ?, ?)", nonce, JSON.stringify({ origin, features: want, section }), this.now());
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    const q: Record<string, string> = {
      client_id: app.clientId, redirect_uri: `${origin}/auth/google/callback`, response_type: "code",
      scope: ["openid", "email", ...want.map((f) => GOOGLE_SCOPES[f])].join(" "),
      access_type: "offline", prompt: "consent", include_granted_scopes: "true", state: `${objectId}.${nonce}`,
    };
    if (hint) q.login_hint = hint;
    u.search = new URLSearchParams(q).toString();
    return u.toString();
  }

  /// Google 回调（Worker 转进来，不经过登录，凭一次性的 state 校验）
  async callback(nonce: string, code: string): Promise<CallbackResult> {
    const raw = this.rows<{ v: string; at: number }>("SELECT v, at FROM google_state WHERE nonce = ?", nonce)[0];
    this.d.sql.exec("DELETE FROM google_state WHERE nonce = ?", nonce);
    const st = raw ? JSON.parse(raw.v) as { origin: string; features: GoogleFeature[]; section: string } : null;
    const origin = st?.origin ?? "", section = st?.section ?? "";
    if (!st || this.now() - raw!.at > STATE_TTL) return { ok: false, message: "授权已过期，请重新连接", origin, section };
    const app = this.d.app();
    if (!app) return { ok: false, message: "服务器没有配置 Google 应用", origin, section };
    try {
      const j = await tokenRequest({ code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: `${origin}/auth/google/callback`, grant_type: "authorization_code" }, this.fetcher);
      if (!j.refresh_token) throw new GoogleError("Google 没有给出长期授权，请到 Google 账号的「第三方应用和服务」里移除本应用后重试");
      let email = "";
      try { email = JSON.parse(atob(String(j.id_token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).email ?? ""; } catch { /* 没有 id_token */ }
      email = email.toLowerCase();
      if (!email) throw new GoogleError("Google 没有返回邮箱地址，请重试");
      // 没返回 scope 时按申请的算
      const granted = j.scope ? featuresOf(String(j.scope)) : st.features;
      const scopes = [...new Set([...granted, ...this.features(email)])].map((f) => GOOGLE_SCOPES[f]).join(" ");
      this.d.sql.exec("INSERT OR REPLACE INTO google_grants (email, scopes, updated) VALUES (?, ?, ?)", email, scopes, this.now());
      await this.d.setSecret(`google.${email}`, j.refresh_token);
      this.access.delete(email);
      const missing = st.features.filter((f) => !granted.includes(f));
      const message = await this.d.connected(email, st.features, granted);
      return { ok: missing.length < st.features.length, message, origin, section };
    } catch (e) {
      return { ok: false, message: (e as Error).message, origin, section };
    }
  }

  /// 取 access token（缓存到快过期）
  async token(email: string): Promise<string> {
    email = email.toLowerCase();
    const c = this.access.get(email);
    if (c && c.until > Date.now() + 60_000) return c.token;
    const rt = this.rows("SELECT 1 FROM google_grants WHERE email = ?", email).length ? await this.d.secret(`google.${email}`) : "";
    if (!rt) throw new GoogleError("没有这个 Google 账号的授权，请重新连接", 401);
    const a = await refreshAccess(this.requireApp(), rt, this.fetcher);
    this.access.set(email, a);
    return a.token;
  }

  /// 旧版只存在日历里的授权：搬过来
  async adopt(email: string, refreshToken: string, features: GoogleFeature[]) {
    email = email.toLowerCase();
    if (this.rows("SELECT 1 FROM google_grants WHERE email = ?", email).length) return;
    this.d.sql.exec("INSERT INTO google_grants (email, scopes, updated) VALUES (?, ?, ?)", email, features.map((f) => GOOGLE_SCOPES[f]).join(" "), this.now());
    await this.d.setSecret(`google.${email}`, refreshToken);
  }

  /// 没有地方用这个账号了：删掉授权，并在 Google 那边撤销
  async release(email: string) {
    email = email.toLowerCase();
    if (this.d.inUse(email) || !this.rows("SELECT 1 FROM google_grants WHERE email = ?", email).length) return;
    const rt = await this.d.secret(`google.${email}`).catch(() => "");
    this.d.sql.exec("DELETE FROM google_grants WHERE email = ?", email);
    this.access.delete(email);
    await this.d.setSecret(`google.${email}`, null);
    if (rt) {
      await this.fetcher("https://oauth2.googleapis.com/revoke", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: rt }).toString(),
      }).catch(() => undefined);
    }
  }
}
