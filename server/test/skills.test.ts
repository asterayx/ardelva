// 技能：SKILL.md 解析、GitHub 地址解析、zip 导入（多个技能、替换、跳过隐藏文件）、系统提示、skill_load 复制进沙盒
import { test } from "node:test";
import assert from "node:assert/strict";
import { NotesService } from "../src/notes/index";
import { SkillsService, findSkillRoots, parseGitHubURL, parseSkillHeader } from "../src/skills/index";
import { ZipWriter } from "../src/export/zip";
import type { SandboxHandle } from "../src/tools/sandbox";
import type { ToolContext } from "../src/tool";
import { fakeSql } from "./memory-helpers";
import { noteSettings } from "../src/notes/template";
import { BUILTIN_FILES } from "../src/skills/builtin/files.gen";
import { normalizeBrand } from "../src/notes/brand";

function fakeBucket() {
  const m = new Map<string, Uint8Array>();
  const bucket = {
    put: async (k: string, data: Uint8Array) => { m.set(k, data); },
    get: async (k: string) => { const v = m.get(k); return v ? { arrayBuffer: async () => v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) } : null; },
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
  } as unknown as R2Bucket;
  return { m, bucket };
}

function setup(fetchImpl?: typeof fetch, language?: "en", extra?: Partial<ConstructorParameters<typeof SkillsService>[0]>) {
  const sql = fakeSql();
  const b = fakeBucket();
  const notifications: number[] = [];
  const notes = new NotesService({
    sql, bucket: b.bucket, blobPrefix: () => "u/U/notes/", changed: seq => notifications.push(seq), index: async () => undefined, unindex: () => undefined,
    timeZone: () => "Asia/Shanghai", conversation: () => null, settings: language ? () => noteSettings({ language }) : undefined,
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
  const skills = new SkillsService({ sql, bucket: b.bucket, notes, sandbox: () => box, fetch: fetchImpl, ...extra });
  skills.init();
  return { notes, skills, written, notifications };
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

// MARK: 内置技能

const api = (skills: SkillsService, method: string, path: string, body?: unknown) => {
  const url = new URL(`https://x/api/${path}`);
  const req = new Request(url, { method, body: body ? JSON.stringify(body) : undefined, headers: body ? { "content-type": "application/json" } : undefined });
  return skills.handleHTTP(req, url.pathname.split("/").filter(Boolean).slice(1), url, "web");
};

test("内置技能：打包的文件是最新的（改了 src/skills/builtin/ 要运行 npm run skills:bundle）", async () => {
  // @ts-ignore 构建脚本是 .mjs
  const { collect } = await import("../src/skills/builtin/bundle.mjs");
  assert.deepEqual(BUILTIN_FILES, collect());
  for (const f of ["pptx/SKILL.md", "pptx/LICENSE.txt", "pptx/NOTICE.txt", "pptx/scripts/render.py", "pptx/scripts/check_deck.py", "pptx/scripts/apply_theme.py", "brand/zh/SKILL.md", "brand/en/SKILL.md",
    "docx/SKILL.md", "docx/LICENSE.txt", "docx/NOTICE.txt", "docx/scripts/render.py", "docx/scripts/docx_helpers.py", "docx/scripts/changes.py", "docx/scripts/templates/comments.xml",
    "xlsx/SKILL.md", "xlsx/LICENSE.txt", "xlsx/NOTICE.txt", "xlsx/scripts/check_formulas.py", "xlsx/scripts/formula.py", "xlsx/scripts/render.py",
    "pdf/SKILL.md", "pdf/LICENSE.txt", "pdf/NOTICE.txt", "pdf/FORMS.md", "pdf/assets/report.css", "pdf/scripts/html_to_pdf.py", "pdf/scripts/pdf_tools.py", "pdf/scripts/forms.py"]) assert.ok(BUILTIN_FILES[f]?.text, f);
  assert.ok(!Object.keys(BUILTIN_FILES).some((k) => k.includes("__pycache__")));
});

test("内置技能：列表、一键添加 pptx、更新恢复成内置版本", async () => {
  const { notes, skills } = setup();
  let r = await api(skills, "GET", "skills");
  let body = await r.json() as { builtin: { id: string; installed: boolean; folder: string; page: string | null }[] };
  assert.deepEqual(body.builtin.map((b) => [b.id, b.installed, b.folder, b.page]), [
    ["pptx", false, "pptx", null], ["docx", false, "docx", null], ["xlsx", false, "xlsx", null], ["pdf", false, "pdf", null], ["brand", false, "品牌", "品牌规范"],
    ["doc-coauthoring", false, "文档协作", null], ["internal-comms", false, "内部沟通", null], ["skill-creator", false, "技能创建", null],
    ["prospecting", false, "客户开发", null], ["newsletter", false, "新闻邮件", null], ["ardelva-guide", false, "助理指南", null],
  ]);

  r = await api(skills, "POST", "skills/builtin", { id: "pptx" });
  assert.equal(r.status, 200);
  const res = await r.json() as { imported: { name: string; source: string }[]; created: string[] };
  assert.equal(res.imported[0].name, "pptx");
  assert.equal(res.imported[0].source, "builtin:pptx");
  assert.deepEqual(res.created, []);
  const paths = notes.entriesUnder("技能/pptx").filter((e) => e.kind !== "dir").map((e) => e.path).sort();
  assert.ok(paths.includes("技能/pptx/SKILL.md") && paths.includes("技能/pptx/scripts/render.py") && paths.includes("技能/pptx/LICENSE.txt"), paths.join());
  body = await (await api(skills, "GET", "skills")).json() as typeof body;
  assert.equal(body.builtin.find((b) => b.id === "pptx")?.installed, true);
  assert.match(skills.section(), /- pptx：Use this skill any time a \.pptx/);

  // 用户改坏了脚本、删了一个文件：「更新」恢复成内置版本
  const script = notes.entriesUnder("技能/pptx").find((e) => e.path === "技能/pptx/scripts/render.py")!;
  await notes.remove({ id: script.id }, null, "web");
  const md = notes.entriesUnder("技能/pptx").find((e) => e.path === "技能/pptx/SKILL.md")!;
  await notes.saveMd({ id: md.id, path: md.path, baseRev: md.rev, content: "改坏了" }, "web");
  r = await api(skills, "POST", "skills/update", { folder: "pptx" });
  assert.equal(r.status, 200);
  const after = notes.entriesUnder("技能/pptx");
  assert.ok(after.some((e) => e.path === "技能/pptx/scripts/render.py"));
  assert.equal(after.find((e) => e.path === "技能/pptx/SKILL.md")?.content, BUILTIN_FILES["pptx/SKILL.md"].text);

  r = await api(skills, "POST", "skills/builtin", { id: "nope" });
  assert.equal(r.status, 404);
  r = await api(skills, "POST", "skills/builtin", {});
  assert.equal(r.status, 400);
});

test("内置技能：docx、xlsx、pdf 一键添加，脚本和子文件夹都在", async () => {
  const { notes, skills } = setup();
  const expect: Record<string, string[]> = {
    docx: ["SKILL.md", "NOTICE.txt", "scripts/render.py", "scripts/docxmodel.py", "scripts/changes.py", "scripts/office/helpers/__init__.py", "scripts/templates/people.xml"],
    xlsx: ["SKILL.md", "NOTICE.txt", "scripts/check_formulas.py", "scripts/formula.py", "scripts/numfmt.py", "scripts/render.py"],
    pdf: ["SKILL.md", "NOTICE.txt", "FORMS.md", "assets/report.css", "scripts/extract.py", "scripts/html_to_pdf.py", "scripts/render.py"],
  };
  for (const [id, files] of Object.entries(expect)) {
    const r = await api(skills, "POST", "skills/builtin", { id });
    assert.equal(r.status, 200, id);
    const res = await r.json() as { imported: { name: string; source: string }[] };
    assert.equal(res.imported[0].name, id);
    assert.equal(res.imported[0].source, `builtin:${id}`);
    const paths = notes.entriesUnder(`技能/${id}`).filter((e) => e.kind !== "dir").map((e) => e.path);
    for (const f of files) assert.ok(paths.includes(`技能/${id}/${f}`), `${id}/${f}`);
    assert.ok(!paths.some((p) => p.includes("__pycache__")), id);
  }
  const section = skills.section();
  assert.match(section, /- docx：Use this skill whenever the user wants to create, read, edit/);
  assert.match(section, /- xlsx：Use this skill any time a spreadsheet file/);
  assert.match(section, /- pdf：Use this skill whenever the user wants to do anything with PDF files/);
});

test("内置技能：文档协作、内部沟通、技能创建——按账号语言装中文或英文版，带上各自的文件，加载时不会把说明里的示例链接当成知识库引用", async () => {
  const expect: Record<"zh" | "en", Record<string, { folder: string; files: string[] }>> = {
    zh: {
      "doc-coauthoring": { folder: "文档协作", files: ["SKILL.md", "LICENSE.txt", "NOTICE.txt"] },
      "internal-comms": { folder: "内部沟通", files: ["SKILL.md", "LICENSE.txt", "NOTICE.txt", "examples/3p-updates.md", "examples/company-newsletter.md", "examples/faq-answers.md", "examples/incident-report.md", "examples/general-comms.md"] },
      "skill-creator": { folder: "技能创建", files: ["SKILL.md", "LICENSE.txt", "NOTICE.txt", "scripts/skill_check.py", "references/examples.md"] },
    },
    en: {
      "doc-coauthoring": { folder: "doc-coauthoring", files: ["SKILL.md", "LICENSE.txt", "NOTICE.txt"] },
      "internal-comms": { folder: "internal-comms", files: ["SKILL.md", "LICENSE.txt", "NOTICE.txt", "examples/3p-updates.md", "examples/company-newsletter.md", "examples/faq-answers.md", "examples/incident-report.md", "examples/general-comms.md"] },
      "skill-creator": { folder: "skill-creator", files: ["SKILL.md", "LICENSE.txt", "NOTICE.txt", "scripts/skill_check.py", "references/examples.md"] },
    },
  };
  for (const lang of ["zh", "en"] as const) {
    const { notes, skills, written } = setup(undefined, lang === "en" ? "en" : undefined);
    const dir = lang === "en" ? "Skills" : "技能";
    for (const [id, { folder, files }] of Object.entries(expect[lang])) {
      const res = await (await api(skills, "POST", "skills/builtin", { id })).json() as { imported: { name: string; folder: string; source: string }[]; created: string[] };
      assert.equal(res.imported[0].name, folder, `${lang} ${id}`);
      assert.equal(res.imported[0].source, `builtin:${id}`);
      assert.deepEqual(res.created, []);
      const paths = notes.entriesUnder(`${dir}/${folder}`).filter((e) => e.kind !== "dir").map((e) => e.path.slice(dir.length + folder.length + 2)).sort();
      assert.deepEqual(paths, [...files].sort(), `${lang} ${id}`);
      const md = notes.entriesUnder(`${dir}/${folder}`).find((e) => e.path.endsWith("/SKILL.md"))!.content ?? "";
      assert.equal(parseSkillHeader(md).name, folder);
      assert.ok(parseSkillHeader(md).description.length <= 600, `${lang} ${id}: the system prompt shows 600 characters`);
    }
    const [tool] = skills.tools();
    const ctx = { env: { SANDBOX: {} }, userId: "U", convId: "C", signal: new AbortController().signal } as unknown as ToolContext;
    for (const { folder } of Object.values(expect[lang])) {
      const out = await tool.run!({ name: folder }, ctx);
      assert.doesNotMatch(out.text, /这些链接在知识库里找不到|引用的知识库页面/, `${lang} ${folder}`);
    }
    assert.ok(written.has(`/workspace/skills/${expect[lang]["skill-creator"].folder}/scripts/skill_check.py`));
    // 示例里的待办写在代码块里，不会出现在用户的待办里
    assert.deepEqual(notes.allTasks().filter((t) => t.path.startsWith(dir + "/")), []);
  }
});

test("内置技能：品牌——没有品牌规范页时建模板，已有的不覆盖；页面里的附件随技能进沙盒", async () => {
  const { notes, skills, written } = setup();
  let res = await (await api(skills, "POST", "skills/builtin", { id: "brand" })).json() as { imported: { name: string; folder: string }[]; created: string[] };
  assert.equal(res.imported[0].name, "品牌");
  assert.deepEqual(res.created, ["品牌规范.md"]);
  const page = notes.linkedEntry("品牌规范")!;
  assert.match(page.content ?? "", /设置 → 品牌/);
  assert.deepEqual(notes.entriesUnder("技能/品牌").filter((e) => e.kind !== "dir").map((e) => e.path).sort(), ["技能/品牌/LICENSE.txt", "技能/品牌/NOTICE.txt", "技能/品牌/SKILL.md"]);

  // 用户填好了规范、拖进了 Logo；再添加一次不会覆盖
  await notes.saveBlob("附件/logo.png", new TextEncoder().encode("PNG"), "image/png", "web");
  await notes.saveMd({ id: page.id, path: page.path, baseRev: page.rev, content: "# 品牌规范\n\n主色 accent1 = 1078C3\n\n![[logo.png]]\n" }, "web");
  res = await (await api(skills, "POST", "skills/builtin", { id: "brand" })).json() as typeof res;
  assert.deepEqual(res.created, []);
  assert.match(notes.linkedEntry("品牌规范")!.content ?? "", /1078C3/);

  const [tool] = skills.tools();
  const ctx = { env: { SANDBOX: {} }, userId: "U", convId: "C", signal: new AbortController().signal } as unknown as ToolContext;
  const out = await tool.run!({ name: "品牌" }, ctx);
  assert.match(out.text, /## 引用的知识库页面：品牌规范[\s\S]*1078C3/);
  assert.match(out.text, /附件\/logo\.png.*skills\/品牌\/refs\/logo\.png/);
  assert.ok(written.has("/workspace/skills/品牌/refs/logo.png"));
});

test("内置技能：英文账号装英文版，页面叫 Brand Guidelines", async () => {
  const { notes, skills } = setup(undefined, "en");
  const body = await (await api(skills, "GET", "skills")).json() as { dir: string; builtin: { id: string; name: string; folder: string; page: string | null }[] };
  assert.equal(body.dir, "Skills");
  assert.deepEqual(body.builtin.find((b) => b.id === "brand"), { id: "brand", name: "Brand guidelines", description: body.builtin.find((b) => b.id === "brand")?.description, folder: "brand", installed: false, page: "Brand Guidelines" });
  const res = await (await api(skills, "POST", "skills/builtin", { id: "brand" })).json() as { imported: { name: string }[]; created: string[] };
  assert.equal(res.imported[0].name, "brand");
  assert.deepEqual(res.created, ["Brand Guidelines.md"]);
  assert.match(notes.entriesUnder("Skills/brand").find((e) => e.path.endsWith("SKILL.md"))?.content ?? "", /\[\[Brand Guidelines\]\]/);
});

test("内置技能：品牌——加载时附上设置里的品牌（THEME），两个 Logo 复制成 refs/logo-light、logo-dark", async () => {
  const light = { hash: "ab".repeat(32), mime: "image/svg+xml" as const, name: "Logo 横版.svg", size: 5 };
  const dark = { hash: "cd".repeat(32), mime: "image/png" as const, name: "white.png", size: 3 };
  let brand: ReturnType<typeof normalizeBrand> | null = null;
  const { skills, written } = setup(undefined, undefined, {
    brand: () => brand,
    brandLogo: async (ref) => new TextEncoder().encode(ref.hash === light.hash ? "<svg/>" : "PNG"),
  });
  await api(skills, "POST", "skills/builtin", { id: "brand" });
  const [tool] = skills.tools();
  const ctx = { env: { SANDBOX: {} }, userId: "U", convId: "C", signal: new AbortController().signal } as unknown as ToolContext;
  // 还没填：说明一下，不复制 Logo
  let out = await tool.run!({ name: "品牌" }, ctx);
  assert.match(out.text, /## 设置里的品牌\n\n「设置 → 品牌」里还没有填品牌资料/);
  assert.match(out.text, /字体用默认规范：标题 西文 Georgia，中文 Noto Sans CJK SC；正文 西文 Calibri，中文 Noto Sans CJK SC/);
  brand = normalizeBrand({ colors: { primary: "E07A2E", text: "2B2B2B" }, fonts: { heading: { latin: "Georgia", cjk: "微软雅黑" } }, company: "华东机械", logo: { light, dark } });
  out = await tool.run!({ name: "品牌" }, ctx);
  assert.match(out.text, /公司全称：华东机械/);
  assert.match(out.text, /颜色（6 位十六进制，不带 #）：主色 E07A2E，正文 2B2B2B/);
  assert.match(out.text, /skills\/品牌\/refs\/logo-light\.svg（原文件名 Logo 横版\.svg）/);
  assert.match(out.text, /```json\n\{"name":"华东机械","headFontFace":"Georgia","bodyFontFace":"Calibri","headFontEa":"微软雅黑","bodyFontEa":"Noto Sans CJK SC","colors":\{"dk1":"2B2B2B","lt1":"FFFFFF","accent1":"E07A2E"\}\}\n```/);
  assert.equal(new TextDecoder().decode(written.get("/workspace/skills/品牌/refs/logo-light.svg")), "<svg/>");
  assert.equal(new TextDecoder().decode(written.get("/workspace/skills/品牌/refs/logo-dark.png")), "PNG");
  // 别的技能不附
  await api(skills, "POST", "skills/builtin", { id: "pdf" });
  assert.doesNotMatch((await tool.run!({ name: "pdf" }, ctx)).text, /设置里的品牌/);
});

test("只含 Markdown 的技能包发布最终文档版本，重复导入不产生新通知", async () => {
  const { skills, notes, notifications } = setup();
  const data = zip({ "demo/SKILL.md": SKILL("demo", "示例") });
  await skills.importZip(data, "demo.zip", null);
  assert.ok(notes.seq() > 0);
  assert.deepEqual(notifications, [notes.seq()]);
  await skills.importZip(data, "demo.zip", null);
  assert.deepEqual(notifications, [notes.seq()]);
  await skills.addBuiltin("brand", null);
  assert.equal(notifications.at(-1), notes.seq());
});
