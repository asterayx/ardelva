// 企业知识库的召回与权限验证：几个测试账号各问一组问题（问法避开标题里的词），检查
// 有权看的文档排在第几、无权看的空间有没有出现在来源里。数据来自 seed-data.mjs。
// 会产生知识库问答记录，只对测试服务器运行。
//
//   SEED_BASE=https://home.ardelva.com SEED_TOKENS=~/ardelva-home/seed-tokens.json node test/knowledge-probe.mjs
//   PROBE_USERS=lu.ming,li.si PROBE_OUT=result.json …
import { readFileSync, writeFileSync } from "node:fs";

const BASE = (process.env.SEED_BASE || "http://127.0.0.1:8787").replace(/\/$/, "");
const tok = JSON.parse(readFileSync(process.env.SEED_TOKENS, "utf8"));
const tokenOf = (u) => (u === "owner" ? tok.owner : tok.users[u]);
async function api(u, method, path, body) {
  const headers = { authorization: "Bearer " + tokenOf(u), "x-ardelva": "1", ...(body ? { "content-type": "application/json" } : {}) };
  const r = await fetch(BASE + "/api" + path, { method, headers, body: body && JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, data: JSON.parse(text) }; } catch { return { status: r.status, data: text }; }
}
const O = (await api("owner", "GET", "/orgs")).data.orgs.find((o) => o.name === "青岚科技")?.id;
if (!O) throw new Error("没有找到「青岚科技」，先运行 seed-data.mjs");
const CASES = [
  // [问题, 期望命中的文档标题, 所在空间]（问法刻意避开标题里的词）
  ["一个消费者实例挂掉后，它原来负责的分区是怎么交给组里其他实例的？", "消息与流/Kafka 消费者组与分区再均衡", "研发工作区"],
  ["消息被处理了但位点没来得及提交就宕机了，会出现什么情况，怎么兜底？", "消息与流/Kafka 位点提交与重复消费", "研发工作区"],
  ["恶意网站诱导已登录的用户在我们系统里发起转账，后端怎么拦？", "安全/CSRF 原理与防护", "研发工作区"],
  ["百万条向量里找最相似的几条，有哪些近似算法，怎么权衡召回和延迟？", "AI/向量检索与 ANN 索引", "研发工作区"],
  ["三台节点里怎么选出唯一的主节点，主挂了日志怎么保证不丢？", "分布式/Raft 共识算法", "研发工作区"],
  ["Pod 被 OOMKilled，内存的 requests 和 limits 应该怎么设？", "云原生/Pod 调度与资源管理", "研发工作区"],
  ["页面首屏最大的那张图出来太慢，用什么指标衡量，阈值多少？", "前端/Web 性能指标 LCP、INP、CLS", "研发工作区"],
  ["给大表加字段又不能停服，应该分几步做？", "数据库/Schema 迁移最佳实践", "研发工作区"],
  ["用户密码在库里应该怎么存，用什么算法和参数？", "安全/密码存储：Argon2 与 bcrypt", "研发工作区"],
  ["出差住酒店一线城市每晚最多能报多少钱？", "差旅标准与审批", "财务工作区"],
  ["员工借了备用金多久必须冲账，离职时没还怎么办？", "员工借款与备用金管理", "财务工作区"],
  ["客户欠款超过多少天要升级催收，坏账怎么核销？", "应收账款管理与催收流程", "财务工作区"],
  ["给客户报价时打到八折需要谁批准？", "报价与折扣审批规则", "销售工作区"],
  ["两个代理商报了同一个客户，商机归谁？", "渠道合作伙伴管理办法", "销售工作区"],
  ["客户在实施中途要加功能，合同和工期怎么处理？", "变更请求管理", "交付工作区"],
  ["最高级别的故障工单要求多久响应？", "工单分级与服务响应规范", "运营工作区"],
  ["一堆需求同时提上来，用什么方法排先后？", "需求管理与优先级评估", "产品工作区"],
  ["合同要盖公章需要走什么流程？", "合同审批与用印流程", "法务合规"],
  ["宣传材料里能不能写「行业第一」「最好」这种词？", "广告与营销合规要点", "法务合规"],
  ["在家办公期间要求几点在线，开会要开摄像头吗？", "远程办公指南", "全员空间"],
  ["从高级工程师升到专家要满足什么条件，一年评几次？", "职级与晋升体系", "全员空间"],
  ["公司给员工买了哪些补充医疗保险，体检怎么安排？", "员工福利与补充保险说明", "全员空间"],
];
const USERS = (process.env.PROBE_USERS || "lu.ming,zhong.yan,li.si,tang.wei,owner").split(",");
const out = [];
let leaks = 0, hit1 = 0, hitAny = 0, entitledN = 0, blocked = 0, blockedOK = 0;
for (const u of USERS) {
  const sp = (await api(u, "GET", `/o/${O}/spaces`)).data.spaces;
  const visible = new Set(sp.map((s) => s.name));
  const common = sp.find((s) => s.category === "common").id;
  for (const [q, title, space] of CASES) {
    const t0 = Date.now();
    const r = await api(u, "POST", `/o/${O}/spaces/${common}/knowledge/${common}`, { text: q, scope: "current", rooms: [] });
    const ms = Date.now() - t0;
    const src = r.data?.sources ?? [];
    const leak = src.filter((s) => !visible.has(s.room));
    leaks += leak.length;
    const rank = src.findIndex((s) => s.title === title);
    const entitled = visible.has(space);
    if (entitled) { entitledN++; if (rank === 0) hit1++; if (rank >= 0) hitAny++; }
    else { blocked++; if (rank < 0) blockedOK++; }
    const row = { u, q, title, space, entitled, status: r.status, ms, rank, sources: src.length, top: src.slice(0, 3).map((s) => s.room + "/" + s.title),
      leak: leak.map((s) => s.room + "/" + s.title), methods: r.data?.methods, answer: r.data?.answer ?? r.data };
    out.push(row);
    console.log(`${u.padEnd(9)} ${entitled ? "有权" : "无权"} rank=${rank} 来源${src.length} ${(ms / 1000).toFixed(0)}s ${r.status} ${title}${leak.length ? " 泄漏:" + row.leak : ""}  top1=${row.top[0] ?? "-"}`);
  }
}
const summary = { entitledN, hit1, hitAny, blocked, blockedOK, leaks };
console.log(summary);
if (process.env.PROBE_OUT) writeFileSync(process.env.PROBE_OUT, JSON.stringify({ summary, out }, null, 1));
if (leaks || blockedOK < blocked || hitAny < entitledN) process.exitCode = 1;
