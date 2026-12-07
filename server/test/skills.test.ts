// 技能：SKILL.md 解析、GitHub 地址解析、zip 导入（多个技能、替换、跳过隐藏文件）、系统提示、skill_load 复制进沙盒
import { test } from "node:test";
import assert from "node:assert/strict";
import { NotesService } from "../src/notes/index";
import { SkillsService, findSkillRoots, parseGitHubURL, parseSkillHeader } from "../src/skills/index";
import { ZipWriter } from "../src/export/zip";
import type { SandboxHandle } from "../src/tools/sandbox";
import type { ToolContext } from "../src/tool";
import { fakeSql } from "./memory-helpers";

function fakeBucket() {
  const m = new Map<string, Uint8Array>();
  const bucket = {
    put: async (k: string, data: Uint8Array) => { m.set(k, data); },
    get: async (k: string) => { const v = m.get(k); return v ? { arrayBuffer: async () => v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) } : null; },
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
  } as unknown as R2Bucket;
  return { m, bucket };
}

function setup(fetchImpl?: typeof fetch) {
  const sql = fakeSql();
  const b = fakeBucket();
  const notes = new NotesService({
    sql, bucket: b.bucket, blobPrefix: () => "u/U/notes/", changed: () => undefined, index: async () => undefined, unindex: () => undefined,
    timeZone: () => "Asia/Shanghai", conversation: () => null,
  });
  notes.init();
  const written = new Map<string, Uint8Array>();
  const box: SandboxHandle = {
    prepare: async () => true,
    writeFile: async (p, d) => { written.set(p, d); },
    listFiles: async () => [],
    readFile: async () => new Uint8Array(),
    runPython: async () => { throw new Error("no"); },
    abort: async () => undefined,
  };
  const skills = new SkillsService({ sql, bucket: b.bucket, notes, sandbox: () => box, fetch: fetchImpl });
  skills.init();
  return { notes, skills, written };
}

function zip(files: Record<string, string>): Uint8Array {
  const z = new ZipWriter();
  for (const [k, v] of Object.entries(files)) z.add(k, v);
  return z.finish();
}

const SKILL = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n\n按公司模板做 PPT。\n`;

test("SKILL.md 开头：引号、多行", () => {
  assert.deepEqual(parseSkillHeader(SKILL("brand-ppt", "公司风格的 PPT")).name, "brand-ppt");
  const h = parseSkillHeader(`---\nname: "pptx"\ndescription: >\n  Use this skill\n  for decks.\nlicense: MIT\n---\nbody`);
  assert.equal(h.name, "pptx");
  assert.equal(h.description, "Use this skill for decks.");
  assert.equal(h.body, "body");
  assert.equal(parseSkillHeader("# 没有开头").name, "");
});

test("GitHub 地址", () => {
  assert.deepEqual(parseGitHubURL("https://github.com/anthropics/skills")?.zip, "https://codeload.github.com/anthropics/skills/zip/HEAD");
  const t = parseGitHubURL("https://github.com/anthropics/skills/tree/main/skills/pptx/");
  assert.equal(t?.ref, "main");
  assert.equal(t?.sub, "skills/pptx");
  assert.equal(t?.zip, "https://codeload.github.com/anthropics/skills/zip/main");
  assert.equal(parseGitHubURL("github.com/a/b/blob/dev/x/SKILL.md")?.sub, "x");
  assert.equal(parseGitHubURL("a/b")?.owner, "a");
  assert.equal(parseGitHubURL("https://gitlab.com/a/b"), null);
});

test("找技能文件夹：嵌在别的技能里的不算", () => {
  assert.deepEqual(findSkillRoots(["a/SKILL.md", "a/x/SKILL.md", "b/c/SKILL.md", "b/c/s.py", "__MACOSX/a/SKILL.md"]), ["a", "b/c"]);
  assert.deepEqual(findSkillRoots(["SKILL.md", "x/SKILL.md"]), [""]);
  assert.deepEqual(findSkillRoots(["s/a/SKILL.md", "s/b/SKILL.md", "t/c/SKILL.md"], "s"), ["s/a", "s/b"]);
});

test("zip 导入：多个技能、隐藏文件跳过、再导入整个替换", async () => {
  const { notes, skills } = setup();
  const r = await skills.importZip(zip({
    "pack/brand/SKILL.md": SKILL("公司PPT", "做公司风格的 PPT"),
    "pack/brand/logo.png": "PNG",
    "pack/brand/scripts/build.py": "print(1)",
    "pack/brand/.DS_Store": "x",
    "pack/memo/SKILL.md": SKILL("memo", "写备忘录"),
  }), "pack.zip", "web");
  assert.deepEqual(r.imported.map((s) => s.name).sort(), ["memo", "公司PPT"]);
  assert.deepEqual(r.errors, []);
  const files = notes.entriesUnder("技能").filter((e) => e.kind !== "dir").map((e) => e.path).sort();
  assert.deepEqual(files, ["技能/memo/SKILL.md", "技能/公司PPT/SKILL.md", "技能/公司PPT/logo.png", "技能/公司PPT/scripts/build.py"]);
  assert.equal(skills.list().find((s) => s.name === "memo")?.source, "pack.zip");

  // 再导入同名技能：少了的文件删掉
  await skills.importZip(zip({ "SKILL.md": SKILL("公司PPT", "新版"), "logo.png": "PNG2" }), "brand.zip", "web");
  const after = notes.entriesUnder("技能/公司PPT").map((e) => e.path).sort();
  assert.deepEqual(after, ["技能/公司PPT/SKILL.md", "技能/公司PPT/logo.png"]);
  assert.equal(skills.list().find((s) => s.folder === "公司PPT")?.description, "新版");

  await assert.rejects(skills.importZip(zip({ "a.txt": "x" }), "x.zip", null), /没有找到 SKILL\.md/);
  await assert.rejects(skills.importZip(new Uint8Array([1, 2, 3]), "x.zip", null), /不是有效的 zip/);
});

test("系统提示和 skill_load：读全文、复制进沙盒、读单个文件", async () => {
  const { skills, written } = setup();
  assert.equal(skills.section(), "");
  assert.deepEqual(skills.tools(), []);
  await skills.importZip(zip({ "b/SKILL.md": SKILL("公司PPT", "做公司风格的 PPT"), "b/scripts/build.py": "print('hi')" }), "b.zip", null);
  assert.match(skills.section(), /## 技能[\s\S]*- 公司PPT：做公司风格的 PPT/);
  const [tool] = skills.tools();
  const ctx = { env: { SANDBOX: {} }, userId: "U", convId: "C", signal: new AbortController().signal } as unknown as ToolContext;
  const out = await tool.run!({ name: "公司ppt" }, ctx);
  assert.match(out.text, /按公司模板做 PPT/);
  assert.match(out.text, /scripts\/build\.py/);
  assert.match(out.text, /已复制到沙盒/);
  assert.deepEqual([...written.keys()].sort(), ["/workspace/skills/公司PPT/SKILL.md", "/workspace/skills/公司PPT/scripts/build.py"]);
  const one = await tool.run!({ name: "公司PPT", file: "scripts/build.py" }, ctx);
  assert.equal(one.text, "print('hi')");
  await assert.rejects(tool.run!({ name: "没有" }, ctx), /没有叫「没有」的技能/);
});

test("GitHub 导入：去掉外层目录、只要子文件夹、来源记到每个技能", async () => {
  let asked = "";
  const { skills } = setup((async (u: string) => {
    asked = u;
    return new Response(zip({
      "skills-main/README.md": "x",
      "skills-main/skills/pptx/SKILL.md": SKILL("pptx", "PPT"),
      "skills-main/skills/docx/SKILL.md": SKILL("docx", "Word"),
      "skills-main/other/SKILL.md": SKILL("other", "别的"),
    }));
  }) as typeof fetch);
  const r = await skills.importGitHub("https://github.com/anthropics/skills/tree/main/skills", null);
  assert.equal(asked, "https://codeload.github.com/anthropics/skills/zip/main");
  assert.deepEqual(r.imported.map((s) => s.name).sort(), ["docx", "pptx"]);
  assert.equal(skills.list().find((s) => s.name === "pptx")?.source, "https://github.com/anthropics/skills/tree/main/skills/pptx");
  await skills.remove("pptx", null);
  assert.deepEqual(skills.list().map((s) => s.name), ["docx"]);
});

test("skill_load：SKILL.md 里的 [[链接]] 带上知识库页面和附件", async () => {
  const { notes, skills, written } = setup();
  await notes.saveMd({ path: "资料/品牌规范.md", baseRev: 0, content: "# 品牌规范\n\n主色 #1078C3。" }, "web");
  await notes.saveBlob("附件/公司模板.pptx", new TextEncoder().encode("PPTX"), "application/octet-stream", "web");
  await skills.importZip(zip({
    "b/SKILL.md": SKILL("公司PPT", "做公司风格的 PPT") + "\n配色见 [[品牌规范]]，模板用 ![[公司模板.pptx]]，细节见 [[reference.md]] 和 [[没有这篇]]。\n[参考](reference.md)\n",
    "b/reference.md": "细节",
  }), "b.zip", null);
  const [tool] = skills.tools();
  const ctx = { env: { SANDBOX: {} }, userId: "U", convId: "C", signal: new AbortController().signal } as unknown as ToolContext;
  const out = await tool.run!({ name: "公司PPT" }, ctx);
  assert.match(out.text, /## 引用的知识库页面：资料\/品牌规范[\s\S]*主色 #1078C3/);
  assert.match(out.text, /附件\/公司模板\.pptx.*skills\/公司PPT\/refs\/公司模板\.pptx/);
  assert.match(out.text, /找不到：\[\[没有这篇\]\]/);
  assert.doesNotMatch(out.text, /引用的知识库页面：技能/);
  assert.ok(written.has("/workspace/skills/公司PPT/refs/公司模板.pptx"));
  assert.ok(written.has("/workspace/skills/公司PPT/reference.md"));
});
