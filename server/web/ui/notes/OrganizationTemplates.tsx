import { useEffect, useState, useRef } from "react";
import { api } from "../../lib/api";
import { Orgs } from "../../lib/orgs";
import { NotesAPI, useNotes } from "../../lib/notes";
import { t } from "../../lib/i18n";
import { renderTemplate } from "../../../src/notes/template";
import { templatesIn, today, useNoteSettings } from "./Templates";
import { errorText } from "../common";

export type OrganizationTemplate = { space: string; id: string; title: string; root: string };
export function useOrganizationTemplates(root?: string) {
  const [list, set] = useState<OrganizationTemplate[]>([]);
  useEffect(() => {
    const c = new AbortController();
    async function load() {
      let path = root;
      if (!path) {
        const mine = await Orgs.mine(c.signal);
        if (!mine.single || !mine.orgs.length || mine.spacesEnabled === false) return;
        path = "/o/" + mine.orgs[0].id + "/spaces";
      }
      const result = await api<OrganizationTemplate[]>("GET", path + "/templates", undefined, {
        signal: c.signal,
      });
      if (!c.signal.aborted)
        set(
          result.map((item) => ({ ...item, root: path!, title: item.title.slice(3).replace(/\.md$/i, "") })),
        );
    }
    set([]);
    load().catch(() => {}); // Personal creation also works without an organization.
    return () => c.abort();
  }, [root]);
  return list;
}
export async function renderOrganizationTemplate(template: OrganizationTemplate, title: string) {
  // Fetch at the point of use, with the current document ACL.
  const item = await api<{ text: string; title: string; deleted: number }>(
    "GET",
    template.root + "/" + template.space + "/item/" + template.id,
  );
  if (item.deleted || !item.title.startsWith("模板/")) throw Error(t("文档不存在"));
  return renderTemplate(item.text, { title, date: today() });
}

export function SpaceTemplatePicker({
  base,
  title,
  apply,
}: {
  base: string;
  title: string;
  apply: (text: string) => void;
}) {
  const shared = useOrganizationTemplates(base.slice(0, base.lastIndexOf("/")));
  const [settings] = useNoteSettings();
  const notes = useNotes((s) => s.notes);
  useEffect(() => {
    if (!useNotes.getState().loaded) void useNotes.getState().refresh();
  }, []);
  const personal = templatesIn(Object.values(notes), settings);
  const [choice, select] = useState("");
  const [busy, wait] = useState(false);
  const generation = useRef(0);
  // Typing in the draft unmounts this picker. A late response must not overwrite the draft.
  useEffect(
    () => () => {
      generation.current++;
    },
    [title, base],
  );
  const [error, fail] = useState("");
  async function insert() {
    if (!choice || !title.trim() || busy) return;
    const request = ++generation.current;
    wait(true);
    fail("");
    try {
      const tpl = shared.find((x) => "org/" + x.id === choice);
      if (tpl) {
        const result = await renderOrganizationTemplate(tpl, title.trim());
        if (request === generation.current) apply(result.text);
      } else {
        const note = personal.find((x) => "personal/" + x.id === choice);
        if (!note) throw Error(t("文档不存在"));
        const { content } = await NotesAPI.read(note.id);
        if (request === generation.current)
          apply(renderTemplate(content ?? "", { title: title.trim(), date: today() }).text);
      }
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  }
  if (!shared.length && !personal.length) return null;
  return (
    <div>
      <div className="team-line template-choice">
        <select
          aria-label={t("模板")}
          className="select"
          disabled={busy}
          value={choice}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">{t("选择模板")}</option>
          {!!shared.length && (
            <optgroup label={t("组织模板")}>
              {shared.map((tpl) => (
                <option key={tpl.id} value={"org/" + tpl.id}>
                  {tpl.title}
                </option>
              ))}
            </optgroup>
          )}
          {!!personal.length && (
            <optgroup label={t("个人模板")}>
              {personal.map((tpl) => (
                <option key={tpl.id} value={"personal/" + tpl.id}>
                  {tpl.path.slice(settings.templateFolder.length + 1).replace(/\.md$/i, "")}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <button className="btn sm" disabled={!choice || !title.trim() || busy} onClick={insert}>
          {t("应用模板")}
        </button>
      </div>
      {choice && !title.trim() && <small>{t("请先填写标题")}</small>}
      {error && <div role="alert">{error}</div>}
    </div>
  );
}
