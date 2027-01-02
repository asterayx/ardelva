export * from "./protocol";

export interface Env {
  ANALYTICS?: Fetcher;
  LOCAL_SANDBOX?: Fetcher;
  USER: DurableObjectNamespace;
  FILES: R2Bucket;
  ASSETS?: Fetcher;
  /// 可选：对外地址，例如 https://agent.example.com。私有化部署在反向代理后面时设置（云端版不需要）
  PUBLIC_URL?: string;
  /// 可选：会议导入音频文件的大小上限（MB），默认 100（Cloudflare 免费版请求体上限）；私有化部署可以调大
  MAX_AUDIO_IMPORT_MB?: string;
  /// 可选（旧版 / 管理用）：JSON {"令牌": "用户ID"}，用 wrangler secret put AUTH_TOKENS 设置
  AUTH_TOKENS?: string;
  /** SHA-256 base64url verifiers for independently generated 256-bit access tokens. */
  AUTH_TOKEN_DIGESTS?: string;
  /// 未登录也能调的接口每个来源每分钟的次数（默认 60，0 不限）
  PUBLIC_RATE_PER_MIN?: string;
  /// 单个请求体的上限，MiB（默认 110）
  MAX_REQUEST_MB?: string;
  /// OIDC 登录（Logto 等）：签发者，例如 https://auth.example.com/oidc
  OIDC_ISSUER?: string;
  ORG_LOGTO_ISSUERS?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  /// 可选：JSON {"IdP 的 sub": "已有的用户ID"}，把账号接到旧数据上
  USER_ALIASES?: string;
  /// 可选：加密保存 API Key 的主密钥（任意长字符串）
  MASTER_KEY?: string;
  /// 可选：APNs 推送（含可选 VoIP PushKit Topic，不填默认 <APNS_TOPIC>.voip）
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_TOPIC?: string;
  APNS_VOIP_TOPIC?: string;
  /// 可选：Google Play Android FCM HTTP v1 推送（Firebase 服务账号）
  FCM_PROJECT_ID?: string;
  FCM_CLIENT_EMAIL?: string;
  FCM_PRIVATE_KEY?: string;
  /// 可选：连接 Google 日历用的 OAuth 应用（Google Cloud 里建的 Web 应用，回调地址 <PUBLIC_URL>/auth/google/callback）
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /// 可选：run_python 的代码沙箱（Cloudflare Containers）。没配置时不提供这个工具
  SANDBOX?: DurableObjectNamespace<import("./tools/sandbox-do").Sandbox>;
  /// 可选：off 时不预置 Exa / Parallel 的免费搜索 MCP（私有化部署想让数据不出域时关掉）。默认开启
  DEFAULT_SEARCH_MCP?: string;
  SERVER_DEFAULTS?: string;
  SERVER_OIDC_ISSUER?: string;
  SERVER_ADMIN?: import("./serverAdmin").ServerAdmin;
  SSO_DOCUMENT?: import("./oidc").Discovery;
  SSO_POST?: boolean;
  ADMIT_QUESTION?: (signal:AbortSignal)=>Promise<boolean>|false;
  KNOWLEDGE_USAGE?: (org:string,space:string,shared:boolean)=>Promise<unknown>;
  DEFAULT_CONTROL?: (req:Request, path:string)=>Promise<Response>;
  SERVER_DEFAULT_ADMINS?: string;
  SERVER_CHAT_API_KEY?: string;
  SERVER_SEARCH_API_KEY?: string;
  SERVER_EXTRACT_API_KEY?: string;
  SERVER_SPEECH_API_KEY?: string;
  SERVER_EMBEDDING_API_KEY?: string;
  SERVER_RERANK_API_KEY?: string;
  SERVER_TTS_API_KEY?: string;

  /// 可选：服务器的 Exa API Key。设置后，没有配置搜索服务的账号用它走 Exa 搜索接口（api.exa.ai），代替免 Key 的 Exa MCP
  DEFAULT_EXA_API_KEY?: string;
  /// 可选：读 X（Twitter）帖子和长文用的接口地址（FxEmbed 的 API，如 https://api.fxtwitter.com，可以自建）。
  /// 不设置时不调用，x.com 的地址和别的网页一样直接抓
  X_POST_API?: string;
  /// 可选：允许访问的内网地址（逗号分隔：主机名、*.后缀、IPv4 网段；* 表示不检查）。默认只能访问公网（src/netguard.ts）
  ALLOW_PRIVATE_HOSTS?: string;
  /// 私有化部署启动器注入的本机 DNS 解析校验端点（防公网域名解析到内网 / DNS 重绑定的 SSRF）
  SELFHOST_DNS_GUARD?: string;
  /// 可选：新账号默认的模型服务地址（OpenAI 兼容，含 /v1）和模型名。不设置时新账号不带模型服务商
  DEFAULT_LLM_BASE_URL?: string;
  ORG_INTERNAL_AI_URLS?: string;
  DEFAULT_LLM_MODEL?: string;
  LOCAL_CHAT_MODELS?: string;
  /// 可选：登录会话多少天没用过就失效，默认 90；0 表示不过期
  SESSION_IDLE_DAYS?: string;
  /// 可选：在笔记助理栏里开始的对话多少天没动过就自动放进回收站（可以恢复），默认 7；0 表示不自动清理
  NOTE_CHAT_RETENTION_DAYS?: string;
  /// 可选：实时语音识别每多少毫秒出一段灰字（发给识别服务的 chunk_duration_ms，1000–5000），默认 2000；0 表示不发、用识别服务自己的默认
  SPEECH_REALTIME_CHUNK_MS?: string;
  /// 组织（docs/architecture/organizations.md）：全局目录和每个组织一个的 Durable Object。没有这两个绑定时不提供组织功能
  DIRECTORY?: DurableObjectNamespace;
  ORG?: DurableObjectNamespace;
  /// 团队 IM：每组织一个实时中枢（OrgHub），每会话一个消息与会议容器（ImRoom）
  ORG_HUB?: DurableObjectNamespace;
  IM_ROOM?: DurableObjectNamespace;
  /// 可选：私有化部署的默认组织名称。设置后所有能登录的人自动成为这个组织的成员
  DEFAULT_ORG?: string;
  /// 可选：默认组织的所有者（用户 ID）；不设置时第一个加入的人是所有者
  DEFAULT_ORG_OWNER?: string;
  /// "1"：把 DEFAULT_ORG_OWNER 指定的账号恢复为默认组织的所有者，即使组织已有其他所有者（取回被占的组织）
  DEFAULT_ORG_OWNER_RECOVER?: string;
  /// 可选：谁能建新组织：anyone / allowlist / off。白名单按服务端 userId 精确匹配
  ORG_SINGLE?: string;
  ORG_VECTOR_LIMIT?: string;
  /// 团队文档的历史版本保留天数（默认不清理；填了正整数天数才清理）。最近 100 版、第一版和被审阅引用的版本总是保留
  ORG_VERSION_KEEP_DAYS?: string;
  /// 可选（"on"/"1"）：开启同客户端连续自动保存的历史版本安全抽稀；默认关闭（永久保留）
  ORG_VERSION_THIN?: string;
  MRAG_SHARD_MODE?: "shadow" | "exact";
  SHARDS?: DurableObjectNamespace<import("./rag/retrievalShard").RetrievalShard>;
  MRAG_COMPARE?: string;
  MRAG_QWEN_INDEX?: string;
  PERSONAL_STORAGE?: "local" | "server" | "sync";
  DEMO_SSO?: string;
  DEMO_PERSONAL_SYNC_DOMAINS?: string;
  DEMO_REVISION?: string;
  DEMO_PROBE?: string;
  ORG_CREATE?: string;
  ORG_CREATORS?: string;
  ORG_SERVICE_MODE?: string;
  TEAM_SPACES?: string;
  ALLOW_PUBLIC_LINKS?: string;
  SELFHOSTED?: string;
  TELEMETRY_SOCKET?: string;
  INFERENCE_GATEWAY_URL?: string;
  /// 可选：只允许这些域名的邮箱用 OIDC 登录（逗号分隔，例如 example.com,example.cn）
  ALLOWED_EMAIL_DOMAINS?: string;
  /// 可选：1 = IdP 没有给出 email_verified 时也认为邮箱可信（Azure AD 等不提供这个字段）。用于按邮箱邀请、ALLOWED_EMAIL_DOMAINS
  OIDC_TRUST_EMAIL?: string;
  SPEECH_REALTIME_MAX_SEC?: string;
  SPEECH_REALTIME_MODE?: string;
  /// 邮件活动外发总闸（Gate 0）：off 禁止外发 / sandbox 仅允许白名单与发件人本人地址（默认） / live 允许真实外发
  MAIL_OUTBOUND_MODE?: string;
  /// sandbox 模式下允许投递的内部测试邮箱或域名（逗号分隔，例如 @example.com,qa@partner.test）
  MAIL_ALLOWLIST_DOMAINS?: string;
  /// 可选：部署级默认 WebRTC（LiveKit）服务；组织未覆盖时回退使用。私有化内网地址需加进 ALLOW_PRIVATE_HOSTS
  DEFAULT_RTC_PROVIDER?: string;
  DEFAULT_RTC_URL?: string;
  DEFAULT_RTC_API_KEY?: string;
  DEFAULT_RTC_API_SECRET?: string;
}
