import { useEffect, useRef, useState } from "react";
import { Lightbulb } from "lucide-react";
import { useLocation } from "wouter";
import { auth } from "../../lib/api";
import { t } from "../../lib/i18n";
import { NotesAPI, useNotes } from "../../lib/notes";
import { inspirationPath, isInspiration } from "../../lib/personalNote";
import { useSidebar } from "../../lib/sidebar";
import { errorText, toast } from "../common";
import { setDiscardIfEmpty, setPendingCursor } from "./Templates";

async function createInspiration() {
  const account = auth.userId;
  try {
    if (!useNotes.getState().loaded) await useNotes.getState().refresh();
    if (account !== auth.userId) return;
    if (!useNotes.getState().loaded) throw Error(useNotes.getState().error || t("加载失败"));
    const { note } = await NotesAPI.save({ path: inspirationPath(), baseRev: 0, content: "" });
    if (account !== auth.userId) return;
    setPendingCursor(note.id, 0);
    setDiscardIfEmpty(note.id, note.path);
    return "/notes/" + note.id;
  } catch (error) {
    toast(errorText(error));
    return undefined;
  }
}

// 兼容旧书签。与点侧栏的「灵感」共用创建路径，后退不会再创建一篇。
export function LegacyTranslateLink() {
  const [, navigate] = useLocation();
  const pending = useRef<Promise<string | undefined> | null>(null);
  useEffect(() => {
    let active = true;
    pending.current ??= createInspiration();
    void pending.current.then(path => {
      if (active) navigate(path ?? "/notes", { replace: true });
    });
    return () => { active = false; };
  }, [navigate]);
  return <div className="empty page-loading">{t("正在跳转…")}</div>;
}

export function InspirationButton({ mobile = false }: { mobile?: boolean }) {
  const [location, navigate] = useLocation();
  const [creating, setCreating] = useState(false);
  const id = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const active = useNotes(s => !!id && isInspiration(s.notes[id]?.path ?? ""));
  async function create() {
    if (creating) return;
    setCreating(true);
    try {
      const path = await createInspiration();
      if (!path) return;
      if (mobile) useSidebar.getState().setDrawer(false);
      navigate(path);
    } finally {
      setCreating(false);
    }
  }
  return <button className={(mobile ? "" : "nav-item") + (active ? " active" : "")}
    disabled={creating} onClick={create} title={t("新建灵感")}>
    <Lightbulb size={mobile ? 20 : 16} strokeWidth={1.75}/><span>{t("灵感")}</span>
  </button>;
}
