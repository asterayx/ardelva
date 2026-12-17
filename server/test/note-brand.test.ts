// 品牌（src/notes/brand.ts）：设置里的品牌（settings.brand）的整理、导出 PDF 时带上品牌、Logo 文件的检查和存取；
// 知识库「品牌规范」页面的解析（现在只给「从品牌规范页导入」用）和导入时的字段对应
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  brandFontIsSerif, brandFontStack, brandHasContent, brandOf, brandTheme, checkLogo, defaultBrand, findBrandPage, hexColor,
  importBrandPage, MAX_LOGO_BYTES, normalizeBrand, parseBrand,
} from "../src/notes/brand";
import { buildPrintJob, PRINT_ORIGIN } from "../src/notes/pdf";
import { BrandLogos } from "../src/brandlogo";
import { applyOps } from "../src/configsync";
import { emptyConfig } from "../src/protocol";
import { COMPANY_BRAND } from "../src/org/companySkills";

/// 以前的品牌规范模板（颜色、字体表格都在页面里；已有用户的页面是这个样子，导入时照样能读）
const starter = (name: string) => readFileSync(new URL(`./fixtures/brand-legacy/${name}`, import.meta.url), "utf8");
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

test("品牌规范页：保留了模板括号的真实内容照用；Logo 按名字排好顺序（导入时猜用途）", () => {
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

test("添加技能或点链接建的品牌规范页就是标准模板：有颜色、字体表格，提示去设置里导入；企业库的也一样", () => {
  for (const name of ["品牌规范.md", "Brand Guidelines.md"]) {
    const md = readFileSync(new URL(`../src/skills/builtin/brand/starter/${name}`, import.meta.url), "utf8");
    // 正文和标准模板一样，只有开头的说明不同
    assert.equal(md.split("\n").slice(1).join("\n"), starter(name).split("\n").slice(1).join("\n"), name);
    assert.match(md.split("\n")[0], /从品牌规范页导入|Import from the Brand Guidelines page/, name);
    // 还是模板时不当品牌用；点了导入能读出来并提醒核对
    assert.equal(parseBrand(md), null, name);
    const r = importBrandPage(md)!;
    assert.equal(r.template, true, name);
    assert.equal(r.colors.primary, "1E3A5F", name);
    assert.equal(r.fonts.heading?.latin, "Georgia", name);
  }
  assert.match(COMPANY_BRAND.split("\n")[0], /^> 这是模板.*从企业库品牌规范导入/);
  assert.match(COMPANY_BRAND, /^# 企业品牌规范$/m);
  assert.equal(parseBrand(COMPANY_BRAND), null);
  assert.equal(importBrandPage(COMPANY_BRAND)!.colors.primary, "1E3A5F");
  assert.equal(importBrandPage(COMPANY_BRAND.split("\n").slice(2).join("\n"))!.fonts.body?.latin, "Calibri");
});

// MARK: 设置里的品牌

const HASH = "ab".repeat(32);

test("normalizeBrand：默认值和没有品牌时的导出一样（页眉标题 / 日期、页脚文件夹 / 页码、第一页没有页眉）", () => {
  assert.deepEqual(normalizeBrand(undefined), defaultBrand());
  assert.deepEqual(normalizeBrand("x"), defaultBrand());
  assert.deepEqual(defaultBrand(), {
    enabled: false, colors: {}, fonts: { heading: { latin: "Georgia", cjk: "Noto Sans CJK SC" }, body: { latin: "Calibri", cjk: "Noto Sans CJK SC" } }, logo: {},
    header: { left: "title", right: "date", firstPage: false }, footer: { showFolder: true, showPageNumber: true },
  });
  assert.equal(brandOf({}), null);
  assert.equal(brandOf({ brand: null }), null);
  assert.equal(brandOf({ brand: { enabled: true } })!.enabled, true);
});

test("normalizeBrand：颜色转成 6 位大写，不是颜色的去掉；页眉选项不认识的用默认；文字去掉换行、限制长度", () => {
  const b = normalizeBrand({
    enabled: "yes",
    colors: { primary: "#e07a2e", heading: "abc", text: "blue", link: " 01baef ", tint: 12, accents: ["#111111", "nope", "222", ...Array(10).fill("333333")] },
    fonts: { heading: { latin: "Georgia; color:red", cjk: "" }, body: { latin: "  ", cjk: "  微软雅黑 " }, extra: 1 },
    logo: { light: { hash: HASH.toUpperCase(), mime: "image/svg+xml", name: "a/b\\logo.svg", size: 123.4 }, dark: { hash: "nothex", mime: "image/png", name: "x" } },
    header: { left: "logo", right: "bogus", text: "第一行\n第二行", firstPage: 1 },
    footer: { text: "x".repeat(500), showFolder: false, showPageNumber: "no" },
    company: "  华东机械\t股份有限公司  ",
    unknown: "dropped",
  });
  assert.equal(b.enabled, false);
  assert.deepEqual(b.colors, { primary: "E07A2E", heading: "AABBCC", link: "01BAEF", accents: ["111111", "222222", "333333", "333333", "333333", "333333"] });
  // 空着的格子补默认字体
  assert.deepEqual(b.fonts, { heading: { latin: "Georgia color:red", cjk: "Noto Sans CJK SC" }, body: { latin: "Calibri", cjk: "微软雅黑" } });
  assert.deepEqual(b.logo, { light: { hash: HASH, mime: "image/svg+xml", name: "a_b_logo.svg", size: 123 } });
  assert.deepEqual(b.header, { left: "logo", right: "date", text: "第一行 第二行", firstPage: false });
  assert.equal(b.footer.text!.length, 120);
  assert.equal(b.footer.showFolder, false);
  assert.equal(b.footer.showPageNumber, true);
  assert.equal(b.company, "华东机械 股份有限公司");
  assert.ok(!("unknown" in b));
  // 整理两次结果一样（各设备比较配置时不会来回改）
  assert.deepEqual(normalizeBrand(JSON.parse(JSON.stringify(b))), b);
  // 不认识的 Logo 类型不收
  assert.deepEqual(normalizeBrand({ logo: { light: { hash: HASH, mime: "image/gif", name: "a.gif" } } }).logo, {});
});

test("configsync：settings 的 brand 整个替换、整理后保存；null 删除；不是对象时报错", () => {
  let r = applyOps(emptyConfig(), [{ op: "settings", patch: { brand: { enabled: true, colors: { primary: "#ff6600" } } as never, maxSteps: 7 } }]);
  assert.deepEqual(r.errors, []);
  assert.equal(r.config.settings.brand!.colors.primary, "FF6600");
  assert.equal(r.config.settings.brand!.header.left, "title");
  assert.equal(r.config.settings.maxSteps, 7);
  r = applyOps(r.config, [{ op: "settings", patch: { brand: { enabled: false } as never } }]);
  assert.deepEqual(r.config.settings.brand!.colors, {});
  r = applyOps(r.config, [{ op: "settings", patch: { brand: null } }]);
  assert.ok(!("brand" in r.config.settings));
  r = applyOps(r.config, [{ op: "settings", patch: { brand: "red" as never } }]);
  assert.equal(r.errors.length, 1);
});

test("brandTheme / brandHasContent：品牌技能的 THEME 只写设置里有的", () => {
  assert.equal(brandHasContent(defaultBrand()), false);
  assert.equal(brandHasContent(null), false);
  assert.equal(brandHasContent(normalizeBrand({ fonts: { body: { cjk: "Noto Sans CJK SC" } } })), false, "只有默认字体不算填了品牌");
  const b = normalizeBrand({ colors: { primary: "E07A2E", heading: "0B4F6C", text: "2B2B2B", link: "01BAEF", tint: "E8F1F5" },
    fonts: { heading: { latin: "Georgia", cjk: "微软雅黑" }, body: { latin: "Calibri" } }, company: "Acme" });
  assert.equal(brandHasContent(b), true);
  assert.deepEqual(brandTheme(b), {
    name: "Acme", headFontFace: "Georgia", bodyFontFace: "Calibri", headFontEa: "微软雅黑", bodyFontEa: "Noto Sans CJK SC",
    colors: { dk1: "2B2B2B", dk2: "0B4F6C", lt2: "E8F1F5", lt1: "FFFFFF", accent1: "E07A2E", hlink: "01BAEF" },
  });
  // 有强调色时按强调色排 accent1–6
  assert.deepEqual(brandTheme(normalizeBrand({ colors: { primary: "111111", accents: ["222222", "333333"] } })).colors, { lt1: "FFFFFF", accent1: "222222", accent2: "333333" });
});

test("从品牌规范页导入：槽位对应到设置的字段，Logo 按名字猜用途", () => {
  const md = filledIn(starter("品牌规范.md"))
    .replace(/- 文件：.*/, "- 文件：![[logo-white.png]] ![[logo.png]] ![[icon.png]]")
    .replace("- 公司全称：（填写）", "- 公司全称：华东机械股份有限公司")
    .replace(/- 页脚文字：.*/, "- 页脚文字：内部资料");
  const paths = ["品牌规范.md", "附件/logo-white.png", "附件/logo.png", "附件/icon.png"];
  const r = importBrandPage(md, paths, "品牌规范.md")!;
  assert.deepEqual(r.colors, {
    primary: "1E3A5F", heading: "1E3A5F", text: "1F2328", link: "3A7CA5", tint: "EEF2F6",
    accents: ["1E3A5F", "3A7CA5", "E07A2E", "81A4CD", "5C946E", "A23B72"],
  });
  assert.deepEqual(r.fonts, { heading: { latin: "Georgia", cjk: "微软雅黑" }, body: { latin: "Calibri", cjk: "微软雅黑" } });
  assert.equal(r.company, "华东机械股份有限公司");
  assert.equal(r.footer, "内部资料");
  assert.deepEqual(r.logos, [
    { path: "附件/logo.png", guess: "light" }, { path: "附件/icon.png", guess: null }, { path: "附件/logo-white.png", guess: "dark" },
  ]);
  assert.equal(r.template, undefined);
  // 开头还留着「这是模板」：照样读出来，标上 template 提醒用户核对
  const tpl = importBrandPage(starter("品牌规范.md"));
  assert.equal(tpl?.template, true);
  assert.equal(tpl?.colors.primary, "1E3A5F");
  // 只有 Light / Dark 两个名字（分不清）：第一个猜作浅色背景用，另一个留给用户选
  const kit = importBrandPage("## Logo\n\n![[X_Light.png]] ![[X_Dark.png]]\n", ["X_Light.png", "X_Dark.png"])!;
  assert.deepEqual(kit.logos.map((l) => l.guess), ["light", null]);
});

test("buildPrintJob：打开了品牌时带上设置（页眉页脚选项原样），浅色背景用的 Logo 写成任务文件", async () => {
  const svg = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>`);
  const brand = normalizeBrand({
    enabled: true, colors: { primary: "1E3A5F" }, company: "Acme",
    logo: { light: { hash: HASH, mime: "image/svg+xml", name: "logo.svg", size: svg.byteLength }, dark: { hash: "cd".repeat(32), mime: "image/png", name: "w.png" } },
    header: { left: "logo", right: "title+date", firstPage: true }, footer: { text: "内部资料", showFolder: false, showPageNumber: true },
  });
  const asked: string[] = [];
  const src = {
    content: "正文", path: "a.md", updated: 1, today: "2026-12-07", paths: ["a.md"],
    read: async () => null, readBlob: async () => null,
    brand, readLogo: async (ref: { hash: string }) => { asked.push(ref.hash); return svg; },
  };
  const { job, files } = await buildPrintJob(src);
  assert.deepEqual(job.brand, {
    colors: { primary: "1E3A5F" }, fonts: { heading: { latin: "Georgia", cjk: "Noto Sans CJK SC" }, body: { latin: "Calibri", cjk: "Noto Sans CJK SC" } }, logo: `${PRINT_ORIGIN}/_job/logo-light.svg`,
    header: { left: "logo", right: "title+date", firstPage: true }, footer: { text: "内部资料", showFolder: false, showPageNumber: true }, company: "Acme",
  });
  assert.deepEqual(files.map((f) => f.name), ["logo-light.svg"]);
  assert.deepEqual(asked, [HASH]);
  // Logo 读不到：照常带品牌，只是没有 Logo
  const missing = await buildPrintJob({ ...src, readLogo: async () => null });
  assert.equal(missing.job.brand?.logo, null);
  assert.deepEqual(missing.files, []);
  // 没打开、没有品牌：没有 brand 字段，也不读 Logo（和以前一样）
  for (const b of [{ ...brand, enabled: false }, null, undefined]) {
    asked.length = 0;
    const none = await buildPrintJob({ ...src, brand: b });
    assert.ok(!("brand" in none.job));
    assert.deepEqual(none.files, []);
    assert.deepEqual(asked, []);
  }
});

// MARK: Logo 文件

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const enc = (s: string) => new TextEncoder().encode(s);

test("checkLogo：按内容认格式，限制大小，SVG 里有脚本的不收", () => {
  assert.deepEqual(checkLogo(PNG), { mime: "image/png" });
  assert.deepEqual(checkLogo(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0])), { mime: "image/jpeg" });
  assert.deepEqual(checkLogo(enc("RIFF\0\0\0\0WEBPVP8 ")), { mime: "image/webp" });
  assert.deepEqual(checkLogo(enc(`<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect/></svg>`)), { mime: "image/svg+xml" });
  assert.ok("error" in checkLogo(new Uint8Array()));
  assert.ok("error" in checkLogo(enc("GIF89a....")));
  assert.ok("error" in checkLogo(new Uint8Array([0, 1, 2, 0xff, 0xfe])));
  assert.match((checkLogo(new Uint8Array(MAX_LOGO_BYTES + 1).fill(0x89)) as { error: string }).error, /2 MB/);
  for (const bad of [
    `<svg><script>alert(1)</script></svg>`, `<svg onload="alert(1)"/>`, `<svg><a href="javascript:alert(1)"><rect/></a></svg>`,
    `<svg><foreignObject><div/></foreignObject></svg>`, `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg>&x;</svg>`,
  ]) assert.match((checkLogo(enc(bad)) as { error: string }).error, /脚本/, bad);
  // 文字里出现 on=（不在标签里）不算
  assert.deepEqual(checkLogo(enc(`<svg><text>turn on = yes</text></svg>`)), { mime: "image/svg+xml" });
});

function fakeBucket() {
  const m = new Map<string, { data: Uint8Array; type?: string; name?: string; uploaded: Date }>();
  const bucket = {
    put: async (k: string, data: Uint8Array, o?: { httpMetadata?: { contentType?: string }; customMetadata?: { name?: string } }) => {
      m.set(k, { data, type: o?.httpMetadata?.contentType, name: o?.customMetadata?.name, uploaded: new Date() });
    },
    get: async (k: string) => {
      const v = m.get(k);
      return v ? { body: v.data, arrayBuffer: async () => v.data.slice().buffer, httpMetadata: { contentType: v.type }, customMetadata: { name: v.name } } : null;
    },
    list: async ({ prefix }: { prefix: string }) => ({ objects: [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, uploaded: v.uploaded })) }),
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
  } as unknown as R2Bucket;
  return { m, bucket };
}

test("Logo 接口：上传按内容寻址、返回引用；按哈希或 light / dark 取；SVG 带上严格的 CSP；不再引用的旧文件清掉", async () => {
  const { m, bucket } = fakeBucket();
  let brand = defaultBrand();
  const logos = new BrandLogos({
    bucket, prefix: () => "u/U/brand/", brand: () => brand,
    noteFile: async (id) => (id === "N1" ? { data: PNG, name: "logo.png" } : null),
  });
  const call = (method: string, path: string, body?: Uint8Array) => {
    const url = new URL(`https://x/api/${path}`);
    return logos.handleHTTP(new Request(url, { method, body }), url.pathname.replace(/^\/api\//, "").split("/").filter(Boolean), url);
  };
  const svg = enc(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 1"/>`);
  let r = await call("POST", "brand/logo?name=" + encodeURIComponent("品牌/Logo 横版.svg"), svg);
  assert.equal(r.status, 200);
  const ref = (await r.json() as { logo: { hash: string; mime: string; name: string; size: number } }).logo;
  assert.equal(ref.mime, "image/svg+xml");
  assert.equal(ref.name, "Logo 横版.svg");
  assert.equal(ref.size, svg.byteLength);
  assert.match(ref.hash, /^[0-9a-f]{64}$/);
  assert.ok(m.has(`u/U/brand/${ref.hash}`));

  r = await call("GET", `brand/logo/${ref.hash}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/svg+xml");
  assert.match(r.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), svg);
  // light / dark：设置里当前的
  assert.equal((await call("GET", "brand/logo/light")).status, 404);
  brand = normalizeBrand({ logo: { light: ref } });
  assert.equal((await call("GET", "brand/logo/light")).status, 200);
  assert.equal((await call("GET", "brand/logo/" + "0".repeat(64))).status, 404);

  // 不是图片、有脚本：400
  r = await call("POST", "brand/logo?name=a.txt", enc("hello"));
  assert.equal(r.status, 400);
  assert.match((await r.json() as { error: string }).error, /PNG/);
  assert.equal((await call("POST", "brand/logo", enc("<svg onload='x()'/>"))).status, 400);
  // 从知识库附件复制
  r = await call("POST", "brand/logo?note=N1");
  assert.equal((await r.json() as { logo: { mime: string; name: string } }).logo.name, "logo.png");
  assert.equal((await call("POST", "brand/logo?note=NOPE")).status, 404);

  // 清理：设置里不再引用、放了一天以上的删掉；还在用的、刚上传的留着
  const old = new Date(Date.now() - 2 * 86400_000);
  m.set("u/U/brand/" + "1".repeat(64), { data: PNG, uploaded: old });
  m.get(`u/U/brand/${ref.hash}`)!.uploaded = old;
  await call("POST", "brand/logo", enc(`<svg viewBox="0 0 3 3"/>`));
  assert.ok(!m.has("u/U/brand/" + "1".repeat(64)));
  assert.ok(m.has(`u/U/brand/${ref.hash}`));
  assert.equal(m.size, 3);
});


test("字体表：字体名里带 CJK（Noto Sans CJK SC）的行不当成表头", () => {
  const md = "## 字体\n\n| 用途 | 西文 | 中文 |\n| --- | --- | --- |\n| 标题 | Georgia | Noto Sans CJK SC |\n| 正文 | Calibri | Noto Sans CJK SC |\n";
  assert.deepEqual(importBrandPage(md, ["品牌规范.md"], "品牌规范.md")?.fonts,
    { heading: { latin: "Georgia", cjk: "Noto Sans CJK SC" }, body: { latin: "Calibri", cjk: "Noto Sans CJK SC" } });
});

test("从品牌规范页导入：和设置页字段同名、一行一项的写法也认（#172：助理按公司模板整理出的页面）", () => {
  const md = [
    "# 品牌规范", "", "## 品牌色", "",
    "主色 185BC7", "标题颜色 185BC7", "正文颜色 1F2933", "链接颜色 185BC7", "浅色底纹 CDD9FF",
    "强调色 185BC7, 1D93A2, 3EA447, 00D1EA, 005BEA, CDD9FF", "",
    "## 品牌字体", "", "标题西文 NotoSans", "标题中文 思源黑体", "正文西文 NotoSans", "正文中文 思源黑体", "",
    "## 品牌 Logo", "", "- Logo 文件：`Asterfusion_logo_normal.svg`（知识库 `日记/工作/导入记录/`）", "",
    "## 页脚", "", "- 页脚文字：星融元 Asterfusion ｜ www.asterfusion.com", "",
    "## 颜色", "", "### 色值（PPT 模板第 3 页）", "", "| 名称 | RGB | HEX | 用途 |", "| - | - | - | - |", "| 品牌蓝 | 24,91,199 | 185BC7 | 标题 |", "",
  ].join("\n");
  const paths = ["品牌规范.md", "日记/工作/导入记录/Asterfusion_logo_normal.svg"];
  const r = importBrandPage(md, paths, "品牌规范.md")!;
  assert.deepEqual(r.colors, {
    primary: "185BC7", heading: "185BC7", text: "1F2933", link: "185BC7", tint: "CDD9FF",
    accents: ["185BC7", "1D93A2", "3EA447", "00D1EA", "005BEA", "CDD9FF"],
  });
  assert.deepEqual(r.fonts, { heading: { latin: "NotoSans", cjk: "思源黑体" }, body: { latin: "NotoSans", cjk: "思源黑体" } });
  assert.equal(r.footer, "星融元 Asterfusion ｜ www.asterfusion.com");
  assert.deepEqual(r.logos, [{ path: "日记/工作/导入记录/Asterfusion_logo_normal.svg", guess: "light" }]);
  // 带冒号、带 #、列表项、加粗、名字后面有括号说明；主色和第一个强调色不同时各用各的
  const b = importBrandPage("- **主色**（标题下的线）：#0a7\n- 标题色: `#112233`\n- 强调色：#445566、#778899\n- 正文中文字体：微软雅黑\n")!;
  assert.deepEqual(b.colors, { primary: "00AA77", heading: "112233", accents: ["445566", "778899"] });
  assert.deepEqual(b.fonts, { body: { cjk: "微软雅黑" } });
  // 表格里的槽位优先；正文里碰巧以这些词开头、后面没有颜色的句子不算
  const t = importBrandPage("| dk2 | 标题 | 0B4F6C |\n\n标题颜色 185BC7\n\n主色 用在标题下面的线上。\n\n- 页脚文字：内部资料\n")!;
  assert.deepEqual(t.colors, { heading: "0B4F6C" });
});
