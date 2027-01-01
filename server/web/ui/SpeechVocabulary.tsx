import { useEffect, useRef, useState } from "react";
import { Pencil, RefreshCw, Trash2, Undo2, X } from "lucide-react";
import type { SpeechFix } from "../../src/memory/model";
import { api, API, type ConfigState } from "../lib/api";
import { useStore } from "../lib/store";
import { t } from "../lib/i18n";
import { Toggle, errorText, useConfirm } from "./common";

interface Props {
  words: string[];
  excluded: string[];
  fixes: SpeechFix[];
  onChanged(): Promise<unknown> | void;
  onUpdatedFixes?: (fixes: SpeechFix[]) => void;
}

export function SpeechVocabulary({ words, excluded, fixes, onChanged, onUpdatedFixes }: Props) {
  const version = useStore(s => s.configVersion);
  const [config, setConfig] = useState<ConfigState>();
  const [draft, setDraft] = useState<{ base: string; text: string }>();
  const [editing, setEditing] = useState<SpeechFix | null>(null);
  const [wrong, setWrong] = useState("");
  const [right, setRight] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const busyRef = useRef(false);
  const [error, setError] = useState("");
  const confirm = useConfirm();

  function receive(data: ConfigState) {
    setConfig(old => old && old.rev > data.rev ? old : data);
  }
  useEffect(() => {
    API.config().then(receive).catch(e => setError(errorText(e)));
  }, [version]);

  const saved = config?.config.settings.speechCustomWords ?? "";
  const enabled = config?.config.settings.speechMemoryHints ?? true;
  const conflict = draft && draft.base !== saved && draft.text !== saved;
  const matches = (w: string) => w.toLowerCase().includes(query.trim().toLowerCase());
  const visible = words.filter(matches);
  const hidden = excluded.filter(matches);

  async function run(action: string, work: () => Promise<unknown>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(action);
    setError("");
    try { await work(); }
    catch (e) { setError(errorText(e)); }
    finally {
      try { await onChanged(); }
      finally {
        busyRef.current = false;
        setBusy("");
      }
    }
  }

  function configure(patch: { speechCustomWords?: string; speechMemoryHints?: boolean }) {
    if (!config) return;
    void run("config", async () => {
      try {
        receive(await api<ConfigState>("POST", "/config/ops", { baseRev: config.rev, ops: [{ op: "settings", patch }] }));
        if (patch.speechCustomWords !== undefined) setDraft(undefined);
      } catch (e) {
        await API.config().then(receive);
        throw e;
      }
    });
  }

  function edit(fix: SpeechFix | null) {
    setEditing(fix);
    setWrong(fix?.wrong ?? "");
    setRight(fix?.right ?? "");
  }

  function changeFix(previous: SpeechFix | null, next: SpeechFix | null) {
    void run("fix", async () => {
      const res = await api<{ speechFixes?: SpeechFix[] }>("PATCH", "/memory/speech-fixes", { previous, next });
      if (Array.isArray(res?.speechFixes)) onUpdatedFixes?.(res.speechFixes);
      if (next || editing?.wrong === previous?.wrong) edit(null);
    });
  }

  function chips(list: string[], restore: boolean) {
    return <div className="speech-words">{list.map(word => {
      const label = restore ? t("恢复「{word}」", { word }) : t("排除「{word}」", { word });
      return <button key={word} className="btn sm" title={label} aria-label={label} disabled={!!busy}
        onClick={() => run("exclude", () => api("PUT", "/memory/vocabulary/exclusions", { word, excluded: !restore }))}>
        {word}{restore ? <Undo2 size={14}/> : <X size={14}/>}
      </button>;
    })}</div>;
  }

  return <div className="speech-panel">
    <div className="section">
      <div className="section-head">
        <h2>{t("启用个人热词")}</h2>
        <Toggle label={t("启用个人热词")} checked={enabled} disabled={!config || !!busy}
          onChange={speechMemoryHints => configure({ speechMemoryHints })} />
      </div>
      <p className="hint">{t("热词帮助识别人名和术语。关闭后仍会应用已确认的纠错规则。")}</p>
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
    <div className="section">
      <div className="section-head">
        <h2>{t("自动热词")} · {words.length}</h2>
        <button className="btn sm" disabled={!!busy} onClick={() => run("refresh", () =>
          api("POST", "/memory/vocabulary/refresh", { wait: true }))}>
          <RefreshCw size={14} className={busy === "refresh" ? "spin" : ""}/>
          {busy === "refresh" ? t("正在生成…") : t("重新生成")}
        </button>
      </div>
      <p className="hint">{t("从记忆中提取。点 × 排除后，重新生成也不会加回。自定义热词和纠错规则不受影响。")}</p>
      <input className="input" type="search" placeholder={t("搜索自动热词和已排除的词")} value={query} onChange={e => setQuery(e.target.value)}/>
      {chips(visible, false)}
      {!visible.length && !hidden.length && <p className="hint">{query ? t("没有找到") : t("暂无自动热词")}</p>}
      {!!hidden.length && <><div className="section-head"><h2>{t("已排除")} · {hidden.length}</h2></div>{chips(hidden, true)}</>}
    </div>
    <div className="section">
      <div className="section-head">
        <h2>{t("自定义热词")}</h2>
        {draft && <button className="btn ghost sm" disabled={!!busy} onClick={() => setDraft(undefined)}>{t("取消")}</button>}
        <button className="btn primary sm" disabled={!!busy || !draft || draft.text === saved || conflict}
          onClick={() => configure({ speechCustomWords: draft?.text })}>{t("保存热词")}</button>
      </div>
      <textarea className="textarea" aria-label={t("自定义热词")} rows={4} disabled={!config || !!busy}
        placeholder={t("可批量粘贴，用逗号、顿号或换行分隔")} value={draft?.text ?? saved}
        onChange={e => setDraft({ base: draft?.base ?? saved, text: e.target.value })}/>
      {conflict && <p className="error-text" role="alert">{t("其他设备已修改热词。请先复制草稿，再点取消查看最新版本。")}</p>}
    </div>
    <div className="section">
      <div className="section-head"><h2>{t("语音纠错")} · {fixes.length}</h2></div>
      <p className="hint">{t("识别后直接替换，正确写法也会用作热词。")}</p>
      <p className="hint">{t("在会议记录、灵感笔记里改正识别错误，或对助理说「X 应该是 Y」，会记成待确认的纠错，在记忆的待确认里保存后生效；拒绝过的不再提。")}</p>
      <form className="speech-editor" onSubmit={e => {
        e.preventDefault();
        if (!busyRef.current && !busy && wrong.trim() && right.trim() && wrong.trim() !== right.trim()) changeFix(editing, { wrong, right });
      }}>
        <input className="input" disabled={!!busy} value={wrong} placeholder={t("识别错的写法")} onChange={e => setWrong(e.target.value)}/>
        <input className="input" disabled={!!busy} value={right} placeholder={t("正确写法")} onChange={e => setRight(e.target.value)}/>
        <div className="row-actions">
          {editing && <button className="btn ghost sm" disabled={!!busy} type="button" onClick={() => edit(null)}>{t("取消")}</button>}
          <button className="btn sm" disabled={!!busy || !wrong.trim() || !right.trim() || wrong.trim() === right.trim()}>
            {editing ? t("保存纠错") : t("添加纠错")}
          </button>
        </div>
      </form>
      <div className="list">
        {!fixes.length && <div className="empty">{t("还没有纠错。")}</div>}
        {fixes.map(f => <div className="row" key={f.wrong}>
          <div className="row-main"><div className="row-title">{t("「{wrong}」→「{right}」", { wrong: f.wrong, right: f.right })}</div></div>
          <div className="row-actions">
            <button className="icon-btn" disabled={!!busy} aria-label={t("编辑")} onClick={() => edit(f)}><Pencil size={15}/></button>
            <button className="icon-btn" disabled={!!busy} aria-label={t("删除")} onClick={async () => {
              if (await confirm.ask(t("删除「{word}」的纠错规则？", { word: f.wrong }))) changeFix(f, null);
            }}><Trash2 size={15}/></button>
          </div>
        </div>)}
      </div>
    </div>
    {confirm.node}
  </div>;
}
