import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const serverDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = join(serverDir, "..");

type Call = { cmd: string; args?: Record<string, unknown> };

function withMockWindow(platform: "android" | "windows" | null, fn: (calls: Call[]) => Promise<void> | void) {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const calls: Call[] = [];
  const listeners = new Map<string, Set<(e: Event) => void>>();
  (globalThis as Record<string, unknown>).window = {
    ardelvaShell: platform ? { platform, version: "0.1.0" } : undefined,
    Capacitor: platform === "android"
      ? {
          Plugins: {
            ArdelvaShell: {
              invoke: async (payload: Call) => {
                calls.push(payload);
                return { value: payload.cmd === "shell_save_file" ? payload.args?.filename : "ok" };
              },
            },
          },
        }
      : undefined,
    __TAURI_INTERNALS__: platform === "windows"
      ? {
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            calls.push({ cmd, args });
            return "ok";
          },
        }
      : undefined,
    addEventListener: (type: string, cb: (e: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: (e: Event) => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: (e: Event) => {
      for (const cb of listeners.get(e.type) ?? []) cb(e);
      return true;
    },
  };
  (globalThis as Record<string, unknown>).document = {
    hidden: true,
    title: "测试文档",
    hasFocus: () => false,
  };
  return Promise.resolve()
    .then(() => fn(calls))
    .finally(() => {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
    });
}

test("Android 壳桥接：文件保存、系统打印、系统分享、会议录音与后台通知", async () => {
  const mod = await import("../web/lib/shell.ts");

  // 1. 普通浏览器环境：全部返回 false / 空操作
  await withMockWindow(null, async (calls) => {
    assert.equal(mod.canShellShare(), false);
    assert.equal(await mod.shellSaveBlob(new Blob(["hello"], { type: "text/plain" }), "a.txt"), false);
    assert.equal(await mod.shellPrint("标题"), false);
    assert.equal(await mod.shellShare({ url: "https://app.ardelva.com/s/1" }), false);
    mod.shellRecording(true, "周会");
    mod.shellNotifyIfAway("Ardelva", "提醒", "/plan");
    assert.equal(calls.length, 0);
  });

  // 2. Windows 壳环境：不误调 Android 专用命令
  await withMockWindow("windows", async (calls) => {
    assert.equal(mod.canShellShare(), false);
    assert.equal(await mod.shellSaveBlob(new Blob(["hello"], { type: "text/plain" }), "a.txt"), false);
    assert.equal(await mod.shellPrint("标题"), false);
    assert.equal(await mod.shellShare({ url: "https://app.ardelva.com/s/1" }), false);
    mod.shellRecording(true, "周会");
    assert.equal(calls.length, 0);
  });

  // 3. Android 壳环境：全部 5 项能力正确调用 Capacitor ArdelvaShell.invoke
  await withMockWindow("android", async (calls) => {
    assert.equal(mod.canShellShare(), true);

    const saved = await mod.shellSaveBlob(new Blob(["PDF-DATA"], { type: "application/pdf" }), "报告.pdf");
    assert.equal(saved, true);
    assert.equal(calls.at(-1)?.cmd, "shell_save_file");
    assert.equal(calls.at(-1)?.args?.filename, "报告.pdf");
    assert.equal(calls.at(-1)?.args?.mime, "application/pdf");
    assert.equal(Buffer.from(String(calls.at(-1)?.args?.base64 ?? ""), "base64").toString("utf8"), "PDF-DATA");

    assert.equal(await mod.shellPrint("季度总结"), true);
    assert.deepEqual(calls.at(-1), { cmd: "shell_print", args: { title: "季度总结" } });

    assert.equal(await mod.shellShare({ title: "分享", url: "https://app.ardelva.com/s/abc" }), true);
    assert.deepEqual(calls.at(-1), { cmd: "shell_share", args: { title: "分享", url: "https://app.ardelva.com/s/abc" } });

    mod.shellRecording(true, "产品周会");
    assert.deepEqual(calls.at(-1), { cmd: "shell_recording", args: { active: true, title: "产品周会" } });
    mod.shellRecording(false);
    assert.deepEqual(calls.at(-1), { cmd: "shell_recording", args: { active: false, title: "" } });

    mod.shellNotifyIfAway("Ardelva", "提醒 · 站会", "/plan");
    assert.deepEqual(calls.at(-1), { cmd: "shell_notify", args: { title: "Ardelva", body: "提醒 · 站会", path: "/plan" } });
  });
});

test("Web Mobile 与 Android 原生侧已完整接入 5 项对等桥接", () => {
  const api = readFileSync(join(serverDir, "web/lib/api.ts"), "utf8");
  const printNote = readFileSync(join(serverDir, "web/ui/PrintNote.tsx"), "utf8");
  const planAlerts = readFileSync(join(serverDir, "web/lib/planAlerts.ts"), "utf8");
  const linkSharing = readFileSync(join(serverDir, "web/ui/LinkSharing.tsx"), "utf8");
  const meetings = readFileSync(join(serverDir, "web/lib/meetings.ts"), "utf8");
  const plugin = readFileSync(join(repoDir, "Android/android/app/src/main/java/ai/ardelva/android/ShellPlugin.java"), "utf8");
  const manifest = readFileSync(join(repoDir, "Android/android/app/src/main/AndroidManifest.xml"), "utf8");

  assert.match(api, /shellSaveBlob/);
  assert.match(printNote, /shellPrint/);
  assert.match(planAlerts, /shellNotifyIfAway/);
  assert.match(linkSharing, /canShellShare\(\)/);
  assert.match(linkSharing, /shellShare\(/);
  assert.match(meetings, /shellRecording\(true,/);
  assert.match(meetings, /shellRecording\(false\)/);
  for (const cmd of ["shell_save_file", "shell_print", "shell_share", "shell_recording"]) {
    assert.match(plugin, new RegExp(`"${cmd}"`), `ShellPlugin.java 缺少 ${cmd}`);
  }
  assert.match(manifest, /FOREGROUND_SERVICE_MICROPHONE/);
  assert.match(manifest, /\.RecordingService/);
});
