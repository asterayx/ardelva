const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const userID = /^[A-Za-z0-9_.-]{1,64}$/;

export function checkEnv(v) {
  const notes = [];
  check(v.MASTER_KEY?.trim(), "缺少 MASTER_KEY，不能保证服务密钥加密");
  if (!/^[A-Za-z0-9+/]{43}=$/.test(v.MASTER_KEY))
    notes.push("主密钥不是标准的 32 字节 Base64 格式。已有实例请保留原值，切勿直接更换。");
  const address = URL.parse(v.PUBLIC_URL);
  check(
    address &&
      ["https:", "http:"].includes(address.protocol) &&
      !address.username &&
      !address.password &&
      !address.search &&
      !address.hash &&
      address.pathname === "/",
    "PUBLIC_URL 应为不含路径、凭据或参数的服务地址",
  );
  if (address.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(address.hostname))
    notes.push("请在对外使用前配置 HTTPS");
  const login = [v.OIDC_ISSUER, v.OIDC_CLIENT_ID, v.OIDC_CLIENT_SECRET];
  check(!login.some(Boolean) || login.every(Boolean), "OIDC 配置不完整");
  let tokens = {};
  if (v.AUTH_TOKENS) {
    try {
      tokens = JSON.parse(v.AUTH_TOKENS);
    } catch {
      throw new Error("AUTH_TOKENS JSON 格式无效");
    }
    check(
      tokens &&
        typeof tokens === "object" &&
        !Array.isArray(tokens) &&
        Object.entries(tokens).every(
          ([token, id]) => token && !token.includes("把这里换成") && typeof id === "string" && userID.test(id),
        ),
      "AUTH_TOKENS 需要有效的令牌和用户 ID",
    );
  }
  check(login.every(Boolean) || Object.keys(tokens).length, "至少配置一种登录方式");
  for (const [k, values] of Object.entries({
    ANALYTICAL_TABLES: ["on", "off"],
    ORG_SINGLE: ["on", "off"],
    PERSONAL_STORAGE: ["sync","local","server"],
    ORG_CREATE: ["anyone", "off", "allowlist"],
    ORG_SERVICE_MODE: ["managed", "separate"],
    TEAM_SPACES: ["on", "off"],
    DEFAULT_SEARCH_MCP: ["on", "off"],
  }))
    if (v[k]) check(values.includes(v[k].trim().toLowerCase()), k + " 无效");
  if (v.DEFAULT_ORG) {
    if (!v.DEFAULT_ORG_OWNER) notes.push("默认组织的第一位登录者将成为所有者，建议显式指定 DEFAULT_ORG_OWNER");
    else
      check(
        userID.test(v.DEFAULT_ORG_OWNER) &&
          (login.every(Boolean) || Object.values(tokens).includes(v.DEFAULT_ORG_OWNER)),
        "DEFAULT_ORG_OWNER 无法通过当前配置登录",
      );
  }
  if (v.ORG_SINGLE === "on" && !v.DEFAULT_ORG) check(v.ORG_CREATE === "allowlist" && !!v.ORG_CREATORS?.trim(), "企业向导需要指定允许初始化的用户");
  if (v.ORG_CREATE === "allowlist" && !v.ORG_CREATORS?.trim()) notes.push("创建白名单为空，暂时无人可以创建组织");
  if (v.ORG_CREATORS)
    check(
      v.ORG_CREATORS.split(",").every((s) => userID.test(s.trim())),
      "ORG_CREATORS 应为逗号分隔的用户 ID",
    );
  if (v.ALLOW_PRIVATE_HOSTS === "*") notes.push("已允许访问所有内网地址，建议按域名或网段限制");
  if (v.SERVER_DEFAULT_ADMINS)
    check(v.SERVER_DEFAULT_ADMINS.split(",").every(s=>userID.test(s.trim())), "SERVER_DEFAULT_ADMINS 应为逗号分隔的用户 ID");
  let defaults;
  if (v.SERVER_DEFAULTS != null) {
    try { defaults = JSON.parse(v.SERVER_DEFAULTS); } catch { throw Error("SERVER_DEFAULTS JSON 无效"); }
  }
  if (!(defaults ? defaults.chat : v.DEFAULT_LLM_BASE_URL)) notes.push("新个人账号需自行配置模型 API");
  if (v.DEFAULT_SEARCH_MCP !== "off") notes.push("新个人账号默认启用外部搜索，请确认符合本单位数据政策");
  const rtcFields = [v.DEFAULT_RTC_URL, v.DEFAULT_RTC_API_KEY, v.DEFAULT_RTC_API_SECRET].map((x) => (x ?? "").trim());
  if (rtcFields.some(Boolean)) {
    if (v.DEFAULT_RTC_PROVIDER) check(v.DEFAULT_RTC_PROVIDER.trim().toLowerCase() === "livekit", "DEFAULT_RTC_PROVIDER 仅支持 livekit");
    check(rtcFields.every(Boolean), "DEFAULT_RTC_URL、DEFAULT_RTC_API_KEY 和 DEFAULT_RTC_API_SECRET 需要同时填写");
    check(/^(wss?|https?):\/\/\S+$/i.test(rtcFields[0]), "DEFAULT_RTC_URL 需以 wss://、ws://、https:// 或 http:// 开头");
  }
  return notes;
}
