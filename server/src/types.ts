export * from "./protocol";

export interface Env {
  USER: DurableObjectNamespace;
  FILES: R2Bucket;
  /// 可选：对外地址，例如 https://agent.example.com。私有化部署在反向代理后面时设置（云端版不需要）
  PUBLIC_URL?: string;
  /// 可选（旧版 / 管理用）：JSON {"令牌": "用户ID"}，用 wrangler secret put AUTH_TOKENS 设置
  AUTH_TOKENS?: string;
  /// OIDC 登录（Logto 等）：签发者，例如 https://auth.example.com/oidc
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  /// 可选：JSON {"IdP 的 sub": "已有的用户ID"}，把账号接到旧数据上
  USER_ALIASES?: string;
  /// 可选：加密保存 API Key 的主密钥（任意长字符串）
  MASTER_KEY?: string;
  /// 可选：APNs 推送
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_TOPIC?: string;
  /// 可选：连接 Google 日历用的 OAuth 应用（Google Cloud 里建的 Web 应用，回调地址 <PUBLIC_URL>/auth/google/callback）
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /// 可选：run_python 的代码沙箱（Cloudflare Containers）。没配置时不提供这个工具
  SANDBOX?: DurableObjectNamespace<import("./tools/sandbox-do").Sandbox>;
  /// 可选：off 时不预置 Exa / Parallel 的免费搜索 MCP（私有化部署想让数据不出域时关掉）。默认开启
  DEFAULT_SEARCH_MCP?: string;
  /// 组织（docs/architecture/organizations.md）：全局目录和每个组织一个的 Durable Object。没有这两个绑定时不提供组织功能
  DIRECTORY?: DurableObjectNamespace;
  ORG?: DurableObjectNamespace;
  /// 可选：私有化部署的默认组织名称。设置后所有能登录的人自动成为这个组织的成员
  DEFAULT_ORG?: string;
  /// 可选：默认组织的所有者（用户 ID）；不设置时第一个加入的人是所有者
  DEFAULT_ORG_OWNER?: string;
  /// 可选：谁能建新组织：anyone / off。默认 anyone；设置了 DEFAULT_ORG 时默认 off
  ORG_CREATE?: string;
  /// 可选：只允许这些域名的邮箱用 OIDC 登录（逗号分隔，例如 example.com,example.cn）
  ALLOWED_EMAIL_DOMAINS?: string;
  /// 可选：1 = IdP 没有给出 email_verified 时也认为邮箱可信（Azure AD 等不提供这个字段）。用于按邮箱邀请、ALLOWED_EMAIL_DOMAINS
  OIDC_TRUST_EMAIL?: string;
}
