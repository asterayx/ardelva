import { parseTableEmbed } from "../../src/tables/embed";
import type { Sheet } from "../../src/org/spaceTypes";
import { setFrontmatter, parseProperties, splitFrontmatterBlock } from "../../src/notes/properties";
import { PropertiesPanel } from "./notes/Properties";
import { useEffect, useRef, useState } from "react";
import { Cloud, ListTree, Sparkles } from "lucide-react";
import { NoteSurface } from "./notes/NoteSurface";
import type { EditorHandle, NoteSource, SaveState } from "./notes/NoteEditor";
import { Outline, type OutlineItem } from "./notes/Outline";
import { api, APIError } from "../lib/api";
import { draftSlot, type NoteDraft } from "../lib/drafts";
import { resolveLink, type NoteMeta } from "../lib/notes";
import { t } from "../lib/i18n";
import { Modal, errorText } from "./common";
import { documentName, formatOf, type Entry, type Item, type SpaceData } from "../../src/org/spaceTypes";

function metadata(item: Item): NoteMeta {
  return {
    id: item.id,
    title: item.title,
    path: documentName(item.title, item.kind),
    kind: item.kind === "file" ? "file" : "md",
    rev: item.rev,
    seq: item.rev,
    mtime: item.modified,
    deleted: !!item.deleted,
    tags: item.tags ?? [],
    size: 0,
    hash: "",
  };
}
type Document = Item & { text: string };
type Props = {
  item: Document;
  s: SpaceData;
  base: string;
  go: (id: string) => void;
  upload?: (file: File) => Promise<string | null>;
  refresh?: () => void;
  editing?: boolean;
  setEditing?: (value: boolean) => void;
  preview?: boolean;
  change?: (text: string) => void;
  initial?: string;
  onTag?: (tag: string) => void;
};

export const roomKey = (s: SpaceData, base: string) => "space:" + s.actor + ":" + base;
export function pendingDraft(s: SpaceData, base: string, item: Item) {
  return draftSlot<NoteDraft>(roomKey(s, base), item.id).read();
}

export function NetworkNote({
  item,
  s,
  base,
  go,
  upload,
  refresh,
  editing,
  setEditing,
  preview,
  change,
  initial,
  onTag,
}: Props) {
  const editor = useRef<EditorHandle | null>(null);
  const [props, inspect] = useState(false);
  const [outline, show] = useState(false);
  const [headings, structure] = useState<{ items: OutlineItem[]; active: number }>({ items: [], active: -1 });
  const [state, status] = useState<SaveState>("saved");
  const [error, fail] = useState<string | null>(null);
  const [conflict, compare] = useState<{ text: string; rev: number }>();
  const barrier = useRef(false);
  const accepted = useRef<number | undefined>(undefined);
  const [assistant, ask] = useState<{
    question: string;
    selection: string;
    result?: string;
    error?: string;
    busy?: boolean;
    original: string;
    from: number;
    to: number;
  }>();
  const files = useRef<HTMLInputElement>(null);
  const images = useRef(new Map<string, Promise<string | null>>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const pending of images.current.values())
        void pending.then((url) => url && URL.revokeObjectURL(url));
      images.current.clear();
    };
  }, []);
  const list = () => s.items.filter((x) => !x.deleted && x.kind !== "table").map(metadata);
  const note = metadata(item);
  const path = base + "/save/" + item.id;
  const io: NoteSource = {
    key: roomKey(s, base),
    list,
    transient: !!change,
    changed: change,
    blocked: () => barrier.current,
    table: {
      open: go,
      async load(source) {
        const q = parseTableEmbed(source);
        const target = s.items.find(
          (x) => x.kind === "table" && !x.deleted && (x.id === q.table || x.title === q.table),
        );
        if (!target) throw Error(t("找不到文档或无权访问"));
        const page = (view = "") =>
          api<Sheet>("POST", base + "/page/" + target.id, { view, limit: Math.min(100, q.limit) });
        let result = await page();
        const view = result.views.find((v) => v.name === q.view || v.id === q.view);
        if (q.view && !view) throw Error(t("找不到视图"));
        if (view) result = await page(view.id);
        const fields = result.fields.filter((c) => !view?.hidden.includes(c.id));
        const selected = q.columns.length
          ? q.columns.flatMap((k) => fields.filter((f) => f.id === k || f.name === k))
          : fields;
        // Resolved relation labels come from the authorized network engine.
        // Never pass organization ids into the personal link picker.
        const columns = selected.map((f) => ({ ...f, type: "text" as const }));
        const rows = result.rows
          .filter((r) => !r.deleted)
          .map((r) => ({
            id: r.id,
            rev: 0,
            seq: 0,
            created: 0,
            mtime: 0,
            links: {},
            values: Object.fromEntries(columns.map((c) => [c.id, r.display?.[c.id] ?? r.cells[c.id] ?? ""])),
          }));
        return {
          table: { id: target.id, name: target.title },
          view: view ?? null,
          columns,
          rows,
          total: result.total,
          errors: q.errors,
          markdown: "",
        };
      },
    },
    async read(id) {
      if (id === item.id) return { note, content: item.text };
      const other = await api<Entry>("GET", base + "/detail/" + id);
      if (formatOf(other.kind) !== "markdown") throw Error(t("文档不存在"));
      return { note: metadata(other), content: other.text };
    },
    async save(body, opts) {
      if (change) return { note };
      if (!editing || body.id !== item.id || barrier.current) throw Error(t("无法保存"));
      try {
        const rev = accepted.current ?? body.baseRev;
        const result = await api<{ rev: number; content?: string }>(
          "POST",
          path,
          { text: body.content, rev },
          opts?.keepalive && new Blob([body.content]).size < 60000 ? { keepalive: true } : undefined,
        );
        accepted.current = undefined;
        if (mounted.current) refresh?.();
        return { note: { ...note, rev: result.rev }, content: result.content };
      } catch (e) {
        if (e instanceof APIError && [403, 404, 409].includes(e.status)) {
          barrier.current = true;
          if (e.status === 409 && mounted.current) {
            const latest = e.conflict?.rev
              ? { rev: e.conflict.rev, text: e.conflict.current }
              : await api<Entry>("GET", base + "/detail/" + item.id);
            compare(latest);
          } else refresh?.();
        }
        throw e;
      }
    },
    image(file) {
      const key = file.id + ":" + file.rev;
      if (!images.current.has(key))
        images.current.set(
          key,
          api<{ bytes: string }>("GET", base + "/file/" + file.id)
            .then(({ bytes }) =>
              URL.createObjectURL(new Blob([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))])),
            )
            .catch(() => null),
        );
      return images.current.get(key)!;
    },
  };
  const open = (target: string) => {
    const [name, sub] = target.split("#");
    if (!name && sub) {
      editor.current?.jumpToSub(sub);
      return;
    }
    const entries = list();
    const path = resolveLink(
      name,
      entries.map((x) => x.path),
      note.path,
    );
    const hit = entries.find((x) => x.path === (path ?? name));
    if (hit && !change) go(hit.id);
    else fail(t("找不到文档或无权访问"));
  };
  const openAI = (question = "") => {
    const view = editor.current?.view;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    ask({
      question,
      from,
      to,
      selection: view.state.sliceDoc(from, to),
      original: view.state.doc.toString(),
    });
  };
  async function request() {
    if (!assistant || !assistant.question.trim()) return;
    const current = assistant;
    const pending = { ...current, busy: true, error: undefined };
    ask(pending);
    try {
      const { answer } = await api<{ answer: string }>("POST", base + "/synthesize/" + note.id, {
        mode: "document",
        question: current.question,
        selection: current.selection,
        rev: item.rev,
        ...(editing ? { draft: current.original } : {}),
      });
      ask((prev) => (prev === pending ? { ...current, result: answer, error: undefined } : prev));
    } catch (e) {
      ask((prev) => (prev === pending ? { ...current, busy: false, error: errorText(e) } : prev));
    }
  }
  const insert = (replace: boolean) => {
    const view = editor.current?.view;
    if (!assistant?.result || !view || view.state.readOnly) return;
    if (view.state.doc.toString() !== assistant.original) {
      fail(t("文档已变化，请重新生成建议"));
      ask(undefined);
      return;
    }
    const from = replace ? assistant.from : assistant.to;
    view.dispatch({ changes: { from, to: assistant.to, insert: assistant.result }, userEvent: "input" });
    ask(undefined);
  };
  const text = props ? (editor.current?.view?.state.doc.toString() ?? item.text) : "";
  const fields = parseProperties(splitFrontmatterBlock(text)?.fm ?? "");
  return (
    <section className="library-note" data-location="network">
      {!preview && !change && (
        <div className="team-line">
          <Cloud size={15} aria-label={t("网络文件夹")} />
          {setEditing && (
            <button
              className="btn sm"
              disabled={!!conflict}
              onClick={async () => {
                if (editing) {
                  if (!(await editor.current?.saveNow())) return;
                  refresh?.();
                }
                setEditing(!editing);
              }}
            >
              {editing ? t("保存") : t("编辑")}
            </button>
          )}
          {editing && (
            <button className="btn sm ghost" onClick={() => inspect(!props)}>
              {t("文档属性")}
            </button>
          )}
          <button className="btn sm ghost" onClick={() => show(true)}>
            <ListTree size={15} />
            {t("大纲")}
          </button>
          <button className="btn sm ghost" onClick={() => openAI()}>
            <Sparkles size={15} />
            {t("AI 助理")}
          </button>
          {editing && (
            <small role="status">
              {state === "saved"
                ? t("已保存")
                : state === "saving"
                  ? t("正在保存…")
                  : state === "dirty"
                    ? t("未保存")
                    : t("保存失败")}
            </small>
          )}
        </div>
      )}
      {props &&
        editing &&
        (fields ? (
          <PropertiesPanel
            tags={[...new Set(s.items.flatMap((x) => x.tags ?? []))]}
            props={fields}
            onChange={(values) => {
              const h = editor.current;
              if (!h?.view || h.view.state.doc.toString() !== text) return;
              const next = setFrontmatter(text, values);
              h.replaceAll(next, splitFrontmatterBlock(next)?.end ?? 0);
              inspect(false);
            }}
            onRaw={() => {
              inspect(false);
              editor.current?.jumpTo(4);
            }}
          />
        ) : (
          <small>{t("请在原文中修改复杂属性")}</small>
        ))}
      {error && (
        <div role="alert" className="notes-error">
          {error}
          {editing && !barrier.current && (
            <button className="btn sm" onClick={() => void editor.current?.saveNow()}>
              {t("重试")}
            </button>
          )}
        </div>
      )}
      {conflict && (
        <section className="team-card">
          <strong>
            {t("检测到冲突，请对照最新内容修改下方草稿。")} v{conflict.rev}
          </strong>
          <pre>{conflict.text}</pre>
          <button
            className="btn"
            onClick={() => {
              accepted.current = conflict.rev;
              barrier.current = false;
              compare(undefined);
              void editor.current?.saveNow();
            }}
          >
            {t("已核对，以此版本为基准")}
          </button>
        </section>
      )}
      <input
        hidden
        type="file"
        multiple
        ref={files}
        onChange={(e) => {
          editor.current?.upload(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <NoteSurface
        note={note}
        source={io}
        readOnly={!editing}
        selectionToolbar={!!editing && !change}
        onTag={onTag}
        onOpen={open}
        onUpload={upload ?? (async () => null)}
        onAI={change ? undefined : (_, q) => openAI(q)}
        onState={(st, msg) => {
          status(st);
          fail(msg ?? null);
        }}
        onOutline={(items, active) => structure({ items, active })}
        handle={(h) => {
          editor.current = h;
          if (initial !== undefined && editing)
            queueMicrotask(() => {
              if (h.view?.dom.isConnected) h.replaceAll(initial, 0);
            });
        }}
        toolbar={
          change
            ? undefined
            : {
                get: () => editor.current,
                onAI: () => openAI(),
                onAttach: () => files.current?.click(),
                onError: fail,
              }
        }
      />
      {outline && (
        <Modal title={t("大纲")} onClose={() => show(false)}>
          <Outline
            compact
            {...headings}
            onJump={(pos) => {
              editor.current?.jumpTo(pos);
              show(false);
            }}
          />
        </Modal>
      )}
      {assistant && (
        <Modal title={t("AI 助理")} onClose={() => ask(undefined)}>
          <div className="team-card">
            <small>
              {t("组织模型")} · {note.title}
            </small>
            {assistant.selection && <blockquote>{assistant.selection}</blockquote>}
            <textarea
              className="textarea"
              aria-label={t("询问当前文档")}
              maxLength={2000}
              value={assistant.question}
              disabled={assistant.busy}
              onChange={(e) => ask({ ...assistant, question: e.target.value, result: undefined })}
            />
            <button
              className="btn"
              disabled={assistant.busy || !assistant.question.trim()}
              onClick={() => void request()}
            >
              {t("发送")}
            </button>
            {assistant.error && <p role="alert">{assistant.error}</p>}
            {assistant.result && (
              <>
                <pre>{assistant.result}</pre>
                {editing && (
                  <div className="team-line">
                    {assistant.selection && (
                      <button className="btn" onClick={() => insert(true)}>
                        {t("替换选区")}
                      </button>
                    )}
                    <button className="btn" onClick={() => insert(false)}>
                      {t("插入正文")}
                    </button>
                    <button className="btn" onClick={() => ask(undefined)}>
                      {t("拒绝")}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}
