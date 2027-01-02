// Executed by the VPS installer inside the application container. The owner
// credential never crosses the container boundary or appears in arguments.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";

process.umask(0o077);
const data = process.env.DATA_DIR || "/data";
const base = "http://127.0.0.1:" + Number(process.env.PORT || 8787);
const reasons = {
  download: "下载失败，请检查私有 Release 的读取权限及网络",
  archive: "归档摘要或格式不正确，请重新获取已审核的安装包",
  "missing-release": "缺少当前版本的归档，请提供新版独立包、完整包或私有发布源的只读凭据",
  storage: "数据卷空间或配额不足，请检查可用容量和可用文件数",
  unpack: "无法读写知识包缓存，请检查数据卷权限和文件类型",
  integrity: "来源文件校验失败，请检查已解包目录",
  conflict: "安装版本已改变，请重新检查",
  publish: "来源发布失败，请检查组织权限、可用空间和版本冲突",
};

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function setup() {
  const args = process.argv.slice(3);
  const official = new Map();
  while (args.length) {
    const [id, basis] = args.splice(0, 2);
    if (!["M05", "M11"].includes(id) || official.has(id) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{2,95}$/.test(basis ?? ""))
      fail("官网来源或授权记录编号无效");
    official.set(id, basis);
  }
  const ids = process.argv[2] === "none" ? [] : process.argv[2]?.split(",") || [];
  if ((!ids.length && !official.size) || !ids.every(id => /^(0[1-9]|1[01])$/.test(id)) || new Set(ids).size !== ids.length)
    fail("知识包编号无效");
  const cfg = parseEnv(readFileSync(process.env.ENV_FILE || join(data, "ardelva.env"), "utf8"));
  if (cfg.ANALYTICAL_TABLES !== "on" || cfg.TEAM_SPACES === "off" || cfg.DEMO_SSO === "on")
    fail("知识包需要启用分析表、团队空间并关闭只读演示模式");
  const owner = Object.entries(JSON.parse(cfg.AUTH_TOKENS || "{}")).find(([, id]) => id === "owner");
  if (!owner) fail("自动安装需要原部署的 owner 登录令牌。自定义登录请使用知识包管理页面。");
  const github = readFileSync(0, "utf8").trim();
  if (github && !/^[A-Za-z0-9_.=-]{1,4096}$/.test(github)) fail("GitHub 只读令牌格式错误");

  async function api(path, payload) {
    // Large synchronous SQLite commits can outlast a pooled connection.
    // Retry interrupted reads only. Never replay a POST with uncertain outcome.
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(base + "/api/" + path, {
          method: payload ? "POST" : "GET",
          headers: { authorization: "Bearer " + owner[0], "content-type": "application/json", connection: "close" },
          body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(310000),
        });
        if (!response.ok) fail("无法访问知识组织或任务冲突，请检查管理员身份和安装状态 (HTTP " + response.status + ")");
        return await response.json();
      } catch (error) {
        if (payload || attempt >= 3) throw error;
        await sleep(1000 * (attempt + 1));
      }
    }
  }

  const { org } = await api("orgs/knowledge", {});
  if (!/^o-[a-z0-9]{20}$/.test(org.id)) fail("知识组织无效");
  const path = "o/" + org.id + "/knowledge/manager";
  const initial = await api(path);
  if (initial.job?.state === "running") fail("已有知识包任务执行中，请等待完成");
  if (github) {
    const dir = join(data, "knowledge");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, randomUUID());
    writeFileSync(temp, github, { flag: "wx", mode: 0o600 });
    renameSync(temp, join(dir, ".github-token"));
  }

  const selected = status => ids.map(id => {
    const pack = status.packs.find(p => p.pack === id);
    if (!pack) fail("找不到知识包 " + id);
    return pack;
  });
  const current = p => p.items.every(s => s.current && s.current === s.latest);
  const status = await api(path);
  for (const p of selected(status)) {
    if (!current(p) && !p.allowed.some(a => a === "install" || a === "update"))
      fail("知识包 " + p.pack + " 不可用，请提供只读令牌或已审核的归档，并检查现有版本");
  }
  // Mixed selections may contain new and partially installed packs. Each
  // submission uses fresh revisions from the same API as the admin page.
  for (const action of ["install", "update"]) {
    const packs = selected(await api(path)).filter(p => p.allowed.includes(action));
    if (!packs.length) continue;
    const selection = packs.map(({ pack, revision }) => ({ pack, revision }));
    console.log(action === "install" ? "正在安装" : "正在更新", packs.map(p => p.pack).join(", "));
    const { job } = await api(path, { action, selection });
    let previous = -1;
    for (;;) {
      await sleep(2000);
      const result = await api(path);
      if (result.job?.started !== job.started || result.job.action !== action)
        fail("安装任务已中断，请检查服务器状态后重试");
      if (result.job.state === "failed") fail(reasons[result.job.reason] || "知识包任务失败，请检查运行环境");
      if (result.job.state === "done") break;
      const completed = selected(result).filter(current).length;
      if (completed !== previous) console.log("已发布", completed + "/" + ids.length, "个知识包，正在处理文件或索引");
      previous = completed;
    }
  }
  if (!selected(await api(path)).every(current)) fail("所选来源尚未全部发布，请重试");
  const link = cfg.PUBLIC_URL + "/org/" + org.id + "?tab=knowledge";
  if (ids.length) console.log("已就绪", ids.join(", "), "· " + link);
  if (official.size) console.log("请在管理中心审阅官网图文并确认安装", link);
  for (const [source, basis] of official) {
    const item = (await api(path)).official?.find(s => s.id === source);
    if (!item) fail("当前服务不支持官网图文，请升级后重试");
    if (item.review) {
      if (item.review.basis !== basis) fail(source + " 已有其他授权记录的待审版本，请先在管理中心处理");
      console.log(source, "已有待审版本", item.review.digest);
      continue;
    }
    console.log(source, "正在从官网下载并转换图文");
    const { job } = await api(path, { action: "prepare", authorized: true, source, basis, revision: item.revision });
    for (;;) {
      await sleep(2000);
      const result = await api(path);
      if (result.job?.started !== job.started || result.job.source !== source) fail("任务已中断，请检查管理中心");
      if (result.job.state === "failed") {
        console.error(source, "下载或转换失败，请检查官网访问及内容版本");
        process.exitCode = 1;
        break;
      }
      if (result.job.state === "done") {
        const review = result.official.find(s => s.id === source)?.review;
        if (!review) fail("请在管理中心核对待审版本");
        console.log(source, "待审核，尚未安装", review.digest);
        break;
      }
    }
  }
}

setup().catch(() => fail("无法完成知识包安装，请检查运行配置和应用服务后重试"));
