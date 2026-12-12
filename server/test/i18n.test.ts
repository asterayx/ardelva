// 服务器文字的语言：tr（按语言取文字）和 trError（出口翻译服务内部的中文消息）
// 运行：npx tsx --test test/i18n.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { langOf, localizeJSON, tr, trError } from "../src/i18n";
import { en } from "../src/i18n/en";

test("langOf：没有设置时是中文", () => {
  assert.equal(langOf(undefined), "zh");
  assert.equal(langOf({}), "zh");
  assert.equal(langOf({ language: null }), "zh");
  assert.equal(langOf({ language: "zh" }), "zh");
  assert.equal(langOf({ language: "en" }), "en");
});

test("tr：中文原样（填变量），英文查词典、按数量选单复数", () => {
  assert.equal(tr("zh", "调用工具 {name}…", { name: "web_search" }), "调用工具 web_search…");
  assert.equal(tr("en", "调用工具 {name}…", { name: "web_search" }), "Running web_search…");
  assert.equal(tr("en", "有 {n} 条记忆等待确认，到 设置 > 记忆 中查看。", { n: 1 }), "1 memory is waiting for review in Settings > Memory.");
  assert.equal(tr("en", "有 {n} 条记忆等待确认，到 设置 > 记忆 中查看。", { n: 3 }), "3 memories are waiting for review in Settings > Memory.");
  // 没有翻译时用中文
  assert.equal(tr("en", "词典里没有的话"), "词典里没有的话");
});

test("trError：中文账号原样返回", () => {
  for (const s of ["笔记不存在", "连接失败：用户名或密码不对（iCloud 要用 App 专用密码）", "随便什么"]) assert.equal(trError("zh", s), s);
});

test("trError：完全相同的词条", () => {
  assert.equal(trError("en", "笔记不存在"), "Note not found");
  assert.equal(trError("en", "接口不存在"), "Not found");
  // 没有中文的消息（服务商返回的英文错误）不动
  assert.equal(trError("en", "rate_limit_error: slow down"), "rate_limit_error: slow down");
});

test("trError：按模板认出变量", () => {
  assert.equal(trError("en", "「周报.md」已经存在"), "\"周报.md\" already exists");
  assert.equal(trError("en", "服务商「Claude」还没有填写模型 ID。"), "Model provider \"Claude\" has no model ID yet.");
  assert.equal(trError("en", "已达到最大步数（20），任务暂停。可以回复“继续”。"), "Reached the step limit (20); the task is paused. Reply \"continue\" to go on.");
  assert.equal(trError("en", "日历服务器返回 503"), "The calendar server returned 503");
});

test("trError：变量部分再翻译一次（嵌套的出错原因）", () => {
  assert.equal(
    trError("en", "连接失败：用户名或密码不对（iCloud 要用 App 专用密码）"),
    "Couldn't connect: Wrong user name or password (iCloud needs an app-specific password)",
  );
  assert.equal(trError("en", "检查出错：服务器断开了连接"), "Check failed: The server closed the connection");
  assert.equal(trError("en", "请求失败：HTTP 529 overloaded"), "Request failed: HTTP 529 overloaded");
});

test("trError：几句连在一起的逐句翻译", () => {
  // 邮箱登录失败时补的提示（用句号接在后面）
  assert.equal(
    trError("en", "登录失败：用户名或密码不对。QQ 邮箱要用「授权码」：网页版 设置 → 账户 → 开启 IMAP/SMTP 服务后生成"),
    "Sign-in failed: wrong user name or password. QQ Mail needs an authorization code: on the web, Settings → Account → enable IMAP/SMTP, then generate one",
  );
  // 配置操作的多条错误
  assert.equal(trError("en", "第 1 项：未知的操作；第 3 项：类别无效"), "Item 1: unknown operation; Item 3: invalid category");
  // 附件说明
  assert.equal(trError("en", "PDF · 12 页 · 3 页扫描件已 OCR"), "PDF · 12 pages · 3 scanned pages OCR'd");
  assert.equal(trError("en", "Word · 1 段 · 0 个表格 · 5 张图片（发送前 3 张）"), "Word · 1 paragraph · 0 tables · 5 images (first 3 sent)");
});

test("trError：认不出的部分保持原文", () => {
  assert.equal(trError("en", "这句话词典里没有"), "这句话词典里没有");
  // 数字变量只匹配数字
  assert.equal(trError("en", "看第几页"), "看第几页");
});

test("英文词典：模板里的变量和中文一致", () => {
  for (const [zh, s] of Object.entries(en)) {
    const names = (x: string) => [...x.matchAll(/\{(\w+)(?::[^{}]*)?\}/g)].map((m) => m[1]).filter((v, i, a) => a.indexOf(v) === i).sort().join(",");
    assert.equal(names(s), names(zh), zh);
  }
});

test("localizeJSON：只翻译出错消息字段，其他数据不动", () => {
  const data = {
    error: "笔记不存在",
    accounts: [{ name: "工作", error: "检查出错：服务器断开了连接", status: "已完成" }],
    errors: ["包里有 60 个技能，只导入了前 50 个"],
    note: { title: "笔记不存在", content: "笔记不存在" },
  };
  assert.deepEqual(localizeJSON("en", data), {
    error: "Note not found",
    accounts: [{ name: "工作", error: "Check failed: The server closed the connection", status: "已完成" }],
    errors: ["The package has 60 skills; only the first 50 were imported"],
    note: { title: "笔记不存在", content: "笔记不存在" },
  });
  assert.equal(localizeJSON("zh", data), data);
});

test("trError：组织的错误", () => {
  assert.equal(trError("en", "需要组织管理员权限"), "Organization admin permission required");
  assert.equal(trError("en", "邮箱格式不对：a@b、c"), "Invalid email address: a@b、c");
  assert.equal(trError("en", "这一项由组织管理，不能修改"), "This item is managed by your organization and can't be changed");
});
