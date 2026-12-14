import { useState } from "react";
import { Lightbulb } from "lucide-react";
import { useLocation } from "wouter";
import { auth } from "../../lib/api";
import { t } from "../../lib/i18n";
import { NotesAPI, useNotes } from "../../lib/notes";
import { inspirationPath, isInspiration } from "../../lib/personalNote";
import { useSidebar } from "../../lib/sidebar";
import { errorText, toast } from "../common";
import { setPendingCursor } from "./Templates";

export function InspirationButton({ mobile = false }: { mobile?: boolean }) {
  const [location, navigate] = useLocation();
  const [creating, setCreating] = useState(false);
  const id = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const active = useNotes(s => !!id && isInspiration(s.notes[id]?.path ?? ""));
  async function create() {
    if (creating) return;
    setCreating(true);
    const account = auth.userId;
    try {
      if (!useNotes.getState().loaded) await useNotes.getState().refresh();
      if (account !== auth.userId) return;
      if (!useNotes.getState().loaded) throw Error(useNotes.getState().error || t("加载失败"));
      const { note } = await NotesAPI.save({ path: inspirationPath(), baseRev: 0, content: "" });
      if (account !== auth.userId) return;
      setPendingCursor(note.id, 0);
      if (mobile) useSidebar.getState().setDrawer(false);
      navigate("/notes/" + note.id);
    } catch (error) {
      toast(errorText(error));
    } finally {
      setCreating(false);
    }
  }
  return <button className={(mobile ? "" : "nav-item") + (active ? " active" : "")}
    disabled={creating} onClick={create} title={t("新建灵感")}>
    <Lightbulb size={mobile ? 20 : 16} strokeWidth={1.75}/><span>{t("灵感")}</span>
  </button>;
}
