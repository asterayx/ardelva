// 流式 Markdown 分段渲染：切开渲染必须和整篇渲染一模一样（web/markdown/split.ts）
// 运行：npx tsx --test test/markdown-split.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { splitBlocks } from "../web/markdown/split";
import { preprocessMath } from "../web/markdown/math";
import { rehypeListNumbers } from "../web/markdown/listNumbers";
import { remarkWikiLinks } from "../web/markdown/wikilinks";

const html = (text: string) => renderToStaticMarkup(createElement(ReactMarkdown, {
  remarkPlugins: [remarkGfm, [remarkMath, { singleDollarTextMath: true }], remarkWikiLinks],
  rehypePlugins: [rehypeListNumbers],
}, text)).replace(/>\n+</g, "><").trim();

const pad = "这是一段用来凑长度的普通正文，说明背景和前因后果，没有任何特殊标记。".repeat(16);

const docs: Record<string, string> = {
  段落和标题: `# 季度回顾\n\n${pad}\n\n## 结论\n\n第一段结论。\n\n第二段结论，带 **加粗** 和 [[笔记链接]]。\n\n### 下一步\n\n继续跟进。`,
  代码块里有空行: `${pad}\n\n\`\`\`python\ndef f():\n    pass\n\n\n# 不是标题\n\nprint(1)\n\`\`\`\n\n代码之后的说明。\n\n~~~\n波浪线围栏\n\n里面有空行\n~~~\n\n结束。`,
  没关上的代码块: `${pad}\n\n前言\n\n\`\`\`js\nconst a = 1;\n\nconst b = 2;`,
  松散列表: `${pad}\n\n1. 第一项\n\n2. 第二项\n\n   第二项的延续段落\n\n3. 第三项\n\n列表后的段落。\n\n- 甲\n\n- 乙\n\n结尾。`,
  嵌套编号列表: `${pad}\n\n1. 一\n   1. 一之一\n   2. 一之二\n\n2. 二\n\n后记。`,
  引用和懒延续: `${pad}\n\n> 引用第一段\n\n> 引用第二段\n\n紧跟的段落。\n\n> 引用\n懒延续的一行\n\n结束。`,
  表格: `${pad}\n\n| 区域 | 完成率 |\n|---|---:|\n| 华东 | 113% |\n| 华北 | 99% |\n\n表后说明。\n\n另一段。`,
  公式块: `${pad}\n\n质能方程：\n\n$$\nE = mc^2\n\n\\int_0^1 x\\,dx\n$$\n\n行内 $a+b$ 也有。\n\n\\[\nx^2\n\\]\n\n结束。`,
  分隔线和Setext: `${pad}\n\n小节\n---\n\n正文一。\n\n---\n\n正文二。\n\n标题\n===\n\n正文三。`,
  缩进代码: `${pad}\n\n说明：\n\n    indented code\n\n    more code\n\n之后。`,
  引用式链接: `${pad}\n\n见 [文档][doc]。\n\n另一段。\n\n[doc]: https://example.com/doc`,
  脚注: `${pad}\n\n这里有脚注[^1]。\n\n另一段。\n\n[^1]: 脚注内容。`,
  任务列表和删除线: `${pad}\n\n- [x] 完成\n- [ ] 未完成\n\n~~作废~~ 的内容。\n\n最后。`,
  多个空行: `${pad}\n\n\n\n第一段。\n\n\n第二段。\n\n\n\n`,
  硬换行和强调跨行: `${pad}\n\n第一行  \n第二行\n\n*强调\n跨行*\n\n结束。`,
};

for (const [name, doc] of Object.entries(docs)) {
  test(`分段渲染和整篇渲染一致：${name}`, () => {
    const source = preprocessMath(doc);
    // 流式输出的每一个前缀也要一致（最后一段还没写完的样子）
    const cuts = new Set([source.length]);
    for (let n = 400; n < source.length; n += 37) cuts.add(n);
    for (const n of cuts) {
      const part = source.slice(0, n);
      assert.equal(splitBlocks(part).map(html).join(""), html(part), `前 ${n} 个字`);
    }
  });
}

test("确实切开了：前面的段落在后面继续输出时保持不变", () => {
  const a = splitBlocks(preprocessMath(docs.段落和标题));
  assert.ok(a.length >= 5, String(a.length));
  const b = splitBlocks(preprocessMath(docs.段落和标题 + "\n\n新增的一段还在输出"));
  assert.deepEqual(b.slice(0, a.length - 1), a.slice(0, -1));
  // 短文不切；有引用式链接、脚注的整篇不切
  assert.equal(splitBlocks("短文\n\n第二段").length, 1);
  assert.equal(splitBlocks(preprocessMath(docs.引用式链接)).length, 1);
  assert.equal(splitBlocks(preprocessMath(docs.脚注)).length, 1);
});

test("随机拼接各种块：切开和整篇仍然一致", () => {
  const pieces = [
    "普通段落，带 `行内代码` 和 **加粗**。", "## 小标题", "- 列表甲\n- 列表乙", "1. 一\n2. 二\n\n   延续", "> 引用\n> 第二行",
    "```ts\nconst x = 1;\n\nconst y = 2;\n```", "| a | b |\n|---|---|\n| 1 | 2 |", "$$\nx^2\n\ny^2\n$$", "---", "    缩进代码",
    "行一\n行二", "- [ ] 待办", "<div>不渲染的 HTML</div>", "标题\n===", "* 星号列表\n\n  延续段", "最后一段\n懒延续", "#不是标题", "+ 加号列表",
    "```\n没有语言\n```", "~~~md\n# 围栏里的标题\n\n- 围栏里的列表\n~~~", "**只有加粗**", "1) 括号编号", "\\[\na+b\n\\]",
  ];
  let seed = 20261216;
  const rand = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 300; round++) {
    const doc = pad + "\n\n" + Array.from({ length: 4 + rand(8) }, () => pieces[rand(pieces.length)]).join(rand(4) ? "\n\n" : "\n\n\n");
    const source = preprocessMath(doc);
    for (const n of [source.length, source.length - rand(40), 560 + rand(Math.max(1, source.length - 560))]) {
      const part = source.slice(0, n);
      assert.equal(splitBlocks(part).map(html).join(""), html(part), JSON.stringify(part.slice(540)));
    }
  }
});
