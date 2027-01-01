import assert from "node:assert/strict";
import { test } from "node:test";
import { publicLinks } from "../src/shares";
import type { Env } from "../src/types";
import { newMessage } from "../src/protocol";
import {
  authorName,
  chatContent,
  extractMarkdownCover,
  extractMarkdownImageTargets,
  noteContent,
  shareExcerpt,
  shareKeyFromUrl,
  shareText,
} from "../src/shareContent";
import { detectImageMime, injectOgMeta, OG_HEIGHT, OG_WIDTH, parsePngDimensions, renderServerOgCardPng } from "../src/ogCard";
import {
  extractSiteFrontmatter,
  inSiteFolder,
  isSiteHomePath,
  resolveSiteContentLinks,
  siteNoteContent,
  siteExcerpt,
  validSiteHandle,
} from "../src/siteContent";

test("笔记公开正文隐藏内部批注和双链路径，代码保留原文", () => {
  assert.equal(noteContent("文档", "可见 %%批注含 `代码` 与内容%% 结尾").blocks[0].text, "可见  结尾");
  const body = "计划 %%内部\n评语%% [[资料/方案|摘要]] [[资料/手册]]\n\n`%%字面%%`";
  assert.equal(noteContent("文档", body).blocks[0].text, "计划  摘要 手册\n\n`%%字面%%`");
});

test("分享只保留可见正文，删除隐藏的地址、引用、属性和查询", () => {
  const body = [
    "---", "secret: 1", "---", "[正文](https://secret.example \"secret\")", "![图](secret.png)",
    "[链接][secret]", "", "[secret]: /secret", "", "<!--secret-->", "", "<img src='secret'>", "",
    "- ~~~tasks", "  secret", "  ~~~", "", "> ```calendar", "> secret", "> ```", "", "```pages", "secret",
  ].join("\n");
  const text = noteContent("分享", body).blocks[0].text;
  assert.match(text, /正文/);
  assert.doesNotMatch(text, /secret/);
  assert.equal(text.match(/动态内容已隐藏/g)?.length, 3);
  const code = "```js\nlet example = '[ok](example)';\n```";
  assert.equal(shareText(code), code);
});

test("对话快照忽略工具、错误、思考、系统提示、设备信息和笔记上下文", () => {
  const c = chatContent("对话", [
    newMessage("user", { text: "问题", contextBlock: "secret", deviceId: "secret" }),
    newMessage("assistant", { text: "", reasoning: "secret" }),
    newMessage("tool", { text: "secret" }),
    newMessage("assistant", { isError: true, text: "secret" }),
    newMessage("assistant", { isNote: true, text: "secret" }),
    newMessage("assistant", { text: "答复", reasoning: "secret", anthropicContent: "secret" }),
  ]);
  assert.deepEqual(c.blocks, [{ role: "user", text: "问题" }, { role: "assistant", text: "答复" }]);
});

test("私有化部署和默认组织关闭公开分享，显式开关优先", () => {
  assert.equal(publicLinks({} as Env), true);
  assert.equal(publicLinks({ ALLOW_PUBLIC_LINKS: "0" } as Env), false);
  assert.equal(publicLinks({ SELFHOSTED: "1" } as Env), false);
  assert.equal(publicLinks({ DEFAULT_ORG: "示例" } as Env), false);
  assert.equal(publicLinks({ SELFHOSTED: "1", ALLOW_PUBLIC_LINKS: "1" } as Env), true);
});

test("作者只显示公开名称", () => {
  assert.equal(authorName({ name: "  小林  " }), "小林");
  assert.equal(authorName({ name: "lin@example.org" }), null);
  assert.equal(authorName({ name: "user123", userId: "user123" }), null);
});

test("从 Markdown 显式提取封面图，不自动泄露普通正文图片或非法协议", () => {
  assert.deepEqual(
    extractMarkdownCover("---\ncover: \"![[assets/hero.png]]\"\n---\n正文"),
    { kind: "vault", target: "assets/hero.png" },
  );
  assert.deepEqual(
    extractMarkdownCover("---\nog_image: https://cdn.example.com/banner.jpg\n---\n正文"),
    { kind: "url", url: "https://cdn.example.com/banner.jpg" },
  );
  assert.equal(extractMarkdownCover("---\ncover: javascript:alert(1)\n---\n正文"), null);
  assert.equal(extractMarkdownCover("---\ncover: http://insecure.example/a.png\n---\n正文"), null);
  assert.deepEqual(
    extractMarkdownCover("导语\n\n![[walk.webp|封面]]\n\n![普通图](other.png)"),
    { kind: "vault", target: "walk.webp" },
  );
  assert.deepEqual(
    extractMarkdownCover("导语\n\n![cover](banner.jpg)"),
    { kind: "vault", target: "./banner.jpg" },
  );
  // 普通正文图片、代码块和批注中的内容不自动作为封面
  assert.equal(extractMarkdownCover("![照片](https://invalid.example/private.png)\n```md\n![cover](x.png)\n```\n%%![[y.png|cover]]%%"), null);
  assert.deepEqual(
    extractMarkdownImageTargets("---\ncover: hero.png\n---\n![图](sub/pic.jpg)\n![外链](https://example.com/a.png)"),
    ["hero.png", "./sub/pic.jpg"],
  );
});

test("摘要提取去除重复标题与 Markdown 语法并按长度截断", () => {
  const content = noteContent("周末漫步", "# 周末漫步\n\n周六早上九点，在**老桥南边**的咖啡馆碰面。\n\n- 沿河走到旧码头\n- 去书店挑一本书");
  const excerpt = shareExcerpt(content, 30);
  assert.ok(!excerpt.includes("周末漫步"));
  assert.ok(excerpt.startsWith("周六早上九点，在老桥南边的咖啡馆碰面。"));
  assert.ok(excerpt.endsWith("…"));
  assert.ok(Array.from(excerpt).length <= 30);
});

test("分享链接解析同时支持 /l/<key> 与旧版 /l/#<key>", () => {
  const key = "a".repeat(64) + "." + "b".repeat(43);
  assert.equal(shareKeyFromUrl("https://app.ardelva.com/l/" + key), key);
  assert.equal(shareKeyFromUrl("https://app.ardelva.com/l/#" + key), key);
});

test("Open Graph 元标签安全转义并注入 HTML", () => {
  const html = "<!doctype html><html><head><title>Ardelva</title></head><body></body></html>";
  const out = injectOgMeta(html, {
    title: '产品 "复盘" & <总结>',
    description: "第一段摘要\n第二行",
    url: "https://app.ardelva.com/l/test",
    image: "https://app.ardelva.com/l/og/test.png?v=1",
    imageWidth: OG_WIDTH,
    imageHeight: OG_HEIGHT,
    author: "小林",
    article: true,
  });
  assert.match(out, /<title>产品 "复盘" &amp; &lt;总结&gt; — Ardelva<\/title>/);
  assert.match(out, /property="og:title" content="产品 &quot;复盘&quot; &amp; &lt;总结&gt;"/);
  assert.match(out, /property="og:description" content="第一段摘要 第二行"/);
  assert.match(out, /property="og:image" content="https:\/\/app\.ardelva\.com\/l\/og\/test\.png\?v=1"/);
  assert.match(out, /name="twitter:card" content="summary_large_image"/);
});

test("服务端兜底生成的动态卡片是合法的 1200x630 PNG", async () => {
  const png = await renderServerOgCardPng({
    title: "Weekly Product Review 2026",
    excerpt: "Key metrics and architectural lessons.",
    author: "Alice",
    host: "app.ardelva.com",
  });
  assert.equal(detectImageMime(png), "image/png");
  assert.deepEqual(parsePngDimensions(png), { width: OG_WIDTH, height: OG_HEIGHT });
});

test("博客发布严格限定在 blog/（兼容 博客/）目录，识别 index.md 首页与 draft 刹车", () => {
  assert.equal(inSiteFolder("blog/hello.md", "blog"), true);
  assert.equal(inSiteFolder("博客/2026/记录.md", "blog"), true);
  assert.equal(inSiteFolder("日记/2026-12-31.md", "blog"), false);
  assert.equal(inSiteFolder("blog/../secret.md", "blog"), false);
  assert.equal(isSiteHomePath("blog/index.md", "blog"), true);
  assert.equal(isSiteHomePath("博客/INDEX.md", "blog"), true);
  assert.equal(isSiteHomePath("blog/sub/index.md", "blog"), false);

  const draftFm = extractSiteFrontmatter("blog/wip.md", "---\ntitle: 未完成\ndraft: true\nslug: custom-wip\n---\n内容", "blog");
  assert.equal(draftFm.draft, true);
  assert.equal(draftFm.title, "未完成");
  assert.equal(draftFm.slug, "custom-wip");

  for (const flag of ["draft: true # not ready", "draft: 'true'  # 编辑中", '"draft": TRUE # private']) {
    const commented = extractSiteFrontmatter(
      "blog/wip.md",
      `---\ntitle: "草稿 #1" # 内部标题\nslug: custom-commented # 保持短链\nsummary: 带注释的摘要 # 说明\ndate: 2026-12-30 # 日期\n${flag}\n---\n内容`,
      "blog",
    );
    assert.equal(commented.draft, true);
    assert.equal(commented.title, "草稿 #1");
    assert.equal(commented.slug, "custom-commented");
    assert.equal(commented.summary, "带注释的摘要");
    assert.equal(commented.date, "2026-12-30");
  }
  const ready = extractSiteFrontmatter(
    "blog/wip.md",
    "---\ntitle: 已就绪 # 准备发布\nslug: ready-post\ndraft: false # ready\n---\n内容",
    "blog",
  );
  assert.equal(ready.draft, false);
  assert.equal(ready.title, "已就绪");
  assert.equal(ready.slug, "ready-post");

  assert.equal(validSiteHandle("roccen-blog"), true);
  assert.equal(validSiteHandle("admin"), false);
  assert.equal(validSiteHandle("a--b"), false);
  assert.equal(validSiteHandle("ab"), false);
});

test("博客站内双链仅对当前公开目标生效，隐藏或越界目标自动降级为纯文本", () => {
  const snap = siteNoteContent("第一篇", "参考 [[第二篇|下篇]] 与 [[私密笔记]] 以及 `[[代码里]]`", (target) =>
    target === "第二篇" ? "note-2" : null,
  );
  assert.equal(siteExcerpt(snap, "", 6), "参考 下篇…");
  assert.doesNotMatch(siteExcerpt(snap), /ARDELVA|note-2/);
  const visible = resolveSiteContentLinks(snap, "/b/roccen", new Map([["note-2", "second-post"]]));
  assert.match(visible.blocks[0].text, /\[下篇\]\(\/b\/roccen\/second-post\)/);
  assert.ok(visible.blocks[0].text.includes("私密笔记"));
  assert.doesNotMatch(visible.blocks[0].text, /ardelva-site|ARDELVA_SITE_REF/);

  // 目标后来被设为隐藏或下架：无需重新发布当前文章，立即降级为纯文本
  const hidden = resolveSiteContentLinks(snap, "/b/roccen", new Map());
  assert.doesNotMatch(hidden.blocks[0].text, /\/b\/roccen\/second-post/);
  assert.ok(hidden.blocks[0].text.includes("下篇"));
});
