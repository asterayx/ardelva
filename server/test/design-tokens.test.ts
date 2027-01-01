// 网页样式的风格细节只用 web/styles.css 里的刻度（标准见 docs/design/controls.md）：
// - 字号写 var(--fs-*)，或者跟随正文的 em / %；不直接写 px
// - 4px 以上的圆角写 var(--r-*)
// - 行高写 var(--lh-*)，或者 1（单行控件）；固定高度的框里让文字居中时写 px
// - 内外边距和间隔（padding、margin、gap）用偶数 px，和原生的 Theme.Space 一样是 2 的倍数；1px、3px 只用来抵消边框
// - 断点只用 820（手机和桌面的分界）、560（窄屏）、380（很窄的手机）、1080（宽屏）；min-width 写成 821 / 561 / 381 / 1081。
//   侧栏、大纲这类要看内容宽度的，登记在 wideBreakpoints 里
// - 文字和底色的变量组合在浅色、深色里都达到 WCAG AA（正文 4.5:1）
// - 颜色写变量（--ink、--action、--danger、--fill-hover…）；固定不随主题变的颜色只在 colorExceptions 登记的地方
// - 用到的 CSS 变量都要有定义（定义在 CSS 里，或由页面在 style 里设置）
// 刻度以外确实需要的（公开演示页的大标题、手机底部的胶囊等）列在下面的 exceptions 里，新加要写明原因。
// 原生界面的同一类检查在 ArdelvaTests/DesignTokenTests.swift（swift test）。
// 运行：npx tsx --test test/design-tokens.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";

const web = fileURLToPath(new URL("../web/", import.meta.url));

function cssFiles(dir = web): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return dir === web && e.name === "styles" ? [] : cssFiles(join(dir, e.name));
    return e.name.endsWith(".css") ? [join(dir, e.name)] : [];
  });
}

function readCss(file: string): string {
  const src = readFileSync(file, "utf8");
  if (relative(web, file) !== "styles.css") return src;
  return src.replace(/@import\s+"\.\/([^"]+)";/g, (_, p: string) => readFileSync(join(web, p), "utf8"));
}

/** 文件里符合 pattern 的声明，去掉多余空格 */
function declarations(pattern: RegExp): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const file of cssFiles().sort()) {
    const found = [...readCss(file).matchAll(pattern)].map((m) => m[0].replace(/\s+/g, " ").trim());
    if (found.length) out[relative(web, file)] = found;
  }
  return out;
}

const exceptions: Record<string, string[]> = {
  // App 内置页面的正文跟着 App 的字号设置走（--embed-size 由原生传进来）
  "embed/editor.css": ["font-size: var(--embed-size, 17px)"],
  "embed/embed.css": [
    "font-size: var(--embed-size, 17px)", "font-size: calc(var(--embed-size, 17px) - 2px)",
    "font-size: calc(var(--embed-size, 17px) - 5px)", "font-size: calc(var(--embed-size, 17px) - 4px)",
    "font-size: var(--embed-size, 17px)",
  ],
  "styles.css": [
    "border-radius: 17px", // 发送按钮：高 34 的胶囊
    "font: 11.5px var(--sans)", "font: 500 11.5px/1 var(--mono)", "font: 12.5px/1.6 var(--mono)", // 快捷键、等宽小字
    "font-size: 8.5px", "font-size: 8.5px", // 品牌预览：缩小的整页纸
    "border-radius: 28px", "border-radius: 26px", // 手机主菜单拖动时的整屏圆角、底部胶囊按钮
    "font-size: clamp(26px, 2.42vw, 34px)", "font: 600 26px/1.45 var(--serif)", "font: 600 clamp(26px,5vw,36px)/1.3 var(--serif)",
    "font:600 24px/1.45 var(--serif)", "font:600 21px/1.45 var(--serif)", "font: 600 24px/1.3 var(--sans)", // 衬线大标题、统计数字
  ],
  // 企业看板的统计数字：和组织页顶部统计卡（styles.css .org-summary strong）同一个字
  "ui/enterprise.css": ["font:600 24px/1.3 var(--sans)", "font:600 24px/1.3 var(--sans)"],
};

test("字号和圆角只用刻度变量，例外都登记过", () => {
  const found = declarations(/font-size:\s*[^;}]*\dpx[^;}]*|\bfont:\s*[^;}]*\dpx[^;}]*|border-radius:\s*[^;}]*\dpx[^;}]*/g);
  // 3px 以下的小圆角（细条、进度条）不算
  for (const [file, list] of Object.entries(found)) {
    found[file] = list.filter((d) => !d.startsWith("border-radius") || /(?<![\d.])(?:[4-9]|\d\d+)(?:\.\d+)?px/.test(d));
    if (!found[file].length) delete found[file];
  }
  assert.deepEqual(found, exceptions, "字号用 var(--fs-*)，圆角用 var(--r-*)；刻度以外的写进 exceptions 并注明原因");
});

test("刻度变量的取值和设计标准一致", () => {
  const css = readCss(join(web, "styles.css"));
  const root = /(?:^|\n):root \{([\s\S]*?)\}/.exec(css)![1];
  const value = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(root)?.[1];
  const scale = (names: string[]) => names.map((n) => value(n));
  assert.deepEqual(scale(["--fs-2xs", "--fs-xs", "--fs-sm", "--fs-md", "--fs-lg", "--fs-xl", "--fs-2xl", "--fs-3xl", "--fs-4xl", "--fs-5xl"]),
    ["11px", "12px", "13px", "14px", "15px", "16px", "18px", "20px", "22px", "28px"]);
  assert.deepEqual(scale(["--r-xs", "--r-sm", "--r-md", "--r-lg", "--r-xl", "--r-2xl", "--r-3xl"]),
    ["4px", "6px", "8px", "10px", "12px", "16px", "20px"]);
  assert.deepEqual(scale(["--control-h", "--compact-h"]), ["38px", "32px"]);
});

test("用到的字号、圆角变量都定义过", () => {
  const css = readCss(join(web, "styles.css"));
  const used = new Set(cssFiles().flatMap((f) => [...readCss(f).matchAll(/var\((--(?:fs|r)-[a-z0-9]+)/g)].map((m) => m[1])));
  const missing = [...used].filter((v) => !css.includes(`${v}:`)).sort();
  assert.deepEqual(missing, []);
});

// 固定颜色：不跟着浅色 / 深色主题变的地方。选择器写正则，新加要写明原因
const colorExceptions: [file: string, selector: RegExp, reason: string][] = [
  ["styles.css", /^html\.print-page|^\.print-(bar|hint|pages)/, "打印预览：模拟白纸，深色主题下也是白纸黑字"],
  ["styles.css", /^\.brand-(preview|logo-preview)/, "品牌设置里的纸张预览：模拟导出的文档；.dark 是深色版的 Logo 预览"],
  ["styles.css", /^(:root\[data-theme="dark"\] )?\.c-(red|orange|yellow|green|teal|blue|purple|pink)$/, "标签和高亮的八色色板，深色有自己的一组"],
  ["styles.css", /\.cm-(selbar-btn\.h|hl|searchMatch)$|^\.cm-table-w mark, \.md mark$/, "荧光笔高亮、搜索命中：固定的黄色"],
  ["styles.css", /\.cm-callout(-fold|-title-w, .*)?$/, "提示块：颜色来自每种提示自己的 --c（rgb 三元组）"],
  ["styles.css", /^\.(scrim|modal-scrim|page-scrim|conv-files-scrim|palette-backdrop|lightbox)$/, "遮罩和看大图：盖在页面上的半透明黑"],
  ["styles.css", /^\.lightbox img$|^\.file-image \.file-preview$|^\.html-frame(-box)?$|^\.svg-preview$|^\.attachment-image \[data-background="(light|dark|grid)"\]$/, "图片、网页、SVG 预览的底：白底（或用户选的透明格子 / 深底）才看得清内容本来的颜色"],
  ["styles.css", /^\.switch span::after$/, "开关滑块：白色圆点和它的阴影"],
  ["styles.css", /^\.chart-share-bar em$/, "条形图里的百分比：压在彩色条上的白字"],
  ["styles.css", /^\.agent-panel$|^\.convs-main > \.composer-wrap \.composer:focus-within$/, "阴影"],
  ["styles.css", /^\.team-lane:nth-child\(3n(\+1)?\)>strong::before$/, "团队看板各列的色点：和 --action 一起组成三色"],
  ["ui/notes/documentPreview.css", /^\.doc-stage canvas$/, "文档预览的纸张：白纸"],
  ["ui/writing.css", /^\.writing-log img$/, "写作记录里的截图：白底"],
];

/** CSS 里不在变量定义里的颜色字面量：[文件, 选择器, 声明] */
function colorLiterals(): [string, string, string][] {
  const out: [string, string, string][] = [];
  const COLOR = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)|\b(?:white|black)\b/;
  for (const file of cssFiles().sort()) {
    const css = readCss(file).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = rule[1].trim().replace(/\s+/g, " ");
      for (const d of rule[2].matchAll(/([a-z-]+)\s*:\s*([^;]+)/g))
        if (!d[1].startsWith("--") && COLOR.test(d[2])) out.push([relative(web, file), selector, `${d[1]}: ${d[2].trim()}`]);
    }
  }
  return out;
}

test("颜色只用变量，固定颜色都登记过", () => {
  const unlisted = colorLiterals().filter(([file, selector]) => !colorExceptions.some(([f, re]) => f === file && re.test(selector)));
  assert.deepEqual(unlisted, [], "颜色写成变量（--ink、--action、--danger、--fill-hover…）；确实不随主题变的写进 colorExceptions 并注明原因");
  // 登记的例外都还用得上，不留过期条目
  const used = colorLiterals();
  const stale = colorExceptions.filter(([f, re]) => !used.some(([file, selector]) => file === f && re.test(selector))).map(([, re]) => String(re));
  assert.deepEqual(stale, []);
});

test("悬停、选中的灰底只用三级变量", () => {
  const css = readCss(join(web, "styles.css"));
  const root = /(?:^|\n):root \{([\s\S]*?)\}/.exec(css)![1];
  const value = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(root)?.[1];
  assert.deepEqual(["--fill-subtle", "--fill-hover", "--fill-active"].map(value),
    ["rgba(127, 120, 105, 0.05)", "rgba(127, 120, 105, 0.1)", "rgba(127, 120, 105, 0.15)"]);
  const dark = /:root\[data-theme="dark"\] \{([\s\S]*?)\}/.exec(css)![1];
  for (const v of ["--fill-subtle", "--fill-hover", "--fill-active"]) assert.match(dark, new RegExp(`${v}:`), `${v} 在深色里有自己的值`);
});

test("用到的 CSS 变量都有定义", () => {
  const sources = cssFiles().map(readCss).concat(tsxFiles().map((f) => readFileSync(f, "utf8")));
  const text = sources.join("\n");
  const defined = new Set([
    ...[...text.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((m) => m[1]),                 // CSS 里定义，或 style={{ "--x": … }}
    ...[...text.matchAll(/["'`](--[a-zA-Z0-9-]+)["'`]/g)].map((m) => m[1]),            // style={{ ["--x" as string]: … }}、setProperty("--x")
  ]);
  // 第三方或宿主在元素上设置的变量（Shiki 代码配色、Capacitor SystemBars 安全区）
  const external = new Set([
    "--shiki-light", "--shiki-dark",
    "--safe-area-inset-top", "--safe-area-inset-right", "--safe-area-inset-bottom", "--safe-area-inset-left",
  ]);
  const missing = new Set<string>();
  for (const f of cssFiles()) for (const m of readCss(f).matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g))
    if (!defined.has(m[1]) && !external.has(m[1])) missing.add(`${relative(web, f)} ${m[1]}`);
  assert.deepEqual([...missing].sort(), [], "没有定义的变量整条声明会失效（带后备值时永远用后备值），改成已有的变量");
});

function tsxFiles(dir = web): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsxFiles(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []);
}

test("行高只用刻度：var(--lh-*)、1，固定高度的框里写 px", () => {
  const bad: string[] = [];
  for (const file of cssFiles().sort()) {
    const css = readCss(file).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of css.matchAll(/line-height:\s*([^;}!]+)/g)) {
      const v = m[1].trim();
      if (!/^(var\(--lh-(tight|snug|normal|loose)\)|1|inherit|normal|\d+px|[\d.]+em)$/.test(v)) bad.push(`${relative(web, file)} line-height: ${v}`);
    }
    // font 简写里的行高（「14px/1.6」）：取刻度里的数
    for (const m of css.matchAll(/\bfont:[^;{}]*\/\s*([\d.]+)(?=\s)/g))
      if (!["1", "1.3", "1.45", "1.6", "1.75"].includes(m[1])) bad.push(`${relative(web, file)} ${m[0].trim()}`);
  }
  assert.deepEqual(bad, [], "行高用 --lh-tight 1.3 / --lh-snug 1.45 / --lh-normal 1.6 / --lh-loose 1.75");
  const css = readCss(join(web, "styles.css"));
  assert.match(css, /--lh-tight: 1\.3; --lh-snug: 1\.45; --lh-normal: 1\.6; --lh-loose: 1\.75;/);
});

test("内外边距和间隔不用 5px 以上的奇数", () => {
  const bad: string[] = [];
  for (const file of cssFiles().sort()) {
    const css = readCss(file).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of css.matchAll(/\b((?:padding|margin|gap|row-gap|column-gap)(?:-[a-z-]+)?)\s*:\s*([^;{}]+)/g))
      for (const n of m[2].matchAll(/(?<![\w.])-?(\d+)px/g))
        if (Number(n[1]) >= 5 && Number(n[1]) % 2) bad.push(`${relative(web, file)} ${m[1]}: ${m[2].trim()}`);
  }
  assert.deepEqual(bad, [], "间距用 2 的倍数（原生 Theme.Space 是 2 / 4 / 6 / 8 / 12 / 16 / 20 / 24）");
});

// 按内容宽度定的断点：旁边多一栏时要放得下正文栏（760）和那一栏
const wideBreakpoints: Record<number, string> = {
  359: "顶栏放得下「讨论」按钮的最窄宽度是 360（常见安卓手机宽度），更窄才收进文档属性",
  900: "企业知识库：问答和来源并排",
  959: "邮件：详情里的字段标签（和 960 是同一处的两边）",
  960: "计划页：日历和待办并排（Plan.tsx）",
  1000: "团队讨论栏：放不下时浮在右边",
  1180: "笔记大纲栏：侧栏 272 + 正文 760 + 大纲（NotePage.tsx）",
  1181: "同上，另一边",
  1500: "助理面板：宽屏时标题栏的排法",
};

test("断点只用 820 / 560 / 380 / 1080，按内容定的登记过", () => {
  const standard = new Set([820, 821, 560, 561, 380, 381, 1080, 1081]);
  const bad: string[] = [];
  const check = (file: string, query: string) => {
    for (const m of query.matchAll(/(?:max|min)-width:\s*(\d+)px/g))
      if (!standard.has(Number(m[1])) && !wideBreakpoints[Number(m[1])]) bad.push(`${relative(web, file)} ${m[0]}`);
  };
  for (const file of cssFiles()) for (const m of readCss(file).matchAll(/@media[^{]*/g)) check(file, m[0]);
  for (const file of tsxFiles()) {
    const src = readCss(file);
    for (const m of src.matchAll(/matchMedia\(\s*["'`]([^"'`]*)/g)) check(file, m[1]);
    for (const m of src.matchAll(/innerWidth\s*[<>]=?\s*(\d+)/g)) bad.push(`${relative(web, file)} ${m[0]}（用 matchMedia 和 CSS 同一个断点）`);
  }
  assert.deepEqual(bad.sort(), [], "断点用 820 / 560 / 380 / 1080；确实要按内容定的写进 wideBreakpoints 并注明原因");
});

// 文字 / 底色组合：正文、次要文字、链接、状态色在各级底色上，压在主色、红色上的字（var(--card)）
const contrastPairs: [fg: string, bg: string][] = [
  ["--ink", "--bg"], ["--ink", "--card"], ["--ink", "--panel"], ["--ink", "--user-bubble"],
  ["--ink-2", "--bg"], ["--ink-2", "--card"], ["--ink-2", "--panel"],
  ["--ink-3", "--bg"], ["--ink-3", "--card"], ["--ink-3", "--panel"],
  ["--action", "--bg"], ["--action", "--card"], ["--action", "--action-bg"], ["--accent", "--card"],
  ["--link", "--bg"], ["--link", "--card"],
  ["--danger", "--bg"], ["--danger", "--card"], ["--ok", "--card"], ["--warn", "--card"], ["--warn", "--panel"],
  ["--card", "--action"], ["--card", "--accent"], ["--card", "--danger"],
];

test("文字和底色的对比度在浅色、深色里都达到 AA（4.5:1）", () => {
  const css = readCss(join(web, "styles.css"));
  const vars = (re: RegExp) => Object.fromEntries([...css.matchAll(re)].flatMap((m) => [...m[1].matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((d) => [d[1], d[2].trim()])));
  const light: Record<string, string> = vars(/(?:^|\n):root \{([\s\S]*?)\}/g);
  const dark: Record<string, string> = { ...light, ...vars(/:root\[data-theme="dark"\] \{([\s\S]*?)\}/g) };
  const resolve = (t: Record<string, string>, name: string) => { let v = t[name]; while (v?.startsWith("var(")) v = t[v.slice(4, -1).split(",")[0].trim()]; return v; };
  const rgb = (hex: string) => { const h = hex.slice(1); const f = h.length <= 4 ? [...h].map((c) => c + c).join("") : h; return [0, 2, 4].map((i) => parseInt(f.slice(i, i + 2), 16)); };
  const lum = (hex: string) => { const [r, g, b] = rgb(hex).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const low: string[] = [];
  for (const [theme, t] of [["浅色", light], ["深色", dark]] as const) for (const [fg, bg] of contrastPairs) {
    const a = resolve(t, fg), b = resolve(t, bg);
    assert.match(`${a} ${b}`, /^#[0-9a-f]{6} #[0-9a-f]{6}$/i, `${theme} ${fg} / ${bg} 要是六位色值才能检查`);
    const r = ratio(a, b);
    if (r < 4.5) low.push(`${theme} ${fg} on ${bg}: ${r.toFixed(2)}`);
  }
  assert.deepEqual(low, []);
});
