// 生成企业库的批量知识文档（题目在 seed-knowledge-topics.mjs），写到 test/fixtures/knowledge/<空间>/<标题>.md。
// 已有的文件跳过，所以可以中断后重跑。生成好的文件提交到仓库，seed-data.mjs 只读文件，不调用模型。
//
//   node test/seed-knowledge-gen.mjs            # 默认 https://tg.ardelva.ai/v1，不需要密钥
//   GEN_BASE=… GEN_MODEL=… GEN_KEY=… GEN_CONCURRENCY=4 node test/seed-knowledge-gen.mjs

import { mkdir, writeFile, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOPICS } from "./seed-knowledge-topics.mjs";

const BASE = (process.env.GEN_BASE || "https://tg.ardelva.ai/v1").replace(/\/$/, "");
const MODEL = process.env.GEN_MODEL || "nemochonk-flash-422b-a24b-preview";
const KEY = process.env.GEN_KEY || "";
const CONCURRENCY = Number(process.env.GEN_CONCURRENCY || 4);
export const KNOWLEDGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "knowledge");

export const fileOf = (t) => join(KNOWLEDGE_DIR, t.space, t.title.replaceAll("/", "-") + ".md");

const SYSTEM = `你是一家中型软件公司「青岚科技有限公司」的资深员工，为公司内部知识库撰写文档。
要求：
- 用简体中文，Markdown 格式，正文 1500 到 2500 字。
- 不要写一级标题（标题另外给出），直接从「## 」二级标题开始，可以用三级标题、列表、表格和代码块。
- 内容准确，依据业界公开的通用知识和最佳实践，用自己的话写，不照抄任何来源。
- 写得具体：给出数字、步骤、判断标准、示例；避免空话和套话。
- 公司、人名、金额都是虚构的；可以出现青岚科技的人物（周岚 总经理、林夏 产品负责人、陈澄 研发负责人、陆明 后端工程师、齐舟 移动端工程师、叶航 交付经理、钟言 大客户经理、李思 财务主管、赵欣 运营主管）。
- 不要写结束语、免责声明，也不要提到你是 AI。`;

const prompt = (t) => t.kind === "tech"
  ? `题目：${t.title.split("/").pop()}\n要点：${t.brief}\n\n写一篇技术知识文档：先讲清楚原理和关键概念，再讲常见问题和取舍，最后用一节「在青岚的实践」说明公司内部的约定（选型、参数、踩过的坑）。`
  : `题目：${t.title}\n要点：${t.brief}\n\n写一篇公司内部的制度或流程文档，写明适用范围、具体规定、流程步骤、责任人和时限，必要时用表格。`;

const DISCLAIMER = "\n\n> 本文为测试数据中的示例文本，依据公开的通用知识整理，不构成法律或财务意见。\n";

async function generate(t) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(BASE + "/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", ...(KEY ? { authorization: "Bearer " + KEY } : {}) },
        body: JSON.stringify({ model: MODEL, max_tokens: 9000, temperature: 0.7,
          messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt(t) }] }),
        signal: AbortSignal.timeout(300_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
      const j = await r.json();
      const c = j.choices?.[0];
      let text = (c?.message?.content ?? "").trim().replace(/^#\s[^\n]*\n+/, "");
      if (c?.finish_reason !== "stop" || text.length < 800) throw new Error(`finish=${c?.finish_reason} len=${text.length}`);
      if (t.space === "法务合规" || t.space === "财务工作区") text += DISCLAIMER;
      else text += "\n";
      return text;
    } catch (e) {
      if (attempt >= 4) throw e;
      console.warn(`  重试 ${t.title}（${e.message}）`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const exists = (p) => access(p).then(() => true, () => false);
  const todo = [];
  for (const t of TOPICS) if (!(await exists(fileOf(t)))) todo.push(t);
  console.log(`共 ${TOPICS.length} 篇，待生成 ${todo.length} 篇（${MODEL}）`);
  let done = 0, failed = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let t; (t = todo.shift()); ) {
      const t0 = Date.now();
      try {
        const text = await generate(t);
        await mkdir(dirname(fileOf(t)), { recursive: true });
        await writeFile(fileOf(t), text);
        console.log(`[${++done}] ${t.space} · ${t.title}  ${text.length} 字  ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      } catch (e) { failed++; console.error(`失败 ${t.title}：${e.message}`); }
    }
  }));
  console.log(`完成 ${done}，失败 ${failed}`);
  if (failed) process.exitCode = 1;
}
