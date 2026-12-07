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
}
