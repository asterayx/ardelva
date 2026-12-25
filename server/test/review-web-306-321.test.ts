import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const web = (p: string) => {
  const src = readFileSync(resolve(import.meta.dirname, "../web", p), "utf8");
  if (p !== "styles.css") return src;
  return src.replace(/@import\s+"\.\/([^"]+)";/g, (_, f: string) => readFileSync(resolve(import.meta.dirname, "../web", f), "utf8"));
};

test("#306 z-index 层级：--z-dialog 高于目录助理抽屉 70，且 FolderAgent / DocumentPreview 使用 useEscape", () => {
  const css = web("styles.css");
  const dialog = Number(/--z-dialog:\s*(\d+)/.exec(css)?.[1] ?? 0);
  const modal = Number(/--z-modal:\s*(\d+)/.exec(css)?.[1] ?? 0);
  assert.ok(dialog > modal - 10, `--z-dialog (${dialog}) 必须大于 folder-agent-host (${modal - 10})`);

  const tree = web("ui/notes/Tree.tsx");
  assert.ok(/function FolderAgent[\s\S]*?useEscape\(onClose\)/.test(tree));

  const preview = web("ui/notes/DocumentPreview.tsx");
  assert.ok(/useEscape\(\(\) => expand\(false\), expanded\)/.test(preview));
});

test("#307 暗色模式：代码高亮、打印预览栏、Toast 与企业指标卡均使用 CSS 变量", () => {
  const css = web("styles.css");
  assert.ok(css.includes("--syn-kw:") && css.includes("--syn-str:") && css.includes("--syn-num:"));
  assert.ok(/html\.print-page\s*\{[^}]*--ink:/.test(css));
  assert.ok(/\.toast\s*\{[^}]*background:\s*var\(--ink\)/.test(css));

  const editor = web("ui/notes/NoteEditor.tsx");
  assert.equal(editor.includes("#8250df"), false);
  assert.ok(editor.includes("var(--syn-kw)"));

  const ent = web("ui/enterprise.css");
  assert.ok(ent.includes("var(--ent-hero-bg)"));
});

test("#308 i18n：WritingAssistant 与 EnterpriseSetup 已接入 t() 并在英文词典补齐词条", () => {
  const wa = web("ui/WritingAssistant.tsx");
  assert.ok(/import\s*\{[^}]*\bt\b[^}]*\}\s*from\s*"\.\.\/lib\/i18n"/.test(wa));
  const enNotes = web("i18n/en/notes.ts");
  for (const key of ["网页翻译", "图文对照", "讨论纪要", "分章长文", "追加到当前文档", "切换到文档问答"]) {
    assert.ok(enNotes.includes(`"${key}":`), `en/notes.ts 缺少 ${key}`);
  }
  const enOrg = web("i18n/en/org.ts");
  for (const key of ["建立企业组织", "选择个人资料", "确认发布范围", "确认创建并发布", "查看我的可导入资料"]) {
    assert.ok(enOrg.includes(`"${key}":`), `en/org.ts 缺少 ${key}`);
  }
});

test("#309 已移除 MailCampaigns / Tables / Chat / WritingAssistant / RecoveryDialog / ReplicaStatus 中的原生 confirm/alert/prompt", () => {
  for (const f of [
    "ui/MailCampaigns.tsx",
    "ui/Tables.tsx",
    "ui/Chat.tsx",
    "ui/WritingAssistant.tsx",
    "ui/notes/RecoveryDialog.tsx",
    "ui/notes/ReplicaStatus.tsx",
  ]) {
    const src = web(f);
    assert.equal(/\bwindow\.(?:confirm|alert|prompt)\s*\(|\b(?:alert|prompt)\s*\(|\bconfirm\s*\(\s*["'`]/.test(src), false, `${f} 仍存在原生弹窗调用`);
  }
});

test("#310/#311 响应式与无障碍：rec-menu 有 max-width，Palette/Lightbox/HtmlViewer 具备焦点陷阱与 Esc", () => {
  const css = web("styles.css");
  assert.ok(/\.rec-menu\s*\{[^}]*max-width:\s*calc\(100vw - 24px\)/.test(css));
  assert.ok(css.includes(".cfg-param-row"));

  assert.ok(web("ui/notes/Palette.tsx").includes("useFocusTrap("));
  assert.ok(web("ui/common.tsx").includes('aria-label={t("图片预览")}'));
  assert.ok(web("ui/HtmlPreview.tsx").includes("useFocusTrap("));
  assert.ok(web("ui/MobileMenu.tsx").includes('e.key === "Escape"'));
  assert.ok(web("ui/Notes.tsx").includes('aria-label={t("关闭")}'));
});

test("#312-#321 典型用户场景修复回归检查", () => {
  assert.ok(web("App.tsx").includes('state === "offline"'));
  assert.ok(web("ui/Notes.tsx").includes("onRestore"));
  assert.ok(web("ui/TableImport.tsx").includes("editedCols"));
  assert.ok(web("ui/Tables.tsx").includes("setRowDialog(r)"));
  assert.ok(web("ui/Calendar.tsx").includes("setPendingSub(nid, sub)"));
  assert.ok(web("ui/Chat.tsx").includes("{running && <button"));
  assert.ok(web("ui/Sidebar.tsx").includes(".modal-scrim"));
  const macAccount = readFileSync(resolve(import.meta.dirname, "../../Mac/Account.swift"), "utf8");
  assert.ok(macAccount.includes('URLQueryItem(name: "prompt", value: "login")'));
});
