// 网页样式的风格细节只用 web/styles.css 里的刻度（标准见 docs/design/controls.md）：
// - 字号写 var(--fs-*)，或者跟随正文的 em / %；不直接写 px
// - 4px 以上的圆角写 var(--r-*)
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
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith(".css") ? [join(dir, e.name)] : []);
}

/** 文件里符合 pattern 的声明，去掉多余空格 */
function declarations(pattern: RegExp): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const file of cssFiles().sort()) {
    const found = [...readFileSync(file, "utf8").matchAll(pattern)].map((m) => m[0].replace(/\s+/g, " ").trim());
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
    "font: 11.5px var(--sans)", "font: 500 11.5px/1 var(--mono)", "font: 12.5px/1.55 var(--mono)", // 快捷键、等宽小字
    "font-size: 8.5px", "font-size: 8.5px", // 品牌预览：缩小的整页纸
    "border-radius: 28px", "border-radius: 26px", // 手机主菜单拖动时的整屏圆角、底部胶囊按钮
    "font-size: clamp(26px, 2.42vw, 34px)", "font: 600 26px/1.4 var(--serif)", "font: 600 clamp(26px,5vw,36px)/1.35 var(--serif)",
    "font:600 24px/1.45 var(--serif)", "font:600 21px/1.4 var(--serif)", "font: 600 24px/1.3 var(--sans)", // 衬线大标题、统计数字
  ],
  // 公开演示页的大数字：页面自己的展示字号
  "ui/demo.css": ["font:bold 25px Georgia", "border-radius:26px", 'font:600 clamp(30px,4.5vw,55px)/1.28 "Songti SC",serif', "font:34px Georgia"],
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
  const css = readFileSync(join(web, "styles.css"), "utf8");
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
  const css = readFileSync(join(web, "styles.css"), "utf8");
  const used = new Set(cssFiles().flatMap((f) => [...readFileSync(f, "utf8").matchAll(/var\((--(?:fs|r)-[a-z0-9]+)/g)].map((m) => m[1])));
  const missing = [...used].filter((v) => !css.includes(`${v}:`)).sort();
  assert.deepEqual(missing, []);
});
