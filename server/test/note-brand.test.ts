// 导出 PDF 用的品牌资料（src/notes/brand.ts）：知识库「品牌规范」页面解析成颜色、字体、Logo、页脚文字
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { brandFontIsSerif, brandFontStack, findBrandPage, hexColor, loadBrand, parseBrand, pickLogo } from "../src/notes/brand";
import { buildPrintJob, PRINT_ORIGIN } from "../src/notes/pdf";

const starter = (name: string) => readFileSync(new URL(`../src/skills/builtin/brand/starter/${name}`, import.meta.url), "utf8");
/// 模板填好：删掉第一行「这是模板」
const filledIn = (md: string) => md.split("\n").slice(2).join("\n");

test("还是模板时不加品牌", () => {
  assert.equal(parseBrand(starter("品牌规范.md")), null);
  assert.equal(parseBrand(starter("Brand Guidelines.md")), null);
  assert.equal(parseBrand("# 品牌规范\n\n还没写\n"), null);
});

test("填好的中文模板：12 个颜色、字体，没有 Logo、占位的页脚和公司名不算", () => {
  const b = parseBrand(filledIn(starter("品牌规范.md")))!;
  assert.ok(b);
  assert.equal(Object.keys(b.colors).length, 12);
  assert.equal(b.colors.dk1, "1F2328");
  assert.equal(b.colors.accent3, "E07A2E");
  assert.equal(b.colors.folHlink, "6B4E71");
  assert.deepEqual(b.fonts, { heading: { latin: "Georgia", cjk: "微软雅黑" }, body: { latin: "Calibri", cjk: "微软雅黑" } });
  assert.equal(b.logo, null);
  assert.equal(b.footer, null);
  assert.equal(b.company, null);
});

test("英文页面：Fonts 表的 Latin / CJK 列、Other 里的 Footer text 和 Company name", () => {
  const md = filledIn(starter("Brand Guidelines.md"))
    .replace("- Company name: (fill in)", "- Company name: Acme Industrial Ltd.")
    .replace(/- Footer text: .*/, "- Footer text: \"Confidential — internal use only\"");
  const b = parseBrand(md)!;
  assert.equal(b.colors.accent1, "1E3A5F");
  assert.deepEqual(b.fonts.heading, { latin: "Georgia", cjk: "Microsoft YaHei" });
  assert.equal(b.footer, "Confidential — internal use only");
  assert.equal(b.company, "Acme Industrial Ltd.");
});

test("只填了部分颜色、带 #、大小写和空格随意", () => {
  const b = parseBrand("# 品牌规范\n\n## 颜色\n\n| 槽位 | 用途 | 颜色 |\n|---|---|---|\n| DK2 | 标题 | #0a2540 |\n| accent1 |主色| `#FF6600` |\n| hlink | 链接 |  |\n| accent2 | 辅助 | 例如 3A7CA5 |\n")!;
  assert.deepEqual(b.colors, { dk2: "0A2540", accent1: "FF6600" });
  assert.deepEqual(b.fonts, {});
  assert.equal(hexColor("#abc"), "AABBCC");
  assert.equal(hexColor("blue"), null);
});

test("Logo：选浅色背景用的那个，解析成附件路径", () => {
  const paths = ["品牌/品牌规范.md", "品牌/logo-white.png", "附件/logo.png", "附件/其他.png", "品牌/横版 标志.svg"];
  const page = "# 品牌规范\n\n## 颜色\n\n| dk1 | 正文 | 111111 |\n\n## Logo\n\n- 文件：![[logo-white.png]] [[logo.png]]\n- 浅色背景用彩色 Logo。\n";
  assert.equal(parseBrand(page, paths, "品牌/品牌规范.md")!.logo, "附件/logo.png");
  // 只有白色版：用它
  assert.equal(parseBrand(page.replace(" [[logo.png]]", ""), paths, "品牌/品牌规范.md")!.logo, "品牌/logo-white.png");
  // Markdown 图片、URL 编码的路径
  assert.equal(parseBrand("## Logo\n\n![](品牌/%E6%A8%AA%E7%89%88%20%E6%A0%87%E5%BF%97.svg)\n", paths)!.logo, "品牌/横版 标志.svg");
  // 不在 Logo 一节，但名字带 logo
  assert.equal(parseBrand("# 品牌\n\n![[其他.png]]\n\n![[logo.png]]\n", paths)!.logo, "附件/logo.png");
  // 外部网址、找不到的附件不用
  assert.equal(parseBrand("## Logo\n\n![](https://example.com/logo.png) ![[nope.png]]\n\n## 颜色\n\n| dk1 | | 000000 |\n", paths)!.logo, null);
});

test("页脚文字：占位不算，填了的去掉引号", () => {
  const base = "## 颜色\n\n| dk1 | | 222222 |\n\n## 其他要求\n\n";
  assert.equal(parseBrand(base + "- 页脚文字：（例如「内部资料，请勿外传」；没有可以不填）\n")!.footer, null);
  assert.equal(parseBrand(base + "- 页脚文字：（填写）\n")!.footer, null);
  assert.equal(parseBrand(base + "- 页脚文字：例如「内部资料」\n")!.footer, null);
  assert.equal(parseBrand(base + "- 页脚文字：「内部资料，请勿外传」\n- 公司全称：华东机械股份有限公司\n")!.footer, "内部资料，请勿外传");
  assert.equal(parseBrand(base + "- **页脚文字**：保密\n")!.footer, "保密");
  // 只填了页脚也算
  assert.equal(parseBrand("## 其他要求\n\n- 页脚文字：仅供内部使用\n")!.footer, "仅供内部使用");
});

test("找品牌规范页面：任何文件夹、中英文名都行", () => {
  assert.equal(findBrandPage(["a.md", "公司/品牌规范.md", "附件/logo.png"]), "公司/品牌规范.md");
  assert.equal(findBrandPage(["Company/brand guidelines.md"]), "Company/brand guidelines.md");
  assert.equal(findBrandPage(["品牌规范.png", "a.md"]), null);
});

test("字体：别名、衬线判断", () => {
  assert.equal(brandFontStack({ latin: "Calibri", cjk: "微软雅黑" }), "'Calibri', '微软雅黑', 'Microsoft YaHei'");
  assert.equal(brandFontStack(undefined), "");
  assert.equal(brandFontIsSerif({ latin: "Georgia", cjk: "宋体" }), true);
  assert.equal(brandFontIsSerif({ latin: "Georgia", cjk: "微软雅黑" }), false);
  assert.equal(brandFontIsSerif({ latin: "Calibri" }), false);
});

test("loadBrand / buildPrintJob：品牌规范页面填好时带上品牌，Logo 写成任务文件", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9]);
  const brandMd = "# 品牌规范\n\n## 颜色\n\n| accent1 | 主色 | 1E3A5F |\n\n## Logo\n\n![[logo.png]]\n\n## 其他要求\n\n- 页脚文字：内部资料\n";
  const files: Record<string, string> = { "资料/品牌规范.md": brandMd, "a.md": "正文" };
  const src = {
    content: "正文", path: "a.md", updated: 1, today: "2026-12-07",
    paths: ["a.md", "资料/品牌规范.md", "资料/logo.png"],
    read: async (p: string) => files[p] ?? null,
    readBlob: async (p: string) => (p === "资料/logo.png" ? png : null),
  };
  const { job, files: out } = await buildPrintJob(src);
  assert.equal(job.brand?.logo, `${PRINT_ORIGIN}/_job/img-1.png`);
  assert.equal(job.brand?.footer, "内部资料");
  assert.deepEqual(job.brand?.colors, { accent1: "1E3A5F" });
  assert.deepEqual(out.map((f) => f.name), ["img-1.png"]);
  // 没有品牌规范页面、或者还是模板：没有 brand 字段
  const none = await buildPrintJob({ ...src, paths: ["a.md"] });
  assert.ok(!("brand" in none.job));
  files["资料/品牌规范.md"] = starter("品牌规范.md");
  assert.equal(await loadBrand(src.paths, src.read, async () => "x"), null);
});

test("品牌：保留了模板括号的真实内容照用；Light / Dark 两个版本都交给排版页按颜色挑", () => {
  const paths = ["品牌规范.md", "附件/Asterfusion_Logo_v2_Horizontal_Light.png", "附件/Asterfusion_Logo_v2_Horizontal_Dark.png",
    "附件/Asterfusion_Icon_v2_Light.png", "附件/Asterfusion_Icon_v2_Dark.png", "附件/logo-white.png"];
  const page = [
    "# 品牌规范", "", "## Logo", "",
    "- 文件：（将 `Asterfusion_Logo_Kit_v2.0` 中的 `Asterfusion_Logo_v2_Horizontal_Light.png` ![[Asterfusion_Icon_v2_Light.png]] ![[Asterfusion_Logo_v2_Horizontal_Light.png]]",
    "、 `Asterfusion_Logo_v2_Horizontal_Dark.png` ![[logo-white.png]] ![[Asterfusion_Logo_v2_Horizontal_Dark.png]] ![[Asterfusion_Icon_v2_Dark.png]]",
    "拖到这里作为附件）", "", "## 其他要求", "",
    "- 公司全称：（Asterfusion Open Networking）",
    "- 页脚文字：（Turnkey Solution of Enterprise AI Infra）",
    "- 文风：（例如「简洁」）",
  ].join("\n");
  const b = parseBrand(page, paths, "品牌规范.md")!;
  assert.equal(b.footer, "Turnkey Solution of Enterprise AI Infra");
  assert.equal(b.company, "Asterfusion Open Networking");
  // 完整 Logo（按页面顺序）→ 独立图标 → 名字写明白色的
  assert.deepEqual(b.logoRanks, [0, 0, 1, 1, 2]);
  assert.deepEqual(b.logos, ["附件/Asterfusion_Logo_v2_Horizontal_Light.png", "附件/Asterfusion_Logo_v2_Horizontal_Dark.png",
    "附件/Asterfusion_Icon_v2_Light.png", "附件/Asterfusion_Icon_v2_Dark.png", "附件/logo-white.png"]);
  // 括号里是模板提示的仍算没填
  assert.equal(parseBrand("## 其他要求\n\n- 页脚文字：（例如「内部资料，请勿外传」；没有可以不填）\n\n| dk1 | | 000000 |\n")!.footer, null);
});

test("品牌：pickLogo 同类里挑最深的，白色版和打不开的不用，完整 Logo 优先于图标", async () => {
  const lum: Record<string, number | null | undefined> = { white: 0.97, whiteWithIcon: 0.74, broken: null, blue: 0.3, icon: 0.1, unknown: undefined };
  const pick = (xs: string[], ranks: number[] = []) => pickLogo(xs, ranks, async (u) => lum[u]);
  assert.equal(await pick(["whiteWithIcon", "blue"]), "blue");
  assert.equal(await pick(["white", "broken", "blue"]), "blue");
  assert.equal(await pick(["white"]), null);
  assert.equal(await pick(["blue", "icon"], [0, 1]), "blue");
  assert.equal(await pick(["white", "icon"], [0, 1]), "icon");
  assert.equal(await pick(["unknown", "blue"]), "blue");
  assert.equal(await pick(["unknown"]), "unknown");
});
