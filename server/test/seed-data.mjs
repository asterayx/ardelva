// 给一台正在运行的 Ardelva（私有化部署或本机开发服务器）造一批拟真的测试数据，供端到端测试和手动走查用。
// 全部是虚构的人和公司（青岚科技），通过公开的 HTTP 接口写入，和真实用户的写入路径一样。
//
//   SEED_BASE=http://127.0.0.1:8787 SEED_TOKENS=~/ardelva-home/seed-tokens.json node test/seed-data.mjs
//
// SEED_TOKENS 是 JSON：{ "owner": "<令牌>", "users": { "lin.xia": "<令牌>", ... } }，用户 ID 要在 users 里，
// 这些令牌也要写进服务器的 AUTH_TOKENS。owner 建组织、部门分组和空间，其余用户用邀请链接加入。
// 没有令牌文件时先生成（不打印令牌；改完 ardelva.env 要重启服务器）：
//   node test/seed-data.mjs --init ~/ardelva-home/ardelva.env ~/ardelva-home/seed-tokens.json
// 它给缺的用户各生成一个令牌，合并进 ardelva.env 的 AUTH_TOKENS（owner 沿用已有的），两个文件都设为只有自己能读。
//   SEED_CHAT=0      不调用模型（默认会让几个用户各和助理聊一轮，用他们账号里配置的模型，例如 tg.ardelva.ai）
//   SEED_ORG_NAME    组织名，默认「青岚科技」
// 重复运行：已有的组织、笔记、表格、日程会跳过（按名称和路径判断），不会重复造。
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { makeNoisePNG, makePDF } from "./fixtures.mjs";
import { FINANCE, APPROVAL_TABLE, CULTURE, LEGAL, TECH } from "./seed-knowledge.mjs";
import { TOPICS } from "./seed-knowledge-topics.mjs";
import { fileOf } from "./seed-knowledge-gen.mjs";

const home = (p) => p.replace(/^~(?=\/)/, homedir());
function initTokens() {
  const [envFile, outFile] = process.argv.slice(3).map(home);
  if (!envFile || !outFile) throw new Error("用法：--init <ardelva.env> <seed-tokens.json>");
  const lines = readFileSync(envFile, "utf8").split("\n");
  const i = lines.findIndex((l) => l.startsWith("AUTH_TOKENS="));
  const map = i >= 0 ? JSON.parse(lines[i].slice("AUTH_TOKENS=".length).replace(/^'|'$/g, "")) : {};
  const out = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : { users: {} };
  const tokenOf = (uid) => Object.keys(map).find((t) => map[t] === uid);
  for (const [uid] of PEOPLE) {
    const t = tokenOf(uid) || randomBytes(24).toString("base64url");
    map[t] = uid;
    if (uid === "owner") out.owner = t; else out.users[uid] = t;
  }
  const line = "AUTH_TOKENS=" + JSON.stringify(map);
  if (i >= 0) lines[i] = line; else lines.splice(lines.at(-1) === "" ? -1 : lines.length, 0, line);
  writeFileSync(envFile, lines.join("\n")); chmodSync(envFile, 0o600);
  writeFileSync(outFile, JSON.stringify(out, null, 2) + "\n"); chmodSync(outFile, 0o600);
  console.log(`[seed] ${PEOPLE.length} 个用户的令牌已写入 ${outFile}，并合并进 ${envFile}；请重启服务器`);
  process.exit(0);
}

const BASE = (process.env.SEED_BASE || "http://127.0.0.1:8787").replace(/\/+$/, "");
const INIT = process.argv[2] === "--init";
const tokensFile = home(process.env.SEED_TOKENS || "");
if (!tokensFile && !INIT) throw new Error("请用 SEED_TOKENS 指定令牌文件");
const TOKENS = INIT ? {} : JSON.parse(readFileSync(tokensFile, "utf8"));
const ORG_NAME = process.env.SEED_ORG_NAME || "青岚科技";
const CHAT = process.env.SEED_CHAT !== "0";
const TZ = "Asia/Shanghai";
const log = (...a) => console.log("[seed]", ...a);

// MARK: 人和部门（和 src/org/example.ts 的示例部门对应）

/** 能登录的用户：[用户 ID, 姓名, 部门, 职位, 组织角色] */
const PEOPLE = [
  ["owner", "周岚", "销售", "总经理", "owner"],
  ["lin.xia", "林夏", "产品", "产品负责人", "admin"],
  ["gu.chen", "顾晨", "产品", "产品经理", "member"],
  ["chen.cheng", "陈澄", "研发", "研发负责人", "admin"],
  ["lu.ming", "陆明", "研发", "后端工程师", "member"],
  ["qi.zhou", "齐舟", "研发", "移动端工程师", "member"],
  ["ye.hang", "叶航", "交付", "交付经理", "member"],
  ["ji.he", "纪禾", "交付", "实施顾问", "member"],
  ["zhong.yan", "钟言", "销售", "大客户经理", "member"],
  ["li.si", "李思", "财务", "财务主管", "member"],
  ["liang.xue", "梁雪", "财务", "会计", "member"],
  ["zhao.xin", "赵欣", "运营", "运营主管", "member"],
  ["tang.wei", "唐微", "运营", "培训专员", "member"],
];
if (INIT) initTokens();
const PROJECTS = ["海棠升级", "青岚试点", "云杉交付", "松石集成"];
const CUSTOMERS = [
  ["华澜医疗", "医疗", "杭州", "签约"], ["北辰物流", "物流", "天津", "试点"], ["南屿零售", "零售", "厦门", "洽谈"],
  ["远川制造", "制造", "苏州", "签约"], ["星野教育", "教育", "成都", "洽谈"], ["临江银行", "金融", "南京", "试点"],
  ["岭上能源", "能源", "西安", "暂停"], ["沐风文旅", "文旅", "昆明", "洽谈"], ["青禾农业", "农业", "合肥", "签约"],
  ["白塔传媒", "传媒", "北京", "试点"], ["云栖软件", "软件", "杭州", "签约"], ["海川船舶", "制造", "大连", "洽谈"],
  ["石泉水务", "公用事业", "长沙", "试点"], ["一苇出版", "出版", "上海", "签约"], ["丹枫保险", "金融", "深圳", "洽谈"],
  ["千岛食品", "食品", "宁波", "签约"], ["雾山茶业", "农业", "福州", "暂停"], ["北岸港务", "物流", "青岛", "试点"],
];

// MARK: 日期

const DAY = 86400_000;
const now = new Date();
/** 上海时间某天的日期字符串，offset 是相对今天的天数 */
const ymd = (offset = 0) => new Date(now.getTime() + offset * DAY).toLocaleDateString("sv-SE", { timeZone: TZ });
/** 上海时间某天某时的毫秒数 */
const at = (offset, hh, mm = 0) => Date.parse(`${ymd(offset)}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+08:00`);
/** 本周一相对今天的天数 */
const monday = -((new Date(now.toLocaleString("en-US", { timeZone: TZ })).getDay() + 6) % 7);
const pick = (arr, i) => arr[((i % arr.length) + arr.length) % arr.length];

// MARK: HTTP

async function call(token, method, path, body, { raw = false, type } = {}) {
  const headers = { authorization: `Bearer ${token}` };
  let payload = body;
  if (body !== undefined && !raw) { headers["content-type"] = "application/json"; payload = JSON.stringify(body); }
  if (type) headers["content-type"] = type;
  const r = await fetch(BASE + path, { method, headers, body: payload });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
async function must(token, method, path, body, opts) {
  const r = await call(token, method, path, body, opts);
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
  return r.data;
}
const tokenOf = (uid) => (uid === "owner" ? TOKENS.owner : TOKENS.users?.[uid]);

// MARK: 组织：部门、部门空间（按部门授权）、成员、企业库内容

const DEPTS = ["产品", "研发", "交付", "销售", "财务", "运营"];

async function seedOrg() {
  const owner = TOKENS.owner;
  const { orgs } = await must(owner, "GET", "/api/orgs");
  let org = orgs.find((o) => o.name === ORG_NAME);
  if (!org) {
    const created = await must(owner, "POST", "/api/orgs", { name: ORG_NAME });
    org = created.org ?? created;
    log("组织已创建：", org.id);
  } else log("组织已存在：", org.id);
  const o = `/api/o/${org.id}`;

  // 组织的模型和服务：组织配置还是空的时，照所有者个人配置里的对话模型、向量、重排、语音识别配一套
  // （新账号的个人配置来自部署的 DEFAULT_LLM_BASE_URL；只复制不需要密钥的条目）。没有向量服务时企业检索只有关键词召回。
  const orgConf = await must(owner, "GET", `${o}/config`);
  if (!orgConf.config.providers.length && !orgConf.config.services.length) {
    const { config: mine, secretKeys = [] } = await must(owner, "GET", "/api/config");
    const keyless = (x) => !secretKeys.some((k) => k.includes(x.id));
    const fresh = (x) => ({ ...x, id: crypto.randomUUID().toUpperCase() });
    const provider = mine.providers.find((p) => p.id === mine.selectedProviderID && keyless(p)) ?? mine.providers.find(keyless);
    const services = mine.services.filter((s) => ["openaiEmbedding", "rerankAPI", "openaiTranscription"].includes(s.kind) && s.baseURL && keyless(s)).map(fresh);
    const ops = services.map((item) => ({ op: "put", coll: "services", item }));
    if (provider) { const p = fresh(provider); ops.unshift({ op: "put", coll: "providers", item: p }, { op: "select", providerID: p.id }); }
    if (ops.length) {
      await must(owner, "POST", `${o}/config/ops`, { baseRev: orgConf.rev, ops });
      log("组织模型和服务：", [provider?.model, ...services.map((s) => s.model)].filter(Boolean).join("、"));
    }
  }

  // 成员：邀请链接加入，再设角色
  const roster = async () => { const r = await must(owner, "GET", `${o}/members`); return r.members ?? r; };
  const have = new Set((await roster()).map((m) => m.userId));
  const joining = PEOPLE.filter(([uid]) => uid !== "owner" && !have.has(uid) && tokenOf(uid));
  if (joining.length) {
    const link = await must(owner, "POST", `${o}/invite-links`, { role: "member", days: 1, maxUses: joining.length });
    for (const [uid] of joining) await must(tokenOf(uid), "POST", "/api/orgs/join", { code: link.code });
    log("加入组织：", joining.map((p) => p[0]).join("、"));
  }
  for (const [uid, , , , role] of PEOPLE) {
    if (uid === "owner" || role === "member" || !tokenOf(uid)) continue;
    await must(owner, "PATCH", `${o}/members/${uid}`, { role });
  }

  // 部门
  let groups = await must(owner, "GET", `${o}/groups`);
  for (const dept of DEPTS) if (!groups.some((g) => g.name === dept)) await must(owner, "POST", `${o}/groups`, { name: dept });
  groups = await must(owner, "GET", `${o}/groups`);
  for (const g of groups) {
    const ids = PEOPLE.filter((p) => p[2] === g.name && tokenOf(p[0])).map((p) => p[0]);
    if (ids.length) await must(owner, "PUT", `${o}/groups/${g.id}/members`, { userIds: [...new Set([...g.members, ...ids])] });
  }

  // 企业库
  const spacesPath = `${o}/spaces`;
  let spaces = (await must(owner, "GET", spacesPath)).spaces;
  const op = (s, name, body, item = "") => must(owner, "POST", `${spacesPath}/${s.id}/${name}${item ? "/" + item : ""}`, body);
  const create = (s, body) => op(s, "create", body);
  const table = async (s, title, fields, rows) => {
    const t = await create(s, { kind: "table", title, fields });
    const ids = (await op(s, "page", {}, t.id)).fields.map((f) => f.id);
    await op(s, "append", { rows: rows.map((r) => Object.fromEntries(r.map((v, i) => [ids[i], String(v)]))) }, t.id);
  };

  const common = spaces.find((s) => s.category === "common");
  if (common && !(await call(owner, "GET", `${spacesPath}/${common.id}`)).data?.items?.some?.((i) => i.title === "客户总表")) {
    await create(common, { kind: "note", title: "员工手册（2026 版）", text: handbook() });
    await create(common, { kind: "note", title: "季度目标 OKR", text: okr() });
    await table(common, "客户总表", ["客户", "行业", "城市", "阶段", "负责人", { name: "年度合同额（万元）", type: "number" }],
      CUSTOMERS.map((c, i) => [c[0], c[1], c[2], c[3], pick(["周岚", "钟言", "叶航"], i), 40 + ((i * 37) % 260)]));
    const pdf = makePDF(["Qinglan Tech pricing guide 2026", "Discount approvals above 15 percent need the general manager"]);
    await create(common, { kind: "file", title: "报价指引 2026.pdf", bytes: Buffer.from(pdf).toString("base64") });
    log("全员空间：员工手册、OKR、客户总表、报价指引");
  }
  for (const dept of DEPTS) {
    const name = dept + "工作区";
    if (spaces.some((s) => s.name === name)) continue;
    const s = await must(owner, "POST", spacesPath, { name });
    const g = groups.find((x) => x.name === dept);
    let version = 1;
    await op(s, "access", { version: version++, subject: "g:" + g.id, role: "editor" });
    const lead = PEOPLE.find((p) => p[2] === dept && p[0] !== "owner" && tokenOf(p[0]));
    if (lead) await op(s, "access", { version: version++, subject: "u:" + lead[0], role: "admin" });
    for (let w = 0; w < 3; w++) {
      const date = ymd(monday - 7 * w);
      await create(s, { kind: "meeting", title: `${dept}周会纪要 ${date}`, text: deptMeeting(dept, date, w) });
    }
    await create(s, { kind: "note", title: `${dept}工作指引`, text: `## 适用范围\n${ORG_NAME} · ${dept}部\n\n## 规范\n${deptRule(dept)}\n` });
    const staff = PEOPLE.filter((p) => p[2] === dept).map((p) => p[1]);
    await table(s, `${dept}任务看板`, ["任务", "项目", "负责人", "状态", "截止日期"], Array.from({ length: 8 }, (_, i) =>
      [deptTask(dept, i), pick(PROJECTS, i), pick(staff, i), pick(["进行中", "待开始", "已完成", "阻塞"], i), ymd(3 + i * 2)]));
    await table(s, `${dept}工时登记`, ["工序", "负责人", { name: "计划工时", type: "number" }, { name: "实际工时", type: "number" },
      { name: "差额", type: "formula", formula: "{实际工时}-{计划工时}" }],
      ["准备", "执行", "复盘"].map((st, k) => [st, pick(staff, k), 10 + k * 6, 9 + k * 7]));
    log(`${name}：部门授权、周会纪要 ×3、工作指引、任务看板、工时登记`);
  }

  // 知识文档：财务流程、公司文化与制度、法务文本与模板、技术架构与原理（按标题去重）
  spaces = (await must(owner, "GET", spacesPath)).spaces;
  let legal = spaces.find((s) => s.name === "法务合规");
  if (!legal) {
    legal = await must(owner, "POST", spacesPath, { name: "法务合规" });
    let version = 1;
    for (const g of groups) await op(legal, "access", { version: version++, subject: "g:" + g.id, role: "reader" });
  }
  const titles = async (s) => new Set(((await call(owner, "GET", `${spacesPath}/${s.id}`)).data?.items ?? []).map((i) => i.title));
  const fill = async (s, docs, label) => {
    if (!s) return;
    const have = await titles(s);
    const fresh = docs.filter((d) => !have.has(d.title));
    for (const d of fresh) await create(s, { kind: "note", title: d.title, text: d.text });
    if (fresh.length) log(`${label}：${fresh.map((d) => d.title).join("、")}`);
    return have;
  };
  const byName = (n) => spaces.find((s) => s.name === n);
  const finance = byName("财务工作区");
  const financeHave = await fill(finance, FINANCE, "财务工作区知识");
  if (finance && !financeHave.has(APPROVAL_TABLE.title)) await table(finance, APPROVAL_TABLE.title, APPROVAL_TABLE.fields, APPROVAL_TABLE.rows);
  await fill(common, CULTURE, "全员空间制度");
  await fill(legal, LEGAL, "法务合规");
  await fill(byName("研发工作区"), TECH, "研发工作区技术文档");
  // 批量知识文档（seed-knowledge-gen.mjs 生成好的文件，缺的跳过）
  const batch = new Map();
  for (const t of TOPICS) {
    if (!existsSync(fileOf(t))) continue;
    if (!batch.has(t.space)) batch.set(t.space, []);
    batch.get(t.space).push({ title: t.title, text: readFileSync(fileOf(t), "utf8") });
  }
  for (const [name, docs] of batch) {
    const s = name === "全员空间" ? common : byName(name);
    const have = await titles(s);
    const fresh = docs.filter((d) => !have.has(d.title));
    for (const d of fresh) await create(s, { kind: "note", title: d.title, text: d.text });
    if (fresh.length) log(`${name}：批量知识文档 ${fresh.length} 篇`);
  }
  return org;
}

function deptRule(dept) {
  return {
    产品: "试点反馈去掉客户姓名后再提交产品负责人。",
    研发: "移动端和桌面端回归全部通过后才能灰度。",
    交付: "现场签字单和带日期的验收清单一同归档。",
    销售: "报价单写明有效期和对应合同编号。",
    财务: "报销同时提交发票和审批记录。",
    运营: "培训排期确定后提前三天在内部公告栏公示。",
  }[dept];
}

// MARK: 个人库：笔记、待办、日程、表格、附件

async function seedPersonal(person, index) {
  const [uid, name, dept, title] = person;
  const token = tokenOf(uid);
  if (!token) return;
  const existing = await call(token, "GET", "/api/notes/file?path=" + encodeURIComponent("关于我.md"));
  if (existing.status === 200) { log(`${name}：个人库已有数据，跳过`); return; }
  const put = async (path, content) => {
    const r = await call(token, "PUT", "/api/notes/file", { path, content, baseRev: 0 });
    if (r.status >= 300 && r.status !== 409) throw new Error(`PUT ${path} → ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  };
  const colleagues = PEOPLE.filter((p) => p[0] !== uid);
  const project = pick(PROJECTS, index);

  // 日记：最近两周的工作日
  for (let d = -13; d <= 0; d++) {
    const date = ymd(d);
    const wd = new Date(date + "T12:00:00+08:00").getDay();
    if (wd === 0 || wd === 6) continue;
    const peer = pick(colleagues, index + d)[1];
    await put(`日记/${date}.md`, [
      `# ${date}`, "", "## 随手记",
      `- 上午和${peer}对了一下 [[${project}]] 的进度，${pick(["接口联调还差两个", "验收清单要补签字页", "客户想提前一周上线", "预算需要再复核一次"], d + index)}。`,
      `- ${pick(["下午整理了周报素材", "回复了客户的三封邮件", "参加了部门周会", "看了一遍竞品的新版本"], d)}。`,
      d > -3 ? `- [ ] ${pick(["给" + peer + "回电话", "把会议纪要发给项目组", "确认下周出差行程"], d)} 📅 ${ymd(d + 2)}` : "",
      "", `#${dept} #项目/${project}`,
    ].filter((l) => l !== undefined).join("\n"));
  }
  // 项目笔记、会议记录、人、组织
  for (const [k, p] of PROJECTS.entries()) {
    if (k > 1 && index % 2) continue;
    await put(`项目/${p}.md`, projectNote(p, name, dept, colleagues, k));
  }
  for (let m = 0; m < 3; m++) {
    const date = ymd(monday - 7 * m + 1);
    await put(`会议/${date} ${project}例会.md`, meetingNote(project, date, name, colleagues, m));
  }
  for (const c of colleagues.slice(index % 4, index % 4 + 4)) {
    await put(`人/${c[1]}.md`, `---\ntype: 人\n公司: ${ORG_NAME}\n部门: ${c[2]}\n职位: ${c[3]}\n---\n# ${c[1]}\n\n${c[2]}部${c[3]}。上次一起处理的是 [[${pick(PROJECTS, c[1].length)}]]。\n`);
  }
  for (const c of CUSTOMERS.slice(index % 6, index % 6 + 3)) {
    await put(`组织/${c[0]}.md`, `---\ntype: 组织\n行业: ${c[1]}\n城市: ${c[2]}\n阶段: ${c[3]}\n---\n# ${c[0]}\n\n${c[2]}的${c[1]}客户，目前在${c[3]}阶段。\n\n- 关键联系人：${pick(["王总", "刘经理", "孙主任", "何总监"], c[0].length)}\n- 下一步：${pick(["安排现场演示", "发正式报价", "准备试点方案", "回访满意度"], index)}\n`);
  }
  // 待办清单（Obsidian Tasks 写法：📅 到期、⏫ 优先级、🔁 重复、✅ 完成）
  await put("待办.md", todoList(name, project, colleagues, index));
  // 读书笔记、灵感
  await put(`灵感/${pick(["客户成功的三个指标", "把验收清单做成模板", "培训视频分段录制", "报价单自动校验"], index)}.md`,
    `# 想法\n\n${pick(["每个项目结束后做 30 分钟复盘，记下一个能复用的做法。", "验收清单按行业做模板，交付经理只填差异项。", "新员工培训录成 5 分钟一段的短视频，配测验。", "报价单提交前自动检查有效期和合同编号。"], index)}\n\n#灵感\n`);

  // 个人表格
  const tables = await must(token, "GET", "/api/tables");
  const tlist = tables.tables ?? tables;
  if (!JSON.stringify(tlist).includes("本月开支")) {
    const t = await must(token, "POST", "/api/tables", { name: "本月开支", columns: [
      { name: "日期", type: "text" }, { name: "事项", type: "text" }, { name: "金额", type: "number" },
      { name: "类别", type: "text" }, { name: "已报销", type: "text" }] });
    await must(token, "POST", `/api/tables/${t.id}/rows`, { rows: Array.from({ length: 14 }, (_, i) => ({
      日期: ymd(-i * 2), 事项: pick(["高铁票", "客户午餐", "打车", "酒店", "办公用品", "快递"], i + index),
      金额: 30 + ((i * 53 + index * 17) % 900), 类别: pick(["差旅", "招待", "交通", "办公"], i), 已报销: i % 3 ? "否" : "是" })) });
  }

  // 附件：一张图片、一个 PDF
  await must(token, "PUT", "/api/notes/blob?path=" + encodeURIComponent("附件/白板照片.png"), makeNoisePNG(60), { raw: true, type: "image/png" });
  await must(token, "PUT", "/api/notes/blob?path=" + encodeURIComponent(`附件/${project}方案.pdf`),
    makePDF([`${project} proposal`, "Scope, milestones and acceptance criteria"]), { raw: true, type: "application/pdf" });

  // 日程：每周例会（重复）、一对一、客户拜访、全天出差、培训；带提醒
  const events = [
    { title: `${dept}周会`, start: at(monday, 10), end: at(monday, 11), rrule: "FREQ=WEEKLY;BYDAY=MO", reminder: 10, location: "3 楼大会议室" },
    { title: `${project}例会`, start: at(monday + 1, 15), end: at(monday + 1, 16), rrule: "FREQ=WEEKLY;BYDAY=TU", reminder: 15, location: "线上会议" },
    { title: `和${pick(colleagues, index)[1]}一对一`, start: at(2, 14, 30), end: at(2, 15), reminder: 5 },
    { title: `拜访${pick(CUSTOMERS, index)[0]}`, start: at(3, 9, 30), end: at(3, 11, 30), reminder: 60, location: pick(CUSTOMERS, index)[2],
      description: "带上最新报价和试点方案。" },
    { title: "季度复盘", start: at(9, 14), end: at(9, 17), reminder: 30, location: "总部 5 楼" },
    { title: `出差：${pick(CUSTOMERS, index + 3)[2]}`, allDay: true, startDate: ymd(12), endDate: ymd(14) },
    { title: "新员工培训（讲师）", start: at(-2, 16), end: at(-2, 17) },
    { title: "月度经营会", start: at(monday + 4, 9), end: at(monday + 4, 10), rrule: "FREQ=MONTHLY", reminder: 15 },
  ];
  const have = JSON.stringify((await call(token, "GET", `/api/calendar/events?from=${at(-30, 0)}&to=${at(60, 0)}&tz=${encodeURIComponent(TZ)}`)).data);
  for (const e of events) if (!have.includes(JSON.stringify(e.title))) await must(token, "POST", "/api/calendar/events", { calendar: "internal", tzid: TZ, ...e });
  // 最后写「关于我」：重复运行时有这一页就说明这个人的个人库已经造完
  await put("关于我.md", `---\ntype: 人\n部门: ${dept}\n职位: ${title}\n---\n# ${name}\n\n${ORG_NAME}${dept}部 · ${title}。主要跟进 [[${project}]]。\n`);
  log(`${name}：日记、项目、会议、人和组织、待办、表格、附件、${events.length} 个日程`);
}

// MARK: 和助理聊几句（用账号里配置的模型）

async function chat(uid, text) {
  const token = tokenOf(uid);
  const conv = crypto.randomUUID().toUpperCase();
  const message = { id: crypto.randomUUID().toUpperCase(), role: "user", text, toolCalls: [], isError: false, isNote: false, createdAt: Date.now() };
  await must(token, "POST", `/api/conversations/${conv}/send`, { message });
  const end = Date.now() + 180_000;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 2000));
    const c = (await call(token, "GET", `/api/conversations/${conv}`)).data;
    const reply = c?.messages?.findLast?.((m) => m.role === "assistant" && !m.isNote && m.text);
    if (!c?.run && reply) return { ok: !reply.isError, text: reply.text };
  }
  return { ok: false, text: "等待回复超时" };
}

// MARK: 文本

function handbook() {
  return ["# 员工手册（2026 版）", "", "## 工作时间", "工作日 9:30–18:30，午休 12:00–13:30。每周三下午为无会议时间。", "",
    "## 报销", "差旅和招待费用当月提交，发票和审批记录缺一不可。单笔超过 5000 元需要部门负责人和财务主管双签。", "",
    "## 信息安全", "客户资料只存放在企业知识库，不得转存到个人网盘。对外发送合同前确认收件人。", "",
    "## 请假", "年假提前 3 个工作日在系统里申请；病假当天告知直属主管。", ""].join("\n");
}
function okr() {
  return ["# 季度目标 OKR", "", "## O1 把试点客户转成正式签约", "- KR1 青岚试点、云杉交付两个项目按期验收", "- KR2 试点转签约率达到 60%", "",
    "## O2 交付效率提升 20%", "- KR1 验收清单模板覆盖 5 个行业", "- KR2 平均交付周期从 45 天降到 36 天", "",
    "## O3 新员工 30 天上手", "- KR1 培训视频全部上线", "- KR2 新员工首月满意度 ≥ 4.5", ""].join("\n");
}
function deptMeeting(dept, date, w) {
  const staff = PEOPLE.filter((p) => p[2] === dept).map((p) => p[1]);
  return [`# ${dept}周会 ${date}`, "", `参会：${staff.join("、")}`, "", "## 上周进展",
    `- ${pick(PROJECTS, w)}：${pick(["完成第二轮联调", "签字单已归档", "客户确认了上线时间", "预算复核通过"], w)}`,
    `- ${pick(PROJECTS, w + 1)}：${pick(["测试发现 3 个问题，已修复 2 个", "等待客户提供测试数据", "培训排期已公示"], w)}`, "",
    "## 本周计划", `- ${deptTask(dept, w)}`, `- ${deptTask(dept, w + 3)}`, "",
    "## 风险", `- ${pick(["关键接口文档未更新", "客户方联系人变动", "现场环境网络受限"], w)}，负责人 ${pick(staff, w)}`, ""].join("\n");
}
function deptTask(dept, i) {
  const t = {
    产品: ["整理试点反馈", "更新需求文档", "评审交互稿", "竞品分析", "确定下一版范围"],
    研发: ["修复同步冲突", "接口性能优化", "移动端回归测试", "升级依赖", "补单元测试"],
    交付: ["现场验收", "编写实施手册", "客户培训", "收集签字单", "环境巡检"],
    销售: ["报价复核", "合同评审", "客户拜访", "整理商机", "续约跟进"],
    财务: ["费用报销审核", "月度结账", "开具发票", "预算复核", "回款对账"],
    运营: ["培训排期", "内部公告", "满意度回访", "活动筹备", "知识库整理"],
  }[dept] ?? ["整理资料"];
  return pick(t, i);
}
function projectNote(p, name, dept, colleagues, k) {
  return [`---\ntype: 项目\n状态: ${pick(["进行中", "验收中", "规划中", "进行中"], k)}\n负责人: ${name}\n---`, `# ${p}`, "",
    "## 背景", `${pick(CUSTOMERS, k)[0]}希望在下季度前完成${pick(["系统升级", "试点上线", "数据迁移", "移动端接入"], k)}。`, "",
    "## 里程碑", `- ${ymd(-20 + k)} 启动会`, `- ${ymd(5 + k * 3)} 联调完成`, `- ${ymd(20 + k * 4)} 验收`, "",
    "## 相关的人", colleagues.slice(k, k + 3).map((c) => `- [[${c[1]}]]（${c[2]}）`).join("\n"), "",
    "## 待办", `- [ ] 和客户确认验收标准 📅 ${ymd(4 + k)} ⏫`, `- [ ] 更新项目计划 📅 ${ymd(2 + k)}`,
    `- [x] 启动会纪要归档 ✅ ${ymd(-18 + k)}`, "", `#项目/${p} #${dept}`, ""].join("\n");
}
function meetingNote(project, date, name, colleagues, m) {
  const att = colleagues.slice(m, m + 3).map((c) => c[1]);
  return [`---\ntype: 会议\n日期: ${date}\n参会: ${[name, ...att].join("、")}\n---`, `# ${project}例会 ${date}`, "",
    "## 讨论", `- ${pick(["上线时间是否提前", "测试环境资源不够", "客户新增两个报表需求", "验收标准细化"], m)}`,
    `- ${att[0]}：${pick(["建议分两批上线", "需要再申请一台服务器", "报表需求放到二期", "按行业模板补充清单"], m)}`, "",
    "## 结论", `- ${pick(["分两批上线，第一批下周三", "先用现有资源，下周再评估", "二期再做报表", "清单模板本周内更新"], m)}`, "",
    "## 行动项", `- [ ] ${att[1]} 更新计划 📅 ${ymd(m === 0 ? 2 : -3)}`, `- [ ] ${name} 同步客户 📅 ${ymd(m === 0 ? 1 : -4)}`, ""].join("\n");
}
function todoList(name, project, colleagues, i) {
  return ["# 待办", "", "## 本周",
    `- [ ] 提交 ${project} 周报 📅 ${ymd(1)} ⏫`,
    `- [ ] 回复${pick(CUSTOMERS, i)[0]}的报价问题 📅 ${ymd(0)} 🔺`,
    `- [ ] 和${pick(colleagues, i + 1)[1]}确认培训时间 📅 ${ymd(3)}`,
    `- [ ] 报销上周差旅 📅 ${ymd(-1)}`,
    `- [ ] 每周五整理下周计划 🔁 every week on Friday 📅 ${ymd(monday + 4)}`,
    "", "## 以后", "- [ ] 读完《高效能交付》第 5 章", "- [ ] 整理常用回复模板 🔽",
    "", "## 已完成", `- [x] 更新个人资料 ✅ ${ymd(-5)}`, `- [x] 参加季度启动会 ✅ ${ymd(-9)}`, ""].join("\n");
}

// MARK: 主流程

const me = await must(TOKENS.owner, "GET", "/api/me");
log("服务器", BASE, "所有者", me.userId);
const cfg = (await must(TOKENS.owner, "GET", "/api/config")).config;
log("所有者的模型服务：", cfg.providers.map((p) => `${p.name}（${p.baseURL}，${p.model}）`).join("；") || "（没有）");
const org = await seedOrg();
for (const [i, p] of PEOPLE.entries()) await seedPersonal(p, i);
if (CHAT) {
  const questions = [
    ["owner", "看一下我日历和待办，帮我列出今天和明天最要紧的三件事。"],
    ["lin.xia", "根据我最近两周的日记，总结一下产品方面的主要进展和风险，控制在 150 字以内。"],
    ["ye.hang", "下周有哪些日程？哪些需要提前准备材料？"],
    ["ji.he", "交付验收要归档哪些材料？查一下企业资料"],
  ];
  for (const [uid, q] of questions) {
    if (!tokenOf(uid)) continue;
    const r = await chat(uid, q);
    log(`对话（${uid}）${r.ok ? "" : "失败："}`, r.text.replace(/\s+/g, " ").slice(0, 160));
  }
}
log("完成。组织", org.id, "，用户", PEOPLE.filter((p) => tokenOf(p[0])).length, "个");
