import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBuild, checkEnv } from "../selfhost/check.mjs";
import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const secret = randomBytes(32).toString("base64");
const good = {
  PUBLIC_URL: "https://agent.example.test",
  MASTER_KEY: secret,
  AUTH_TOKENS: JSON.stringify({ [secret]: "owner" }),
  ORG_SERVICE_MODE: "separate",
  ORG_CREATE: "allowlist",
  ORG_CREATORS: "owner",
  DEFAULT_ORG: "研发部",
  DEFAULT_ORG_OWNER: "owner",
};

test("保留个人登录和存储，新增组织迁移，私有构建移除云端路由和变量", () => {
  const c = JSON.parse(readFileSync("dist/ardelva_agent/wrangler.json"));
  checkBuild(c, true);
  for (const mutate of [
    (x) => x.migrations.reverse(),
    (x) => (x.migrations[0].deleted_classes = ["UserAgent"]),
    (x) => (x.r2_buckets[0].bucket_name = "new"),
    (x) => (x.routes[0].pattern = "ardelva.com"),
    (x) => x.routes.pop(),
    (x) => (x.workers_dev = true),
    (x) => (x.preview_urls = true),
    (x) => (x.routes[1].pattern = x.routes[0].pattern),
    (x) => (x.routes[1].custom_domain = false),
    (x) => (x.vars.PUBLIC_URL = "https://app.ardelva.com"),
    (x) => (x.vars.DEFAULT_LLM_BASE_URL = "https://tg.asteraix.com/v1"),
    (x) => (x.vars.ORG_CREATE = "anyone"),
    (x) => (x.vars.DEFAULT_SEARCH_MCP = "off"),
    (x) => (x.vars.MASTER_KEY = secret),
    (x) => (x.vars.DEFAULT_ORG = "company"),
    (x) => (x.durable_objects.bindings.find((b) => b.name === "USER").class_name = "Other"),
  ]) {
    const other = structuredClone(c);
    mutate(other);
    assert.throws(() => checkBuild(other, true));
  }
  const local = JSON.parse(readFileSync("dist/selfhost/wrangler.json"));
  checkBuild(local, false);
  assert.throws(() => checkBuild({ ...local, vars: c.vars }, false));
  assert.throws(() => checkBuild({ ...local, routes: c.routes }, false));
});

test("校验登录、组织所有者、默认模型和外部搜索策略，不回显密钥", () => {
  assert.ok(checkEnv(good).some((n) => n.includes("外部搜索")));
  const oidc = {
    ...good,
    AUTH_TOKENS: "",
    OIDC_CLIENT_ID: "example",
    OIDC_CLIENT_SECRET: secret,
    OIDC_ISSUER: "https://idp.example.test",
    DEFAULT_LLM_BASE_URL: "https://tg.asteraix.com/v1",
    DEFAULT_SEARCH_MCP: "off",
  };
  assert.ok(checkEnv(oidc).some(n => n.includes("ORG_INTERNAL_AI_URLS")));
  assert.deepEqual(checkEnv({...oidc, ORG_INTERNAL_AI_URLS:"https://llm.internal/v1"}), []);
  for (const patch of [
    { PUBLIC_URL: "invalid" },
    { OIDC_ISSUER: "partial" },
    { AUTH_TOKENS: secret },
    { AUTH_TOKENS: "{}" },
    { MASTER_KEY: "" },
    { DEFAULT_ORG_OWNER: "unknown" },
    { ORG_SERVICE_MODE: "guess" },
    { ORG_CREATE: "wrong" },
    { TEAM_SPACES: "wrong" },
    { ORG_CREATORS: "a,b c" },
  ]) {
    assert.throws(
      () => checkEnv({ ...good, ...patch }),
      (e) => !e.message.includes(secret),
    );
  }
});

test("配置检查为只读，安装选项不会覆盖已有密钥", () => {
  const data = mkdtempSync(join(tmpdir(), "ardelva-check-"));
  try {
    const text =
      Object.entries(good)
        .map(([k, v]) => k + "=" + v)
        .join("\n") + "\n";
    const file = join(data, "ardelva.env");
    writeFileSync(file, text, { mode: 0o600 });
    const env = { ...process.env, DATA_DIR: data, ENV_FILE: file };
    const out = execFileSync(process.execPath, ["selfhost/check.mjs"], { env, encoding: "utf8", stdio: "pipe" });
    assert.match(out, /私有化配置检查通过/);
    assert.ok(!out.includes(secret));
    for (const args of [
      ["--organization", "研发 团队"],
      ["--personal-defaults"],
      ["--port", "0"],
      ["--domain", "example.test\ninvalid"],
      ["--organization", "test\nEXTRA=1"],
    ]) {
      // The preflight branches must exit before package installation, even on a root CI runner.
      const r = spawnSync("bash", ["selfhost/install.sh", "--check-args", "--data", data, ...args], {
        encoding: "utf8",
        env: { ...env, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
      });
      assert.equal(r.status, 1);
      assert.doesNotMatch(r.stdout, /安装基础软件/);
      assert.doesNotMatch(r.stdout, /请用 root/);
      if (args[1] === "研发 团队" || args[0] === "--personal-defaults") assert.match(r.stdout, /已存在运行时配置/);
    }
    assert.equal(readFileSync(file, "utf8"), text);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
