// Read-only checks for built deployment files. Never print credentials or upstream response bodies.
import { readFileSync, statSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { probeOrigin } from "./origin-probe.mjs";

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), "..");
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const userID = /^[A-Za-z0-9_.-]{1,64}$/;

export function checkBuild(c, cloud) {
  check(c.name === "ardelva-agent", "Worker 名称与原部署不一致");
  const bindings = c.durable_objects?.bindings ?? [];
  const required = { USER: "UserAgent", DIRECTORY: "Directory", ORG: "Org", ORG_HUB: "OrgHub", IM_ROOM: "ImRoom" };
  if (cloud || c.dev?.enable_containers) required.SANDBOX = "Sandbox";
  for (const [name, cls] of Object.entries(required))
    check(
      bindings.some((b) => b.name === name && b.class_name === cls && !b.script_name),
      "对象绑定不正确 " + name,
    );
  for (const [i, classes] of [["UserAgent"], ["Sandbox"], ["Directory", "Org"], ["OrgHub", "ImRoom"]].entries()) {
    const step = c.migrations?.[i];
    check(
      step?.tag === "v" + (i + 1) &&
        step.new_sqlite_classes?.join(",") === classes.join(",") &&
        Object.keys(step).every((k) => ["tag", "new_sqlite_classes"].includes(k)),
      "不兼容的对象迁移 v" + (i + 1),
    );
  }
  check(c.migrations.length === 4, "新增迁移必须先经过升级与回退验证");
  check(
    c.r2_buckets?.some((b) => b.binding === "FILES" && b.bucket_name === "ardelva-files" && !b.remote),
    "文件存储绑定不正确",
  );
  if (cloud) {
    check(
      !c.route && c.routes?.length === 2 &&
        ["app.ardelva.com", "agent.ardelva.ai"].every((host) =>
          c.routes.some((route) => route.custom_domain === true && route.pattern === host)),
      "请将新旧应用域名同时绑定到原 Worker",
    );
    const v = c.vars ?? {};
    check(c.workers_dev === false && c.preview_urls === false, "云端仅开放已登记的应用域名");
    check(!v.PUBLIC_URL, "云端必须按请求域名生成回调地址");
    check(v.OIDC_ISSUER && v.OIDC_CLIENT_ID && !v.DEFAULT_ORG, "个人账号登录或默认组织配置不正确");
    check(
      v.DEFAULT_LLM_BASE_URL === "https://tg.ardelva.ai/v1" && v.DEFAULT_SEARCH_MCP !== "off",
      "个人内置服务发生变化",
    );
    check(v.ORG_CREATE === "allowlist" && v.ORG_SERVICE_MODE === "separate", "云端组织创建或服务隔离策略不正确");
    check(!Object.keys(v).some((k) => /SECRET|KEY|TOKEN|CREATORS/.test(k)), "请改用 Worker Secret 保存敏感变量");
  } else {
    check(
      !c.routes && !c.route && !c.account_id && c.vars?.SELFHOSTED === "1" && Object.keys(c.vars).length === 1,
      "私有化构建含有云端路由或配置",
    );
  }
}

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
  if (!v.DEFAULT_LLM_BASE_URL) notes.push("新个人账号需自行配置模型 API");
  if (v.DEFAULT_SEARCH_MCP !== "off") notes.push("新个人账号默认启用外部搜索，请确认符合本单位数据政策");
  const rtcFields = [v.DEFAULT_RTC_URL, v.DEFAULT_RTC_API_KEY, v.DEFAULT_RTC_API_SECRET].map((x) => (x ?? "").trim());
  if (rtcFields.some(Boolean)) {
    if (v.DEFAULT_RTC_PROVIDER) check(v.DEFAULT_RTC_PROVIDER.trim().toLowerCase() === "livekit", "DEFAULT_RTC_PROVIDER 仅支持 livekit");
    check(rtcFields.every(Boolean), "DEFAULT_RTC_URL、DEFAULT_RTC_API_KEY 和 DEFAULT_RTC_API_SECRET 需要同时填写");
    check(/^(wss?|https?):\/\/\S+$/i.test(rtcFields[0]), "DEFAULT_RTC_URL 需以 wss://、ws://、https:// 或 http:// 开头");
  }
  return notes;
}

async function main() {
  const cloud = process.argv.includes("--cloud");
  const dir = resolve(root, "dist", cloud ? "ardelva_agent" : "selfhost");
  check(existsSync(resolve(dir, "wrangler.json")), "请先构建并生成对应的部署配置");
  const c = JSON.parse(readFileSync(resolve(dir, "wrangler.json"), "utf8"));
  checkBuild(c, cloud);
  check(
    existsSync(resolve(dir, c.main)) && existsSync(resolve(dir, c.assets.directory, "index.html")),
    "缺少服务端或网页构建产物",
  );
  if (cloud) return console.log("云端构建检查通过。只核对了本地文件，线上绑定、密钥和备份需在发布前另行核实。");
  const data = resolve(process.env.DATA_DIR || resolve(root, "data"));
  const path = process.env.ENV_FILE || resolve(data, "ardelva.env");
  check(existsSync(path), "找不到运行时配置，请检查 DATA_DIR 或 ENV_FILE");
  const vars = parseEnv(readFileSync(path, "utf8"));
  const notes = checkEnv(vars);
  if (statSync(path).mode & 0o077) notes.push("请将运行时配置权限限制为 600");
  for (const note of notes) console.warn("提示", note);
  if (process.argv.includes("--health")) {
    const port = Number(process.env.PORT || 8787);
    check(Number.isInteger(port) && port > 0 && port <= 65535, "PORT 无效");
    const res = await fetch("http://127.0.0.1:" + port + "/api/health", {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json();
    check(
      res.ok &&
        body.ok &&
        body.service === "ardelva-agent" &&
        body.login === (vars.OIDC_ISSUER ? "oidc" : "token"),
      "服务状态或登录方式不符",
    );
    console.log("本机服务可用，登录方式与配置一致。");
    // 真的从对外地址访问一次，确认打到的是这台服务器（不只是写法对）
    const { result, message } = await probeOrigin("http://127.0.0.1:" + port, vars.PUBLIC_URL);
    if (result === "ok" || result === "unreachable") console.log(message);
    else throw new Error(message);
  }
  console.log("私有化配置检查通过。数据存储在本机磁盘，备份须包含 state 和 ardelva.env。");
}
if (process.argv[1] && resolve(process.argv[1]) === here)
  main().catch((e) => {
    console.error("预检失败", e.constructor === Error ? e.message : "无法读取配置或连接本机服务");
    process.exitCode = 1;
  });
