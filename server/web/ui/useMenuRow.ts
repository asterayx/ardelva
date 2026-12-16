import { useMemo } from "react";
import { useStore } from "../lib/store";
import { useNotes } from "../lib/notes";
import type { PinItem } from "../lib/pins";
import { t } from "../lib/i18n";

export interface MenuRow { key: string; href: string; title: string; kind: "note" | "conv"; id: string; tip?: string; icon?: string }

export function useMenuRow() {
  const conversations = useStore((s) => s.conversations);
  const notes = useNotes((s) => s.notes);
  // 置顶和最近打开里的一项：笔记、对话还在才列出（删掉的不列）
  return useMemo(() => {
    const byId = new Map(conversations.map((c) => [c.id.toUpperCase(), c]));
    return (it: PinItem): MenuRow | null => {
      if (it.kind === "note") {
        const n = notes[it.id] ?? notes[it.id.toUpperCase()];
        return n && !n.deleted ? { key: `n:${n.id}`, href: `/notes/${n.id}`, title: n.path.split("/").pop()!.replace(/\.md$/i, ""), kind: "note", id: n.id, tip: n.path, icon: n.icon } : null;
      }
      const c = byId.get(it.id.toUpperCase());
      return c ? { key: `c:${c.id}`, href: `/c/${c.id}`, title: c.title || t("新对话"), kind: "conv", id: c.id } : null;
    };
  }, [conversations, notes]);
}
