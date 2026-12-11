// iPhone / iPad / Mac App 里整屏用网页的页面：记忆、定时任务、运行统计、技能、品牌设置。
// 就是网页端的同一个页面（web/ui/*.tsx），原生只留导航栏。数据都在服务器上：
// /api/… 的请求交给 App（apiBridge.ts），App 带上登录信息转给服务器（Ardelva/Cloud/CloudBridge.swift）；
// 服务器推来的变化（WebSocket 在 App 手里）由 App 调 window.ardelva.changed 告诉页面；
// 跳到别的页面（对话、笔记）交给 App。要加一屏：在 SCREENS 里加一行，原生用 WebScreenView(path:) 打开。
import "../styles.css";
import "./embed.css";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { MemoryPage } from "../ui/Memory";
import { TasksPage } from "../ui/Tasks";
import { StatsPage } from "../ui/Stats";
import { SkillsPage } from "../ui/KnowledgeAdmin";
import { BrandSection } from "../ui/BrandSettings";
import { ToastHost } from "../ui/common";
import { useStore } from "../lib/store";
import { useNotes } from "../lib/notes";
import { applyLook, post, type Look } from "./bridge";
import { apiReply, installFetchShim } from "./apiBridge";

installFetchShim();

export const SCREENS: Record<string, () => ReactNode> = {
  "/memory": () => <MemoryPage menu={null} />,
  "/tasks": () => <TasksPage menu={null} />,
  "/stats": () => <StatsPage menu={null} />,
  "/skills": () => <SkillsPage menu={null} />,
  // 设置里的一节（网页设置页的同一个组件）
  "/settings/brand": () => <div className="page"><div className="page-inner"><BrandSection /></div></div>,
};

const mem = memoryLocation({ path: "/" });
const bare = (path: string) => path.split(/[?#]/)[0];

/// 这一屏以内的地址在这里切换；别的（/c/<id>、/notes/<id> 等）交给 App
function go(to: string, opts?: { replace?: boolean }) {
  if (SCREENS[bare(to)]) mem.navigate(to, opts);
  else post("nav", { href: to });
}

const useLocation = (): [string, (to: string, opts?: { replace?: boolean }) => void] => {
  const [path] = mem.hook();
  return [path, go];
};

function App() {
  const [path] = mem.hook();
  const screen = SCREENS[bare(path)];
  return (
    <Router hook={useLocation} searchHook={mem.searchHook}>
      {screen?.()}
      <ToastHost />
    </Router>
  );
}

createRoot(document.getElementById("root")!).render(<App />);

/// 服务器推来的变化（和 web/lib/sync.ts 里同名的事件一样处理）
const bump = (key: "memoryVersion" | "tasksVersion" | "calendarVersion" | "mailVersion" | "meetingsVersion" | "configVersion") =>
  useStore.setState((s) => ({ [key]: s[key] + 1 }) as Partial<ReturnType<typeof useStore.getState>>);
const CHANGED: Record<string, () => void> = {
  memory: () => bump("memoryVersion"),
  tasks: () => bump("tasksVersion"),
  calendar: () => bump("calendarVersion"),
  mail: () => bump("mailVersion"),
  meeting: () => bump("meetingsVersion"),
  config: () => bump("configVersion"),
  notes: () => { if (useNotes.getState().loaded) void useNotes.getState().refresh(); },
};

Object.assign(window, {
  ardelva: {
    /// 显示哪一屏（/memory、/tasks…）
    go: (path: string) => mem.navigate(path, { replace: true }),
    look: (l: Look) => applyLook(l),
    changed: (kind: string) => CHANGED[kind]?.(),
    apiReply,
  },
});
post("ready");
