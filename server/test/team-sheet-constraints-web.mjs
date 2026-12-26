// Real browser E2E for TeamSheet required/unique/auto_number/approval addRow & approval workflow (PR #514 R3-P1-02).
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const ADMIN_TOKEN = "admin-sheet-token";
const EDITOR_TOKEN = "editor-sheet-token";
const dev = await startDevServer(18884, ADMIN_TOKEN, { [EDITOR_TOKEN]: "editor1" });
let browser;

async function req(token, method, path, body) {
  const res = await fetch(`${dev.base}/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function openSpaceAs(context, token, orgId, spaceId, itemId) {
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${dev.base}/spaces?org=${orgId}&space=${spaceId}&item=${itemId}`);
  await page.getByPlaceholder("访问令牌").fill(token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page.getByRole("button", { name: "添加记录", exact: true }).waitFor();
  return { page, errors };
}

try {
  // 1. Admin creates org, invites editor1, creates space, grants editor1 "editor" role
  const { org } = await req(ADMIN_TOKEN, "POST", "/orgs", { name: "约束验收组" });
  const orgPath = `/o/${org.id}`;
  const { code } = await req(ADMIN_TOKEN, "POST", `${orgPath}/invite-links`, { role: "member", days: 1, maxUses: 5 });
  await req(EDITOR_TOKEN, "POST", "/orgs/join", { code });
  const space = await req(ADMIN_TOKEN, "POST", `${orgPath}/spaces`, { name: "研发台账" });
  await req(ADMIN_TOKEN, "POST", `${orgPath}/spaces/${space.id}/access`, { subject: "*", role: "editor", version: 1 });

  // 2. Admin creates personal table with required+unique (no default) + auto_number + created_time and copies to space
  const personal = await req(ADMIN_TOKEN, "POST", "/tables", {
    name: "编码台账",
    columns: [
      { name: "编号", type: "auto_number", prefix: "C-", pad: 2 },
      { name: "编码", type: "text", required: true, unique: true },
      { name: "说明", type: "text" },
      { name: "创建时间", type: "created_time" },
    ],
  });
  await req(ADMIN_TOKEN, "POST", `/tables/${personal.id}/rows`, { rows: [{ 编码: "INIT-1", 说明: "初始" }] });
  const listRes = await req(ADMIN_TOKEN, "GET", "/tables");
  const copied = await req(ADMIN_TOKEN, "POST", `${orgPath}/spaces/${space.id}/copyTables`, {
    seq: listRes.seq,
    ids: [personal.id],
  });
  const itemId = copied.id;

  browser = await launchBrowser();

  // 3. Admin browser session: missing required, duplicate unique, valid add -> auto_number C-02
  const adminCtx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
  const admin = await openSpaceAs(adminCtx, ADMIN_TOKEN, org.id, space.id, itemId);
  const adminDlg = admin.page.getByRole("dialog");

  await admin.page.getByRole("button", { name: "编码 1", exact: true }).getByText("INIT-1").waitFor();

  // Click 添加记录 -> modal opens with 编码 input
  await admin.page.getByRole("button", { name: "添加记录", exact: true }).click();
  await adminDlg.getByLabel("编码", { exact: true }).waitFor();

  // 3a. Missing required -> server rejects, modal stays open with alert
  await adminDlg.getByRole("button", { name: "保存", exact: true }).click();
  await adminDlg.locator("[role=alert]").filter({ hasText: /必填/ }).waitFor();

  // 3b. Duplicate unique -> server rejects, modal stays open with alert
  await adminDlg.getByLabel("编码", { exact: true }).fill("INIT-1");
  await adminDlg.getByRole("button", { name: "保存", exact: true }).click();
  await adminDlg.locator("[role=alert]").filter({ hasText: /唯一/ }).waitFor();

  // 3c. Valid add -> closes modal, allocates C-02, persists ADM-1
  await adminDlg.getByLabel("编码", { exact: true }).fill("ADM-1");
  await adminDlg.getByRole("button", { name: "保存", exact: true }).click();
  await adminDlg.waitFor({ state: "hidden" });
  await admin.page.getByRole("button", { name: "编码 2", exact: true }).getByText("ADM-1").waitFor();
  await admin.page.getByText("C-02", { exact: true }).waitFor();

  // 4. Non-admin editor browser session: missing required, duplicate unique, valid add -> C-03
  const editorCtx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
  const editor = await openSpaceAs(editorCtx, EDITOR_TOKEN, org.id, space.id, itemId);
  const editorDlg = editor.page.getByRole("dialog");

  await editor.page.getByRole("button", { name: "添加记录", exact: true }).click();
  await editorDlg.getByLabel("编码", { exact: true }).waitFor();

  // 4a. Missing required
  await editorDlg.getByRole("button", { name: "保存", exact: true }).click();
  await editorDlg.locator("[role=alert]").filter({ hasText: /必填/ }).waitFor();

  // 4b. Duplicate unique
  await editorDlg.getByLabel("编码", { exact: true }).fill("ADM-1");
  await editorDlg.getByRole("button", { name: "保存", exact: true }).click();
  await editorDlg.locator("[role=alert]").filter({ hasText: /唯一/ }).waitFor();

  // 4c. Valid add
  await editorDlg.getByLabel("编码", { exact: true }).fill("ED-1");
  await editorDlg.getByRole("button", { name: "保存", exact: true }).click();
  await editorDlg.waitFor({ state: "hidden" });
  await editor.page.getByRole("button", { name: "编码 3", exact: true }).getByText("ED-1").waitFor();
  await editor.page.getByText("C-03", { exact: true }).waitFor();

  // 5. Approval permission enforcement: Admin turns on 修改需审批 for 编码
  await admin.page.locator("summary", { hasText: "行列权限" }).click();
  const codePermRow = admin.page.locator(".team-line", { hasText: "编码" }).first();
  await codePermRow.getByLabel("修改需审批").check();
  await admin.page.getByRole("button", { name: "保存权限", exact: true }).click();
  // Wait for reload after saving permissions
  await admin.page.waitForTimeout(400);

  // 5a. Editor reloads: 编码 is approval-gated so editor cannot fill it directly on addRow -> server rejects empty addRow
  await editor.page.reload();
  await editor.page.getByRole("button", { name: "添加记录", exact: true }).waitFor();
  await editor.page.getByRole("button", { name: "添加记录", exact: true }).click();
  // Modal must NOT open for forbidden approval-gated column; server rejects with 必填 alert
  assert.equal(await editorDlg.count(), 0);
  await editor.page.locator("[role=alert]").filter({ hasText: /必填/ }).waitFor();

  // 5b. Admin can STILL add via modal on approval-gated required column -> C-04
  await admin.page.getByRole("button", { name: "添加记录", exact: true }).click();
  await adminDlg.getByLabel("编码", { exact: true }).fill("ADM-2");
  await adminDlg.getByRole("button", { name: "保存", exact: true }).click();
  await adminDlg.waitFor({ state: "hidden" });
  await admin.page.getByRole("button", { name: "编码 4", exact: true }).getByText("ADM-2").waitFor();
  await admin.page.getByText("C-04", { exact: true }).waitFor();

  // 5c. Editor proposes modifying row 3 (ED-1 -> ED-99) -> enters 待审批; Admin approves -> updates to ED-99
  await editor.page.getByRole("button", { name: "编码 3", exact: true }).click();
  await editorDlg.getByLabel("单元格内容", { exact: true }).fill("ED-99");
  await editorDlg.getByRole("button", { name: "保存", exact: true }).click();
  await editorDlg.waitFor({ state: "hidden" });
  await editor.page.locator(".team-card", { hasText: "待审批" }).getByText(/ED-99/).waitFor();

  await admin.page.reload();
  const pendingCard = admin.page.locator(".team-card", { hasText: "待审批" });
  await pendingCard.getByText(/ED-99/).waitFor();
  await pendingCard.getByRole("button", { name: "批准", exact: true }).click();
  await admin.page.getByRole("button", { name: "编码 3", exact: true }).getByText("ED-99").waitFor();

  // 6. R4-P1-02: Unique column with fixed default ("NEW") -> modal pre-fills default; 1st add accepts default,
  // 2nd add shows unique error then succeeds after editing to "NEW-2"; approval toggle blocks non-admin bypass.
  const uniqDefPersonal = await req(ADMIN_TOKEN, "POST", "/tables", {
    name: "默认唯一台账",
    columns: [
      { name: "编号", type: "auto_number", prefix: "U-", pad: 2 },
      { name: "编码", type: "text", required: true, unique: true, defaultValue: "NEW" },
      { name: "备注", type: "text" },
    ],
  });
  const listRes2 = await req(ADMIN_TOKEN, "GET", "/tables");
  const copied2 = await req(ADMIN_TOKEN, "POST", `${orgPath}/spaces/${space.id}/copyTables`, {
    seq: listRes2.seq,
    ids: [uniqDefPersonal.id],
  });
  const item2Id = copied2.id;

  await admin.page.goto(`${dev.base}/spaces?org=${org.id}&space=${space.id}&item=${item2Id}`);
  await admin.page.getByRole("button", { name: "添加记录", exact: true }).waitFor();
  await editor.page.goto(`${dev.base}/spaces?org=${org.id}&space=${space.id}&item=${item2Id}`);
  await editor.page.getByRole("button", { name: "添加记录", exact: true }).waitFor();

  // 6a. Editor adds row 1 accepting pre-filled default "NEW" -> U-01
  await editor.page.getByRole("button", { name: "添加记录", exact: true }).click();
  await editorDlg.getByLabel("编码", { exact: true }).waitFor();
  assert.equal(await editorDlg.getByLabel("编码", { exact: true }).inputValue(), "NEW");
  await editorDlg.getByRole("button", { name: "保存", exact: true }).click();
  await editorDlg.waitFor({ state: "hidden" });
  await editor.page.getByRole("button", { name: "编码 1", exact: true }).getByText("NEW").waitFor();
  await editor.page.getByText("U-01", { exact: true }).waitFor();

  // 6b. Editor adds row 2: keeping default "NEW" fails with unique error; editing to "NEW-2" succeeds -> U-02
  await editor.page.getByRole("button", { name: "添加记录", exact: true }).click();
  await editorDlg.getByLabel("编码", { exact: true }).waitFor();
  assert.equal(await editorDlg.getByLabel("编码", { exact: true }).inputValue(), "NEW");
  await editorDlg.getByRole("button", { name: "保存", exact: true }).click();
  await editorDlg.locator("[role=alert]").filter({ hasText: /唯一/ }).waitFor();
  await editorDlg.getByLabel("编码", { exact: true }).fill("NEW-2");
  await editorDlg.getByRole("button", { name: "保存", exact: true }).click();
  await editorDlg.waitFor({ state: "hidden" });
  await editor.page.getByRole("button", { name: "编码 2", exact: true }).getByText("NEW-2").waitFor();
  await editor.page.getByText("U-02", { exact: true }).waitFor();

  // 6c. Admin turns on 修改需审批 for 编码 -> editor cannot bypass approval via addRow modal; admin still adds NEW-3 -> U-03
  await admin.page.reload();
  await admin.page.getByRole("button", { name: "添加记录", exact: true }).waitFor();
  await admin.page.locator("summary", { hasText: "行列权限" }).click();
  const codePermRow2 = admin.page.locator(".team-line", { hasText: "编码" }).first();
  await codePermRow2.getByLabel("修改需审批").check();
  await admin.page.getByRole("button", { name: "保存权限", exact: true }).click();
  await admin.page.waitForTimeout(400);

  await editor.page.reload();
  await editor.page.getByRole("button", { name: "添加记录", exact: true }).waitFor();
  await editor.page.getByRole("button", { name: "添加记录", exact: true }).click();
  assert.equal(await editorDlg.count(), 0, "non-admin editor must not open direct-write modal for approval-gated unique column");
  await editor.page.locator("[role=alert]").filter({ hasText: /唯一/ }).waitFor();

  await admin.page.getByRole("button", { name: "添加记录", exact: true }).click();
  await adminDlg.getByLabel("编码", { exact: true }).waitFor();
  assert.equal(await adminDlg.getByLabel("编码", { exact: true }).inputValue(), "NEW");
  await adminDlg.getByLabel("编码", { exact: true }).fill("NEW-3");
  await adminDlg.getByRole("button", { name: "保存", exact: true }).click();
  await adminDlg.waitFor({ state: "hidden" });
  await admin.page.getByRole("button", { name: "编码 3", exact: true }).getByText("NEW-3").waitFor();
  await admin.page.getByText("U-03", { exact: true }).waitFor();

  assert.deepEqual(admin.errors, []);
  assert.deepEqual(editor.errors, []);
  console.log("✓ chromium TeamSheet required/unique/default/auto_number/approval addRow & approval E2E");
  await adminCtx.close();
  await editorCtx.close();
} finally {
  await browser?.close();
  dev.stop();
}
