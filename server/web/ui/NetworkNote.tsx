import { teamImageUrl } from "../lib/teamImage";
import { fileLinks, fileResolver } from "../../src/org/fileLinks";
import {openNoteLink} from "./notes/openNoteLink";
import { NoteIcon } from "./notes/NoteIcon";
import { memberMention } from "../../src/org/taskMarkdown";
import { writingSettings } from "../../src/notes/writing";
import { WritingAssistant } from "./WritingAssistant";
import { NotePage, NoteControls, SaveBadge, useNoteLayout } from "./notes/NotePage";
import { Markdown, MarkdownHost } from "../markdown/Markdown";
import { DataView } from "../views/DataView";
import { AgentFrame } from "./AgentFrame";
import { readIndex } from "../lib/networkFolder";
import { setFrontmatter, parseProperties, splitFrontmatterBlock } from "../../src/notes/properties";
import { PropertiesPanel } from "./notes/Properties";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Download, Paperclip, Trash2, ArrowUp, ChevronLeft, Cloud, Sparkles } from "lucide-react";
import { NoteSurface } from "./notes/NoteSurface";
import type { EditorHandle, NoteSource, SaveState } from "./notes/NoteEditor";
import { Outline, type OutlineItem } from "./notes/Outline";
import { api, APIError } from "../lib/api";
import { draftSlot, type NoteDraft } from "../lib/drafts";
import { TAB_CLIENT, nextPresenceEpoch, baseName, resolveLink, type NoteMeta } from "../lib/notes";
import { lang, t } from "../lib/i18n";
import { TopBar, Modal, errorText } from "./common";
import { documentName, formatOf, type Entry, type Item, type SpaceData } from "../../src/org/spaceTypes";

export function metadata(item: Item): NoteMeta {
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
    icon: item.icon ?? undefined,
    size: 0,
    hash: "",
  };
}
type Document = Item & { text: string; canDictate?: boolean };
export function NetworkTitle({ parent, title, exit, icon, breadcrumb }: { breadcrumb?: ReactNode; parent: string; title: string; exit: () => void; icon?:string|null }) {
  return (
    <span className="notes-crumb network-crumb" title={title}>
      <button className="crumb-link" aria-label={parent} onClick={exit}>
        <ChevronLeft className={breadcrumb ? undefined : "mobile-only"} size={19} />
        {!breadcrumb && <span className="hide-mobile">{parent} / </span>}
      </button>
      <Cloud size={15} aria-label={t("网络文件夹")} />
      {icon&&<NoteIcon icon={icon} size={15}/>} {breadcrumb ?? title}
    </span>
  );
}
type Props = {
  breadcrumb?: ReactNode;
  native?: boolean;
  properties?: boolean;
  closeProperties?: () => void;
  exit?: () => void;
  actions?: (flush: () => Promise<boolean>) => ReactNode;
  attachments?: {
    download: (file:Item)=>void;
    canDelete: (file:Item)=>boolean;
    remove: (file:Item,unlink:()=>Promise<boolean>)=>Promise<void>;
  };
  footer?: ReactNode;
  sidePanel?: ReactNode;
  item: Document;
  s: SpaceData;
  base: string;
  go: (id: string) => void;
  upload?: (file: File) => Promise<string | null>;
  refresh?: () => void;
  saved?: (rev: number, text: string) => void;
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
  breadcrumb,
  item,
  exit,
  actions,
  native,
  properties,
  closeProperties,
  attachments,
  footer,
  sidePanel,
  s,
  base,
  go,
  upload,
  refresh,
  saved,
  editing,
  setEditing,
  preview,
  change,
  initial,
  onTag,
}: Props) {
  const editor = useRef<EditorHandle | null>(null);

  const standalone = !preview && !change;
  const { showOutline, toggleOutline, outlinePop, setOutlinePop } = useNoteLayout(editor, standalone);
  const readOnlySpace = s.demoReader || s.readOnlyKnowledge;
  const [headings, structure] = useState<{ items: OutlineItem[]; active: number }>({ items: [], active: -1 });
  const [state, status] = useState<SaveState>("saved");
  const [error, fail] = useState<string | null>(null);
  const [conflict, compare] = useState<{ text: string; rev: number }>();
  // A historical version is only a preview until the editor explicitly saves it.
  const [restoring, setRestoring] = useState(
    () => initial !== undefined || !!(editing && !change && pendingDraft(s, base, item)?.manual),
  );
  const barrier = useRef(restoring);
  const accepted = useRef<number | undefined>(undefined);
  const [assistant, ask] = useState<{
    question: string;
    history?: {question:string;answer:string}[];
    revision?: number;
    selection: string;
    result?: string;
    error?: string;
    busy?: boolean;
    original: string;
    from: number;
    to: number;
  }>();
  const [ordinary,setOrdinary]=useState(false);
  const writing=standalone&&editing&&!restoring&&!item.title.startsWith("模板/")?writingSettings(item.text):undefined;
  const files = useRef<HTMLInputElement>(null);
  const appendFiles = useRef(false);
  const images = useRef(new Map<string, Promise<string | null>>());
  const [presence, setPresence] = useState<{ actor: string; name: string; editing: boolean; at: number }[]>([]);
  const presenceEpoch = useRef(0);
  useEffect(() => {
    if (!standalone || readOnlySpace) { setPresence([]); return; }
    let alive = true;
    const ping = (leave = false) => {
      const epoch = nextPresenceEpoch();
      presenceEpoch.current = epoch;
      void api<{ others?: { actor: string; name: string; editing: boolean; at: number }[] }>(
        "POST",
        base + "/presence/" + item.id,
        { client: TAB_CLIENT, editing: !!editing && !restoring, leave, epoch },
      ).then((r) => {
        if (alive && !leave && epoch === presenceEpoch.current && Array.isArray(r?.others)) {
          const next = r.others;
          setPresence((prev) =>
            prev.length === next.length &&
            prev.every((p, i) => p.actor === next[i].actor && p.name === next[i].name && p.editing === next[i].editing)
              ? prev
              : next,
          );
        }
      }).catch(() => undefined);
    };
    ping(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") ping(false);
    }, 12_000);
    const onVis = () => {
      if (document.visibilityState === "visible") ping(false);
      else ping(true);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
      ping(true);
    };
  }, [standalone, readOnlySpace, base, item.id, editing, restoring]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      images.current.clear();
    };
  }, []);
  const list = () => s.items.filter((x) => !x.deleted && x.kind !== "table").map(metadata);
  const note = metadata(item);
  const path = base + "/save/" + item.id;
  const index = useRef<Promise<import("../../src/org/spaceTypes").FolderIndex> | undefined>(undefined);
  const subscribers = useRef(new Set<() => void>());
  useEffect(() => {
    index.current = undefined;
    for (const fn of subscribers.current) fn();
  }, [s.items, s.role, base]);
  const sourceVersion = useMemo(
    () => `${s.version}:${s.role}:${s.items.map((x) => `${x.id}:${x.rev}:${x.title}:${x.deleted ? 1 : 0}`).join("\n")}`,
    [s.version, s.role, s.items],
  );
  const endpoint = (op: string, ref: string) => {
    const target = s.items.find(
      (x) =>
        !x.deleted && x.kind === "table" && (x.id === ref || x.title.toLowerCase() === ref.toLowerCase()),
    );
    if (!target) throw Error(t("找不到文档或无权访问"));
    return base + "/" + op + "/" + target.id;
  };
  const io: NoteSource = {
    key: roomKey(s, base),
    version: sourceVersion,
    copyBase: change || restoring ? undefined : base,
    list,
    mentions: () => s.people.filter(p => p.canEdit).map(p => ({ label: "@" + p.name, apply: memberMention(p, s.people), detail: p.id })),
    transient: !!change,
    changed: change,
    blocked: () => barrier.current,
    table: {
      open: go,
      index: () => (index.current ??= readIndex(base)),
      subscribe: (fn) => {
        subscribers.current.add(fn);
        return () => {
          subscribers.current.delete(fn);
        };
      },
      load: async (spec, offset) => api("POST", endpoint("renderView", spec.source.tableId), { spec, page:{offset}, lang }),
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
          { text: body.content, rev, client: TAB_CLIENT },
          opts?.keepalive && new Blob([body.content]).size < 60000 ? { keepalive: true } : undefined,
        );
        accepted.current = undefined;
        // Pin a review opened immediately after saving to the acknowledged
        // revision, even when the background detail request is still in flight.
        if (mounted.current) {
          saved?.(result.rev, result.content ?? body.content);
          refresh?.();
        }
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
          teamImageUrl(base, file.id, file.path)
            .catch(() => null),
        );
      return images.current.get(key)!;
    },
  };
  const open = (target: string) => {
    if(target.startsWith("org:")){void openNoteLink(target);return;}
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
    // Missing root references must not resolve back to the nested skill itself.
    const accidentalSelf=hit?.id===item.id && !sub && name.replace(/\.md$/i,"")!==note.path.replace(/\.md$/i,"");
    if (hit && !change && !accidentalSelf) go(hit.id);
    else fail(t("找不到文档或无权访问"));
  };
  const openAI = (question = "") => {
    if(readOnlySpace)return;
    const view = editor.current?.view;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    if(question||from!==to)setOrdinary(true);
    ask({
      question,
      from,
      to,
      selection: view.state.sliceDoc(from, to),
      original: view.state.doc.toString(),
    });
  };
  async function request(question = assistant?.question) {
    if (!assistant || assistant.busy || !question?.trim()) return;
    if(assistant.revision!==undefined && assistant.revision!==item.rev){
      ask({...assistant,error:t("文档已更新，请重新打开助理"),result:undefined});
      return;
    }
    const current = { ...assistant, question, result: undefined, revision:item.rev };
    const pending = { ...current, busy: true, error: undefined };
    ask(pending);
    try {
      const { answer } = await api<{ answer: string }>("POST", base + "/synthesize/" + note.id, {
        mode: "document",
        question: current.question,
        history:current.history,
        selection: current.selection,
        rev: item.rev,
        ...(editing ? { draft: current.original } : {}),
      });
      ask((prev) => (prev === pending ? { ...current, question:"", result: answer, error: undefined,
        history:[...(current.history??[]),{question,answer:answer.slice(0,4000)}].slice(-12) } : prev));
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
  const text = properties ? (editor.current?.view?.state.doc.toString() ?? item.text) : "";
  const fields = parseProperties(splitFrontmatterBlock(text)?.fm ?? "");
  const flush = async () => !editing || (!barrier.current && !!(await editor.current?.saveNow()));
  const toggleMode = async () => {
    if (await flush()) setEditing?.(!editing);
  };
  const toggleAI = () => (assistant ? ask(undefined) : openAI());
  useEffect(() => {
    if (!standalone) return;
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[role="dialog"]')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
        e.preventDefault();
        toggleAI();
      } else if (e.key === "Escape" && assistant) ask(undefined);
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [standalone, !!assistant]);
  const resolveFile = useMemo(()=>fileResolver(s.items.filter(i=>i.kind==="file" && !i.deleted)),[s.items]);
  const linkedFiles = useMemo(()=>new Set(fileLinks(item.text).map(link=>resolveFile(link.target)).filter(file=>!!file)),[item.text,resolveFile]);
  const unlink = async (file:Item) => {
    const handle = editor.current;
    if (!handle?.view || !editing || !await flush() || handle !== editor.current) return false;
    const view = handle.view;
    const changes = fileLinks(view.state.doc.toString())
      .filter(link=>resolveFile(link.target)?.id===file.id)
      .map(({from,to})=>({from,to,insert:""}));
    if (!changes.length) return false;
    view.dispatch({changes});
    return handle.saveNow();
  };
  const canAttach = editing && upload && !restoring;
  const body = (
    <>
      {properties &&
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
              closeProperties?.();
            }}
            onRaw={() => {
              closeProperties?.();
              editor.current?.jumpTo(4);
            }}
          />
        ) : (
          <small>{t("请在原文中修改复杂属性")}</small>
        ))}
      {restoring && (
        <div role="status" className="hint">
          {t("正在预览历史版本，点击保存后才会更新正文。")}
          <button
            className="btn sm"
            disabled={!!conflict}
            onClick={async () => {
              barrier.current = false;
              setRestoring(false);
              if (await flush()) setEditing?.(false);
            }}
          >
            {t("保存")}
          </button>
        </div>
      )}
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
          editor.current?.upload(Array.from(e.target.files ?? []), appendFiles.current);
          e.target.value = "";
        }}
      />
      {presence.length > 0 && (() => {
        const coEditors = presence.filter((p) => p.editing);
        const shown = coEditors.length ? coEditors : presence;
        const names = shown.map((p) => p.name).slice(0, 3).join("、");
        const more = shown.length > 3 ? ` ${t("另有 {n} 人", { n: shown.length - 3 })}` : "";
        return (
          <div className={`presence-bar${coEditors.length ? " editing" : ""}`} role="status" aria-live="polite">
            <span className="presence-dot" aria-hidden="true" />
            <span>
              {coEditors.length
                ? t("{names} 正在编辑此文档，保存时会自动合并，建议避免修改同一段落", { names: names + more })
                : t("{names} 正在查看此文档", { names: names + more })}
            </span>
          </div>
        );
      })()}
      <NoteSurface
        note={note}
        source={io}
        outline={
          standalone &&
          showOutline &&
          !assistant && !sidePanel && (
            <aside className="notes-outline">
              <Outline {...headings} onJump={(pos) => editor.current?.jumpTo(pos)} />
            </aside>
          )
        }
        readOnly={!editing}
        selectionToolbar={!!editing && !change}
        onTag={onTag}
        onOpen={open}
        onUpload={upload ?? (async () => null)}
        onAI={change || readOnlySpace ? undefined : (_, q) => openAI(q)}
        onState={(st, msg) => {
          status(st);
          fail(msg ?? null);
        }}
        onOutline={(items, active) => structure({ items, active })}
        handle={(h) => {
          editor.current = h;
          if(writing?.open&&h.view)openAI();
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
                dictate: true,
                speech: {
                  native: !!native,
                  configured: !!item.canDictate,
                  service: {
                    transcribe: (audio) =>
                      api("POST", base + "/transcribe/" + item.id, audio, {
                        headers: { "content-type": audio.type || "audio/wav" },
                      }),
                    tidyDictation: (text) => api("POST", base + "/tidy/" + item.id, { text }),
                  },
                },
                onAttach: () => { appendFiles.current=false; files.current?.click(); },
                onError: fail,
              }
        }
      >
        {attachments && (linkedFiles.size>0 || canAttach) && <section className="document-attachments">
          <header><Paperclip size={15}/>{t("附件")} · {linkedFiles.size}
            {canAttach && <button className="btn ghost sm" onClick={()=>{appendFiles.current=true; files.current?.click()}}>{t("添加附件")}</button>}
          </header>
          {[...linkedFiles].map(file=><div key={file.id}>
            <button className="attachment-name" title={file.title} onClick={()=>go(file.id)}>{file.title.split("/").at(-1)}</button>
            <button className="icon-btn" title={t("下载")} aria-label={t("下载")+" "+file.title} onClick={()=>attachments.download(file)}><Download size={15}/></button>
            {canAttach && attachments.canDelete(file) && <button className="icon-btn" title={t("删除")} aria-label={t("删除")+" "+file.title}
              onClick={()=>void attachments.remove(file,()=>unlink(file))}><Trash2 size={15}/></button>}
          </div>)}
        </section>}
        {footer && <div className="note-foot">{footer}</div>}
      </NoteSurface>
      {outlinePop && (
        <Modal title={t("大纲")} onClose={() => setOutlinePop(false)}>
          <Outline
            compact
            {...headings}
            onJump={(pos) => {
              editor.current?.jumpTo(pos);
              setOutlinePop(false);
            }}
          />
        </Modal>
      )}
    </>
  );
  if (!standalone) return <section className="library-note">{body}</section>;
  return (
    <NotePage
      outline={showOutline && !sidePanel}
      header={
        <TopBar
          menu={null}
          bordered
          title={<NetworkTitle breadcrumb={breadcrumb} icon={item.icon} parent={s.name || t("与我共享")} title={baseName(note.path)} exit={exit!} />}
        >
          {editing && <SaveBadge state={{ s: state, msg: error ?? undefined }} />}
          <NoteControls
            reading={!editing}
            toggleMode={setEditing && !restoring ? toggleMode : undefined}
            toggleOutline={() => toggleOutline(!assistant && !sidePanel)}
          />
          {!editing && !readOnlySpace && (
            <button
              className={`icon-btn ai-btn ${assistant ? "on" : ""}`}
              title={t("问助理（⌘L）")}
              aria-label={t("问助理")}
              aria-pressed={!!assistant}
              onClick={toggleAI}
            >
              <Sparkles size={16} />
            </button>
          )}
          {actions?.(flush)}
        </TopBar>
      }
      agent={
        sidePanel || (assistant && (
          writing&&!ordinary ? <WritingAssistant key={item.id} id={item.id} path={item.title} settings={writing}
            close={()=>ask(undefined)} standard={()=>setOrdinary(true)}
            team={{base,id:item.id,path:base+"/synthesize/"+item.id,rev:item.rev,canCreate:!!upload}}
            current={()=>editor.current?.view?.state.doc.toString()}
            apply={async(before,after)=>{
              const handle=editor.current;
              if(!handle?.view||barrier.current||handle.view.state.doc.toString()!==before)throw Error("文档已更新，请重新打开助理");
              handle.view.dispatch({changes:{from:before.trimEnd().length,to:before.length,insert:after.slice(before.trimEnd().length)},userEvent:"input"});
              if(!await handle.saveNow())throw Error("已插入编辑器，请检查保存状态");
            }}/> : <AgentFrame
            title={
              <span className="agent-title">
                <span>{t("AI 助理")}</span>
              </span>
            }
            onClose={() => ask(undefined)}
          >
            <div className="chat">
              {assistant.original.length>128000 && <small>{t("长文仅发送选区，请先选择需要处理的段落")}</small>}
              {!!assistant.history?.length && <details><summary>{t("最近对话")} · {assistant.history.length}</summary>
                {assistant.history.map((h,i)=><div key={i}><strong>{h.question}</strong><p>{h.answer}</p></div>)}
              </details>}
              {!assistant.history?.length && !assistant.result && !assistant.busy && !assistant.error && (
                <div className="agent-empty">
                  <Sparkles size={22} strokeWidth={1.5} />
                  <p>
                    {t(
                      "问关于「{title}」的任何事，或者让助理帮你改写、补充、整理。选中一段文字再问，就只针对那一段。",
                      { title: note.title },
                    )}
                  </p>
                  <div className="agent-examples">
                    {[t("总结这篇的要点"), t("这篇还缺什么？列出要补充的问题")].map((q) => (
                      <button key={q} onClick={() => void request(q)}>
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="chat-inner">
                {assistant.busy && <p role="status">{t("思考中…")}</p>}
                {assistant.error && <p role="alert">{assistant.error}</p>}
                {assistant.result && (
                  <>
                    <MarkdownHost.Provider
                      value={{
                        openNote: open,
                        view: (source) => <DataView source={source} network={io.table} />,
                        image: (alt) => <span>{alt}</span>,
                      }}
                    >
                      <Markdown text={assistant.result} />
                    </MarkdownHost.Provider>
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
            </div>
            <div className="composer-wrap">
              <div className="composer">
                <div className="agent-chips">
                  <span className="agent-chip" title={note.title}>
                    {note.title}
                  </span>
                  {assistant.selection && (
                    <span className="agent-chip" title={assistant.selection}>
                      {assistant.selection.slice(0, 40)}
                    </span>
                  )}
                </div>
                <textarea
                  aria-label={t("询问当前文档")}
                  placeholder={t("询问当前文档")}
                  rows={2}
                  maxLength={2000}
                  value={assistant.question}
                  disabled={assistant.busy}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void request();
                    }
                  }}
                  onChange={(e) =>
                    ask({ ...assistant, question: e.target.value, result: undefined, error: undefined })
                  }
                />
                <div className="composer-bar">
                  <small>{t("当前模型")}</small>
                  <span className="spacer" />
                  <button
                    className="circle primary"
                    aria-label={t("发送")}
                    title={t("发送")}
                    disabled={assistant.busy || !assistant.question.trim()}
                    onClick={() => void request()}
                  >
                    <ArrowUp size={17} />
                  </button>
                </div>
              </div>
            </div>
          </AgentFrame>
        ))
      }
    >
      {body}
    </NotePage>
  );
}
