import { accountKey } from "./account";
// 置顶：按账号同步的笔记和对话（GET/POST /api/pins，变化时推送 pins_changed），列在手机主菜单和侧栏的最上面。
// 本机 localStorage 存一份缓存：启动时先显示；点置顶时先改本机，服务器返回后以它为准。
import { create } from "zustand";
import { Pin, PinOff } from "lucide-react";
import { auth, api } from "./api";
import { t } from "./i18n";
import { floatTip } from "./pdfExports";
import { errorText } from "../ui/common";
import type { RecentItem as ServerItem } from "../../src/protocol";

const KEY = "ardelva.pins";
export interface PinItem { kind: "note" | "conv"; id: string }

const load = (): PinItem[] => { try { return JSON.parse(localStorage.getItem(accountKey(KEY)) ?? "[]") as PinItem[]; } catch { return []; } };
const save = (items: PinItem[]) => { try { localStorage.setItem(accountKey(KEY), JSON.stringify(items)); } catch { /* 存储已满 */ } };
const same = (a: PinItem, b: PinItem) => a.kind === b.kind && a.id.toUpperCase() === b.id.toUpperCase();

interface PinsState {
  items: PinItem[];
  isPinned(item: PinItem): boolean;
  /// 置顶或取消置顶（先改本机）；失败时回到原来的样子并抛出错误
  set(item: PinItem, pinned: boolean): Promise<void>;
  refresh(): Promise<void>;
  /// 服务器给出的完整列表（接口返回或 pins_changed 推送）
  apply(items: PinItem[]): void;
}

export const usePins = create<PinsState>((set, get) => {
  const setItems = (items: PinItem[]) => { save(items); set({ items }); };
  return {
    items: [],
    isPinned: (item) => get().items.some((x) => same(x, item)),
    async set(item, pinned) {
      const user = auth.userId;
      const before = get().items;
      setItems(pinned ? (before.some((x) => same(x, item)) ? before : [...before, item]) : before.filter((x) => !same(x, item)));
      if(auth.localLibrary)return;
      try {
        if (auth.syncedLibrary && item.kind==="note") {
          const {synchronize,useReplica}=await import("./personalSync");
          await synchronize();
          if (useReplica.getState().phase==="migration") throw Error("请先确认个人库同步");
        }
        if (user!==auth.userId || auth.changed()) throw Error(t("登录身份已更新"));
        const r = await api<{ items: ServerItem[] }>("POST", "/pins", { kind: item.kind, id: item.id, pinned });
        if (user===auth.userId && !auth.changed()) get().apply(r.items);
      } catch (e) {
        if (user===auth.userId && !auth.changed()) setItems(before);
        throw e;
      }
    },
    async refresh() {
      if(auth.localLibrary)return;
      const user=auth.userId;
      try {
        const r=await api<{ items: ServerItem[] }>("GET", "/pins");
        if (user===auth.userId && !auth.changed()) get().apply(r.items);
      } catch { /* 离线：先用缓存 */ }
    },
    apply(items) {
      if (!Array.isArray(items)) return;
      setItems(items.filter((x) => x && (x.kind === "note" || x.kind === "conv") && typeof x.id === "string").map((x) => ({ kind: x.kind, id: x.id })));
    },
  };
});

/// 菜单里的「置顶 / 取消置顶」一项（笔记的 ⋯、文件树右键、对话的 ⋯ 共用）
export function pinMenuItem(item: PinItem, isPinned: boolean) {
  return {
    label: isPinned ? t("取消置顶") : t("置顶"),
    icon: isPinned ? PinOff : Pin,
    run: () => { void usePins.getState().set(item, !isPinned).catch((e) => floatTip(errorText(e), undefined, true)); },
  };
}

export function restorePins() { usePins.getState().apply(load()); }
